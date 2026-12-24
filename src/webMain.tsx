/**
 * Web host entry (only used by the `web` Vite target / dist-web build).
 * It never imports App, storage.ts or any Electron module.
 */
import { createRoot } from 'react-dom/client';
import { WebShell } from './components/web/WebShell';
import { webAdapter } from './components/web/webApi';

// Expose the Web host adapter for shared desktop services (settings/profile/knowledge-lifecycle
// hydration) without pulling their DOM storage fallbacks into this entry.
(globalThis as unknown as { __loginoteHostAdapter?: typeof webAdapter }).__loginoteHostAdapter = webAdapter;
// Host flag for shared desktop components (SettingsModal hides local-only sections in the Web build).
(globalThis as unknown as { __loginoteWebHost?: boolean }).__loginoteWebHost = true;

createRoot(document.getElementById('root')!).render(<WebShell />);
