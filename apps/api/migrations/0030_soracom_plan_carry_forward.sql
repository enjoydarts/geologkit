ALTER TABLE soracom_line_plans ADD COLUMN carry_forward INTEGER NOT NULL DEFAULT 0 CHECK(carry_forward IN (0,1));
ALTER TABLE soracom_line_plans ADD COLUMN carried_from_month TEXT;
