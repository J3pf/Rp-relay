# RP — Protocolo v2: cifrado de extremo a extremo y modo directo

Enmienda **aditiva** al contrato de [PROTOCOLO.md](PROTOCOLO.md). No cambia el significado de ningún campo v1:
todo lo nuevo es opcional y sólo se activa cuando ambos extremos anuncian la capacidad `enc1`.

Objetivo: que ni el relay ni el operador del túnel puedan leer el contenido (prompts, mensajes, títulos,
opciones, adjuntos y notificaciones). El relay sigue siendo necesario para enrutar, almacenar y despertar
dispositivos; deja de ser necesario para **entender**.

## 1. Identidades

| Quién | Clave | Dónde vive la privada |
|---|---|---|
| Dispositivo (app) | P-256 (`ECDH`) | Keystore / Keychain. Nunca sale del dispositivo |
| Máquina (PC con `rp-host`) | P-256 (`ECDH`) | `<data-dir>/machine.key`, permisos `600` (o Keystore/DPAPI si está disponible) |

- `pubkey`: **SPKI DER** codificado en base64url sin padding (65–91 B típicos).
- `keyId`: primeros 22 caracteres de base64url(`SHA-256(SPKI DER)`). Es lo que se pinta como huella.
- Sólo se usan **dos** primitivas: `ECDH P-256` + `HKDF-SHA256` para derivar, `AES-256-GCM` para sellar.
  No se añaden firmas: la sustitución de claves se combate con *pinning*, no con firmas (ver §8).
- El relay **sólo** conoce claves públicas. Nunca transporte, reciba ni almacene una privada.

## 2. Derivación de clave

```
Z    = ECDH(privPropia, pubPar)                       // P-256, 32 B
salt = SHA-256( keyIdA || keyIdB )                    // en orden lexicográfico, concat. de bytes ASCII
K    = HKDF-SHA256(ikm = Z, salt = salt, info = "rp-e2e-v1", L = 32)
```

Una sola clave `K` por par (dispositivo, máquina). Se direcciona con el AAD, no con claves distintas por sentido.

## 3. Sobre sellado

Objeto que sustituye a un campo de texto en claro:

```jsonc
{ "s": 1, "k": "<keyId, 22 chars>", "n": "<nonce 12 B b64url>", "c": "<ct||tag b64url>" }
```

- `n`: 12 bytes **aleatorios por mensaje** (nunca contador compartido).
- AAD: `keyIdEmisor || 0x00 || t || 0x00 || (id ?? "")`. Vincula el texto cifrado al tipo y al id del sobre:
  impide reutilizar un ciphertext en otro mensaje, otro tipo o en sentido contrario (reflejo).
- Fallo de autenticación ⇒ el mensaje se descarta y se registra; nunca se muestra texto vacío como si fuera bueno.

Valores exactos de `t` e `id` (lo que hace interoperable a la máquina con la app; una discrepancia hace que
el descifrado falle, así que se fijan aquí):

| Campo sellado | `t` | `id` | Estado |
|---|---|---|---|
| `prompt.open` (y sus entradas `sealedViews[]`): `title`, `message`, `context.{happening,done,risk,recommendation,ifUnanswered}`, `options[].label`, `questions[].question`, `questions[].header`, `questions[].options[].label` | `prompt.open` | `promptId` | Implementado (`v0.15.0`) |
| `prompt.answer`: `answer.text`, `answer.answers[].text` | `prompt.answer` | `promptId` | Implementado (`v0.15.0`) |
| cuerpo de push (`PushPromptBody` dentro de `prompt.open.push[].body` / `PushSealed.enc`) | `push` | — (cadena vacía) | Implementado (`v0.15.0`) |
| `user.message`: `text` | `user.message` | `clientMsgId` | Implementado (`v0.15.0`) |
| `PushSettledBody.preview` / `AgentSummary.lastMessagePreview` | `agent.preview` *(reservado)* | — | Pendiente |
| `AgentEvent.e` / `AgentSnapshot.entries` | `agent.event` / `agent.snapshot` *(reservado)* | — / `seq` | Pendiente |
| `CommView.text` / `MeshEdge.lastPreview` | `mesh.comm` *(reservado)* | `commId` | Pendiente |

