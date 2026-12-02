# Release Notes — Rp-relay v0.9.0

## Highlights

### Integración con Superlogical Rex y Puertos de Desarrollo
- **Backend `rex` en `@j3pf/rp-protocol`**: Los esquemas del protocolo (`host.spawn`, `host.kill`, `host.hello`) y los fixtures de contrato ahora reconocen el backend `rex`.
- **Puertos de servidores locales (`devPorts`)**: `AgentSummary` incluye el campo opcional `devPorts` proveniente del estado `rp:ports` publicado por los puentes de terminal, permitiendo a la app móvil mostrar y abrir puertos de desarrollo activos.

### Exportación Segura de Archivos PC → Móvil (`host.file_export`)
- **Contrato RPC y blobs dedicados**: Se añade `host.file_export` / `host.file_export.result` junto con carga de blobs autenticada para hosts (`POST /v1/hosts/blobs`) y permisos por dispositivo mediante `blob_device_grants`.
- **Integridad canónica**: El relay valida y fija `sha256`, `size`, `mime` y `filename` directamente desde el blob almacenado al reenviar `host.file_export.result`, impidiendo metadatos falsificados o inconsistentes.

## Upgrade

```bash
# imagen de contenedor
docker pull ghcr.io/j3pf/rp-relay:0.9.0

# instalador nativo (usa el tarball adjunto a este release)
sudo ./deploy/install.sh --public-url https://relay.midominio.com

# o explícito
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.9.0/j3pf-rp-relay-0.9.0.tgz
sudo systemctl restart rp-relay
```

## Compatibilidad y Requisitos

- **Rp-app >= 0.10.0** recomendado para aprovechar soporte de backend `rex`, chips de puertos de desarrollo, exportación de archivos PC → móvil, galería 2×2 y resaltado en buscador.
- **Rp-plugin >= 0.6.0** recomendado para backend `rex`, detección de puertos `rp:ports`, exportación segura de archivos y soporte de `gentle-pi 5.x`.
