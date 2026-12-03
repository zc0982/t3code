import {
  type IssueComment,
  type IssueEvent,
  type IssueLabel,
  type IssueState,
  type PullRequestActor,
  type PullRequestCheck,
  type PullRequestChecksState,
  type PullRequestComment,
  type PullRequestCommit,
  type PullRequestDiffSide,
  type PullRequestLabel,
  type PullRequestMergeability,
  type PullRequestOmittedFileStat,
  type PullRequestReviewCommentDraft,
  type PullRequestReviewDecision,
  type PullRequestReviewThread,
  type PullRequestState,
} from "@t3tools/contracts";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import {
  dedupeChecks,
  rollupCheckStatuses,
} from "@t3tools/source-control-core/server/pullRequestChecks";
import { normalizeRefName, toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import type {
  TrackerIssueDetail,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import type { ProviderCheck } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

export const CnbNumber = Schema.Union([Schema.String, Schema.Number]);
export type CnbNumber = typeof CnbNumber.Type;

export function parseCnbNumber(value: CnbNumber | null | undefined): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/u.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

export function normalizeOptionalIso(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0 || trimmed.startsWith("0001-01-01")) return null;
  return Option.match(DateTime.make(trimmed), {
    onNone: () => null,
    onSome: () => toIsoUtc(trimmed),
  });
}

export function normalizeIso(value: string | null | undefined, fallback = EPOCH_ISO): string {
  return normalizeOptionalIso(value) ?? fallback;
}

export const CnbUser = Schema.Struct({
  username: Schema.optional(Schema.NullOr(Schema.String)),
  nickname: Schema.optional(Schema.NullOr(Schema.String)),
  avatar: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  is_npc: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
export type CnbUser = typeof CnbUser.Type;

export const CnbAuthUser = Schema.Struct({
  username: Schema.String,
  nickname: Schema.optional(Schema.NullOr(Schema.String)),
  avatar: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbAuthUser = typeof CnbAuthUser.Type;

export const CnbMember = Schema.Struct({
  username: Schema.String,
  nickname: Schema.optional(Schema.NullOr(Schema.String)),
  avatar: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbMember = typeof CnbMember.Type;
export const CnbMembers = Schema.Array(CnbMember);

export const CnbRepoRef = Schema.Struct({
  id: Schema.optional(Schema.NullOr(CnbNumber)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbRepoRef = typeof CnbRepoRef.Type;

export const CnbRepository = Schema.Struct({
  id: Schema.optional(Schema.NullOr(CnbNumber)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.String,
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbRepository = typeof CnbRepository.Type;

export const CnbHeadRef = Schema.Struct({
  name: Schema.String,
  protected: Schema.optional(Schema.Boolean),
});
export type CnbHeadRef = typeof CnbHeadRef.Type;

export const CnbLabel = Schema.Struct({
  id: Schema.optional(Schema.NullOr(CnbNumber)),
  name: Schema.String,
  color: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbLabel = typeof CnbLabel.Type;
export const CnbLabels = Schema.Array(CnbLabel);

export const CnbPullRef = Schema.Struct({
  ref: Schema.String,
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  repo: Schema.optional(Schema.NullOr(CnbRepoRef)),
});
export type CnbPullRef = typeof CnbPullRef.Type;

export const CnbPullReviewer = Schema.Struct({
  review_state: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.optional(Schema.NullOr(CnbUser)),
});
export type CnbPullReviewer = typeof CnbPullReviewer.Type;

const PullSharedFields = {
  number: CnbNumber,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  author: Schema.optional(Schema.NullOr(CnbUser)),
  base: CnbPullRef,
  head: CnbPullRef,
  blocked_on: Schema.optional(Schema.NullOr(Schema.String)),
  mergeable_state: Schema.optional(Schema.NullOr(Schema.String)),
  merged_by: Schema.optional(Schema.NullOr(CnbUser)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  last_acted_at: Schema.optional(Schema.NullOr(Schema.String)),
  is_wip: Schema.optional(Schema.NullOr(Schema.Boolean)),
  is_merged: Schema.optional(Schema.NullOr(Schema.Boolean)),
  labels: Schema.optional(Schema.NullOr(Schema.Array(CnbLabel))),
  repo: Schema.optional(Schema.NullOr(CnbRepoRef)),
};

export const CnbPull = Schema.Struct({
  ...PullSharedFields,
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(CnbPullReviewer))),
});
export type CnbPull = typeof CnbPull.Type;

export const CnbPullListItem = Schema.Struct({
  ...PullSharedFields,
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(CnbUser))),
  assignees: Schema.optional(Schema.NullOr(Schema.Array(CnbUser))),
});
export type CnbPullListItem = typeof CnbPullListItem.Type;
export const CnbPullList = Schema.Array(CnbPullListItem);

export const CnbPullSettings = Schema.Struct({
  allow_merge_commit_merge: Schema.optional(Schema.NullOr(Schema.Boolean)),
  allow_rebase_merge: Schema.optional(Schema.NullOr(Schema.Boolean)),
  allow_squash_merge: Schema.optional(Schema.NullOr(Schema.Boolean)),
});
export type CnbPullSettings = typeof CnbPullSettings.Type;

export const CnbPullFile = Schema.Struct({
  filename: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.NullOr(Schema.Int)),
  deletions: Schema.optional(Schema.NullOr(Schema.Int)),
  patch: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbPullFile = typeof CnbPullFile.Type;
export const CnbPullFiles = Schema.Array(CnbPullFile);

export const CnbCommitSignature = Schema.Struct({
  name: Schema.optional(Schema.NullOr(Schema.String)),
  email: Schema.optional(Schema.NullOr(Schema.String)),
  date: Schema.optional(Schema.NullOr(Schema.String)),
});

export const CnbCommit = Schema.Struct({
  sha: Schema.String,
  author: Schema.optional(Schema.NullOr(CnbUser)),
  committer: Schema.optional(Schema.NullOr(CnbUser)),
  parents: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ sha: Schema.String })))),
  commit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        message: Schema.optional(Schema.NullOr(Schema.String)),
        author: Schema.optional(Schema.NullOr(CnbCommitSignature)),
        committer: Schema.optional(Schema.NullOr(CnbCommitSignature)),
      }),
    ),
  ),
});
export type CnbCommit = typeof CnbCommit.Type;
export const CnbCommits = Schema.Array(CnbCommit);

export const CnbCompareFile = Schema.Struct({
  path: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  previous_filename: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  additions: Schema.optional(Schema.NullOr(Schema.Int)),
  deletions: Schema.optional(Schema.NullOr(Schema.Int)),
  patch: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbCompareFile = typeof CnbCompareFile.Type;

export const CnbCompareResponse = Schema.Struct({
  base_commit: Schema.optional(Schema.NullOr(CnbCommit)),
  head_commit: Schema.optional(Schema.NullOr(CnbCommit)),
  merge_base_commit: Schema.optional(Schema.NullOr(CnbCommit)),
  files: Schema.optional(Schema.NullOr(Schema.Array(CnbCompareFile))),
});
export type CnbCompareResponse = typeof CnbCompareResponse.Type;

export const CnbCommitStatus = Schema.Struct({
  context: Schema.String,
  state: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  target_url: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});

export const CnbCommitStatuses = Schema.Struct({
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  statuses: Schema.optional(Schema.NullOr(Schema.Array(CnbCommitStatus))),
});
export type CnbCommitStatuses = typeof CnbCommitStatuses.Type;

export const CnbBuildPipeline = Schema.Struct({
  id: Schema.String,
  status: Schema.optional(Schema.NullOr(Schema.String)),
  labels: Schema.optional(Schema.NullOr(Schema.String)),
});

export const CnbBuildLogInfo = Schema.Struct({
  sn: Schema.String,
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  title: Schema.optional(Schema.NullOr(Schema.String)),
  event: Schema.optional(Schema.NullOr(Schema.String)),
  createTime: Schema.optional(Schema.NullOr(Schema.String)),
  buildLogUrl: Schema.optional(Schema.NullOr(Schema.String)),
  pipelines: Schema.optional(Schema.NullOr(Schema.Array(CnbBuildPipeline))),
});
export type CnbBuildLogInfo = typeof CnbBuildLogInfo.Type;

export const CnbBuildLogsResult = Schema.Struct({
  data: Schema.optional(Schema.NullOr(Schema.Array(CnbBuildLogInfo))),
});
export type CnbBuildLogsResult = typeof CnbBuildLogsResult.Type;

export const CnbPipelineStage = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  duration: Schema.optional(Schema.NullOr(Schema.Finite)),
});

export const CnbBuildPipelineStatus = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  stages: Schema.optional(Schema.NullOr(Schema.Array(CnbPipelineStage))),
});

export const CnbBuildStatusResult = Schema.Struct({
  status: Schema.optional(Schema.NullOr(Schema.String)),
  pipelinesStatus: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, CnbBuildPipelineStatus)),
  ),
});
export type CnbBuildStatusResult = typeof CnbBuildStatusResult.Type;

