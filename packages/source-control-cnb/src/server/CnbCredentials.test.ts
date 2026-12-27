import { assert, describe, it } from "@effect/vitest";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as CnbCredentials from "./CnbCredentials.ts";

const HOST = "cnb.cool";

function harness(options?: {
  readonly home?: string;
  readonly files?: Map<string, string>;
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCli?: boolean;
  readonly run?: SourceControlHost.SourceControlHost["Service"]["process"]["run"];
}) {
  const calls: Array<SourceControlHost.SourceControlProcessInput> = [];
  const files = options?.files ?? new Map<string, string>();
  const fsLayer = FileSystem.layerNoop({
    readFileString: (path) => {
      const content = files.get(path);
      return content !== undefined
        ? Effect.succeed(content)
        : Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "FileSystem",
              method: "readFileString",
            }),
          );
    },
  });
  const layer = CnbCredentials.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            calls.push(input);
            return options?.run
              ? options.run(input)
              : Effect.succeed(TestSourceControlHost.processOutput("ok"));
          },
        },
      }),
    ),
    Layer.provideMerge(fsLayer),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, options?.env ?? {})),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, options?.home ?? "/home/tester")),
    Layer.provideMerge(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
    Layer.provideMerge(
      Layer.succeed(
        SpawnExecutableResolution,
        options?.hasCli === false ? () => undefined : () => "/usr/local/bin/cnb",
      ),
    ),
  );
  return { layer, calls, files };
}

describe("CnbCredentials", () => {
  it("resolves CNB_TOKEN for cnb.cool and host-scoped tokens for self-hosted hosts", () => {
    assert.strictEqual(
      CnbCredentials.environmentToken("cnb.cool", { CNB_TOKEN: "cnb_env" }),
      "cnb_env",
    );
    assert.isNull(CnbCredentials.environmentToken("git.cnb.example", { CNB_TOKEN: "cnb_env" }));
    assert.strictEqual(
      CnbCredentials.environmentToken("git.cnb.example", {
        CNB_TOKEN: "cnb_env",
        CNB_TOKEN_gitcnbexample: "cnb_scoped",
      }),
      "cnb_scoped",
    );
    assert.strictEqual(
      CnbCredentials.environmentToken("git.cnb.example", {
        CNB_TOKEN: "cnb_env",
        CNB_API_ENDPOINT: "https://api.git.cnb.example",
      }),
      "cnb_env",
    );
  });

  it.effect("prefers saved Settings token over CNB_TOKEN and ~/.cnb/token", () => {
    const files = new Map([
      [
        "/home/tester/.cnb/token",
        JSON.stringify({
          access_token: "cli_token",
          expires_at: 3600,
          platform_url: "https://cnb.cool",
          login_host: "https://api.cnb.cool",
        }),
      ],
    ]);
    const { layer } = harness({ files, env: { CNB_TOKEN: "env_token" } });
    return Effect.gen(function* () {
      const credentials = yield* CnbCredentials.CnbCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;

      yield* settings.update({
        sourceControlHosts: { cnb: { tokens: { [HOST]: "settings_token" } } },
      });
      const fromSettings = yield* credentials.get(HOST);
      assert.strictEqual(Redacted.value(fromSettings.token), "settings_token");
      assert.strictEqual(fromSettings.source, "settings");
      assert.strictEqual(fromSettings.apiOrigin, "https://api.cnb.cool");

      yield* settings.update({ sourceControlHosts: { cnb: { tokens: {} } } });
      const fromEnv = yield* credentials.get(HOST);
      assert.strictEqual(Redacted.value(fromEnv.token), "env_token");
      assert.strictEqual(fromEnv.source, "env");
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads ~/.cnb/token and refreshes near-expiry tokens via `cnb status`", () => {
    const tokenPath = "/home/tester/.cnb/token";
    const files = new Map([
      [
        tokenPath,
        JSON.stringify({
          access_token: "stale_token",
          expires_at: 100,
          platform_url: "https://git.cnb.internal",
          login_host: "https://api.git.cnb.internal:8443",
        }),
      ],
    ]);
    const { layer, calls } = harness({
      files,
      run: () =>
        Effect.sync(() => {
          files.set(
            tokenPath,
            JSON.stringify({
              access_token: "refreshed_token",
              expires_at: 1_000,
              platform_url: "https://git.cnb.internal",
              login_host: "https://api.git.cnb.internal:8443",
            }),
          );
          return TestSourceControlHost.processOutput("ok");
        }),
    });
    return Effect.gen(function* () {
      yield* TestClock.setTime(80_000);
      const credentials = yield* CnbCredentials.CnbCredentials;
      const result = yield* credentials.get("git.cnb.internal");
      assert.strictEqual(Redacted.value(result.token), "refreshed_token");
      assert.strictEqual(result.source, "cnb");
      assert.strictEqual(result.apiOrigin, "https://api.git.cnb.internal:8443");
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0]?.command, "cnb");
      assert.deepStrictEqual(calls[0]?.args, ["status"]);
      assert.strictEqual(calls[0]?.env?.CNB_TOKEN, "");

      const configured = yield* credentials.configuredHosts();
      assert.deepStrictEqual(configured, ["git.cnb.internal"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports disabled hosts, unresolved secrets, and missing CLI cleanly", () => {
    const { layer } = harness({ hasCli: false, env: { CNB_TOKEN: "env_token" } });
    return Effect.gen(function* () {
      const credentials = yield* CnbCredentials.CnbCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;

      yield* settings.update({
        sourceControlHosts: {
          cnb: {
            hosts: { [HOST]: { enabled: false } },
            tokens: { [HOST]: "saved_token" },
          },
        },
      });
      const disabled = yield* Effect.flip(credentials.get(HOST));
      assert.strictEqual(disabled._tag, "CnbHostDisabledError");

      yield* settings.update({
        sourceControlHosts: {
          cnb: {
            hosts: { [HOST]: { enabled: true } },
            tokens: {
              [HOST]: {
                provider: SecretProviderId.make("homelab"),
                reference: "cnb#token",
              },
            },
          },
        },
      });
      const unresolved = yield* Effect.flip(credentials.get(HOST));
      assert.strictEqual(unresolved._tag, "SettingsSecretUnresolvedError");

      yield* settings.update({ sourceControlHosts: { cnb: { hosts: {}, tokens: {} } } });
      const missing = yield* Effect.flip(credentials.get("other.cnb.test"));
      assert.strictEqual(missing._tag, "CnbCliMissingError");
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports CnbNotSignedInError when cnb CLI is installed but not signed in", () => {
    const { layer } = harness({
      hasCli: true,
      run: (input) =>
        Effect.fail(
          new VcsProcessExitError({
            operation: input.operation,
            command: input.command,
            cwd: input.cwd,
            exitCode: 1,
            detail: "not logged in",
          }),
        ),
    });
    return Effect.gen(function* () {
      const credentials = yield* CnbCredentials.CnbCredentials;
      const error = yield* Effect.flip(credentials.get(HOST));
      assert.strictEqual(error._tag, "CnbNotSignedInError");
      yield* TestClock.adjust(Duration.seconds(11));
      const configured = yield* credentials.configuredHosts();
      assert.deepStrictEqual(configured, []);
    }).pipe(Effect.provide(layer));
  });
});
