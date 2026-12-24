-- 009_learning.sql
-- Phase 8: append-only learning events (episodes / learning events / review records),
-- cognition aggregate (items + relations with optimistic revisions), and read-model indexes.
-- (Deviation from the plan's 008_learning.sql: 008 is already Phase 7's 008_textbook.sql.)

-- Append-only by application policy (no UPDATE/DELETE statements outside importers).
CREATE TABLE learning_episodes (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  episode_type text NOT NULL CHECK (length(episode_type) BETWEEN 1 AND 120),
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX learning_episodes_workspace_user_time_idx ON learning_episodes (workspace_id, user_id, occurred_at DESC);

CREATE TABLE review_records (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note_id text,
  review_kind text NOT NULL CHECK (length(review_kind) BETWEEN 1 AND 120),
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX review_records_workspace_note_time_idx ON review_records (workspace_id, note_id, occurred_at DESC);
CREATE INDEX review_records_workspace_user_time_idx ON review_records (workspace_id, user_id, occurred_at DESC);

CREATE TABLE learning_events (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 120),
  occurred_at timestamptz NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX learning_events_workspace_user_kind_time_idx ON learning_events (workspace_id, user_id, kind, occurred_at DESC);

CREATE TABLE cognition_items (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX cognition_items_workspace_live_idx ON cognition_items (workspace_id, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE cognition_relations (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 300),
  target_id text NOT NULL CHECK (length(target_id) BETWEEN 1 AND 300),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX cognition_relations_workspace_source_idx ON cognition_relations (workspace_id, source_id) WHERE deleted_at IS NULL;
CREATE INDEX cognition_relations_workspace_target_idx ON cognition_relations (workspace_id, target_id) WHERE deleted_at IS NULL;
CREATE INDEX cognition_relations_workspace_live_idx ON cognition_relations (workspace_id, updated_at DESC) WHERE deleted_at IS NULL;

-- Phase 8 opens the learning user-state aggregate kinds (desktop style-*.json / wordcloud files).
ALTER TABLE user_settings DROP CONSTRAINT IF EXISTS user_settings_kind_check;
ALTER TABLE user_settings ADD CONSTRAINT user_settings_kind_check
  CHECK (kind IN ('settings','profile','knowledge_lifecycle','llm_preference','resource_state','style_raw','style_snapshot','style_trend','wordcloud'));
