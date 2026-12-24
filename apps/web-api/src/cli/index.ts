/** Shared CLI argument parsing and safe error reporting (no secrets/paths in messages). */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export class CliUsageError extends Error {}

/**
 * Parses either `cli <subcommand> --flag value` or the subcommand-less entry form used in
 * docs (`node dist/src/cli/import.js --source /import ...`, where the module itself is the
 * subcommand). `defaultCommand` supplies that implicit subcommand.
 */
export function parseArgs(argv: string[], defaultCommand?: string): { command: string; options: Record<string, string | boolean> } {
  let rest = [...argv];
  let command: string | undefined;
  if (rest.length > 0 && !rest[0]!.startsWith('--')) {
    command = rest[0];
    rest = rest.slice(1);
  } else {
    command = defaultCommand;
  }
  if (!command) throw new CliUsageError('缺少子命令（import | verify | export | restore | gc）。');
  const options: Record<string, string | boolean> = {};
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!arg.startsWith('--')) throw new CliUsageError(`无法识别的参数：${arg}`);
    const name = arg.slice(2);
    if (!name) throw new CliUsageError('参数名称无效。');
    if (Object.hasOwn(options, name)) throw new CliUsageError(`参数 --${name} 不能重复。`);
    const next = rest[index + 1];
    if (next !== undefined && !next.startsWith('--')) { options[name] = next; index += 1; }
    else options[name] = true;
  }
  return { command, options };
}

export function stringOption(options: Record<string, string | boolean>, name: string): string | undefined {
  const value = options[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
export function boolOption(options: Record<string, string | boolean>, name: string): boolean { return options[name] === true; }

export function requireString(options: Record<string, string | boolean>, name: string): string {
  const value = stringOption(options, name);
  if (!value) throw new CliUsageError(`缺少参数 --${name}`);
  return value;
}

/** Exit codes: 0 success/importable, 2 warnings, 1 failure/not importable (migration-dry-run.md). */
export function fail(message: string, code: 1 | 2 = 1): never {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
  throw new CliExit(code);
}
export class CliExit extends Error { constructor(public readonly code: number) { super(`cli_exit_${code}`); this.name = 'CliExit'; } }

/** Restricts option names to an allowlist (unknown options are usage errors). */
export function allowOptions(options: Record<string, string | boolean>, allowed: string[]): void {
  for (const name of Object.keys(options)) if (!allowed.includes(name)) throw new CliUsageError(`未知参数 --${name}`);
}

/** Masks an email/user id for logs (never prints account addresses in reports). */
export function maskIdentity(value: string): string { return value.length <= 6 ? '***' : `${value.slice(0, 3)}***${value.slice(-2)}`; }

/**
 * True only when the process entry point is this module (mirrors backup.ts). Imported modules
 * (tests, shared helpers) must never execute CLI main() as a side effect.
 */
export function invokedDirectly(moduleUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(moduleUrl));
  } catch { return false; }
}

/** Parses a positive integer option with range checks (batch sizes, limits). */
export function integerOption(options: Record<string, string | boolean>, name: string, fallback: number, min: number, max: number): number {
  const raw = stringOption(options, name);
  if (raw === undefined) return fallback;
  if (!/^\d{1,6}$/u.test(raw)) throw new CliUsageError(`--${name} 必须是整数。`);
  const value = Number(raw);
  if (value < min || value > max) throw new CliUsageError(`--${name} 取值 ${min}–${max}。`);
  return value;
}
