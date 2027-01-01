# RP — Protocolo v1 (contrato entre Plugin ⇄ Relay ⇄ App)

Este documento es **el contrato**. Plugin, relay y app se implementan contra él. Cualquier cambio requiere subir
`v` o añadir campos opcionales (nunca cambiar el significado de uno existente).

Implementación canónica de los esquemas: `Rp-relay/packages/protocol` (TypeBox, paquete de workspace
`@j3pf/rp-protocol`, empaquetado dentro de `@j3pf/rp-relay` — no publicado en npm). La app móvil
Compose Multiplatform (Android e iOS) replica los tipos en Kotlin y se valida contra los **fixtures JSON**
de `Rp-relay/packages/protocol/fixtures/*.json` (tests de contrato en los tres repos).

> Cifrado de extremo a extremo y modo directo: [PROTOCOLO-V2.md](PROTOCOLO-V2.md). Es una enmienda
> aditiva: todo lo nuevo es opcional, se activa con la capacidad `enc1` y no cambia ningún campo v1.

## 1. Transporte

| Canal | URL | Quién | Auth |
|---|---|---|---|
| WS agentes | `wss://<relay>/ws/agent` | plugin | Header `Authorization: Bearer <machineToken>` |
| WS apps | `wss://<relay>/ws/app` | app | Header `Authorization: Bearer <deviceToken>`; query `?mode=foreground|direct` (`direct` = conexión del servicio en segundo plano: recibe `push.*` y `agents.update` resumido; `prompt.opened`/`prompt.resolved` sólo se emiten a `foreground`) |
| HTTP | `https://<relay>/v1/...` | ambos | `Authorization: Bearer <token>` |

- Frames de texto, **un objeto JSON por frame**, UTF‑8, máx. **1 MiB** (los adjuntos van por HTTP, no por WS).
- Keep‑alive: el relay envía ping WS tras inactividad (25 s en conexiones activas; en `mode=direct` 5 min en perfil `full` o 45 s por defecto en perfil `single-host`, configurable vía `RP_DIRECT_PING_MS`) omitiendo pings redundantes si hubo tráfico reciente; si no hay pong en 10 s (20 s en `direct`) cierra. Los clientes reconectan con
  backoff exponencial 1 s → 2 → 4 … máx. 30 s, con jitter ±20 %.
- Código estándar `1012` (service restart) al actualizar el relay: reconectar de inmediato.
- Códigos de cierre propios: `4001` token inválido/revocado (no reconectar), `4002` versión de protocolo
  incompatible (no reconectar), `4003` reemplazado por otra conexión del mismo agente, `4008` frame inválido.

## 2. Sobre (envelope)

```jsonc
{
  "v": 1,                 // versión del protocolo
  "t": "agent.event",     // tipo
  "id": "01JA…",          // ULID, opcional; obligatorio si se espera respuesta (req/ack)
  "re": "01JA…",          // id del mensaje al que responde (en respuestas)
  "ts": 1760342400000,    // epoch ms del emisor
  "d": { … }              // cuerpo según el tipo
}
```
Errores: `{ "v":1, "t":"error", "re":"<id>", "d": { "code":"…", "message":"…" } }`.
Códigos: `bad_request`, `unauthorized`, `not_found`, `conflict` (p. ej. prompt ya resuelto), `agent_offline`,
`agent_timeout`, `agent_close_unsupported`, `host_offline`, `timeout`, `too_large`, `rate_limited`, `internal`.

## 3. Identificadores

| Id | Formato | Origen |
|---|---|---|
| `machineId` | ULID | relay, al emparejar la máquina |
| `deviceId` | ULID | relay, al emparejar el teléfono |
| `agentId` | `<machineId>:<piSessionId>` | plugin. Estable aunque el proceso se reinicie (reanudación de herdr, `pi --continue`) |
| `instance` | ULID | plugin, uno por proceso; si dos procesos abren la misma sesión, el relay mantiene el más reciente (`4003` al otro) |
| `promptId` | ULID | plugin |
| `blobId` | ULID | relay |
| `seq` | entero ≥1, por agente, monotónico | plugin (reinicia contador por `epoch`) |
| `epoch` | ULID | plugin, uno por conexión de sesión (cambia en `/new`, `/resume`, reload) |

## 4. Plugin → Relay (`/ws/agent`)

### `agent.hello` (primer mensaje obligatorio, espera `agent.welcome`)
```jsonc
{ "agentId":"…", "kind":"pi", "instance":"…", "epoch":"…",   // kind: tipo de agente ("pi" | "agy" | "claude" | "codex" | "opencode" | extensible)
  "pi": { "version":"1.2.0", "mode":"tui" },        // ctx.mode
  "plugin": { "version":"0.1.0", "features":["mirror_ui","adapters:gentle-ask","gate","rp_ask_user","attachments","deliver_terminal","comm"] },
  "session": { "id":"…", "file":"/home/u/.pi/agent/sessions/…jsonl", "name":"refactor auth" },
  "host": { "hostname":"devbox", "user":"jorge", "pid":4242, "os":"linux" },
  "launcher":"gentle-shell",                         // pi | gentle-shell | agy | …
  "herdr": { "paneId":"p3", "tabId":"t1", "workspaceId":"w2", "session":null },   // null si no corre en herdr
  "gentle": { "version":"4.1.0", "mode":"normal" },  // null si gentle-pi no está; mode: normal|auto|yolo|super-yolo|unknown
  "transport":"ws",                                  // ws | longpoll
  "redacted": false,                                 // true → no se envían message_*/resultados
  "cwd":"/home/jorge/proyectos/api", "spawnId": null,   // RP_SPAWN_ID si lo lanzó rp-host
  "git": { "branch":"main", "dirty":true },
  "model": { "provider":"anthropic", "id":"…" }, "thinking":"medium",
  "status":"idle",                                   // idle | working | waiting_input | compacting | error | done
  "lastError": null,                                 // opcional: string (≤140 chars) | null
  "subagents": [ /* opcional: hasta 20 AgentSubagentSummary */ ],
  "openPrompts":[ /* prompts abiertos de esta instancia, ver prompt.open */ ],
  "caps": ["enc1"] }                                 // opcional: capacidades anunciadas (PROTOCOLO-V2 §6)
```
### `agent.snapshot` (tras `welcome`, y cuando el relay lo pide con `agent.resync`)
Historial de la rama activa (últimas **200** entradas de `getBranch()`), ya normalizado:
```jsonc
{ "epoch":"…", "seq": 57, "entries":[ Entry… ], "truncated": true, "historyBefore": "off:4096:eid-123", "lastActivityAt": 1760342400000 }
```
`historyBefore` (opcional, `string (1..256) | null`): cursor opaco que habilita la paginación pre-compactación vía `agent.history.earlier`.
`Entry` = `{ "eid": "<entryId de Pi>", "kind": "user"|"assistant"|"tool_result"|"bash"|"custom"|"compaction"|"branch_summary"|"model_change",
"at": epochMs, "msg": { …mensaje de Pi tal cual (AgentMessage), con imágenes reemplazadas por {type:"image_ref",mimeType,bytes,blobId?,filename?,width?,height?,sha256?} } }`.

### `agent.event` (streaming)
```jsonc
{ "epoch":"…", "seq": 58, "e": { "type":"message_end", … } }
```
Tipos de `e` reenviados (forma idéntica a la de `docs/json.md` de Pi, con las reglas siguientes):

