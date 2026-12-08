import postgres from 'postgres';

export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /** Runs work in one transaction; inside a transaction it reuses that transaction. */
  transaction<T>(work: (db: Db) => Promise<T>): Promise<T>;
  /** Runs statements without parameters, several at once. */
  exec(text: string): Promise<void>;
  close(): Promise<void>;
}

export function postgresDb(url: string): Db {
  const sql = postgres(url, {
    prepare: false, onnotice: false,
    types: { bigint: { from: [20], parse: Number }, numeric: { from: [1700], parse: Number } },
  });
  const bind = (run: postgres.Sql | postgres.TransactionSql, inTransaction: boolean): Db => {
    const db: Db = {
      query: async <T>(text: string, params: unknown[] = []) => [...await run.unsafe(text, params as never[])] as T[],
      transaction: <T>(work: (db: Db) => Promise<T>) => inTransaction ? work(db) : sql.begin(tx => work(bind(tx, true))) as Promise<T>,
      exec: async text => { await run.unsafe(text).simple(); },
      close: () => sql.end({ timeout: 5 }),
    };
    return db;
  };
  return bind(sql, false);
}
