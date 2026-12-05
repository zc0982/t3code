import { assert, describe, it } from "@effect/vitest";
import type { IssueTrackerError } from "@t3tools/source-control-core/server/IssueTracker";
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
import * as CnbIssueTracker from "./CnbIssueTracker.ts";

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly bodyText: string;
}

function makeHarness(
  handler: (request: RecordedRequest) => {
    readonly status?: number;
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
        bodyText,
      };
      requests.push(recorded);
      const reply = handler(recorded);
      return HttpClientResponse.fromWeb(
        request,
        new Response(reply.body, { status: reply.status ?? 200 }),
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

  const runWithTracker = <A>(
    effect: (
      tracker: Effect.Success<typeof CnbIssueTracker.make>,
    ) => Effect.Effect<A, IssueTrackerError>,
  ) => CnbIssueTracker.make.pipe(Effect.flatMap(effect), Effect.provide(apiLayer));

  return { requests, runWithTracker };
}

describe("CnbIssueTracker", () => {
  it.effect("never sends state=all and merge-paginates open and closed issues", () =>
    Effect.gen(function* () {
      const { requests, runWithTracker } = makeHarness(({ url }) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/org/sub/app/-/issues") {
          const state = parsed.searchParams.get("state");
          if (state === null || state === "all") {
            return { status: 400, body: '{"errmsg":"state=all rejected"}' };
          }
          if (state === "open") {
            return {
              body: JSON.stringify([
                {
                  number: "12",
                  title: "Open newest",
                  state: "open",
                  created_at: "2026-05-01T10:00:00Z",
                  updated_at: "2026-05-01T14:00:00Z",
                },
                {
                  number: "10",
                  title: "Open older",
                  state: "open",
                  created_at: "2026-05-01T08:00:00Z",
                  updated_at: "2026-05-01T11:00:00Z",
                },
              ]),
            };
          }
          if (state === "closed") {
            return {
              body: JSON.stringify([
                {
                  number: "11",
                  title: "Closed middle",
                  state: "closed",
                  state_reason: "not_planned",
                  created_at: "2026-05-01T09:00:00Z",
                  updated_at: "2026-05-01T13:00:00Z",
                  closed_at: "2026-05-01T13:00:00Z",
                },
              ]),
            };
          }
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const page1 = yield* runWithTracker((tracker) =>
        tracker.listIssues({
          cwd: "/repo",
          host: "cnb.cool",
          scope: "org/sub/app",
          involvement: "all",
          state: "all",
          sort: "updated",
          limit: 2,
          query: "middle",
        }),
      );
      assert.deepEqual(
        page1.items.map((item) => item.key),
        ["12", "11"],
      );
      assert.strictEqual(page1.items[1]?.state.closeReason, "not_planned");
      assert.isNotNull(page1.nextCursor);
      assert.isTrue(
        requests.every((req) => {
          const state = new URL(req.url).searchParams.get("state");
          return state === "open" || state === "closed";
        }),
      );

      const page2 = yield* runWithTracker((tracker) =>
        tracker.listIssues({
          cwd: "/repo",
          host: "cnb.cool",
          scope: "org/sub/app",
          involvement: "all",
          state: "all",
          sort: "updated",
          limit: 2,
          cursor: page1.nextCursor ?? undefined,
        }),
      );
      assert.deepEqual(
        page2.items.map((item) => item.key),
        ["10"],
      );
      assert.isNull(page2.nextCursor);
    }),
  );

  it.effect("reads issue detail, activities, and paged comments", () =>
    Effect.gen(function* () {
      const pageOneComments = Array.from({ length: 50 }, (_, index) => ({
        id: String(100 - index),
        author: { username: "alice" },
        body: `Comment ${100 - index}`,
        created_at: `2026-05-01T10:${String(59 - index).padStart(2, "0")}:00Z`,
      }));
      const seenSorts: Array<string | null> = [];
      const { runWithTracker } = makeHarness(({ url }) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/user") return { body: '{"username":"alice"}' };
        if (parsed.pathname === "/org/app/-/issues/9") {
          return {
            body: JSON.stringify({
              number: "9",
              title: "Track CNB",
              body: "Need issue support",
              state: "open",
              author: { username: "alice" },
              assignees: [{ username: "bob" }],
              labels: [{ name: "bug", color: "#ff0000" }],
              comment_count: 51,
              created_at: "2026-05-01T09:00:00Z",
              updated_at: "2026-05-01T10:00:00Z",
            }),
          };
        }
        if (parsed.pathname === "/org/app/-/issues/9/comments") {
          seenSorts.push(parsed.searchParams.get("sort"));
          const page = parsed.searchParams.get("page");
          if (page === "1") return { body: JSON.stringify(pageOneComments) };
          return {
            body: JSON.stringify([
              {
                id: "50",
                author: { username: "bob" },
                body: "Older page 2 comment",
                created_at: "2026-05-01T09:30:00Z",
              },
            ]),
          };
        }
        if (parsed.pathname === "/org/app/-/issues/9/activities") {
          return {
            body: JSON.stringify([
              {
                id: "act-1",
                type: "labeled",
                actor: { username: "alice" },
                created_at: "2026-05-01T09:05:00Z",
              },
            ]),
          };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const detail = yield* runWithTracker((tracker) =>
        tracker.getIssue({
          cwd: "/repo",
          host: "cnb.cool",
          scope: "org/app",
          key: "9",
        }),
      );
      assert.strictEqual(detail.displayKey, "#9");
      assert.strictEqual(detail.viewer, "alice");
      assert.strictEqual(detail.comments.length, 50);
      assert.strictEqual(detail.comments[0]?.id, "51");
      assert.strictEqual(detail.comments[49]?.id, "100");
      assert.strictEqual(detail.commentsCursor, "2");
      assert.strictEqual(detail.events[0]?.kind, "labeled");

      const page2 = yield* runWithTracker((tracker) =>
        tracker.getComments({
          cwd: "/repo",
          host: "cnb.cool",
          scope: "org/app",
          key: "9",
          cursor: detail.commentsCursor!,
        }),
      );
      assert.deepEqual(seenSorts, ["-created", "-created"]);
      assert.strictEqual(page2.comments.length, 1);
      assert.strictEqual(page2.comments[0]?.body, "Older page 2 comment");
      assert.isNull(page2.nextCursor);
    }),
  );

  it.effect("searches server-side on involvement=mentioned and rejects invalid cursors", () =>
    Effect.gen(function* () {
      const { requests, runWithTracker } = makeHarness(({ url }) => {
        const parsed = new URL(url);
        if (parsed.pathname === "/org/app/-/issues") {
          const state = parsed.searchParams.get("state");
          if (state === "open") {
            return {
              body: JSON.stringify([
                {
                  number: "15",
                  title: "Issue mentioning alice in body",
                  state: "open",
                  created_at: "2026-05-01T10:00:00Z",
                  updated_at: "2026-05-01T12:00:00Z",
                },
              ]),
            };
          }
          return { body: "[]" };
        }
        return { status: 404, body: '{"errmsg":"not found"}' };
      });

      const mentioned = yield* runWithTracker((tracker) =>
        tracker.listIssues({
          cwd: "/repo",
          host: "cnb.cool",
          scope: "org/app",
          involvement: "mentioned",
          viewer: "alice",
          state: "open",
          sort: "updated",
          limit: 10,
        }),
      );
      assert.deepEqual(
        mentioned.items.map((item) => item.key),
        ["15"],
      );
      assert.strictEqual(new URL(requests[0]!.url).searchParams.get("keyword"), "@alice");

      const invalid = yield* runWithTracker((tracker) =>
        tracker.listIssues({
          cwd: "/repo",
          host: "cnb.cool",
          scope: "org/app",
          involvement: "all",
          state: "all",
          sort: "updated",
          limit: 10,
          cursor: "not-a-valid-cursor",
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(invalid.reason, "failed");
    }),
  );

  it.effect(
    "creates, updates, transitions state, refuses unknown states, and lists candidates",
    () =>
      Effect.gen(function* () {
        const { requests, runWithTracker } = makeHarness(({ url, method }) => {
          const path = new URL(url).pathname;
          if (path === "/org/app/-/issues" && method === "POST") {
            return {
              body: JSON.stringify({
                number: "21",
                title: "New issue",
                state: "open",
              }),
            };
          }
          if (path === "/org/app/-/issues/21" && method === "PATCH") {
            return {
              body: JSON.stringify({
                number: "21",
                title: "Renamed",
                state: "closed",
                state_reason: "not_planned",
              }),
            };
          }
          if (path === "/org/app/-/issues/21/labels" && method === "PUT") {
            return { body: "[]" };
          }
          if (path === "/org/app/-/issues/21/assignees" && method === "PATCH") {
            return { body: "{}" };
          }
          if (path === "/org/app/-/labels") {
            return { body: JSON.stringify([{ name: "bug", color: "#d73a4a" }]) };
          }
          if (path === "/org/app/-/list-members") {
            return { body: JSON.stringify([{ username: "alice", nickname: "Alice" }]) };
          }
          return { status: 404, body: '{"errmsg":"not found"}' };
        });

        const created = yield* runWithTracker((tracker) =>
          tracker.create!({
            cwd: "/repo",
            host: "cnb.cool",
            scope: "org/app",
            title: "New issue",
            body: "Details",
            labels: ["bug"],
            assignees: ["alice"],
          }),
        );
        assert.deepEqual(created, {
          key: "21",
          displayKey: "#21",
          url: "https://cnb.cool/org/app/-/issues/21",
        });

        yield* runWithTracker((tracker) =>
          Effect.all([
            tracker.update!({
              cwd: "/repo",
              host: "cnb.cool",
              scope: "org/app",
              key: "21",
              title: "Renamed",
              labels: ["bug"],
              assignees: ["alice"],
            }),
            tracker.setState!({
              cwd: "/repo",
              host: "cnb.cool",
              scope: "org/app",
              key: "21",
              state: "Closed as not planned",
            }),
          ]),
        );

        const statePatch = requests.findLast(
          (req) => req.method === "PATCH" && req.url.endsWith("/org/app/-/issues/21"),
        );
        assert.deepEqual(JSON.parse(statePatch!.bodyText), {
          state: "closed",
          state_reason: "not_planned",
        });

        const invalidState = yield* runWithTracker((tracker) =>
          tracker.setState!({
            cwd: "/repo",
            host: "cnb.cool",
            scope: "org/app",
            key: "21",
            state: "Bogus State",
          }),
        ).pipe(Effect.flip);
        assert.strictEqual(invalidState.reason, "failed");

        const candidates = yield* runWithTracker((tracker) =>
          tracker.listCandidates!({
            cwd: "/repo",
            host: "cnb.cool",
            scope: "org/app",
            query: "a",
          }),
        );
        assert.strictEqual(candidates.labels[0]?.name, "bug");
        assert.strictEqual(candidates.assignees[0]?.login, "alice");
      }),
  );
});