| Evento Pi | Se reenvía | Persistido en relay |
|---|---|---|
| `agent_start`, `agent_settled{aborted}` | sí | sí |
| `turn_start`, `turn_end` | sí (sin `message`/`toolResults`, que ya llegan por `message_end`) | no |
| `message_start` | sí | no |
| `message_update` | **coalescido**: el plugin agrupa deltas cada **100 ms** en `{type:"message_delta", contentIndex, kind:"text"|"thinking"|"toolcall", delta}` | no |
| `message_end` | sí (mensaje completo, autoritativo) | **sí** |
| `tool_execution_start` | sí | sí |
| `tool_execution_update` | throttled 500 ms; `partialResult` truncado a 8 KiB | no |
| `tool_execution_end` | sí; `result.content` texto truncado a **32 KiB** con marca `truncated:true` | sí |
| `session_info_changed`, `model_select`, `thinking_level_select` | sí | sí |
| `session_compact` | sí (sólo resumen) | sí |
| `todo_update` | sí (lista de tareas del agente) | sí |
| `subagent_update` | sí (métrica y estado de subagente) | sí |
| `comm` | comunicación intercom/orchestrator entre agentes; persistido, deduplicado y upsert | sí |
| `error` | error reportado por el agente (actualiza `AgentSummary.lastError` salvo `redacted`) | sí |
| `ui_prompt_start/end` con `kind:"custom"|"editor"` | sí, como `{type:"terminal_wait", kind, title, active:bool}` | no |

### Evento de comunicación `comm`

`agent.event` con `e.type = "comm"` tiene esta forma. `peer` siempre es un objeto (no es nullable), aunque sus cuatro valores puedan ser `null`; `text` también es nullable y tiene un máximo de 2000 caracteres. `delivered` puede omitirse o ser `null` mientras la entrega está pendiente, y puede ser booleano cuando se conoce el resultado.

```jsonc
{
  "type": "comm",
  "commId": "comm-001",
  "direction": "out",                       // "out" | "in"
  "channel": "intercom",                    // "intercom" | "orchestrator"
  "action": "ask",                          // "send" | "ask" | "reply" | "handover" | "message"
  "peer": {
    "sessionId": "sess-peer-1",              // string | null
    "name": "peer-agent",                    // string | null
    "cwd": "/workspace",                     // string | null
    "ref": "peer-agent"                      // string | null
  },
  "messageId": "msg-003",                    // string | null
  "replyTo": null,                            // string | null
  "expectsReply": true,
  "text": "¿Puedes revisar este cambio?",      // string (≤2000 chars) | null
  "truncated": false,
  "delivered": true,                          // opcional: boolean | null
  "at": 1760342404000                         // epoch ms
}
```

`commId` identifica la comunicación del agente que la emite. Un envío `out` puede producir dos eventos con el mismo `commId`: el inicio, normalmente con `delivered: null` y `messageId: null`, y el final, con los datos de entrega. `channel: "orchestrator"` **siempre** requiere `action: "message"` y `expectsReply: false`. El canal `intercom` admite las acciones del enum anterior, incluido `ask`.

### `agent.status` — `{ "status":"working", "detail":"bash: npm test" }` (cambios de estado derivados)
### `agent.statuses` — `{ "items": { "gentle:mode":"Permissions: AUTO", "rp":"📱", … } }` (estado completo de `setStatus` de todas las extensiones, coalescido ≤1/s; `gentle.mode` se deriva de aquí)

### `prompt.open` (espera `ack`)
```jsonc
{ "promptId":"…", "agentId":"…",
  "kind":"confirm" | "select" | "input" | "questionnaire",
  "category":"permission" | "question" | "dialog",   // gate propio | ask_user | espejo de otra extensión
  "title":"⚠ Comando peligroso",
  "message":"rm -rf build/",                          // opcional, texto plano (o SealedText en v2)
  "context": {                                        // opcional/nullable (PromptContext); cada campo admite SealedText en v2
    "happening": "El agente quiere borrar build/",
    "done": "Compilación previa terminada",
    "risk": "Elimina artefactos locales no versionados",
    "recommendation": "Permitir si no necesitas la caché",
    "ifUnanswered": "La tarea queda pausada"
  },
  "sealedFor": null,                                  // opcional (v2): deviceId destinatario del contenido sellado
  "sealedViews": [ /* opcional (v2, ≤64): vistas PromptSealedView por dispositivo; el relay la proyecta y elimina */ ],
  "options":[ {"id":"0","label":"Permitir"}, {"id":"1","label":"Permitir siempre (sesión)"}, {"id":"2","label":"Denegar"} ],
  "allowFreeText": false, "placeholder": null,
  "questions": null,  // sólo kind=questionnaire: [{ "question", "header", "multiSelect":false, "allowFreeText":false,
                      //   "options":[{"id","label","description","preview"}] }]  (1–4 preguntas, como ask_user_question de gentle-pi)
  "source": { "extension":"gentle-pi", "tool":"ask_user_question", "subagent": false },  // informativo
  "tool": { "name":"bash", "args": { "command":"rm -rf build/" } },  // sólo category=permission
  "danger": "high",                                   // low | medium | high → prioridad de notificación
  "expiresAt": null,                                  // epoch ms o null (sin límite)
  "push": [ /* opcional (v2, ≤64): [{ deviceId, body: Sealed }] cuerpos de push pre-sellados por dispositivo */ ] }
```
### `prompt.resolved` — `{ "promptId":"…", "by":"local"|"remote"|"timeout"|"cancelled", "answer": Answer|null, "byDeviceId"?: Id }`
### `prompt.ack` — `{ "promptId":"…", "accepted": true }` (respuesta a `prompt.answer`; `false` si ya estaba resuelto/no existe)
### `agent.closed` — `{ "reason": "pane_closed" }`

El plugin lo envía justo antes de cerrar el socket de un agente puenteado cuyo panel se cerró en el escritorio. El relay **archiva** el agente (desaparece de lista, mesh y push, pero conserva su historial) y publica `agents.update` con el `agentId` en `remove`. Sólo `pane_closed` produce archivo: la pérdida del socket por red o caída del proceso **no** archiva, sólo marca el agente como offline, como siempre. Un `agent.hello` posterior con el mismo `agentId` vuelve a hacerlo visible (sesión reanudada por herdr o `pi --continue`).

La ubicación herdr llega en `agent.hello.herdr = { paneId, tabId?, workspaceId? }` (nullable); se considera que hay panel sólo si `paneId` es una cadena no vacía.
### `user.message.ack` — `{ "clientMsgId":"…", "disposition":"sent"|"queued_steer"|"queued_followup"|"typed"|"typed_after_dialog"|"command"|"duplicate"|"rejected", "method":"api"|"interactive"|"herdr", "error":null|"agent_blocked"|"herdr_unavailable"|"interactive_unavailable"|"e2e_unseal_failed" }`

## 5. Relay → Plugin

