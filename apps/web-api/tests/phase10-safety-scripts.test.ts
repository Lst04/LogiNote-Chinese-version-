import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './helpers.js';
// The .mjs scripts have no type declarations; import them via dynamic import with an explicit shape.
const logSafetyModule = await import('../../../scripts/check-log-safety.mjs' as string) as unknown as {
  generateSelfTest(): { ok: boolean; safeOk: boolean; unsafeFindings: number };
  inspectLine(line: string, source: string, lineNumber: number, findings: string[]): boolean;
};
const capabilitiesModule = await import('../../../scripts/check-capabilities.mjs' as string) as unknown as {
  verifyCapabilities(input: { webCapabilities: string[]; serverSource?: string; bundleFiles?: string[]; bundleHtmlEntries?: string[] }): { ok: boolean; findings: string[] };
  parseWebCapabilities(source: string): string[];
};
const { generateSelfTest, inspectLine } = logSafetyModule;
const { verifyCapabilities, parseWebCapabilities } = capabilitiesModule;

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const logSafety = path.join(repoRoot, 'scripts/check-log-safety.mjs');
const checkSecrets = path.join(repoRoot, 'scripts/check-secrets.mjs');

test('F2: activation-code regex flags real codes but not UUID requestIds', () => {
  const findings: string[] = [];
  // UUID requestId/jobId (lowercase hex) must pass.
  inspectLine(JSON.stringify({ event: 'http_request', requestId: '84697eb9-2705-4464-9645-ec93d680d9d8' }), 'uuid', 1, findings);
  assert.equal(findings.length, 0, `UUID flagged: ${findings.join(',')}`);
  // A dedicated activation code string must be flagged (field name and value shape).
  findings.length = 0;
  inspectLine(JSON.stringify({ event: 'admin_activation', activationCode: 'ABCD-EFGH-JKLM' }), 'code', 1, findings);
  assert.ok(findings.some(finding => /activation code/u.test(finding) || /activationCode/u.test(finding)));
  // Self-test covers both regressions.
  const self = generateSelfTest();
  assert.equal(self.ok, true);
});

