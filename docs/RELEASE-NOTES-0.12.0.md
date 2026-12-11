# Release Notes — Rp-relay v0.12.0

## Qué es esta versión

`v0.12.0` consolida el protocolo para **Modo Directo + cifrado E2E (`enc1`) en vivo**, **Gentle Shell Desktop / Engram** y telemetría de **progreso OSC 7501**, todo de forma **aditiva** sobre `v0.11.0` y sin migraciones de SQLite.

## Lo que trae

### Modo Directo y E2E (`enc1`) en vivo
- **`agent.devices.update` (`AgentDevicesUpdate`)**: cada vez que se empareja un dispositivo con `pubkey` (`POST /v1/pair/device`) o se revoca un dispositivo (`EntityService.revokeDevice`), el relay difunde el directorio actualizado a todos los agentes conectados. Así la primera sesión de `/rp serve` empieza a cifrar al instante tras escanear el QR sin reconectar.
- **Keepalive seguro para túneles en `single-host`**: `limits.directPingMs` pasa a **`45_000` ms** por defecto en perfil `single-host` (respetando `limits.directPingMs` / `RP_DIRECT_PING_MS` explícitos y manteniendo `300_000` ms en modo `full`/VPS) para evitar cortes de WebSocket inactivo detrás de Cloudflare (~100 s).
- **Cuestionarios sellados (`Question`)**: `Question.question` y `Question.header` aceptan `SealedText` (igual que `Option.label`) y `carriesSealedText` detecta todos los campos sellados del cuestionario.
- **Proyección por destinatario en `app.welcome.openPrompts`**: `projectPromptForViewer()` elimina siempre `push[]` y redacta prompts sellados para cualquier conexión sin `enc1` o que no coincida con `sealedFor`.

### Gentle Shell Desktop, Engram y Progreso OSC 7501
- **`host.memory.query` / `host.memory.result`**: consulta remota de observaciones de Engram desde la app móvil.
- **`agent.control` / `agent.control.result`**: control de modos de permisos, revisión RDD, perfiles de modelos, sesiones y cancelación de subagentes, además de workspaces `gsd` en `host.dirs`.
- **`AgentSummary.progress` (`0..100`)**: parseado desde `agent.statuses["rp:progress"]` (OSC 7501) y expuesto en vivo mientras el agente está online.

## Compatibilidad

- **Aditivo sobre `v0.11.0`**: sin campos eliminados ni migraciones SQLite nuevas (esquema en `0010_pubkeys.sql`).
- Recomendado junto con **`Rp-plugin v0.8.0`** y **`Rp-app v0.12.0`**.
- **Node >= 22**.

## Verificación

- `npm run check` (Biome lint + TypeScript `typecheck` + `tsc -b` + Vitest suite completa: 58 archivos, 677 tests, 0 fallos).

## Upgrade

```bash
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.12.0/j3pf-rp-relay-0.12.0.tgz
sudo systemctl restart rp-relay
```

O con la imagen: `ghcr.io/j3pf/rp-relay:0.12.0`.
