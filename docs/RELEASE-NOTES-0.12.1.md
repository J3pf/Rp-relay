# Release Notes — Rp-relay v0.12.1

## Qué es esta versión

`v0.12.1` es una versión de endurecimiento de seguridad, E2E (`enc1`) y resiliencia operativa sobre `v0.12.0`, resultado de la auditoría integral 4R y verificación dual (*Judgment Day*). Es **100 % compatible y aditiva** respecto a `v0.12.0` y no requiere migraciones de SQLite.

## Lo que corrige

### Seguridad y proyección E2E (`enc1`)
- **`GET /v1/prompts` endurecido**: aplica `projectPromptForViewer()` por destinatario y filtra máquinas revocadas, cerrando la brecha respecto a `app.welcome.openPrompts`.
- **Redacción estricta (`agent.redacted === 1` / `withoutSealedContent`)**: respeta `agent.redacted === 1` en todas las rutas de proyección y elimina `tool`, `placeholder`, `sealedFor` y `push` en prompts redactados.
- **Alcance de `prompt.resolved`**: evita filtrar respuestas selladas a dispositivos distintos del destinatario.
- **`fitBody()` seguro**: protege claves obligatorias del protocolo, `options[].id` y sobres `Sealed` al truncar payloads extensos.

### Resiliencia del servidor y túneles
- **Ciclo de vida y limpieza**: fencing asíncrono en `Relay.stop()`, rollback limpio ante fallo parcial de arranque y limpieza de `tunnelStreams` en `HostService`.
- **Transporte y almacenamiento**: chequeo explícito de `send() === false` en `PromptService.answer()`, guarda de errores en streams de subida durante el GC previo de blobs, y endurecimiento de preview, `/healthz`, APNs/FCM, WebSocket y Agent Mesh.

## Compatibilidad

- **Sin migraciones SQLite** (esquema en `0010_pubkeys.sql`).
- Recomendado junto con **`Rp-plugin v0.8.1`** y **`Rp-app v0.12.2`**.
- **Node >= 22**.

## Verificación

- `npm run check` (Biome lint + TypeScript `typecheck` + `tsc -b` + Vitest suite completa: 59 archivos, 694 tests, 0 fallos).

## Upgrade

```bash
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.12.1/j3pf-rp-relay-0.12.1.tgz
sudo systemctl restart rp-relay
```

O con la imagen: `ghcr.io/j3pf/rp-relay:0.12.1`.
