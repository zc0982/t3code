import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { vi } from "vite-plus/test";

import {
  layer,
  makeConsent,
  RelayClientTracer,
  withLocalTracing,
  withRelayClientTracing,
} from "./relayTracing.ts";

function collectingTracer(spans: Array<string>): Tracer.Tracer {
  return Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        spans.push(span.name);
      };
      return span;
    },
  });
}

describe("withRelayClientTracing", () => {
  it.effect("uses the product tracer only for relay operations when explicitly provided", () =>
    Effect.gen(function* () {
      const userSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const userTracer = collectingTracer(userSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(Effect.withSpan("user.operation"), Effect.withTracer(userTracer));
      yield* Effect.void.pipe(
        Effect.withSpan("relay.operation"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(userTracer),
      );

      expect(userSpans).toEqual(["user.operation"]);
      expect(productSpans).toEqual(["relay.operation"]);
    }),
  );
});

it.effect("keeps consent disabled and never exports relay spans or calls fetch", () => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  const consent = makeConsent(() => true);
  expect(consent.current()).toBeNull();
  consent.update();
  expect(consent.current()).toBeNull();

  return Effect.void.pipe(
    Effect.withSpan("relay.request"),
    withRelayClientTracing,
    Effect.andThen(Effect.service(RelayClientTracer)),
    Effect.map((tracer) => {
      expect(Option.isNone(tracer)).toBe(true);
      expect(fetchFn).not.toHaveBeenCalled();
    }),
    Effect.provide(
      layer(
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
        { serviceName: "t3code-test", runtime: "node", serviceInstanceId: "id", client: "test" },
        { consent },
      ).pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn)),
      ),
    ),
  );
});

describe("withLocalTracing", () => {
  it.effect("keeps spans inside withLocalTracing on the local tracer", () =>
    Effect.gen(function* () {
      const userSpans: Array<string> = [];
      const productSpans: Array<string> = [];
      const userTracer = collectingTracer(userSpans);
      const productTracer = collectingTracer(productSpans);

      yield* Effect.void.pipe(
        Effect.withSpan("local.operation"),
        withLocalTracing,
        Effect.withSpan("relay.operation"),
        withRelayClientTracing,
        Effect.provideService(RelayClientTracer, Option.some(productTracer)),
        Effect.withTracer(userTracer),
      );

      expect(userSpans).toEqual(["local.operation"]);
      expect(productSpans).toEqual(["relay.operation"]);
    }),
  );
});
