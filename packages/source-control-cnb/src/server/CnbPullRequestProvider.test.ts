import { assert, describe, it } from "@effect/vitest";
import type { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import * as CnbApi from "./CnbApi.ts";
import * as CnbCredentials from "./CnbCredentials.ts";
import * as CnbPullRequestProvider from "./CnbPullRequestProvider.ts";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly accept: string | undefined;
  readonly bodyText: string;
}

function makeHarness(
  handler: (request: RecordedRequest) => {
    readonly status?: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body: string;
  },
) {
  const requests: Array<RecordedRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const bodyText =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      const recorded: RecordedRequest = {
        url: request.url,
        method: request.method,
        accept: request.headers.accept,
        bodyText,
      };
      requests.push(recorded);
      const reply = handler(recorded);
      return HttpClientResponse.fromWeb(
        request,
        new Response(reply.status === 204 ? null : reply.body, {
          status: reply.status ?? 200,
          ...(reply.headers === undefined ? {} : { headers: reply.headers }),
        }),
      );
    }),
  );

  const apiLayer = CnbApi.layer.pipe(
    Layer.provideMerge(CnbCredentials.layer),
    Layer.provideMerge(TestSourceControlHost.layer()),
    Layer.provideMerge(FileSystem.layerNoop({})),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, { CNB_TOKEN: "tok" })),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, "/nonexistent-home")),
    Layer.provideMerge(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
    Layer.provideMerge(Layer.succeed(SpawnExecutableResolution, () => undefined)),
  );

  const runWithProvider = <A>(
    effect: (
      provider: Effect.Success<typeof CnbPullRequestProvider.make>,
    ) => Effect.Effect<A, PullRequestProviderError>,
  ) => CnbPullRequestProvider.make.pipe(Effect.flatMap(effect), Effect.provide(apiLayer));

  return { requests, runWithProvider };
}

