-- 003_notes.sql
-- Phase 3: notes (whole-workspace read, delta write with versions/soft delete)
-- and per-user personal note state (note_user_states).

CREATE TABLE notes (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  title text NOT NULL,
  content text NOT NULL,
  note_type text NOT NULL CHECK (note_type IN ('project','knowledge')),
  parent_id text,
  -- Raw ISO strings preserved verbatim so derivedLinks baselines match clients.
  created_at text NOT NULL,
  updated_at text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  deleted_at timestamptz,
  schema_version integer NOT NULL DEFAULT 1,
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  legacy jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(legacy) = 'object'),
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX notes_workspace_deleted_idx ON notes (workspace_id, deleted_at);
CREATE INDEX notes_workspace_parent_idx ON notes (workspace_id, parent_id);
-- Portable note ids are case-insensitive across desktop platforms (Windows file names).
CREATE UNIQUE INDEX notes_workspace_lower_id_idx ON notes (workspace_id, lower(id));

CREATE TABLE note_user_states (
  workspace_id uuid NOT NULL,
  note_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(data) = 'object'),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, note_id, user_id),
  FOREIGN KEY (workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX note_user_states_workspace_user_idx ON note_user_states (workspace_id, user_id);
