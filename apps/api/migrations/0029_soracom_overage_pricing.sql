ALTER TABLE soracom_line_plans ADD COLUMN overage_unit_mb REAL CHECK(overage_unit_mb IS NULL OR overage_unit_mb>0);
ALTER TABLE soracom_line_plans ADD COLUMN overage_unit_fee_jpy REAL CHECK(overage_unit_fee_jpy IS NULL OR overage_unit_fee_jpy>=0);
