-- 010_import.sql
-- Phase 9: desktop-directory import run ledger (idempotency by source fingerprint + workspace + mode)
-- and an append-only artifact provenance column for imported original files.
-- (Planned as 009_import.sql; 009 is Phase 8's 009_learning.sql, so numbering shifted.)

CREATE TABLE import_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_fingerprint text NOT NULL CHECK (length(source_fingerprint) BETWEEN 1 AND 128),
  mode text NOT NULL CHECK (mode IN ('dry-run','add','replace')),
  status text NOT NULL CHECK (status IN ('running','succeeded','failed','cancelled')),
  report jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(report) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX import_runs_workspace_fingerprint_idx ON import_runs (workspace_id, source_fingerprint, mode);
CREATE INDEX import_runs_workspace_created_idx ON import_runs (workspace_id, created_at DESC);

-- Extend-only provenance for imported artifacts (source file label relative to the import root).
ALTER TABLE generated_artifacts ADD COLUMN source_label text CHECK (source_label IS NULL OR length(source_label) <= 500);
