-- Grants a requesting mobile device read access to a blob exported by an authorized rp-host machine.
CREATE TABLE IF NOT EXISTS blob_device_grants (
  blob_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (blob_id, device_id),
  FOREIGN KEY (blob_id) REFERENCES blobs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS blob_device_grants_device ON blob_device_grants(device_id);
