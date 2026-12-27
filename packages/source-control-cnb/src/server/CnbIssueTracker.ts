import {
  IssueTrackerKind,
  type IssueCapabilities,
  type IssueComment,
  type IssueEvent,
  type IssueState,
} from "@t3tools/contracts/issue";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as CnbClient from "../shared/definition.ts";
import * as CnbApi from "./CnbApi.ts";
import * as Hosts from "./cnbHosts.ts";
import * as Json from "./cnbJson.ts";

const KIND = IssueTrackerKind.make("cnb");

const ISSUE_PAGE_SIZE = 50;
const ISSUE_MAX_PAGES = 4;
const COMMENTS_PAGE_SIZE = 50;
const CANDIDATES_LABEL_PAGE_SIZE = 100;
const CANDIDATES_MEMBER_PAGE_SIZE = 50;

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: true,
  search: true,
};

const decodeAuthUser = Schema.decodeEffect(Schema.fromJsonString(Json.CnbAuthUser));
const decodeIssue = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssue));
const decodeIssues = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssues));
const decodeIssueComments = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssueComments));
const decodeIssueActivities = Schema.decodeEffect(Schema.fromJsonString(Json.CnbIssueActivities));
const decodeLabels = Schema.decodeEffect(Schema.fromJsonString(Json.CnbLabels));
const decodeMembers = Schema.decodeEffect(Schema.fromJsonString(Json.CnbMembers));

const hostOf = (rawHost: string) => Hosts.normalizeCnbHost(rawHost) || CnbClient.CNB_PUBLIC_HOST;

const scopePathOf = (scope: string) =>
  Hosts.cnbRepositoryPath(scope) ?? scope.trim().replace(/^\/+|\/+$/gu, "");

const encodedScopeOf = (scope: string) => Hosts.encodeCnbRepositoryPath(scopePathOf(scope));

const parseIssueKey = (key: string): number | null => {
  const trimmed = key.trim().replace(/^#/u, "");
  return /^[1-9]\d*$/u.test(trimmed) ? Number(trimmed) : null;
};

const trackerError = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra?: { readonly retryAt?: number | undefined; readonly cause?: unknown },
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra?.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra?.cause === undefined ? {} : { cause: extra.cause }),
  });

const reasonForApiFailure = (reason: CnbApi.CnbApiFailure): IssueTrackerError["reason"] =>
  reason === "forbidden" ? "failed" : reason;

const mapApiError = (operation: string) => (cause: CnbApi.CnbApiError) =>
  trackerError(operation, reasonForApiFailure(cause.reason), cause.detail, {
    retryAt: cause.retryAt,
    cause,
  });

interface CursorPosition {
  readonly timeMs: number;
  readonly number: number;
}

interface IssueListCursor {
  readonly after: CursorPosition | null;
  readonly pages: Readonly<Record<string, number | null>>;
}

function encodeIssueCursor(cursor: IssueListCursor): string {
  const after = cursor.after === null ? "_" : `${cursor.after.timeMs}.${cursor.after.number}`;
  const pages = Object.entries(cursor.pages).map(
    ([state, page]) => `~${state}:${page === null ? "-" : String(page)}`,
  );
  return `${after}${pages.join("")}`;
}

function decodeIssueCursor(raw: string): IssueListCursor | null {
  const [head, ...entries] = raw.split("~");
  const posMatch = /^(0|-?[1-9]\d{0,15})\.([1-9]\d{0,15})$/u.exec(head ?? "");
  if (head !== "_" && posMatch === null) return null;
  const pages: Record<string, number | null> = {};
  for (const entry of entries) {
    const match = /^(open|closed):(-|[1-9]\d{0,6})$/u.exec(entry);
    if (match === null) return null;
    pages[match[1]!] = match[2] === "-" ? null : Number(match[2]);
  }
  return {
    after: posMatch === null ? null : { timeMs: Number(posMatch[1]), number: Number(posMatch[2]) },
    pages,
  };
}

const sortMillisOf = (iso: string): number =>
  Option.match(DateTime.make(iso), {
    onNone: () => 0,
    onSome: DateTime.toEpochMillis,
  });

