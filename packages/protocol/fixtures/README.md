# Fixtures de contrato

Cada archivo es un **sobre completo** (PROTOCOLO §2). El nombre indica canal, tipo y validez:

```
<canal>__<t>__<etiqueta>.valid.json     debe validar
<canal>__<t>__<etiqueta>.invalid.json   debe ser rechazado
```

Canales: `up` (plugin → relay), `down` (relay → plugin), `appUp` (app → relay), `appDown` (relay → app),
`hostUp` (rp-host → relay), `hostDown` (relay → rp-host) y `envelope` (sólo el sobre, sin cuerpo).

`push-vector.json` es el vector de prueba del cifrado de push (AES‑256‑GCM, AAD `rp1`): la app debe descifrar
`ciphertext` (base64 de `cifrado || tag de 16 B`) con `key` y `nonce` y obtener `plaintext`.

`e2e-vector.json` es el vector determinista del cifrado E2E `enc1` (ECDH P-256 + HKDF-SHA256 + AES‑256‑GCM, PROTOCOLO-V2):
los tres repos pueden verificar `keyId`, `aadB64Url` y descifrado de `sealed` para obtener `plaintext`.

`mesh-conversation-response.json` y `mesh-agent-comms-response.json` validan los contratos de respuesta HTTP del Agent Mesh (`MeshConversationRes` y `AgentCommsRes`).

Los tres repos (`rp-relay`, `rp-plugin`, `rp-app`) ejecutan estos fixtures en sus tests de contrato.