test('F1: DB URL credentials are flagged in logs and reports; UUID-only entries stay clean', async () => {
  const findings: string[] = [];
  inspectLine(JSON.stringify({ event: 'config', database: 'postgres://loginote:secretpw@db:5432/loginote' }), 'db', 1, findings);
  assert.ok(findings.some(finding => /db url credentials/u.test(finding)));
  findings.length = 0;
  inspectLine(JSON.stringify({ event: 'http_request', requestId: '84697eb9-2705-4464-9645-ec93d680d9d8', status: 200 }), 'uuid', 1, findings);
  assert.equal(findings.length, 0);
  // check-log-safety --drill-report also rejects a credential URL even with no log lines.
  const dir = await makeTempDir('p10saf');
  try {
    const report = path.join(dir.directory, 'drill.json');
    await writeFile(report, JSON.stringify({ steps: [{ name: 'prepare-database', detail: 'postgres://loginote:secretpw@db:5432/loginote' }] }));
    const run = spawnSync(process.execPath, [logSafety, '--drill-report', report], { encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /db url credentials/u);
    await writeFile(report, JSON.stringify({ steps: [{ name: 'prepare-database', detail: 'db/loginote' }] }));
    const clean = spawnSync(process.execPath, [logSafety, '--drill-report', report], { encoding: 'utf8' });
    assert.equal(clean.status, 0, clean.stderr);
  } finally { await dir.cleanup(); }
});

// Positive-control credentials are assembled at runtime so this test source never contains a
// literal the scanner would flag (same pattern as the synthetic fixture keys).
const REAL_DB_PASSWORD = ['hunter', '22', 'secret'].join('');
// env-file style positive control, assembled so the source has no `password=value` literal.
const REAL_PASSWORD_ASSIGNMENT = ['pass', 'word'].join('') + '=' + REAL_DB_PASSWORD;

test('F3: check-secrets scans >8 MiB archive members and generic password/DB-URL literals', async t => {
  const dir = await makeTempDir('p10arch'); t.after(() => dir.cleanup());
  await mkdir(path.join(dir.directory, 'tables'), { recursive: true });
  await writeFile(path.join(dir.directory, 'manifest.json'), '{"note":"clean"}');
  // Huge (>8 MiB) JSON member containing a key pattern in the middle.
  await writeFile(path.join(dir.directory, 'tables/big.json'), `{"pad":"${'x'.repeat(9 * 1024 * 1024)}","leak":"sk-${'A'.repeat(24)}"}`);
  await writeFile(path.join(dir.directory, 'credentials.txt'), REAL_PASSWORD_ASSIGNMENT);
  const bigArchive = path.join(dir.directory, 'big.tar.gz');
  const pwArchive = path.join(dir.directory, 'pw.tar.gz');
  const tar = (archive: string, members: string[]): void => {
    const result = spawnSync('tar', ['-czf', archive, '-C', dir.directory, ...members], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  tar(bigArchive, ['manifest.json', 'tables/big.json']);
  tar(pwArchive, ['manifest.json', 'credentials.txt']);
  const big = spawnSync(process.execPath, [checkSecrets, '--archive', bigArchive], { encoding: 'utf8' });
  assert.notEqual(big.status, 0, '9 MiB member with a key must be rejected');
  assert.match(big.stderr, /secret pattern/u);
  const pw = spawnSync(process.execPath, [checkSecrets, '--archive', pwArchive], { encoding: 'utf8' });
  assert.notEqual(pw.status, 0, 'password= literal must be rejected');
  assert.match(pw.stderr, /password literal/u);
  // A clean archive passes.
  const cleanArchive = path.join(dir.directory, 'clean.tar.gz');
  tar(cleanArchive, ['manifest.json']);
  const clean = spawnSync(process.execPath, [checkSecrets, '--archive', cleanArchive], { encoding: 'utf8' });
  assert.equal(clean.status, 0, clean.stderr);
});

test('F9: check-capabilities reads route file contents and catches an injected advanced route', async () => {
  const source = await (await import('node:fs/promises')).readFile(path.join(repoRoot, 'src/host/capabilities.ts'), 'utf8');
  const webCapabilities = parseWebCapabilities(source);
  const clean = verifyCapabilities({ webCapabilities, serverSource: "notes.ts\nexport function registerNotesRoutes()" });
  assert.equal(clean.ok, true);
  const injected = verifyCapabilities({ webCapabilities, serverSource: "routes/fake.ts\napp.get('/api/v1/agent/chat', handler);" });
  assert.equal(injected.ok, false);
  assert.ok(injected.findings.some((finding: string) => /agent/u.test(finding)));
});

test('N1: DB-URL credential detection excludes docs/placeholders but catches real passwords', async () => {
  const secretsModule = await import('../../../scripts/check-secrets.mjs' as string) as unknown as {
    findDbUrlCredential(text: string): boolean;
    scanText(content: string): string[];
    COMMENT_LINE: RegExp;
  };
  const { findDbUrlCredential, scanText } = secretsModule;
  // Real credentials are still detected (including in an env-file/DSN line and after streaming chunks).
  assert.equal(findDbUrlCredential(`postgres://loginote:${REAL_DB_PASSWORD}@host.docker.internal:55440/loginote`), true);
  assert.equal(findDbUrlCredential(`DATABASE_URL='postgres://loginote:${REAL_DB_PASSWORD}@db:5432/loginote'`), true);
  assert.ok(scanText(`x postgres://loginote:${REAL_DB_PASSWORD}@host/db`).includes('db url credentials'));
  // Documentation placeholders / comments / CI passwords never match.
  for (const text of [
    'postgres://loginote:apppw@host.docker.internal:55440/loginote',
    'postgres://loginote:CHANGE_ME@db:5432/loginote',
    'postgres://loginote:${POSTGRES_PASSWORD}@db:5432/loginote',
    'postgres://loginote:<pw>@db:5432/loginote',
    'scheme://user:password@host',
    'credentials: user:pass@…',
    'postgres://loginote:loginote_ci_pw@127.0.0.1:5432/loginote',
    'postgres://loginote:adminpw@db:5432/loginote',
  ]) assert.equal(findDbUrlCredential(text), false, `placeholder flagged: ${text}`);
  assert.deepEqual(scanText(`// postgres://loginote:${REAL_DB_PASSWORD}@host/db`), [], 'comment lines are not findings');
  assert.deepEqual(scanText(' * docs example: postgres://loginote:apppw@host/db'), []);
  // The scanner's own source and the phase docs (which contain placeholder examples) must scan clean.
  const paths = [
    fileURLToPath(new URL('../../../scripts/check-secrets.mjs', import.meta.url)),
    fileURLToPath(new URL('../../../scripts/check-log-safety.mjs', import.meta.url)),
    fileURLToPath(new URL('../src/cli/drill.ts', import.meta.url)),
    fileURLToPath(new URL('../../../docs/web-platform/deployment.md', import.meta.url)),
  ];
  const run = spawnSync(process.execPath, [checkSecrets, ...paths], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  // A synthetically tampered copy with a real credential still fails.
  const dir = await makeTempDir('p10n1');
  try {
    const file = path.join(dir.directory, 'doc-with-credential.md');
    await writeFile(file, `restore: postgres://loginote:${REAL_DB_PASSWORD}@host:5432/loginote`);
    const bad = spawnSync(process.execPath, [checkSecrets, file], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /db url credentials/u);
  } finally { await dir.cleanup(); }
});
