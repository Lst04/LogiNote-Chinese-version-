-- 007_retrieval.sql
-- Phase 6: retrieval & vector index — document/note chunks with pgvector embeddings
-- (384-dim multilingual MiniLM), pg_trgm keyword support and model/version/source metadata.
-- (Numbered 007 because 006 was taken by Phase 5's 006_documents.sql.)

CREATE TABLE document_chunks (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  document_id text NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  text_content text NOT NULL,
  section_path text NOT NULL DEFAULT '',
  locator jsonb NOT NULL,
  embedding vector(384) NOT NULL,
  embedding_model text NOT NULL CHECK (length(embedding_model) BETWEEN 1 AND 200),
  embedding_version text NOT NULL CHECK (length(embedding_version) BETWEEN 1 AND 100),
  embedding_dim integer NOT NULL CHECK (embedding_dim = 384),
  source_version text NOT NULL CHECK (length(source_version) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, document_id, source_version, chunk_index),
  FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX document_chunks_workspace_doc_idx ON document_chunks (workspace_id, document_id, source_version);
CREATE INDEX document_chunks_embedding_hnsw_idx ON document_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX document_chunks_text_trgm_idx ON document_chunks USING gin (text_content gin_trgm_ops);

CREATE TABLE note_chunks (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  note_id text NOT NULL,
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  text_content text NOT NULL,
  section_path text NOT NULL DEFAULT '',
  locator jsonb NOT NULL,
  embedding vector(384) NOT NULL,
  embedding_model text NOT NULL CHECK (length(embedding_model) BETWEEN 1 AND 200),
  embedding_version text NOT NULL CHECK (length(embedding_version) BETWEEN 1 AND 100),
  embedding_dim integer NOT NULL CHECK (embedding_dim = 384),
  source_version text NOT NULL CHECK (length(source_version) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, note_id, source_version, chunk_index),
  FOREIGN KEY (workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX note_chunks_workspace_note_idx ON note_chunks (workspace_id, note_id, source_version);
CREATE INDEX note_chunks_embedding_hnsw_idx ON note_chunks USING hnsw (embedding vector_cosine_ops);
CREATE INDEX note_chunks_text_trgm_idx ON note_chunks USING gin (text_content gin_trgm_ops);
