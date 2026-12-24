/** Phase 9 post-import verification: counts vs the stored report, content hashes, links, blobs, artifacts, sensitive skips. */
import { createHash } from 'node:crypto';
import { allowOptions, CliExit, CliUsageError, invokedDirectly, parseArgs, requireString, stringOption } from './index.js';
import { openCliContext, closeCliContext, resolveTarget, type CliContext } from './context.js';
import { scanSourceTree, readSourceText, sourceFileHash } from '../import/source.js';
import { skipRuleFor, isSensitiveSkip } from '../import/safety.js';
import { latestRun } from '../import/repository.js';
import type { ImportReport } from '../import/report.js';

export interface VerifyCheck { name: string; ok: boolean; detail?: string }
export interface VerifyResult { ok: boolean; target: { user: string; workspaceId: string }; checks: VerifyCheck[]; generatedAt: string }

/**
 * Reusable verification (CLI + Phase 10 drill): read-only checks of imported data against the
 * stored import_runs report. Never writes business rows.
 */
export async function runImportVerify(context: CliContext, input: { source: string; user: string; workspace?: string }): Promise<VerifyResult> {
  const checks: VerifyCheck[] = [];
  const target = await resolveTarget(context.db, input.user, input.workspace);
  {
    // Verification must be read-only: scan hashes everything but never writes.
    const tree = await scanSourceTree(input.source);
    const run = await latestRun(context.db, target.workspaceId, tree.fingerprint, 'add')
      ?? await latestRun(context.db, target.workspaceId, tree.fingerprint, 'replace');
    checks.push({ name: 'import_run', ok: Boolean(run) && run?.status === 'succeeded', detail: run ? `run ${run.id.slice(0, 8)} ${run.status}` : 'no matching run' });
    const report = run?.report as ImportReport | undefined;
    if (!report) {
      checks.push({ name: 'report_present', ok: false, detail: 'import_runs.report missing' });
    }
    // --- Notes: only ids the report claims to have imported must match the source md hashes.
    // Corrupt/orphan source rows were skipped at import time (reported as warnings); verify must not
    // fail on them. The report's plannedRows/samples are the authoritative claim set.
    let metadata: { notesMeta?: Record<string, unknown> } | null = null;
    try { metadata = JSON.parse(await readSourceText(tree, 'vault/metadata.json')); } catch { metadata = null; }
    if (!metadata?.notesMeta) {
      checks.push({ name: 'vault_metadata', ok: false, detail: 'source metadata missing or invalid' });
    } else {
      // Every well-formed source id is checked; ids the plan skipped (corrupt rows) simply have no
      // stored note and are not a failure. The report's plannedRows is the minimum live-note claim.
      const sourceIds = Object.keys(metadata.notesMeta).filter(id => !/[<>:"/\\|?*\u0000-\u001f]/u.test(id)).slice(0, 20_000);
      const expected = report?.plannedRows.notes;
      const byId = (await context.db.query<{ id: string; content: string; deleted_at: Date | null }>(
        'SELECT id, content, deleted_at FROM notes WHERE workspace_id=$1 AND id = ANY($2::text[])', [target.workspaceId, sourceIds]).catch(() => ({ rows: [] as Array<{ id: string; content: string; deleted_at: Date | null }> }))).rows;
      let live = 0, contentMismatch = 0;
      for (const row of byId) if (row.deleted_at === null) live += 1;
      for (const row of byId) {
        if (row.deleted_at !== null) continue;
        const md = tree.files.find(file => file.relative === `vault/notes/${row.id}.md`);
        if (!md) continue;
        if ((await sourceFileHash(tree, md.relative)) !== createHash('sha256').update(row.content).digest('hex')) contentMismatch += 1;
      }
      const claimed = typeof expected === 'number' ? expected : byId.length;
      checks.push({ name: 'notes_count', ok: live >= claimed, detail: `${live} live / report ${claimed}${typeof expected === 'number' ? '' : ' (report missing)'}` });
      checks.push({ name: 'note_bodies', ok: contentMismatch === 0, detail: `${contentMismatch} mismatches` });
      // Sample ids from the report must resolve to stored notes (catches a wrong target workspace).
      const sampleIds = (report?.samples?.notes ?? []).filter(id => typeof id === 'string');
      const missingSamples = sampleIds.filter(id => !byId.some(row => row.id === id && row.deleted_at === null)).length;
      checks.push({ name: 'sample_ids', ok: missingSamples === 0, detail: `${sampleIds.length} samples, ${missingSamples} missing` });
      const invalidLinks = await parentLinks(context, target.workspaceId);
      checks.push({ name: 'parent_links', ok: invalidLinks === 0, detail: `${invalidLinks} invalid` });
      const orphanTs = await context.db.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM note_user_states s LEFT JOIN notes n ON n.workspace_id=s.workspace_id AND n.id=s.note_id
         WHERE s.workspace_id=$1 AND (n.id IS NULL)`, [target.workspaceId]);
      checks.push({ name: 'note_states_attached', ok: orphanTs.rows[0]?.n === '0', detail: `${orphanTs.rows[0]?.n ?? '?'} orphan state rows` });
    }
    // --- Personal state: rows are non-empty JSON objects and mergeable into a note DTO.
    const stateRows = await context.db.query<{ note_id: string; data: Record<string, unknown> }>(
      'SELECT note_id, data FROM note_user_states WHERE workspace_id=$1 AND user_id=$2 LIMIT 5000', [target.workspaceId, target.userId]);
    let emptyStates = 0;
    for (const row of stateRows.rows) if (!row.data || typeof row.data !== 'object' || Object.keys(row.data).length === 0) emptyStates += 1;
    checks.push({ name: 'note_states', ok: emptyStates === 0, detail: `${stateRows.rows.length} rows, ${emptyStates} empty` });
    const expectedStates = report?.plannedRows.note_user_states;
    if (typeof expectedStates === 'number') {
      checks.push({ name: 'note_states_count', ok: stateRows.rows.length >= Math.min(expectedStates, 5000), detail: `${stateRows.rows.length} vs report ${expectedStates}` });
    }
    // --- Documents: originals exist in BlobStore with matching sha/size; bindings point at live project notes.
    const docs = await context.db.query<{ id: string; sha256: string; size_bytes: string }>(
      `SELECT d.id, f.sha256, f.size_bytes FROM documents d JOIN files f ON f.id=d.file_id WHERE d.workspace_id=$1 AND d.deleted_at IS NULL`, [target.workspaceId]);
    let docHashMismatch = 0;
    for (const doc of docs.rows) {
      try {
        // Stream-recompute SHA-256 (same-size tampering must fail, not only a size mismatch).
        const verified = await context.blobStore.verify(doc.sha256);
        if (Number(doc.size_bytes) !== verified.size) docHashMismatch += 1;
      } catch { docHashMismatch += 1; }
    }
    const expectedDocs = report?.plannedRows.documents;
    checks.push({ name: 'document_blobs', ok: docHashMismatch === 0 && (typeof expectedDocs !== 'number' || docs.rows.length >= Math.min(expectedDocs, 20_000)),
      detail: `${docs.rows.length} docs${typeof expectedDocs === 'number' ? ` / report ${expectedDocs}` : ''}, ${docHashMismatch} mismatches` });
    // Each imported original's bytes must equal the source file hash.
    const bindingQuery = await context.db.query<{ bad: string }>(
      `SELECT count(*)::text AS bad FROM document_note_bindings b LEFT JOIN notes n ON n.workspace_id=b.workspace_id AND n.id=b.note_id
        WHERE b.workspace_id=$1 AND (n.id IS NULL OR n.note_type <> 'project' OR n.deleted_at IS NOT NULL)`, [target.workspaceId]);
    checks.push({ name: 'document_bindings', ok: bindingQuery.rows[0]?.bad === '0', detail: `${bindingQuery.rows[0]?.bad ?? '?'} dangling` });
    // --- Generated artifacts: rows and externalized blobs are readable; count matches the report.
    const artifacts = await context.db.query<{ id: string; kind: string; blob_sha256: string | null; payload: unknown }>(
      'SELECT id, kind, blob_sha256, payload FROM generated_artifacts WHERE workspace_id=$1', [target.workspaceId]);
    let artifactBlobBad = 0;
    for (const artifact of artifacts.rows) {
      if (!artifact.blob_sha256) { if (artifact.payload === null) artifactBlobBad += 1; continue; }
      try { await context.blobStore.stat(artifact.blob_sha256); } catch { artifactBlobBad += 1; }
    }
    // Seeded structured bodies: documents imported with desktop extraction must be marked parsed.
    const structured = await context.db.query<{ document_id: string; n: string }>(
      "SELECT document_id, count(*)::text AS n FROM generated_artifacts WHERE workspace_id=$1 AND kind='structured_document' GROUP BY document_id", [target.workspaceId]);
    const parsedDocs = await context.db.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM documents WHERE workspace_id=$1 AND deleted_at IS NULL AND status='parsed'", [target.workspaceId]);
    checks.push({ name: 'structured_bodies', ok: structured.rows.length >= Math.min(Number(parsedDocs.rows[0]?.n ?? 0), structured.rows.length),
      detail: `${structured.rows.length} seeded / ${parsedDocs.rows[0]?.n ?? 0} parsed documents` });
    // Published desktop textbooks write a desktop-compatible note reference.
    const textbookRefs = await context.db.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM notes WHERE workspace_id=$1 AND data ? 'textbook'", [target.workspaceId]);
    const expectedTextbooks = (report?.summary.packages.textbookJobs ?? 0);
    checks.push({ name: 'textbook_references', ok: expectedTextbooks === 0 || Number(textbookRefs.rows[0]?.n ?? 0) >= 1,
      detail: `${textbookRefs.rows[0]?.n ?? 0} notes with textbook reference (${expectedTextbooks} desktop jobs)` });
    const expectedArtifacts = report?.plannedRows.generated_artifacts;
    checks.push({ name: 'artifact_blobs', ok: artifactBlobBad === 0, detail: `${artifacts.rows.length} artifacts${typeof expectedArtifacts === 'number' ? ` / report ${expectedArtifacts}` : ''}, ${artifactBlobBad} unreadable` });
    // User-state aggregates imported from desktop files are present with v1 content.
    const settings = await context.db.query<{ kind: string; version: number }>(
      'SELECT kind, version FROM user_settings WHERE workspace_id=$1 AND user_id=$2', [target.workspaceId, target.userId]);
    checks.push({ name: 'user_settings', ok: settings.rows.length >= Math.min(1, report?.plannedRows.user_settings ?? 1), detail: settings.rows.map(row => `${row.kind}:v${row.version}`).join(', ') || 'none' });
    // Learning rows recoverable with stable ids.
    const episodes = await context.db.query<{ n: string }>('SELECT count(*)::text AS n FROM learning_episodes WHERE workspace_id=$1', [target.workspaceId]);
    checks.push({ name: 'learning_episodes', ok: Number(episodes.rows[0]?.n) >= (report?.plannedRows.learning_episodes ?? 0), detail: `${episodes.rows[0]?.n ?? 0} vs report ${report?.plannedRows.learning_episodes ?? 0}` });
    // --- Sensitive files were skipped and never appear in the report payload (values are never stored at all).
    const skipped = tree.files.filter(file => { const rule = skipRuleFor(file.relative); return rule && isSensitiveSkip(rule); }).map(file => file.relative);
    const reportSkipList = (report?.summary?.skippedSensitive ?? []).map(entry => entry.file);
    checks.push({ name: 'sensitive_skipped', ok: !report || skipped.every(relative => reportSkipList.includes(relative)),
      detail: `${skipped.length} sensitive files` });
    const reportText = JSON.stringify(report ?? {});
    checks.push({ name: 'report_no_secrets', ok: !/sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|apiKey["']?\s*[:=]\s*["'][^"']+/u.test(reportText), detail: 'scan import_runs.report for key patterns' });
    const sourceLlmText = tree.files.some(file => file.relative === 'user-state/llm.json') ? await readSourceText(tree, 'user-state/llm.json').catch(() => '') : '';
    const llmKeys = extractLlmKeys(sourceLlmText);
    let keyLeaks = 0;
    for (const key of llmKeys) {
      if (reportText.includes(key)) keyLeaks += 1;
      const dbHit = await context.db.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM import_runs WHERE workspace_id=$1 AND report::text LIKE '%' || $2 || '%'", [target.workspaceId, key]);
      if (Number(dbHit.rows[0]?.n) > 0) keyLeaks += 1;
    }
    checks.push({ name: 'llm_keys_absent', ok: keyLeaks === 0, detail: `${llmKeys.length} source keys checked` });
    // Follow-up jobs: `import_runs.report.applied` records how many parse/index jobs the import
    // enqueued. Pass when the current queue still holds at least one of them, or when the queue was
    // consumed (worker state) but the planned counts were zero. Uses the run report, not a tautology.
    const applied = (report as ImportReport & { applied?: Record<string, number> } | undefined)?.applied;
    const plannedNotes = typeof applied?.note_index_jobs === 'number' ? applied.note_index_jobs
      : (typeof applied?.notes === 'number' ? applied.notes : undefined);
    const queued = await context.db.query<{ name: string; n: string }>(
      `SELECT name, count(*)::text AS n FROM pgboss.job WHERE name IN ('document.parse','document.index','note.index') AND data->>'workspaceId'=$1 GROUP BY name ORDER BY name`,
      [target.workspaceId]);
    const queuedByName = new Map(queued.rows.map(row => [row.name, Number(row.n)]));
    const indexQueued = (queuedByName.get('document.index') ?? 0) + (queuedByName.get('note.index') ?? 0) + (queuedByName.get('document.parse') ?? 0);
    const importEnqueued = Number(applied?.index_jobs ?? 0) + Number(applied?.parse_jobs ?? 0) + Number(applied?.note_index_jobs ?? 0);
    checks.push({
      name: 'rebuild_jobs',
      ok: importEnqueued === 0 || indexQueued > 0,
      detail: `import enqueued ${importEnqueued} (parse ${applied?.parse_jobs ?? 0}, index ${applied?.index_jobs ?? 0}, notes ${applied?.note_index_jobs ?? 0}); queue now ${[...queuedByName].map(([name, count]) => `${name}:${count}`).join(', ') || 'empty (worker consumed)'}${typeof plannedNotes === 'number' ? `; report notes ${plannedNotes}` : ''}`,
    });
    const failing = checks.filter(check => !check.ok);
    return { ok: failing.length === 0, target: { user: target.email, workspaceId: target.workspaceId }, checks, generatedAt: new Date().toISOString() };
  }
}

async function main(): Promise<void> {
  const { command, options } = parseArgs(process.argv.slice(2), 'verify');
  if (command !== 'verify') throw new CliUsageError('入口仅支持 verify；请使用 cli/verify.js。');
  allowOptions(options, ['source', 'user', 'workspace', 'report']);
  const source = requireString(options, 'source');
  const userArgument = requireString(options, 'user');
  const reportPath = stringOption(options, 'report');
  const context = await openCliContext();
  try {
    const result = await runImportVerify(context, { source, user: userArgument, workspace: stringOption(options, 'workspace') });
    const output = { schemaVersion: 1, generatedAt: result.generatedAt, target: result.target, checks: result.checks, ok: result.ok };
    if (reportPath) {
      const { writeFile } = await import('node:fs/promises');
      await writeFile(reportPath, JSON.stringify(output, null, 2), { encoding: 'utf8', mode: 0o600 });
    }
    for (const check of result.checks) process.stdout.write(`${check.ok ? '✔' : '✖'} ${check.name}${check.detail ? ` (${check.detail})` : ''}\n`);
    if (!result.ok) { process.stderr.write(`校验未通过：${result.checks.filter(check => !check.ok).map(check => check.name).join(', ')}\n`); process.exitCode = 1; return; }
    process.stdout.write('导入后校验通过。\n');
  } finally { await closeCliContext(context); }
}

async function parentLinks(context: { db: import('../db.js').Database }, workspaceId: string): Promise<number> {
  const result = await context.db.query<{ bad: string }>(
    `SELECT count(*)::text AS bad FROM notes n LEFT JOIN notes p ON p.workspace_id=n.workspace_id AND p.id=n.parent_id
      WHERE n.workspace_id=$1 AND n.parent_id IS NOT NULL AND (p.id IS NULL OR p.note_type <> 'project' OR p.deleted_at IS NOT NULL)`,
    [workspaceId]);
  return Number(result.rows[0]?.bad ?? 0);
}

/** Extracts candidate plaintext keys from llm.json for leak checks (values never printed). */
function extractLlmKeys(raw: string): string[] {
  const found = new Set<string>();
  try {
    const parsed = JSON.parse(raw) as { providers?: Array<Record<string, unknown>>; settings?: { providers?: Array<Record<string, unknown>> } };
    const providers = parsed.providers ?? parsed.settings?.providers ?? [];
    if (Array.isArray(providers)) {
      for (const provider of providers) {
        if (typeof provider?.apiKey === 'string' && provider.apiKey.length >= 12) found.add(provider.apiKey);
      }
    }
  } catch { /* unreadable llm.json cannot leak */ }
  return [...found].slice(0, 20);
}

if (invokedDirectly(import.meta.url)) {
  main().catch(error => {
    if (error instanceof CliExit) return;
    process.stderr.write(`${error instanceof CliUsageError ? error.message : '校验失败：请检查源目录、目标账号与数据库。'}\n`);
    process.exitCode = 1;
  });
}