| Tipo | Cuerpo |
|---|---|
| `agent.welcome` | `{ "serverTime":…, "lastSeq":56 | null, "pendingAnswers":[prompt.answer…], "relayId"?, "caps"?, "devices"?:[{deviceId,pubkey,caps?}] }` (si `lastSeq` del mismo `epoch` < actual, el plugin no necesita reenviar; el snapshot se manda siempre) |
| `agent.devices.update` | `{ "devices":[{ "deviceId":"…", "pubkey":"…", "caps":["enc1"] }] }` (actualización en vivo del directorio E2E, máx. 64 entradas por recencia) |
| `agent.resync` | `{}` → el plugin envía `agent.snapshot` |
| `user.message` | `{ "clientMsgId":"…", "deviceId":"…", "text":"…", "attachments":[{"blobId","name","mime","size"}], "delivery":"auto"|"steer"|"followUp", "method":"auto"|"api"|"interactive"|"herdr", "asCommand": false }` (`interactive` = el plugin lo teclea dentro del proceso de Pi → `source:"interactive"`; `herdr` = vía `herdr agent prompt`; `api` = `sendUserMessage`; `auto` = interactive si gentle está en AUTO, si no api — ver RESILIENCIA §2; `asCommand` = texto `/…` ejecutado como comando). `clientMsgId` es clave de idempotencia (el relay y el plugin descartan repetidos) |
| `agent.control` | `{ "reqId":"…", "deviceId":"…", "action":"get_state"|"set_permission_mode"|"set_review_mode"|"cancel_subagent"|"apply_profile"|"clear_profile"|"get_profile_editor"|"save_profile"|"list_sessions"|"switch_session"|"list_jobs"|"get_job_output"|"cancel_job"|"get_changes"|"get_change_diff"|"get_subagent_thread"|"get_background_subagents"|"set_background_subagents"|"get_update_status"|"list_models"|"set_model"|"get_queue"|"edit_queued"|"send_queued_now"|"set_effort"|"set_thinking"|"set_agy_mode"|"rename_session"|"compact_conversations", "mode"?: "normal"|"auto"|"yolo"|"super-yolo", "profileDraft"?, "profileBase"?, "effort"?: "none"|"low"|"medium"|"high"|"xhigh"|"max", "agyMode"?: "default"|"accept-edits"|"auto"|"plan", "name"?, "conversationIds"?, ... }` → el plugin responde `agent.control.result` (con `desktopRpcAvailable?`, `permissions?`, `review?`, `subagents?`, `cancelled?`, `profiles?`, `profileResult?`, `profileEditor?`, `profileSave?`, `sessions?`, `jobs?`, `jobOutput?`, `changes?`, `changeDiff?`, `subagentThread?`, `backgroundSubagents?`, `updateStatus?`, `models?` [incl. `reasoning?` y `thinkingLevelMap?`], `queue?`, `agy?: AgyControlState` `{ available, effort?, availableEfforts?, showThinking?, mode?, conversationId?, conversationTitle?, acpBacked?, serverAvailable? }`; `save_profile` nunca reenvía `confirmation`) |
| `agent.history.earlier` | `{ "reqId":"…", "deviceId"?, "beforeCursor":"…", "limit"?: 1..200 }` → el plugin responde `agent.history.earlier.result { reqId, entries, historyBefore?, hasMore, error? }` (capado por el relay a `≤ 200` entradas y `≤ 180 KB`) |
| `agent.abort` | `{}` → `ctx.abort()` |
| `prompt.answer` | `{ "promptId":"…", "answer": Answer, "deviceId":"…" }` |
| `prompt.cancel` | `{ "promptId":"…" }` (expirado por el relay) |

`Answer` = `{ "optionIds":["0"], "text"?: "…" }` (`text` opcional, admite `SealedText` en v2) | `{ "confirmed":true }` | `{ "text":"…" }` | `{ "cancelled":true }` |
`{ "answers":[ { "questionIndex":0, "optionIds":["1"], "text"?: "…" } | { "questionIndex":1, "text":"…" } ] }` (questionnaire; varias `optionIds` si `multiSelect`, `text` opcional admite `SealedText` en v2).

## 6. App ⇄ Relay (`/ws/app`)

App → Relay:

| Tipo | Cuerpo | Respuesta |
|---|---|---|
| `app.hello` | `{ "deviceId", "app":{"version"}, "subscriptions":"all", "caps"?:["enc1"] }` | `app.welcome { machines:[MachineSummary], agents:[AgentSummary], openPrompts:[Prompt], relayId?, relayName?, serverTime?, caps? }` |
| `app.state` | `{ "screenOn": true \| false }` (opcional, compatible hacia atrás; por defecto `true`. En `mode=direct`, con `screenOn: false` se suprimen actualizaciones cosméticas de progreso (`activeTask`/`lastMessagePreview`) manteniendo las transiciones críticas inmediatas; al pasar de `false` a `true` el relay envía de inmediato un `agents.update` fresco de los agentes activos) | — |
| `agent.subscribe` | `{ "agentId", "sinceSeq": 120 \| null, "epoch": "…" \| null, "limit"?: 1..5000 }` | `agent.history { agentId, epoch, entries:[…], events:[…], liveFromSeq, hasMoreOlder?, oldestSeq?, oldestEntryIndex?, hasEarlierHistory?, historyBefore? }` y luego eventos en vivo |
| `agent.history.older` | `{ "agentId", "epoch"?: "…" \| null, "beforeSeq"?: 1..N \| null, "beforeEntryIndex"?: 0..N \| null, "beforeCursor"?: "…" \| null, "limit"?: 1..200 }` | `agent.history.page { agentId, epoch, entries:[…], events:[…], hasMoreOlder, oldestSeq?, oldestEntryIndex?, hasEarlierHistory?, historyBefore? }` (`hasMoreOlder` nunca es `true` en `oldestEntryIndex: 0`; `beforeCursor` reenvía `agent.history.earlier` al agente online o devuelve página vacía si está offline) |
| `agent.unsubscribe` | `{ "agentId" }` | `ack` (si incluye `id`) |
| `user.message` | igual que §5 + `agentId` | `user.message.ack` (reenviado del plugin) o `error agent_offline` |
| `agent.control` | `{ "agentId", "action", "mode"?, "enabled"?, "scope"?, "taskId"?, "profile"?, "profileMode"?, "profileDraft"?, "profileBase"?, "confirmation"?, "sessionScope"?, "sessionId"?, "jobId"?, "rootId"?, "filePath"?, "sinceVersion"?, "policy"?, "provider"?, "modelId"?, "queueKind"?, "queueIndex"?, "effort"?, "agyMode"?, "name"?, "conversationIds"? }` (rechazado en `mode=direct`) | `agent.control.result` o `error` |
| `agent.abort` | `{ "agentId" }` | `ack` |
| `prompt.answer` | `{ "promptId", "answer" }` | `prompt.answer.result { ok, reason? }` (`reason`: `already_resolved` / `agent_offline_queued` / `not_found`); si el dispositivo no está autorizado para un prompt sellado, en WS devuelve sobre `error` con `code:"unauthorized"` y `reason:"forbidden"` (por HTTP `POST /v1/prompts/{id}/answer` devuelve `403 { ok:false, reason:"forbidden", error:{…} }`) |
| `agent.forget` | `{ "agentId" }` (archiva un agente offline: sale de la lista y conserva su historial) | `ack` |
| `agent.close` | `{ "agentId" }` — cierra el panel de herdr del agente desde la app | `ack` (el `remove` llega por `agents.update`) también cuando el panel ya no existía (`pane_not_found`), porque el estado deseado ya se cumple; o `error agent_close_unsupported` si el agente no corre en herdr; `host_offline`/`timeout` si el host no responde o falla; `conflict` con `reason:"herdr_close_failed"` solo si herdr rechazó el cierre |
| `agent.archived` | `{ "machineId":"…"\|null, "before":epochMs\|null, "limit":1–100 }` (por defecto 50) | `agent.archived.list { agents:[ArchivedAgentSummary], nextBefore }` |
| `agent.purge` | `{ "agentId" }` — borra de verdad el historial de un agente **archivado** | `ack` o `error conflict` (`solo se puede purgar un agente archivado` / `no se puede purgar un agente conectado`) |
| `mesh.subscribe` | `{ "machineId": "…" | null }` (null = todas las máquinas) | `mesh.snapshot` y actualizaciones en vivo |
| `mesh.unsubscribe` | `{}` | `ack` (si incluye `id`) |

