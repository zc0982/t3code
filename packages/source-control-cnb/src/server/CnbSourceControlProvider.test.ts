import { assert, describe, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as CnbApi from "./CnbApi.ts";
import * as CnbCredentials from "./CnbCredentials.ts";
import * as CnbSourceControlProvider from "./CnbSourceControlProvider.ts";

const REMOTE = "https://cnb.cool/org/sub/app.git";
const OWNER_KEY = "branch.pr-42.t3CnbPull";

const PULL_42 = {
  number: "42",
  title: "Add feature",
  body: "PR body",
  state: "open",
  base: { ref: "refs/heads/main", sha: "base-sha", repo: { path: "org/sub/app" } },
  head: { ref: "refs/heads/feat/x", sha: "head-sha", repo: { path: "fork/app" } },
  is_wip: false,
  is_merged: false,
  created_at: "2026-05-01T10:00:00Z",
  updated_at: "2026-05-01T11:00:00Z",
};

function makeHarness(options?: {
  readonly handler?: (request: {
    readonly url: string;
    readonly method: string;
    readonly bodyText: string;
  }) => { readonly status: number; readonly body: string };
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCli?: boolean;
  readonly git?: TestSourceControlHost.TestSourceControlHostOptions["git"];
  readonly bodyFileContent?: string;
}) {
  const requests: Array<{ readonly url: string; readonly method: string }> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const bodyText =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({ url: request.url, method: request.method });
      const reply = options?.handler?.({
        url: request.url,
        method: request.method,
        bodyText,
      }) ?? { status: 404, body: '{"errmsg":"not found"}' };
      return HttpClientResponse.fromWeb(
        request,
        new Response(reply.body, { status: reply.status }),
      );
    }),
  );
  const hostLayer = TestSourceControlHost.layer({
    process: {
      run: () => Effect.succeed(TestSourceControlHost.processOutput("1.16.18\n")),
    },
    ...(options?.git === undefined ? {} : { git: options.git }),
  });
  const fsLayer = FileSystem.layerNoop({
    readFileString: (path) =>
      path === "/tmp/body.md"
        ? Effect.succeed(options?.bodyFileContent ?? "Body text")
        : Effect.fail(new Error(`Unexpected file read: ${path}`) as never),
  });
  const apiLayer = CnbApi.layer.pipe(
    Layer.provideMerge(CnbCredentials.layer),
    Layer.provideMerge(hostLayer),
    Layer.provideMerge(fsLayer),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, options?.env ?? { CNB_TOKEN: "tok" }),
    ),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home")),
    Layer.provideMerge(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
    Layer.provideMerge(
      Layer.succeed(
        SpawnExecutableResolution,
        options?.hasCli === false ? () => undefined : () => "/usr/local/bin/cnb",
      ),
    ),
  );
  return { apiLayer, requests };
}

