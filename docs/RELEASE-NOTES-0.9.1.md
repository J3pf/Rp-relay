# Release Notes — Rp-relay v0.9.1

## Highlights

### Paginación *Tail-First* del Historial (`agent.subscribe.limit` + `agent.history.older`)
- **Carga inicial mucho más rápida en móvil**: `agent.subscribe` ahora admite `limit` opcional (`1..5000`). Cuando un cliente moderno lo envía, `HistoryService.build` envía solo la ventana final reciente acotada a ~180 KB (en vez de un frame único de hasta 900 KB) junto con los cursores opcionales `hasMoreOlder`, `oldestSeq` y `oldestEntryIndex`. Los clientes previos sin `limit` mantienen el comportamiento completo sin cambios.
- **Carga de mensajes antiguos bajo demanda (`agent.history.older`)**: Nuevo comando WS `agent.history.older` con respuesta `agent.history.page` que pagina hacia atrás sobre eventos SQLite (`EventsRepo.iterateBefore`) y continúa de forma transparente por las entradas del snapshot, validando `epoch`, pertenencia de máquina activa y rechazo en canal `direct`.

## Upgrade

```bash
# imagen de contenedor
docker pull ghcr.io/j3pf/rp-relay:0.9.1

# instalador nativo (usa el tarball adjunto a este release)
sudo ./deploy/install.sh --public-url https://relay.midominio.com

# o explícito
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.9.1/j3pf-rp-relay-0.9.1.tgz
sudo systemctl restart rp-relay
```

## Compatibilidad y Requisitos

- **Rp-app >= 0.10.1** recomendado para aprovechar la carga inicial *tail-first*, el indicador en vivo `"Sincronizando mensajes…"` y el scroll hacia arriba `"Cargando mensajes antiguos…"`.
- **Rp-plugin >= 0.6.0** recomendado.
