# Product usage data and diagnostics

Product analytics, identity/owner reporting, Clerk SDK telemetry, Expo OTA update checks, mobile crash reporting, Agent Feedback submission, and T3 Connect / Axiom trace exports are disabled in this build.

## What is disabled

- **Product usage events & agent feedback**: `AnalyticsService` is a no-op and never generates or persists an install ID (`anonymous-id`), reads linked Connect account owners, exposes the `t3_feedback` MCP tool or UI toggle (`agentFeedback: false`), or sends events to `ingest.t3.codes` / PostHog.
- **Third-party & relay tracing**: `isRelayTracingEnabled` and the shared relay tracer always stay off (`null` tracing configs), the relay Worker drops `/v1/mobile/observe` requests with `204` without Axiom forwarding, and release workflows neither read nor ship Axiom tokens.
- **Client & mobile telemetry**: Clients never allocate analytics device IDs, strip and omit `clientOwner`, `clientDevice`, `clientOsMajorVersion`, and `clientDeviceModel`, disable Clerk React and native SDK telemetry (`telemetry={false}` / `telemetryEnabled: false`), disable Expo OTA updates (`updates.enabled: false`), and keep `expo-observe` dispatching disabled (`https://observe.invalid`, including pre-JS Android WorkManager cancellation on upgrades).
- **Desktop network safeguard**: The Electron main process sets `T3CODE_TELEMETRY_ENABLED=false` at startup and cancels `session.defaultSession` requests across `http`, `https`, `ws`, and `wss` for `*.posthog.com`, `posthog.com`, `ingest.t3.codes`, `*.axiom.co`, `axiom.co`, `*.clerk-telemetry.com`, and `clerk-telemetry.com`.

## Local host diagnostics and agent activity

- **Browser to host diagnostics**: Authenticated Web and Desktop clients still send browser diagnostic spans to the connected user host's own `/api/observability/v1/traces` endpoint for local logging (`BrowserTraceCollector`) and optional forwarding when you configure OTLP endpoints on that host.
- **Publish agent activity**: **Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Local host resource diagnostics (`resourceTelemetry`) and user-configured OTLP exports remain functional. Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
