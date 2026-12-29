# AGENTS.md — Rp-relay

Self-hostable HTTP/WebSocket relay server and push dispatcher for RemotePi (`@j3pf/rp-relay`, v0.15.0). Connects mobile clients (`Rp-app`, Android & iOS) with desktop coding agents and `rp-host` daemons (`Rp-plugin`), either as a standalone relay or embedded in `single-host` Direct Mode.

## Tech Stack & Architecture

- **Runtime**: Node.js >= 22, TypeScript (`tsc -b`), ESM.
- **Framework & Libraries**: Fastify, `@sinclair/typebox`, `@fastify/type-provider-typebox`, `ws` (`noServer` mode), `better-sqlite3`.
- **Formatting & Linting**: Biome (`npm run lint`).
- **Testing**: Vitest (`npm test`).

| Area | Path | Responsibility |
|---|---|---|
| Core domain | `src/domain/` | `agents.ts` (incl. `broadcastDevicesDirectory()`, eager `subagentSummaries` tracking, `lastError`/`lastDoneSeq` triage columns), `agentNames.ts`, `entities.ts` (device revocation triggers directory broadcast), `history.ts` (tail-first pagination + `hasEarlierHistory`/`historyBefore` handoff), `hosts.ts` (incl. `host.agy_catalog`, `host.agy_artifacts`, `host.gentle_sessions` v0.1.39+), `messages.ts` (incl. `agent.control` AGY/Profiles v2 & `agent.history.earlier` forwarding with 180 KB cap + 900 KB single-entry safeguard), `peerResolution.ts` (mesh peer matching), `preview.ts` (localhost preview tokens), `prompts.ts` (`enc1` `sealedFor` filtering), `publisher.ts`, `summaries.ts` (`AgentSummary.progress`, triage fields, viewer-scoped `openPrompts` + `PromptContext` via `projectPromptForViewer`), and `mesh/` (`service.ts`, `topology.ts`) |
| Embedded mode | `src/embedded.ts` & `src/config.ts` | `startEmbedded()` with `profile: "single-host"` for Direct Mode (skips admin token/routes, scheduled backups, systemd watchdog, and ACME renewal; lowers default `limits.directPingMs` to `45_000` ms via `SINGLE_HOST_DEFAULT_DIRECT_PING_MS` to survive ~100s tunnel idle WS timeouts while keeping `300_000` ms in `full`/VPS mode) |
| HTTP API | `src/http/` | Fastify server (`server.ts`) and routes: `pair.ts`, `devices.ts` (devices & machines), `agents.ts`, `agentTransport.ts` (long-poll), `mesh.ts`, `preview.ts` (`/preview/:token`, `/preview/:token/*`, SPA cookie fallback), `admin.ts`, `health.ts` |
| WebSockets | `src/ws/` | Real-time hubs for `/ws/app` (`foreground` & `direct`), `/ws/agent`, and `/ws/host`, plus HTTP long-poll fallback (`longpoll.ts`) |
| Push dispatcher | `src/push/` | Direct WS outbox (`dispatcher.ts`), FCM HTTP v1 (`fcm.ts`), APNs HTTP/2 (`apns.ts`), AES-256-GCM transport encryption (`crypto.ts`), per-device `enc1` sealed push bodies, and notification prefs (`prefs.ts`) |
| Blobs | `src/blobs/` | Disk store & GC (`store.ts`) and routes (`routes.ts`): device/machine uploads, `agent_media` machine-scoped raster image uploads (`X-Rp-Blob-Scope: agent_media` + `X-Rp-Agent-Id`), and per-device `blob_device_grants` |
| Persistence | `src/db/` & `migrations/` | SQLite runner (`src/db/index.ts`, `src/db/migrate.ts`, `src/db/repos/`) and 11 append-only SQL migrations (`0001_init.sql`..`0011_agent_triage_metadata.sql`) |
| Ops & CLI | `src/backup/`, `src/tls/`, `src/cli/` | SQLite `VACUUM INTO` backup/restore, integrated TLS/ACME, and CLI (`init`, `serve`, `pair [--json]`, `qr`, `machines`, `devices`, `push test`, `backup`, `restore`, `migrate`, `doctor`, `version`) |
| Protocol | `packages/protocol/` | Canonical TypeBox schemas (`@j3pf/rp-protocol`: `AgentSummary` triage metadata `lastError`/`lastSeq`/`lastDoneSeq`/`subagentSummaries`/`progress`, `AgentDevicesUpdate`, `Question` & `PromptContext` `SealedText` fields, `Answer` optional `text` alongside `optionIds`, `SubagentUpdateEvent.swarmRole`/`workflowPhase`, `"error"` persisted events, `AgentHistoryOlder.beforeCursor` + `agent.history.earlier` / `.result`, typed `MachineQuota`/`QuotaWindow.unlimited` v0.17 telemetry, `HostBackends.acp`, `HostSpawn` AGY fields & `continueLast`, `host.agy_catalog` / `host.agy_artifacts`, `host.gentle_sessions` v0.1.39+ / `host.gentle_bots`, expanded `AgentControlPayload`/`AgentControlResult` incl. `desktopRpcAvailable`, Profiles v2 `get_profile_editor`/`save_profile`, AGY `set_effort`/`set_thinking`/`set_agy_mode`/`rename_session`/`compact_conversations`, jobs, changes, subagent threads, background subagents, models + `thinkingLevelMap`, queue), `src/e2e.ts` (Protocol v2 `enc1` ECDH P-256 / HKDF-SHA256 / AES-256-GCM + `carriesSealedText`), and contract fixtures (`fixtures/`) |

