import {
  TelemetryLockedError,
  type ServerSetTelemetryTierInput,
  type ServerTelemetryStatus,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { getTelemetryIdentity, type TelemetryOwner } from "./Identify.ts";

export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

const DISABLED_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
  lockedBy: "environment",
  lockDetail: "T3CODE_TELEMETRY_ENABLED",
};

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;
    readonly flush: Effect.Effect<void>;
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/telemetry/AnalyticsService") {}

/** @public */
export const make = Effect.gen(function* () {
  yield* getTelemetryIdentity;

  return AnalyticsService.of({
    status: Effect.succeed(DISABLED_STATUS),
    statusChanges: Stream.make(DISABLED_STATUS),
    record: Effect.fn("AnalyticsService.record")(function () {
      return Effect.succeed(false);
    }),
    recordError: Effect.fn("AnalyticsService.recordError")(function () {
      return Effect.succeed(false);
    }),
    setTier: Effect.fn("AnalyticsService.setTier")(function () {
      return Effect.fail(
        new TelemetryLockedError({
          lockedBy: "environment",
          lockDetail: "T3CODE_TELEMETRY_ENABLED",
          effectiveTier: "off",
        }),
      );
    }),
    flush: Effect.void,
    recordOwners: Effect.fn("AnalyticsService.recordOwners")(function () {
      return Effect.void;
    }),
    watchOwners: Effect.fn("AnalyticsService.watchOwners")(function () {
      return Effect.void;
    }),
  });
});

export const layer = Layer.effect(AnalyticsService, make);
