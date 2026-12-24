/**
 * Shared API contracts (error codes, response envelopes, health DTOs).
 * Mirrors docs/web-platform/api-contracts.md without importing any runtime.
 */
export const API_PREFIX = '/api/v1' as const;

export const ERROR_CODES = {
  authenticationRequired: 'authentication_required',
  authenticationFailed: 'authentication_failed',
  originForbidden: 'origin_forbidden',
  csrfInvalid: 'csrf_invalid',
  forbidden: 'forbidden',
  notFound: 'not_found',
  invalidRequest: 'invalid_request',
  validationFailed: 'validation_failed',
  invalidJson: 'invalid_json',
  payloadTooLarge: 'payload_too_large',
  unsupportedMediaType: 'unsupported_media_type',
  idempotencyRequired: 'idempotency_required',
  idempotencyConflict: 'idempotency_conflict',
  versionConflict: 'version_conflict',
  activationInvalid: 'activation_invalid',
  accountDisabled: 'account_disabled',
  rateLimited: 'rate_limited',
  quotaExceeded: 'quota_exceeded',
  llmNotConfigured: 'llm_not_configured',
  llmUpstreamError: 'llm_upstream_error',
  jobNotFound: 'job_not_found',
  serviceUnavailable: 'service_unavailable',
  emailExists: 'email_exists',
  lastAdminProtected: 'last_admin_protected',
  invalidAccountState: 'invalid_account_state',
  importBaselineChanged: 'import_baseline_changed',
  internalError: 'internal_error',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

/** HTTP status per stable error code, following api-contracts.md §7. */
export const ERROR_CODE_STATUS: Record<ErrorCode, number> = {
  authentication_required: 401,
  authentication_failed: 401,
  origin_forbidden: 403,
  csrf_invalid: 403,
  forbidden: 403,
  not_found: 404,
  invalid_request: 400,
  validation_failed: 422,
  invalid_json: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  idempotency_required: 400,
  idempotency_conflict: 409,
  version_conflict: 409,
  activation_invalid: 400,
  account_disabled: 403,
  rate_limited: 429,
  quota_exceeded: 429,
  llm_not_configured: 503,
  llm_upstream_error: 502,
  job_not_found: 404,
  service_unavailable: 503,
  email_exists: 409,
  last_admin_protected: 400,
  invalid_account_state: 409,
  import_baseline_changed: 409,
  internal_error: 500,
};

export interface ApiErrorBody {
  code: ErrorCode | (string & {});
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
  details?: Record<string, unknown>;
}

export interface ApiSuccess<T> {
  ok: true;
  value: T;
  requestId: string;
}

export interface ApiFailure {
  ok: false;
  error: ApiErrorBody;
  requestId: string;
}

export type ApiEnvelope<T> = ApiSuccess<T> | ApiFailure;

export interface HealthAlive {
  status: 'alive';
}

export interface HealthReady {
  status: 'ready';
  migrationVersion: string;
  storage: 'writable';
}

export interface HealthUnavailable {
  status: 'unavailable';
}

export type HealthReadyValue = HealthReady;

export const HEALTH_PATHS = {
  alive: '/healthz',
  ready: '/readyz',
} as const;

export const DEFAULT_MAX_JSON_BODY_BYTES = 256 * 1024;
export const IMPORT_MAX_JSON_BODY_BYTES = 50 * 1024 * 1024;

export const DEFAULT_MAX_UPLOAD_BYTES = 209_715_200;
export const DEFAULT_WORKSPACE_QUOTA_BYTES = 5_368_709_120;
export const DEFAULT_SESSION_TTL_DAYS = 30;
export const DEFAULT_ACTIVATION_TTL_HOURS = 168;
export const MIN_SESSION_SECRET_BYTES = 32;
