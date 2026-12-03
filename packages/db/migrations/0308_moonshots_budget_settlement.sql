-- Existing unsettled and pre-upgrade calls keep their full reserve. Do not
-- reconstruct charges from an evictable cache or assume a missing call was free.
ALTER TABLE moonshots_model_admission
  ADD COLUMN settlement_day date,
  ADD COLUMN released_micros bigint NOT NULL DEFAULT 0,
  ADD COLUMN pending_refs text[] NOT NULL DEFAULT '{}';
