CREATE TABLE nrf_cloud_shadow_cache (
  owner_id TEXT NOT NULL REFERENCES owners(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  org_slug TEXT NOT NULL CHECK(length(org_slug) BETWEEN 1 AND 128),
  project_slug TEXT NOT NULL CHECK(length(project_slug) BETWEEN 1 AND 128),
  provider_device_id TEXT NOT NULL CHECK(length(provider_device_id) BETWEEN 1 AND 128),
  state_json TEXT,
  provider_version INTEGER,
  fetched_at_ms INTEGER,
  PRIMARY KEY(owner_id,device_id),
  UNIQUE(org_slug,project_slug,provider_device_id)
);

CREATE TABLE nrf_cloud_shadow_refresh_limits (
  owner_id TEXT NOT NULL REFERENCES owners(id),
  device_id TEXT NOT NULL REFERENCES devices(id),
  last_refresh_at_ms INTEGER NOT NULL,
  PRIMARY KEY(owner_id,device_id)
);