const isNewerRow = (
  left: { readonly timeMs: number; readonly number: number },
  right: { readonly timeMs: number; readonly number: number },
) => left.timeMs > right.timeMs || (left.timeMs === right.timeMs && left.number > right.number);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function mentionsUser(text: string, viewer: string): boolean {
  if (!text || !viewer) return false;
  const pattern = new RegExp(`(?:^|[^\\w-])@${escapeRegExp(viewer)}(?=$|[^\\w-])`, "iu");
  return pattern.test(text);
}

function stateUpdateForName(
  stateName: string,
): { readonly state: "open" | "closed"; readonly state_reason: string } | null {
  const matched: IssueState | undefined = Json.ISSUE_STATES.find(
    (candidate) => candidate.name === stateName,
  );
  if (matched === undefined) return null;
  if (matched.category === "open") {
    return { state: "open", state_reason: "reopened" };
  }
  return {
    state: "closed",
    state_reason: matched.closeReason === "not_planned" ? "not_planned" : "completed",
  };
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
            trackerError(operation, "failed", "CNB returned an unreadable response.", { cause }),
          ),
        ),
      ),
    );

  const requireIssueNumber = (operation: string, key: string) => {
    const number = parseIssueKey(key);
    if (number === null) {
      return Effect.fail(trackerError(operation, "not-found", `Invalid CNB issue key: ${key}.`));
    }
    return Effect.succeed(number);
  };

  return {
    kind: KIND,
    capabilities: CAPABILITIES,

    getViewer: Effect.fn("CnbIssueTracker.getViewer")(function* (input) {
      const user = yield* read(
        "getViewer",
        { host: hostOf(input.host), path: "/user" },
        decodeAuthUser,
      );
      const login = user.username.trim();
      if (!login) {
        return yield* trackerError("getViewer", "failed", "CNB returned an empty username.");
      }
      return login;
    }),

    listIssues: Effect.fn("CnbIssueTracker.listIssues")(function* (input) {
      const host = hostOf(input.host);
      const scope = scopePathOf(input.scope);
      const encodedScope = Hosts.encodeCnbRepositoryPath(scope);
      const states: ReadonlyArray<"open" | "closed"> =
        input.state === "all" ? ["open", "closed"] : [input.state];
      const resumed = input.cursor === undefined ? null : decodeIssueCursor(input.cursor);
      if (input.cursor !== undefined && resumed === null) {
        return yield* trackerError("listIssues", "failed", "Invalid CNB issues cursor.");
      }
      const after = resumed?.after ?? null;
      const isBeforeCutoff = (row: { readonly timeMs: number; readonly number: number }) =>
        after === null || isNewerRow(after, row);

      const orderBy = input.sort === "created" ? "-created_at" : "-updated_at";
      const explicitAssignee = input.assignee?.trim();
      const assigneesParam =
        explicitAssignee || (input.involvement === "assigned" ? input.viewer : undefined);
      const authorsParam = input.involvement === "authored" ? input.viewer : undefined;
      const keywordParam =
        input.query?.trim() ||
        (input.involvement === "mentioned" && input.viewer.trim() ? `@${input.viewer.trim()}` : "");

      const reads = yield* Effect.forEach(
        states.filter((state) => resumed === null || resumed.pages[state] !== null),
        Effect.fnUntraced(function* (state) {
          let page = resumed?.pages[state] ?? 1;
          const rows: Array<{
            readonly summary: TrackerIssueSummary;
            readonly raw: Json.CnbIssue;
            readonly timeMs: number;
            readonly number: number;
            readonly page: number;
          }> = [];
          let oldest: { readonly timeMs: number; readonly number: number } | undefined;
          let pagesRead = 0;
          let nextPage: number | null = null;

          do {
            const query = new URLSearchParams({
              state,
              order_by: orderBy,
              page: String(page),
              page_size: String(ISSUE_PAGE_SIZE),
            });
            if (keywordParam) query.set("keyword", keywordParam);
            if (input.labels && input.labels.length > 0) {
              query.set("labels", input.labels.join(","));
              query.set("labels_operator", "contains_all");
            }
            if (assigneesParam) query.set("assignees", assigneesParam);
            if (authorsParam) query.set("authors", authorsParam);

            const rawRows = yield* read(
              "listIssues",
              { host, path: `/${encodedScope}/-/issues?${query}` },
              decodeIssues,
            );
            pagesRead += 1;
            for (const raw of rawRows) {
              const summary = Json.toIssueSummary(raw, host, scope);
              if (summary === null) continue;
              const number = Number(summary.key);
              const timeMs = sortMillisOf(
                input.sort === "created" ? summary.createdAt : summary.updatedAt,
              );
              const pos = { timeMs, number };
              oldest = pos;
              if (isBeforeCutoff(pos)) {
                rows.push({ summary, raw, timeMs, number, page });
              }
            }
            nextPage = rawRows.length < ISSUE_PAGE_SIZE ? null : page + 1;
            if (nextPage !== null) page = nextPage;
          } while (nextPage !== null && rows.length <= input.limit && pagesRead < ISSUE_MAX_PAGES);

          return { state, rows, nextPage, oldest };
        }),
        { concurrency: 2 },
      );

      const unfinished = reads.filter(
        (readResult) => readResult.nextPage !== null && readResult.oldest !== undefined,
      );
      const cutoff = unfinished.reduce<CursorPosition | undefined>(
        (latest, readResult) =>
          latest === undefined || isNewerRow(readResult.oldest!, latest)
            ? readResult.oldest
            : latest,
        undefined,
      );

      const seenNumbers = new Set<number>();
      const merged = reads
        .flatMap((readResult) => readResult.rows)
        .filter((entry) => cutoff === undefined || !isNewerRow(cutoff, entry))
        .toSorted((left, right) => (isNewerRow(left, right) ? -1 : isNewerRow(right, left) ? 1 : 0))
        .filter((entry) => {
          if (seenNumbers.has(entry.number)) return false;
          seenNumbers.add(entry.number);
          return true;
        });

      const keep = (entry: (typeof merged)[number]): boolean => {
        if (input.involvement === "assigned") {
          const hasViewer = entry.summary.assignees.some(
            (assignee) => assignee.login.toLowerCase() === input.viewer.toLowerCase(),
          );
          if (!hasViewer) return false;
        }
        if (input.involvement === "mentioned") {
          if (entry.raw.body !== undefined && entry.raw.body !== null) {
            const text = `${entry.summary.title}\n${entry.raw.body}`;
            if (!mentionsUser(text, input.viewer)) return false;
          }
        }
        return true;
      };

      const delivered: Array<TrackerIssueSummary> = [];
      let consumed = 0;
      for (const entry of merged) {
        if (delivered.length >= input.limit) break;
        consumed += 1;
        if (keep(entry)) delivered.push(entry.summary);
      }

      const last = merged[consumed - 1];
      const nextPages: Record<string, number | null> = { ...resumed?.pages };
      for (const readResult of reads) {
        const pending = readResult.rows.find(
          (entry) => last === undefined || isNewerRow(last, entry),
        );
        nextPages[readResult.state] = pending !== undefined ? pending.page : readResult.nextPage;
      }
      const hasMore =
        Object.values(nextPages).some((value) => value !== null) || consumed < merged.length;

      return {
        items: delivered,
        nextCursor: hasMore
          ? encodeIssueCursor({
              after: last === undefined ? after : { timeMs: last.timeMs, number: last.number },
              pages: nextPages,
            })
          : null,
      };
    }),

    getIssue: Effect.fn("CnbIssueTracker.getIssue")(function* (input) {
      const host = hostOf(input.host);
      const scope = scopePathOf(input.scope);
      const encodedScope = Hosts.encodeCnbRepositoryPath(scope);
      const number = yield* requireIssueNumber("getIssue", input.key);
      const pageUrl = Json.issueUrl(host, scope, number);

      const [issue, rawComments, rawActivities, viewer] = yield* Effect.all(
        [
          read("getIssue", { host, path: `/${encodedScope}/-/issues/${number}` }, decodeIssue),
          read(
            "getIssue",
            {
              host,
              path: `/${encodedScope}/-/issues/${number}/comments?sort=-created&page=1&page_size=${COMMENTS_PAGE_SIZE}`,
            },
            decodeIssueComments,
          ),
          read(
            "getIssue",
            {
              host,
              path: `/${encodedScope}/-/issues/${number}/activities?page=1&page_size=${COMMENTS_PAGE_SIZE}`,
            },
            decodeIssueActivities,
          ).pipe(Effect.orElseSucceed(() => [])),
          read("getIssue", { host, path: "/user" }, decodeAuthUser).pipe(
            Effect.map((user) => user.username.trim() || null),
            Effect.orElseSucceed(() => null),
          ),
        ],
        { concurrency: 4 },
      );

      const comments = rawComments
        .flatMap((comment): ReadonlyArray<IssueComment> => {
          const parsed = Json.toIssueComment(comment, pageUrl);
          return parsed === null ? [] : [parsed];
        })
        .toReversed();
      const events = rawActivities.flatMap((activity): ReadonlyArray<IssueEvent> => {
        const parsed = Json.toIssueEvent(activity);
        return parsed === null ? [] : [parsed];
      });
      const detail = Json.toIssueDetail({
        issue,
        host,
        scope,
        viewer,
        comments,
        commentsCursor: rawComments.length >= COMMENTS_PAGE_SIZE ? "2" : null,
        events,
      });
      if (detail === null) {
        return yield* trackerError("getIssue", "failed", "CNB returned an unreadable issue.");
      }
      return detail;
    }),

    getIssueLink: Effect.fn("CnbIssueTracker.getIssueLink")(function* (input) {
      const host = hostOf(input.host);
      const scope = scopePathOf(input.scope);
      const encodedScope = Hosts.encodeCnbRepositoryPath(scope);
      const number = yield* requireIssueNumber("getIssueLink", input.key);
      const issue = yield* read(
        "getIssueLink",
        { host, path: `/${encodedScope}/-/issues/${number}` },
        decodeIssue,
      );
      const summary = Json.toIssueSummary(issue, host, scope);
      if (summary === null) {
        return yield* trackerError("getIssueLink", "failed", "CNB returned an unreadable issue.");
      }
      return {
        title: summary.title,
        url: summary.url,
        displayKey: summary.displayKey,
      };
    }),

    getComments: Effect.fn("CnbIssueTracker.getComments")(function* (input) {
      const host = hostOf(input.host);
      const scope = scopePathOf(input.scope);
      const encodedScope = Hosts.encodeCnbRepositoryPath(scope);
      const number = yield* requireIssueNumber("getComments", input.key);
      if (!/^[1-9]\d{0,6}$/u.test(input.cursor.trim())) {
        return yield* trackerError("getComments", "failed", "Invalid CNB comments cursor.");
      }
      const page = Number(input.cursor.trim());
      const pageUrl = Json.issueUrl(host, scope, number);
      const rawComments = yield* read(
        "getComments",
        {
          host,
          path: `/${encodedScope}/-/issues/${number}/comments?sort=-created&page=${page}&page_size=${COMMENTS_PAGE_SIZE}`,
        },
        decodeIssueComments,
      );
      const comments = rawComments
        .flatMap((comment): ReadonlyArray<IssueComment> => {
          const parsed = Json.toIssueComment(comment, pageUrl);
          return parsed === null ? [] : [parsed];
        })
        .toReversed();
      return {
        comments,
        nextCursor: rawComments.length >= COMMENTS_PAGE_SIZE ? String(page + 1) : null,
      };
    }),

    create: Effect.fn("CnbIssueTracker.create")(function* (input) {
      const host = hostOf(input.host);
      const scope = scopePathOf(input.scope);
      const encodedScope = Hosts.encodeCnbRepositoryPath(scope);
      const issue = yield* read(
        "create",
        {
          host,
          method: "POST",
          path: `/${encodedScope}/-/issues`,
          body: {
            title: input.title,
            body: input.body,
            ...(input.labels.length > 0 ? { labels: input.labels } : {}),
            ...(input.assignees.length > 0 ? { assignees: input.assignees } : {}),
          },
        },
        decodeIssue,
      );
      const summary = Json.toIssueSummary(issue, host, scope);
      if (summary === null) {
        return yield* trackerError("create", "failed", "CNB created an unreadable issue.");
      }
      return {
        key: summary.key,
        displayKey: summary.displayKey,
        url: summary.url,
      };
    }),

    comment: Effect.fn("CnbIssueTracker.comment")(function* (input) {
      const host = hostOf(input.host);
      const encodedScope = encodedScopeOf(input.scope);
      const number = yield* requireIssueNumber("comment", input.key);
      yield* api
        .request({
          host,
          operation: "comment",
          method: "POST",
          path: `/${encodedScope}/-/issues/${number}/comments`,
          body: { body: input.body },
        })
        .pipe(Effect.mapError(mapApiError("comment")));
    }),

    update: Effect.fn("CnbIssueTracker.update")(function* (input) {
      const host = hostOf(input.host);
      const encodedScope = encodedScopeOf(input.scope);
      const number = yield* requireIssueNumber("update", input.key);

      if (input.title !== undefined || input.body !== undefined) {
        yield* api
          .request({
            host,
            operation: "update",
            method: "PATCH",
            path: `/${encodedScope}/-/issues/${number}`,
            body: {
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.body === undefined ? {} : { body: input.body }),
            },
          })
          .pipe(Effect.mapError(mapApiError("update")));
      }
      if (input.labels !== undefined) {
        yield* api
          .request({
            host,
            operation: "update",
            method: "PUT",
            path: `/${encodedScope}/-/issues/${number}/labels`,
            body: { labels: input.labels },
          })
          .pipe(Effect.mapError(mapApiError("update")));
      }
      if (input.assignees !== undefined) {
        yield* api
          .request({
            host,
            operation: "update",
            method: "PATCH",
            path: `/${encodedScope}/-/issues/${number}/assignees`,
            body: { assignees: input.assignees },
          })
          .pipe(Effect.mapError(mapApiError("update")));
      }
    }),

    setState: Effect.fn("CnbIssueTracker.setState")(function* (input) {
      const payload = stateUpdateForName(input.state);
      if (payload === null) {
        return yield* trackerError(
          "setState",
          "failed",
          `CNB issues cannot move to state "${input.state}".`,
        );
      }
      const host = hostOf(input.host);
      const encodedScope = encodedScopeOf(input.scope);
      const number = yield* requireIssueNumber("setState", input.key);
      yield* api
        .request({
          host,
          operation: "setState",
          method: "PATCH",
          path: `/${encodedScope}/-/issues/${number}`,
          body: payload,
        })
        .pipe(Effect.mapError(mapApiError("setState")));
    }),

    listCandidates: Effect.fn("CnbIssueTracker.listCandidates")(function* (input) {
      const host = hostOf(input.host);
      const encodedScope = encodedScopeOf(input.scope);
      const labelQuery = new URLSearchParams({
        page: "1",
        page_size: String(CANDIDATES_LABEL_PAGE_SIZE),
      });
      const memberQuery = new URLSearchParams({
        page: "1",
        page_size: String(CANDIDATES_MEMBER_PAGE_SIZE),
      });
      if (input.query?.trim()) {
        labelQuery.set("keyword", input.query.trim());
        memberQuery.set("search", input.query.trim());
      }

      const [labels, members] = yield* Effect.all(
        [
          read(
            "listCandidates",
            { host, path: `/${encodedScope}/-/labels?${labelQuery}` },
            decodeLabels,
          ),
          read(
            "listCandidates",
            { host, path: `/${encodedScope}/-/list-members?${memberQuery}` },
            decodeMembers,
          ),
        ],
        { concurrency: 2 },
      );

      return {
        labels: labels.map((label) => ({
          name: label.name,
          color: label.color?.trim() || null,
          description: label.description?.trim() || null,
        })),
        assignees: members.flatMap((member) => {
          const actor = Json.toActor(member);
          return actor === null ? [] : [{ ...actor, id: actor.login }];
        }),
        assigneeSearch: true,
        truncated:
          labels.length >= CANDIDATES_LABEL_PAGE_SIZE ||
          members.length >= CANDIDATES_MEMBER_PAGE_SIZE,
      };
    }),
  } satisfies IssueTrackerApi;
});
