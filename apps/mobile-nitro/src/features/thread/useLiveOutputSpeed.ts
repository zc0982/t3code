import { keptProviderTurns } from "@t3tools/client-runtime/state/context-window";
import {
  createScopedLiveOutputSpeedRegistry,
  type LiveSpeedOutput,
} from "@t3tools/client-runtime/state/usage-telemetry";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";

import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";

const speedRegistry = createScopedLiveOutputSpeedRegistry((ref, onProjection) =>
  appAtomRegistry.subscribe(
    environmentThreadDetails.quietThreadAtom(ref),
    (atomValue) => {
      const projection = atomValue?.projection;
      onProjection(
        projection
          ? {
              providerTurns: keptProviderTurns(projection),
              turnItems: projection.turnItems,
              activeProviderThreadId: projection.thread.activeProviderThreadId,
            }
          : null,
      );
    },
    { immediate: true },
  ),
);

export function useLiveOutputSpeed(threadRef: ScopedThreadRef | null): LiveSpeedOutput | null {
  return useSyncExternalStore(
    (listener) => speedRegistry.subscribe(threadRef, listener),
    () => speedRegistry.getSnapshot(threadRef),
    () => null,
  );
}
