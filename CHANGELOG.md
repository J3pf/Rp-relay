# Changelog

Todas las novedades y cambios notables de este proyecto se documentan en este archivo.

El formato se basa en [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/)
y el proyecto se adhiere a [Semantic Versioning](https://semver.org/lang/es/).

## [Unreleased]

## [0.15.0] - 2026-12-29

### Añadido
- **Integración AGY v1.6.4+**: nuevos RPCs `host.agy_catalog` y `host.agy_artifacts`, soporte para el backend opcional `acp` en `HostBackends`, persistencia de eventos `"error"` en el historial, reenvío validado de controles AGY (`set_effort`, `set_thinking`, `set_agy_mode`, `rename_session`, `compact_conversations`), opciones de lanzamiento AGY y texto `overwrite` en `prompt.answer`.
- **Triage móvil, historial pre-compactación y Gentle Shell v0.1.39+**:
  - Migración SQLite `0011_agent_triage_metadata.sql` (`lastError`, `lastSeq`, `lastDoneSeq`) y rastreo eager de `subagentSummaries`.
  - Soporte E2E `SealedText` para los 5 campos de `PromptContext`, más reenvío `agent.history.earlier` con tope de 180 KB y salvaguarda de 900 KB por entrada única.
  - Acciones extendidas de `host.gentle_sessions` (`undo`, `details` sin despertar, `get_close_asleep`/`set_close_asleep`, `hold`, `restart_if_idle`), **Perfiles v2** (`get_profile_editor`/`save_profile`) en `agent.control` y soporte `unlimited` en ventanas de `piquota`.

### Seguridad y Resiliencia (Auditoría 4R)
- **Preview, Mesh y Blobs**: endurecimiento de CSRF/Service-Worker en el túnel de preview, límites de consultas para máquinas revocadas y cuotas de blobs.
- **Push, Dominio y Transporte**: fan-out acotado en push, prevención de reintentos zombie en APNs con preservación de metadatos sellados, refuerzo de redacción/autorización de prompts/límites de historial, topes en WebSocket/LongPoll, fencing en shutdown/backups y serialización de migraciones.
- **CI y Supply Chain**: SHAs fijados en workflows de GitHub Actions, digest fijado en Docker, verificación de checksums en `deploy/install.sh` y paridad de 254 fixtures de contrato.

### Compatibilidad
- **Migración SQLite `0011_agent_triage_metadata.sql`** (aditiva y automática al arrancar; `WIRE_VERSION = 1`).

## [0.14.0] - 2026-12-17

### Añadido
- **Protocolo Gentle Shell v0.1.37**: nuevos RPCs `host.gentle_sessions` (`list`/`wake`/`hibernate`/`close`), `host.gentle_bots` (bots privados, asignaciones, respuestas y agenda diaria), flag opcional `HostSpawn.continueLast` y acciones extendidas en `agent.control` / `agent.control.result` (jobs, cambios de sesión, hilo de subagentes, política `background_subagents`, estado de actualización, `list_models`/`set_model`, cola editable y `desktopRpcAvailable`).
- **Telemetría tipada de cuotas (`piquota v0.17`)**: campos opcionales `sparkline`, `burnPctPerHour`, `paceStatus`, `runsOutInSec`, `recommended`, `recommendedReason`, `resetCredits`, `staleAgeSec`, `incident`, `provenance` y `spend` en `MachineQuota` / `QuotaWindow`, con fixtures sincronizados.

### Compatibilidad
- **Aditivo sobre 0.13.0**: sin migraciones SQLite ni rupturas de contrato (`WIRE_VERSION = 1`).

## [0.13.0] - 2026-12-16

### Añadido
- **Negociación en vivo de capacidades E2E (`enc1`)**: `AgentHello` acepta `caps` opcional, `AgentSummary` expone `caps` vivas de la conexión activa y `MachineSummary` evita anunciar `caps: ["enc1"]` cuando todos los agentes conectados declaran explícitamente `caps: []`, preservando el fallback legado cuando `caps` se omite.
- **Proyección multi-dispositivo `sealedViews` en `prompt.open`**: `projectPromptForViewer()` y `PromptService.onPluginOpen()` eliminan siempre `sealedViews[]` y `push[]` antes de entregar a clientes y proyectan a cada dispositivo `enc1` su propia vista sellada (`sealedFor`), redactando a terceros.
- **Código de error `e2e_unseal_failed` en `user.message.ack`**: añadido al esquema y fixtures del protocolo para reportar rechazos de descifrado de forma visible en la app.

### Seguridad
- **Autorización por destinatario en `PromptService.answer()`**: rechaza respuestas WS (`unauthorized`/`forbidden`) y HTTP (`403`) de dispositivos no incluidos en `sealedViews`/`sealedFor` antes de mutar SQLite o reenviar al agente, evitando cierres cruzados de prompts abiertos.

### Compatibilidad
- **Aditivo sobre 0.12.1**: sin migraciones SQLite ni rupturas de contrato (`WIRE_VERSION = 1`).

## [0.12.1] - 2026-12-11

### Corregido
- **Proyección E2E y redacción de prompts**:
  - `GET /v1/prompts` aplica `projectPromptForViewer` y excluye prompts de máquinas revocadas, igualando el comportamiento de `app.welcome.openPrompts`.
  - `agent.redacted === 1` prevalece consistentemente sobre contenido de prompts y `withoutSealedContent()` limpia `tool`, `placeholder`, `sealedFor` y `push`.
  - `prompt.resolved` restringe la difusión de respuestas selladas únicamente al dispositivo destinatario.
  - `fitBody()` preserva las claves obligatorias del contrato, `options[].id` y envelopes `Sealed` al recortar payloads grandes.
- **Resiliencia de ciclo de vida y transporte**:
  - Fencing asíncrono en `Relay.stop()` y arranque parcial limpio ante fallos en inicialización.
  - Limpieza determinista de `tunnelStreams` en `HostService` y validación de `send() === false` en `PromptService.answer()`.
  - Endurecimiento en rutas de preview, `/healthz`, APNs/FCM, WebSocket, Agent Mesh y guardado contra errores del stream de subida durante el GC previo al pipeline de blobs.
- **Documentación y despliegue**: sincronización de contratos y `deploy/install.sh` (incluyendo 14 pruebas de regresión en `test/hardening-v012.test.ts`).

### Compatibilidad
- **Aditivo sobre 0.12.0**: sin cambios de esquema SQLite ni rupturas de contrato (`WIRE_VERSION = 1`).

## [0.12.0] - 2026-12-10

### Añadido
- **Control plane de Gentle Shell Desktop y memoria Engram** (aditivo):
  - `host.memory.query` / `host.memory.result` para consultar Engram desde el cliente móvil.
  - `agent.control` / `agent.control.result` (modos de permisos, revisión RDD, perfiles de modelos, sesiones recientes y cancelación de subagentes) y workspaces `gsd` en `host.dirs`.
- **Progreso OSC 7501 en resúmenes** (`AgentSummary.progress`, `0..100` entero): parseado desde `agent.statuses["rp:progress"]` sin migración SQLite, visible incluso con `redacted`.
- **Directorio E2E en vivo (`agent.devices.update`)**: difundido a todos los agentes conectados al emparejar un dispositivo con `pubkey` (`POST /v1/pair/device`) o al revocarlo (`EntityService.revokeDevice`), junto con su fixture `down__agent.devices.update__basic.valid.json`.
- **Sellado completo de cuestionarios (`Question`)**: `Question.question` y `Question.header` aceptan `SealedText` (igual que `Option.label`) y `carriesSealedText` inspecciona ambos campos.

### Corregido
- **Keepalive de DirectPush detrás de túneles (`single-host`)**: `parseConfig()` fija `limits.directPingMs` en `45_000` ms por defecto en perfil `single-host` (respetando overrides explícitos y manteniendo `300_000` ms en VPS/`full`) para evitar cortes silenciosos en túneles como Cloudflare (~100 s).
- **Proyección por destinatario de `openPrompts` en `app.welcome`**: `summaries.openPrompts({ deviceId, enc1 })` elimina siempre `push[]` y redacta prompts sellados para dispositivos no destinatarios o sin `enc1`.

### Compatibilidad
- **Aditivo sobre 0.11.0**: sin migraciones SQLite nuevas; `WIRE_VERSION = 1` y compatibilidad v1 intactos.

## [0.11.0] - 2026-12-04

Esta versión empaqueta trabajo de la línea de control remoto (`feat/remote-control-suite`
y `feat/remote-control-polish`) que ya estaba en `main` y que **no fue escrito por quien
prepara este release**. No se le atribuye trabajo propio nuevo: el protocolo v2 (`enc1`)
ya se publicó en 0.10.0 y aquí sólo viaja como base.

### Añadido (línea de control remoto, trabajo ajeno a este release)
- **RPCs de host** (aditivos; `packages/protocol/src/host.ts`, `packages/protocol/src/registry.ts`):
  `host.files.list`, `host.file.read` (`maxBytes` acotado a 128 KiB por petición),
  `host.term.snapshot`, `host.term.input` y `host.worktree.remove`. El relay los enruta;
  los ejecuta el host emparejado.
- **`worktree` opcional en `host.spawn`**: el host puede crear el worktree al lanzar el agente.
- **Revalidación de terminal**: `host.term.snapshot` acepta `ifNoneMatch` y responde `etag`/`unchanged`,
  de modo que el cliente no recibe el contenido otra vez si nada cambió.
- **Túnel de preview a un dev-server local autenticado** (`src/domain/preview.ts`,
  `src/http/routes/preview.ts`): `host.tunnel.http.req`, `host.tunnel.http.res` y
  `host.tunnel.http.chunk`, con streaming por WebSocket en trozos y tope de 10 MiB por respuesta.
- **Fixtures de contrato** de todos los métodos nuevos en `packages/protocol/fixtures/`.

### Corregido (misma línea, trabajo ajeno a este release)
- Las cabeceras del dev-server en el túnel ya no pueden sobrescribir las cabeceras de seguridad del relay.
- Con `publicUrl` de loopback el túnel emite una URL relativa, y las cookies del túnel se recortan.
- Las peticiones de fallback con cookie y cuerpo no JSON leen el cuerpo en crudo.

### Compatibilidad
- Aditivo sobre 0.10.0: sin campos ni métodos eliminados. El sobre sigue en `v: 1`
  (`WIRE_VERSION`) y `enc1` sigue siendo una capacidad anunciada, no un número de frame.

### Límites de esta verificación
- Verificado: `npm run check` (lint + typecheck + test) en clon frío de `09a1a28`,
  55 archivos y 647 tests en verde, más la instalación del tarball con `--version`.
- **No verificado aquí**: el túnel de preview contra un dev-server real, ni el consumo de
  los RPC nuevos desde app o plugin. Este release no cambia el relay de producción.

## [0.10.0] - 2026-12-03

### Añadido
- **Protocolo v2: cifrado de extremo a extremo (`enc1`)** (aditivo; `docs/PROTOCOLO-V2.md`): primitivas de clave pública por par (máquina ⇄ dispositivo), sobre `sealed` opaco con AAD ligado a tipo e id, y `SealedText = string | sealed` en los campos de contenido (`title`, `message`, etiquetas de opción). Una máquina que no conoce la clave del dispositivo sigue enviando el cuerpo en claro de v1.
- **Directorio de claves públicas**: `machines.update` y `GET /v1/machines` publican `pubkey`, y `POST /v1/pair/{machine,device}` aceptan `pubkey` opcional. Sólo se guarda la mitad pública (migración `0010_pubkeys.sql`).
- **Push sellado por dispositivo**: la máquina puede adjuntar un cuerpo sellado por dispositivo al prompt; el relay lo entrega sin poder leerlo (`push.notify` y el outbox) y cae al cuerpo en claro cuando no hay clave.
- **Perfil embebible de host único** (`profile: "single-host"`): relay sin token de admin automático, sin backups programados, sin watchdog y sin renovación ACME, pensado para incrustarse en un host ya gestionado.
- **Salida de emparejamiento legible por máquina y renderizador QR genérico** en la CLI (`rp-relay pair --json`, `rp-relay qr`).

### Cambiado
- `PROTOCOL_VERSION` pasa a **2** y `MIN_PROTOCOL_VERSION` sigue en **1**: el relay habla v2 y **acepta clientes v1** (PROTOCOLO §3.3). Fijado por `test/protocol-v1-compat.test.ts`.
- La migración de claves públicas se numera `0010_pubkeys.sql` (nunca `0006`) para que se aplique en instalaciones que ya están en el esquema 9; cubierto por `test/migration-0010.test.ts` (base en v9 y base vacía).

## [0.9.1] - 2026-12-02

### Añadido
- **Paginación *tail-first* del historial (`agent.subscribe.limit` + `agent.history.older`)**:
  - `agent.subscribe` acepta ahora `limit` opcional (`1..5000`); cuando el cliente lo envía, `HistoryService.build` devuelve únicamente la ventana reciente acotada por `limit` y un presupuesto móvil de ~180 KB (en lugar de 900 KB) junto con los cursores `hasMoreOlder`, `oldestSeq` y `oldestEntryIndex`. Clientes antiguos sin `limit` conservan exactamente el comportamiento previo.
  - Nuevo RPC `agent.history.older` → `agent.history.page` respaldado por la consulta indexada `EventsRepo.iterateBefore`, que pagina hacia atrás a través de eventos SQLite y continúa sin duplicados hacia las entradas del snapshot, con protección contra desajuste de `epoch`, máquinas revocadas y modo directo.

## [0.9.0] - 2026-12-02

### Añadido
- **Backend `rex` en `@j3pf/rp-protocol`**: Añade `"rex"` al conjunto de backends soportados en esquemas de host (`host.spawn`, `host.kill`, `host.hello`) y actualiza los fixtures de contrato.
- **Puertos de servidores de desarrollo (`devPorts`) en `AgentSummary`**: Expone el campo opcional `devPorts` parseado desde el estado `rp:ports` emitido por los puentes de agentes.
- **Exportación de archivos PC → móvil (`host.file_export`)**: Añade los comandos/resultados de contrato `host.file_export` / `host.file_export.result`, subida de blobs autenticada para máquinas (`POST /v1/hosts/blobs`), tabla `blob_device_grants` para autorizar la descarga únicamente al dispositivo solicitante y validación/fijación de metadatos canónicos del blob (`sha256`, `size`, `mime`, `filename`).

## [0.8.5] - 2026-11-26

### Corregido
- **Reanudación de historial tras snapshots de reconexión (`HistoryService.build`)**: Exige `sinceSeq >= snapMeta.seq` y compara contra el `latestSeq` en vivo (`hub` + SQLite) antes de permitir `canResume`, evitando omitir mensajes contenidos en snapshots nuevos enviados después de cortes WebSocket.
- **Actualización en vivo de chats abiertos al recibir `agent.snapshot` (`AgentService.onSnapshot`)**: Empuja `agent.history` a los suscriptores activos (`hub.subscribers(agentId)`) cuando llega un nuevo snapshot, manteniendo el chat sincronizado con la vista previa del Home.

## [0.8.4] - 2026-11-25

### Corregido
- **Cierre ordenado HTTP y long-poll abortado (Node 22+)**: Activa `forceCloseConnections: true` en Fastify para cerrar conexiones HTTP residuales durante `Relay.stop()` / `SIGTERM` y usa `reply.hijack()` + `reply.raw.destroy()` cuando un cliente long-poll desconecta a mitad de `POST /v1/agent/poll`, evitando respuestas fantasma y bloqueos de 30s al apagar.

## [0.8.3] - 2026-11-25

### Rendimiento y Batería
- **Coalescencia en canal directo y `app.state`**: Agrupa ráfagas cosméticas por agente cuando la pantalla móvil está apagada (`app.state`), evita enviar `prompt.opened` redundantes al socket directo cuando ya se empuja por canal dedicado, y alinea el cadencia de heartbeats para reducir despertares de radio móvil.
- **Malla incremental, historial en streaming, backups asíncronos e índices SQLite**: `MeshService` pre-serializa y emite deltas incrementales, el historial de eventos transmite en streaming acotado, `backup` usa SQLite asíncrono sin bloquear el event loop, `AgentService` limita escrituras redundantes de `setSeq` (con flush inmediato en `agent_settled`) y se añadieron índices compuestos en SQLite.

### Seguridad y Estabilidad (4R)
- **Hardening HTTP/WS, almacenamiento, TLS y pushes**: Validación estricta de upgrade WS, resolución de proxy IP y backpressure, aborto limpio en long-poll, limpieza de fugas de redacción y huecos de historial, backups/ACME atómicos con cuota de blobs, endurecimiento del ciclo de vida de streams APNs y descomposición modular de hot paths.

## [0.8.2] - 2026-11-14

### Añadido / Seguridad y Privacidad
- **Control estricto de `redacted` en resúmenes y pushes**: Oculta `lastMessagePreview`, `activeTask`, títulos de prompts, opciones y detalles de error en `Summaries`, `AgentService` y `PushDispatcher` cuando `agent.redacted === 1`, marcando el payload con `redacted: true`.
- **Hardening de límites de autenticación y rate-limiting**: Restringe `trustProxy` a saltos loopback, limita fallos de upgrade WebSocket por fallo de auth, aplica rate-limit a `POST /v1/pair/codes` con tope por `kind`, falla cerrado en `/admin` cuando falta IP remota y sanea MIME/cuota total de blobs junto con permisos `0o600`/`0o700` en `rp-relay init`.

### Corregido: Resiliencia de pushes, ciclo de vida y backups
- **Pool HTTP/2 y validación temprana de APNs**: Reutiliza sesiones HTTP/2 por autoridad en `ApnsHttp2Client` con listeners persistentes de error, valida la clave `.p8` al arranque, drena sesiones en `Relay.stop()` y expone estado APNs en `admin/status`, `doctor`, `devices list` y `push test`.
- **Ciclo de vida de prompts, agentes y RPCs**: Incluye prompts `'answered'` en desconexión/arranque/expiración/archivo, cierra `AgentConn` activas al archivar, agrega `"done"` a `AGENT_STATUSES`, rechaza waiters/RPCs en vuelo ante desconexión o reemplazo en `MessageService`/`HostService` y evita carreras en `LongPollConn.waiter`.
- **Backups atómicos y consistencia de malla/SQLite**: Propaga errores no-`ECONNREFUSED` en `rp-relay restore` sin `--force`, realiza restauración atómica (`tmp` + `0o600` + `renameSync`), envuelve `EventsRepo.prune()` en transacción y unifica `buildCommView` en `MeshService`.

## [0.8.1] - 2026-11-12

### Añadido: estado `done` y telemetría de contexto en protocolo
- Añade el estado `"done"` al esquema `AgentStatus` en `@j3pf/rp-protocol`.
- Añade los campos de uso de contexto (`contextTokens`, `contextWindow`, `contextPercent`) a `AgentSummary`.

### Corregido: reintentos de mensajes rechazados (`MessageService.onAck`)
- `MessageService.onAck` ya no guarda en caché los ACKs con `disposition === "rejected"` o `error` en `this.done`, permitiendo que al tocar **Reintentar** con el mismo `clientMsgId` el mensaje se reenvíe al agente en lugar de devolver el rechazo cacheado.

## [0.8.0] - 2026-11-09

### Añadido: telemetría activeTask y estado Git sucio
- Expone `activeTask` (`toolSummary`) y el indicador de cambios Git no commiteados (`gitDirty`) en `AgentSummary`.
- Conserva `lastMessagePreview` y `activeTask` en `Publisher.ts` para agentes en ejecución en modo `direct`.
- Intervalo de heartbeat a 240 segundos para sockets de push directo en segundo plano, reduciendo consumo de batería.
- Deduplicación de emisiones `agents.update` sobre canal de push directo para evitar ráfagas de red redundantes.
- Protección en desregistro de sesiones Herdr concurrentes sobre un mismo pane.

## [0.7.0] - 2026-11-07

### Añadido: canal APNs cifrado para iOS
- Envío opcional de notificaciones por HTTP/2 APNs con sobre AES-256-GCM opaco, prioridad/collapse-id y limpieza de tokens inválidos.
- Limita el JSON APNs completo a 4096 B con un presupuesto de cuerpo de 2900 B; FCM conserva su presupuesto de cuerpo de 3000 B. El ajuste conserva el orden `message` → máximo tres `options` → `title` (120 caracteres) y, si hace falta, recorta cadenas en el orden `detail`, `preview`, `agentLabel`, `machineContext`, `machineName` y luego por clave ascendente; como último recurso elimina campos opcionales en ese orden y después por clave ascendente.
- Trunca `apns-collapse-id` de forma determinista como prefijo en un límite de punto de código, con máximo 64 B UTF-8.
- La nueva asignación de token APNs sin entorno borra el entorno anterior y `apnsToken:null` limpia ambos campos.
- Configuración por `RP_APNS_*`; el operador debe proporcionar su clave privada `.p8` (no se incluye en el relay).

## [0.6.1] - 2026-10-29

### Corregido: olvidar un agente con el panel de herdr ya cerrado

- **Olvidar un agente cuyo panel de herdr ya no existe ahora termina bien.** Antes, `agent.close` recibía `pane_not_found` del host, lo trataba como un fallo de cierre y respondía `conflict` con `reason: "herdr_close_failed"`; la app mostraba **«No se pudo cerrar el agente»** y el agente quedaba imposible de olvidar, porque el host no puede cerrar un panel que ya no está. Un panel ausente ya satisface el cierre: el relay archiva el agente y responde `ack`, que es lo que hace converger a todos los clientes (el historial se conserva, como en cualquier archivo).
- **Los fallos reales siguen siendo fallos:** cualquier otro error del host — incluido `herdr_unavailable` — mantiene `conflict` con `herdr_close_failed` y no archiva nada, para no convertir en fantasma un panel que podría seguir vivo. El código del host se compara de forma exacta, nunca una frase legible.
- **Tres casos fijados en los tests:** archivar cuando herdr informa que el panel ya no existe (rojo antes de la corrección), seguir fallando cuando herdr se niega de verdad a cerrar, y seguir fallando con el host no disponible.

### Entrega

- `@j3pf/rp-relay` y `@j3pf/rp-protocol` pasan a **0.6.1**, en lockstep con el lockfile; `deploy/install.sh` también, en sus tres menciones, para que `--version latest` resuelva al tarball de este release.
- Sin cambios en el contrato: los mensajes `agent.closed`, `agent.close`, `host.herdr_close` y `host.herdr_closed` son los mismos de 0.6.0, y esta versión es compatible con los clientes que ya los hablan.

## [0.6.0] - 2026-10-29

### Release sin npm (publicación diferida)
- **El GitHub Release ya no depende del job `npm`:** `github-release` espera sólo a `docker` (la imagen de ghcr es la entrega real hoy), y `verify` sigue siendo el gate obligatorio con el chequeo etiqueta ⇄ versión de los paquetes, lint, build, typecheck y tests. Antes, `needs: [npm, docker]` con un `NPM_TOKEN` inexistente dejaba el siguiente tag `v*` **sin GitHub Release**.
- **Publicación en npm diferida:** `@j3pf/rp-relay` y `@j3pf/rp-protocol` nunca se publicaron (404 en el registro). El job `npm` queda detrás de la variable de repositorio `RP_PUBLISH_NPM=true` y de un secreto `NPM_TOKEN` real; por defecto no corre y no bloquea nada.
- **Guarda contra regresiones:** `test/release-workflow.test.ts` falla si una edición futura vuelve a acoplar `github-release` al job de npm, si saca `verify` del grafo de dependencias del release o si el token de npm aparece fuera del job opt-in.
- **Documentado en** `docs/INSTALACION.md` (operación): canales de entrega actuales = imagen ghcr + GitHub Release.

### Agent Lifecycle Sync (herdr ⇄ app)
- **Cierre bidireccional:** cerrar un panel de herdr emite `agent.closed { reason:"pane_closed" }` y retira el agente de la app; olvidar/cerrar un agente desde la app (`agent.close`) manda `host.herdr_close` al `rp-host` de la máquina y sólo archiva cuando herdr confirma `ok:true`. Una pérdida de socket normal (red, caída del proceso) sigue marcando el agente como offline sin archivar nada, y un `agent.hello` posterior lo vuelve a hacer visible.
- **Archivar en vez de borrar:** `agent.forget` ahora archiva (`archived_at`, migración `0005_agent_archive.sql`). Los agentes archivados salen de la lista, del mesh, de los contadores de máquina y de las notificaciones push, pero conservan eventos, snapshots, prompts y comunicaciones. La retención periódica no los toca.
- **Historial archivado y purga explícita:** `agent.archived` / `GET /v1/agents/archived` lista los agentes archivados con un resumen para mostrar (incluye `messageCount`) y cursor `nextBefore`; `agent.purge` / `DELETE /v1/agents/{id}` es la única vía que destruye historial y exige un agente archivado y desconectado.
- **Nuevos mensajes de protocolo (aditivos):** `agent.closed`, `agent.close`, `agent.archived`, `agent.archived.list`, `agent.purge`, `host.herdr_close`, `host.herdr_closed` y el código de error `agent_close_unsupported` (HTTP 409). Fixtures de contrato para todos ellos.

## [0.5.5] - 2026-10-21

### WebSocket Performance & Compression
- **perMessageDeflate Compression (credit: Luis Chacón):** Enabled RFC 7692 `perMessageDeflate` on WebSocket endpoints to compress communication frames, reducing network egress and latency on mobile connections.
- **Deflate Threshold Enforcement & Context Takeover:** Negotiate `serverNoContextTakeover: true` and `clientNoContextTakeover: true` so `ws` strictly enforces the 1KB threshold. Messages under 1024 bytes (ACKs, event deltas, heartbeat pings) bypass zlib to avoid CPU churn and contention on the zlib limiter, while frames >= 1KB (mesh snapshots, message history) are compressed. Zlib contexts are freed between frames to prevent memory leaks.
- **Decompressed Size Bomb Guard:** Verified and pinned that `maxPayload: MAX_FRAME_BYTES` (1MB) is enforced on decompressed payloads, closing connections that exceed 1MB decompressed with close code 1009.

### Agent Presence & Activity Throttling
- **Preserve last_seen_at on Reconnect (credit: Luis Chacón):** Transient transport reconnects with matching epochs preserve the database `last_seen_at` timestamp. Prevents idle agents from falsely resetting to "activo ahora" in the Android app.
- **Snapshot lastActivityAt (credit: Luis Chacón):** Supports `lastActivityAt` in `AgentSnapshot` and historical `entry.at` timestamps, initializing `last_seen_at` to the agent's real last activity when connecting with an existing chat history.
- **Touch Throttling to Real Activity (credit: Luis Chacón):** Throttles `last_seen_at` database updates to at most once every 15 seconds during streaming, restricted to real activity events (`message_start`, `message_delta`, `message_end`, `user_message`, `tool_execution_start`, `tool_execution_end`, `agent_start`, `comm`). Non-activity events do not trigger database updates.
- **Touch Resumption Fix:** Synchronized `conn.lastTouchAt` with the actual database timestamp on reconnect and snapshot ingestion, ensuring immediate activity events in the first 15 seconds after reconnect are not erroneously throttled away.

### Protocol Compatibility
- **Rp-plugin & Rp-app Interoperability:** Compatible with `Rp-plugin` v0.5.5 non-pi bridged launchers (`claude`, `codex`, `agy`) and `Rp-app` v0.5.5 dynamic slash catalogs and OkHttp WebSocket compression.

### Known Issues & Security
- **Node-Forge Vulnerability:** `npm audit` reports GHSA-86w9-cpqp-85rv (high) in `node-forge` via optional dependency `acme-client` 5.4.0 (both packages are at their latest stable releases; no upstream patch exists yet in node-forge). Only relevant when ACME automatic TLS certificate provisioning is enabled.

### Upgrade
- Upgrade existing installations via:
  ```bash
  sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.5.5/j3pf-rp-relay-0.5.5.tgz && sudo systemctl restart rp-relay
  ```

## [0.5.4] - 2026-10-19

### Performance & Database
- **Composite Indexes for Mesh & Comms (credit: Luis Chacón):** Added migration `0004_perf_indexes.sql` creating composite indexes (`events_agent_epoch_type_seq`, `comms_agent_at`, `comms_peer_at`, `comms_pair_at`) to optimize mesh event streaming, conversation queries, and peer comm lookups. Uses `CREATE INDEX IF NOT EXISTS` for safe, idempotent online schema migrations without table rewrites.
- **Optimized Mesh Rebuilds & Prompt Batching (credit: Luis Chacón):** Avoids full snapshot recalculations when deriving prompt agent labels. Prompt lookups now batch agent disambiguation per machine (`Summaries.openPrompts`). Optimized topology connected components with set-based lookups and single-pass edge message counts.
- **Unresolved Comms Scan Optimization (credit: Luis Chacón):** Added early exit in `resolveUnresolvedComms` to skip scanning the full agent list when no pending unresolved communications exist.

### Test Architecture & Reliability
- **Deterministic CI Smoke Suite:** Scoped `test/load-smoke.test.ts` to functional correctness invariants (zero lost final messages, delivery integrity >= 99%, SQLite persistence) to guarantee 100% deterministic CI runs under high host CPU contention (load average >= 16).
- **Dynamic Throughput Benchmark:** Moved wall-clock throughput and latency thresholds to dedicated benchmark `npm run test:load`, deriving target throughput dynamically (`aggregateEventsPerSec >= expected * TARGET_THROUGHPUT_RATIO`, with `TARGET_THROUGHPUT_RATIO = 0.95`).
- **Dynamic Prompt Label Verification:** Added integration test proving that newly registered duplicate agents immediately update prompt labels and comm names dynamically without returning stale cached values.

### Known Issues & Security
- **Node-Forge Vulnerability:** `npm audit` reports GHSA-86w9-cpqp-85rv (high) in `node-forge` via optional dependency `acme-client` 5.4.0 (both packages are at their latest stable releases; no upstream patch exists yet in node-forge; npm's suggested downgrade to acme-client 2.1.0 is not applied). Only relevant when ACME automatic TLS certificate provisioning is enabled.

### Upgrade
- Upgrade existing installations via:
  ```bash
  sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.5.4/j3pf-rp-relay-0.5.4.tgz && sudo systemctl restart rp-relay
  ```
  Migration `0004` will be applied automatically on service startup.

## [0.5.3] - 2026-10-18

### Improvements & Fixes (Agent Mesh & Display Names)
- **Human-Friendly Agent Display Names:** Introduced shared pure helper `agentDisplayName(agent)` applied consistently across topology node names, group labels, communication `fromName`/`toName`, and prompt summaries. Raw session IDs, UUIDs, ULIDs, hex hashes, and automated subagent names (`subagent-chat-<hex>`) are strictly rejected in favor of human session names, `basename(cwd)`, or the `"Agent"` fallback.
- **Consistent Display Names Across Graph and Comms:** Resolved consistency bug so `fromName`/`toName` in live WebSocket `mesh.comm` events, HTTP `/v1/mesh/conversation`, `/v1/mesh/agents/:agentId/comms`, and prompt `agentLabel` match the agent's disambiguated node name in the snapshot (`"Rp-app (2)"`).
- **Deterministic Duplicate Disambiguation:** Duplicate agent display names residing on the same machine within a snapshot are deterministically disambiguated (`"Rp-app"`, `"Rp-app (2)"`, `"Rp-app (3)"`) ordered stably by `first_seen_at` ascending and tie-broken by `agentId`. Agents on separate machines remain unsuffixed.
- **Unified Pure Group Display Helper:** Refactored group label resolution into pure `groupDisplayLabel(orchestrator, members)` helper in `src/domain/agentNames.ts` with explicit precedence: human orchestrator session name → common cwd basename → orchestrator display name → `"Mesh Group"`. Supports monorepo structures (e.g. orchestrator in `RP` with members in `RP/Rp-app`, `RP/Rp-relay` → `"RP"`).
- **Preserve Hex-Like Human Names:** Adjusted hex identifier heuristics to require digits for hyphenated hex strings, ensuring legitimate words like `cafe-api`, `add-feed`, `Rp-app`, and `dead-beef` are not misclassified as machine IDs.
- **Deterministic Load Smoke Test:** Fixed load generator throughput calculation to measure elapsed time strictly during active event generation rather than including the post-generation socket drain delay, preventing load-sensitive CI flakiness.
- **Dependency Upgrades to Latest Stable:**
  - Fastify plugins: `@fastify/multipart` (9.4.0 → 10.1.4), `@fastify/rate-limit` (10.3.0 → 11.2.1), `@fastify/type-provider-typebox` (5.2.0 → 6.3.0).
  - Database: `better-sqlite3` (12.11.1 → 13.0.3), `@types/better-sqlite3` (7.6.13 → 9.6.0).
  - Logging & Push: `pino` (9.14.0 → 10.4.0), `firebase-admin` (13.10.0 → 14.5.0).
  - Toolchain: `typescript` (5.9.3 → 7.0.2), `vitest` (3.2.7 → 5.0.5). Configured `maxWorkers: 4` in `vitest.config.ts`.
  - Node engine alignment: `@types/node` maintained on v22 (`^22.20.5`) aligned with `"engines": { "node": ">=22" }`.
- **Wire Contract Preservation:** All protocol schemas and payload structures remain 100% backward-compatible with unchanged field types.
- **Known Issues:** `npm audit` reports GHSA-86w9-cpqp-85rv (high) in `node-forge` via optional dependency `acme-client` 5.4.0 (both already latest stable; no upstream patch exists yet in node-forge; npm's suggested downgrade to acme-client 2.1.0 is not applied). Only relevant when ACME automatic TLS is configured.
- **Upgrade:** `sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.5.3/j3pf-rp-relay-0.5.3.tgz && sudo systemctl restart rp-relay`.

## [0.5.2] - 2026-10-17

### Mejoras y Correcciones (Agent Mesh & Infraestructura)
- **Deduplicación y paginación de comunicaciones:** Deduplicación y fusión de filas pareadas out/in antes de aplicar límites de página en `/v1/mesh/conversation` y `/v1/mesh/agents/:agentId/comms`, deduciendo `peer_agent_id` cuando el registro saliente no lo tenía resuelto.
- **Validación de eventos y confirmación de secuencia:** Validación de esquemas `CommEvent` antes de persistencia en SQLite y avance diferido de `conn.lastSeq` sólo tras escrituras exitosas en base de datos.
- **Invalidación reactiva y robustez en Mesh:** Invalidación de caché en Mesh ante cambios en prompts, agentes, revocación/edición de máquinas y purgas de retención. Ajuste del temporizador de aristas activas a `lastAt + 20_001` y refresco de `generatedAt` en snapshots cacheados.
- **Persistencia de estado de agentes y subagentes:** Consulta indexada por tipo (`EventsRepo.listByTypes`) para preservar tareas TODO y eventos de subagentes frente a deltas de streaming de alta frecuencia.
- **Suscripciones WebSocket y cuotas:** Rechazo explícito de `mesh.subscribe` en conexiones directas de push, confirmación `ack` a `mesh.unsubscribe` con `env.id`, y reseteo adecuado de cuotas cuando rp-host reconecta sin cuotas.
- **Optimización de Dockerfile y Compose:** Contenedor optimizado con `tini` como supervisor PID 1, ejecución con usuario no root (`node`), healthcheck activo sobre `/healthz`, binario `rp-relay` en el PATH y `.dockerignore` refinado.
- **Checklist de release / instalador:** Se documenta que el mapeo por defecto de `"latest"` en `deploy/install.sh` debe actualizarse obligatoriamente en cada release para resolver el tarball correspondiente de GitHub Releases (`j3pf-rp-relay-<version>.tgz`).

## [0.5.1] - 2026-10-16

### Corregido
- **Versión dinámica en `/healthz` y CLI:** Se deriva `VERSION` directamente desde `package.json` en tiempo de ejecución (`src/http/routes/health.ts`), eliminando la versión hardcodeada y evitando desincronizaciones en `/healthz` y `rp-relay version`.
- **Compatibilidad con `Rp-app` en `MeshSubscribe`:** Se cambia `machineId` a `OptNullable(Id)` en el esquema `mesh.subscribe` de `@j3pf/rp-protocol` y se normaliza en el relay (`d.machineId ?? null`), permitiendo que clientes con `explicitNulls=false` que envían `{}` se suscriban a todas las máquinas (`machineId: null`).
- **Instalación y actualización standalone:** Se actualiza `deploy/install.sh`, `docs/INSTALACION.md` y `README.md` para instalar desde el artefacto oficial de GitHub Releases (empaquetado con `@j3pf/rp-protocol`), evitando errores 404 al no estar publicado en npm.

### Auditoría
- Auditoría exhaustiva de los 14 esquemas `appUp` confirmando que ningún otro campo de tipo `Nullable` corre riesgo de omisión por parte de la app.

## [0.5.0] - 2026-10-15

### Añadido
- **Agent Mesh:** Grafo animado en tiempo real de agentes interconectados por intercom y orchestrator.
- Topología pura con detección de orquestador, dependencias multinivel y componentes conectados.
- Suscripción WebSocket (`mesh.subscribe`, `mesh.unsubscribe`, `mesh.snapshot`, `mesh.update`, `mesh.comm`).
- Rutas HTTP REST para mesh (`/v1/mesh`, `/v1/mesh/conversation`, `/v1/mesh/agents/:agentId/comms`).
- Persistencia en SQLite con tabla `comms` y retención automática.

## [0.4.0] - 2026-10-15

### Añadido
- Soporte para inicialización remota mediante `rp-host` con `sessionId` e `initialPrompt`.
- Mejoras en la contrapresión y gestión de buffers en canales WebSocket.

## [0.3.0] - 2026-10-15

### Añadido
- Cuotas de máquinas y monitor de uso por ventanas en tiempo real.
- Integración completa con `Rp-app` y notificaciones push directas y FCM.
