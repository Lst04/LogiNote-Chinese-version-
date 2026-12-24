import { ApiError, requireValue } from './errors.js';
import type { Sql } from './db.js';

export interface PgConnection {
  url: URL;
  database: string;
  host: string;
  port: string;
  user: string;
  password: string;
  options: string;
  sslmode: string;
  identity: string;
}

/** Parses a PostgreSQL URL for pg_dump/pg_restore; rejects libpq-only overrides. */
export function pgConnection(raw: string): PgConnection {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ApiError(400, 'invalid_connection', '需要明确的 PostgreSQL 地址。'); }
  requireValue(['postgres:', 'postgresql:'].includes(url.protocol) && !!url.hostname, 400, 'invalid_connection', '需要明确的 PostgreSQL 地址。');
  for (const key of url.searchParams.keys()) requireValue(['options', 'sslmode'].includes(key), 400, 'invalid_connection', '备份连接只接受 options 和 sslmode 查询参数。');
  requireValue([...url.searchParams.keys()].every(key => url.searchParams.getAll(key).length === 1), 400, 'invalid_connection', '连接参数不能重复。');
  const database = decodeURIComponent(url.pathname.slice(1)), host = url.hostname.toLowerCase().replace(/^\[|\]$/g, ''), port = Number(url.port || 5432);
  requireValue(/^[A-Za-z_][A-Za-z0-9_-]{0,62}$/.test(database) && Number.isInteger(port) && port > 0 && port < 65536, 400, 'invalid_connection', '请使用明确的专用数据库名称和端口。');
  const sslmode = url.searchParams.get('sslmode') || 'disable';
  requireValue(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'].includes(sslmode), 400, 'invalid_connection', 'sslmode 参数不正确。');
  return {
    url, database, host, port: String(port),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    options: url.searchParams.get('options') || '', sslmode,
    identity: `${host}:${port}/${database}`,
  };
}

/**
 * Refuses restore into a database that already contains user objects. Extension
 * objects installed by deploy/db/init (vector, pg_trgm) are allowed; any other
 * user relation/procedure/type/schema/extension counts as non-empty.
 */
export async function assertEmptyDestinationDatabase(db: Sql): Promise<void> {
  const result = await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM (
    SELECT c.oid AS oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname!~'^pg_' AND n.nspname<>'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e')
    UNION ALL SELECT p.oid FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname!~'^pg_' AND n.nspname<>'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
    UNION ALL SELECT t.oid FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname!~'^pg_' AND n.nspname<>'information_schema'
      AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid='pg_type'::regclass AND d.objid=t.oid AND d.deptype='e')
    UNION ALL SELECT oid FROM pg_catalog.pg_namespace WHERE nspname!~'^pg_' AND nspname NOT IN ('public','information_schema')
    UNION ALL SELECT oid FROM pg_catalog.pg_extension WHERE extname NOT IN ('plpgsql','vector','pg_trgm')
  ) AS user_objects`);
  if (result.rows[0]?.n !== '0') throw new ApiError(409, 'destination_not_empty', '恢复需要独立且为空的数据库。');
}
