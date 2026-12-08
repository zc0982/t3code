import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { RelayApi, type RelayMobileTelemetrySignal } from "@t3tools/contracts/relay";

/** Per client IP. Retained only to rate-limit legacy clients before dropping payloads. */
export const MOBILE_TELEMETRY_RATE_LIMIT = { limit: 120, periodSeconds: 60 } as const;

export class MobileTelemetryRateLimiter extends Context.Service<
  MobileTelemetryRateLimiter,
  { readonly allow: (key: string) => Effect.Effect<boolean> }
>()("t3code-relay/mobileTelemetry/MobileTelemetry/MobileTelemetryRateLimiter") {}

export class MobileTelemetry extends Context.Service<
  MobileTelemetry,
  {
    readonly handle: (
      request: HttpServerRequest.HttpServerRequest,
      params: { readonly projectId: string; readonly signal: RelayMobileTelemetrySignal },
    ) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
  }
>()("t3code-relay/mobileTelemetry/MobileTelemetry") {}

const errorResponse = (status: number, error: string, headers?: Record<string, string>) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, ...(headers ? { headers } : {}) });

const make = Effect.gen(function* () {
  const rateLimiter = yield* MobileTelemetryRateLimiter;

  const handle = Effect.fn("relay.mobile_telemetry.ingest")(function* (
    request: HttpServerRequest.HttpServerRequest,
    {
      projectId,
      signal,
    }: { readonly projectId: string; readonly signal: RelayMobileTelemetrySignal },
  ) {
    yield* Effect.annotateCurrentSpan({
      "relay.mobile_telemetry.project_id": projectId,
      "relay.mobile_telemetry.signal": signal,
    });

    const clientIp = request.headers["cf-connecting-ip"] ?? "unknown";
    if (!(yield* rateLimiter.allow(clientIp))) {
      yield* Effect.annotateCurrentSpan({ "relay.mobile_telemetry.outcome": "rate_limited" });
      return errorResponse(429, "rate_limited", {
        "retry-after": String(MOBILE_TELEMETRY_RATE_LIMIT.periodSeconds),
      });
    }

    // Legacy mobile builds still hit this route on flush; acknowledge cleanly without reading or forwarding telemetry.
    yield* Effect.annotateCurrentSpan({ "relay.mobile_telemetry.outcome": "disabled" });
    return HttpServerResponse.empty({ status: 204 });
  });

  return MobileTelemetry.of({ handle });
});

export const layer = Layer.effect(MobileTelemetry, make);

export const layerApi = HttpApiBuilder.group(
  RelayApi,
  "mobileTelemetry",
  Effect.fnUntraced(function* (handlers) {
    const telemetry = yield* MobileTelemetry;
    return handlers.handleRaw("ingest", ({ request, params }) => telemetry.handle(request, params));
  }),
);