`keyIdEmisor` es siempre el `k` que viaja dentro del propio objeto sellado.

El cuerpo de push no lleva `id` en el AAD a propósito: el emisor lo sella antes de que exista el `pushId`
que asigna el relay, y el dispositivo no conoce el `promptId` hasta descifrar. El `promptId` va **dentro**
del ciphertext, así que su autenticidad sigue garantizada; lo único que se pierde es atar el AAD a un
prompt concreto, y la deduplicación por `promptId` (§10) ya evita repetir una notificación ya vista o
respondida.

## 4. Campos que pasan a `string | sealed`

Aditivo: las uniones aceptan la cadena en claro (v1) y el objeto sellado. Un cliente que no anuncia `enc1`
sigue recibiendo y enviando texto en claro.

**Implementado en v0.15.0** — estos son los campos que el esquema acepta actualmente como `string | sealed`:

| Mensaje | Campos |
|---|---|
| `prompt.open` | `title`, `message`, `context.{happening,done,risk,recommendation,ifUnanswered}`, `options[].label`, `questions[].question`, `questions[].header`, `questions[].options[].label` |
| `prompt.open.sealedFor` | dispositivo destinatario del contenido sellado (modo un único dispositivo; la clave es del par máquina ⇄ dispositivo) |
| `prompt.open.sealedViews` | array (`PromptSealedView[]`, máx. 64) de vistas selladas por dispositivo `{ deviceId, title, message?, context?, options?, questions?, allowFreeText? }` enviadas de `agent → relay`; el relay elimina `sealedViews` antes de difundir y proyecta a cada conexión `enc1` su propia vista |
| push del prompt (cuerpo por dispositivo) | el objeto sellado completo (`prompt.open.push[]` / `PushSealed.enc`) |
| `user.message` | `text` |
| `prompt.answer` / `POST /v1/prompts/{id}/answer` | `answer.text` (tanto `{ text }` como `{ optionIds, text? }`), `answer.answers[].text` |

**Pendiente (no implementado en v0.15.0)** — el esquema todavía los mantiene en claro:

- `AgentEvent.e` (eventos de Pi en streaming y persistidos)
- `AgentSnapshot.entries` (entradas de historial en claro)
- `AgentSummary.lastMessagePreview` y `PushSettledBody.preview`
- `CommEvent.text`, `CommView.text` y `MeshEdge.lastPreview` en `mesh.*` / `/v1/mesh*`

Metadatos que **siguen** en claro por necesidad de enrutado (y se declaran en §8): ids, tipos, `kind`,
`category`, `danger`, `agentId`, `machineId`, estados, marcas de tiempo, tamaños y `sha256` del ciphertext.

## 5. Adjuntos *(Pendiente de implementación en v0.15.0 — los adjuntos actuales siguen en claro)*

El fichero **no** se cifra con `K` directamente: se genera una clave de contenido por adjunto,
`file_key` = 32 bytes aleatorios, y se cifra en bloques para permitir streaming.

```
chunkSize = 65536
nonceChunk        = 12 B: primeros 8 B aleatorios (nonceBase) + 4 B big-endian con el índice de bloque
AAD_chunk         = keyIdEmisor || 0x00 || "blob" || 0x00 || nonceBase || índice(4 B BE)
```

- El `sha256` que registra el relay es el del **ciphertext**. El relay no puede verificar el contenido.
- `file_key`, `mime` y `name` viajan **sellados** en el mensaje que referencia el blob.
- El receptor descarga el ciphertext por HTTP (igual que hoy) y descifra bloque a bloque.
- Límite por adjunto sin cambios (`limits.blobMaxBytes`); el tamaño en claro es ≤ el del ciphertext.

