-- Operational metadata on the single budget row, replaced each pass.
ALTER TABLE moonshots_model_admission ADD COLUMN pass_stories text[] NOT NULL DEFAULT '{}';