describe("CnbPullRequestProvider", () => {
  it.effect("lists merged PRs distinctly from closed and paginates with resumeAfter", () =>
    Effect.gen(function* () {
      const { requests, runWithProvider } = makeHarness(({ url }) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/org/sub/app/-/pulls") {
          return {
            headers: { "x-cnb-total": "4" },
            body: JSON.stringify([
              {
                number: "40",
                title: "Merged one",
                state: "closed",
                is_merged: true,
                mergeable_state: "merged",
                author: { username: "alice" },
                base: { ref: "main" },
                head: { ref: "feat/a" },
                created_at: "2026-05-01T08:00:00Z",
                updated_at: "2026-05-01T12:00:00Z",
                closed_at: "2026-05-01T12:00:00Z",
              },
              {
                number: "39",
                title: "Abandoned one",
                state: "closed",
                is_merged: false,
                mergeable_state: "closed",
                author: { username: "bob" },
                base: { ref: "main" },
                head: { ref: "feat/b" },
                created_at: "2026-05-01T07:00:00Z",
                updated_at: "2026-05-01T11:00:00Z",
                closed_at: "2026-05-01T11:00:00Z",
              },
              {
                number: "38",
                title: "Merged two",
                state: "closed",
                is_merged: true,
                mergeable_state: "merged",
                author: { username: "carol" },
                base: { ref: "main" },
                head: { ref: "feat/c" },
                created_at: "2026-05-01T06:00:00Z",
                updated_at: "2026-05-01T10:00:00Z",
                closed_at: "2026-05-01T10:00:00Z",
              },
            ]),
          };
        }
        if (parsed.pathname === "/org/sub/app/-/pull-in-batch") {
          return {
            body: JSON.stringify([
              {
                number: "40",
                title: "Merged one",
                state: "closed",
                is_merged: true,
                base: { ref: "main" },
                head: { ref: "feat/a" },
                reviewers: [{ username: "reviewer-1" }],
              },
              {
                number: "38",
                title: "Merged two",
                state: "closed",
                is_merged: true,
                base: { ref: "main" },
                head: { ref: "feat/c" },
                reviewers: [{ username: "alice" }],
              },
            ]),
          };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const firstPage = yield* runWithProvider((provider) =>
        provider.listChangeRequests({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/sub/app",
          state: "merged",
          involvement: "authored",
          viewer: "alice",
          limit: 1,
        }),
      );
      assert.deepEqual(
        firstPage.items.map((item) => item.number),
        [40],
      );
      assert.deepEqual(firstPage.items[0]?.reviewRequestLogins, ["reviewer-1"]);
      assert.strictEqual(firstPage.continues, true);
      assert.strictEqual(firstPage.truncated, true);
      assert.strictEqual(firstPage.resumeAfter, "p1");
      const firstUrl = new URL(requests[0]!.url);
      assert.strictEqual(firstUrl.searchParams.get("state"), "closed");
      assert.strictEqual(firstUrl.searchParams.get("authors"), "alice");

      const secondPage = yield* runWithProvider((provider) =>
        provider.listChangeRequests({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/sub/app",
          state: "merged",
          involvement: "all",
          viewer: "alice",
          limit: 2,
          cursor: {
            updatedBefore: "2026-05-01T12:00:00.000Z",
            delivered: 1,
            seenAt: [40],
            resumeAfter: firstPage.resumeAfter,
          },
        }),
      );
      assert.deepEqual(
        secondPage.items.map((item) => item.number),
        [38],
      );
      assert.deepEqual(secondPage.items[0]?.reviewRequestLogins, ["alice"]);
      assert.strictEqual(secondPage.continues, false);
      assert.strictEqual(secondPage.truncated, false);
    }),
  );

  it.effect("reads PR detail with batch timestamps, file counts, settings, and checks", () =>
    Effect.gen(function* () {
      const { runWithProvider } = makeHarness(({ url }) => {
        const path = new URL(url).pathname;
        if (path === "/org/sub/app/-/pulls/42") {
          return {
            body: JSON.stringify({
              number: "42",
              title: "Ship CNB",
              body: "Details",
              state: "open",
              is_wip: false,
              is_merged: false,
              mergeable_state: "mergeable",
              author: { username: "alice", nickname: "Alice" },
              reviewers: [{ review_state: "approved", user: { username: "bob" } }],
              base: { ref: "refs/heads/main", sha: "base-1", repo: { path: "org/sub/app" } },
              head: { ref: "refs/heads/feat/cnb", sha: "head-1", repo: { path: "org/sub/app" } },
              labels: [{ name: "enhancement", color: "#00ff00" }],
            }),
          };
        }
        if (path === "/org/sub/app/-/pull-in-batch") {
          return {
            body: JSON.stringify([
              {
                number: "42",
                title: "Ship CNB",
                state: "open",
                base: { ref: "main" },
                head: { ref: "feat/cnb" },
                created_at: "2026-05-01T09:00:00Z",
                updated_at: "2026-05-01T11:30:00Z",
              },
            ]),
          };
        }
        if (path === "/org/sub/app/-/pulls/42/files") {
          return {
            body: JSON.stringify([
              { filename: "src/a.ts", status: "add", additions: 12, deletions: 0, patch: "@@..." },
              {
                filename: "src/b.ts",
                status: "modify",
                additions: 3,
                deletions: 5,
                patch: "@@...",
              },
            ]),
          };
        }
        if (path === "/org/sub/app/-/settings/pull-request") {
          return {
            body: JSON.stringify({
              allow_merge_commit_merge: true,
              allow_squash_merge: true,
              allow_rebase_merge: false,
            }),
          };
        }
        if (path === "/org/sub/app/-/pulls/42/commit-statuses") {
          return { body: JSON.stringify({ sha: "head-1", statuses: [] }) };
        }
        if (path === "/org/sub/app/-/build/logs") {
          return {
            body: JSON.stringify({
              data: [
                {
                  sn: "cnb-sn-9",
                  sha: "head-1",
                  status: "error",
                  title: "ci",
                  event: "pull_request",
                },
              ],
            }),
          };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const detail = yield* runWithProvider((provider) =>
        provider.getChangeRequest({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/sub/app",
          number: 42,
        }),
      );
      assert.strictEqual(detail.createdAt, "2026-05-01T09:00:00.000Z");
      assert.strictEqual(detail.updatedAt, "2026-05-01T11:30:00.000Z");
      assert.strictEqual(detail.additions, 15);
      assert.strictEqual(detail.deletions, 5);
      assert.strictEqual(detail.changedFiles, 2);
      assert.strictEqual(detail.reviewDecision, "approved");
      assert.strictEqual(detail.checksState, "failing");
      assert.deepEqual(detail.mergeCapabilities, {
        merge: true,
        squash: true,
        rebase: false,
        "fast-forward": false,
      });
      assert.deepEqual(detail.viewerPermissions.actions, ["merge", "close"]);
    }),
  );

  it.effect("reads activity threads, replies to threads, and updates both comment types", () =>
    Effect.gen(function* () {
      const { requests, runWithProvider } = makeHarness(({ url }) => {
        const path = new URL(url).pathname;
        if (path === "/user") return { body: '{"username":"alice"}' };
        if (path === "/org/app/-/pulls/7") {
          return {
            body: JSON.stringify({
              number: "7",
              title: "PR",
              state: "open",
              author: { username: "alice" },
              base: { ref: "main", sha: "base-sha" },
              head: { ref: "feat", sha: "head-sha" },
            }),
          };
        }
        if (path === "/org/app/-/pulls/7/comments") {
          return {
            body: JSON.stringify([
              {
                id: "101",
                author: { username: "alice" },
                body: "Top comment",
                created_at: "2026-05-01T10:00:00Z",
              },
            ]),
          };
        }
        if (path === "/org/app/-/pulls/7/reviews") {
          return {
            body: JSON.stringify([
              {
                id: "20",
                author: { username: "bob" },
                body: "Looks good",
                state: "approved",
                created_at: "2026-05-01T11:00:00Z",
              },
            ]),
          };
        }
        if (path === "/org/app/-/pulls/7/reviews/20/comments") {
          return {
            body: JSON.stringify([
              {
                id: "301",
                review_id: "20",
                author: { username: "bob" },
                body: "Rename variable",
                path: "src/a.ts",
                end_line: 12,
                end_side: "right",
                commit_hash: "head-sha",
                created_at: "2026-05-01T11:01:00Z",
              },
              {
                id: "302",
                review_id: "20",
                reply_to_comment_id: "301",
                author: { username: "alice" },
                body: "Fixed",
                path: "src/a.ts",
                end_line: 12,
                end_side: "right",
                commit_hash: "head-sha",
                created_at: "2026-05-01T11:02:00Z",
              },
            ]),
          };
        }
        if (path === "/org/app/-/pulls/7/commits") {
          return {
            body: JSON.stringify([
              {
                sha: "abc123",
                commit: {
                  message: "feat: cnb",
                  author: { name: "Alice", date: "2026-05-01T09:50:00Z" },
                },
              },
            ]),
          };
        }
        return { body: "{}" };
      });

      const activity = yield* runWithProvider((provider) =>
        provider.getChangeRequestActivity({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 7,
        }),
      );
      assert.strictEqual(activity.commentCount, 2);
      assert.strictEqual(activity.comments[0]?.canEdit, true);
      assert.strictEqual(activity.reviewThreads.length, 1);
      assert.strictEqual(activity.reviewThreads[0]?.id, "20:301");
      assert.strictEqual(activity.reviewThreads[0]?.comments.length, 2);
      assert.strictEqual(activity.reviewThreads[0]?.comments[1]?.canEdit, true);
      assert.strictEqual(activity.commits[0]?.oid, "abc123");

      yield* runWithProvider((provider) =>
        Effect.all([
          provider.replyToThread({
            cwd: "/repo",
            host: "cnb.cool",
            repository: "org/app",
            number: 7,
            threadId: "20:301",
            body: "Done",
          }),
          provider.updateComment!({
            cwd: "/repo",
            host: "cnb.cool",
            repository: "org/app",
            number: 7,
            commentId: "101",
            kind: "issue-comment",
            body: "Edited",
          }),
          provider.updateComment!({
            cwd: "/repo",
            host: "cnb.cool",
            repository: "org/app",
            number: 7,
            commentId: "20:302",
            kind: "review-comment",
            body: "Edited reply",
          }),
        ]),
      );

      const mutations = requests.slice(-3);
      assert.strictEqual(mutations[0]?.method, "POST");
      assert.isTrue(mutations[0]!.url.endsWith("/org/app/-/pulls/7/reviews/20/replies"));
      assert.deepEqual(JSON.parse(mutations[0]!.bodyText), {
        reply_to_comment_id: "301",
        body: "Done",
      });
      assert.strictEqual(mutations[1]?.method, "PATCH");
      assert.isTrue(mutations[1]!.url.endsWith("/org/app/-/pulls/7/comments/101"));
      assert.strictEqual(mutations[2]?.method, "PATCH");
      assert.isTrue(mutations[2]!.url.endsWith("/org/app/-/pulls/7/reviews/20/comments/302"));
    }),
  );

  it.effect(
    "enriches renamed files in getDiff, exposes file revisions, and reads raw contents",
    () =>
      Effect.gen(function* () {
        const { runWithProvider } = makeHarness(({ url, accept }) => {
          const path = new URL(url).pathname;
          if (path === "/org/app/-/pulls/5/files") {
            return {
              body: JSON.stringify([
                {
                  filename: "src/new name.ts",
                  status: "rename",
                  additions: 1,
                  deletions: 1,
                  patch: "@@ -1 +1 @@\n-old\n+new",
                  sha: "blob-1",
                },
                {
                  filename: "src/deleted.ts",
                  status: "delete",
                  additions: 0,
                  deletions: 2,
                  patch: "@@ -1,2 +0,0 @@\n-a\n-b",
                },
              ]),
            };
          }
          if (path === "/org/app/-/pulls/5") {
            return {
              body: JSON.stringify({
                number: "5",
                title: "Rename",
                state: "open",
                base: { ref: "main", sha: "base-sha" },
                head: { ref: "feat", sha: "head-sha" },
              }),
            };
          }
          if (path === "/org/app/-/git/compare/base-sha...head-sha") {
            return {
              body: JSON.stringify({
                files: [
                  { path: "src/new name.ts", previous_filename: "src/old.ts", status: "rename" },
                ],
              }),
            };
          }
          if (path === "/org/app/-/git/raw/base-sha/src/old.ts" && accept === "*/*") {
            return { body: "old\n" };
          }
          if (path === "/org/app/-/git/raw/head-sha/src/new%20name.ts" && accept === "*/*") {
            return { body: "new\n" };
          }
          return { status: 404, body: '{"errmsg":"not found"}' };
        });

        const [diff, paths, revisions, contents] = yield* runWithProvider((provider) =>
          Effect.all([
            provider.getDiff({
              cwd: "/repo",
              host: "cnb.cool",
              repository: "org/app",
              number: 5,
            }),
            provider.getDiffFilePaths!({
              cwd: "/repo",
              host: "cnb.cool",
              repository: "org/app",
              number: 5,
            }),
            provider.getFileRevisions!({
              cwd: "/repo",
              host: "cnb.cool",
              repository: "org/app",
              number: 5,
              paths: ["src/new name.ts", "src/deleted.ts"],
            }),
            provider.getDiffFileContents!({
              cwd: "/repo",
              host: "cnb.cool",
              repository: "org/app",
              number: 5,
              changeType: "rename-changed",
              oldPath: "src/old.ts",
              newPath: "src/new name.ts",
            }),
          ]),
        );

        assert.include(diff.patch, "rename from src/old.ts");
        assert.include(diff.patch, "rename to src/new name.ts");
        assert.deepEqual(paths.files, [
          { oldPath: "src/old.ts", newPath: "src/new name.ts" },
          { oldPath: "src/deleted.ts", newPath: "src/deleted.ts" },
        ]);
        assert.strictEqual(revisions.revisions.get("src/new name.ts"), "blob-1");
        assert.strictEqual(revisions.revisions.get("src/deleted.ts"), "");
        assert.deepEqual(contents, { oldContents: "old\n", newContents: "new\n" });
      }),
  );

  it.effect("reads slash-branch fallback and cross-repo fork file contents", () =>
    Effect.gen(function* () {
      const { runWithProvider } = makeHarness(({ url }) => {
        const path = new URL(url).pathname;
        if (path === "/org/app/-/pulls/12") {
          return {
            body: JSON.stringify({
              number: "12",
              title: "Fork slash ref",
              state: "open",
              base: { ref: "refs/heads/release/v1", repo: { path: "org/app" } },
              head: { ref: "refs/heads/feat/login", repo: { path: "contributor/app" } },
            }),
          };
        }
        if (path === "/org/app/-/git/raw/release/v1/src/index.ts") {
          return { body: "base content\n" };
        }
        if (path === "/contributor/app/-/git/raw/feat/login/src/index.ts") {
          return { body: "fork content\n" };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const contents = yield* runWithProvider((provider) =>
        provider.getDiffFileContents!({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 12,
          changeType: "change",
          oldPath: "src/index.ts",
          newPath: "src/index.ts",
        }),
      );
      assert.deepEqual(contents, {
        oldContents: "base content\n",
        newContents: "fork content\n",
      });
    }),
  );

  it.effect("fetches failing build stage logs and handles missing build SN", () =>
    Effect.gen(function* () {
      const { runWithProvider } = makeHarness(({ url }) => {
        const path = new URL(url).pathname;
        if (path === "/org/app/-/build/status/cnb-sn-1") {
          return {
            body: JSON.stringify({
              status: "error",
              pipelinesStatus: {
                "pipeline-1": {
                  id: "pipeline-1",
                  name: "CI",
                  status: "error",
                  stages: [
                    { id: "stage-0", name: "lint", status: "success" },
                    { id: "stage-1", name: "test", status: "error" },
                  ],
                },
              },
            }),
          };
        }
        if (path === "/org/app/-/build/logs/stage/cnb-sn-1/pipeline-1/stage-1") {
          return {
            body: JSON.stringify({
              id: "stage-1",
              name: "test",
              status: "error",
              content: ["line 1", "line 2", "FAIL src/app.test.ts"],
              error: "exit code 1",
            }),
          };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const logs = yield* runWithProvider((provider) =>
        provider.getCheckLogs!({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          checks: [
            {
              name: "test",
              url: "https://cnb.cool/org/app/-/build/logs/cnb-sn-1",
              nativeId: "sn:cnb-sn-1",
            },
            {
              name: "external-status",
              url: "https://status.example.test/1",
            },
          ],
          tailLines: 2,
        }),
      );

      assert.strictEqual(logs[0]?.log, "FAIL src/app.test.ts\nERROR: exit code 1");
      assert.strictEqual(logs[0]?.truncated, true);
      assert.strictEqual(logs[1]?.log, null);
      assert.include(logs[1]?.detail ?? "", "build log ID");
    }),
  );

  it.effect("runs merge, close, reopen, and same-repo delete-branch actions", () =>
    Effect.gen(function* () {
      let mergeRefused = false;
      const { requests, runWithProvider } = makeHarness(({ url, method }) => {
        const path = new URL(url).pathname;
        if (path === "/org/app/-/pulls/11" && method === "GET") {
          return {
            body: JSON.stringify({
              number: "11",
              title: "My PR",
              body: "Summary\n\nCo-authored-by: Claude <noreply@anthropic.com>",
              state: "closed",
              is_merged: true,
              base: { ref: "main", repo: { path: "org/app" } },
              head: { ref: "feat/delete-me", repo: { path: "org/app" } },
            }),
          };
        }
        if (path === "/org/app/-/pulls/12" && method === "GET") {
          return {
            body: JSON.stringify({
              number: "12",
              title: "Credits only",
              body: "Co-authored-by: Claude <noreply@anthropic.com>",
              state: "open",
              base: { ref: "main", repo: { path: "org/app" } },
              head: { ref: "feat/credits", repo: { path: "org/app" } },
            }),
          };
        }
        if (path === "/org/app/-/pulls/12/merge" && method === "PUT") {
          return { body: JSON.stringify({ merged: true, sha: "merge-sha-12" }) };
        }
        if (path === "/org/app/-/pulls/11/merge" && method === "PUT") {
          return mergeRefused
            ? { body: JSON.stringify({ merged: false, message: "Blocked by review" }) }
            : { body: JSON.stringify({ merged: true, sha: "merge-sha" }) };
        }
        if (path === "/org/app/-/pulls/11" && method === "PATCH") {
          return {
            body: JSON.stringify({
              number: "11",
              title: "My PR",
              state: "closed",
              is_merged: false,
              base: { ref: "main" },
              head: { ref: "feat/delete-me" },
              updated_at: "2026-05-01T13:00:00Z",
              closed_at: "2026-05-01T13:00:00Z",
            }),
          };
        }
        if (path === "/org/app/-/git/branches/feat/delete-me" && method === "DELETE") {
          return { status: 204, body: "" };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      yield* runWithProvider((provider) =>
        provider.runAction({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 11,
          action: "merge",
          mergeMethod: "squash",
          removeAgentCreditsOnMerge: true,
        }),
      );
      const mergeCall = requests.find((req) => req.method === "PUT");
      assert.deepEqual(JSON.parse(mergeCall!.bodyText), {
        merge_style: "squash",
        commit_title: "My PR (#11)",
        commit_message: "Summary",
      });

      yield* runWithProvider((provider) =>
        provider.runAction({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 11,
          action: "merge",
          mergeMethod: "fast-forward",
          removeAgentCreditsOnMerge: true,
        }),
      );
      const fastForwardCall = requests.filter((req) => req.method === "PUT").at(-1);
      assert.deepEqual(JSON.parse(fastForwardCall!.bodyText), {
        merge_style: "fast_forward",
      });

      yield* runWithProvider((provider) =>
        provider.runAction({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 12,
          action: "merge",
          mergeMethod: "squash",
          removeAgentCreditsOnMerge: true,
        }),
      );
      const creditsOnlyCall = requests.filter((req) => req.method === "PUT").at(-1);
      assert.deepEqual(JSON.parse(creditsOnlyCall!.bodyText), {
        merge_style: "squash",
        commit_title: "Credits only (#12)",
        commit_message: "",
      });

      mergeRefused = true;
      const refused = yield* runWithProvider((provider) =>
        provider.runAction({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 11,
          action: "merge",
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(refused.detail, "Blocked by review");

      const closed = yield* runWithProvider((provider) =>
        provider.runAction({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 11,
          action: "close",
        }),
      );
      assert.strictEqual(closed ? closed.state : undefined, "closed");

      yield* runWithProvider((provider) =>
        provider.runAction({
          cwd: "/repo",
          host: "cnb.cool",
          repository: "org/app",
          number: 11,
          action: "delete-branch",
        }),
      );
      assert.isTrue(
        requests.some(
          (req) =>
            req.method === "DELETE" && req.url.endsWith("/org/app/-/git/branches/feat/delete-me"),
        ),
      );
    }),
  );
});
