import { createWebApiClient, type WebApiClient } from '../../host/web/http';
import { createWebHostAdapter } from '../../host/web/adapter';
import type { HostAdapter } from '../../host/types';

/** One shared Web adapter/client instance for the Web-only shell. */
export const webApiClient: WebApiClient = createWebApiClient();

let invalidSessionListener: ((message?: string) => void) | undefined;
export function onWebSessionInvalid(listener: (message?: string) => void): void { invalidSessionListener = listener; }

export const webAdapter: HostAdapter = createWebHostAdapter(webApiClient, {
  onSessionInvalid: message => { invalidSessionListener?.(message); },
});

/** Maps API/client errors to concise Chinese user-facing messages. */
export function describeAuthError(error: unknown): { message: string; retryAfterSeconds?: number } {
  const candidate = error as { code?: string; status?: number; message?: string; retryAfterSeconds?: number; details?: { issues?: Array<{ path?: string; message?: string }> } };
  switch (candidate?.code) {
    case 'authentication_failed': return { message: '邮箱或密码不正确。' };
    case 'account_disabled': return { message: '账号已停用，请联系管理员。' };
    case 'activation_invalid': return { message: '激活码无效、已过期或已使用，请联系管理员获取新的激活码。' };
    case 'rate_limited': {
      const seconds = candidate.retryAfterSeconds ?? 60;
      return { message: `尝试过于频繁，请在 ${seconds} 秒后重试。`, retryAfterSeconds: seconds };
    }
    case 'validation_failed': {
      const issue = candidate.details?.issues?.[0];
      return { message: issue?.message ? `${issue.message}` : '提交的数据未通过校验。' };
    }
    case 'origin_forbidden': return { message: '当前页面地址与服务器配置不一致，请通过正确地址访问。' };
    case 'network_error': return { message: '无法连接服务器，请检查网络后重试。' };
    case 'request_timeout': return { message: '请求超时，请稍后重试。' };
    default: return { message: candidate?.message || '操作失败，请稍后重试。' };
  }
}

export function isNetworkFailure(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  const status = (error as { status?: number })?.status;
  return code === 'network_error' || code === 'request_timeout' || status === 0 || status === 502 || status === 503;
}