export const CnbBuildStageResult = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
export type CnbBuildStageResult = typeof CnbBuildStageResult.Type;

export const CnbPullComment = Schema.Struct({
  id: CnbNumber,
  author: Schema.optional(Schema.NullOr(CnbUser)),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbPullComment = typeof CnbPullComment.Type;
export const CnbPullComments = Schema.Array(CnbPullComment);

export const CnbPullReview = Schema.Struct({
  id: CnbNumber,
  author: Schema.optional(Schema.NullOr(CnbUser)),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbPullReview = typeof CnbPullReview.Type;
export const CnbPullReviews = Schema.Array(CnbPullReview);

export const CnbPullReviewComment = Schema.Struct({
  id: CnbNumber,
  review_id: Schema.optional(Schema.NullOr(CnbNumber)),
  reply_to_comment_id: Schema.optional(Schema.NullOr(CnbNumber)),
  author: Schema.optional(Schema.NullOr(CnbUser)),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  start_line: Schema.optional(Schema.NullOr(Schema.Int)),
  end_line: Schema.optional(Schema.NullOr(Schema.Int)),
  start_side: Schema.optional(Schema.NullOr(Schema.String)),
  end_side: Schema.optional(Schema.NullOr(Schema.String)),
  commit_hash: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbPullReviewComment = typeof CnbPullReviewComment.Type;
export const CnbPullReviewComments = Schema.Array(CnbPullReviewComment);

export const CnbIssue = Schema.Struct({
  number: CnbNumber,
  title: Schema.String,
  body: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  state_reason: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(CnbUser)),
  assignees: Schema.optional(Schema.NullOr(Schema.Array(CnbUser))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(CnbLabel))),
  comment_count: Schema.optional(Schema.NullOr(Schema.Int)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  last_acted_at: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbIssue = typeof CnbIssue.Type;
export const CnbIssues = Schema.Array(CnbIssue);

export const CnbIssueComment = Schema.Struct({
  id: CnbNumber,
  author: Schema.optional(Schema.NullOr(CnbUser)),
  body: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CnbIssueComment = typeof CnbIssueComment.Type;
export const CnbIssueComments = Schema.Array(CnbIssueComment);

export const CnbIssueActivity = Schema.Struct({
  id: CnbNumber,
  type: Schema.String,
  actor: Schema.optional(Schema.NullOr(CnbUser)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  payload: Schema.optional(Schema.Unknown),
});
export type CnbIssueActivity = typeof CnbIssueActivity.Type;
export const CnbIssueActivities = Schema.Array(CnbIssueActivity);

export function toActor(user: CnbUser | null | undefined): PullRequestActor | null {
  if (!user) return null;
  const login = user.username?.trim() || user.nickname?.trim() || "";
  if (login.length === 0) return null;
  const name = user.nickname?.trim() || null;
  const avatarUrl = user.avatar?.trim() || null;
  return {
    login,
    name,
    avatarUrl,
    ...(user.is_npc === true ? { isBot: true } : {}),
  };
}

export function toLabel(label: CnbLabel): PullRequestLabel {
  return {
    name: label.name,
    color: label.color?.trim() || null,
    ...(label.description ? { description: label.description } : {}),
  };
}

export function pullUrl(host: string, repository: string, number: number): string {
  return `https://${host}/${repository}/-/pulls/${number}`;
}

export function issueUrl(host: string, scope: string, number: number | string): string {
  return `https://${host}/${scope}/-/issues/${number}`;
}

export function pullStateOf(pull: {
  readonly state: string;
  readonly is_merged?: boolean | null | undefined;
  readonly mergeable_state?: string | null | undefined;
}): PullRequestState {
  if (pull.is_merged === true || pull.state === "merged" || pull.mergeable_state === "merged") {
    return "merged";
  }
  return pull.state === "closed" ? "closed" : "open";
}

export function mergeabilityOf(pull: {
  readonly mergeable_state?: string | null | undefined;
  readonly blocked_on?: string | null | undefined;
}): PullRequestMergeability {
  if (pull.mergeable_state === "mergeable" || pull.mergeable_state === "merged") {
    return "mergeable";
  }
  if (pull.mergeable_state === "conflict" || pull.blocked_on === "code_conflict") {
    return "conflicting";
  }
  return "unknown";
}

export function reviewDecisionOf(pull: CnbPull): PullRequestReviewDecision | null {
  const reviewers = pull.reviewers ?? [];
  if (reviewers.some((entry) => entry.review_state === "changes_requested")) {
    return "changes-requested";
  }
  if (reviewers.some((entry) => entry.review_state === "approved")) {
    return "approved";
  }
  if (
    pull.blocked_on === "waiting_review" ||
    reviewers.some((entry) => entry.review_state === "pending")
  ) {
    return "review-required";
  }
  return null;
}

export function branchNameOf(ref: string): string {
  return normalizeRefName(ref.trim());
}

function normalizeCheckStatus(raw: string | null | undefined): PullRequestCheck["status"] {
  switch (raw?.trim().toLowerCase()) {
    case "success":
      return "success";
    case "pending":
    case "start":
    case "running":
    case "queued":
      return "pending";
    case "waiting":
    case "action_required":
      return "action-required";
    case "cancel":
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "neutral":
      return "neutral";
    default:
      return "failure";
  }
}

export function buildSnFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const parsed = URL.parse(url);
  const path = parsed?.pathname ?? url;
  return /\/-\/build\/logs\/([a-z0-9-]+)(?:\/|$)/iu.exec(path)?.[1] ?? null;
}

export function toChecks(input: {
  readonly statuses: CnbCommitStatuses | null;
  readonly builds: CnbBuildLogsResult | null;
  readonly headSha: string | null;
  readonly host: string;
  readonly repository: string;
}): ReadonlyArray<ProviderCheck> {
  const entries: Array<{
    readonly check: ProviderCheck;
    readonly workflowName: string | null;
    readonly at: string | null;
    readonly sequence: number;
  }> = [];

  for (const [index, build] of (input.builds?.data ?? []).entries()) {
    if (input.headSha && build.sha && build.sha.toLowerCase() !== input.headSha.toLowerCase()) {
      continue;
    }
    const name = build.title?.trim() || build.event?.trim() || build.sn;
    const url =
      build.buildLogUrl?.trim() ||
      `https://${input.host}/${input.repository}/-/build/logs/${build.sn}`;
    entries.push({
      check: {
        name,
        status: normalizeCheckStatus(build.status),
        description: build.event?.trim() || null,
        url,
        nativeId: `sn:${build.sn}`,
      },
      workflowName: null,
      at: normalizeOptionalIso(build.createTime),
      sequence: index,
    });
  }

  for (const [index, status] of (input.statuses?.statuses ?? []).entries()) {
    entries.push({
      check: {
        name: status.context,
        status: normalizeCheckStatus(status.state),
        description: status.description?.trim() || null,
        url: status.target_url?.trim() || null,
      },
      workflowName: null,
      at: normalizeOptionalIso(status.updated_at ?? status.created_at),
      sequence: 1000 + index,
    });
  }

  return dedupeChecks(entries) as ReadonlyArray<ProviderCheck>;
}

export function checksStateOf(
  checks: ReadonlyArray<PullRequestCheck>,
): PullRequestChecksState | null {
  return rollupCheckStatuses(checks.map((check) => check.status));
}

export interface NormalizedDiffFile {
  readonly oldPath: string;
  readonly newPath: string;
  readonly status: "add" | "modify" | "delete" | "rename" | "copy";
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string | null;
  readonly sha: string | null;
}

export function normalizeDiffStatus(raw: string | null | undefined): NormalizedDiffFile["status"] {
  switch (raw?.trim().toLowerCase()) {
    case "add":
    case "added":
      return "add";
    case "delete":
    case "deleted":
    case "remove":
    case "removed":
      return "delete";
    case "rename":
    case "renamed":
      return "rename";
    case "copy":
    case "copied":
      return "copy";
    default:
      return "modify";
  }
}

export function normalizePullFiles(
  files: ReadonlyArray<CnbPullFile>,
  renamePreviousPaths: ReadonlyMap<string, string>,
): ReadonlyArray<NormalizedDiffFile> {
  return files.map((file) => {
    const status = normalizeDiffStatus(file.status);
    const oldPath =
      status === "rename" || status === "copy"
        ? (renamePreviousPaths.get(file.filename) ?? file.filename)
        : file.filename;
    return {
      oldPath,
      newPath: file.filename,
      status,
      additions: Math.max(0, file.additions ?? 0),
      deletions: Math.max(0, file.deletions ?? 0),
      patch: file.patch ?? null,
      sha: file.sha ?? null,
    };
  });
}

export function normalizeCompareFiles(
  files: ReadonlyArray<CnbCompareFile>,
): ReadonlyArray<NormalizedDiffFile> {
  return files.map((file) => {
    const status = normalizeDiffStatus(file.status);
    const oldPath =
      status === "rename" || status === "copy"
        ? file.previous_filename?.trim() || file.path
        : file.path;
    return {
      oldPath,
      newPath: file.path,
      status,
      additions: Math.max(0, file.additions ?? 0),
      deletions: Math.max(0, file.deletions ?? 0),
      patch: file.patch ?? null,
      sha: null,
    };
  });
}

export function assembleFilesPatch(files: ReadonlyArray<NormalizedDiffFile>): {
  readonly patch: string;
  readonly truncated: boolean;
  readonly omittedFileStats: ReadonlyArray<PullRequestOmittedFileStat>;
} {
  const sections: string[] = [];
  const omittedFileStats: Array<PullRequestOmittedFileStat> = [];
  let truncated = false;

  for (const file of files) {
    const rawPatch = file.patch ?? "";
    if (rawPatch.startsWith("diff --git ")) {
      sections.push(rawPatch.endsWith("\n") ? rawPatch : `${rawPatch}\n`);
      continue;
    }
    if (
      rawPatch.length === 0 &&
      (file.additions + file.deletions > 0 || file.status === "modify")
    ) {
      truncated = true;
      omittedFileStats.push({
        path: file.newPath,
        additions: file.additions,
        deletions: file.deletions,
      });
    }
    const quotedOld = quoteGitPatchPath(`a/${file.oldPath}`);
    const quotedNew = quoteGitPatchPath(`b/${file.newPath}`);
    const hasChanges = rawPatch.length > 0 || file.additions + file.deletions > 0;
    const header = [
      `diff --git ${quotedOld} ${quotedNew}`,
      ...(file.status === "add" ? ["new file mode 100644"] : []),
      ...(file.status === "delete" ? ["deleted file mode 100644"] : []),
      ...(file.status === "rename"
        ? [
            `similarity index ${hasChanges ? 0 : 100}%`,
            `rename from ${quoteGitPatchPath(file.oldPath)}`,
            `rename to ${quoteGitPatchPath(file.newPath)}`,
          ]
        : []),
      ...(file.status === "copy"
        ? [
            `similarity index ${hasChanges ? 0 : 100}%`,
            `copy from ${quoteGitPatchPath(file.oldPath)}`,
            `copy to ${quoteGitPatchPath(file.newPath)}`,
          ]
        : []),
      `--- ${file.status === "add" ? "/dev/null" : quotedOld}`,
      `+++ ${file.status === "delete" ? "/dev/null" : quotedNew}`,
    ].join("\n");
    sections.push(
      rawPatch.length === 0 ? `${header}\n` : `${header}\n${rawPatch.replace(/\n?$/u, "\n")}`,
    );
  }

  return {
    patch: sections.join(""),
    truncated,
    omittedFileStats,
  };
}

const REVIEW_EVENT_BY_VERDICT = {
  approve: "approve",
  "request-changes": "request_changes",
  comment: "comment",
} as const;

export function toReviewEvent(verdict: "approve" | "request-changes" | "comment"): string {
  return REVIEW_EVENT_BY_VERDICT[verdict];
}

function commentPositionLines(position: PullRequestReviewCommentDraft["position"]): {
  readonly line: number;
  readonly side: PullRequestDiffSide;
} {
  if (position.kind === "added") return { line: position.newLine, side: "right" };
  if (position.kind === "deleted") return { line: position.oldLine, side: "left" };
  return position.side === "left"
    ? { line: position.oldLine, side: "left" }
    : { line: position.newLine, side: "right" };
}

export function toReviewCommentPayload(draft: PullRequestReviewCommentDraft) {
  const end = commentPositionLines(draft.position);
  const start = draft.startPosition ? commentPositionLines(draft.startPosition) : end;
  const ordered =
    start.side === end.side && start.line <= end.line
      ? { startLine: start.line, startSide: start.side, endLine: end.line, endSide: end.side }
      : { startLine: end.line, startSide: end.side, endLine: end.line, endSide: end.side };
  return {
    subject_type: "line" as const,
    path: draft.path,
    body: draft.body,
    start_line: ordered.startLine,
    start_side: ordered.startSide,
    end_line: ordered.endLine,
    end_side: ordered.endSide,
  };
}

export function toPullReviewThreads(input: {
  readonly reviewEntries: ReadonlyArray<{
    readonly reviewId: string;
    readonly comments: ReadonlyArray<CnbPullReviewComment>;
  }>;
  readonly pageUrl: string;
  readonly headSha: string | null;
  readonly viewer: string | null;
}): ReadonlyArray<PullRequestReviewThread> {
  const threads: Array<PullRequestReviewThread> = [];
  for (const { reviewId, comments } of input.reviewEntries) {
    const byId = new Map<string, CnbPullReviewComment>();
    for (const comment of comments) {
      byId.set(String(comment.id), comment);
    }
    const rootIdOf = (comment: CnbPullReviewComment): string => {
      const seen = new Set<string>();
      let current: CnbPullReviewComment = comment;
      while (current.reply_to_comment_id != null) {
        const parentId = String(current.reply_to_comment_id).trim();
        if (!parentId || parentId === "0" || seen.has(parentId)) break;
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) return parentId;
        current = parent;
      }
      return String(current.id);
    };

    const grouped = new Map<string, Array<CnbPullReviewComment>>();
    for (const comment of comments) {
      const rootId = rootIdOf(comment);
      const bucket = grouped.get(rootId) ?? [];
      bucket.push(comment);
      grouped.set(rootId, bucket);
    }

    for (const [rootId, bucket] of grouped.entries()) {
      const root = byId.get(rootId) ?? bucket[0];
      const path = root?.path?.trim() ?? "";
      if (root === undefined || path.length === 0) continue;
      const rawLine =
        root.end_line != null && root.end_line > 0
          ? root.end_line
          : root.start_line != null && root.start_line > 0
            ? root.start_line
            : null;
      const rawSide = root.end_side?.trim().toLowerCase() ?? root.start_side?.trim().toLowerCase();
      const side: PullRequestDiffSide = rawSide === "left" ? "left" : "right";
      threads.push({
        id: `${reviewId}:${rootId}`,
        path,
        line: rawLine,
        side,
        isResolved: false,
        isOutdated:
          input.headSha !== null &&
          root.commit_hash != null &&
          root.commit_hash.trim() !== "" &&
          root.commit_hash.trim().toLowerCase() !== input.headSha.toLowerCase(),
        comments: bucket
          .map((comment) => {
            const actor = toActor(comment.author);
            const createdAt = normalizeIso(comment.created_at);
            const updatedAt = normalizeOptionalIso(comment.updated_at);
            return {
              id: `${reviewId}:${String(comment.id)}`,
              author: actor,
              body: comment.body ?? "",
              createdAt,
              ...(updatedAt !== null && updatedAt > createdAt ? { editedAt: updatedAt } : {}),
              url: `${input.pageUrl}#comment-${String(comment.id)}`,
              canEdit:
                input.viewer !== null &&
                actor !== null &&
                actor.login.toLowerCase() === input.viewer.toLowerCase(),
            };
          })
          .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt)),
      });
    }
  }
  return threads;
}

export function toActivityComments(input: {
  readonly issueComments: ReadonlyArray<CnbPullComment>;
  readonly reviews: ReadonlyArray<CnbPullReview>;
  readonly pageUrl: string;
  readonly viewer: string | null;
}): ReadonlyArray<PullRequestComment> {
  const comments: Array<PullRequestComment> = [];

  for (const comment of input.issueComments) {
    const actor = toActor(comment.author);
    const createdAt = normalizeIso(comment.created_at);
    const updatedAt = normalizeOptionalIso(comment.updated_at);
    comments.push({
      id: String(comment.id),
      kind: "issue-comment",
      author: actor,
      body: comment.body ?? "",
      createdAt,
      ...(updatedAt !== null && updatedAt > createdAt ? { editedAt: updatedAt } : {}),
      url: `${input.pageUrl}#comment-${String(comment.id)}`,
      path: null,
      reviewState: null,
      canEdit:
        input.viewer !== null &&
        actor !== null &&
        actor.login.toLowerCase() === input.viewer.toLowerCase(),
    });
  }

  for (const review of input.reviews) {
    const body = review.body?.trim() ?? "";
    const state = review.state?.trim().toLowerCase() ?? "commented";
    if (body.length === 0 && state === "commented") continue;
    const actor = toActor(review.author);
    const createdAt = normalizeIso(review.created_at);
    const updatedAt = normalizeOptionalIso(review.updated_at);
    comments.push({
      id: `review:${String(review.id)}`,
      kind: "review",
      author: actor,
      body: review.body ?? "",
      createdAt,
      ...(updatedAt !== null && updatedAt > createdAt ? { editedAt: updatedAt } : {}),
      url: `${input.pageUrl}#review-${String(review.id)}`,
      path: null,
      reviewState: state,
    });
  }

  return comments.toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export function toCommit(commit: CnbCommit): PullRequestCommit {
  const headline = (commit.commit?.message ?? "").split(/\r?\n/u, 1)[0] ?? "";
  const committedDate = normalizeIso(commit.commit?.committer?.date ?? commit.commit?.author?.date);
  const authorActor =
    toActor(commit.author) ??
    (commit.commit?.author?.name
      ? {
          login: commit.commit.author.name,
          name: commit.commit.author.name,
          avatarUrl: null,
        }
      : null);
  return {
    oid: commit.sha,
    messageHeadline: headline,
    committedDate,
    ...(authorActor ? { authors: [authorActor] } : {}),
  };
}

const ISSUE_STATE_OPEN: IssueState = { category: "open", name: "Open" };
const ISSUE_STATE_CLOSED_COMPLETED: IssueState = {
  category: "closed",
  name: "Closed",
  closeReason: "completed",
};
const ISSUE_STATE_CLOSED_NOT_PLANNED: IssueState = {
  category: "closed",
  name: "Closed as not planned",
  closeReason: "not_planned",
};
export const ISSUE_STATES: ReadonlyArray<IssueState> = [
  ISSUE_STATE_OPEN,
  ISSUE_STATE_CLOSED_COMPLETED,
  ISSUE_STATE_CLOSED_NOT_PLANNED,
];

function toIssueState(state: string, stateReason: string | null | undefined): IssueState {
  if (state !== "closed") return ISSUE_STATE_OPEN;
  return stateReason === "not_planned"
    ? ISSUE_STATE_CLOSED_NOT_PLANNED
    : ISSUE_STATE_CLOSED_COMPLETED;
}

export function toIssueSummary(
  issue: CnbIssue,
  host: string,
  scope: string,
): TrackerIssueSummary | null {
  const number = parseCnbNumber(issue.number);
  if (number === null) return null;
  const createdAt = normalizeIso(issue.created_at);
  const updatedAt = normalizeIso(issue.updated_at ?? issue.last_acted_at, createdAt);
  const closedAt = normalizeOptionalIso(issue.closed_at);
  const assignees = (issue.assignees ?? []).flatMap((assignee) => {
    const actor = toActor(assignee);
    return actor === null ? [] : [actor];
  });
  return {
    key: String(number),
    displayKey: `#${number}`,
    title: issue.title.trim() || `#${number}`,
    url: issueUrl(host, scope, number),
    author: toActor(issue.author),
    state: toIssueState(issue.state, issue.state_reason),
    createdAt,
    updatedAt,
    closedAt,
    assignees,
    labels: (issue.labels ?? []).map(toLabel) satisfies ReadonlyArray<IssueLabel>,
    commentCount: Math.max(0, issue.comment_count ?? 0),
  };
}

export function toIssueComment(comment: CnbIssueComment, pageUrl: string): IssueComment | null {
  const id = String(comment.id).trim();
  if (id.length === 0) return null;
  return {
    id,
    author: toActor(comment.author),
    body: comment.body ?? "",
    createdAt: normalizeIso(comment.created_at),
    url: `${pageUrl}#comment-${id}`,
  };
}

const ISSUE_EVENT_MAP: Readonly<Record<string, IssueEvent["kind"]>> = {
  closed: "closed",
  close: "closed",
  reopened: "reopened",
  reopen: "reopened",
  labeled: "labeled",
  unlabeled: "unlabeled",
  assigned: "assigned",
  unassigned: "unassigned",
  renamed: "renamed",
  referenced: "referenced",
};

export function toIssueEvent(activity: CnbIssueActivity): IssueEvent | null {
  const kind = ISSUE_EVENT_MAP[activity.type.trim().toLowerCase()];
  if (kind === undefined) return null;
  const id = String(activity.id).trim();
  if (id.length === 0) return null;
  return {
    id,
    kind,
    actor: toActor(activity.actor),
    createdAt: normalizeIso(activity.created_at),
    detail: null,
  };
}

export function toIssueDetail(input: {
  readonly issue: CnbIssue;
  readonly host: string;
  readonly scope: string;
  readonly viewer: string | null;
  readonly comments: ReadonlyArray<IssueComment>;
  readonly commentsCursor: string | null;
  readonly events: ReadonlyArray<IssueEvent>;
}): TrackerIssueDetail | null {
  const summary = toIssueSummary(input.issue, input.host, input.scope);
  if (summary === null) return null;
  return {
    ...summary,
    body: input.issue.body ?? "",
    viewer: input.viewer,
    viewerPermissions: {
      setState: true,
      comment: true,
      edit: true,
      labels: true,
      assignees: true,
    },
    states: ISSUE_STATES,
    comments: input.comments,
    commentsCursor: input.commentsCursor,
    events: input.events,
    linkedPullRequests: [],
  };
}
