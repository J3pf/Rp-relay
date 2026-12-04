# Release Notes — Rp-relay v0.11.0

## Qué es esta versión

`v0.11.0` publica el trabajo de **control remoto** que ya estaba en `main` después de
`v0.10.0`: RPCs de host, túnel de preview y sus correcciones. Es un salto **minor**
porque el protocolo crece de forma **aditiva**.

> **Autoría.** Este trabajo lo escribió la línea `feat/remote-control-suite` /
> `feat/remote-control-polish`, no quien prepara este release. Se documenta como suyo.
> El protocolo v2 (`enc1`, contenido sellado) es de 0.10.0 y aquí sólo viaja como base:
> este release no se lo atribuye.

## Lo que trae

### RPCs de host (aditivos)

| Método | Para qué |
| --- | --- |
| `host.files.list` | Listar un directorio del host emparejado |
| `host.file.read` | Leer un archivo, con `maxBytes` acotado a **128 KiB** por petición |
| `host.term.snapshot` | Estado de una terminal; acepta `ifNoneMatch` y responde `etag`/`unchanged` |
| `host.term.input` | Enviar entrada a esa terminal |
| `host.worktree.remove` | Limpiar un worktree gestionado |
| `host.spawn` | Ahora acepta un `worktree` opcional para crearlo al lanzar el agente |

El relay **enruta** estos métodos entre la sesión móvil autenticada y su host; quien los
ejecuta es el host emparejado. No se difunden a sesiones no emparejadas.

### Túnel de preview

- `host.tunnel.http.req`, `host.tunnel.http.res` y `host.tunnel.http.chunk` exponen un
  dev-server local a través del relay, con streaming por WebSocket en trozos y un tope de
  **10 MiB por respuesta**.
- Las cabeceras del dev-server ya **no** pueden sobrescribir las cabeceras de seguridad del relay.
- Con `publicUrl` de loopback el túnel emite una URL relativa y las cookies del túnel se recortan.

### Fixtures de contrato

26 fixtures nuevos en `packages/protocol/fixtures/` cubren los métodos anteriores, para que
app y plugin puedan fijar el mismo contrato.

## Compatibilidad

- **Aditivo sobre 0.10.0**: no se elimina ni se cambia ningún campo o método existente.
- El sobre sigue en `v: 1` (`WIRE_VERSION`); `enc1` sigue siendo una capacidad que cada par
  anuncia en su `hello`, no un número de frame.
- Un app o plugin que no conozca estos métodos sigue funcionando igual: el relay no los exige.
- **Node >= 22**.

## Límites de esta verificación

- **Verificado**: `npm run check` (lint + typecheck + test) en un clon frío de `09a1a28` →
  55 archivos, 647 tests, 0 fallos; y el tarball del release instalado con
  `npm install -g --prefix`, respondiendo `rp-relay --version` con la versión de la etiqueta.
- **No verificado aquí**: el túnel de preview contra un dev-server real, ni el consumo de los
  RPC nuevos desde Rp-app o Rp-plugin. Esas pruebas viven en sus repos.
- Este release **no cambia el relay de producción**: desplegarlo es una decisión aparte.

## Upgrade

```bash
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.11.0/j3pf-rp-relay-0.11.0.tgz
sudo systemctl restart rp-relay
```

O con la imagen: `ghcr.io/j3pf/rp-relay:0.11.0`.

Las migraciones se aplican al arrancar; esta versión no añade migraciones nuevas.
