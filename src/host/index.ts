export { HOST_TARGET, isWebHost, isElectronHost, type HostTarget } from './target';
export {
  ELECTRON_CAPABILITIES,
  WEB_CAPABILITIES,
  WEB_HIDDEN_CAPABILITIES,
  enabledCapabilities,
  isCapabilityEnabled,
  type Capability,
} from './capabilities';
export type {
  HostAdapter, PlatformStatus, SessionState, SessionUser, SessionWorkspace, UserRole, UserStatus,
  AdminUserSummary, CreatedUserResult, IssuedActivationCode, UserStateRecord, AuthAdapter, UserStateAdapter,
  VaultAdapter, VaultDeltaInput, VaultAppliedDelta, VaultPersonalPatch, VaultReadingUpdate,
  VaultImportPreview, VaultImportRestoreResult, NoteConflict,
  PublicLlmConfig, AiStreamChunk, AiUsageSummary, AiWorkflowResult, AiWorkflowOptions, LlmAdapter,
  HostDocumentStatus, HostDocumentDto, HostJobView, DocumentsAdapter, HostArtifactDto, TextbookJobInput, TextbookJobResult, TextbookAdapter,
  RetrievalScope, RetrievalSearchItem, RetrievalSearchResult, DocumentStructure, DocumentStructureBlock, DocumentIndexStatus,
  LearningEpisodeInput, LearningEventInput, ReviewRecordInput, AppendResult, ReviewAppendResult, LearningAdapter,
  CognitionChange, CognitionPreview, CognitionState, CognitionConfirmInput, CognitionConfirmResult, CognitionAdapter,
  ProfileReadModel, MasteryReadModel, MasteryNoteRow,
} from './types';
export { createWebApiClient, ApiClientError, type WebApiClient, type WebApiClientOptions } from './web/http';
export { createWebHostAdapter } from './web/adapter';
export { createWebVaultAdapter } from './web/vault';
export { createWebLlmAdapter } from './web/llm';
export { createWebDocumentsAdapter } from './web/documents';
export { createWebTextbookAdapter } from './web/textbook';
export { createWebLearningAdapter } from './web/learning';
export { createWebCognitionAdapter } from './web/cognition';
