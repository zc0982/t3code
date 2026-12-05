import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { antigravityUsageWindows, makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

// Recorded from agy 1.5.22 `agy usage --json`.
const usageAnswer = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    response: "Gemini Models\tWeekly Limit Remaining\t77%\t2026-12-08T08:05:02Z\n",
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    command: {
      name: "usage",
      data: {
        description: "Within each group, models share a weekly limit and a 5-hour limit.",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.75,
                reset_time: "2026-12-08T08:05:02Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.5,
                reset_time: "2026-12-08T11:13:39Z",
              },
            ],
          },
        ],
      },
    },
    ...overrides,
  });

describe("antigravityUsageWindows", () => {
  it("maps each CLI bucket to a window and drops placeholder resets", () => {
    assert.deepStrictEqual(antigravityUsageWindows(usageAnswer()), [
      {
        id: "gemini-weekly",
        label: "Gemini · Weekly",
        kind: "weekly",
        usedPercent: 25,
        resetsAt: "2026-12-08T08:05:02.000Z",
        windowDurationMins: 10080,
      },
      {
        id: "gemini-5h",
        label: "Gemini · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      },
      {
        id: "3p-weekly",
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 50,
        resetsAt: "2026-12-08T11:13:39.000Z",
        windowDurationMins: 10080,
      },
    ]);
  });

  it("rejects anything but a successful zero-turn usage answer", () => {
    assert.isUndefined(antigravityUsageWindows(usageAnswer({ num_turns: 1 })));
    assert.isUndefined(antigravityUsageWindows(usageAnswer({ status: "ERROR" })));
    assert.isUndefined(
      antigravityUsageWindows(usageAnswer({ command: { name: "model", data: { groups: [] } } })),
    );
    assert.isUndefined(antigravityUsageWindows("Error: Please sign in to view account usage."));
  });
});

const fakeAgy = (stdout: string) => {
  const calls: Array<{ args: ReadonlyArray<string>; env: Record<string, unknown> | undefined }> =
    [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (command._tag === "StandardCommand") {
        calls.push({ args: command.args.map(String), env: command.options.env });
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.encodeText(Stream.make(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawner, calls };
};

const probeWith = Effect.fn("probeWith")(function* (input: {
  readonly stdout: string;
  readonly authMethod?: "oauth-personal" | "gemini-api-key";
  readonly signedIn?: boolean;
  readonly environment?: NodeJS.ProcessEnv;
  readonly beforeProbe?: (
    profileDirectory: string,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped();
  if (input.signedIn !== false) {
    yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
  }
  if (input.beforeProbe) {
    yield* input.beforeProbe(profileDirectory);
  }
  const agy = fakeAgy(input.stdout);
  const { probe } = yield* makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: input.authMethod ?? "oauth-personal",
    environment: {
      HOME: "/host/home",
      UserProfile: "C:\\Users\\host",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\host",
      GEMINI_API_KEY: "secret",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
      PATH: "/bin",
      ...input.environment,
    },
    resolveExecutable: Effect.succeed({ executablePath: "/opt/agy" }),
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, agy.spawner));
  return { limits: yield* probe, calls: agy.calls, profileDirectory };
});

it.layer(NodeServices.layer)("makeAntigravityUsageProbe", (it) => {
  it.effect("reads the instance's own sign-in through agy usage", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { limits, calls, profileDirectory } = yield* probeWith({ stdout: usageAnswer() });
      assert.deepStrictEqual(
        limits.windows.map((window) => window.id),
        ["gemini-5h", "3p-weekly", "gemini-weekly"],
      );
      assert.isUndefined(limits.unavailable);
      assert.strictEqual(calls.length, 1);
      assert.deepStrictEqual(calls[0]?.args, ["usage", "--json"]);
      const usageHome = path.resolve(path.join(profileDirectory, "t3-usage"));
      const geminiHome = path.join(usageHome, ".gemini");
      const cliDirectory = path.join(geminiHome, "antigravity-cli");
      assert.strictEqual(calls[0]?.env?.HOME, usageHome);
      assert.strictEqual(calls[0]?.env?.USERPROFILE, usageHome);
      assert.strictEqual(calls[0]?.env?.GEMINI_HOME, geminiHome);
      assert.isUndefined(calls[0]?.env?.UserProfile);
      assert.isUndefined(calls[0]?.env?.HOMEDRIVE);
      assert.isUndefined(calls[0]?.env?.HOMEPATH);
      assert.isUndefined(calls[0]?.env?.GEMINI_API_KEY);
      assert.strictEqual(calls[0]?.env?.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
      assert.strictEqual(
        path.resolve(path.dirname(cliDirectory), yield* fs.readLink(cliDirectory)),
        path.resolve(path.join(profileDirectory, "antigravity-acp")),
      );
    }),
  );

  it.effect("cleans up a legacy usage symlink before linking under .gemini", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { limits, profileDirectory } = yield* probeWith({
        stdout: usageAnswer(),
        beforeProbe: Effect.fn("seedLegacySymlink")(function* (directory) {
          const usageHome = path.join(directory, "t3-usage");
          yield* fs.makeDirectory(usageHome, { recursive: true });
          yield* fs.symlink(
            path.join(directory, "antigravity-acp"),
            path.join(usageHome, "antigravity-cli"),
          );
        }),
      });
      assert.isUndefined(limits.unavailable);
      const usageHome = path.resolve(path.join(profileDirectory, "t3-usage"));
      assert.isFalse(yield* fs.exists(path.join(usageHome, "antigravity-cli")));
      const cliDirectory = path.join(usageHome, ".gemini", "antigravity-cli");
      assert.strictEqual(
        path.resolve(path.dirname(cliDirectory), yield* fs.readLink(cliDirectory)),
        path.resolve(path.join(profileDirectory, "antigravity-acp")),
      );
      assert.isTrue(yield* fs.exists(path.join(profileDirectory, "antigravity-acp")));
    }),
  );

  it.effect("asks for a Google sign-in when the CLI reports none", () =>
    Effect.gen(function* () {
      const { limits } = yield* probeWith({
        stdout: "Error: Please sign in to view account usage.\n",
      });
      assert.deepStrictEqual(limits.unavailable, {
        reason: "unsupported",
        message: "Sign in with Google to see Antigravity limits.",
      });
    }),
  );

  it.effect("reports a failed read when the CLI answers something else", () =>
    Effect.gen(function* () {
      const { limits } = yield* probeWith({ stdout: usageAnswer({ num_turns: 1 }) });
      assert.strictEqual(limits.unavailable?.reason, "probeFailed");
    }),
  );

  it.effect("never runs the CLI for key-based or signed-out instances", () =>
    Effect.gen(function* () {
      const apiKey = yield* probeWith({ stdout: usageAnswer(), authMethod: "gemini-api-key" });
      assert.strictEqual(apiKey.limits.unavailable?.reason, "unsupported");
      assert.strictEqual(apiKey.calls.length, 0);
      const signedOut = yield* probeWith({ stdout: usageAnswer(), signedIn: false });
      assert.strictEqual(signedOut.limits.unavailable?.reason, "unsupported");
      assert.strictEqual(signedOut.calls.length, 0);
    }),
  );
});
