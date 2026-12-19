ALTER TABLE devices ADD COLUMN token_rotated_at_ms INTEGER;
ALTER TABLE devices ADD COLUMN previous_token_expires_at_ms INTEGER;

CREATE TABLE device_tokens (
  token_hash TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER
);

INSERT INTO device_tokens(token_hash,device_id,created_at_ms)
SELECT token_hash,id,created_at_ms FROM devices;

CREATE TRIGGER device_tokens_provision AFTER INSERT ON devices
BEGIN
  INSERT INTO device_tokens(token_hash,device_id,created_at_ms)
  VALUES (NEW.token_hash,NEW.id,NEW.created_at_ms);
END;

CREATE TRIGGER device_tokens_rotate AFTER UPDATE OF token_hash ON devices
WHEN NEW.token_hash != OLD.token_hash
BEGIN
  UPDATE device_tokens SET expires_at_ms=NEW.previous_token_expires_at_ms
  WHERE token_hash=OLD.token_hash AND device_id=OLD.id;
  INSERT INTO device_tokens(token_hash,device_id,created_at_ms)
  VALUES (NEW.token_hash,NEW.id,NEW.token_rotated_at_ms);
  INSERT INTO audit_events(id,owner_id,device_id,action,created_at_ms)
  VALUES (lower(hex(randomblob(16))),NEW.owner_id,NEW.id,'device_token_rotated',NEW.token_rotated_at_ms);
END;
