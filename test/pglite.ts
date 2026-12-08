import { PGlite, type Transaction } from '@electric-sql/pglite';
import { onTestFinished } from 'bun:test';
import type { Db } from '../src/db.js';
import { schema } from '../src/schema.js';
import { Store } from '../src/store.js';

const parsers = { 20: Number, 1700: Number };
let template: Promise<PGlite> | undefined;

function bind(run: PGlite | Transaction, close: () => Promise<void>, inTransaction = false): Db {
  const db: Db = {
    query: async <T>(text: string, params: unknown[] = []) => (await run.query<T>(text, params, { parsers })).rows,
    transaction: <T>(work: (db: Db) => Promise<T>) => inTransaction ? work(db) : (run as PGlite).transaction(tx => work(bind(tx, close, true))),
    exec: async text => { await run.exec(text); },
    close,
  };
  return db;
}

// Cloning a migrated template is much faster than starting PGlite for every test.
export async function memoryDb(): Promise<Db> {
  template ??= PGlite.create().then(async pg => { await pg.exec(schema); return pg; });
  const pg = await (await template).clone() as PGlite;
  return bind(pg, () => pg.close());
}

export async function memoryStore(): Promise<Store> {
  const store = await Store.open(await memoryDb());
  onTestFinished(() => store.close());
  return store;
}
