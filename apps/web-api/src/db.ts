import pg from 'pg';

export type Row = Record<string, unknown>;
export interface QueryResult<R = Row> { rows: R[]; rowCount: number | null }
export interface Sql { query<R = Row>(text: string, values?: readonly unknown[]): Promise<QueryResult<R>> }
export interface Database extends Sql {
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createDatabase(connectionString: string, onError?: () => void): Database {
  // Fail fast when a server-side restart/drop closes an idle client instead of crashing the process.
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000, allowExitOnIdle: true });
  pool.on('error', () => { onError?.(); });
  const wrap = (client: pg.Pool | pg.PoolClient): Sql => ({
    async query<R>(text: string, values?: readonly unknown[]) {
      const result = await client.query(text, values ? [...values] : undefined);
      return { rows: result.rows as R[], rowCount: result.rowCount };
    },
  });
  return {
    ...wrap(pool),
    async transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* connection may already be closed */ }
        throw error;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
