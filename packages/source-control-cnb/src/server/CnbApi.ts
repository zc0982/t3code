import { retryAtFromHeader } from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as Credentials from "./CnbCredentials.ts";
import * as Hosts from "./cnbHosts.ts";

const NO_REDIRECT: RequestInit = { redirect: "manual" };
const MAX_REDIRECTS = 3;
const TIMEOUT = Duration.seconds(30);

export const CnbApiFailure = Schema.Literals([
  "missing-tool",
  "unauthenticated",
  "forbidden",
  "rate-limited",
  "not-found",
  "failed",
]);
export type CnbApiFailure = typeof CnbApiFailure.Type;

export class CnbApiError extends Schema.TaggedError<CnbApiError>()("CnbApiError", {
  host: Schema.String,
  operation: Schema.String,
  status: Schema.NullOr(Schema.Int),
  reason: CnbApiFailure,
  detail: Schema.String,
  retryAt: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `CNB ${this.operation} failed on ${this.host}: ${this.detail}`;
  }
}

export interface CnbApiRequest {
  readonly host: string;
  readonly operation: string;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
  readonly accept?: string;
}

export interface CnbApiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export class CnbApi extends Context.Service<
  CnbApi,
  {
    readonly request: (input: CnbApiRequest) => Effect.Effect<string, CnbApiError>;
    readonly response: (input: CnbApiRequest) => Effect.Effect<CnbApiResponse, CnbApiError>;
  }
>()("@t3tools/source-control-cnb/server/CnbApi") {}

const decodeProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      errmsg: Schema.optional(Schema.String),
      error: Schema.optional(Schema.String),
      message: Schema.optional(Schema.String),
    }),
  ),
);

const reasonForStatus = (status: number): CnbApiFailure =>
  status === 401
    ? "unauthenticated"
    : status === 403
      ? "forbidden"
      : status === 429
        ? "rate-limited"
        : status === 404
          ? "not-found"
          : "failed";

const MAX_PROBLEM_TEXT = 300;
const boundedProblemText = (text: string | undefined) => {
  const line = text?.replace(/\s+/gu, " ").trim();
  if (!line) return undefined;
  return line.length > MAX_PROBLEM_TEXT ? `${line.slice(0, MAX_PROBLEM_TEXT)}…` : line;
};

const credentialFailure = (error: Credentials.CnbCredentialUnavailableError): CnbApiFailure =>
  error._tag === "CnbCliMissingError"
    ? "missing-tool"
    : error._tag === "CnbCliFailedError" || error._tag === "CnbCliTimeoutError"
      ? "failed"
      : "unauthenticated";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
// 307 and 308 keep the method and body; the others only safely repeat a read.
const METHOD_PRESERVING = new Set([307, 308]);

const redirectTarget = (
  method: string,
  origin: string,
  from: string,
  response: { readonly status: number; readonly location: string | undefined },
): string | null => {
  if (!REDIRECTS.has(response.status) || response.location === undefined) return null;
  if (method !== "GET" && !METHOD_PRESERVING.has(response.status)) return null;
  const target = URL.parse(response.location, from);
  return target !== null &&
    target.origin === origin &&
    target.username === "" &&
    target.password === ""
    ? target.href
    : null;
};

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const credentials = yield* Credentials.CnbCredentials;

  const response = Effect.fn("CnbApi.request")(function* (input: CnbApiRequest) {
    const fail = (
      fields: Pick<CnbApiError, "status" | "reason" | "detail"> & {
        readonly cause?: unknown;
        readonly retryAt?: number | undefined;
      },
    ) =>
      new CnbApiError({
        host: input.host,
        operation: input.operation,
        status: fields.status,
        reason: fields.reason,
        detail: fields.detail,
        ...(fields.retryAt === undefined ? {} : { retryAt: fields.retryAt }),
        ...(fields.cause === undefined ? {} : { cause: fields.cause }),
      });

    const host = Hosts.normalizeCnbHost(input.host);
    if (host.length === 0) {
      return yield* fail({ status: null, reason: "failed", detail: "CNB host is required." });
    }
    const method = input.method ?? "GET";
    yield* Effect.annotateCurrentSpan({
      "cnb.host": host,
      "cnb.operation": input.operation,
      "http.request.method": method,
    });
    const credential = yield* credentials
      .get(host)
      .pipe(
        Effect.mapError((cause) =>
          fail({ status: null, reason: credentialFailure(cause), detail: cause.message, cause }),
        ),
      );
    const origin = credential.apiOrigin;
    const send = (url: string) => {
      const base = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.bearerToken(Redacted.value(credential.token)),
        HttpClientRequest.setHeaders({
          accept: input.accept ?? "application/vnd.cnb.api+json",
          "user-agent": "t3code",
        }),
      );
      return Effect.gen(function* () {
        const reply = yield* httpClient
          .execute(
            input.body === undefined
              ? base
              : base.pipe(HttpClientRequest.bodyJsonUnsafe(input.body)),
          )
          .pipe(
            // Client spans expose query strings carrying branch names or tokens.
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            // fetch would carry the bearer token to any redirect target.
            Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
          );
        return { status: reply.status, headers: reply.headers, text: yield* reply.text };
      }).pipe(
        Effect.timeout(TIMEOUT),
        Effect.mapError((cause) =>
          fail({
            status: null,
            reason: "failed",
            detail: "Could not reach CNB.",
            cause,
          }),
        ),
      );
    };

    const path = input.path.startsWith("/") ? input.path : `/${input.path}`;
    let url = `${origin}${path}`;
    let reply = yield* send(url);
    for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
      const next = redirectTarget(method, origin, url, {
        status: reply.status,
        location: reply.headers.location,
      });
      if (next === null) break;
      url = next;
      reply = yield* send(url);
    }
    yield* Effect.annotateCurrentSpan({ "http.response.status_code": reply.status });
    if (reply.status >= 200 && reply.status < 300) return reply;
    if (reply.status === 401) yield* credentials.invalidate(host);
    const problem = Option.getOrUndefined(decodeProblem(reply.text));
    return yield* fail({
      status: reply.status,
      reason: reasonForStatus(reply.status),
      detail:
        boundedProblemText(problem?.errmsg ?? problem?.error ?? problem?.message) ??
        `CNB answered HTTP ${reply.status}.`,
      retryAt:
        reply.status === 429
          ? retryAtFromHeader(reply.headers["retry-after"], yield* Clock.currentTimeMillis)
          : undefined,
    });
  });

  return CnbApi.of({
    response,
    request: Effect.fn("CnbApi.requestText")(function* (input) {
      return (yield* response(input)).text;
    }),
  });
});

export const layer = Layer.effect(CnbApi, make);
