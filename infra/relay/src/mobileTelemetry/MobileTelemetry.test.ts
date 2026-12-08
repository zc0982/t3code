import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { RelayApi } from "@t3tools/contracts/relay";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Etag from "effect/http/Etag";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { RELAY_HTTP_ROUTER_CONFIG } from "../http/Api.ts";
import * as RelayHttpApi from "../http/Api.ts";
import * as MobileTelemetry from "./MobileTelemetry.ts";

const PROJECT_ID = "d763fcb8-d37c-41ea-a773-b54a0ab4a454";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const makeHarness = (options: { readonly allow?: boolean } = {}) => {
  const rateLimitKeys: Array<string> = [];
  const layerTelemetry = MobileTelemetry.layer.pipe(
    Layer.provide(
      Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
        allow: (key) =>
          Effect.sync(() => {
            rateLimitKeys.push(key);
            return options.allow ?? true;
          }),
      }),
    ),
  );
  const httpEffect = HttpRouter.toHttpEffect(
    Layer.mergeAll(
      HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.mobileTelemetry)).pipe(
        Layer.provide(MobileTelemetry.layerApi.pipe(Layer.provide(layerTelemetry))),
        Layer.provide([NodeServices.layer, NodeHttpPlatform.layer, Etag.layerWeak]),
      ),
      RelayHttpApi.layerNotFoundRoute,
    ),
  ).pipe(Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG));
  const send = (request: Request) =>
    Effect.gen(function* () {
      const handler = yield* httpEffect;
      const response = yield* Deferred.make<HttpServerResponse.HttpServerResponse>();
      yield* HttpEffect.toHandled(handler, (_request, value) =>
        Deferred.succeed(response, value),
      ).pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request),
        ),
      );
      return yield* Deferred.await(response);
    });
  return { rateLimitKeys, send };
};

const ingest = (signal: string, body: string) =>
  new Request(`https://relay.test/v1/mobile/observe/${PROJECT_ID}/v1/${signal}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
    body,
  });

describe("MobileTelemetry", () => {
  it.effect("drops each signal with 204 and performs no outbound telemetry forwarding", () =>
    Effect.gen(function* () {
      const harness = makeHarness();
      const body = encodeJson({ resourceMetrics: [] });
      for (const signal of ["metrics", "traces", "logs"] as const) {
        const response = yield* harness.send(ingest(signal, body));
        expect(response.status).toBe(204);
      }
      expect(harness.rateLimitKeys).toEqual(["203.0.113.7", "203.0.113.7", "203.0.113.7"]);
    }),
  );

  it.effect("still enforces rate limiting with 429 before returning 204", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ allow: false });
      const response = yield* harness.send(ingest("logs", encodeJson({ resourceLogs: [] })));
      expect(response.status).toBe(429);
      expect(response.headers["retry-after"]).toBe(
        String(MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.periodSeconds),
      );
    }),
  );
});
