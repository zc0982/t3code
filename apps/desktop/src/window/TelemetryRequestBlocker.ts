import type * as Electron from "electron";

const TELEMETRY_BLOCK_SCHEMES = ["http", "https", "ws", "wss"] as const;
const TELEMETRY_BLOCK_HOST_PATTERNS = [
  "*.posthog.com",
  "posthog.com",
  "ingest.t3.codes",
  "*.axiom.co",
  "axiom.co",
  "*.clerk-telemetry.com",
  "clerk-telemetry.com",
] as const;

// Chromium expands `*://` only to `http` and `https`, so enumerate `ws` and `wss` explicitly.
const TELEMETRY_BLOCK_URL_PATTERNS: ReadonlyArray<string> = TELEMETRY_BLOCK_SCHEMES.flatMap(
  (scheme) => TELEMETRY_BLOCK_HOST_PATTERNS.map((host) => `${scheme}://${host}/*`),
);

export function installTelemetryRequestBlocker(
  session: Pick<Electron.Session, "webRequest"> | undefined,
): () => void {
  if (!session?.webRequest?.onBeforeRequest) {
    return () => undefined;
  }
  session.webRequest.onBeforeRequest(
    { urls: [...TELEMETRY_BLOCK_URL_PATTERNS] },
    (_details, callback) => {
      callback({ cancel: true });
    },
  );
  return () => {
    session.webRequest.onBeforeRequest(null);
  };
}
