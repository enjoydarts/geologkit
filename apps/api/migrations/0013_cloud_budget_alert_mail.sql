-- One transactional budget alert per owner/org/billing-period/meter/threshold.
-- Recipient, email body, credentials and provider error payloads are not stored.
CREATE TABLE nrf_cloud_budget_email_notifications (
  owner_id TEXT NOT NULL REFERENCES owners(id),
  org_scope TEXT NOT NULL CHECK(length(org_scope) BETWEEN 1 AND 200),
  period_start_ms INTEGER NOT NULL,
  period_end_ms INTEGER NOT NULL CHECK(period_end_ms > period_start_ms),
  meter_key TEXT NOT NULL CHECK(length(meter_key) BETWEEN 1 AND 64),
  threshold_pct INTEGER NOT NULL CHECK(threshold_pct IN (50,80,95,100)),
  notification_kind TEXT NOT NULL CHECK(notification_kind IN ('budget','count')),
  amount_micro_usd INTEGER CHECK(amount_micro_usd IS NULL OR amount_micro_usd >= 0),
  budget_micro_usd INTEGER CHECK(budget_micro_usd IS NULL OR budget_micro_usd > 0),
  usage_count INTEGER CHECK(usage_count IS NULL OR usage_count >= 0),
  usage_cap INTEGER CHECK(usage_cap IS NULL OR usage_cap > 0),
  usage_unit TEXT CHECK(usage_unit IS NULL OR usage_unit IN ('requests','devices','messages','traces','MB','reboots')),
  status TEXT NOT NULL CHECK(status IN ('claimed','sent','failed','uncertain')),
  provider_message_id TEXT,
  claimed_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY(owner_id,org_scope,period_start_ms,period_end_ms,meter_key,threshold_pct),
  CHECK(
    (notification_kind='budget' AND amount_micro_usd IS NOT NULL AND budget_micro_usd IS NOT NULL
      AND usage_count IS NULL AND usage_cap IS NULL AND usage_unit IS NULL)
    OR
    (notification_kind='count' AND amount_micro_usd IS NULL AND budget_micro_usd IS NULL
      AND usage_count IS NOT NULL AND usage_cap IS NOT NULL AND usage_unit IS NOT NULL)
  ),
  CHECK(status <> 'sent' OR provider_message_id IS NOT NULL)
);

CREATE INDEX nrf_cloud_budget_email_status
  ON nrf_cloud_budget_email_notifications(status,updated_at_ms);
