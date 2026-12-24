-- 004_ai_usage.sql
-- Phase 4: per-user LLM usage ledger (one row per upstream provider call) for monthly token quota and auditing.

CREATE TABLE llm_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id text NOT NULL CHECK (length(workflow_id) BETWEEN 1 AND 120),
  provider_id text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 80),
  model text NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  request_id uuid NOT NULL,
  call_index integer NOT NULL DEFAULT 0 CHECK (call_index >= 0),
  idempotency_key text,
  input_tokens integer NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens integer NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  status text NOT NULL CHECK (status IN ('reserved','succeeded','failed','cancelled')),
  latency_ms integer CHECK (latency_ms IS NULL OR latency_ms >= 0),
  error_code text,
  estimated boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (user_id, request_id, call_index)
);
CREATE INDEX llm_usage_user_created_idx ON llm_usage (user_id, created_at);
CREATE INDEX llm_usage_workspace_created_idx ON llm_usage (workspace_id, created_at);

-- Open the llm_preference user-state kind (whitelisted default model preference; no provider keys/base URLs).
ALTER TABLE user_settings DROP CONSTRAINT IF EXISTS user_settings_kind_check;
ALTER TABLE user_settings ADD CONSTRAINT user_settings_kind_check CHECK (kind IN ('settings','profile','knowledge_lifecycle','llm_preference'));
