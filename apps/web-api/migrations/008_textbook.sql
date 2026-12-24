-- 008_textbook.sql
-- Phase 7: worker-published embedding health (server-truthful reindex/search gating) and
-- artifact query indexes for textbook/progressive reads. (Numbered 008: 007 is taken by
-- Phase 6's 007_retrieval.sql; the phase plan proposed 007_textbook.sql.)

-- Worker publishes its embedding/model health every heartbeat; the API (no ONNX deps or
-- models volume) gates reindex/search on this row. Missing or stale rows count as unavailable.
CREATE TABLE worker_status (
  id text PRIMARY KEY,
  embedding_model text NOT NULL,
  embedding_version text NOT NULL,
  embedding_dim integer NOT NULL CHECK (embedding_dim = 384),
  embedder text NOT NULL CHECK (embedder IN ('onnx','fake')),
  available boolean NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);

-- Phase 7 artifact reads are note-scoped (textbook / progressive artifacts).
CREATE INDEX generated_artifacts_workspace_kind_note_idx ON generated_artifacts (workspace_id, kind, note_id) WHERE note_id IS NOT NULL;