Relay → App: `machines.update { upsert:[MachineSummary], remove:[machineId] }`, `agents.update { upsert:[AgentSummary], remove:[agentId] }`, `agent.event { agentId, epoch, seq, e }`,
`prompt.opened { Prompt }`, `prompt.resolved { promptId, by, answer, byDeviceId? }`, `terminal_wait {agentId,…}`, `mesh.snapshot { machineId, generatedAt, groups, nodes, edges }`, `mesh.update` (actualización del snapshot), `mesh.comm { comm }` (comunicación normalizada en vivo).

`AgentSummary` = `{ agentId, machineId, machineName, machineContext, machineColor, sessionName, cwd, gitBranch, model, status, online, lastSeenAt, openPromptCount, lastMessagePreview (≤140 chars), launcher, herdr, gentleMode, redacted, spawnedByHost, kind?, activeTask?, contextTokens?, contextWindow?, contextPercent?, devPorts?: [{ port, label? }], progress?: 0–100 | null, lastError?: string (≤140 chars) | null, lastSeq?: integer | null, lastDoneSeq?: integer | null, subagentSummaries?: [{ taskId, agent, label?, status, startedAt?, endedAt? }] (≤5), caps?: string[] }`. Cuando el agente publica `rp:ports` en `agent.statuses` (formato `"5173:vite,3000:node"`) y no está redactado ni offline, el relay expone `devPorts` (máx. 16 puertos TCP `1–65535`). Cuando el agente publica `rp:progress` en `agent.statuses` (entero decimal `"0"`–`"100"`, p. ej. desde OSC 7501) y está online, el relay expone `progress` (`0–100`, seguro incluso bajo `redacted`). `lastError` se rellena con `status="error"` o evento `"error"`, se limpia al iniciar un turno y se omite siempre si `redacted === true`. `lastDoneSeq` registra el último `seq` de finalización no abortada y se reinicia en cambio de `epoch`. `subagentSummaries` se mantiene de forma proactiva sin requerir `mesh.subscribe` y omite `label` cuando `redacted === true`. `caps` se emite mientras el agente está online y anunció `caps` en `agent.hello` (ver PROTOCOLO-V2 §6). Nunca se incluye `openPromptPreview` en claro sobre `AgentSummary`.

`ArchivedAgentSummary` = `{ agentId, machineId, machineName, sessionName, cwd, archivedAt, lastSeenAt, lastMessagePreview (≤140 chars), messageCount }`. Se ordena por `archivedAt` descendente; los filtros de `machineId` y máquinas no revocadas se aplican en la consulta SQL. `nextBefore` es el `archivedAt` de la última fila devuelta **cuando existen más filas anteriores** (cursor exclusivo para la petición siguiente) y `null` al alcanzar el final.

### Ciclo de vida del agente: archivar y purgar

Archivar oculta el agente sin destruir nada: se excluye de `app.welcome`, `agents.update`, `mesh.snapshot`/`mesh.update`, `agentCount` de `MachineSummary` y de todas las notificaciones push, mientras sus `events`, `snapshots`, `prompts` y `comms` siguen en la base de datos. Archivan: `agent.forget`, `agent.closed{pane_closed}` y un `agent.close` confirmado por el host.

**Purgar es la única vía que destruye historial.** `agent.purge` exige un agente archivado, se niega con `conflict` si el agente está conectado o si nunca se archivó, y borra la fila junto con sus eventos, snapshots, prompts y comunicaciones. La retención periódica (eventos, comms y prompts cerrados) **tampoco toca agentes archivados**; los permisos de adjuntos no se ven afectados porque se indexan por blob y máquina, no por agente.

Una respuesta enviada mientras el agente está desconectado queda en estado `answered` y se entrega cuando reconecte, pero el relay retira de inmediato la notificación del resto de dispositivos (`k:"cancel"`): una respuesta encolada no debe dejar notificaciones vivas hasta la entrega diferida.

`MachineSummary` (en `app.welcome.machines` y `machines.update`) = `{ machineId, name, context:"personal"|"work"|string, color:"#RRGGBB", icon, online, agentCount, openPromptCount, hostOnline, relayId?, quotas?: MachineQuota[], pubkey?, caps? }`.

### Topología y comunicaciones del mesh

`mesh.snapshot` y `mesh.update` llevan el mismo cuerpo `MeshSnapshot`; `mesh.update` es una actualización del snapshot completo, no un parche parcial. Los campos `Nullable` admiten `null` y los campos mostrados en las formas siguientes son obligatorios salvo que se marquen como opcionales.

```jsonc
{
  "machineId": "m-pc1",                     // string (Id) | null; null = todas las máquinas
  "generatedAt": 1760342400000,              // epoch ms
  "groups": [
    {
      "groupId": "group-main",              // string
      "label": "Release work",               // string
      "orchestratorAgentId": "m-pc1:orchestrator", // Id | null
      "machineIds": ["m-pc1"],               // Id[]
      "memberAgentIds": ["m-pc1:orchestrator"], // Id[]
      "confidence": "comms"                 // "comms" | "cwd"
    }
  ],
  "nodes": [
    {
      "agentId": "m-pc1:orchestrator",       // Id
      "machineId": "m-pc1",                 // Id
      "machineName": "PC principal",          // string
      "machineColor": "#4F7DF3",             // string
      "name": "orchestrator",                // string
      "cwd": "/workspace/project",            // string | null
      "gitBranch": "main",                   // string | null
      "model": "anthropic/claude-sonnet",     // string | null
      "status": "working",                   // idle | working | waiting_input | compacting | error | done
      "activity": "Reviewing changes",        // string | null
      "online": true,
      "role": "orchestrator",                // orchestrator | subordinate | solo
      "parentAgentId": null,                  // Id | null
      "groupId": "group-main",               // string | null
      "todos": {                              // object | null
        "total": 3,                           // integer ≥ 0
        "done": 1,                            // integer ≥ 0
        "inProgress": 1,                      // integer ≥ 0
        "blocked": 0,                         // integer ≥ 0
        "pending": 1,                         // integer ≥ 0
        "current": "Review changes"           // string | null
      },
      "subagents": [
        {
          "taskId": "task-review",            // string
          "agent": "reviewer",                // string
          "label": "Review implementation",   // opcional: string
          "status": "running",                // running | done | error | stopped | string extensible
          "model": "anthropic/claude-sonnet", // opcional: string | null
          "thinking": "high",                 // opcional: string | null
          "startedAt": 1760342390000,          // opcional: number | null
          "endedAt": null,                     // opcional: number | null
          "durationMs": null,                  // opcional: number | null
          "turns": 2,                          // opcional: integer | null
          "toolCalls": 4,                      // opcional: integer | null
          "tokens": {                          // opcional: object | null; sus propiedades también son opcionales
            "prompt": 1200,                    // opcional: number
            "completion": 350,                 // opcional: number
            "total": 1550                      // opcional: number
          },
          "cost": 0.015,                       // opcional: number | null
          "error": null,                       // opcional: string | null
          "result": null,                      // opcional: cualquier valor | null
          "tools": ["read", "bash"],          // opcional: string[] | null
          "swarmRole": "worker",              // opcional: string | null (también en subagent_update)
          "workflowPhase": "implement"        // opcional: string | null (también en subagent_update)
        }
      ],
      "lastCommAt": 1760342400000,             // number | null; epoch ms
      "openPromptCount": 0                    // integer ≥ 0
    }
  ],
  "edges": [
    {
      "edgeId": "m-pc1:orchestrator|m-pc1:worker-a", // string
      "a": "m-pc1:orchestrator",              // Id
      "b": "m-pc1:worker-a",                  // Id
      "count": 2,                             // integer ≥ 0
      "aToB": 1,                              // integer ≥ 0
      "bToA": 1,                              // integer ≥ 0
      "lastAt": 1760342400000,                // epoch ms
      "lastFrom": "m-pc1:orchestrator",       // Id
      "lastAction": "ask",                   // string
      "lastPreview": "Please review this",    // string (≤140 chars) | null
      "pendingAsk": false,
      "active": true
    }
  ]
}
```

