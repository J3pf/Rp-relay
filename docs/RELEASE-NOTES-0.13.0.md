# Release Notes — Rp-relay v0.13.0

## Qué es esta versión

`v0.13.0` cierra de raíz la negociación en vivo de capacidades E2E (`enc1`), añade proyección multi-dispositivo `sealedViews` para prompts sellados y endurece la autorización por destinatario en `PromptService.answer()`. Es **100 % compatible y aditiva** respecto a `v0.12.1` y no requiere migraciones de SQLite.

## Novedades y mejoras

### Negociación E2E (`enc1`) y proyección multi-dispositivo
- **Capacidades vivas por agente (`AgentHello.caps` / `AgentSummary.caps`)**: los agentes nuevos anuncian explícitamente `caps: ["enc1"]` o `caps: []` al conectarse. Cuando todos los agentes conectados de una máquina declaran explícitamente `caps: []` (`e2e: false`), `MachineSummary` deja de anunciar falsamente `caps: ["enc1"]`, evitando romper clientes ya emparejados mientras conserva el fallback legado para agentes antiguos que omiten `caps`.
- **Proyección por destinatario (`PromptOpen.sealedViews`)**: `projectPromptForViewer()` y `PromptService.onPluginOpen()` eliminan siempre `sealedViews[]` y `push[]` antes de entregar a clientes y proyectan a cada dispositivo `enc1` su propia vista sellada (`sealedFor`), redactando a terceros.
- **Error explícito `e2e_unseal_failed` en `user.message.ack`**: incorporado al esquema TypeBox y a los fixtures del protocolo para que la app muestre diagnósticos claros cuando falla el descifrado.

### Seguridad
- **Autorización por destinatario en `PromptService.answer()`**: valida que el `deviceId` que responde figure en `sealedViews` o `sealedFor` antes de mutar SQLite o reenviar al agente, rechazando respuestas no autorizadas por WS (`unauthorized`/`forbidden`) y HTTP (`403`) sin cerrar prompts activos para dispositivos confiables.

## Compatibilidad

- **Sin migraciones SQLite** (esquema en `0010_pubkeys.sql`).
- Recomendado junto con **`Rp-plugin v0.10.0`** y **`Rp-app v0.14.0`**.
- **Node >= 22**.

## Verificación

- `npm run check` (Biome lint + TypeScript `typecheck` + `tsc -b` + Vitest suite completa: 59 archivos, 702 tests, 0 fallos) + verificación dual *Judgment Day* (`APPROVED`).

## Upgrade

```bash
sudo npm i -g https://github.com/J3pf/Rp-relay/releases/download/v0.13.0/j3pf-rp-relay-0.13.0.tgz
sudo systemctl restart rp-relay
```

O con la imagen: `ghcr.io/j3pf/rp-relay:0.13.0`.
