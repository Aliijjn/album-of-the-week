export const schema = `CREATE SCHEMA IF NOT EXISTS aotw;

CREATE TABLE IF NOT EXISTS aotw.user_preferences (
  user_id TEXT PRIMARY KEY,
  timezone TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS aotw.members (
  user_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar_url TEXT,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS aotw.guilds (
  id TEXT PRIMARY KEY,
  channel_id TEXT,
  role_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  weekday INTEGER NOT NULL DEFAULT 0,
  hour INTEGER NOT NULL DEFAULT 12,
  minute INTEGER NOT NULL DEFAULT 0,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  round INTEGER NOT NULL DEFAULT 1,
  next_run BIGINT
);

CREATE TABLE IF NOT EXISTS aotw.participants (
  guild_id TEXT NOT NULL REFERENCES aotw.guilds(id),
  user_id TEXT NOT NULL,
  last_round INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);

CREATE TABLE IF NOT EXISTS aotw.albums (
  id SERIAL PRIMARY KEY,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  title_key TEXT NOT NULL,
  artist_key TEXT NOT NULL,
  FOREIGN KEY (guild_id, user_id) REFERENCES aotw.participants(guild_id, user_id),
  UNIQUE (guild_id, user_id, title_key, artist_key)
);
CREATE INDEX IF NOT EXISTS album_owner ON aotw.albums(guild_id, user_id);

CREATE TABLE IF NOT EXISTS aotw.picks (
  id SERIAL PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES aotw.guilds(id),
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT NOT NULL,
  round INTEGER NOT NULL,
  scheduled_at BIGINT NOT NULL,
  ended_at BIGINT,
  is_history INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  nonce TEXT NOT NULL UNIQUE,
  message_id TEXT,
  message_channel_id TEXT,
  rerolled_by TEXT,
  reroll_notice_id TEXT,
  summary_json TEXT,
  summary_pages_sent INTEGER NOT NULL DEFAULT 0,
  UNIQUE (guild_id, scheduled_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_pick ON aotw.picks(guild_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS aotw.ratings (
  pick_id INTEGER NOT NULL REFERENCES aotw.picks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  score DOUBLE PRECISION NOT NULL CHECK (score >= 0 AND score <= 10),
  PRIMARY KEY (pick_id, user_id)
);
CREATE TABLE IF NOT EXISTS aotw.comments (
  id SERIAL PRIMARY KEY,
  pick_id INTEGER NOT NULL REFERENCES aotw.picks(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS comment_pick ON aotw.comments(pick_id);
`;
