/**
 * Build-time host target. Vite injects `__LOGINOTE_HOST_TARGET__` (`web` for
 * `dist-web`, `electron` for the default desktop build). See docs/web-platform.
 */
export type HostTarget = 'electron' | 'web';

declare const __LOGINOTE_HOST_TARGET__: HostTarget | undefined;

export const HOST_TARGET: HostTarget =
  typeof __LOGINOTE_HOST_TARGET__ !== 'undefined' && __LOGINOTE_HOST_TARGET__ === 'web' ? 'web' : 'electron';

export const isWebHost = HOST_TARGET === 'web';
export const isElectronHost = HOST_TARGET === 'electron';