### SQLite Migrations (`migrations/`)

Append-only schema history (never edit applied migrations):

1. `0001_init.sql` — Core tables (`meta`, `devices`, `machines`, `agents`, `events`, `prompts`, `blobs`, `push_outbox`, pairing)
2. `0002_machine_quotas.sql` — Per-machine AI quota snapshots
3. `0003_comms.sql` — Inter-agent communications (`comms`) for Agent Mesh
4. `0004_perf_indexes.sql` — Core query performance indexes
5. `0005_agent_archive.sql` — Agent archiving (`archived_at`)
6. `0006_apns_push.sql` — APNs device token and environment columns
7. `0007_mesh_events_idx.sql` — Partial index for `todo_update` / `subagent_update` mesh queries
8. `0008_perf_indexes.sql` — Partial indexes for acked `push_outbox` purge and unresolved `comms`
9. `0009_blob_device_grants.sql` — Per-device read grants (`blob_device_grants`) for `host.file_export`
10. `0010_pubkeys.sql` — P-256 public key directory columns on `machines` and `devices` (`enc1`)
11. `0011_agent_triage_metadata.sql` — Nullable `last_error` and `last_done_seq` columns on `agents` for Home Triage and `DoneUnseen`

## Sibling Repositories & Cross-Repo Contracts

`Rp-relay` is the canonical owner of the wire protocol: `docs/PROTOCOLO.md` (v1 baseline), `docs/PROTOCOLO-V2.md` (additive `enc1` E2E & Direct Mode amendment), `packages/protocol/src/e2e.ts`, and `packages/protocol/fixtures/`.

