import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { migrateSqlite } from '../src/migrate-sqlite.js';
import { memoryStore } from './pglite.js';

function sqliteFixture() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE user_preferences (user_id TEXT PRIMARY KEY, timezone TEXT NOT NULL);
    CREATE TABLE guilds (
      id TEXT PRIMARY KEY, channel_id TEXT, role_id TEXT, enabled INTEGER NOT NULL DEFAULT 0,
      weekday INTEGER NOT NULL DEFAULT 0, hour INTEGER NOT NULL DEFAULT 12,
      minute INTEGER NOT NULL DEFAULT 0, timezone TEXT NOT NULL DEFAULT 'UTC',
      round INTEGER NOT NULL DEFAULT 1, next_run INTEGER
    );
    CREATE TABLE participants (
      guild_id TEXT NOT NULL REFERENCES guilds(id), user_id TEXT NOT NULL,
      last_round INTEGER NOT NULL, PRIMARY KEY(guild_id, user_id)
    );
    CREATE TABLE albums (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
      title TEXT NOT NULL, artist TEXT NOT NULL, title_key TEXT NOT NULL, artist_key TEXT NOT NULL,
      FOREIGN KEY(guild_id, user_id) REFERENCES participants(guild_id, user_id),
      UNIQUE(guild_id, user_id, title_key, artist_key)
    );
    CREATE TABLE picks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL REFERENCES guilds(id),
      user_id TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL, round INTEGER NOT NULL,
      scheduled_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      nonce TEXT NOT NULL UNIQUE, message_id TEXT, message_channel_id TEXT, rerolled_by TEXT, reroll_notice_id TEXT,
      summary_json TEXT, summary_pages_sent INTEGER NOT NULL DEFAULT 0, is_history INTEGER NOT NULL DEFAULT 0, ended_at INTEGER,
      UNIQUE(guild_id, scheduled_at)
    );
    CREATE TABLE ratings (
      pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL, score REAL NOT NULL CHECK(score >= 0 AND score <= 10),
      PRIMARY KEY(pick_id, user_id)
    );
    INSERT INTO user_preferences VALUES ('u', 'Europe/Amsterdam');
    INSERT INTO guilds(id,channel_id,role_id,enabled,round,next_run) VALUES ('g','channel','role',1,2,1790000000000);
    INSERT INTO participants VALUES ('g','u',2), ('g','alice',1);
    INSERT INTO albums(id,guild_id,user_id,title,artist,title_key,artist_key) VALUES (3,'g','alice','Queued','Artist','queued','artist');
    INSERT INTO picks(id,guild_id,user_id,title,artist,round,scheduled_at,ended_at,status,nonce,message_id)
      VALUES (1,'g','u','First','Artist',1,1000,2000,'sent','n1','m1'), (2,'g','u','Active','Artist',2,2000,NULL,'sent','n2','m2');
    INSERT INTO ratings VALUES (1,'u',8), (2,'u',6.5);
    UPDATE sqlite_sequence SET seq=5 WHERE name='picks';
  `);
  return sqlite;
}

test('a SQLite database moves over without losing albums, history, ratings, rounds or settings', async () => {
  const store = await memoryStore();
  const sqlite = sqliteFixture();
  assert.deepEqual(await migrateSqlite(sqlite, store.db), { guilds: 1, participants: 2, albums: 1, picks: 2, ratings: 2, user_preferences: 1 });
  assert.equal((await store.guild('g')).channel_id, 'channel');
  assert.equal((await store.guild('g')).next_run, 1790000000000);
  assert.equal((await store.current('g'))?.id, 2);
  assert.equal((await store.ratings('g', 1)).pick.ended_at, 2000);
  assert.equal((await store.ratings('g', 1)).ratings[0]?.score, 8);
  assert.equal((await store.history('g'))[1]?.title, 'First');
  assert.equal((await store.history('g'))[1]?.summary_pages_sent, 0);
  assert.deepEqual(await store.participantRounds('g'), [{ user_id: 'alice', last_round: 1, queued: 1 }, { user_id: 'u', last_round: 2, queued: 0 }]);
  assert.equal((await store.albums('g', 'alice'))[0]?.title, 'Queued');
  assert.equal(await store.userTimezone('u'), 'Europe/Amsterdam');
  assert.equal((await store.rate('g', 'bob', 8)).average, 7.25);
  assert.equal((await store.addAlbum('g', 'bob', 'New', 'Artist')).id, 4);
  const next = await store.reserveNow('g', 3000, () => 0);
  assert.equal(next.id, 6, 'ids of deleted SQLite rows are not reused');
  assert.equal(next.user_id, 'alice');
  assert.equal(JSON.parse(next.summary_json!).rating_count, 2);
  await assert.rejects(migrateSqlite(sqlite, store.db), /aotw\.guilds already contains rows/);
  sqlite.close();
});

test('migration refuses a database that already has data and copies nothing', async () => {
  const store = await memoryStore();
  await store.setUserTimezone('someone', 'UTC');
  const sqlite = sqliteFixture();
  await assert.rejects(migrateSqlite(sqlite, store.db), /aotw\.user_preferences already contains rows/);
  assert.equal((await store.db.query('SELECT 1 FROM aotw.guilds')).length, 0);
  sqlite.close();
});
