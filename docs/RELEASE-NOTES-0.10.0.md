# Release Notes — Rp-relay v0.10.0

## Highlights

### Protocolo v2: cifrado de extremo a extremo (`enc1`)
- **Qué pasa a ser opaco**: el contenido del prompt (`title`, `message` y las etiquetas de las opciones) y el cuerpo del push se sellan para un dispositivo concreto con una clave derivada del par (máquina ⇄ dispositivo). El relay los transporta como texto opaco, sin interpretarlos, y sólo los entrega a conexiones que anunciaron `enc1`.
- **Aditivo y retrocompatible**: los campos pasan a `string | sealed`. Un plugin o una app v1 que no anuncia `enc1` sigue enviando y recibiendo texto en claro exactamente como antes; una máquina que no conoce la clave de un dispositivo cae al push en claro de siempre.
- **Enrutado por dispositivo, en palabras llanas**: tu teléfono recibe el contenido de un prompt si y sólo si (1) la máquina lo selló para **ese** dispositivo declarándolo en `prompt.open.sealedFor` y (2) tu app anunció la capacidad `enc1`. Si falta cualquiera de las dos, la app recibe el prompt **sin contenido** (`redacted: true`, sólo la etiqueta del agente) y el texto viaja únicamente en el push de ese dispositivo. Otra conexión `enc1` del mismo usuario, o de otro dispositivo, no recibe el contenido aunque también sea `enc1`: la clave es del par máquina ⇄ dispositivo.
- **La máquina debe declarar `sealedFor`** para que el contenido sellado llegue por el canal websocket. Sin ese campo nada se rompe, pero el contenido sellado no se difunde y sólo llega por el push del dispositivo destinatario.
- **La redacción gana siempre**: si el agente está marcado como redactado, ni el push ni `prompt.opened` llevan contenido, esté sellado o no, y las opciones se vacían. Actualizar el relay no puede aflojar una preferencia de privacidad ya configurada.
- **Directorio de claves públicas**: `machines.update` y `GET /v1/machines` publican `pubkey`; el emparejamiento acepta `pubkey` opcional en `POST /v1/pair/machine` y `/v1/pair/device`. Sólo se almacena la mitad pública.
- **Push sellado por dispositivo**: el `push.notify` del prompt lleva el cuerpo sellado del dispositivo cuando la máquina lo adjuntó, sin cambiar el reparto por dispositivo que ya existía.
- **Qué sigue en claro, y hay que decirlo**: el relay todavía calcula `lastMessagePreview` de la lista de agentes, sigue guardando el texto de las comunicaciones en el `lastPreview` del mesh y sigue persistiendo el payload completo de cada evento. El sellado de esos caminos (`agent.event`, `prompt.settled.preview`, `agent.snapshot[].lastPreview`, textos del mesh) está documentado en `PROTOCOLO-V2.md` como pendiente, no implementado.

### Perfil embebible de host único
- `profile: "single-host"` arranca el relay sin token de admin automático, sin backups programados, sin watchdog de systemd y sin renovación ACME, para incrustarlo en un host que ya los gestiona.

### CLI
- `rp-relay pair --json` devuelve `{ code, uri, relayUrl, expiresAt }` en un objeto legible por máquina (sin claves ni QR), y `rp-relay qr` renderiza cualquier carga útil como QR en terminal.

## Compatibilidad y Requisitos

- **Esta es una promesa dura de compatibilidad: el relay 0.10.0 habla protocolo v2 y acepta v1.** El sobre en el cable se queda en `v: 1` (`WIRE_VERSION`); lo que distingue a v2 es la capacidad `enc1` que cada par anuncia en su `hello`, no un número distinto en cada frame. `test/protocol-v1-compat.test.ts` envía un `hello` con `v: 1` por `/ws/agent` y `/ws/app`, exige el `welcome`, comprueba que su `v` recibido es `1` y que la conexión no se cierra. Ninguna app o plugin ya emparejado queda fuera por actualizar el relay.
- **App y plugin v1 siguen funcionando**; para aprovechar `enc1` necesitan anunciar la capacidad `enc1` en su `hello` (cada repo lo entrega en su propio release). El relay no fuerza la actualización ni rechaza un peer v1.
- **Esquema**: la migración nueva es `0010_pubkeys.sql` y se aplica sobre instalaciones ya existentes en el esquema 9; `test/migration-0010.test.ts` cubre la base en v9 y la base vacía de 0 a 10.
- **Node >= 22**.

## Upgrade

```bash
# imagen de contenedor
docker pull ghcr.io/j3pf/rp-relay:0.10.0

# instalador nativo (usa el tarball adjunto a este release)
sudo ./deploy/install.sh --public-url https://relay.midominio.com

# o explícito
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.10.0/j3pf-rp-relay-0.10.0.tgz
sudo systemctl restart rp-relay
```

El cierre ordenado avisa a los agentes conectados y reconectan solos; las conexiones v1 no necesitan reintentar nada distinto.
