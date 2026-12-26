import type {
  PullRequestAction,
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestMergeCapabilities,
  PullRequestReferenceCandidate,
  PullRequestReviewerCandidate,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import {
  diffFileSection,
  truncateLongDiffLines,
} from "@t3tools/source-control-core/server/diffFileRevisions";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import {
  PullRequestProviderError,
  tailLogLines,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestPage,
  type ProviderChangeRequestSummary,
  type ProviderCheckLog,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CnbClient from "../shared/definition.ts";
import * as CnbApi from "./CnbApi.ts";
import * as Hosts from "./cnbHosts.ts";
import * as Json from "./cnbJson.ts";

const LIST_PAGE_SIZE = 50;
const LIST_MAX_PAGES = 5;
const DETAIL_LIST_PAGE_SIZE = 100;
const MAX_STAGE_LOG_FETCHES = 12;
const WITHHELD_FILE_MAX_LINE_LENGTH = 1_000;

const CnbMergeResponse = Schema.Struct({
  merged: Schema.optional(Schema.Boolean),
  message: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
});

const decodeAuthUser = Schema.decodeEffect(Schema.fromJsonString(Json.CnbAuthUser));
const decodePull = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPull));
const decodePullList = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPullList));
const decodePullSettings = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPullSettings));
const decodePullFiles = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPullFiles));
const decodeCommits = Schema.decodeEffect(Schema.fromJsonString(Json.CnbCommits));
const decodeCommit = Schema.decodeEffect(Schema.fromJsonString(Json.CnbCommit));
const decodeCompareResponse = Schema.decodeEffect(Schema.fromJsonString(Json.CnbCompareResponse));
const decodeCommitStatuses = Schema.decodeEffect(Schema.fromJsonString(Json.CnbCommitStatuses));
const decodeBuildLogsResult = Schema.decodeEffect(Schema.fromJsonString(Json.CnbBuildLogsResult));
const decodeBuildStatusResult = Schema.decodeEffect(
  Schema.fromJsonString(Json.CnbBuildStatusResult),
);
const decodeBuildStageResult = Schema.decodeEffect(Schema.fromJsonString(Json.CnbBuildStageResult));
const decodePullComments = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPullComments));
const decodePullReviews = Schema.decodeEffect(Schema.fromJsonString(Json.CnbPullReviews));
const decodePullReviewComments = Schema.decodeEffect(
  Schema.fromJsonString(Json.CnbPullReviewComments),
);
const decodeMembers = Schema.decodeEffect(Schema.fromJsonString(Json.CnbMembers));
const decodeLabels = Schema.decodeEffect(Schema.fromJsonString(Json.CnbLabels));
const decodeIssues = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssues));
const decodeIssue = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssue));
const decodeMergeResponse = Schema.decodeEffect(Schema.fromJsonString(CnbMergeResponse));

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: ["merge", "close", "reopen", "delete-branch"],
  mergeMethods: ["merge", "squash", "rebase", "fast-forward"],
  deleteBranch: true,
  search: false,
  reactions: false,
  viewedFiles: "environment",
  review: {
    inlineComment: true,
    rangeComment: true,
    reply: true,
    resolve: false,
    verdicts: ["approve", "request-changes", "comment"],
  },
  reviewers: {
    request: true,
    listCandidates: true,
    searchCandidates: true,
  },
  edit: {
    changeRequest: true,
    comment: true,
  },
  labels: true,
  mentions: true,
  referenceSigils: ["#"],
};

const UNAVAILABLE_REQUIREMENT = {
  missing:
    "Save a CNB token in Settings, set CNB_TOKEN, or install the CNB CLI and run `cnb login`.",
  unauthenticated:
    "Save a valid CNB token in Settings, update CNB_TOKEN, or run `cnb login` again.",
} as const;

const MERGE_STYLE_BY_METHOD = {
  merge: "merge",
  squash: "squash",
  rebase: "rebase",
  "fast-forward": "fast_forward",
} as const;

const hostOf = (rawHost?: string) =>
  Hosts.normalizeCnbHost(rawHost ?? "") || CnbClient.CNB_PUBLIC_HOST;

const repoPathOf = (repository: string) =>
  Hosts.cnbRepositoryPath(repository) ?? repository.trim().replace(/^\/+|\/+$/gu, "");

const encodedRepoOf = (repository: string) => Hosts.encodeCnbRepositoryPath(repoPathOf(repository));

const encodePathSegments = (value: string) =>
  value
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");

const providerError = (
  operation: string,
  reason: PullRequestProviderError["reason"],
  detail: string,
  extra?: { readonly retryAt?: number | undefined; readonly cause?: unknown },
) =>
  new PullRequestProviderError({
    provider: CnbClient.definition.kind,
    operation,
    reason,
    detail,
    ...(extra?.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra?.cause === undefined ? {} : { cause: extra.cause }),
  });

const mapApiError = (operation: string) => (cause: CnbApi.CnbApiError) =>
  providerError(operation, cause.reason, cause.detail, {
    retryAt: cause.retryAt,
    cause,
  });

const parseResumePage = (resumeAfter: string | undefined): number => {
  if (resumeAfter === undefined) return 1;
  const match = /^p([1-9]\d*)(?::\d+)?$/u.exec(resumeAfter);
  if (match === null) return 1;
  const page = Number(match[1]);
  return Number.isSafeInteger(page) && page >= 1 ? page : 1;
};

const parseScopedId = (
  operation: string,
  raw: string,
  label: string,
): Effect.Effect<
  { readonly reviewId: string; readonly commentId: string },
  PullRequestProviderError
> => {
  const colon = raw.indexOf(":");
  if (colon <= 0 || colon === raw.length - 1) {
    return Effect.fail(providerError(operation, "failed", `Invalid CNB ${label} identifier.`));
  }
  const reviewId = raw.slice(0, colon).trim();
  const commentId = raw.slice(colon + 1).trim();
  if (!reviewId || !commentId) {
    return Effect.fail(providerError(operation, "failed", `Invalid CNB ${label} identifier.`));
  }
  return Effect.succeed({ reviewId, commentId });
};

function mergeCapabilitiesOf(settings: Json.CnbPullSettings | null): PullRequestMergeCapabilities {
  return {
    merge: settings?.allow_merge_commit_merge ?? true,
    squash: settings?.allow_squash_merge ?? true,
    rebase: settings?.allow_rebase_merge ?? true,
    "fast-forward": settings?.allow_rebase_merge ?? true,
  };
}

function sameRepoHeadBranch(pull: Json.CnbPull, fallbackRepo: string): boolean {
  const headRepo = pull.head.repo?.path?.trim() || fallbackRepo;
  const baseRepo = pull.base.repo?.path?.trim() || fallbackRepo;
  const headBranch = Json.branchNameOf(pull.head.ref);
  const baseBranch = Json.branchNameOf(pull.base.ref);
  return (
    headBranch.length > 0 &&
    headBranch !== baseBranch &&
    headRepo.toLowerCase() === baseRepo.toLowerCase()
  );
}

