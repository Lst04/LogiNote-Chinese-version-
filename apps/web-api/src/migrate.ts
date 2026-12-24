import { readConfig, describeConfigFailure } from './config.js';
import { createDatabase } from './db.js';
import { applyMigrations } from './migrations.js';
import { bootstrapAdmin } from './auth/bootstrap.js';
import { ConfigError } from './errors.js';
import { JobService } from './jobs/jobService.js';

async function main() {
  const config = readConfig();
  const db = createDatabase(config.databaseUrl, () => process.stderr.write('{"event":"database_connection_error"}\n'));
  try {
    const applied = await applyMigrations(db);
    const bootstrap = await bootstrapAdmin(db, process.env);
    if (bootstrap.status === 'created') {
      process.stdout.write(`${JSON.stringify({ event: 'bootstrap_admin_created', email: bootstrap.email })}\n`);
    } else if (bootstrap.status === 'skipped' && bootstrap.reason === 'users_exist') {
      // Existing users: ignore bootstrap variables with a warning that contains no email/password values.
      process.stderr.write(`${JSON.stringify({ event: 'bootstrap_admin_ignored', reason: 'users_exist' })}\n`);
    }
    // Initialize the pg-boss schema/tables (idempotent) so the api/worker can use jobs immediately.
    const jobs = new JobService({ connectionString: config.databaseUrl, supervise: false });
    try { await jobs.start(); } finally { await jobs.stop(); }
    process.stdout.write(`${JSON.stringify({ event: 'migrate_ready', applied, jobsSchema: 'pgboss' })}\n`);
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof ConfigError || (error instanceof Error && error.name === 'ConfigError')
    ? describeConfigFailure(error)
    : '迁移失败：请检查数据库连接、角色权限与迁移文件校验值。';
  process.stderr.write(`${JSON.stringify({ event: 'migrate_failed', message })}\n`);
  process.exitCode = 1;
});
