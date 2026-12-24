import type { FastifyRequest } from 'fastify';
import type { ApiConfig } from '../config.js';
import { ApiError } from '../errors.js';
import { constantTimeEqual } from './security.js';

export type UserRole = 'admin' | 'member';

export interface SessionView {
  sessionId: string;
  userId: string;
  workspaceId: string;
  workspaceName: string;
  email: string;
  displayName: string;
  role: UserRole;
  csrfToken: string;
  expiresAt: string;
}

export interface SessionDto {
  kind: 'authenticated';
  user: { id: string; email: string; displayName: string; role: UserRole };
  workspace: { id: string; name: string };
  csrfToken: string;
  expiresAt: string;
}

export const SESSION_COOKIE_SECURE = '__Host-loginote_session';
export const SESSION_COOKIE_PLAIN = 'loginote_session';

export function sessionCookieName(config: Pick<ApiConfig, 'secureCookies'>): string {
  return config.secureCookies ? SESSION_COOKIE_SECURE : SESSION_COOKIE_PLAIN;
}

export function sessionDto(view: SessionView): SessionDto {
  return {
    kind: 'authenticated',
    user: { id: view.userId, email: view.email, displayName: view.displayName, role: view.role },
    workspace: { id: view.workspaceId, name: view.workspaceName },
    csrfToken: view.csrfToken,
    expiresAt: view.expiresAt,
  };
}

/** Reads exactly one cookie value with the given name from a Cookie header. */
export function cookieValue(header: string | string[] | undefined, name: string): string | undefined {
  const raw = Array.isArray(header) ? header.join(';') : header;
  if (!raw) return undefined;
  const matches = raw.split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  if (matches.length !== 1) return undefined;
  const value = matches[0].slice(name.length + 1);
  return value.length > 0 && value.length <= 512 ? value : undefined;
}

export function formatSessionCookie(token: string, config: Pick<ApiConfig, 'secureCookies' | 'sessionTtlDays'>): string {
  const maxAge = config.sessionTtlDays * 86_400;
  return `${sessionCookieName(config)}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.secureCookies ? '; Secure' : ''}`;
}

export function clearSessionCookie(config: Pick<ApiConfig, 'secureCookies'>): string {
  return `${sessionCookieName(config)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${config.secureCookies ? '; Secure' : ''}`;
}

export function sessionTokenFromRequest(request: FastifyRequest, config: Pick<ApiConfig, 'secureCookies'>): string | undefined {
  return cookieValue(request.headers.cookie, sessionCookieName(config));
}

export function requestOriginAllowed(request: FastifyRequest, publicOrigin: string): boolean {
  const origin = request.headers.origin;
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 512) return false;
  try { return new URL(origin).origin === publicOrigin; } catch { return false; }
}

export function requireSession(view: SessionView | null | undefined): SessionView {
  if (!view) throw new ApiError(401, 'authentication_required', '请先登录。');
  return view;
}

export function requireCsrf(request: FastifyRequest, view: SessionView): void {
  const header = request.headers['x-csrf-token'];
  const value = Array.isArray(header) ? header[0] : header;
  if (!constantTimeEqual(value, view.csrfToken)) throw new ApiError(403, 'csrf_invalid', '请求验证已失效，请刷新后重试。');
}