function viewerPermissionsOf(
  pull: Json.CnbPull,
  fallbackRepo: string,
): PullRequestViewerPermissions {
  const state = Json.pullStateOf(pull);
  const actions: Array<PullRequestAction> = [];
  if (state === "open") {
    actions.push("merge", "close");
  } else {
    if (state === "closed") actions.push("reopen");
    if (sameRepoHeadBranch(pull, fallbackRepo)) actions.push("delete-branch");
  }
  return {
    actions,
    comment: true,
    resolve: false,
    verdicts: ["approve", "request-changes", "comment"],
    requestReviewers: true,
    labels: true,
    editChangeRequest: true,
  };
}

function listChangeRequestTimestamps(
  pull: Json.CnbPull | Json.CnbPullListItem,
  batch?: Json.CnbPullListItem | null,
) {
  const closedAt = Json.normalizeOptionalIso(pull.closed_at ?? batch?.closed_at);
  const createdAt = Json.normalizeIso(pull.created_at ?? batch?.created_at);
  const updatedAt =
    Json.normalizeOptionalIso(
      pull.updated_at ?? pull.last_acted_at ?? batch?.updated_at ?? batch?.last_acted_at,
    ) ??
    closedAt ??
    createdAt;
  return { createdAt, updatedAt, closedAt };
}

function toProviderChangeRequest(input: {
  readonly host: string;
  readonly repository: string;
  readonly pull: Json.CnbPullListItem;
}): ProviderChangeRequest | null {
  const number = Json.parseCnbNumber(input.pull.number);
  if (number === null) return null;
  const state = Json.pullStateOf(input.pull);
  const { createdAt, updatedAt, closedAt } = listChangeRequestTimestamps(input.pull);
  const reviewRequestLogins = (input.pull.reviewers ?? []).flatMap((user) => {
    const actor = Json.toActor(user);
    return actor === null ? [] : [actor.login];
  });
  return {
    number,
    title: input.pull.title.trim() || `#${number}`,
    url: Json.pullUrl(input.host, input.repository, number),
    author: Json.toActor(input.pull.author),
    headBranch: Json.branchNameOf(input.pull.head.ref),
    headRepositoryNameWithOwner: input.pull.head.repo?.path?.trim() || input.repository,
    baseBranch: Json.branchNameOf(input.pull.base.ref),
    state,
    isDraft: input.pull.is_wip === true,
    mergeability: Json.mergeabilityOf(input.pull),
    additions: 0,
    deletions: 0,
    createdAt,
    closedAt,
    mergedAt: state === "merged" ? closedAt : null,
    updatedAt,
    reviewRequestLogins,
    labels: (input.pull.labels ?? []).map(Json.toLabel),
  };
}

function toPullReviewers(pull: Json.CnbPull): {
  readonly reviewers: ReadonlyArray<PullRequestActor>;
  readonly reviewRequestLogins: ReadonlyArray<string>;
} {
  const seen = new Set<string>();
  const reviewers: Array<PullRequestActor> = [];
  const reviewRequestLogins: Array<string> = [];
  for (const entry of pull.reviewers ?? []) {
    const actor = Json.toActor(entry.user);
    if (actor === null) continue;
    const key = actor.login.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      reviewers.push(actor);
    }
    const reviewState = entry.review_state?.trim().toLowerCase() ?? "pending";
    if (reviewState === "pending" || reviewState === "changes_requested") {
      reviewRequestLogins.push(actor.login);
    }
  }
  return { reviewers, reviewRequestLogins };
}