## 6. Capacidades

- `agent.hello` acepta `caps?: string[]`. El relay conserva `caps` en la conexión activa del agente y lo refleja en `AgentSummary.caps` (en `app.welcome.agents` y `agents.update`) mientras el agente está online.
- `MachineSummary` (en `app.welcome.machines`, `machines.update` y `GET /v1/machines`) emite `caps: ["enc1"]` cuando la máquina registró `pubkey` y **no** todos sus agentes conectados declararon explícitamente `caps` sin `"enc1"` (si todos los agentes vivos de esa máquina anunciaron `caps` sin `"enc1"`, `MachineSummary.caps` se omite para no forzar cifrado con agentes que sólo operan en claro).
- Cada entrada de `AgentDeviceEntry` (en `agent.welcome.devices` y `agent.devices.update`) emite `caps: ["enc1"]`.
- `app.hello` acepta `caps?: string[]` (donde `"enc1"` habilita la entrega de contenido sellado a esa conexión). Los campos opcionales `caps` en `agent.welcome` y `app.welcome` se reservan en el esquema para evolución futura.
- Regla de activación: un mensaje se sella **sólo si** el emisor tiene la clave pública del par, la tiene
  pinneada (§7) y el otro extremo anunció `enc1`. En cualquier otro caso se envía en claro y la UI indica
  "sin cifrado de extremo a extremo" para esa máquina.
- La negociación es por par (dispositivo, máquina), no por relay: un mismo dispositivo puede estar cifrado
  con una máquina y en claro con otra.

## 7. Directorio de claves y pinning

- `GET /v1/machines` y los elementos de `machines.update` ganan `pubkey` (público, sin autenticidad implícita).
- `agent.welcome` gana `devices: [{ deviceId, pubkey, caps }]`: el directorio inverso, para que la máquina
  pueda sellar el push y los previews de cada dispositivo. Sólo claves públicas, sin nombres ni tokens.
- `agent.devices.update` (`{ devices: [{ deviceId, pubkey, caps }] }`): broadcast del relay hacia los agentes
  conectados cada vez que se empareja un dispositivo con `pubkey` o se revoca un dispositivo, para que el
  directorio E2E se actualice en vivo sin reconectar la sesión (p. ej. tras escanear el QR de `/rp serve`).
- `POST /v1/pair/device` acepta `pubkey` opcional; `POST /v1/pair/machine` también. Sin `pubkey`, la máquina
  o el dispositivo siguen funcionando en claro (S1: nada se rompe).
- **Modo relay**: el dispositivo fija la primera clave que ve para esa máquina (TOFU) y **avisa** cuando cambia,
  bloqueando el envío sellado hasta que el usuario confirme.
- **Modo directo**: el QR trae la huella (`f`, §9). La clave recibida debe coincidir exactamente; si no
  coincide, el emparejamiento se rechaza. No hay TOFU: hay verificación obligatoria.

## 8. Modelo de amenazas

| Amenaza | Resultado |
|---|---|
| Relay o túnel comprometido / curioso | **No** lee contenido, tampoco el de las notificaciones. Sí ve metadatos: quién habla con quién, tipos, horas, tamaños, número de adjuntos y a cuántos dispositivos se notificó |
| Relay malicioso que sustituye claves | Detectado en modo directo (huella en el QR) y en modo relay (cambio de huella ⇒ bloqueo + confirmación humana). Sin pinning **no** hay defensa: por eso el modo directo exige `f` |
| Reutilización o reflejo de ciphertext | Bloqueado por el AAD (§3) |
| Replay de un mensaje completo | Mitigado por `id` en el AAD y por la ventana de deduplicación existente del relay (`clientMsgId`) |
| PC o móvil comprometidos | **Fuera de alcance**: quien controla el endpoint ve todo |
| Análisis de tráfico (patrones, horarios, volúmenes) | **Fuera de alcance** |
| Pérdida del almacén seguro (Keystore borrado, `machine.key` perdido) | Se pierde el histórico cifrado; hace falta re-emparejar y generar claves nuevas |

