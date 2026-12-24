import type { z } from 'zod';
import { ApiError } from './errors.js';

export interface Issue { path: string; message: string }

/** Parses with a strict Zod schema; schema/shape failures become 400 invalid_request with details.issues. */
export function parseSchema<T extends z.ZodTypeAny>(schema: T, input: unknown, options: { status?: number; code?: string; message?: string } = {}): z.infer<T> {
  const result = schema.safeParse(input ?? {});
  if (result.success) return result.data;
  const issues: Issue[] = result.error.issues.slice(0, 20).map(issue => ({
    path: issue.path.length ? issue.path.join('.') : 'body',
    message: issue.message,
  }));
  throw new ApiError(options.status ?? 400, options.code ?? 'invalid_request', options.message ?? '请求字段不正确。', false, undefined, { issues });
}

export function validationFailed(issues: Issue[]): ApiError {
  return new ApiError(422, 'validation_failed', '提交的数据未通过校验。', false, undefined, { issues });
}
