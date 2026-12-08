import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService test", (it) => {
  it.effect(
    "is a no-op and never sends HTTP requests even when telemetry env vars are enabled",
    () =>
      Effect.gen(function* () {
        const capturedPaths: Array<string> = [];
        const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-telemetry-disabled-",
        });
        const layerTelemetry = AnalyticsService.layer.pipe(
          Layer.provideMerge(layerServerConfig),
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                T3CODE_TELEMETRY_ENABLED: true,
                T3CODE_TELEMETRY_KEY: "phc_test_key",
                T3CODE_TELEMETRY_HOST: "http://localhost",
              }),
            ),
          ),
        );
        const layerBatchServer = HttpServer.serve(
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            capturedPaths.push(request.url);
            return HttpServerResponse.jsonUnsafe({});
          }),
        );
        const layerRuntime = layerTelemetry.pipe(Layer.provideMerge(NodeHttpServer.layerTest));

        yield* Effect.gen(function* () {
          yield* Layer.launch(layerBatchServer).pipe(Effect.forkScoped);
          const analytics = yield* AnalyticsService.AnalyticsService;
          assert.isFalse(yield* analytics.record("test.disabled", { index: 1 }));
          assert.isFalse(yield* analytics.record("test.anonymous", {}, { anonymous: true }));
          yield* analytics.recordOwners([{ source: "connect", ownerId: "hash" }], "server");
          yield* analytics.flush;
        }).pipe(Effect.provide(layerRuntime));

        assert.deepEqual(capturedPaths, []);
      }),
  );
});
