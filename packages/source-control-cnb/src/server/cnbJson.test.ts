import { describe, expect, it } from "vite-plus/test";

import {
  assembleFilesPatch,
  buildSnFromUrl,
  checksStateOf,
  normalizeCompareFiles,
  normalizePullFiles,
  parseCnbNumber,
  pullStateOf,
  toActivityComments,
  toChecks,
  toIssueDetail,
  toIssueSummary,
  toPullReviewThreads,
  toReviewCommentPayload,
} from "./cnbJson.ts";

describe("cnbJson", () => {
  it("parses CNB string/number PR & issue numbers and merged pull state", () => {
    expect(parseCnbNumber("35")).toBe(35);
    expect(parseCnbNumber(12)).toBe(12);
    expect(parseCnbNumber("0")).toBeNull();
    expect(parseCnbNumber("abc")).toBeNull();

    expect(pullStateOf({ state: "closed", is_merged: true, mergeable_state: "merged" })).toBe(
      "merged",
    );
    expect(pullStateOf({ state: "closed", is_merged: false })).toBe("closed");
    expect(pullStateOf({ state: "open" })).toBe("open");
  });

  it("assembles unified git patches with renames, additions, deletions, and omitted binary stats", () => {
    const compareFiles = normalizeCompareFiles([
      {
        path: "src/renamed.ts",
        previous_filename: "src/old.ts",
        status: "renamed",
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
    ]);
    const renameMap = new Map(compareFiles.map((file) => [file.newPath, file.oldPath] as const));
    const pullFiles = normalizePullFiles(
      [
        {
          filename: "src/renamed.ts",
          status: "rename",
          additions: 1,
          deletions: 1,
          patch: "@@ -1 +1 @@\n-old\n+new",
        },
        {
          filename: "assets/logo.png",
          status: "add",
          additions: 1,
          deletions: 0,
          patch: "",
        },
        {
          filename: "old name.txt",
          status: "delete",
          additions: 0,
          deletions: 2,
          patch: "@@ -1,2 +0,0 @@\n-a\n-b",
        },
      ],
      renameMap,
    );

    const assembled = assembleFilesPatch(pullFiles);
    expect(assembled.truncated).toBe(true);
    expect(assembled.omittedFileStats).toEqual([
      { path: "assets/logo.png", additions: 1, deletions: 0 },
    ]);
    expect(assembled.patch).toContain("diff --git a/src/old.ts b/src/renamed.ts");
    expect(assembled.patch).toContain("rename from src/old.ts");
    expect(assembled.patch).toContain("new file mode 100644");
    expect(assembled.patch).toContain("deleted file mode 100644");
  });

  it("maps CNB build logs and commit statuses to checks and rolls up state", () => {
    const headSha = "abcdef1234567890";
    const checks = toChecks({
      headSha,
      host: "cnb.cool",
      repository: "cnb/docs",
      builds: {
        data: [
          {
            sn: "cnb-123-abc",
            sha: headSha,
            status: "error",
            title: "CI Build",
            event: "pull_request",
            createTime: "2026-05-15T11:50:06.000Z",
          },
          {
            sn: "cnb-old",
            sha: "0000000",
            status: "success",
            title: "Stale Build",
          },
        ],
      },
      statuses: {
        statuses: [
          {
            context: "lint",
            state: "success",
            description: "All good",
            target_url: "https://cnb.cool/cnb/docs/-/build/logs/cnb-lint-1",
            updated_at: "2026-05-15T11:51:00.000Z",
          },
        ],
      },
    });
    expect(checks).toHaveLength(2);
    expect(checks[0]).toMatchObject({
      name: "CI Build",
      status: "failure",
      nativeId: "sn:cnb-123-abc",
    });
    expect(checksStateOf(checks)).toBe("failing");
    expect(buildSnFromUrl("https://cnb.cool/cnb/docs/-/build/logs/cnb-123-abc")).toBe(
      "cnb-123-abc",
    );
  });

  it("groups review comments into inline threads and formats line review payloads", () => {
    const threads = toPullReviewThreads({
      pageUrl: "https://cnb.cool/cnb/docs/-/pulls/1",
      headSha: "sha-new",
      viewer: "alice",
      reviewEntries: [
        {
          reviewId: "rev-1",
          comments: [
            {
              id: "c2",
              reply_to_comment_id: "c1",
              body: "Done",
              author: { username: "alice" },
              created_at: "2026-05-01T10:05:00Z",
            },
            {
              id: "c1",
              path: "src/app.ts",
              start_line: 10,
              end_line: 12,
              start_side: "right",
              end_side: "right",
              commit_hash: "sha-old",
              body: "Fix this",
              author: { username: "bob" },
              created_at: "2026-05-01T10:00:00Z",
            },
          ],
        },
      ],
    });
    expect(threads).toHaveLength(1);
    expect(threads[0]?.id).toBe("rev-1:c1");
    expect(threads[0]?.line).toBe(12);
    expect(threads[0]?.isOutdated).toBe(true);
    expect(threads[0]?.comments.map((c) => c.id)).toEqual(["rev-1:c1", "rev-1:c2"]);
    expect(threads[0]?.comments[1]?.canEdit).toBe(true);

    expect(
      toReviewCommentPayload({
        path: "src/app.ts",
        body: "Range note",
        startPosition: { kind: "context", side: "left", oldLine: 4, newLine: 4 },
        position: { kind: "context", side: "left", oldLine: 7, newLine: 7 },
      }),
    ).toEqual({
      subject_type: "line",
      path: "src/app.ts",
      body: "Range note",
      start_line: 4,
      start_side: "left",
      end_line: 7,
      end_side: "left",
    });

    const activity = toActivityComments({
      issueComments: [
        {
          id: "ic-1",
          body: "Hello",
          author: { username: "alice" },
          created_at: "2026-05-01T09:00:00Z",
        },
      ],
      reviews: [
        {
          id: "rev-1",
          state: "approved",
          body: "LGTM",
          author: { username: "bob" },
          created_at: "2026-05-01T10:00:00Z",
        },
      ],
      pageUrl: "https://cnb.cool/cnb/docs/-/pulls/1",
      viewer: "alice",
    });
    expect(activity.map((c) => c.kind)).toEqual(["issue-comment", "review"]);
  });

  it("maps CNB issues with string numbers and state reasons", () => {
    const issue = {
      number: "40",
      title: "orca probe",
      body: "Details",
      state: "closed",
      state_reason: "not_planned",
      author: { username: "cj-jssh", nickname: "旧市拾荒" },
      created_at: "2026-11-23T05:57:40Z",
      updated_at: "2026-11-23T05:58:40Z",
      closed_at: "2026-11-23T05:58:40Z",
      comment_count: 1,
    };
    const summary = toIssueSummary(issue, "cnb.cool", "cnb/docs");
    expect(summary).toMatchObject({
      key: "40",
      displayKey: "#40",
      state: { category: "closed", name: "Closed as not planned", closeReason: "not_planned" },
      url: "https://cnb.cool/cnb/docs/-/issues/40",
    });
    const detail = toIssueDetail({
      issue,
      host: "cnb.cool",
      scope: "cnb/docs",
      viewer: "alice",
      comments: [],
      commentsCursor: null,
      events: [],
    });
    expect(detail?.body).toBe("Details");
    expect(detail?.states).toHaveLength(3);
  });
});
