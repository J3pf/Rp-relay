# rp-relay

Relay autoalojable (standalone o embebido en modo directo `single-host`) que conecta tus agentes Pi y sesiones externas (`rp-host`) con la app móvil RP (**Android e iOS**): lista de agentes en vivo, chat con historial paginado, cifrado de extremo a extremo (`enc1`), control remoto de archivos/terminal/worktrees, túnel de preview local, cuotas, push cifrado multicanal y **Agent Mesh**.

> Estado: **v0.15.0** (Fastify + `ws` + SQLite; Node.js ≥ 22).  
> Integrado de extremo a extremo con [`Rp-plugin`](https://github.com/J3pf/Rp-plugin) (extensión Pi + daemon `rp-host`) y [`Rp-app`](https://github.com/J3pf/Rp-app) (app móvil Android e iOS).  
> Distribución: tarballs en **GitHub Releases** e imágenes en **`ghcr.io/j3pf/rp-relay`** (no se publica en npm).

## Documentación

| Documento | Contenido |
|---|---|
| [docs/ARQUITECTURA.md](docs/ARQUITECTURA.md) | Visión global de los tres componentes, decisiones, hechos verificados de Pi, fases y riesgos |
| [docs/RESILIENCIA.md](docs/RESILIENCIA.md) | Escalabilidad, resiliencia, push sin Google y entrega interactiva nativa |
| [docs/COMPATIBILIDAD.md](docs/COMPATIBILIDAD.md) | Compatibilidad con `herdr`, `gentle-ai`, `gentle-shell`/`gentle-pi` y separación por PC |
| [docs/PROTOCOLO.md](docs/PROTOCOLO.md) | **Contrato** de red base v1 Plugin ⇄ Relay ⇄ App (WS, HTTP, push) |
| [docs/PROTOCOLO-V2.md](docs/PROTOCOLO-V2.md) | Enmienda aditiva v2: cifrado de extremo a extremo (`enc1`) y modo directo sin relay |
| [docs/PLAN-RELAY.md](docs/PLAN-RELAY.md) | Diseño del relay: stack, modelo de datos, operación y pruebas |
| [docs/INSTALACION.md](docs/INSTALACION.md) | Instalación (nativa, TLS integrado/ACME, Docker, Tailscale), Firebase/APNs, CLI y troubleshooting |

## Capacidades principales

| Área | Qué incluye |
|---|---|
| **Cifrado E2E (`enc1`, Protocolo v2)** | Aditivo y retrocompatible sobre `v: 1` (`WIRE_VERSION`). Directorio de claves públicas ECDH P-256 (`0010_pubkeys.sql`, `/v1/pair/*`, `GET /v1/machines`, `machines.update`) con actualización en vivo `agent.devices.update` al emparejar con `pubkey` o revocar dispositivos; `Question.question`, `Question.header` y los 5 campos de `PromptContext` (`happening`, `done`, `risk`, `recommendation`, `ifUnanswered`) admiten `SealedText` (detectado por `carriesSealedText()`); `prompt.opened` y `app.welcome` (`openPrompts` proyectado por visor vía `projectPromptForViewer`) eliminan `push[]` y redactan prompts sellados para dispositivos no destinatarios o sin `enc1`; cuerpos push sellados por dispositivo y precedencia absoluta del modo `redacted`. Contrato ejecutable en `packages/protocol/src/e2e.ts`. |
| **Perfil embebible `single-host`** | `startEmbedded()` (`src/embedded.ts`, `profile: "single-host"`) para el modo directo (`/rp serve` en `Rp-plugin`): omite token/rutas de admin, backups programados, watchdog systemd y renovación ACME, y ajusta el keepalive DirectPush por defecto a **45 s** (`limits.directPingMs = 45_000` ms, sobreescribible con `limits.directPingMs` o `RP_DIRECT_PING_MS`, manteniendo `300_000` ms en modo `full`/VPS) para evitar desconexiones WebSocket por inactividad en túneles (~100 s en Cloudflare). Complementado con `rp-relay pair --json` y `rp-relay qr <texto>`. |
| **Historial *tail-first* y pre-compactación** | `agent.subscribe` admite `limit` opcional (`1..5000`) para entregar primero la ventana más reciente con cursores (`hasMoreOlder`, `oldestSeq`, `oldestEntryIndex`). Los mensajes anteriores se cargan con `agent.history.older` → `agent.history.page`, y al agotar SQLite en snapshots truncados expone `hasEarlierHistory` + `historyBefore` para paginar turnos previos a `/compact` vía `agent.history.earlier` (tope de 180 KB con salvaguarda de 900 KB por entrada única y sin romper `hasMoreOlder: false` en apps antiguas). |
| **Control remoto del host (`host.*`)** | Enrutamiento estricto entre sesión móvil autenticada y host emparejado: `host.list_dirs` (con `workspaces` opcionales de Gentle Shell Desktop en `host.dirs`), `host.files.list`, `host.file.read` (tope de **128 KiB**), `host.file_export` (validación canónica de `sha256`/`size`/`mime` y permisos en `blob_device_grants`), `host.memory.query` (puente Engram), `host.agy_catalog` / `host.agy_artifacts` (catálogo y artefactos Brain de AGY v1.6.4+), `host.gentle_sessions` v0.1.39+ (`list` con `closed`/`todo`/`question`/`subagents`/`capabilities`, `wake`, `hibernate`, `close`, `undo`, `details` sin despertar, `get_close_asleep`/`set_close_asleep`, `hold`, `restart_if_idle`), `host.gentle_bots` (Private Bots, asignaciones, respuestas y agenda diaria), `host.term.snapshot` (`ifNoneMatch` / `etag` / `unchanged`), `host.term.input`, `host.spawn` (con `worktree`, `continueLast`, backend `acp` y opciones AGY), `host.worktree.remove`, `host.git_diff` y `host.git_discard`. Soporta backends `herdr`, `rex`, `tmux`, `wt`, `console` y `acp`, además de `devPorts` (`rp:ports`) en `AgentSummary`. |
| **Control Plane (`agent.control`)** | RPC bidireccional `agent.control` → `agent.control.result` (aislado por `agentId` + `reqId`, bloqueado en canal `direct` y máquinas revocadas) para Gentle Shell (`desktopRpcAvailable`, permisos `normal`/`auto`/`yolo`/`super-yolo`, revisión RDD `clone`/`global`, **Perfiles v2** `get_profile_editor`/`save_profile` sin bypass de `confirmation`, sesiones recientes, cancelación e hilo de subagentes, jobs, cambios de sesión, `background_subagents`, estado de actualización, modelos con `thinkingLevelMap` y cola) y controles AGY v1.6.4+ (`set_effort`, `set_thinking`, `set_agy_mode`, `rename_session`, `compact_conversations`). |
| **Túnel de preview autenticado** | Expone servidores de desarrollo `localhost` de un agente en línea y no redactado mediante `host.preview.open` → `/preview/:token` y `/preview/:token/*` (cookie `HttpOnly` `__rp_preview` para rutas raíz de SPAs). Enruta tráfico sobre WS con `host.tunnel.http.req` / `host.tunnel.http.res` / `host.tunnel.http.chunk` (streaming hasta **10 MiB** por respuesta) preservando cabeceras de seguridad (`X-Robots-Tag`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`). |
| **Media en línea (`agent_media`)** | Subida autenticada de imágenes raster por máquina (`POST /v1/blobs` con cabeceras `X-Rp-Blob-Scope: agent_media` y `X-Rp-Agent-Id`), validada por firma binaria (`png`, `jpeg`, `webp`, `gif`) y bloqueada si el agente está redactado. |
| **Push cifrado multicanal** | Entrega vía canal directo WebSocket (`push_outbox`), **FCM** (Android) y **APNs HTTP/2** (iOS, caché de clave `.p8` y pooling) con sobre AES-256-GCM por dispositivo, cuerpos `enc1` sellados por dispositivo y diagnóstico en `doctor`, `devices list` y `push test`. |
| **Telemetría, triage, cuotas y privacidad** | `AgentSummary` reporta estado en vivo, `activeTask`, metadatos de triage (`lastError`, `lastSeq`, `lastDoneSeq` en `0011_agent_triage_metadata.sql`, `subagentSummaries` hasta 5 chips con rastreo eager), uso de contexto (`contextTokens`/`contextWindow`/`contextPercent`), `devPorts`, eventos `"error"` persistidos y `progress` (`0..100` desde `rp:progress` / OSC 7501); cuotas tipadas por máquina vía `rp-host` (`0002_machine_quotas.sql`: sparklines, burn rate, pace, gasto, `resetCredits`, provenance, recomendación y ventanas `unlimited`); enmascarado total cuando `redacted === 1`. |

## Agent Mesh

Agent Mesh expone la topología viva de agentes que se comunican entre sí por máquina o de forma global:

- Detección automática del orquestador y jerarquías multinivel sin ciclos a partir de comunicaciones de intercom y orchestrator (`src/domain/peerResolution.ts`, `src/domain/mesh/`).
- Agrupación por componentes conectados con fallback por árbol de directorios de trabajo (CWD).
- Estado en vivo por nodo: actividad, tareas TODO, hasta 10 subagentes lanzados (en ejecución primero) y preguntas pendientes.
- Conexiones activas recientes y mensajes en vivo; el modo redactado oculta textos preservando la topología.
- Suscripción WebSocket (`mesh.subscribe` / `mesh.unsubscribe`, actualizaciones coalescidas ≤ 2/s) y endpoints REST `/v1/mesh`, `/v1/mesh/conversation` y `/v1/mesh/agents/:id/comms`.

## Ciclo de vida de los agentes

El cierre de agentes se sincroniza en ambos sentidos sin pérdida accidental del historial:

- **Cierre desde el terminal (`herdr`/host)**: el plugin notifica `agent.closed` (`pane_closed`) y el agente sale de las vistas activas. Una desconexión de red o caída del proceso solo lo marca offline.
- **Olvidar o cerrar desde la app**: `agent.forget` archiva agentes desconectados; para paneles gestionados por `rp-host`, `agent.close` cierra primero el panel (`host.herdr_close`) antes de archivar. Si el host falla, no se archiva y la app recibe un error tipado.
- **Archivado no destructivo**: mensajes, eventos y comunicaciones permanecen en SQLite y se consultan con `agent.archived` / `GET /v1/agents/archived`. La retención periódica no elimina agentes archivados.
- **Purga explícita**: `agent.purge` / `DELETE /v1/agents/:id` requiere que el agente esté archivado y desconectado para borrar su historial definitivamente.

## Inicio rápido

```bash
npm ci && npm run build
node dist/cli/index.js init --config ./config.json --data-dir ./data --public-url http://127.0.0.1:8787 --yes
RP_CONFIG=./config.json node dist/cli/index.js serve          # en otra terminal:
RP_CONFIG=./config.json node dist/cli/index.js pair device    # QR para la app
RP_CONFIG=./config.json node dist/cli/index.js doctor
```

## Despliegue en Ubuntu Server

Para producción (Ubuntu Server 22.04 / 24.04), se puede usar el instalador automatizado idempotente, el tarball de GitHub Releases o la imagen de contenedor `ghcr.io/j3pf/rp-relay`:

```bash
# Opción 1: Instalador automatizado con Caddy (descarga el tarball desde GitHub Releases)
sudo ./deploy/install.sh --public-url https://relay.midominio.com --caddy --name "Mi Relay"

# Opción 2: Instalación o actualización directa desde GitHub Releases
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.15.0/j3pf-rp-relay-0.15.0.tgz
sudo systemctl restart rp-relay

# Opción 3: Contenedor (GHCR)
docker pull ghcr.io/j3pf/rp-relay:0.15.0
```

### Rutas estándar del sistema

- **Configuración**: `/etc/rp-relay/config.json` (`root:rp-relay`, `640`)
- **Directorio de datos**: `/var/lib/rp-relay/` (`rp-relay:rp-relay`, `700`): `relay.db`, `blobs/`, `backups/`, `admin.token`
- **Servicio systemd**: `/etc/systemd/system/rp-relay.service` (`Type=notify`, `WatchdogSec=30`, usuario `rp-relay`)
- **Binario CLI**: `/usr/bin/rp-relay`

### Comandos CLI esenciales

```bash
# Diagnóstico de configuración, SQLite, push, URL pública y reloj
sudo -u rp-relay RP_CONFIG=/etc/rp-relay/config.json rp-relay doctor

# Emparejar la app móvil RP (Android / iOS) con QR o salida JSON legible por máquina
sudo -u rp-relay RP_CONFIG=/etc/rp-relay/config.json rp-relay pair device
sudo -u rp-relay RP_CONFIG=/etc/rp-relay/config.json rp-relay pair device --json

# Emparejar una PC (Pi / rp-host)
sudo -u rp-relay RP_CONFIG=/etc/rp-relay/config.json rp-relay pair machine --name "Mi PC" --context personal

# Renderizar cualquier URI/texto como QR en terminal (usado por el modo directo)
rp-relay qr "rp://pair?..."

# Logs del servicio
journalctl -u rp-relay -f
```

Guía completa de instalación, TLS integrado (ACME), Docker, Tailscale y resolución de problemas: [docs/INSTALACION.md](docs/INSTALACION.md).

## Desarrollo y estructura

Requiere **Node.js ≥ 22**.

| Comando | Qué hace |
|---|---|
| `npm run check` | Lint (Biome) + verificación de tipos + compilación + pruebas |
| `npm test` | Compila y ejecuta Vitest (contrato/fixtures, integración HTTP/WS, resiliencia, CLI y carga) |
| `npm run test:load` | Prueba de carga en proceso dedicado (50 agentes × 20 ev/s × 5 min; `-- --duration 20` para corrida corta) |
| `npm run dev` | Ejecuta `rp-relay serve` con `tsx` |

### Estructura del repositorio

- `packages/protocol/`: esquemas TypeBox canónicos (`@j3pf/rp-protocol`), primitivas E2E (`src/e2e.ts`) y fixtures de contrato (`fixtures/`).
- `src/`: `auth/`, `backup/`, `blobs/`, `cli/`, `db/`, `domain/` (incluye `mesh/`, `preview.ts`, `peerResolution.ts`), `http/routes/`, `push/`, `tls/`, `ws/`, `embedded.ts` y `relay.ts`.
- `migrations/`: 11 migraciones SQLite append-only (`0001_init.sql`..`0011_agent_triage_metadata.sql`):
  - `0001_init.sql`, `0002_machine_quotas.sql`, `0003_comms.sql`, `0004_perf_indexes.sql`, `0005_agent_archive.sql`, `0006_apns_push.sql`, `0007_mesh_events_idx.sql`, `0008_perf_indexes.sql`, `0009_blob_device_grants.sql`, `0010_pubkeys.sql`, `0011_agent_triage_metadata.sql`.
- `deploy/`: unidades systemd, Caddy, Docker Compose e `install.sh`.
- `test/`: pruebas unitarias, de contrato, integración, migraciones y carga.

## Referencias

- **Pi** (`earendil-works/pi`, base investigada v1.2.0; verificado contra **v1.5.2**): `packages/coding-agent/docs/{extensions,packages,rpc,rpc-extension-ui,json,security,sessions}.md`, `src/core/extensions/{types,runner}.ts`, `src/modes/{interactive/interactive-mode,rpc/rpc-mode}.ts`.
- [Remote Pi](https://github.com/jacobaraujo7/remote_pi) (Flutter + relay Rust + extensión Pi): emparejamiento QR y aprobaciones vía `@eko24ive/pi-ask`; sin push nativo.
- [Happy](https://github.com/slopus/happy) / Happier (`happier-dev`): wrapper CLI + servidor Fastify/Socket.IO con cifrado E2E.
- [Moshi](https://getmoshi.app/docs): terminal móvil + hook en el host con bandeja de aprobaciones y push.
- [gentle-shell / gentle-pi](https://github.com/Gentleman-Programming/gentle-shell) (**`^5.0.0`**), [gentle-ai](https://github.com/Gentleman-Programming/gentle-ai), [herdr](https://github.com/herdrdev/herdr) 0.9.3: entorno del usuario (ver [docs/COMPATIBILIDAD.md](docs/COMPATIBILIDAD.md)).
