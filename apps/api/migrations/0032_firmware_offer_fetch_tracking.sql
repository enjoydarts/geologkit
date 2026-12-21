ALTER TABLE firmware_device_offers ADD COLUMN last_fetched_at_ms INTEGER;
ALTER TABLE firmware_device_offers ADD COLUMN offer_generation TEXT NOT NULL DEFAULT '';
