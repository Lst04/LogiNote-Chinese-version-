/** Safe, user-facing document parse failure codes (raw subprocess/parser details never leave the worker). */
export type DocumentParseErrorCode = 'parse_failed' | 'parse_timeout' | 'unsupported' | 'cancelled';

export class DocumentParseError extends Error {
  constructor(public readonly code: DocumentParseErrorCode, message?: string) {
    super(message ?? '资料解析失败。');
    this.name = 'DocumentParseError';
  }
}