`mesh.comm` tiene el cuerpo `{ "comm": CommView }`. `CommView` (también usado por las respuestas HTTP de §7) tiene todos estos campos:

```jsonc
{
  "commKey": "comm-003",                     // string
  "fromAgentId": "m-pc1:orchestrator",        // Id | null
  "toAgentId": "m-pc1:worker-a",              // Id | null
  "fromName": "orchestrator",                // string
  "toName": "worker-a",                      // string
  "action": "ask",                           // send | ask | reply | handover | message
  "text": "Can you review this change?",      // string | null
  "truncated": false,
  "at": 1760342404000,                        // epoch ms
  "groupId": "group-main"                    // string | null
}
```

Semántica de topología, persistencia y conversación:

1. **Upsert:** la clave es `(agentId, commId)`. Un evento `out` puede llegar primero con `delivered` y `messageId` nulos, y después otra vez al finalizar con los datos de entrega; ambos actualizan un solo registro, conservando los datos ya conocidos y completando `delivered`/`messageId`.
2. **Deduplicación:** `out(A, messageId m)` y `in(B, messageId m)` representan un solo mensaje; no se duplican en la topología ni en la conversación.
3. **Iniciaciones:** `send`, `ask`, `handover` y `message` cuentan como iniciaciones; `reply` no cuenta como iniciación.
4. **Orquestador:** en cada componente conectado, es el nodo con más peers distintos a los que inició comunicación; en empate, el de más iniciaciones y después el más antiguo. Un nodo sólo puede ser orquestador si tiene al menos una iniciación.
5. **Jerarquía y grupos:** `parentAgentId` es el peer que más inició comunicaciones hacia este nodo. La jerarquía es multinivel y se deriva sin ciclos. Cuando no hay comunicaciones, los agentes se agrupan por CWD (`confidence: "cwd"`); los grupos derivados de comunicaciones usan `confidence: "comms"`.
6. **Coalescing:** las actualizaciones de snapshot se coalescen a un máximo de 2 por segundo por suscriptor.
7. **Edge activo:** `active` es true cuando `lastAt` está dentro de los últimos 20 segundos.
8. **Pregunta pendiente:** `pendingAsk` indica un `ask` sin un `reply` coincidente.
9. **Redacción:** la redacción sólo anula `text` (y, por consiguiente, `lastPreview` / `CommView.text`). `peer`, `messageId`, `replyTo` y `expectsReply` permanecen visibles para conservar la topología del grafo.
10. **Paginación:** `nextBefore` es el `at` del elemento más antiguo devuelto y sirve como cursor exclusivo (`at < nextBefore` para la página siguiente); es `null` cuando no hay más páginas.
11. **Display Names and Group Labels (UX/UI Rules):**
    - **Single Pure Helper (`agentDisplayName`):** All node names (`MeshNode.name`), group labels (`MeshGroup.label`), communication participant names (`CommView.fromName`, `CommView.toName`), and prompt agent labels (`Prompt.agentLabel`) resolve via a unified precedence rule:
      1. `session_name` if it is a genuine human name (not null/empty, not equal to `session_id` or `agent.id`, not a UUID/ULID, not a hex ID string of length ≥ 8, and not an automated prefix such as `subagent-chat-<hex>`).
      2. Directory basename `basename(cwd)` if present, non-root, and valid.
      3. Fallback string `"Agent"`.
    - **Raw ID Rejection:** Raw session IDs, UUIDs, ULIDs, and hex hashes are never returned as user-facing names.
    - **Deterministic Duplicate Disambiguation:** When multiple agents on the same machine resolve to the same base display name within a snapshot, they are disambiguated deterministically: `"Name"`, `"Name (2)"`, `"Name (3)"`, ordered stably by `first_seen_at` ascending and tie-broken by `agentId`. Agents on distinct machines remain unsuffixed.
    - **Group Labels:** Group chip labels resolve to the orchestrator's display name, or the common directory basename of member agents, or `"Mesh Group"`. Never a raw ID.

## 7. HTTP API (`/v1`)

| Método | Ruta | Auth | Descripción |
|---|---|---|---|
| `POST` | `/v1/pair/device` | código | `{ code, name, fcmToken?, pubkey? }` → `{ deviceId, deviceToken, pushKey (base64 32 B), relayName, relayId? }` |
| `POST` | `/v1/pair/machine` | código | `{ code, hostname, name?, context?, pubkey? }` → `{ machineId, machineToken, relayId? }` |
| `POST` | `/v1/pair/codes` | device | crear código para emparejar una máquina desde la app → `{ code, expiresAt }` |
| `PUT` | `/v1/devices/me/push` | device | `{ fcmToken?: string|null, platform?: "android"|"ios", apnsToken?: string|null, apnsEnvironment?: "sandbox"|"production", direct: boolean }` — canales de push activos del dispositivo (FCM/APNs opcionales; `direct` = servicio en primer plano con WS) |
| `POST` | `/v1/devices/me/push-test` | device | envía una notificación de prueba a este dispositivo |
| `GET` | `/v1/devices` / `DELETE /v1/devices/{id}` | device | listar / revocar |
| `GET` | `/v1/machines` / `DELETE /v1/machines/{id}` | device | listar / revocar |
| `PATCH` | `/v1/machines/{id}` | device | `{ name?, context?, color?, icon?, quietHours? }` |
| `GET` / `PUT` | `/v1/devices/me/prefs` | device | preferencias de notificación globales y por PC: `{ categories:{…}, machines:{ "<machineId>": { mute:false, categories:{…}, quietHours:{from:"20:00",to:"08:00",tz:"America/Bogota"} } }, criticalAlways? }` |
| `POST` | `/v1/agent/send` · `/v1/agent/poll` | machine | transporte de respaldo long-poll del plugin: `send` recibe un array de mensajes del §4; `poll` espera hasta 25 s y devuelve un array de mensajes del §5 |
| `GET` | `/v1/agents` | device | lista (fallback sin WS) |
| `GET` | `/v1/agents/archived` | device | agentes archivados (`machineId`, `before`, `limit` 1–100) → mismo cuerpo que `agent.archived.list` |
| `DELETE` | `/v1/agents/{id}` | device | purga definitiva de un agente archivado → `{ ok:true }` / `404` / `409` |
| `GET` | `/v1/mesh` | device | snapshot del mesh; `machineId` opcional (null o ausente = todas las máquinas) |
| `GET` | `/v1/mesh/conversation` | device | conversación entre `a` y `b`; acepta `before`, `beforeCommId?` y `limit` (1–100) |
| `GET` | `/v1/mesh/agents/:agentId/comms` | device | comunicaciones del agente; acepta `limit` (1–100) |
| `GET` | `/v1/prompts?state=open` | device | preguntas abiertas |
| `POST` | `/v1/prompts/{id}/answer` | device | `{ answer }` → `200 {ok:true}` / `409 already_resolved` — **usado por los botones de la notificación** |
| `POST` | `/v1/agents/{id}/messages` | device | igual que `user.message` (para RemoteInput "responder" en notificación de agente terminado) |
| `POST` | `/v1/blobs` | device/machine | multipart `file` (≤25 MiB) → `{ blobId, sha256, size, mime }`. Una máquina puede enviar opcionalmente `X-Rp-Blob-Scope: agent_media` + `X-Rp-Agent-Id: <agentId>` para imágenes raster (`image/png`, `image/jpeg`, `image/webp`, `image/gif`, verificadas por magic bytes) de un agente propio no redactado (rechaza redactados con `403`, tipos inválidos con `400`, agente ajeno/inexistente con `404`). |
| `GET` | `/v1/blobs/{id}` | machine/device | descarga (TTL 7 días; un device accede a blobs propios, concedidos vía `blob_device_grants` tras `host.file_export`, o `agent_media:<agentId>` mientras el agente siga no redactado y su máquina no revocada) |
| `GET` | `/healthz` | — | `{ ok, version, uptime }` |

