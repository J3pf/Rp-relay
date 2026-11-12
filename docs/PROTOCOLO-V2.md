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

## 4. Campos que pasan a `string | sealed`

Aditivo: las uniones aceptan la cadena en claro (v1) y el objeto sellado. Un cliente que no anuncia `enc1`
sigue recibiendo y enviando texto en claro.

| Mensaje | Campos |
|---|---|
| `user.message` (app → agent) | `text` |
| `prompt.open` | `title`, `message`, `options[].label` |
| `prompt.answer` / `app.prompt_answer` | texto libre (`text`) |
| `agent.event` (streaming) | `text`, `preview`, `detail` |
| `prompt.settled` | `preview` |
| `agent.snapshot[].lastPreview` | `preview` |
| `mesh.conversation` / `mesh.*` | `text` de cada mensaje de comunicación |

Metadatos que **siguen** en claro por necesidad de enrutado (y se declaran en §8): ids, tipos, `kind`,
`category`, `danger`, `agentId`, `machineId`, estados, marcas de tiempo, tamaños y `sha256` del ciphertext.

## 5. Adjuntos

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

- `agent.welcome` y cada elemento de `agents.update` ganan `caps: string[]`; valor nuevo: `"enc1"`.
- `app.welcome` gana `caps: string[]`.
- Regla de activación: un mensaje se sella **sólo si** el emisor tiene la clave pública del par, la tiene
  pinneada (§7) y el otro extremo anunció `enc1`. En cualquier otro caso se envía en claro y la UI indica
  "sin cifrado de extremo a extremo" para esa máquina.
- La negociación es por par (dispositivo, máquina), no por relay: un mismo dispositivo puede estar cifrado
  con una máquina y en claro con otra.

## 7. Directorio de claves y pinning

- `GET /v1/machines` y los elementos de `machines.update` ganan `pubkey` (público, sin autenticidad implícita).
- `POST /v1/pair/device` acepta `pubkey` opcional; `POST /v1/pair/machine` también. Sin `pubkey`, la máquina
  o el dispositivo siguen funcionando en claro (S1: nada se rompe).
- **Modo relay**: el dispositivo fija la primera clave que ve para esa máquina (TOFU) y **avisa** cuando cambia,
  bloqueando el envío sellado hasta que el usuario confirme.
- **Modo directo**: el QR trae la huella (`f`, §9). La clave recibida debe coincidir exactamente; si no
  coincide, el emparejamiento se rechaza. No hay TOFU: hay verificación obligatoria.

## 8. Modelo de amenazas

| Amenaza | Resultado |
|---|---|
| Relay o túnel comprometido / curioso | **No** lee contenido. Sí ve metadatos: quién habla con quién, tipos, horas, tamaños y número de adjuntos |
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

## 10. Push sin contenido

El relay construye hoy el cuerpo del push a partir del prompt almacenado. Con `enc1` no puede, y no debe.
Regla v2:

- El push se reduce a **metadatos sin contenido**: `kind`, `refId`, `machineName`, `agentLabel` **no** incluido,
  y un contador (`pending`).
- Al despertar, la app pide el prompt por HTTP/WS y lo descifra.
- `pushKey` y `EncryptedPush` se mantienen para compatibilidad v1 (dispositivos sin `enc1`), pero dejan de usarse
  cuando el dispositivo anuncia `enc1`.
- Coste asumido: la notificación muestra "Nueva pregunta de <máquina>" en lugar del título del prompt.

## 11. Compatibilidad

- `v` del sobre sigue en `1`; `PROTOCOL_VERSION` sube a `2` y `MIN_PROTOCOL_VERSION` se queda en `1`,
  así que un cliente v1 sigue conectando (regla de PROTOCOLO.md §3.3: versión actual y anterior).
- Todos los campos nuevos son opcionales y aditivos.
- Un cliente `enc1` que habla con un extremo sin `enc1` degrada a claro, y lo dice en la UI.
- El relay **nunca** descifra ni valida contenido sellado: lo trata como cadena opaca para almacenar, paginar
  y reenviar. Sus funciones que hoy leen texto (historial, summaries, mesh redactado, búsqueda) pasan a
  operar sobre la forma sellada sin interpretarla; el mesh en modo redactado sigue ocultando textos.

## 12. Pendiente de decidir en implementación (no bloquea el contrato)

- Si el histórico guardado en claro antes de `enc1` se migra a sellado o se deja como legado marcado.
- Si `machine.key` se guarda en Keystore/DPAPI por plataforma o siempre en fichero `600`.
