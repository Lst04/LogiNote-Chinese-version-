-- 006_documents.sql
-- Phase 5: documents library — content-addressed files metadata, documents
-- (partitioned by workspace), document↔project-note bindings and versioned
-- generated artifacts. (Numbered 006 because 005 was taken by Phase 4's
-- 005_ai_idempotency.sql.) Soft delete only; physical blob GC is deferred to Phase 9.

CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  mime_type text NOT NULL CHECK (length(mime_type) BETWEEN 1 AND 200),
  storage_key text NOT NULL CHECK (length(storage_key) BETWEEN 1 AND 300),
  original_filename text CHECK (original_filename IS NULL OR length(original_filename) BETWEEN 1 AND 255),
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  UNIQUE (workspace_id, sha256)
);
CREATE INDEX files_workspace_deleted_idx ON files (workspace_id, deleted_at);
CREATE INDEX files_storage_key_idx ON files (storage_key);

CREATE TABLE documents (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id text NOT NULL CHECK (length(id) BETWEEN 1 AND 300),
  file_id uuid NOT NULL REFERENCES files(id) ON DELETE RESTRICT,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  original_filename text NOT NULL CHECK (length(original_filename) BETWEEN 1 AND 255),
  file_type text NOT NULL CHECK (length(file_type) BETWEEN 1 AND 40),
  mime_type text NOT NULL CHECK (length(mime_type) BETWEEN 1 AND 200),
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  category text NOT NULL DEFAULT '' CHECK (length(category) <= 120),
  status text NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','queued','parsing','parsed','failed','cancelled')),
  error text CHECK (error IS NULL OR length(error) <= 500),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX documents_workspace_deleted_idx ON documents (workspace_id, deleted_at);
CREATE INDEX documents_workspace_status_idx ON documents (workspace_id, status);

CREATE TABLE document_note_bindings (
  workspace_id uuid NOT NULL,
  document_id text NOT NULL,
  note_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, document_id, note_id),
  FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX document_note_bindings_workspace_note_idx ON document_note_bindings (workspace_id, note_id);

CREATE TABLE generated_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (length(kind) BETWEEN 1 AND 80),
  schema_version integer NOT NULL CHECK (schema_version >= 0),
  note_id text CHECK (note_id IS NULL OR length(note_id) BETWEEN 1 AND 300),
  document_id text CHECK (document_id IS NULL OR length(document_id) BETWEEN 1 AND 300),
  source_version text CHECK (source_version IS NULL OR length(source_version) BETWEEN 1 AND 300),
  payload jsonb,
  blob_sha256 text CHECK (blob_sha256 IS NULL OR blob_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((payload IS NULL) <> (blob_sha256 IS NULL)),
  UNIQUE NULLS NOT DISTINCT (workspace_id, kind, document_id, source_version),
  FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX generated_artifacts_workspace_kind_doc_idx ON generated_artifacts (workspace_id, kind, document_id);
CREATE INDEX generated_artifacts_workspace_note_idx ON generated_artifacts (workspace_id, note_id);

-- Phase 5 opens the resource_state user-state aggregate kind.
ALTER TABLE user_settings DROP CONSTRAINT IF EXISTS user_settings_kind_check;
ALTER TABLE user_settings ADD CONSTRAINT user_settings_kind_check
  CHECK (kind IN ('settings','profile','knowledge_lifecycle','llm_preference','resource_state'));