### 7.1 Transporte long-poll (detalle de v1)

Mismos mensajes del §4 (plugin → relay) y §5 (relay → plugin), en lotes JSON:

- `POST /v1/agent/send` — cuerpo: array de sobres (≤200). Un `agent.hello` crea la sesión (o reemplaza la anterior del
  mismo `agentId`: la antigua recibe `410` en su siguiente `poll`). Respuesta: `{ ok, accepted, rejected }`. **Todo lo
  que el relay envía al plugin —incluidos `agent.welcome` y los `error` de mensajes inválidos— sale por `poll`**, con
  `re` = `id` del mensaje original.
- `POST /v1/agent/poll` con `{ agentId, instance?, timeout? }` (también `GET` con esos parámetros en la query) — espera hasta `timeout` ms (≤25 000) y devuelve
  `{ messages: [sobres…] }` (vacío al agotar el tiempo). `instance` es opcional pero recomendado: si no coincide con
  la sesión vigente → `410`.
- `404` → no hay sesión (enviar `agent.hello` primero). `410 { closeCode }` → la sesión se cerró (`4003` = reemplazada;
  el plugin no debe reconectar si es `4001`/`4002`). Una sesión sin actividad durante 60 s se da por desconectada
  (el agente pasa a offline).
- Autenticación: `Authorization: Bearer <machineToken>`. La PC sólo puede operar agentes cuyo `agentId` empiece por su `machineId`.

### 7.2 Convenciones adicionales de la implementación (compatibles con v1)

Campos y comportamientos añadidos sin cambiar el significado de ninguno existente:

- **Cierre por autenticación:** con token inválido o revocado el relay *completa* el upgrade WS y cierra con `4001`
  (así el cliente recibe el código); `4008` también para frames binarios, JSON inválido, `hello` ausente en 10 s o
  inválido (un frame de más de 1 MiB lo corta la librería WS con `1009`); `4002` si `v` no está soportada. Sólo se admiten frames de texto.
- **Errores HTTP:** `{ "error": { "code", "message", "reason"? } }` con el estado HTTP equivalente
  (`bad_request` 400, `unauthorized` 401, `not_found` 404, `conflict` 409, `too_large` 413, `rate_limited` 429).
  `POST /v1/prompts/{id}/answer` devuelve `409 { "ok": false, "reason": "already_resolved", "error": {…} }`.
- **Códigos de error nuevos:** `agent_timeout` (el plugin no confirmó el `user.message` en 10 s), `host_offline`,
  `timeout` (el host no respondió).
- **`agent.welcome`:** `pendingAnswers` son cuerpos de `prompt.answer` (`{ promptId, answer, deviceId }`, sin sobre) y se
  añade `relayId`. `lastSeq` es el último `seq` **persistido** del mismo `epoch` (null si el epoch cambió).
- **`app.welcome`:** se añaden `relayId`, `relayName`, `serverTime`. `MachineSummary` lleva `relayId`; `AgentSummary`, `kind`.
  `lastMessagePreview` puede ser `null` (en el canal `direct` se conserva mientras `status` es `working` o `compacting`, y es `null` en el resto de estados).
- **`agent.history`:** puede incluir `truncated: true` si el historial no cabía en un frame de 1 MiB (se descartan los
  más antiguos). `liveFromSeq` es el último `seq` visto del agente.
- **`user.message` repetido** (mismo `clientMsgId`): el relay no lo reenvía; responde con el `user.message.ack` original.
- **Push:** el cuerpo de toda notificación incluye `pushId`; `push.notify` es `{ pushId, k, body }` y la app responde
  `push.ack { pushId }`. `k` admite además `test`. Las entregas del canal directo no acusadas se reenvían al reconectar.
- **Preferencias:** `PUT /v1/devices/me/prefs` acepta `criticalAlways: boolean` (las autorizaciones `danger=high`
  ignoran silencio y horas silenciosas) y `GET /v1/devices/me/prefs` las devuelve. Categorías: `permission`, `question`,
  `settled`, `error`, `terminal_wait`.
- **Adjuntos:** una PC sólo puede descargar (`GET /v1/blobs/{id}`) los adjuntos referenciados por mensajes que el relay
  le ha enrutado.
- **Relay ⇄ CLI:** `/admin/*` (token en `dataDir/admin.token`, sólo sin cabecera `X-Forwarded-For`) no forma parte del contrato.
- **Fixtures:** `packages/protocol/fixtures/<canal>__<tipo>__<etiqueta>.(valid|invalid).json`, con los canales
  `up`, `down`, `appUp`, `appDown`, `hostUp`, `hostDown` y `envelope`; `push-vector.json` y `e2e-vector.json` son los vectores de cifrado.

### 7.3 Respuestas HTTP del mesh

Los cuerpos de estas rutas son JSON y corresponden a los esquemas TypeBox `MeshSnapshot`, `MeshConversationRes` y `AgentCommsRes` de `packages/protocol`. En `/v1/mesh`, `machineId` puede omitirse o ser `null` para solicitar todas las máquinas; los arrays y todos sus objetos tienen la forma completa documentada en §6.

`GET /v1/mesh` → `MeshSnapshot`:

```jsonc
{
  "machineId": "m-pc1",       // string (Id) | null
  "generatedAt": 1760342400000, // number, epoch ms
  "groups": [ /* MeshGroup[]: todos los campos de §6 */ ],
  "nodes": [ /* MeshNode[]: todos los campos de §6 */ ],
  "edges": [ /* MeshEdge[]: todos los campos de §6 */ ]
}
```

`GET /v1/mesh/conversation?a=<agentId>&b=<agentId>&before=<at>&limit=<1..100>` → `MeshConversationRes`:

```jsonc
{
  "items": [
    {
      "commKey": "comm-003",                     // string
      "fromAgentId": "m-pc1:orchestrator",        // Id | null
      "toAgentId": "m-pc1:worker-a",              // Id | null
      "fromName": "orchestrator",                // string
      "toName": "worker-a",                      // string
      "action": "ask",                           // send | ask | reply | handover | message
      "text": "Can you review this change?",      // string | null
      "truncated": false,
      "at": 1760342404000,                        // number, epoch ms
      "groupId": "group-main"                    // string | null
    }
  ],
  "nextBefore": 1760342404000, // number | null; cursor exclusivo de §6
  "nextBeforeCommId": "comm-003" // opcional: string | null; desempate para mensajes en el mismo milisegundo
}
```

`GET /v1/mesh/agents/:agentId/comms?limit=<1..100>` → `AgentCommsRes` (cada elemento de `items` tiene la misma forma completa `CommView` mostrada arriba):

```jsonc
{
  "items": [
    {
      "commKey": "comm-003",
      "fromAgentId": "m-pc1:orchestrator",
      "toAgentId": "m-pc1:worker-a",
      "fromName": "orchestrator",
      "toName": "worker-a",
      "action": "ask",
      "text": "Can you review this change?",
      "truncated": false,
      "at": 1760342404000,
      "groupId": "group-main"
    }
  ]
}
```

`nextBefore` es el `at` del elemento más antiguo de `items`, que se envía como cursor exclusivo (`before`) para la página siguiente. Vale `null` cuando no existe otra página.

## 8. Push

Canales: **directo** (WS `mode=direct`, mensaje `push.notify { k, body }` con el mismo cuerpo descifrado que abajo, sin
cifrado adicional porque ya va por TLS a tu relay; la app responde `push.ack {pushId}`), **FCM** y **APNs** (opcionales, abajo).
El relay envía por todos los canales activos; la app deduplica por `promptId`/`pushId`.

### 8.1 FCM (opcional)

Mensaje **data-only**, `android.priority = "high"` para `prompt` y `"normal"` para el resto, `ttl` 1 h (prompt) / 10 min.
`collapse_key` = `promptId` / `agentId`.

```jsonc
// data (todos los valores string, límite FCM 4 KB)
{ "v":"1", "k":"prompt"|"cancel"|"settled"|"error"|"terminal_wait"|"test",
  "n": "<base64 nonce 12B>", "c": "<base64 AES-256-GCM(JSON del cuerpo, key=pushKey del dispositivo, aad='rp1')>" }
```
Cuerpo descifrado para `k=prompt`: `{ promptId, agentId, agentLabel, machineId, machineName, machineContext, kind, category, title, message (≤500 chars), options:[{id,label}] (≤3 para botones), allowFreeText, danger }`.
`questionnaire` nunca lleva botones: la notificación abre la hoja de respuesta.
Para `k=cancel`: `{ promptId }`. Para `k=settled`: `{ agentId, agentLabel, preview }`.
El cuerpo usa un presupuesto de 3000 B y las reglas de ajuste comunes descritas en §8.2; la app siempre puede pedir el detalle por `GET /v1/prompts`.

### 8.2 APNs (opcional)

APNs usa HTTP/2 con el host elegido por dispositivo: `sandbox` → `api.development.push.apple.com`; `production` →
`api.push.apple.com`. `apns-topic` es el bundle ID, `apns-collapse-id` es el `promptId` (o la referencia de la notificación),
truncado determinísticamente como prefijo en un límite de punto de código para no superar 64 B UTF-8; `apns-push-type` es `alert`;
`apns-priority` es `10` para `prompt`/`test` y `5` para el resto.

La alerta es una plantilla genérica estática: no contiene el título ni el texto del prompt. El objeto APNs lleva el sobre
cifrado en el nivel superior, junto a `aps` (no anidado dentro de `data`):

```jsonc
{
  "aps": { "mutable-content": 1, "alert": { "title": "RemotePi", "body": "Tienes una notificación pendiente" } },
  "v": "1", "k": "prompt", "n": "<base64 nonce 12B>",
  "c": "<base64 AES-256-GCM(JSON ajustado, key=pushKey, aad='rp1')>"
}
```

La Notification Service Extension (NSE) de la app debe descifrar `{v,k,n,c}` con la `pushKey` del dispositivo y el mismo
AES-256-GCM/AAD `rp1` descrito en §8.1; el relay sólo transporta el sobre opaco. `fitBody` conserva el orden de ajuste
`message` → máximo tres `options` → `title` (hasta 120 caracteres); si aún supera el presupuesto, recorta cadenas en el orden
`message`, `title`, `detail`, `preview`, `options[].label`, `agentLabel`, `machineContext`, `machineName` y luego por clave ascendente, preservando siempre los campos obligatorios de enrutamiento (`promptId`, `agentId`, `pushId`, `machineId`, `kind`, `category`), `danger`, `options[].id` y los objetos `Sealed`. Como último recurso elimina
campos opcionales en orden de prioridad antes de tocar las claves restantes. FCM conserva el presupuesto de cuerpo de 3000 B;
APNs usa 2900 B para que el JSON final, incluido `aps` y la expansión base64, no supere los 4096 B de Apple. La NSE debe
tolerar el mensaje truncado. El operador proporciona después el `.p8` privado y configura
`RP_APNS_KEY_ID`, `RP_APNS_TEAM_ID`, `RP_APNS_KEY_FILE`, `RP_APNS_BUNDLE_ID` y opcionalmente `RP_APNS_ENV` (`production`
por defecto). La clave `.p8` no se distribuye con el relay.

## 9. rp-host (fase 3) — `wss://<relay>/ws/host`, auth `machineToken`

