import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";

/**
 * Product telemetry is disabled in this build (PR #11 zero-telemetry policy).
 * Mounting `environmentPresentations.presentationsAtom` preserves hosted startup's early
 * connection warm-up without reading, storing, or propagating telemetry choices.
 */
export function startTelemetry(): () => void {
  return appAtomRegistry.mount(environmentPresentations.presentationsAtom);
}
