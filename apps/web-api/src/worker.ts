import { describeConfigFailure, readConfig } from './config.js';
import { createDatabase } from './db.js';
import { stdoutJsonLogger } from './log.js';
import { JobService } from './jobs/jobService.js';
import { LocalBlobStore } from './storage/blobStore.js';
import { registerDocumentParseWorker } from './documents/parseWorker.js';
import { createEmbeddingService, warmEmbeddingEmbedder } from './retrieval/embedding.js';
import { registerRetrievalWorkers } from './retrieval/indexWorker.js';
import { publishWorkerStatus } from './retrieval/workerStatus.js';

/**
 * Worker entrypoint: validates config, confirms DB connectivity, registers the
 * `document.parse` pg-boss consumer (restricted parsing subprocesses / ZIP
 * validation) and stays alive until signalled.
 */
async function main() {
  const config = readConfig();
  const db = createDatabase(config.databaseUrl, () => stdoutJsonLogger({ event: 'database_connection_error' }));
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let stopping = false;
  const jobs = new JobService({ connectionString: config.databaseUrl, supervise: true, log: stdoutJsonLogger });
  const blobStore = new LocalBlobStore(config.filesDir);
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    if (heartbeat) clearInterval(heartbeat);
    stdoutJsonLogger({ event: 'worker_shutdown', signal });
    try { await jobs.stop(); } catch { /* already stopped */ }
    try { await db.close(); } finally { process.exit(0); }
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
  await db.query('SELECT 1');
  // Initializes/updates the pg-boss schema (`pgboss`) and starts supervision; business consumers are registered per phase.
  await jobs.start();
  const embedding = await createEmbeddingService(config);
  // Eager warm-up reports corrupt/missing runtime files at startup (no network access).
  const warmed = await warmEmbeddingEmbedder(config, embedding);
  if (!warmed.available) embedding.status = warmed;
  await registerDocumentParseWorker({ db, blobStore, jobs, config, log: stdoutJsonLogger });
  await registerRetrievalWorkers({ db, blobStore, jobs, config, embedding, log: stdoutJsonLogger });
  stdoutJsonLogger({
    event: 'worker_ready', heartbeats: true, jobs: 'pgboss', parseConcurrency: config.parseConcurrency,
    embedder: config.embedder, embeddingAvailable: embedding.status.available,
    ...(embedding.status.reason ? { embeddingReason: 'models_missing' } : {}),
  });
  // Publish embedding health for API reindex/search gating (refreshed with each heartbeat).
  const publishStatus = async (): Promise<void> => {
    try { await publishWorkerStatus(db, embedding, config.embedder); } catch { /* health is advisory */ }
  };
  await publishStatus();
  let beat = 0;
  // Keep the interval referenced so the idle worker stays alive until a signal arrives.
  heartbeat = setInterval(() => {
    beat += 1;
    stdoutJsonLogger({ event: 'worker_heartbeat', beat });
    void publishStatus();
  }, 30_000);
}

main().catch((error: unknown) => {
  const message = error instanceof Error && error.name === 'ConfigError'
    ? describeConfigFailure(error)
    : 'Worker 启动失败：请检查配置与数据库连接。';
  stdoutJsonLogger({ event: 'worker_start_failed', message });
  process.exitCode = 1;
});
