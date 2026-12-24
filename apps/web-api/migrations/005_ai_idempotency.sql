-- 005_ai_idempotency.sql
-- Phase 4 hardening: atomic AI stream idempotency claims and quota reservations.
--
-- idempotency_results gains updated_at so a pending AI stream claim can be
-- reclaimed when the owning instance crashed (stale pending rows only).
ALTER TABLE idempotency_results ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

-- Per-request quota reservation held only while a workflow stream is running.
-- Pre-flight checks sum current-month llm_usage tokens plus held reservations
-- under the per-user quota advisory lock, so concurrent requests cannot both
-- pass the monthly limit. Rows are deleted on completion/failure/cancel.
CREATE TABLE llm_quota_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  reserved_tokens integer NOT NULL CHECK (reserved_tokens > 0),
  status text NOT NULL DEFAULT 'held' CHECK (status IN ('held')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_id)
);
CREATE INDEX llm_quota_reservations_user_idx ON llm_quota_reservations (user_id, status, created_at);
