import { describeConfigFailure, readConfig } from './config.js';
import { createDatabase } from './db.js';
import { createApp } from './http.js';
import { stdoutJsonLogger } from './log.js';
import { LocalBlobStore } from './storage/blobStore.js';

class StorageStartupError extends Error {}

async function main() {
  const config = readConfig();
  const db = createDatabase(config.databaseUrl, () => stdoutJsonLogger({ event: 'database_connection_error' }));
  const storage = new LocalBlobStore(config.filesDir);
  // Probe the files volume at startup so an unusable mount fails fast with a safe
  // JSON error instead of surfacing later as unhandled rejections or 503 loops.
  if (!(await storage.writable())) {
    await db.close().catch(() => undefined);
    throw new StorageStartupError();
  }
  const app = createApp({ config, db, storage, log: entry => stdoutJsonLogger({ event: 'http_request', ...entry }) });
  let stopping = false;
  const stop = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    stdoutJsonLogger({ event: 'shutdown_requested', signal });
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    try {
      await app.close();
      await db.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.once('SIGINT', () => { void stop('SIGINT'); });
  process.once('SIGTERM', () => { void stop('SIGTERM'); });
  await app.listen({ host: config.host, port: config.port });
  stdoutJsonLogger({ event: 'api_ready', port: config.port, host: config.host });
}

main().catch((error: unknown) => {
  const message = error instanceof Error && error.name === 'ConfigError'
    ? describeConfigFailure(error)
    : error instanceof StorageStartupError
      ? '服务启动失败：文件存储卷不可写，请检查 LOGINOTE_FILES_DIR 与卷权限。'
      : '服务启动失败：请检查配置与数据库连接。';
  stdoutJsonLogger({ event: 'api_start_failed', message });
  process.exitCode = 1;
});
