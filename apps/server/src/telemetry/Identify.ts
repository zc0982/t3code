import * as Effect from "effect/Effect";

export type TelemetryOwnerSource = "connect" | "device";

export interface TelemetryOwner {
  readonly source: TelemetryOwnerSource;
  readonly ownerId: string;
}

export const getTelemetryIdentity: Effect.Effect<{
  readonly distinctId: string | null;
  readonly installId: string | null;
}> = Effect.succeed({ distinctId: null, installId: null });

export const getServerOwners: Effect.Effect<ReadonlyArray<TelemetryOwner>> = Effect.succeed([]);
