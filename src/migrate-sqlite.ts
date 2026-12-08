import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { requiredEnv } from './config.js';
import { postgresDb, type Db } from './db.js';
import { Store } from './store.js';

const tables: Record<string, string[]> = {
  guilds: ['id', 'channel_id', 'role_id', 'enabled', 'weekday', 'hour', 'minute', 'timezone', 'round', 'next_run'],
  participants: ['guild_id', 'user_id', 'last_round'],
  albums: ['id', 'guild_id', 'user_id', 'title', 'artist', 'title_key', 'artist_key'],
  picks: ['id', 'guild_id', 'user_id', 'title', 'artist', 'round', 'scheduled_at', 'ended_at', 'is_history', 'status', 'nonce',
    'message_id', 'message_channel_id', 'rerolled_by', 'reroll_notice_id', 'summary_json', 'summary_pages_sent'],
  ratings: ['pick_id', 'user_id', 'score'],
  user_preferences: ['user_id', 'timezone'],
};

export async function migrateSqlite(sqlite: Database, db: Db): Promise<Record<string, number>> {
  return db.transaction(async tx => {
    await tx.query(`LOCK TABLE ${Object.keys(tables).map(table => `aotw.${table}`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`);
    for (const table of Object.keys(tables)) {
      if ((await tx.query(`SELECT 1 FROM aotw.${table} LIMIT 1`)).length) throw new Error(`Refusing to migrate: aotw.${table} already contains rows.`);
    }
    const copied: Record<string, number> = {};
    for (const [table, columns] of Object.entries(tables)) {
      const rows = sqlite.query(`SELECT ${columns.join(',')} FROM ${table}`).all() as Record<string, unknown>[];
      const size = Math.floor(30000 / columns.length);
      for (let start = 0; start < rows.length; start += size) {
        const batch = rows.slice(start, start + size);
        const values = batch.map((_, row) => `(${columns.map((_, column) => `$${row * columns.length + column + 1}`).join(',')})`);
        await tx.query(`INSERT INTO aotw.${table}(${columns.join(',')}) VALUES ${values.join(',')}`, batch.flatMap(row => columns.map(column => row[column])));
      }
      copied[table] = rows.length;
    }
    for (const table of ['albums', 'picks']) {
      // AUTOINCREMENT never reuses ids of deleted rows, so continue after the highest id SQLite handed out.
      const used = (sqlite.query('SELECT seq FROM sqlite_sequence WHERE name=?').get(table) as { seq: number } | null)?.seq ?? 0;
      await tx.query(`SELECT setval(pg_get_serial_sequence('aotw.${table}', 'id'), GREATEST(COALESCE(MAX(id), 0), $1::int) + 1, false) FROM aotw.${table}`, [used]);
    }
    return copied;
  });
}

if (import.meta.main) {
  const path = process.argv[2];
  if (!path || !existsSync(path)) throw new Error('Usage: bun run migrate:sqlite <path-to-sqlite>');
  const sqlite = new Database(path, { readonly: true });
  const store = await Store.open(postgresDb(requiredEnv('DATABASE_URL')));
  try {
    console.log('Copied rows:', await migrateSqlite(sqlite, store.db));
  } finally {
    sqlite.close();
    await store.close();
  }
}
