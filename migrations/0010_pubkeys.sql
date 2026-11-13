-- Public keys for end-to-end content encryption (PROTOCOLO-V2 §1).
-- Only public halves are stored; private keys never leave the device or the machine.
ALTER TABLE machines ADD COLUMN pubkey TEXT;
ALTER TABLE devices ADD COLUMN pubkey TEXT;
