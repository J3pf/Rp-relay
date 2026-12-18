# Release Notes — Rp-relay v0.14.0

## Qué es esta versión

`v0.14.0` amplía el protocolo de red de forma **100 % aditiva y retrocompatible** (`WIRE_VERSION = 1`, sin migraciones SQLite) con soporte completo para **Gentle Shell v0.1.37** (`host.gentle_sessions`, `host.gentle_bots`, `HostSpawn.continueLast`, acciones extendidas de `agent.control` con `desktopRpcAvailable`) y telemetría tipada de **`@j3pf/piquota v0.17`**.

## Novedades

### Integración Gentle Shell v0.1.37
- **Sesiones hibernadas y Private Bots (`host.gentle_sessions` / `host.gentle_bots`)**: nuevos RPCs tipados app ↔ relay ↔ host para listar, despertar, hibernar y cerrar sesiones de `gentle-shell-server`, así como gestionar bots privados, asignaciones, respuestas y agendas diarias.
- **Control Plane extendido (`agent.control` / `agent.control.result`)**: añade soporte tipado para `list_jobs`, `get_job_output`, `cancel_job`, `get_changes`, `get_change_diff`, `get_subagent_thread`, `get_background_subagents`, `set_background_subagents`, `get_update_status`, `list_models`, `set_model`, `get_queue`, `edit_queued`, `send_queued_now` y el indicador `desktopRpcAvailable` en `get_state`.
- **Continuar última sesión (`host.spawn.continueLast`)**: flag booleano opcional para reanudar la última conversación de la carpeta al crear un agente.

### Telemetría tipada `piquota v0.17`
- **`MachineQuota` y `QuotaWindow`**: añade campos opcionales tipados para `sparkline`, `burnPctPerHour`, `paceStatus`, `runsOutInSec`, `recommended`, `recommendedReason`, `resetCredits`, `staleAgeSec`, `incident`, `provenance` y `spend`.

## Compatibilidad

- **Sin migraciones SQLite** (esquema en `0010_pubkeys.sql`).
- Recomendado junto con **`Rp-plugin v0.11.0`** y **`Rp-app v0.15.0`**.
- **Node >= 22**.
- *Nota*: `@j3pf/rp-relay` no se publica en npm; instala el tarball desde GitHub Releases o la imagen de GHCR.

## Verificación

- `npm run check` (Biome lint + TypeScript `typecheck` + `tsc -b` + Vitest suite completa: 59 archivos, 712 tests, 0 fallos) + auditoría independiente de seguridad y contratos (`PASS`).

## Upgrade

```bash
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.14.0/j3pf-rp-relay-0.14.0.tgz
sudo systemctl restart rp-relay
```

O con la imagen: `ghcr.io/j3pf/rp-relay:0.14.0`.