- **Mobile Client ([`J3pf/Rp-app`](https://github.com/J3pf/Rp-app), sibling `../Rp-app`)**: Android & iOS Compose Multiplatform app. After changing schemas or fixtures in `packages/protocol/`, sync and verify in `Rp-app` with `./scripts/sync-fixtures.sh [../Rp-relay]` and `:protocol:test`.
- **Host Daemon & Pi Extension ([`J3pf/Rp-plugin`](https://github.com/J3pf/Rp-plugin), sibling `../Rp-plugin`)**: Mirrors the contract in `src/shared/protocol.ts` and validates parity against `docs/PROTOCOLO.md`, `docs/PROTOCOLO-V2.md`, and fixtures (`npm run fixtures` / `test/contract.test.ts`).
- **Distribution**: Distributed via GitHub Releases tarballs and `ghcr.io/j3pf/rp-relay` container images (not published on npm).

## Commands

```bash
npm install         # Install dependencies
npm run check       # Full quality gate: lint + typecheck + build + tests
npm test            # Build and run Vitest suite
npm run lint        # Biome lint & format check
npm run format      # Auto-fix Biome formatting/lint issues
npm run typecheck   # TypeScript typecheck (including tests)
npm run build       # Compile workspaces (tsc -b)
npm run dev         # Start local relay via tsx
```

## Boundaries & Non-Obvious Conventions

1. **Protocol Adherence**:
   - All inbound HTTP and WebSocket payloads must be validated with TypeBox schemas before entering domain repositories.
   - Any wire-shape change must remain additive on `v: 1` (`WIRE_VERSION`) and ship with updated fixtures in `packages/protocol/fixtures/` (e.g., `down__agent.devices.update__basic.valid.json`, `appDown__agents.update__progress*.json`).
2. **Host & Agent Control RPC Routing**:
   - App-to-host RPCs (`host.list_dirs` [returning optional Gentle Desktop `workspaces`], `host.herdr_layout`, `host.spawn` [with optional `worktree`, `continueLast`, `acp` backend, and AGY options], `host.kill`, `host.git_diff`, `host.git_discard`, `host.file_export`, `host.files.list`, `host.file.read`, `host.term.snapshot`, `host.term.input`, `host.worktree.remove`, `host.memory.query`, `host.agy_catalog`, `host.agy_artifacts`, `host.gentle_sessions` [v0.1.39+ `list`/`wake`/`hibernate`/`close`/`undo`/`details`/`get_close_asleep`/`set_close_asleep`/`hold`/`restart_if_idle`], `host.gentle_bots`) must route strictly between the requesting authenticated mobile session and the paired host machine. Never broadcast host actions to unmatched sessions.
   - App-to-agent control RPC (`agent.control` → `agent.control.result` in `src/domain/messages.ts`) supports `get_state` (`desktopRpcAvailable`), `set_permission_mode`, `set_review_mode`, `cancel_subagent`, `apply_profile`, `clear_profile`, `get_profile_editor`, `save_profile` (stripping any `confirmation` field from mobile), `list_sessions`, `switch_session`, `list_jobs`, `get_job_output`, `cancel_job`, `get_changes`, `get_change_diff`, `get_subagent_thread`, `get_background_subagents`, `set_background_subagents`, `get_update_status`, `list_models`, `set_model`, `get_queue`, `edit_queued`, `send_queued_now`, and AGY controls (`set_effort`, `set_thinking`, `set_agy_mode`, `rename_session`, `compact_conversations`); it rejects `direct`-mode sockets and revoked machines, isolates pending `reqId`s per `agentId`, and cleans up waiters on disconnect/dispose.
   - Pre-compaction paging (`agent.history.older` with `beforeCursor` → `agent.history.earlier` → `agent.history.earlier.result`): forwards requester `deviceId` to the live agent with 10s waiter cleanup, caps responses at 180 KB (with a 900 KB single-entry safeguard), and never sets legacy `hasMoreOlder: true` at `oldestEntryIndex: 0`.
   - Relay-initiated host RPCs cover `host.herdr_close` and preview HTTP tunneling (`host.tunnel.http.req` → `host.tunnel.http.res` + streamed `host.tunnel.http.chunk`).
   - `host.preview.open` is handled in `PreviewService` (`src/domain/preview.ts`), issuing short-lived tokens bound strictly to an online, unredacted agent's active `devPorts`.
   - `host.file_export.result` must validate the stored blob (`uploaded_by`, `size`, `sha256`, expiry) before inserting a `blob_device_grants` row for the requesting device.
3. **Database & Secrets**:
   - SQLite migrations in `migrations/` are append-only. Never destructively alter existing migration files.
   - Never commit `.env` files, APNs `.p8` / FCM service-account credentials, or local database files (`relay.db*`).
4. **Resilience, Privacy & Push**:
   - Push dispatch fans out across Direct WebSocket outbox (`push_outbox`), FCM HTTP v1 (`src/push/fcm.ts`), and APNs HTTP/2 (`src/push/apns.ts`) with per-device AES-256-GCM transport encryption (`crypto.ts`).
   - Live E2E device directory: `AgentService.broadcastDevicesDirectory()` emits `agent.devices.update` (`AgentDevicesUpdate`) to all connected agents whenever `PairingService.pairDevice` pairs a device with a `pubkey` or `EntityService.revokeDevice` revokes a device, keeping E2E keys fresh without reconnecting sessions.
   - Sealed prompt scoping & detection: `Question.question`, `Question.header`, and all 5 `PromptContext` fields (`happening`, `done`, `risk`, `recommendation`, `ifUnanswered`) accept `SealedText` (matching `Option.label`), and `carriesSealedText()` checks `title`, `message`, `context.*`, `options[].label`, and `questions[].{question,header,options[].label}`. Never add plaintext `openPromptPreview` to `AgentSummary` (broadcast without per-viewer projection). Both live `prompt.opened` and `app.welcome` (`summaries.openPrompts({ deviceId, enc1 })` via `projectPromptForViewer()`) strip `push[]` and deliver sealed text only to `enc1` connections of the declared `sealedFor` device (redacting sealed prompts and stripping `context` via `withoutSealedContent()` for other/non-`enc1` viewers). Push delivery forwards each device's pre-sealed body (`prompt.open.push[]`) or falls back to an opaque no-content shape.
   - Direct keepalive profile defaults: `parseConfig()` (`src/config.ts`) defaults `limits.directPingMs` to `SINGLE_HOST_DEFAULT_DIRECT_PING_MS` (`45_000` ms) under `profile: "single-host"` to avoid idle WebSocket drops behind tunnels (~100s on Cloudflare), while preserving explicit `limits.directPingMs` / `RP_DIRECT_PING_MS` overrides and keeping `300_000` ms in `full`/VPS mode.
   - Redaction (`redacted === 1`) always takes precedence over sealed content on summaries (`lastError` and `subagentSummaries[].label` are stripped), prompts, push channels, preview tunnels, and `agent_media` uploads. `AgentSummary.progress` (`0..100` integer parsed from `agent.statuses["rp:progress"]` / OSC 7501) and monotonic `lastSeq`/`lastDoneSeq` are safe to expose without leaking content.
   - Notifications deduplicate/collapse via `promptId` (and per-ref collapse keys/IDs).

## Verification Before Turn End

Always run `npm run check` (`npm run lint && npm run typecheck && npm test`) and confirm exit code 0 before concluding code or schema changes.