describe("CnbSourceControlProvider", () => {
  it.effect("discovers CLI version and verifies authenticated account", () => {
    const { apiLayer } = makeHarness({
      handler: ({ url }) =>
        url === "https://api.cnb.cool/user"
          ? { status: 200, body: '{"username":"alice","nickname":"Alice"}' }
          : { status: 404, body: "{}" },
    });
    return Effect.gen(function* () {
      const discovery = yield* CnbSourceControlProvider.makeDiscovery;
      const item = yield* discovery.probe("/repo");
      assert.strictEqual(item.status, "available");
      assert.strictEqual(Option.getOrNull(item.version), "1.16.18");
      assert.strictEqual(item.auth.status, "authenticated");
      assert.strictEqual(Option.getOrNull(item.auth.account), "alice");

      const unknown = yield* discovery.refineUnknownRemote({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("unknown"),
            name: "git.company.test",
            baseUrl: "https://git.company.test",
          },
          remoteName: "origin",
          remoteUrl: "https://git.company.test/team/app.git",
        },
      });
      assert.isNull(unknown);
    }).pipe(Effect.provide(apiLayer));
  });

  it.effect("keeps disabled hosts visible with accounts so users can re-enable them", () => {
    const { apiLayer } = makeHarness({ env: {}, hasCli: false });
    return Effect.gen(function* () {
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      yield* settings.update({
        sourceControlHosts: {
          cnb: {
            hosts: { "cnb.cool": { enabled: false } },
          },
        },
      });
      const discovery = yield* CnbSourceControlProvider.makeDiscovery;
      const item = yield* discovery.probe("/repo");
      assert.strictEqual(item.status, "available");
      assert.isNull(Option.getOrNull(item.version));
      assert.strictEqual(item.auth.status, "unauthenticated");
      assert.deepStrictEqual(item.auth.accounts, [
        {
          host: "cnb.cool",
          account: "cnb.cool",
          active: false,
          authenticated: false,
          error: "turned off in Settings.",
        },
      ]);
    }).pipe(Effect.provide(apiLayer));
  });

  it.effect("refines self-hosted CNB remotes configured in Settings", () => {
    const { apiLayer } = makeHarness({ env: {} });
    return Effect.gen(function* () {
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      yield* settings.update({
        sourceControlHosts: { cnb: { tokens: { "git.company.test": "tok_internal" } } },
      });
      const discovery = yield* CnbSourceControlProvider.makeDiscovery;
      const refined = yield* discovery.refineUnknownRemote({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("unknown"),
            name: "git.company.test",
            baseUrl: "https://git.company.test",
          },
          remoteName: "origin",
          remoteUrl: "https://git.company.test/team/app.git",
        },
      });
      assert.deepStrictEqual(refined, {
        kind: SourceControlProviderKind.make("cnb"),
        name: "CNB Self-Hosted",
        baseUrl: "https://git.company.test",
      });
    }).pipe(Effect.provide(apiLayer));
  });

  it.effect(
    "lists, fetches, creates PRs, creates repos under nested groups, and resolves links",
    () => {
      const seenBodies: Array<unknown> = [];
      const { apiLayer } = makeHarness({
        handler: ({ url, method, bodyText }) => {
          if (bodyText) seenBodies.push(JSON.parse(bodyText));
          if (url === "https://api.cnb.cool/org/sub/app/-/pulls/42") {
            return { status: 200, body: JSON.stringify(PULL_42) };
          }
          if (url === "https://api.cnb.cool/org/sub/app/-/pull-in-batch?n=42") {
            return { status: 200, body: JSON.stringify([PULL_42]) };
          }
          if (url.startsWith("https://api.cnb.cool/org/sub/app/-/pulls?")) {
            return { status: 200, body: JSON.stringify([PULL_42]) };
          }
          if (url === "https://api.cnb.cool/org/sub/app/-/pulls" && method === "POST") {
            return { status: 201, body: JSON.stringify(PULL_42) };
          }
          if (url === "https://api.cnb.cool/org/sub/-/repos" && method === "POST") {
            return { status: 201, body: "" };
          }
          if (url === "https://api.cnb.cool/org/sub/new-app") {
            return {
              status: 200,
              body: JSON.stringify({
                path: "org/sub/new-app",
                web_url: "https://cnb.cool/org/sub/new-app",
              }),
            };
          }
          if (url === "https://api.cnb.corp:2222/team/app") {
            return {
              status: 200,
              body: JSON.stringify({
                path: "team/app",
                web_url: "https://cnb.corp:2222/team/app",
              }),
            };
          }
          if (url === "https://api.cnb.cool/org/sub/app/-/issues/9") {
            return {
              status: 200,
              body: JSON.stringify({
                number: "9",
                title: "Issue 9",
                body: "Issue details",
                state: "open",
              }),
            };
          }
          return { status: 404, body: "{}" };
        },
      });
      return Effect.gen(function* () {
        const provider = yield* CnbSourceControlProvider.make;
        const ctx: SourceControlProvider.SourceControlProviderContext = {
          provider: {
            kind: SourceControlProviderKind.make("cnb"),
            name: "CNB",
            baseUrl: "https://cnb.cool",
          },
          remoteName: "origin",
          remoteUrl: REMOTE,
        };
        const pr = yield* provider.getChangeRequest({
          cwd: "/repo",
          context: ctx,
          reference: "42",
        });
        assert.strictEqual(pr.number, 42);
        assert.strictEqual(pr.url, "https://cnb.cool/org/sub/app/-/pulls/42");
        assert.strictEqual(pr.headRefName, "feat/x");
        assert.strictEqual(pr.isCrossRepository, true);

        const listed = yield* provider.listChangeRequests({
          cwd: "/repo",
          context: ctx,
          headSelector: "feat/x",
          state: "open",
        });
        assert.strictEqual(listed.length, 1);

        yield* provider.createChangeRequest({
          cwd: "/repo",
          context: ctx,
          baseRefName: "main",
          headSelector: "feat/x",
          source: { repository: "fork/app", refName: "feat/x" },
          title: "Add feature",
          bodyFile: "/tmp/body.md",
        });
        assert.deepStrictEqual(seenBodies[0], {
          title: "Add feature",
          head: "feat/x",
          base: "main",
          body: "Body text",
          head_repo: "fork/app",
        });

        const createdRepo = yield* provider.createRepository({
          cwd: "/repo",
          repository: "org/sub/new-app",
          visibility: "private",
        });
        assert.deepStrictEqual(createdRepo, {
          nameWithOwner: "org/sub/new-app",
          url: "https://cnb.cool/org/sub/new-app.git",
          sshUrl: "git@cnb.cool:org/sub/new-app.git",
        });
        assert.deepStrictEqual(seenBodies[1], { name: "new-app", visibility: "private" });

        const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
        yield* settings.update({
          sourceControlHosts: { cnb: { tokens: { "cnb.corp:2222": "tok_corp" } } },
        });
        const cloneUrlsWithPort = yield* provider.getRepositoryCloneUrls({
          cwd: "/repo",
          host: "cnb.corp:2222",
          repository: "team/app",
        });
        assert.deepStrictEqual(cloneUrlsWithPort, {
          nameWithOwner: "team/app",
          url: "https://cnb.corp:2222/team/app.git",
          sshUrl: "ssh://git@cnb.corp:2222/team/app.git",
        });

        const issueLink = provider.resolveLink?.({
          cwd: "/repo",
          url: new URL("https://cnb.cool/org/sub/app/-/issues/9"),
        });
        assert.isDefined(issueLink);
        assert.deepStrictEqual(yield* issueLink!, { title: "Issue 9", body: "Issue details" });
        assert.isUndefined(
          provider.resolveLink?.({
            cwd: "/repo",
            url: new URL("https://other.example/org/sub/app/-/issues/9"),
          }),
        );
      }).pipe(Effect.provide(apiLayer));
    },
  );

  it.effect(
    "refuses to overwrite an unrelated pr-<n> branch on cross-repo checkout without force",
    () => {
      const gitCalls: Array<ReadonlyArray<string>> = [];
      const { apiLayer } = makeHarness({
        handler: ({ url }) =>
          url.includes("pull-in-batch")
            ? { status: 200, body: JSON.stringify([PULL_42]) }
            : { status: 200, body: JSON.stringify(PULL_42) },
        git: {
          listLocalBranchNames: () => Effect.succeed(["main", "pr-42"]),
          readConfigValue: (_cwd, key) => Effect.succeed(key === OWNER_KEY ? null : null),
          execute: ({ args }) => {
            gitCalls.push(args);
            return Effect.succeed({
              exitCode: 0 as never,
              stdout: "",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          },
        },
      });
      return Effect.gen(function* () {
        const provider = yield* CnbSourceControlProvider.make;
        const err = yield* Effect.flip(
          provider.checkoutChangeRequest({
            cwd: "/repo",
            context: {
              provider: {
                kind: SourceControlProviderKind.make("cnb"),
                name: "CNB",
                baseUrl: "https://cnb.cool",
              },
              remoteName: "origin",
              remoteUrl: REMOTE,
            },
            reference: "https://cnb.cool/org/sub/app/-/pulls/42",
          }),
        );
        assert.include(err.detail, "was not made for pull request #42");
        assert.strictEqual(gitCalls.length, 1);
        assert.strictEqual(gitCalls[0]?.[0], "fetch");
      }).pipe(Effect.provide(apiLayer));
    },
  );
});