| Dirección | Tipo | Cuerpo |
|---|---|---|
| host → relay | `host.hello` | `{ machineId, hostname, roots:["/home/u/proyectos"], backends:{ herdr:"0.9.3"|null, rex:"0.1.0-preview.25"|null, tmux:"3.4"|null, wt:true|false, console:true|false, acp:"1.6.4"|null }, defaultBackend:"herdr", launchers:["gentle-shell","pi","agy"], defaultLauncher:"gentle-shell", quotas?: MachineQuota[] }` |
| host → relay | `host.quotas` | `{ quotas: MachineQuota[] }` — cada `MachineQuota` admite telemetría opcional (`recommended?: boolean`, `recommendedReason?: string\|null`, `resetCredits?: number\|null`, `staleAgeSec?: number\|null`, `incident?: string\|null`, `provenance?: "live-api"\|"cli-usage"\|"statusline"\|"sticky-cache"\|null`, `spend?: { used: number, limit?: number\|null, currency?: string\|null }\|null`) y cada `QuotaWindow` admite `sparkline?: string\|null`, `burnPctPerHour?: number\|null`, `paceStatus?: "reserve"\|"on-pace"\|"deficit"\|null`, `runsOutInSec?: number\|null` y `unlimited?: boolean` |
| app → relay → host | `host.list_dirs` | `{ machineId, path }` → `host.dirs { path, dirs:[nombre…], workspaces?:[{name,path,active?,tabs?,source?}] }` (sólo dentro de `roots`) |
| app → relay → host | `host.herdr_layout` | `{ machineId }` → `host.herdr_layout.result { workspaces:[{id,label,cwd,tabs:[{id,label,panes:[{id,agent?}]}]}] }` |
| app → relay → host | `host.spawn` | `{ machineId, cwd, name?, launcher?, backend?: "herdr"|"rex"|"tmux"|"wt"|"console"|"acp", herdrTarget?: {type:"workspace"} | {type:"tab", workspaceId} | {type:"split", paneId, direction:"right"|"down"}, initialPrompt?, sessionId?, continueLast?, worktree?: { branch, baseRef? }, model?, effort?: "none"|"low"|"medium"|"high"|"xhigh"|"max", mode?: "default"|"accept-edits"|"auto"|"plan", sandbox?, agent?, addDirs?: string[] (≤16), resumeConversationId? }` → `host.spawned { spawnId, backend, herdr:{workspaceId,paneId}|null, tmuxSession|null, rex?:{sessionId,windowId?,blockId}|null, worktreePath?:string|null, worktreeBranch?:string|null }` o `error` |
| app → relay → host | `host.kill` | `{ machineId, spawnId }` (sólo agentes creados por el host) |
| relay → host | `host.herdr_close` | `{ machineId, paneId }` — lo origina `agent.close` de la app cuando el agente tiene `herdr.paneId` → `host.herdr_closed { paneId, ok, error?:string\|null }`. El relay archiva cuando `ok:true` y también cuando `ok:false` con `error:"pane_not_found"`, porque un panel que ya no existe deja el cierre en el estado deseado; con cualquier otro `error` del host, con el host desconectado o sin respuesta en `hostRequestTimeoutMs`, la app recibe el error tipado (`conflict` con `reason:"herdr_close_failed"`, `host_offline` o `timeout`) y **no** se archiva nada |
| app → relay → host | `host.git_diff` | `{ machineId, cwd, path? }` → `host.git_diff.result { branch, files:[{path,status,additions,deletions,patch}], totalAdditions, totalDeletions }` |
| app → relay → host | `host.git_discard` | `{ machineId, cwd, path }` → `host.git_discard.result { ok, path }` |
| app → relay → host | `host.file_export` | `{ machineId, cwd, path }` → `host.file_export.result { blobId, name, mime, size, sha256 }` (el host valida `roots` y denylist de secretos, sube a `POST /v1/blobs` con token de máquina, y el relay concede `blob_device_grants` sólo al dispositivo solicitante tras verificar `uploaded_by === "machine:" + machineId`) |
| app → relay → host | `host.files.list` | `{ machineId, cwd, query?, limit? }` → `host.files.list.result { cwd, files:[{path,size?}], truncated }` (requiere `redactContent === false`; filtra cualquier ruta bloqueada por la denylist de secretos) |
| app → relay → host | `host.file.read` | `{ machineId, cwd, path, maxBytes? }` → `host.file.read.result { path, content, size, truncated, binary? }` (requiere `redactContent === false`, `roots` + denylist + `O_NOFOLLOW`/TOCTOU + límite <= 128 KiB) |
| app → relay → host | `host.term.snapshot` | `{ machineId, paneId, backend?: "herdr"|"rex"|"tmux", lines?, ifNoneMatch? }` → `host.term.snapshot.result { paneId, content, ok, truncated?, etag?, unchanged?, error? }` (requiere `redactContent === false` y `paneId` perteneciente a un agente gestionado; ANSI limpiado, máximo 32 KiB; devuelve `unchanged:true` si `ifNoneMatch` coincide con el hash) |
| app → relay → host | `host.term.input` | `{ machineId, paneId, backend?: "herdr"|"rex"|"tmux", text?, keys? }` → `host.term.input.result { ok, error? }` (requiere `redactContent === false`, `paneId` gestionado y lista estricta de teclas permitidas) |
| app → relay | `host.preview.open` | `{ machineId, agentId, port }` → `host.preview.opened { url, path, port, expiresAt }` (verifica dispositivo/máquina no revocados, agente online y `redacted === 0`, y `port` activo en `devPorts`; emite token efímero de 15 min para `/preview/:token/*` + cookie `HttpOnly` `__rp_preview` para assets SPA) |
| relay → host | `host.tunnel.http.req` | `{ port, method, path, headers, bodyBase64? }` → `host.tunnel.http.res { status, headers, bodyBase64?, streamId?, error? }` + `host.tunnel.http.chunk { streamId, seq, dataBase64, done }` (túnel HTTP estricto a `127.0.0.1:<port>` con fallback `::1`, allowlist de `devPorts` activos en el host, `redactContent === false`, cuerpos <= 512 KiB req y hasta 10 MiB res vía chunks de 512 KiB) |
| app → relay → host | `host.worktree.remove` | `{ machineId, path, force? }` → `host.worktree.remove.result { ok, path, branch?, dirty?, error? }` (elimina únicamente worktrees enlazados dentro de `.rp-worktrees/` bajo `roots`; rechaza cambios sin commitear salvo `force:true`) |
| app → relay → host | `host.memory.query` | `{ machineId, cwd?, project?, allProjects?, query?, limit? }` → `host.memory.result { project, observations:[HostMemoryObservation], hasMore, error? }` (consulta observaciones Engram del host) |
| app → relay → host | `host.gentle_sessions` | `{ machineId, action:"list"|"wake"|"hibernate"|"close"|"undo"|"details"|"get_close_asleep"|"set_close_asleep"|"hold"|"restart_if_idle", sessionId?, undoSeconds?, seconds? (0..604800), subagentId?, cwd?, resume? }` → `host.gentle_sessions.result { available, ok, action, sessions?:[HostGentleSessionItem] (incl. closed?, failed?, todo?, question?, subagents?), sessionId?, details?, closeAsleepSeconds?, capabilities?: { closeUndo?, closeAsleep?, holdsAsleep?, restartIfIdle? }, error? }` (puente stdio a `gentle-shell-server`) |
| app → relay → host | `host.gentle_bots` | `{ machineId, action:"list"|"create"|"delete"|"list_assignments"|"submit_assignment"|"start_assignment"|"list_replies"|"append_reply"|"get_daily"|"set_daily", botId?, assignmentId?, name?, instructions?, cwd?, text?, workKey?, enabled?, time?, days? }` → `host.gentle_bots.result { available, ok, action, bots?, bot?, assignments?, assignment?, replies?, daily? (incl. workKey?, clockTime?), error? }` (gestión de Private Bots en `gentle-shell-server`, confinado a `roots`) |
| app → relay → host | `host.agy_catalog` | `{ machineId, refresh? }` → `host.agy_catalog.result { available, models:[AgentModelInfo], agents:[string], conversations:[{id,title,status?,sizeLabel?,modifiedAt?}], acpAvailable?, serverRunning?, error? }` (catálogo AGY v1.6.4+: modelos, agentes, conversaciones y disponibilidad de ACP/servidor) |
| app → relay → host | `host.agy_artifacts` | `{ machineId, conversationId }` → `host.agy_artifacts.result { available, conversationId, artifacts:[{name,path,size,mtimeMs,kind:"markdown"|"image"|"other"}], error? }` (artefactos AGY Brain confinados al directorio de la conversación) |
| relay → app | `hosts.update` | `{ upsert:[{machineId, hostname, roots, backends?, defaultBackend?, launchers?, defaultLauncher?, online}], remove:[machineId] }` |

`sessionId` (opcional): si se especifica, rp-host reanuda una sesión existente de Pi (`pi --session <sessionId>`) en lugar de iniciar una nueva.

`initialPrompt` lo retiene el relay hasta 60 s y lo entrega como `user.message` al primer `agent.hello` que traiga el mismo `spawnId`: rp-host lanza Pi con la variable de entorno
`RP_SPAWN_ID=<ulid>` (herdr/rex/tmux) o con el flag `--rp-spawn-id <ulid>` (Windows Terminal/consola, que no pasan
variables de entorno; el plugin registra ese flag con `pi.registerFlag`) y el plugin lo incluye en `agent.hello` como
`"spawnId"` (campo opcional).
