# Relay observability

Third-party Axiom telemetry is disabled in `infra/relay`:

- The Worker does not attach an Axiom OTLP tracer (`infra/relay/src/worker.ts`) and sets `RELAY_WORKER_OBSERVABILITY` to `{ enabled: false }`.
- Clerk and DPoP authentication middleware (`infra/relay/src/http/Api.ts`) and APNs delivery processing (`infra/relay/src/agentActivity/ApnsDeliveries.ts`) do not annotate spans with `relay.auth.subject` or `user.id`.
- `POST /v1/mobile/observe/:projectId/v1/:signal` (`infra/relay/src/mobileTelemetry/MobileTelemetry.ts`) keeps its route contract and per-IP rate limiting (`429`), then acknowledges legacy requests with `204` without reading request payloads, looking up R2 source maps, or forwarding telemetry to Axiom.
- The Alchemy stack (`infra/relay/alchemy.run.ts`) does not provision Axiom datasets, views, monitors, or ingest tokens, and `PublishClientConfig` (`infra/relay/src/clientConfig.ts`) writes only `T3CODE_RELAY_URL`.

## Managing inactive tunnels and account deletions

- **Tunnel cleanup**: Set `RELAY_TUNNEL_CLEANUP_MODE=off` and redeploy the relay to pause inactive tunnel cleanup (see [Managed tunnel cleanup rollout](./03_release.md#managed-tunnel-cleanup-rollout)).
- **Account deletions**: Pending Clerk deletions in `relay_account_deletions` retry every 5 minutes in the scheduled sweep (`select * from relay_account_deletions where completed_at is null order by attempts desc`).