Consecuencia asumida: el push deja de poder llevar contenido (**§10**).

## 9. Emparejamiento (QR v2)

```
rp://pair?u=<https-url>&c=<código>&k=<relay|direct>&f=<keyId de la máquina>&n=<nombre visible>
```

- `k` y `f` son opcionales. Un QR v1 (`?u=&c=`) sigue siendo válido.
- Con `k=direct` la app **exige** `f` y pinnea la clave antes de enviar nada.
- Un QR v1 contra un endpoint directo se acepta en claro (retrocompatible) pero la UI lo marca explícitamente.
- `n` sólo es una etiqueta de presentación; nunca autoriza nada.

## 10. Push con contenido, sellado por dispositivo

Regla: **la notificación no pierde nada**. Lo único que se pierde es la capacidad del relay de leerla.

El relay construye hoy el cuerpo del push a partir del prompt almacenado. Con `enc1` no puede, así que el
cuerpo lo prepara **la máquina**, que sí tiene el texto, sellándolo con la clave que comparte con cada
dispositivo:

```
prompt.open  ──┬─►  push[deviceA] = seal(K(machine,deviceA), PushPromptBody)
               ├─►  push[deviceB] = seal(K(machine,deviceB), PushPromptBody)
               └─►  push[deviceN] = …
```

- La máquina obtiene las claves públicas de los dispositivos en `agent.welcome.devices` (§7). Sólo públicas.
- El relay almacena y reenvía esos cuerpos **como cadenas opacas**. Su tabla `push_outbox` ya es por
  dispositivo (`push_id, device_id, body`), así que el reparto existe desde v1: sólo cambia que `body`
  deja de ser texto que el relay entiende.
- El dispositivo descifra en su propio servicio de notificaciones (Android `DirectPushService` /
  `FirebaseMessagingService`; iOS `NotificationService`) y pinta el título, el agente, la máquina y las
  opciones exactamente como hoy. Esas dos superficies ya descifran el push actual, así que no es una
  capacidad nueva: cambia la clave, no el mecanismo.
- Fan-out por dispositivo: N copias del mismo cuerpo (N = dispositivos emparejados, típicamente ≤ 6).
  El coste es despreciable y evita depender de una clave compartida por todos.
- Si la máquina no conoce la clave de un dispositivo (v1, sin `enc1`), cae al push en claro de siempre con
  `pushKey`. La degradación es por dispositivo, nunca global.
- Para la entrega interactiva en primer plano (`prompt.opened`, `app.welcome.openPrompts` y `GET /v1/prompts`)
  con múltiples dispositivos emparejados, el agente adjunta `prompt.open.sealedViews` (hasta 64 entradas
  `PromptSealedView`, una por `deviceId`). El relay nunca descifra esas vistas: proyecta la vista
  correspondiente al `deviceId` del receptor (sólo si anunció `enc1`) y siempre elimina `sealedViews` y
  `push` del mensaje saliente.

### Previews y resúmenes

Objetivo del contrato, **no implementado en v0.15.0**: `AgentSummary.lastMessagePreview`,
`PushSettledBody.preview` y los textos del mesh (`CommView.text` / `MeshEdge.lastPreview`) pasan a
`SealedText` y los sella quien tiene el texto (la máquina o el agente). Hoy el relay sigue calculando
`lastMessagePreview` (`src/domain/agents.ts`), sigue truncando el texto de las comunicaciones en el
`lastPreview` del mesh (`src/domain/mesh/topology.ts`) y sigue persistiendo el payload completo de cada
evento (`src/db/repos/events.ts`). Cerrar esos caminos es trabajo pendiente y así se documenta en el
release.

## 11. Compatibilidad

