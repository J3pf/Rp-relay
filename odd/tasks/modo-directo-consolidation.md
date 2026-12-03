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

## Tasks

- T1 [pending] (S1, S2): Branch inventory with per-branch evidence and disposition — 9 refs classified; routes: parent inline (read-only git) ; commit: pending
- T2 [pending] (S3): Re-derive protocol version contract on both refs and record the compatibility rule — routes: parent inline ; commit: pending
- T3 [pending] (S6): Rebase `feat/modo-directo` onto `origin/main` — routes: parent inline ; commit: pending
- T4 [pending] (S5): Renumber `0006_pubkeys.sql` → `0010_pubkeys.sql` inside the rebase and keep `test/migration-0005.test.ts` honest — routes: parent inline ; commit: pending
- T5 [pending] (S4, S6): Resolve the six proven conflicted files without losing branch behaviour — routes: parent ; commit: pending
- T6 [pending] (S7): `npm install && npm test` plus `npm run check`, and prove v1 acceptance + migration-on-v9 — routes: verify ; commit: pending
- T7 [pending] (S8): Release unit `0.10.0`: version bumps, dep pin, `CHANGELOG.md`, `docs/RELEASE-NOTES-0.10.0.md`, `deploy/install.sh` pin, install docs — routes: parent inline ; commit: pending
- T8 [pending] (S1, S8): Tag `v0.10.0` and push only after explicit owner approval; then report the published artifacts — routes: parent (human decision) ; commit: pending

## Log

- L1 (owner intent, verbatim): "Intencion: actualizar y mejorar la rama de conexion mas directa. Detalles: Tenemos 3 proyectos que juntos componen a RP y teniamos una funcionalidad en construccion pero nuestro equipo tuvo que subir ajustes y estas ramas de mejora y facilidad de conexion quedaron atras, debemos pararnos en main o la rama principal remota de cada proyecto y traer los cambios que no tengamos en el remoto pero con el plus de que luego de que quede validado que todo quedo correcto, se debe mejorar el onbording de la app, para que este lista para salir a produccion."
- L2 (owner decisions): every branch with commits outside `origin/main` gets a proven disposition; real product work consolidates into `main`; experiments are archived with a written reason; the app guided onboarding (welcome → pair via v2 QR → pick project → first chat) plus production checklist is a later phase and out of scope for the relay; relay/plugin do not own the onboarding work.
- L3 (owner process rules): ODD is mandatory and this document is the only write allowed in Phase 1; no source edits, commits, merges, rebases, pushes, tags, branch deletions or releases; every claim cites a command and real output; technical artifacts in English; the orchestrator's measurements must be re-derived and confirmed or corrected one by one.
- L4 (measured 2026-12-03, Phase 1): `git status --short --branch` → `## feat/modo-directo` (clean, no untracked); `git rev-list --left-right --count origin/main...feat/modo-directo` → `53  10`; `git diff --shortstat origin/main...feat/modo-directo` → `38 files changed, 1328 insertions(+), 56 deletions(-)`; `git merge-base` → `775c770` (2026-10-29), which is the squash of PR `#5`; `fetch --dry-run` printed nothing, so the local refs match the remote; `feat/modo-directo` `package.json` is `0.6.1` while `origin/main` is `0.9.1`, i.e. the branch was cut at `v0.6.1` and missed six releases. Confirmed the orchestrator's 10/53, `+1328/-56`, 38 files and merge-base; corrected the framing (branch is six releases stale, not merely "behind").
- L5 (measured 2026-12-03, Phase 1): `git merge-tree --write-tree --name-only origin/main feat/modo-directo` exits `1` with six conflicts — `packages/protocol/src/app.ts`, `src/config.ts`, `src/http/routes/pair.ts`, `src/push/dispatcher.ts`, `src/relay.ts`, `test/migration-0005.test.ts`. 19 files were touched by both sides since `775c770`; 13 auto-merged. `git ls-tree origin/main migrations/` ends at `0009_blob_device_grants.sql`, so the branch's `0006_pubkeys.sql` collides with the applied sequence and would be skipped by `src/db/migrate.ts:34` (`m.version > cur`). Both worktrees are clean and `git stash list` is empty in each.
