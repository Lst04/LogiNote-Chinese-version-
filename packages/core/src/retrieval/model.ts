/**
 * Retrieval embedding model contract shared by Web (server/worker) and the
 * desktop-compatible chunking mirror. The dimension is fixed by the current
 * multilingual MiniLM model; changing it requires a new migration + rebuild
 * (Phase 6 plan §3).
 */
export const EMBEDDING_MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
/** Model asset revision recorded with every chunk for rebuild/query filtering. */
export const EMBEDDING_VERSION = 'miniLM-L12-v2-2024';
export const EMBEDDING_DIM = 384;

/** Chunking contract version (same semantics as the desktop body index). */
export const DOCUMENT_SEMANTIC_CHUNKING_VERSION = 4;
export const EMBEDDING_VIEW_TOKEN_BUDGET = 96;