- `v` del sobre sigue en `1` (`WIRE_VERSION`); `PROTOCOL_VERSION` sube a `2` y `MIN_PROTOCOL_VERSION` se
  queda en `1`. La diferencia entre v1 y v2 no viaja en cada frame: se negocia en `hello` mediante la
  capacidad `enc1`, así que un cliente v1 sigue conectando (regla de PROTOCOLO.md §3.3).
- Todos los campos nuevos son opcionales y aditivos.
- Un cliente `enc1` que habla con un extremo sin `enc1` degrada a claro, y lo dice en la UI.
- El relay **nunca** descifra ni valida contenido sellado: lo trata como cadena opaca para almacenar, paginar
  y reenviar.
- El contenido sellado sólo se entrega a conexiones que anunciaron `enc1` **y** que pertenecen al dispositivo
  destinatario, ya sea por coincidencia en `prompt.open.sealedViews[].deviceId` (proyectando su
  `PromptSealedView` específica) o por `prompt.open.sealedFor`; a las demás (incluidas respuestas de
  `GET /v1/prompts`, `app.welcome.openPrompts` y `prompt.opened`) se les manda la forma sin contenido
  (`redacted: true`, sin `tool`, `placeholder`, `sealedFor`, `sealedViews` ni `push`), nunca datos cifrados
  que no pueden abrir. `sealedViews` y `push` se eliminan siempre antes de enviar a las apps. Sin
  `sealedViews` ni `sealedFor`, el contenido sellado no se difunde por WS y viaja únicamente en el push de
  cada dispositivo. En `prompt.resolved`, una respuesta con `SealedText` sólo se entrega a conexiones `enc1`
  de `byDeviceId` (el resto recibe `answer: null`).
- La redacción configurada (`agent.redacted === 1`) gana siempre sobre el contenido sellado en todas las superficies
  (`push`, `prompt.opened`, `app.welcome.openPrompts`, `GET /v1/prompts` y `prompt.resolved`).

## 12. Pendiente de decidir en implementación (no bloquea el contrato)

- Si el histórico guardado en claro antes de `enc1` se migra a sellado o se deja como legado marcado.
- Histórico para un dispositivo recién emparejado: sólo puede leer lo que la máquina le vuelva a sellar.
  Con la PC apagada, ese dispositivo no verá el histórico antiguo que el relay todavía guarda (§13).
- Si `machine.key` se guarda en Keystore/DPAPI por plataforma o siempre en fichero `600`.

## 13. Funcionalidad: qué se conserva y qué se pierde

Compromiso explícito de esta enmienda: **no se recorta producto**. Se mueve el cálculo de sitio.

| Función | Estado con `enc1` | Quién la ejecuta |
|---|---|---|
| Notificación con título, agente y opciones | Se conserva | La máquina sella; el servicio de notificaciones del móvil descifra |
| Preview en la lista de agentes | Se conserva | La máquina sella; la app abre |
| Historial de conversación | Se conserva | La máquina guarda y sella |
| Mensajes del mesh y conversaciones | Se conserva | Se sellan como cualquier contenido |
| Adjuntos con nombre, tipo y vista previa | Se conserva | Cifrado por bloques con `file_key` sellada |
| Búsqueda local en la app | Se conserva | La app busca sobre lo que descifra |
| Historial en un dispositivo **nuevo** con la PC **apagada** | **Se pierde** | Sólo lo puede re-sellar la PC |
| Deduplicación de adjuntos por hash de contenido | **Se pierde** | El relay sólo ve hashes de ciphertext |
| Búsqueda o análisis del lado del relay | **Se pierde** | Ya no existe hoy, salvo los previews (§10) |

Las tres pérdidas son consecuencias directas de que el relay deje de leer, y ninguna recorta la app: la
primera se resuelve emparejando el dispositivo nuevo con la PC encendida, y las otras dos no tienen hoy
consumidor en el producto.
