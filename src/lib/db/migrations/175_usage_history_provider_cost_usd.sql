-- 175_usage_history_provider_cost_usd.sql
-- Persist provider-reported exact USD costs (e.g. xAI cost_in_usd_ticks) on usage_history
-- so read-time list-price valuation honors exact upstream costs without re-pricing tokens.
-- Idempotent: the migration runner treats an already-present column as applied.
ALTER TABLE usage_history ADD COLUMN provider_cost_usd REAL CHECK(provider_cost_usd >= 0);
