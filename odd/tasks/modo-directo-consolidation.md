# Feature: Direct-connection consolidation — `Rp-relay` (next release `v0.10.0`)
Branch: `feat/modo-directo` @ `1e41315` (no upstream) → rebase onto `origin/main` @ `7093e46` (`v0.9.1`) | Runner: `npm install && npm test` (owner) and `npm run check` (repo `AGENTS.md`)
Phase 1 (this document's write) is discovery only: no source edits, commits, merges, rebases, pushes, tags or releases. `Rp-relay` is the first repo in the integration order; its `main` must be final before `Rp-plugin` and `Rp-app` integrate.

## Specs

### S1 — Every branch gets a proven disposition
- "debemos pararnos en main o la rama principal remota de cada proyecto y traer los cambios que no tengamos en el remoto".
- Each local branch and each `origin/*` branch with commits outside `origin/main` is classified MERGE, SUPERSEDED or ARCHIVE, with the command and output that proves it. Nothing stays unclassified.
- SUPERSEDED requires naming the commit/content already in `main`; ARCHIVE requires stating what the branch was and why production must not take it.

### S2 — Evidence over assertion
- No branch is called "already merged" or "safe" without a command and its real output (`git cherry -v`, `git grep <ref>`, `git merge-base --is-ancestor`, `git tag --merged`, CI workflow content at a ref).

### S3 — Protocol compatibility is a shipping requirement
- `origin/main` serves `PROTOCOL_VERSION = 1` / `MIN_PROTOCOL_VERSION = 1` (`packages/protocol/src/constants.ts:2-3`).
- `feat/modo-directo` sets `PROTOCOL_VERSION = 2` / `MIN_PROTOCOL_VERSION = 1` and `docs/PROTOCOLO-V2.md:183` states "un cliente v1 sigue conectando (regla de PROTOCOLO.md §3.3: versión actual y anterior)". Realizado: the merge MUST keep `MIN_PROTOCOL_VERSION = 1`.
- "A release that silently breaks an already-paired phone is a shipping defect": v1 app and v1 plugin must keep connecting and functioning (new sealed fields are a `string | sealed` union: `packages/protocol/src/e2e.ts:29`).
- The plan must state which protocol version `main` serves before and after the merge, and the minimum app/plugin versions that get `enc1`.

### S4 — Preserve the product work on `feat/modo-directo`
- 10 commits, 38 files, `+1328/-56`: e2e `enc1` primitives, opaque `SealedText`, machine-sealed push bodies per device, machine/device public key carry over WS and REST, embeddable single-host profile, machine-readable pair output + QR renderer, `PROTOCOLO-V2` contract docs.
- None of it may be dropped while resolving conflicts; behaviour is pinned by `test/e2e.test.ts`, `test/embedded.test.ts`, `test/pubkeys.test.ts`, `test/sealed-content.test.ts`, `test/sealed-push.test.ts`, `test/cli.test.ts`.

### S5 — Migrations are append-only and version-keyed
- `src/db/migrate.ts:15-17` parses the version from the four-digit filename prefix; `pendingMigrations` keeps only `m.version > currentVersion` (`src/db/migrate.ts:33-37`), and `schema_migrations.version` is a PRIMARY KEY.
- `origin/main` is already at `migrations/0009_blob_device_grants.sql`, so a new file named `0006_*.sql` (as on the branch: `migrations/0006_pubkeys.sql`) would never apply on an existing database. Re-prefixing the new migration is mandatory, not cosmetic.

### S6 — Integration strategy matches this repo's history convention
- `origin/main` has 0 merge commits (`git rev-list --merges origin/main | wc -l` → `0`); integration is linear (squash/rebase via PR, e.g. `775c770 … (#5)`).
- Therefore: rebase `feat/modo-directo` onto `origin/main`, resolve the proven conflicts, and land linearly — no merge commit.

### S7 — Verification before any release
- `npm install && npm test` (owner's command for this repo) and `npm run check` (`lint && typecheck && test`, repo `AGENTS.md`) must exit 0.
- Backward-compatibility evidence is part of verification: a v1 frame (`v: 1`) is accepted, sealed fields fall back to plaintext, and the migration applies to a database already at version 9.

### S8 — Release is a tag, and it is not npm
- Next semver `0.10.0` (additive protocol v2 + e2e capabilities = minor). `package.json` and `packages/protocol/package.json` both carry it, the root dependency pin `@j3pf/rp-protocol` must equal it, and `docs/RELEASE-NOTES-0.10.0.md` must exist or the tag fails.
- "Release generated" for this repo = tag push runs `.github/workflows/release.yml` → `verify` → `docker` (ghcr multi-arch) → `github-release` (packed tarball, installed and `--version` checked, attached with the curated notes). The `npm` job is skipped unless `vars.RP_PUBLISH_NPM=true`.
- Push, tag, release and any branch deletion remain explicit human decisions.

### S9 — The wire version and the feature version are different things
- `PROTOCOLO-V2.md` §11 documents that the envelope `v` stays `1` while `PROTOCOL_VERSION` rises to `2`. The code stamps `v: PROTOCOL_VERSION` in `packages/protocol/src/envelope.ts:69`, so every relay→peer frame today carries `v: 2`. A v1 promise that rests on clients accepting any integer is not a promise.
- Add `WIRE_VERSION = 1`; `envelope()` stamps `WIRE_VERSION`; gateway validation accepts `[MIN_PROTOCOL_VERSION, WIRE_VERSION]`. `PROTOCOL_VERSION = 2` remains the feature generation, negotiated through hello capabilities, never stamped on a frame.
- A test must assert the `v` of an outbound frame actually received by a peer is `1`, and that a v1-shaped peer parses it.

### S10 — Redaction always wins over sealed content
- `src/push/dispatcher.ts:449-450` selects the machine-sealed body for every prompt with one, bypassing the `redacted` branch at `:274-278`. A device configured for redacted notifications would receive full prompt content. Review findings `R3-001` and `R4-001` are this defect.
- Sealed selection must be gated on `!redacted`; the redacted path keeps producing `title = agentLabel`, `message = null`, no options, `redacted: true`.

### S11 — Sealed content only reaches peers that advertised `enc1`
- `prompt.opened` is broadcast to every app connection (`src/domain/prompts.ts:37`) and `summaries.prompt()` spreads the whole prompt payload, including the per-device `push[]` map of sealed bodies. One updated phone plus one v1 phone puts opaque content in front of a peer that cannot open it, and leaks other devices' sealed bodies to every app.
- App connections must record the `caps` advertised in `app.hello`. `prompt.opened` must never carry `push[]`, and a connection without `enc1` must receive a content-free variant instead of sealed fields.

### S12 — Documented install and upgrade commands work
- `docs/INSTALACION.md:29` and `:148` were moved to the v0.10.0 tag path but still name `j3pf-rp-relay-0.5.5.tgz`, a package that does not exist (`R3-002`, `R4-002`). Following the docs must produce a working install.

### S13 — Release notes state exactly what shipped
- The notes claim "el relay deja de poder leer el contenido" and `PROTOCOLO-V2.md:187` claims the relay stops computing previews. Both are false as implemented: `src/domain/agents.ts:63-77` still builds `lastMessagePreview` from stored text, `src/domain/mesh/topology.ts:449-456` still truncates comm text into `lastPreview`, and `src/db/repos/events.ts:16-27` still persists whole event payloads.
- The notes must name which paths are opaque (sealed prompt content and push bodies addressed to a device that advertised `enc1`) and which still derive previews server-side. An overclaiming privacy promise is the worst defect in this consolidation.

### S14 — The protocol document lists only what ships
- `PROTOCOLO-V2.md` §4 lists sealed fields (`agent.event` text/preview/detail, `prompt.settled.preview`, `agent.snapshot[].lastPreview`, mesh text) that the schema still types as plain strings (`mesh.ts:38,141`, `app.ts:55,79`, `common.ts:37-38`). A v2 peer that follows the document has its frames rejected today.
- The document must describe the implemented sealed surface and name the unimplemented fields as follow-ups.

### S15 — Bounded input and truthful CLI documentation
- `PushPromptBody.message` lost its `maxLength: 500` bound when it became `SealedText`; restore it on the plaintext branch of the union.
- `rp-relay pair --json` returns `{ code, uri?, relayUrl, expiresAt }` and no keys; it is documented as if it returned keys. Align code and notes, with `uri` present for the machine branch too.

## Tasks

- T1 [done] (S1, S2): Branch inventory with per-branch evidence and disposition — 1 MERGE, 8 SUPERSEDED, 0 ARCHIVE; routes: parent inline (read-only git) ; commit: `2f4a6a2` carries the doc
- T2 [done] (S3): Protocol contract re-derived on both refs and the compatibility rule recorded — routes: parent inline ; commit: `3c1b130`, `45b3f58`
- T3 [done] (S6): Rebased `feat/modo-directo` onto `origin/main` (`7093e46`), 10 commits preserved, no merge commit — routes: parent inline ; commit: `fa1a1e8` (tip of the rebase)
- T4 [done] (S5): `0006_pubkeys.sql` → `0010_pubkeys.sql` in the commit that introduces it, with `test/migration-0010.test.ts` (v9→10 and 0→10) and `test/migration-0006.test.ts` kept honest — routes: parent inline ; commit: `96e95c6`
- T5 [done] (S4, S6): Six conflicted files resolved (main authoritative for `dispatcher.ts`/`relay.ts`/`config.ts`/`pair.ts`, branch additive for sealed push and the embeddable guard) — routes: parent ; commit: `fa1a1e8` + `fce00f6` (formatting, named separately)
- T6 [done] (S7): `npm run check` green: lint + typecheck + 53 files / 609 tests; `npm run build` then `rp-relay --version` → `0.10.0`; v1 acceptance pinned by `test/protocol-v1-compat.test.ts` — routes: parent inline ; commit: `94e62fd`
- T7 [done] (S8): Release unit `0.10.0`: both package versions, protocol dep pin, lockfile, `CHANGELOG.md`, `docs/RELEASE-NOTES-0.10.0.md`, `deploy/install.sh`, `docs/INSTALACION.md` — routes: parent inline ; commit: `2f4a6a2`
- T8 [pending] (S1, S8): Tag `v0.10.0` and push only after explicit owner approval; then report the published artifacts — routes: parent (human decision) ; commit: pending

## Log

- L1 (owner intent, verbatim): "Intencion: actualizar y mejorar la rama de conexion mas directa. Detalles: Tenemos 3 proyectos que juntos componen a RP y teniamos una funcionalidad en construccion pero nuestro equipo tuvo que subir ajustes y estas ramas de mejora y facilidad de conexion quedaron atras, debemos pararnos en main o la rama principal remota de cada proyecto y traer los cambios que no tengamos en el remoto pero con el plus de que luego de que quede validado que todo quedo correcto, se debe mejorar el onbording de la app, para que este lista para salir a produccion."
- L2 (owner decisions): every branch with commits outside `origin/main` gets a proven disposition; real product work consolidates into `main`; experiments are archived with a written reason; the app guided onboarding (welcome → pair via v2 QR → pick project → first chat) plus production checklist is a later phase and out of scope for the relay; relay/plugin do not own the onboarding work.
- L3 (owner process rules): ODD is mandatory and this document is the only write allowed in Phase 1; no source edits, commits, merges, rebases, pushes, tags, branch deletions or releases; every claim cites a command and real output; technical artifacts in English; the orchestrator's measurements must be re-derived and confirmed or corrected one by one.
- L4 (measured 2026-12-03, Phase 1): `git status --short --branch` → `## feat/modo-directo` (clean, no untracked); `git rev-list --left-right --count origin/main...feat/modo-directo` → `53  10`; `git diff --shortstat origin/main...feat/modo-directo` → `38 files changed, 1328 insertions(+), 56 deletions(-)`; `git merge-base` → `775c770` (2026-10-29), which is the squash of PR `#5`; `fetch --dry-run` printed nothing, so the local refs match the remote; `feat/modo-directo` `package.json` is `0.6.1` while `origin/main` is `0.9.1`, i.e. the branch was cut at `v0.6.1` and missed six releases. Confirmed the orchestrator's 10/53, `+1328/-56`, 38 files and merge-base; corrected the framing (branch is six releases stale, not merely "behind").
- L5 (measured 2026-12-03, Phase 1): `git merge-tree --write-tree --name-only origin/main feat/modo-directo` exits `1` with six conflicts — `packages/protocol/src/app.ts`, `src/config.ts`, `src/http/routes/pair.ts`, `src/push/dispatcher.ts`, `src/relay.ts`, `test/migration-0005.test.ts`. 19 files were touched by both sides since `775c770`; 13 auto-merged. `git ls-tree origin/main migrations/` ends at `0009_blob_device_grants.sql`, so the branch's `0006_pubkeys.sql` collides with the applied sequence and would be skipped by `src/db/migrate.ts:34` (`m.version > cur`). Both worktrees are clean and `git stash list` is empty in each.

- L6 (Phase 2, rebase): `git rebase origin/main` replayed 10 commits; six files conflicted as predicted by merge-tree (`packages/protocol/src/app.ts`, `src/config.ts`, `src/http/routes/pair.ts`, `src/push/dispatcher.ts`, `src/relay.ts`, `test/migration-0005.test.ts`). Resolutions: `app.ts` keeps both imports and unions `AgentSummary` fields (`devPorts` from main, `caps` from the branch); `config.ts` keeps main's `TrustProxySchema` and adds `profile`; `relay.ts` keeps main's `chmodDbFiles`/`backupAsync`/`stmt` bodies and wraps the background timers in the branch's `profile !== "single-host"` guard; `pair.ts` keeps main's typed body pass-through (the branch's casts existed only because `pubkey` was not yet in the schema, and it is now); `dispatcher.ts` keeps main's `preFitted`/`preFittedApns`/`apns` result and adds `sealed` selection, with `apnsBody` using the sealed body when present so a sealed prompt is never sent in clear over APNs; `migration-0005.test.ts` keeps main's `toContain(5)`.
- L7 (Phase 2, migration): the file was renamed inside `96e95c6`, the commit that introduces it, because a renumber cannot precede the commit that creates the file. `test/migration-0010.test.ts` proves both paths: an existing database at schema 9 applies exactly `[10]` and ends with `machines.pubkey`/`devices.pubkey`, and a fresh database migrates 0→10. `test/migration-0006.test.ts` now excludes the new nullable `pubkey` column from its row-preservation comparison while asserting it is null, the same treatment it already gave `apns_token`/`apns_env`.
- L8 (Phase 2, verification): `npm run check` → `Test Files 53 passed (53)`, `Tests 609 passed (609)`, exit 0. `npm run build && node dist/cli/index.js --version` → `0.10.0`, the same assertion the release workflow makes on the packed tarball. `git diff --shortstat origin/main HEAD` at the release commit: 48 files, +1581/-118 (lockfile included).
- L9 (Phase 2, diffstat delta explained): pre-rebase `origin/main...branch` measured +1328/-56 against the 2026-10-29 base; post-rebase it measured +1364/-28 against `origin/main`. The 28 deleted lines are not lost: `src/relay.ts` 27→1, `src/http/routes/pair.ts` 2→0 and `test/migration-0005.test.ts` 1→0 are deletions of lines that main had already rewritten or removed (the relay.ts block was pure re-indentation that biome then collapsed), and `src/push/dispatcher.ts` 2→3 is the sealed/APNs resolution. Every other file keeps its original deletion count. Net: 56 − 26 − 2 − 1 + 1 = 28.
- L10 (Phase 2, slice boundary): 1649 authored changed lines in 13 commits, past the ~400-line review slice. Delivery shape: one linear landing of the rebased feature branch (this repo has 0 merge commits and squash/rebase deliveries), with the release unit and the compatibility test as separable tail commits (`94e62fd`, `2f4a6a2`) for review.
- L11 (native review, recorded UNAVAILABLE): `gentle_review_run` on `7093e46..dc1ebf7` (baseRef `7093e46`, committedOnly, lenses risk/resilience/reliability, escalated item 1) froze tier high (1705 changed lines, correction budget 200) and ran the three lens reviewers to `stopReason: stop`, then failed at the refuter stage with `Reviewer completion failed for review-refuter: 400: {"type":"server_error","message":"Model kimi-k2.7-code isn't included in OpenCode Go."}` from provider `opencode-go`, `mutation_performed: false`. Bound STATUS (`review-c5521e357d3ebbd3`) reoffers exactly one slot, `review.capture-refuter` (`reason_code: provider_refuter_required`); resubmitting it reproduces the same deterministic 400, so it was not retried. The lens outputs were never admitted and are therefore **not findings**: this candidate has **no native review verdict**. Lineage `review-c5521e357d3ebbd3` stays in `reviewing` at generation 1 and is not abandoned or recovered. Decision (orchestrator): recorded here as unavailable; the refuter model is harness configuration for the whole machine and stays with the owner, not with this repository.
- L12 (follow-ups, not silently inherited): CI `push` run for `dc1ebf7` is `47043937543` (conclusion `success`). `npm audit` reports 13 advisories on the installed tree (2 critical: `cross-spawn` 7.0.0-7.0.6, `websocket-driver` <=0.8.1; 3 high: `follow-redirects` 1.16.0-1.16.1, `node-forge` <=1.4.3, `ws` 8.0.0-8.22.2 — the only direct one; 8 moderate). None was chased inside the 0.10.0 unit on purpose: dependency upgrades are their own decision and their own review slice.
- T11 [done] (S9): split `WIRE_VERSION` from `PROTOCOL_VERSION`, stamp frames with the wire version, validate against it, and assert the received `v` — routes: parent inline ; commit: `b14e56c`
- T12 [done] (S10): gate sealed push selection on `!redacted` so the redaction path keeps winning — routes: parent inline ; commit: `b14e56c`
- T13 [done] (S11): per-connection `enc1` capability, strip `push[]` from `prompt.opened`, content-free variant for non-`enc1` peers — routes: parent inline ; commit: `b14e56c`
- T14 [done] (S12): fix the tarball names in `docs/INSTALACION.md` — routes: parent inline ; commit: `b14e56c`
- T15 [done] (S13): rewrite the release notes to the shipped opacity boundary — routes: parent inline ; commit: `b14e56c`
- T16 [done] (S14): align `PROTOCOLO-V2.md` §4/§10/§11 with the implemented sealed surface — routes: parent inline ; commit: `b14e56c`
- T17 [done] (S15): restore `maxLength: 500` on `PushPromptBody.message` and fix `pair --json` (`uri` for machines, no keys claim) — routes: parent inline ; commit: `b14e56c`
- T18 [done] (S9-S15): `npm run check` green (53 files / 611 tests) plus the new assertions (outbound `v`, redaction over sealed, non-`enc1` peer, exact `pair --json` keys) — routes: parent verify ; commit: `b14e56c`
- T19 [pending] (S9, follow-up D4): the v1 app case asserts non-closure only indirectly — tighten it — routes: follow-up ; commit: pending
- T20 [pending] (S12, follow-up D7): the migration test reconstructs "schema 9" from today's files — pin a fixture instead — routes: follow-up ; commit: pending
- T21 [pending] (S15, follow-up): 1 MiB frame headroom under base64 inflation — routes: follow-up ; commit: pending
- T23 [pending] (harness defect, follow-up): the native `correction_required` closure carried only byte counts and the next STATUS no longer exposed the finding text, so the findings that must drive a correction were unreadable; a correction verdict whose findings cannot be read is unactionable — reported to the orchestrator as a harness defect, not worked around by reconstruction
- T22 [pending] (deps, follow-up): 13 advisories (2 critical, 3 high, 8 moderate; `ws` the only direct one) — its own slice, not this release — routes: follow-up ; commit: pending

- L13 (correction round, orchestrator verdict): the native refuter ran on the fixed model `opencode-go/glm-5.3-flash` and returned `correction_required` with four frozen findings, all `CRITICAL` and provider-corroborated: `R3-001`/`R4-001` (the sealed push bypasses the redacted path, `src/push/dispatcher.ts:449-450`) and `R3-002`/`R4-002` (`docs/INSTALACION.md:29` and `:148` point at the v0.10.0 tag but still request `j3pf-rp-relay-0.5.5.tgz`). Both are mine, both are real, and both are introduced by this consolidation. Independently, the orchestrator's verifier raised four more that the refuter did not freeze: D1 the envelope stamps `v: 2` while the contract says `v` stays `1` (the v1 promise rests on client leniency), D2 `PROTOCOLO-V2` §4 lists sealed fields that the schema does not implement, D3 the release notes overclaim privacy (previews are still computed server-side), D6 `pair --json` is documented as returning keys. Decisions recorded here as S9-S15 and tasks T11-T18; D4/D7 and the 1 MiB headroom and the dependency advisories become T19-T22. The tag stays blocked until the privacy claim is true.
- L14 (correction applied): `b14e56c` addresses the four frozen findings and the verifier ones in one unit, with RED observed first: with `src/domain/prompts.ts` and `src/push/dispatcher.ts` reverted, `test/prompts.test.ts` failed with "expected [ { …(2) } ] to be undefined" and `test/sealed-push.test.ts` with "expected { s: 1, …(3) } to be undefined"; both pass with the fix. Wire version split into `WIRE_VERSION = 1` (stamped, validated) versus `PROTOCOL_VERSION = 2` (capability generation); the v1 compatibility test now asserts the `v` a peer actually receives is `1`. Three existing tests (`test/load/generator.ts`, `test/runtime-apns-hardening.test.ts`, `test/sealed-content.test.ts`) hand-built frames or peers against the old assumptions and were corrected rather than worked around: frames now carry `WIRE_VERSION`, and the sealed-transparency test connects a peer that advertises `enc1`. `npm run check` → 53 files / 611 tests, exit 0.
- L15 (recovery attempt, blocked on native inputs): the owner authorized RECOVER for lineage `review-c5521e357d3ebbd3` alone, with disposition `scope_changed` and successor `review-543a25c1c1d56fc7`, to be run exactly as printed. The facade answered `status: blocked`, `outcome: native-input-required`, `native_operation: review recover`, `missing_input: ["actor","reason"]`, `mutation_performed: false`. The printed continuation carries six flags and no `actor`/`reason`, so the native operation cannot be satisfied from it; inventing those two strings would be writing unrequested values into an authority record. Reported instead of guessed.
