#!/usr/bin/env node
/**
 * Phase 10 upgrade-safety check (expansion-only migrations).
 *
 * Verifies, against `deploy/migrations-manifest.json`:
 *  - every released migration's checksum still matches the file on disk (no edits/removals);
 *  - the current migration set equals the latest release's set (a release must pin every file);
 *  - no migration file was modified or deleted relative to any earlier release;
 *  - new files appear only as the latest release's `added` entries (append-only).
 * Usage: node scripts/check-upgrade-safety.mjs [--migrations-dir apps/web-api/migrations]
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('..', import.meta.url));

function parseArgs(argv) {
  const options = { migrationsDir: path.join(repository, 'apps/web-api/migrations'), manifest: path.join(repository, 'deploy/migrations-manifest.json') };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--migrations-dir') options.migrationsDir = path.resolve(argv[++index]);
    else if (arg === '--manifest') options.manifest = path.resolve(argv[++index]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return options;
}

export function verifyUpgradeSafety(input) {
  const findings = [];
  const releases = input.manifest?.releases;
  if (!Array.isArray(releases) || releases.length === 0) findings.push('manifest has no releases');
  const disk = new Map(Object.entries(input.diskChecksums));
  const fileNames = Object.keys(input.diskChecksums).sort();
  if (fileNames.length === 0) findings.push('no migration files found');

  for (const [index, release] of (releases ?? []).entries()) {
    const pinned = release?.checksums ?? {};
    for (const [name, checksum] of Object.entries(pinned)) {
      if (!disk.has(name)) findings.push(`release ${release.tag}: migration ${name} is pinned but missing from disk`);
      else if (disk.get(name) !== checksum) findings.push(`release ${release.tag}: migration ${name} checksum changed (${checksum.slice(0, 8)}… → ${disk.get(name).slice(0, 8)}…); historical migrations must never be modified`);
    }
    for (const name of release?.added ?? []) {
      if (!pinned[name]) findings.push(`release ${release.tag}: added migration ${name} is not pinned in checksums`);
    }
    if (index > 0) {
      const previous = releases[index - 1];
      for (const [name, checksum] of Object.entries(previous.checksums ?? {})) {
        if (pinned[name] !== checksum) findings.push(`release ${release.tag}: historical migration ${name} was ${pinned[name] ? 'modified' : 'removed'} since ${previous.tag}`);
      }
      const added = new Set(release.added ?? []);
      const addedButOld = [...added].filter(name => (previous.checksums ?? {})[name]);
      if (addedButOld.length) findings.push(`release ${release.tag}: migrations marked added already existed in ${previous.tag}: ${addedButOld.join(', ')}`);
      // Every newly pinned file must be declared in `added` (no silent additions).
      for (const name of Object.keys(pinned)) if (!(previous.checksums ?? {})[name] && !added.has(name)) findings.push(`release ${release.tag}: new migration ${name} is not listed in added`);
    }
  }
  // Latest release pins the complete current set; any extra disk file means the manifest is stale.
  const latest = releases?.[releases.length - 1];
  if (latest) {
    for (const name of fileNames) if (!(latest.checksums ?? {})[name]) findings.push(`manifest is stale: migration ${name} exists on disk but is not in the latest release (${latest.tag}); append a release`);
    for (const name of Object.keys(latest.checksums ?? {})) if (!disk.has(name)) findings.push(`latest release pins missing migration ${name}`);
  }
  return { ok: findings.length === 0, findings };
}

async function migrationChecksums(directory) {
  const entries = (await fs.readdir(directory)).filter(name => /^\d+_[a-z0-9_]+\.sql$/.test(name)).sort();
  const result = {};
  for (const name of entries) {
    result[name] = createHash('sha256').update(await fs.readFile(path.join(directory, name), 'utf8'), 'utf8').digest('hex');
  }
  return result;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(await fs.readFile(options.manifest, 'utf8'));
  const diskChecksums = await migrationChecksums(options.migrationsDir);
  const result = verifyUpgradeSafety({ manifest, diskChecksums });
  if (!result.ok) {
    console.error('[check-upgrade-safety] FAILED');
    for (const finding of result.findings) console.error(`  - ${finding}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[check-upgrade-safety] OK: ${manifest.releases.length} releases, ${Object.keys(diskChecksums).length} migrations expansion-only`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(`[check-upgrade-safety] FAILED: ${error.message}`); process.exitCode = 1; });
}

export { migrationChecksums };
