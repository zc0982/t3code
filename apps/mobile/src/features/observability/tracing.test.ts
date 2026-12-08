import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";

const { configureObserveMock } = vi.hoisted(() => ({
  configureObserveMock: vi.fn(),
}));

vi.mock("expo-observe", () => ({
  Observe: {
    configure: configureObserveMock,
  },
}));

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {},
    },
  },
}));

import { crashReportingAvailable, setCrashReportsEnabled } from "./observe";
import { setConnectionTracesEnabled } from "./diagnosticsSetting";
import * as Tracing from "./tracing";

const layerTracingTo = (fetchFn: typeof fetch) =>
  Tracing.layerFromConfig(
    {
      tracesUrl: "https://api.axiom.test/v1/traces",
      tracesDataset: "mobile-traces",
      tracesToken: "public-ingest-token",
    },
    {
      appVariant: "test",
      serviceInstanceId: "test-instance",
      serviceVersion: "1.2.3",
    },
  ).pipe(Layer.provide(layerRemoteHttpClient(fetchFn)));

it.effect("never sends relay traces and preserves typed failures even when enabled", () => {
  setConnectionTracesEnabled(true);
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  const layerTracing = layerTracingTo(fetchFn);
  const failure = { durationNanos: 1n };
  const layerTracedApplication = Layer.effectDiscard(
    Effect.fail(failure).pipe(
      Effect.withSpan("mobile.test.failed-span"),
      withRelayClientTracing,
      Effect.exit,
      Effect.flatMap((exit) => {
        const reason = exit._tag === "Failure" ? exit.cause.reasons[0] : undefined;
        return reason && Cause.isFailReason(reason)
          ? Effect.sync(() => {
              expect(reason.error).toBe(failure);
            })
          : Effect.die(new Error("Expected the original typed failure."));
      }),
    ),
  ).pipe(Layer.provide(layerTracing));

  return Layer.build(layerTracedApplication).pipe(
    Effect.scoped,
    Effect.andThen(
      Effect.sync(() => {
        expect(fetchFn).not.toHaveBeenCalled();
      }),
    ),
  );
});

it("keeps expo-observe dispatching disabled even when crash reporting is requested", async () => {
  expect(crashReportingAvailable).toBe(false);
  configureObserveMock.mockClear();
  await setCrashReportsEnabled(true);
  expect(configureObserveMock).toHaveBeenCalledWith({ dispatchingEnabled: false });
});
