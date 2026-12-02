-- Migration 172: Add request_units column to usage_history (Issue #53)
-- One row is written per HTTP call, but Google AI Studio meters batched embeddings
-- (:batchEmbedContents) per input item for both RPM and RPD. request_units stores the
-- item count so self-tracked quota windows sum units instead of counting rows.
-- Backward compatible: existing and non-batched rows default to 1.
ALTER TABLE usage_history ADD COLUMN request_units INTEGER DEFAULT 1;
