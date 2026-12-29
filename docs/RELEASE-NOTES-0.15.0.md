# Release Notes — Rp-relay v0.15.0

## Qué es esta versión

`v0.15.0` incorpora soporte completo de protocolo para **AGY v1.6.4+** (catálogo, artefactos Brain, backend `acp` opt-in, eventos de error persistidos y controles AGY), **Gentle Shell v0.1.39+** (sesiones `undo`/`details`/`close_asleep`/`hold`/`restart_if_idle` y **Perfiles v2**), **Home Triage** (`0011_agent_triage_metadata.sql`), cifrado E2E de `PromptContext`, paginación de historial pre-compactación (`agent.history.earlier`) y un ciclo completo de endurecimiento de seguridad y resiliencia (**4R**).

## Novedades

### Integración AGY v1.6.4+
- **Catálogo y artefactos Brain (`host.agy_catalog`, `host.agy_artifacts`)**: nuevos RPCs tipados para consultar catálogo de modelos/herramientas y exportar artefactos de AGY.
- **Backend `acp` y controles AGY**: `HostBackends` anuncia el backend opcional `acp`, `agent.control` valida y reenvía `set_effort`, `set_thinking`, `set_agy_mode`, `rename_session` y `compact_conversations`, `prompt.answer` admite texto editable `overwrite`, y los eventos `"error"` se persisten en el historial.

### Triage, Historial Pre-compactación y Gentle Shell v0.1.39+
- **Metadatos de triage (`0011_agent_triage_metadata.sql`)**: `AgentSummary` expone `lastError`, `lastSeq`, `lastDoneSeq` y `subagentSummaries` (rastreo eager) para Home Triage y estado `DoneUnseen`.
- **`PromptContext` cifrado E2E y `agent.history.earlier`**: los 5 campos de `PromptContext` admiten `SealedText` (`enc1`), y el relay reenvía `agent.history.earlier` con límite de 180 KB por página (y salvaguarda de 900 KB para entradas únicas sobredimensionadas).
- **Gentle Shell v0.1.39+ y Perfiles v2**: `host.gentle_sessions` añade `undo`, `details` sin despertar, `get_close_asleep`/`set_close_asleep`, `hold` y `restart_if_idle`; `agent.control` añade `get_profile_editor`/`save_profile`; `piquota` soporta ventanas `unlimited`.

### Seguridad, Confiabilidad y Supply Chain (4R)
- **Endurecimiento del servidor**: protección CSRF/Service-Worker en `/preview/*`, límites estrictos en máquinas revocadas y cuotas de blobs, topes en WebSocket/LongPoll, fan-out acotado y eliminación de reintentos zombie en APNs, refuerzo de redacción/autorización de prompts y fencing en cierre ordenado/backups/migraciones.
- **CI y despliegue**: acciones de GitHub Actions y base Docker fijadas por SHA/digest, y verificación de checksums en `deploy/install.sh`.

## Compatibilidad

- **Migración SQLite `0011_agent_triage_metadata.sql`** (aditiva, aplicada automáticamente al iniciar; `WIRE_VERSION = 1`).
- Recomendado junto con **`Rp-plugin v0.12.0`** y **`Rp-app v0.16.0`**.
- **Node >= 22**.
- *Nota*: `@j3pf/rp-relay` no se publica en npm; instala el tarball desde GitHub Releases o la imagen de GHCR.

## Verificación

- `npm run check` (Biome lint + TypeScript `typecheck` + `tsc -b` + Vitest suite completa: 66 archivos, 840 tests, 0 fallos) + verificación independiente (`PASS`).

## Upgrade

```bash
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.15.0/j3pf-rp-relay-0.15.0.tgz
sudo systemctl restart rp-relay
```

O con la imagen: `ghcr.io/j3pf/rp-relay:0.15.0`.