export const make = Effect.gen(function* () {
  const api = yield* CnbApi.CnbApi;

  const read = <A>(
    operation: string,
    request: Omit<CnbApi.CnbApiRequest, "operation">,
    decode: (raw: string) => Effect.Effect<A, Schema.SchemaError>,
  ) =>
    api.request({ ...request, operation }).pipe(
      Effect.mapError(mapApiError(operation)),
      Effect.flatMap((raw) =>
        decode(raw).pipe(
          Effect.mapError((cause) =>
            providerError(operation, "failed", "CNB returned an unreadable response.", { cause }),
          ),
        ),
      ),
    );

  const fetchPullAndBatch = (
    operation: string,
    host: string,
    encodedRepo: string,
    number: number,
  ) =>
    Effect.all(
      [
        read(operation, { host, path: `/${encodedRepo}/-/pulls/${number}` }, decodePull),
        read(
          operation,
          { host, path: `/${encodedRepo}/-/pull-in-batch?n=${number}` },
          decodePullList,
        ).pipe(
          Effect.map((rows) => rows[0] ?? null),
          Effect.orElseSucceed(() => null),
        ),
      ],
      { concurrency: 2 },
    );

  const fetchChecks = (
    operation: string,
    host: string,
    repository: string,
    encodedRepo: string,
    number: number,
    headSha: string | null,
  ) =>
    Effect.all(
      [
        read(
          operation,
          { host, path: `/${encodedRepo}/-/pulls/${number}/commit-statuses` },
          decodeCommitStatuses,
        ).pipe(Effect.orElseSucceed(() => null)),
        headSha
          ? read(
              operation,
              {
                host,
                path: `/${encodedRepo}/-/build/logs?${new URLSearchParams({
                  sha: headSha,
                  page: "1",
                  page_size: "50",
                })}`,
              },
              decodeBuildLogsResult,
            ).pipe(Effect.orElseSucceed(() => null))
          : Effect.succeed(null),
      ],
      { concurrency: 2 },
    ).pipe(
      Effect.map(([statuses, builds]) => {
        const checks = Json.toChecks({ statuses, builds, headSha, host, repository });
        return {
          checks,
          checksState: Json.checksStateOf(checks),
        };
      }),
    );

  const loadNormalizedFiles = Effect.fn("CnbPullRequestProvider.loadNormalizedFiles")(
    function* (input: {
      readonly operation: string;
      readonly host: string;
      readonly repository: string;
      readonly number: number;
      readonly commit?: string | undefined;
    }) {
      const encodedRepo = encodedRepoOf(input.repository);
      if (input.commit) {
        const commit = yield* read(
          input.operation,
          {
            host: input.host,
            path: `/${encodedRepo}/-/git/commits/${encodeURIComponent(input.commit)}`,
          },
          decodeCommit,
        );
        const parentSha = commit.parents?.[0]?.sha;
        if (!parentSha) {
          return [] as ReadonlyArray<Json.NormalizedDiffFile>;
        }
        const compare = yield* read(
          input.operation,
          {
            host: input.host,
            path: `/${encodedRepo}/-/git/compare/${encodeURIComponent(parentSha)}...${encodeURIComponent(input.commit)}`,
          },
          decodeCompareResponse,
        );
        return Json.normalizeCompareFiles(compare.files ?? []);
      }

      const rawFiles = yield* read(
        input.operation,
        { host: input.host, path: `/${encodedRepo}/-/pulls/${input.number}/files` },
        decodePullFiles,
      );
      const hasRenameOrCopy = rawFiles.some((file) => {
        const status = Json.normalizeDiffStatus(file.status);
        return status === "rename" || status === "copy";
      });
      const renamePreviousPaths = new Map<string, string>();
      if (hasRenameOrCopy) {
        const pull = yield* read(
          input.operation,
          { host: input.host, path: `/${encodedRepo}/-/pulls/${input.number}` },
          decodePull,
        ).pipe(Effect.orElseSucceed(() => null));
        const baseSha = pull?.base.sha?.trim();
        const headSha = pull?.head.sha?.trim();
        if (baseSha && headSha) {
          const compare = yield* read(
            input.operation,
            {
              host: input.host,
              path: `/${encodedRepo}/-/git/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`,
            },
            decodeCompareResponse,
          ).pipe(Effect.orElseSucceed(() => null));
          for (const file of compare?.files ?? []) {
            if (file.previous_filename?.trim()) {
              renamePreviousPaths.set(file.path, file.previous_filename.trim());
            }
          }
        }
      }
      return Json.normalizePullFiles(rawFiles, renamePreviousPaths);
    },
  );

  const readRawFileAtRef = (
    operation: string,
    host: string,
    encodedRepo: string,
    ref: string,
    filePath: string,
  ) =>
    api
      .request({
        host,
        operation,
        path: `/${encodedRepo}/-/git/raw/${encodePathSegments(ref)}/${encodePathSegments(filePath)}`,
        accept: "*/*",
      })
      .pipe(
        Effect.catchIf(
          (error) => error.reason === "not-found",
          () => Effect.succeed(""),
        ),
        Effect.mapError(mapApiError(operation)),
      );

  return {
    kind: CnbClient.definition.kind,
    capabilities: CAPABILITIES,
    unavailableRequirement: UNAVAILABLE_REQUIREMENT,
    mergeMessageRewrite: removeAgentCredits,
    readsPublicHostWithoutCheckout: true,

    getViewer: Effect.fn("CnbPullRequestProvider.getViewer")(function* (input) {
      const user = yield* read(
        "getViewer",
        { host: hostOf(input.host), path: "/user" },
        decodeAuthUser,
      );
      const login = user.username.trim();
      if (!login) {
        return yield* providerError("getViewer", "failed", "CNB returned an empty username.");
      }
      return login;
    }),

    listChangeRequests: Effect.fn("CnbPullRequestProvider.listChangeRequests")(function* (input) {
      const host = hostOf(input.host);
      const repository = repoPathOf(input.repository);
      const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);
      const apiState = input.state === "merged" ? "closed" : input.state;
      const seenAt = new Set(input.cursor?.seenAt ?? []);
      const updatedBefore = input.cursor?.updatedBefore;
      const singleLabels =
        input.filters?.labels && input.filters.labels.every((group) => group.length === 1)
          ? input.filters.labels.map((group) => group[0]!)
          : undefined;
      const authors =
        input.involvement === "authored" ? input.viewer : input.filters?.author?.trim();
      const reviewers = input.involvement === "reviewing" ? input.viewer : undefined;

      const items: Array<ProviderChangeRequest> = [];
      let page = parseResumePage(input.cursor?.resumeAfter);
      let truncated = false;
      let continues = false;
      let nextResumePage = page;

      for (let attempt = 0; attempt < LIST_MAX_PAGES && items.length < input.limit; attempt += 1) {
        const query = new URLSearchParams({
          state: apiState,
          order_by: "-updated_at",
          page: String(page),
          page_size: String(LIST_PAGE_SIZE),
        });
        if (authors) query.set("authors", authors);
        if (reviewers) query.set("reviewers", reviewers);
        if (singleLabels && singleLabels.length > 0) {
          query.set("labels", singleLabels.join(","));
          query.set("labels_operator", "contains_all");
        }

        const response = yield* api
          .response({
            host,
            operation: "listChangeRequests",
            path: `/${encodedRepo}/-/pulls?${query}`,
          })
          .pipe(Effect.mapError(mapApiError("listChangeRequests")));
        const rows = yield* decodePullList(response.text).pipe(
          Effect.mapError((cause) =>
            providerError("listChangeRequests", "failed", "CNB returned an unreadable response.", {
              cause,
            }),
          ),
        );
        const totalHeader = response.headers["x-cnb-total"];
        const totalCount =
          totalHeader && /^\d+$/u.test(totalHeader.trim()) ? Number(totalHeader.trim()) : null;
        const pageHasMoreOnServer =
          totalCount !== null ? page * LIST_PAGE_SIZE < totalCount : rows.length >= LIST_PAGE_SIZE;

        let stoppedMidPage = false;
        for (const [index, row] of rows.entries()) {
          const item = toProviderChangeRequest({ host, repository, pull: row });
          if (item === null) continue;
          if (input.state !== "all" && item.state !== input.state) continue;
          if (updatedBefore !== undefined) {
            if (item.updatedAt > updatedBefore) continue;
            if (item.updatedAt === updatedBefore && seenAt.has(item.number)) continue;
          }
          items.push(item);
          if (items.length >= input.limit) {
            const hasRemainingInPage = index < rows.length - 1;
            continues = hasRemainingInPage || pageHasMoreOnServer;
            nextResumePage = hasRemainingInPage ? page : page + 1;
            stoppedMidPage = true;
            break;
          }
        }

        if (stoppedMidPage) break;
        if (!pageHasMoreOnServer || rows.length === 0) {
          continues = false;
          break;
        }
        page += 1;
        nextResumePage = page;
        if (attempt === LIST_MAX_PAGES - 1) {
          continues = true;
          truncated = true;
        }
      }

      const batchRows =
        items.length > 0
          ? yield* read(
              "listChangeRequests",
              {
                host,
                path: `/${encodedRepo}/-/pull-in-batch?n=${items.map((item) => item.number).join(",")}`,
              },
              decodePullList,
            ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<Json.CnbPullListItem>))
          : [];
      const reviewersByNumber = new Map<number, ReadonlyArray<string>>();
      for (const row of batchRows) {
        const number = Json.parseCnbNumber(row.number);
        if (number === null) continue;
        const logins = (row.reviewers ?? []).flatMap((user) => {
          const actor = Json.toActor(user);
          return actor === null ? [] : [actor.login];
        });
        reviewersByNumber.set(number, logins);
      }

      const enrichedItems = items.map((item) => {
        const fromBatch = reviewersByNumber.get(item.number);
        if (fromBatch !== undefined) {
          return { ...item, reviewRequestLogins: fromBatch };
        }
        if (
          input.involvement === "reviewing" &&
          item.reviewRequestLogins.length === 0 &&
          item.author?.login.toLowerCase() !== input.viewer.toLowerCase()
        ) {
          return { ...item, reviewRequestLogins: [input.viewer] };
        }
        return item;
      });

      return {
        items: enrichedItems,
        truncated: continues || truncated,
        continues,
        ...(continues ? { resumeAfter: `p${nextResumePage}` } : {}),
      } satisfies ProviderChangeRequestPage;
    }),

    getChangeRequest: Effect.fn("CnbPullRequestProvider.getChangeRequest")(function* (input) {
      const host = hostOf(input.host);
      const repository = repoPathOf(input.repository);
      const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);

      const [[pull, batch], files, pullSettings] = yield* Effect.all(
        [
          fetchPullAndBatch("getChangeRequest", host, encodedRepo, input.number),
          read(
            "getChangeRequest",
            { host, path: `/${encodedRepo}/-/pulls/${input.number}/files` },
            decodePullFiles,
          ).pipe(Effect.orElseSucceed(() => [])),
          read(
            "getChangeRequest",
            { host, path: `/${encodedRepo}/-/settings/pull-request` },
            decodePullSettings,
          ).pipe(Effect.orElseSucceed(() => null)),
        ],
        { concurrency: 3 },
      );

      const headSha = pull.head.sha?.trim() || null;
      const { checks, checksState } = yield* fetchChecks(
        "getChangeRequest",
        host,
        repository,
        encodedRepo,
        input.number,
        headSha,
      );

      const number = Json.parseCnbNumber(pull.number) ?? input.number;
      const state = Json.pullStateOf(pull);
      const { createdAt, updatedAt, closedAt } = listChangeRequestTimestamps(pull, batch);
      const { reviewers, reviewRequestLogins } = toPullReviewers(pull);
      const additions = files.reduce((sum, file) => sum + Math.max(0, file.additions ?? 0), 0);
      const deletions = files.reduce((sum, file) => sum + Math.max(0, file.deletions ?? 0), 0);

      return {
        number,
        title: pull.title.trim() || `#${number}`,
        url: Json.pullUrl(host, repository, number),
        author: Json.toActor(pull.author),
        headBranch: Json.branchNameOf(pull.head.ref),
        headRepositoryNameWithOwner: pull.head.repo?.path?.trim() || repository,
        baseBranch: Json.branchNameOf(pull.base.ref),
        state,
        isDraft: pull.is_wip === true,
        mergeability: Json.mergeabilityOf(pull),
        additions,
        deletions,
        createdAt,
        closedAt,
        mergedAt: state === "merged" ? closedAt : null,
        updatedAt,
        reviewRequestLogins,
        labels: (pull.labels ?? []).map(Json.toLabel),
        reviewDecision: Json.reviewDecisionOf(pull),
        checksState,
        headSha,
        body: pull.body ?? "",
        changedFiles: files.length,
        mergedBy: Json.toActor(pull.merged_by),
        reviewers,
        checks,
        mergeCapabilities: mergeCapabilitiesOf(pullSettings),
        viewerPermissions: viewerPermissionsOf(pull, repository),
      } satisfies ProviderChangeRequestDetail;
    }),

    getChangeRequestSummary: Effect.fn("CnbPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const host = hostOf(input.host);
        const repository = repoPathOf(input.repository);
        const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);
        const [pull, batch] = yield* fetchPullAndBatch(
          "getChangeRequestSummary",
          host,
          encodedRepo,
          input.number,
        );
        const headSha = pull.head.sha?.trim() || undefined;
        const { checksState } = yield* fetchChecks(
          "getChangeRequestSummary",
          host,
          repository,
          encodedRepo,
          input.number,
          headSha ?? null,
        );
        const number = Json.parseCnbNumber(pull.number) ?? input.number;
        const state = Json.pullStateOf(pull);
        const { updatedAt, closedAt } = listChangeRequestTimestamps(pull, batch);
        return {
          number,
          title: pull.title.trim() || `#${number}`,
          url: Json.pullUrl(host, repository, number),
          headBranch: Json.branchNameOf(pull.head.ref),
          baseBranch: Json.branchNameOf(pull.base.ref),
          state,
          isDraft: pull.is_wip === true,
          closedAt,
          mergedAt: state === "merged" ? closedAt : null,
          updatedAt,
          author: Json.toActor(pull.author),
          reviewDecision: Json.reviewDecisionOf(pull),
          checksState,
          mergeability: Json.mergeabilityOf(pull),
          ...(headSha === undefined ? {} : { headSha }),
        } satisfies ProviderChangeRequestSummary;
      },
    ),

    getChangeRequestChecks: Effect.fn("CnbPullRequestProvider.getChangeRequestChecks")(
      function* (input) {
        const host = hostOf(input.host);
        const repository = repoPathOf(input.repository);
        const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);
        const pull = yield* read(
          "getChangeRequestChecks",
          { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
          decodePull,
        );
        const headSha = pull.head.sha?.trim() || null;
        const { checks } = yield* fetchChecks(
          "getChangeRequestChecks",
          host,
          repository,
          encodedRepo,
          input.number,
          headSha,
        );
        return {
          state: Json.pullStateOf(pull),
          checks,
        };
      },
    ),

    getChangeRequestActivity: Effect.fn("CnbPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const host = hostOf(input.host);
        const repository = repoPathOf(input.repository);
        const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);
        const pageUrl = Json.pullUrl(host, repository, input.number);

        const [pull, issueComments, reviews, commits, viewerUser] = yield* Effect.all(
          [
            read(
              "getChangeRequestActivity",
              { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
              decodePull,
            ),
            read(
              "getChangeRequestActivity",
              {
                host,
                path: `/${encodedRepo}/-/pulls/${input.number}/comments?page=1&page_size=${DETAIL_LIST_PAGE_SIZE}`,
              },
              decodePullComments,
            ),
            read(
              "getChangeRequestActivity",
              {
                host,
                path: `/${encodedRepo}/-/pulls/${input.number}/reviews?page=1&page_size=${DETAIL_LIST_PAGE_SIZE}`,
              },
              decodePullReviews,
            ),
            read(
              "getChangeRequestActivity",
              {
                host,
                path: `/${encodedRepo}/-/pulls/${input.number}/commits?page=1&page_size=${DETAIL_LIST_PAGE_SIZE}`,
              },
              decodeCommits,
            ),
            read("getChangeRequestActivity", { host, path: "/user" }, decodeAuthUser).pipe(
              Effect.map((user) => user.username.trim() || null),
              Effect.orElseSucceed(() => null),
            ),
          ],
          { concurrency: 5 },
        );

        const reviewEntries = yield* Effect.forEach(
          reviews,
          (review) => {
            const reviewId = String(review.id);
            return read(
              "getChangeRequestActivity",
              {
                host,
                path: `/${encodedRepo}/-/pulls/${input.number}/reviews/${encodeURIComponent(reviewId)}/comments?page=1&page_size=${DETAIL_LIST_PAGE_SIZE}`,
              },
              decodePullReviewComments,
            ).pipe(
              Effect.map((comments) => ({ reviewId, comments })),
              Effect.orElseSucceed(() => ({
                reviewId,
                comments: [] as ReadonlyArray<Json.CnbPullReviewComment>,
              })),
            );
          },
          { concurrency: 4 },
        );

        const comments = Json.toActivityComments({
          issueComments,
          reviews,
          pageUrl,
          viewer: viewerUser,
        });
        const reviewThreads = Json.toPullReviewThreads({
          reviewEntries,
          pageUrl,
          headSha: pull.head.sha?.trim() || null,
          viewer: viewerUser,
        });
        const { reviewers } = toPullReviewers(pull);

        return {
          author: Json.toActor(pull.author),
          reviewers,
          comments,
          commentCount: comments.length,
          commentsTruncated: issueComments.length >= DETAIL_LIST_PAGE_SIZE,
          reviewThreadsTruncated: reviews.length >= DETAIL_LIST_PAGE_SIZE,
          reviewThreads,
          commits: commits.map(Json.toCommit),
        };
      },
    ),

    getViewerPermissions: Effect.fn("CnbPullRequestProvider.getViewerPermissions")(
      function* (input) {
        const host = hostOf(input.host);
        const repository = repoPathOf(input.repository);
        const pull = yield* read(
          "getViewerPermissions",
          { host, path: `/${Hosts.encodeCnbRepositoryPath(repository)}/-/pulls/${input.number}` },
          decodePull,
        );
        return viewerPermissionsOf(pull, repository);
      },
    ),

    getDiff: Effect.fn("CnbPullRequestProvider.getDiff")(function* (input) {
      const files = yield* loadNormalizedFiles({
        operation: "getDiff",
        host: hostOf(input.host),
        repository: repoPathOf(input.repository),
        number: input.number,
        commit: input.commit,
      });
      const selected = input.path
        ? files.filter((file) => file.newPath === input.path || file.oldPath === input.path)
        : files;
      const assembled = Json.assembleFilesPatch(selected);
      const finalPatch = input.path
        ? (diffFileSection(assembled.patch, input.path) ?? assembled.patch)
        : assembled.patch;
      return {
        patch: truncateLongDiffLines(finalPatch, WITHHELD_FILE_MAX_LINE_LENGTH),
        truncated: assembled.truncated,
        nextCursor: null,
        ...(assembled.omittedFileStats.length > 0
          ? { omittedFileStats: assembled.omittedFileStats }
          : {}),
      };
    }),

    getDiffFilePaths: Effect.fn("CnbPullRequestProvider.getDiffFilePaths")(function* (input) {
      const files = yield* loadNormalizedFiles({
        operation: "getDiffFilePaths",
        host: hostOf(input.host),
        repository: repoPathOf(input.repository),
        number: input.number,
        commit: input.commit,
      });
      return {
        files: files.map((file) => ({ oldPath: file.oldPath, newPath: file.newPath })),
        nextCursor: null,
      };
    }),

    getFileStats: Effect.fn("CnbPullRequestProvider.getFileStats")(function* (input) {
      const files = yield* loadNormalizedFiles({
        operation: "getFileStats",
        host: hostOf(input.host),
        repository: repoPathOf(input.repository),
        number: input.number,
      });
      return {
        files: files.map((file) => ({
          path: file.newPath,
          additions: file.additions,
          deletions: file.deletions,
        })),
        truncated: false,
      };
    }),

    getFileRevisions: Effect.fn("CnbPullRequestProvider.getFileRevisions")(function* (input) {
      const files = yield* loadNormalizedFiles({
        operation: "getFileRevisions",
        host: hostOf(input.host),
        repository: repoPathOf(input.repository),
        number: input.number,
      });
      const wanted = input.paths.length > 0 ? new Set(input.paths) : null;
      const revisions = new Map<string, string>();
      for (const file of files) {
        const key = file.status === "delete" ? file.oldPath : file.newPath;
        if (wanted !== null && !wanted.has(key) && !wanted.has(file.oldPath)) continue;
        if (file.status === "delete") {
          revisions.set(key, "");
        } else if (file.sha?.trim()) {
          revisions.set(key, file.sha.trim());
        } else if (file.patch !== null) {
          revisions.set(
            key,
            `${file.status}:${file.additions}:${file.deletions}:${file.patch.length}`,
          );
        }
      }
      return {
        revisions,
        complete: true,
      };
    }),

    getDiffFileContents: Effect.fn("CnbPullRequestProvider.getDiffFileContents")(function* (input) {
      const host = hostOf(input.host);
      const encodedRepo = encodedRepoOf(input.repository);
      let oldRef: string | null = null;
      let newRef: string | null = null;
      let newEncodedRepo = encodedRepo;

      if (input.commit) {
        const commit = yield* read(
          "getDiffFileContents",
          { host, path: `/${encodedRepo}/-/git/commits/${encodeURIComponent(input.commit)}` },
          decodeCommit,
        );
        oldRef = commit.parents?.[0]?.sha ?? null;
        newRef = input.commit;
      } else {
        const pull = yield* read(
          "getDiffFileContents",
          { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
          decodePull,
        );
        oldRef = pull.base.sha?.trim() || Json.branchNameOf(pull.base.ref);
        newRef = pull.head.sha?.trim() || Json.branchNameOf(pull.head.ref);
        const headRepoPath = pull.head.repo?.path?.trim();
        if (headRepoPath) {
          newEncodedRepo = encodedRepoOf(headRepoPath);
        }
      }

      const readNewContents = Effect.gen(function* () {
        if (input.changeType === "deleted" || !newRef) return "";
        const content = yield* readRawFileAtRef(
          "getDiffFileContents",
          host,
          newEncodedRepo,
          newRef,
          input.newPath,
        );
        if (content === "" && newEncodedRepo !== encodedRepo) {
          return yield* readRawFileAtRef(
            "getDiffFileContents",
            host,
            encodedRepo,
            newRef,
            input.newPath,
          );
        }
        return content;
      });

      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new" || !oldRef
            ? Effect.succeed("")
            : readRawFileAtRef("getDiffFileContents", host, encodedRepo, oldRef, input.oldPath),
          readNewContents,
        ],
        { concurrency: 2 },
      );

      return { oldContents, newContents };
    }),

    getCheckLogs: Effect.fn("CnbPullRequestProvider.getCheckLogs")(function* (input) {
      const host = hostOf(input.host);
      const encodedRepo = encodedRepoOf(input.repository);

      return yield* Effect.forEach(
        input.checks,
        (check) =>
          Effect.gen(function* () {
            const sn = check.nativeId?.startsWith("sn:")
              ? check.nativeId.slice(3)
              : Json.buildSnFromUrl(check.url);
            if (!sn) {
              return {
                name: check.name,
                url: check.url,
                log: null,
                truncated: false,
                detail: "CNB did not provide a build log ID for this check.",
              } satisfies ProviderCheckLog;
            }

            const status = yield* read(
              "getCheckLogs",
              { host, path: `/${encodedRepo}/-/build/status/${encodeURIComponent(sn)}` },
              decodeBuildStatusResult,
            );
            const allStages: Array<{
              readonly pipelineId: string;
              readonly pipelineName: string;
              readonly stageId: string;
              readonly stageName: string;
              readonly status: string;
            }> = [];
            for (const [pipelineId, pipeline] of Object.entries(status.pipelinesStatus ?? {})) {
              const pipelineName = pipeline.name?.trim() || pipelineId;
              for (const stage of pipeline.stages ?? []) {
                allStages.push({
                  pipelineId: pipeline.id?.trim() || pipelineId,
                  pipelineName,
                  stageId: stage.id,
                  stageName: stage.name?.trim() || stage.id,
                  status: stage.status?.trim().toLowerCase() ?? "",
                });
              }
            }
            if (allStages.length === 0) {
              return {
                name: check.name,
                url: check.url,
                log: null,
                truncated: false,
                detail: "No stages found in this CNB build.",
              } satisfies ProviderCheckLog;
            }

            const failedStages = allStages.filter(
              (stage) =>
                stage.status !== "" && stage.status !== "success" && stage.status !== "skipped",
            );
            const chosenStages = (failedStages.length > 0 ? failedStages : allStages).slice(
              0,
              MAX_STAGE_LOG_FETCHES,
            );
            const logs = yield* Effect.forEach(
              chosenStages,
              (stage) =>
                read(
                  "getCheckLogs",
                  {
                    host,
                    path: `/${encodedRepo}/-/build/logs/stage/${encodeURIComponent(sn)}/${encodeURIComponent(stage.pipelineId)}/${encodeURIComponent(stage.stageId)}`,
                  },
                  decodeBuildStageResult,
                ).pipe(
                  Effect.map((result) => {
                    const lines = [...(result.content ?? [])];
                    if (result.error?.trim()) {
                      lines.push(`ERROR: ${result.error.trim()}`);
                    }
                    const text = lines.join("\n").trimEnd();
                    if (!text) return "";
                    return chosenStages.length > 1
                      ? `== ${stage.pipelineName} / ${stage.stageName} ==\n${text}`
                      : text;
                  }),
                  Effect.orElseSucceed(() => ""),
                ),
              { concurrency: 4 },
            );
            const combined = logs.filter((entry) => entry.length > 0).join("\n\n");
            if (!combined) {
              return {
                name: check.name,
                url: check.url,
                log: null,
                truncated: false,
                detail: "CNB build stage log was empty.",
              } satisfies ProviderCheckLog;
            }
            const tailed = tailLogLines(combined, input.tailLines);
            return {
              name: check.name,
              url: check.url,
              log: tailed.log,
              truncated: tailed.truncated,
              detail: null,
            } satisfies ProviderCheckLog;
          }),
        { concurrency: 3 },
      );
    }),

    runAction: Effect.fn("CnbPullRequestProvider.runAction")(function* (input) {
      const host = hostOf(input.host);
      const repository = repoPathOf(input.repository);
      const encodedRepo = Hosts.encodeCnbRepositoryPath(repository);

      switch (input.action) {
        case "merge": {
          const mergeStyle = MERGE_STYLE_BY_METHOD[input.mergeMethod ?? "merge"];
          let commitTitle: string | undefined;
          let commitMessage: string | undefined;
          if (
            input.removeAgentCreditsOnMerge === true &&
            input.mergeMethod !== "rebase" &&
            input.mergeMethod !== "fast-forward"
          ) {
            const pull = yield* read(
              "runAction",
              { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
              decodePull,
            );
            commitTitle = `${pull.title.trim() || `#${input.number}`} (#${input.number})`;
            const rawBody = (pull.body ?? "").trim();
            const cleaned = removeAgentCredits(rawBody).trim();
            if (cleaned !== rawBody) {
              commitMessage = cleaned;
            } else if (cleaned.length > 0) {
              commitMessage = cleaned;
            }
          }
          const mergeResult = yield* read(
            "runAction",
            {
              host,
              method: "PUT",
              path: `/${encodedRepo}/-/pulls/${input.number}/merge`,
              body: {
                merge_style: mergeStyle,
                ...(commitTitle === undefined ? {} : { commit_title: commitTitle }),
                ...(commitMessage === undefined ? {} : { commit_message: commitMessage }),
              },
            },
            decodeMergeResponse,
          );
          if (mergeResult.merged === false) {
            return yield* providerError(
              "runAction",
              "failed",
              mergeResult.message?.trim() || "CNB refused to merge the pull request.",
            );
          }
          return;
        }
        case "close":
        case "reopen": {
          const pull = yield* read(
            "runAction",
            {
              host,
              method: "PATCH",
              path: `/${encodedRepo}/-/pulls/${input.number}`,
              body: { state: input.action === "close" ? "closed" : "open" },
            },
            decodePull,
          );
          const number = Json.parseCnbNumber(pull.number) ?? input.number;
          const state = Json.pullStateOf(pull);
          const { updatedAt, closedAt } = listChangeRequestTimestamps(pull);
          return {
            number,
            title: pull.title.trim() || `#${number}`,
            url: Json.pullUrl(host, repository, number),
            headBranch: Json.branchNameOf(pull.head.ref),
            baseBranch: Json.branchNameOf(pull.base.ref),
            state,
            isDraft: pull.is_wip === true,
            closedAt,
            mergedAt: state === "merged" ? closedAt : null,
            updatedAt,
            author: Json.toActor(pull.author),
            reviewDecision: Json.reviewDecisionOf(pull),
            mergeability: Json.mergeabilityOf(pull),
            ...(pull.head.sha ? { headSha: pull.head.sha } : {}),
          } satisfies ProviderChangeRequestSummary;
        }
        case "delete-branch": {
          const pull = yield* read(
            "runAction",
            { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
            decodePull,
          );
          if (!sameRepoHeadBranch(pull, repository)) {
            return yield* providerError(
              "runAction",
              "failed",
              "Only same-repository source branches can be deleted on CNB.",
            );
          }
          const branch = Json.branchNameOf(pull.head.ref);
          yield* api
            .request({
              host,
              operation: "runAction",
              method: "DELETE",
              path: `/${encodedRepo}/-/git/branches/${encodePathSegments(branch)}`,
            })
            .pipe(Effect.mapError(mapApiError("runAction")));
          return;
        }
        default:
          return yield* providerError(
            "runAction",
            "failed",
            `CNB pull requests do not support ${input.action}.`,
          );
      }
    }),

    updateChangeRequest: Effect.fn("CnbPullRequestProvider.updateChangeRequest")(function* (input) {
      const encodedRepo = encodedRepoOf(input.repository);
      yield* api
        .request({
          host: hostOf(input.host),
          operation: "updateChangeRequest",
          method: "PATCH",
          path: `/${encodedRepo}/-/pulls/${input.number}`,
          body: {
            ...(input.title === undefined ? {} : { title: input.title }),
            ...(input.body === undefined ? {} : { body: input.body }),
          },
        })
        .pipe(Effect.mapError(mapApiError("updateChangeRequest")));
    }),

    comment: Effect.fn("CnbPullRequestProvider.comment")(function* (input) {
      const encodedRepo = encodedRepoOf(input.repository);
      yield* api
        .request({
          host: hostOf(input.host),
          operation: "comment",
          method: "POST",
          path: `/${encodedRepo}/-/pulls/${input.number}/comments`,
          body: { body: input.body },
        })
        .pipe(Effect.mapError(mapApiError("comment")));
    }),

    updateComment: Effect.fn("CnbPullRequestProvider.updateComment")(function* (input) {
      const host = hostOf(input.host);
      const encodedRepo = encodedRepoOf(input.repository);
      if (input.kind === "issue-comment") {
        yield* api
          .request({
            host,
            operation: "updateComment",
            method: "PATCH",
            path: `/${encodedRepo}/-/pulls/${input.number}/comments/${encodeURIComponent(input.commentId)}`,
            body: { body: input.body },
          })
          .pipe(Effect.mapError(mapApiError("updateComment")));
        return;
      }
      const { reviewId, commentId } = yield* parseScopedId(
        "updateComment",
        input.commentId,
        "review comment",
      );
      yield* api
        .request({
          host,
          operation: "updateComment",
          method: "PATCH",
          path: `/${encodedRepo}/-/pulls/${input.number}/reviews/${encodeURIComponent(reviewId)}/comments/${encodeURIComponent(commentId)}`,
          body: { body: input.body },
        })
        .pipe(Effect.mapError(mapApiError("updateComment")));
    }),

    submitReview: Effect.fn("CnbPullRequestProvider.submitReview")(function* (input) {
      const encodedRepo = encodedRepoOf(input.repository);
      yield* api
        .request({
          host: hostOf(input.host),
          operation: "submitReview",
          method: "POST",
          path: `/${encodedRepo}/-/pulls/${input.number}/reviews`,
          body: {
            body: input.body,
            event: Json.toReviewEvent(input.verdict),
            comments: input.comments.map(Json.toReviewCommentPayload),
          },
        })
        .pipe(Effect.mapError(mapApiError("submitReview")));
    }),

    listReviewerCandidates: Effect.fn("CnbPullRequestProvider.listReviewerCandidates")(
      function* (input) {
        const host = hostOf(input.host);
        const encodedRepo = encodedRepoOf(input.repository);
        const query = new URLSearchParams({
          page: "1",
          page_size: String(LIST_PAGE_SIZE),
        });
        if (input.query?.trim()) query.set("search", input.query.trim());

        const [pull, members] = yield* Effect.all(
          [
            read(
              "listReviewerCandidates",
              { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
              decodePull,
            ),
            read(
              "listReviewerCandidates",
              { host, path: `/${encodedRepo}/-/list-members?${query}` },
              decodeMembers,
            ),
          ],
          { concurrency: 2 },
        );

        const authorLogin = Json.toActor(pull.author)?.login.toLowerCase();
        const requested = new Set(
          (pull.reviewers ?? []).flatMap((entry) => {
            const login = Json.toActor(entry.user)?.login.toLowerCase();
            return login ? [login] : [];
          }),
        );
        const candidates: Array<PullRequestReviewerCandidate> = [];
        for (const member of members) {
          const login = member.username.trim();
          if (!login || login.toLowerCase() === authorLogin) continue;
          candidates.push({
            id: login,
            kind: "user",
            login,
            name: member.nickname?.trim() || null,
            avatarUrl: member.avatar?.trim() || null,
            isRequested: requested.has(login.toLowerCase()),
          });
        }
        return {
          candidates,
          truncated: members.length >= LIST_PAGE_SIZE,
        };
      },
    ),

    setReviewerRequest: Effect.fn("CnbPullRequestProvider.setReviewerRequest")(function* (input) {
      const reviewers = input.reviewers.map((reviewer) => reviewer.id).filter(Boolean);
      if (reviewers.length === 0) return;
      const encodedRepo = encodedRepoOf(input.repository);
      yield* api
        .request({
          host: hostOf(input.host),
          operation: "setReviewerRequest",
          method: input.requested ? "POST" : "DELETE",
          path: `/${encodedRepo}/-/pulls/${input.number}/reviewers`,
          body: { reviewers },
        })
        .pipe(Effect.mapError(mapApiError("setReviewerRequest")));
    }),

    listLabelCandidates: Effect.fn("CnbPullRequestProvider.listLabelCandidates")(function* (input) {
      const host = hostOf(input.host);
      const encodedRepo = encodedRepoOf(input.repository);
      const [pull, labels] = yield* Effect.all(
        [
          read(
            "listLabelCandidates",
            { host, path: `/${encodedRepo}/-/pulls/${input.number}` },
            decodePull,
          ),
          read(
            "listLabelCandidates",
            {
              host,
              path: `/${encodedRepo}/-/labels?page=1&page_size=${DETAIL_LIST_PAGE_SIZE}`,
            },
            decodeLabels,
          ),
        ],
        { concurrency: 2 },
      );
      const applied = new Set((pull.labels ?? []).map((label) => label.name));
      return {
        candidates: labels.map((label) => ({
          name: label.name,
          color: label.color?.trim() || null,
          description: label.description?.trim() || null,
          isApplied: applied.has(label.name),
        })),
        truncated: labels.length >= DETAIL_LIST_PAGE_SIZE,
      };
    }),

    listRepositoryLabels: Effect.fn("CnbPullRequestProvider.listRepositoryLabels")(
      function* (input) {
        const encodedRepo = encodedRepoOf(input.repository);
        const query = new URLSearchParams({
          page: "1",
          page_size: String(DETAIL_LIST_PAGE_SIZE),
        });
        if (input.query?.trim()) query.set("keyword", input.query.trim());
        const labels = yield* read(
          "listRepositoryLabels",
          { host: hostOf(input.host), path: `/${encodedRepo}/-/labels?${query}` },
          decodeLabels,
        );
        return {
          items: labels.map(Json.toLabel),
          truncated: labels.length >= DETAIL_LIST_PAGE_SIZE,
        };
      },
    ),

    searchRepositoryAuthors: Effect.fn("CnbPullRequestProvider.searchRepositoryAuthors")(
      function* (input) {
        const encodedRepo = encodedRepoOf(input.repository);
        const query = new URLSearchParams({
          page: "1",
          page_size: String(LIST_PAGE_SIZE),
        });
        if (input.query?.trim()) query.set("search", input.query.trim());
        const members = yield* read(
          "searchRepositoryAuthors",
          { host: hostOf(input.host), path: `/${encodedRepo}/-/list-members?${query}` },
          decodeMembers,
        );
        const items: ReadonlyArray<PullRequestActor> = members.flatMap((member) => {
          const actor = Json.toActor(member);
          return actor === null ? [] : [actor];
        });
        return {
          items,
          truncated: members.length >= LIST_PAGE_SIZE,
        };
      },
    ),

    searchRepositoryReferences: Effect.fn("CnbPullRequestProvider.searchRepositoryReferences")(
      function* (input) {
        if (input.sigil && input.sigil !== "#") {
          return { items: [], truncated: false };
        }
        const host = hostOf(input.host);
        const encodedRepo = encodedRepoOf(input.repository);
        const rawQuery = input.query?.trim() ?? "";
        const needle = rawQuery.replace(/^#/u, "").toLowerCase();
        const numeric = /^#?([1-9]\d*)$/u.exec(rawQuery)?.[1];

        const [
          exactPull,
          exactIssue,
          recentOpenPulls,
          recentClosedPulls,
          openIssues,
          closedIssues,
        ] = yield* Effect.all(
          [
            numeric
              ? read(
                  "searchRepositoryReferences",
                  { host, path: `/${encodedRepo}/-/pulls/${numeric}` },
                  decodePull,
                ).pipe(Effect.orElseSucceed(() => null))
              : Effect.succeed(null),
            numeric
              ? read(
                  "searchRepositoryReferences",
                  { host, path: `/${encodedRepo}/-/issues/${numeric}` },
                  decodeIssue,
                ).pipe(Effect.orElseSucceed(() => null))
              : Effect.succeed(null),
            read(
              "searchRepositoryReferences",
              {
                host,
                path: `/${encodedRepo}/-/pulls?state=open&order_by=-updated_at&page=1&page_size=20`,
              },
              decodePullList,
            ).pipe(Effect.orElseSucceed(() => [])),
            read(
              "searchRepositoryReferences",
              {
                host,
                path: `/${encodedRepo}/-/pulls?state=closed&order_by=-updated_at&page=1&page_size=10`,
              },
              decodePullList,
            ).pipe(Effect.orElseSucceed(() => [])),
            read(
              "searchRepositoryReferences",
              {
                host,
                path: `/${encodedRepo}/-/issues?${new URLSearchParams({
                  state: "open",
                  order_by: "-updated_at",
                  page: "1",
                  page_size: "20",
                  ...(rawQuery && !numeric ? { keyword: rawQuery } : {}),
                })}`,
              },
              decodeIssues,
            ).pipe(Effect.orElseSucceed(() => [])),
            read(
              "searchRepositoryReferences",
              {
                host,
                path: `/${encodedRepo}/-/issues?${new URLSearchParams({
                  state: "closed",
                  order_by: "-updated_at",
                  page: "1",
                  page_size: "10",
                  ...(rawQuery && !numeric ? { keyword: rawQuery } : {}),
                })}`,
              },
              decodeIssues,
            ).pipe(Effect.orElseSucceed(() => [])),
          ],
          { concurrency: 6 },
        );

        const seen = new Set<string>();
        const candidates: Array<{
          readonly item: PullRequestReferenceCandidate;
          readonly sortKey: string;
        }> = [];
        const add = (item: PullRequestReferenceCandidate, sortKey: string) => {
          const dedupeKey = `${item.kind}:${item.number}`;
          if (seen.has(dedupeKey)) return;
          if (
            needle.length > 0 &&
            !String(item.number).includes(needle) &&
            !item.title.toLowerCase().includes(needle)
          ) {
            return;
          }
          seen.add(dedupeKey);
          candidates.push({ item, sortKey });
        };

        if (exactPull) {
          const number = Json.parseCnbNumber(exactPull.number);
          if (number !== null) {
            add(
              {
                reference: `#${number}`,
                kind: "change-request",
                number,
                title: exactPull.title,
                state: Json.pullStateOf(exactPull),
              },
              "9999-99-99T99:99:99.999Z",
            );
          }
        }
        if (exactIssue) {
          const number = Json.parseCnbNumber(exactIssue.number);
          if (number !== null) {
            add(
              {
                reference: `#${number}`,
                kind: "issue",
                number,
                title: exactIssue.title,
                state: exactIssue.state === "closed" ? "closed" : "open",
              },
              "9999-99-99T99:99:99.999Z",
            );
          }
        }
        for (const pull of [...recentOpenPulls, ...recentClosedPulls]) {
          const number = Json.parseCnbNumber(pull.number);
          if (number === null) continue;
          const { updatedAt } = listChangeRequestTimestamps(pull);
          add(
            {
              reference: `#${number}`,
              kind: "change-request",
              number,
              title: pull.title,
              state: Json.pullStateOf(pull),
            },
            updatedAt,
          );
        }
        for (const issue of [...openIssues, ...closedIssues]) {
          const number = Json.parseCnbNumber(issue.number);
          if (number === null) continue;
          const updatedAt = Json.normalizeIso(
            issue.updated_at ?? issue.last_acted_at ?? issue.created_at,
          );
          add(
            {
              reference: `#${number}`,
              kind: "issue",
              number,
              title: issue.title,
              state: issue.state === "closed" ? "closed" : "open",
            },
            updatedAt,
          );
        }

        const sorted = candidates.toSorted((left, right) =>
          right.sortKey.localeCompare(left.sortKey),
        );
        return {
          items: sorted.slice(0, 20).map((entry) => entry.item),
          truncated: sorted.length > 20,
        };
      },
    ),

    setLabels: Effect.fn("CnbPullRequestProvider.setLabels")(function* (input) {
      const labels = input.labels.map((label) => label.trim()).filter(Boolean);
      if (labels.length === 0) return;
      const host = hostOf(input.host);
      const encodedRepo = encodedRepoOf(input.repository);
      if (input.applied) {
        yield* api
          .request({
            host,
            operation: "setLabels",
            method: "POST",
            path: `/${encodedRepo}/-/pulls/${input.number}/labels`,
            body: { labels },
          })
          .pipe(Effect.mapError(mapApiError("setLabels")));
        return;
      }
      yield* Effect.forEach(
        labels,
        (label) =>
          api
            .request({
              host,
              operation: "setLabels",
              method: "DELETE",
              path: `/${encodedRepo}/-/pulls/${input.number}/labels/${encodeURIComponent(label)}`,
            })
            .pipe(Effect.mapError(mapApiError("setLabels"))),
        { concurrency: 4 },
      );
    }),

    replyToThread: Effect.fn("CnbPullRequestProvider.replyToThread")(function* (input) {
      const { reviewId, commentId } = yield* parseScopedId(
        "replyToThread",
        input.threadId,
        "review thread",
      );
      const encodedRepo = encodedRepoOf(input.repository);
      yield* api
        .request({
          host: hostOf(input.host),
          operation: "replyToThread",
          method: "POST",
          path: `/${encodedRepo}/-/pulls/${input.number}/reviews/${encodeURIComponent(reviewId)}/replies`,
          body: {
            reply_to_comment_id: commentId,
            body: input.body,
          },
        })
        .pipe(Effect.mapError(mapApiError("replyToThread")));
    }),

    setReaction: () =>
      Effect.fail(
        providerError("setReaction", "failed", "CNB pull requests do not support reactions."),
      ),

    setThreadResolution: () =>
      Effect.fail(
        providerError(
          "setThreadResolution",
          "failed",
          "CNB pull requests do not support resolving review threads.",
        ),
      ),
  } satisfies PullRequestProviderApi;
});
