import { randomInt, randomUUID } from 'node:crypto';
import type { Db } from './db.js';
import { schema } from './schema.js';
import { defaultSchedule, nextRun, type Schedule } from './schedule.js';

export interface Guild extends Schedule {
  id: string;
  channel_id: string | null;
  role_id: string | null;
  enabled: number;
  round: number;
  next_run: number | null;
}
export interface Album { id: number; guild_id: string; user_id: string; title: string; artist: string }
export interface Pick extends Album {
  round: number;
  scheduled_at: number;
  ended_at: number | null;
  is_history: number;
  status: 'pending' | 'sent';
  nonce: string;
  message_id: string | null;
  message_channel_id: string | null;
  rerolled_by: string | null;
  reroll_notice_id: string | null;
  summary_json: string | null;
  summary_pages_sent: number;
}
export interface AlbumSummary {
  title: string; artist: string; user_id: string;
  average: number | null; rating_count: number;
  ratings: { user_id: string; score: number }[];
}

export class UserError extends Error {}
export interface RatedPick extends Pick { average: number | null; rating_count: number }
const rated = `p.*, AVG(r.score)::float8 AS average, COUNT(r.user_id)::int AS rating_count`;
const cleanName = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu, ' ');

function validateNames(title: string, artist: string): void {
  if (!title || !artist || title.length > 150 || artist.length > 150) {
    throw new UserError('Album and artist must each contain 1-150 characters.');
  }
}

export class Store {
  constructor(readonly db: Db) {}

  static async open(db: Db): Promise<Store> {
    await db.exec(schema);
    return new Store(db);
  }

  close(): Promise<void> { return this.db.close(); }

  private async one<T>(text: string, params: unknown[]): Promise<T | undefined> {
    return (await this.db.query<T>(text, params))[0];
  }

  // Every change to a server's queue, participants, picks or rounds holds its row lock; the website does the same.
  private locked<T>(guildId: string, work: (store: Store, guild: Guild) => Promise<T>): Promise<T> {
    return this.db.transaction(async db => {
      await db.query('INSERT INTO aotw.guilds(id) VALUES ($1) ON CONFLICT DO NOTHING', [guildId]);
      const [guild] = await db.query<Guild>('SELECT * FROM aotw.guilds WHERE id=$1 FOR UPDATE', [guildId]);
      return work(new Store(db), guild!);
    });
  }

  async userTimezone(userId: string): Promise<string | undefined> {
    return (await this.one<{ timezone: string }>('SELECT timezone FROM aotw.user_preferences WHERE user_id=$1', [userId]))?.timezone;
  }

  async setUserTimezone(userId: string, timezone: string | null): Promise<void> {
    if (timezone === null) {
      await this.db.query('DELETE FROM aotw.user_preferences WHERE user_id=$1', [userId]);
      return;
    }
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(); }
    catch { throw new UserError('Choose a valid timezone, such as Europe/Amsterdam.'); }
    await this.db.query(`INSERT INTO aotw.user_preferences(user_id,timezone) VALUES ($1,$2)
      ON CONFLICT(user_id) DO UPDATE SET timezone=excluded.timezone`, [userId, timezone]);
  }

  async upsertMember(userId: string, name: string, avatarUrl: string | null, now = Date.now()): Promise<void> {
    await this.db.query(`INSERT INTO aotw.members(user_id,name,avatar_url,updated_at) VALUES ($1,$2,$3,$4)
      ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, avatar_url=excluded.avatar_url, updated_at=excluded.updated_at`,
    [userId, name, avatarUrl, now]);
  }

  async guild(id: string): Promise<Guild> {
    await this.db.query('INSERT INTO aotw.guilds(id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
    return (await this.one<Guild>('SELECT * FROM aotw.guilds WHERE id=$1', [id]))!;
  }

  async configure(id: string, channel: string, role: string, schedule: Schedule = defaultSchedule, now = Date.now()): Promise<Guild> {
    const next = nextRun(schedule, now);
    return this.locked(id, async (store, previous) => {
      if (previous.channel_id !== channel) {
        // Already delivered fragments remain in the old channel. Retry the complete sequence in the new one.
        await store.db.query(`UPDATE aotw.picks SET reroll_notice_id=NULL, summary_pages_sent=0
          WHERE guild_id=$1 AND status='pending'`, [id]);
      }
      await store.db.query(`UPDATE aotw.guilds SET channel_id=$1, role_id=$2, weekday=$3, hour=$4, minute=$5, timezone=$6,
        enabled=1, next_run=$7 WHERE id=$8`, [channel, role, schedule.weekday, schedule.hour, schedule.minute, schedule.timezone, next, id]);
      return store.guild(id);
    });
  }

  async pause(id: string): Promise<void> {
    await this.db.query('UPDATE aotw.guilds SET enabled=0 WHERE id=$1', [id]);
  }

  async addAlbum(guildId: string, userId: string, title: string, artist: string): Promise<Album> {
    title = cleanName(title); artist = cleanName(artist);
    validateNames(title, artist);
    return this.locked(guildId, async (store, guild) => {
      const albums = await store.albums(guildId, userId);
      if (albums.length >= 5) throw new UserError('You already have 5 albums queued. Remove one first.');
      if (albums.some(a => a.title.toLowerCase() === title.toLowerCase() && a.artist.toLowerCase() === artist.toLowerCase())) {
        throw new UserError('That album is already in your queue.');
      }
      await store.db.query('INSERT INTO aotw.participants(guild_id,user_id,last_round) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [guildId, userId, guild.round - 1]);
      const [row] = await store.db.query<{ id: number }>(`INSERT INTO aotw.albums(guild_id,user_id,title,artist,title_key,artist_key)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [guildId, userId, title, artist, title.toLowerCase(), artist.toLowerCase()]);
      return { id: row!.id, guild_id: guildId, user_id: userId, title, artist };
    });
  }

  albums(guildId: string, userId: string): Promise<Album[]> {
    return this.db.query<Album>('SELECT * FROM aotw.albums WHERE guild_id=$1 AND user_id=$2 ORDER BY id', [guildId, userId]);
  }

  async searchAlbums(guildId: string, userId: string, command: 'rename' | 'remove' | 'rate' | 'ratings' | 'edit' | 'delete-history', admin: boolean, query: string) {
    const terms = cleanName(query).toLowerCase().split(' ').filter(Boolean);
    const rows = await this.db.query<{ id: number; title: string; artist: string; user_id: string; kind: 'queue' | 'pick'; scheduled_at: number | null }>(`
      SELECT id,title,artist,user_id,'queue' AS kind,NULL::bigint AS scheduled_at FROM aotw.albums
        WHERE guild_id=$1 AND $2::text IN ('rename','remove') AND (user_id=$3 OR ($2='rename' AND $4::boolean))
      UNION ALL
      SELECT p.id,p.title,p.artist,p.user_id,'pick' AS kind,p.scheduled_at FROM aotw.picks p
        WHERE p.guild_id=$1 AND p.status='sent' AND $2 IN ('rate','ratings','edit','delete-history')
          AND ($2 NOT IN ('edit','delete-history') OR $4)
          AND ($2!='delete-history' OR p.id!=COALESCE((SELECT id FROM aotw.picks WHERE guild_id=p.guild_id AND is_history=0 AND status='sent' ORDER BY id DESC LIMIT 1),-1))
      ORDER BY kind DESC,id DESC
    `, [guildId, command, userId, admin]);
    const matches: typeof rows = [];
    for (const album of rows) {
      const name = cleanName(`${album.title} ${album.artist}`).toLowerCase();
      if (terms.every(term => name.includes(term))) matches.push(album);
      if (matches.length === 25) break;
    }
    return matches;
  }

  async removeAlbum(guildId: string, userId: string, id: number): Promise<boolean> {
    return this.locked(guildId, async store => (await store.db.query('DELETE FROM aotw.albums WHERE guild_id=$1 AND user_id=$2 AND id=$3::bigint RETURNING id',
      [guildId, userId, id])).length > 0);
  }

  async rename(guildId: string, userId: string, admin: boolean, entry: 'queue' | 'pick', id: number, title: string, artist?: string): Promise<Album> {
    if (!Number.isSafeInteger(id) || id < 1 || entry !== 'queue') throw new UserError('Select a queued album. Only admins can edit picked albums with /aotw admin edit.');
    return this.locked(guildId, async store => {
      const album = await store.one<Album>('SELECT * FROM aotw.albums WHERE guild_id=$1 AND id=$2::bigint', [guildId, id]);
      if (!album) throw new UserError('That entry was not found in this server. Check /aotw queue list or /aotw history.');
      if (!admin && album.user_id !== userId) throw new UserError('Only the submitter or someone with Manage Server permission can rename this entry.');
      title = cleanName(title);
      artist = artist === undefined ? album.artist : cleanName(artist);
      validateNames(title, artist);
      if ((await store.albums(guildId, album.user_id)).some(a => a.id !== id && a.title.toLowerCase() === title.toLowerCase() && a.artist.toLowerCase() === artist!.toLowerCase())) {
        throw new UserError('That album is already in this user’s queue.');
      }
      await store.db.query('UPDATE aotw.albums SET title=$1,artist=$2,title_key=$3,artist_key=$4 WHERE guild_id=$5 AND id=$6',
        [title, artist, title.toLowerCase(), artist.toLowerCase(), guildId, id]);
      return { ...album, title, artist };
    });
  }

  async removeMember(guildId: string, userId: string): Promise<void> {
    // Keep round participation: leaving/rejoining must not grant another turn.
    await this.locked(guildId, store => store.db.query('DELETE FROM aotw.albums WHERE guild_id=$1 AND user_id=$2', [guildId, userId]));
  }

  async queuedUsers(guildId: string): Promise<string[]> {
    return (await this.db.query<{ user_id: string }>('SELECT DISTINCT user_id FROM aotw.albums WHERE guild_id=$1', [guildId])).map(r => r.user_id);
  }

  enabledGuilds(): Promise<Guild[]> {
    return this.db.query<Guild>('SELECT * FROM aotw.guilds WHERE enabled=1');
  }

  pending(guildId: string): Promise<Pick | undefined> {
    return this.one<Pick>("SELECT * FROM aotw.picks WHERE guild_id=$1 AND status='pending'", [guildId]);
  }

  history(guildId: string, limit = 10, offset = 0): Promise<RatedPick[]> {
    return this.db.query<RatedPick>(`SELECT ${rated}
      FROM aotw.picks p LEFT JOIN aotw.ratings r ON r.pick_id=p.id WHERE p.guild_id=$1 AND p.status='sent'
      GROUP BY p.id ORDER BY p.scheduled_at DESC,p.id DESC LIMIT $2 OFFSET $3`, [guildId, limit, offset]);
  }

  leaderboard(guildId: string, limit = 5, offset = 0): Promise<RatedPick[]> {
    return this.db.query<RatedPick>(`SELECT ${rated}
      FROM aotw.picks p JOIN aotw.ratings r ON r.pick_id=p.id WHERE p.guild_id=$1 AND p.status='sent'
      GROUP BY p.id ORDER BY average DESC, rating_count DESC, p.id DESC LIMIT $2 OFFSET $3`, [guildId, limit, offset]);
  }

  async leaderboardCount(guildId: string): Promise<number> {
    return (await this.one<{ count: number }>(`SELECT COUNT(*)::int AS count FROM aotw.picks p WHERE p.guild_id=$1 AND p.status='sent'
      AND EXISTS (SELECT 1 FROM aotw.ratings r WHERE r.pick_id=p.id)`, [guildId]))!.count;
  }

  private ratedPick(guildId: string, id: number): Promise<RatedPick | undefined> {
    return this.one<RatedPick>(`SELECT ${rated}
      FROM aotw.picks p LEFT JOIN aotw.ratings r ON r.pick_id=p.id WHERE p.guild_id=$1 AND p.id=$2::bigint AND p.status='sent'
      GROUP BY p.id`, [guildId, id]);
  }

  async ratings(guildId: string, id: number, limit = 20, offset = 0) {
    const pick = await this.ratedPick(guildId, id);
    if (!pick) throw new UserError('That pick is not in this server’s announced history.');
    const ratings = await this.db.query<{ user_id: string; score: number }>(`SELECT user_id,score FROM aotw.ratings WHERE pick_id=$1
      ORDER BY score DESC,user_id COLLATE "C" LIMIT $2 OFFSET $3`, [id, limit, offset]);
    return { pick, ratings };
  }

  async rate(guildId: string, userId: string, score: number, pickId?: number): Promise<RatedPick> {
    if (!Number.isFinite(score) || score < 0 || score > 10) throw new UserError('Choose a rating from 0 to 10.');
    if (pickId !== undefined && (!Number.isSafeInteger(pickId) || pickId < 1)) throw new UserError('Select a picked album from the suggested matches.');
    return this.db.transaction(async db => {
      // A shared lock keeps a rating out of a draw's frozen summary without blocking other ratings.
      await db.query('SELECT 1 FROM aotw.guilds WHERE id=$1 FOR SHARE', [guildId]);
      const store = new Store(db);
      if (pickId === undefined && await store.pending(guildId)) throw new UserError('An album announcement is pending. Please rate it after delivery finishes, or select a previous album.');
      const current = pickId === undefined ? await store.current(guildId) : await store.ratedPick(guildId, pickId);
      if (!current) throw new UserError(pickId === undefined ? 'There is no active album to rate yet.' : 'That pick is not in this server’s announced history. Search again with the album option.');
      await db.query(`INSERT INTO aotw.ratings(pick_id,user_id,score) VALUES ($1,$2,$3)
        ON CONFLICT(pick_id,user_id) DO UPDATE SET score=excluded.score`, [current.id, userId, score]);
      return (await store.ratedPick(guildId, current.id))!;
    });
  }

  async historyCount(guildId: string): Promise<number> {
    return (await this.one<{ count: number }>("SELECT COUNT(*)::int AS count FROM aotw.picks WHERE guild_id=$1 AND status='sent'", [guildId]))!.count;
  }

  async current(guildId: string): Promise<RatedPick | undefined> {
    const row = await this.one<{ id: number }>("SELECT id FROM aotw.picks WHERE guild_id=$1 AND is_history=0 AND status='sent' ORDER BY id DESC LIMIT 1", [guildId]);
    return row ? this.ratedPick(guildId, row.id) : undefined;
  }

  private async requireIdle(guildId: string): Promise<void> {
    if (await this.pending(guildId)) throw new UserError('An announcement is pending. Wait for delivery to finish before changing history or rounds.');
  }

  private validatePeriod(start: number, end: number | null): void {
    if (!Number.isSafeInteger(start) || !Number.isFinite(new Date(start).getTime()) || start > Date.now()) {
      throw new UserError('Start time must be a valid date in the past.');
    }
    if (end !== null && (!Number.isSafeInteger(end) || !Number.isFinite(new Date(end).getTime()) || end <= start || end > Date.now())) {
      throw new UserError('End time must be after the start and no later than now.');
    }
  }

  private async requireUniqueStart(guildId: string, start: number, except = -1): Promise<void> {
    if (await this.one('SELECT 1 FROM aotw.picks WHERE guild_id=$1 AND scheduled_at=$2 AND id!=$3::bigint', [guildId, start, except])) {
      throw new UserError('Another album already has that start time. Choose a different time.');
    }
  }

  async addHistory(guildId: string, userId: string, title: string, artist: string, start: number, end: number): Promise<RatedPick> {
    title = cleanName(title); artist = cleanName(artist);
    validateNames(title, artist);
    this.validatePeriod(start, end);
    return this.locked(guildId, async store => {
      await store.requireIdle(guildId);
      await store.requireUniqueStart(guildId, start);
      const [row] = await store.db.query<{ id: number }>(`INSERT INTO aotw.picks(guild_id,user_id,title,artist,round,scheduled_at,ended_at,is_history,status,nonce)
        VALUES ($1,$2,$3,$4,0,$5,$6,1,'sent',$7) RETURNING id`, [guildId, userId, title, artist, start, end, randomUUID()]);
      return (await store.ratedPick(guildId, row!.id))!;
    });
  }

  async editPick(guildId: string, id: number, changes: { title?: string; artist?: string; start?: number; end?: number; user?: string }): Promise<RatedPick> {
    return this.locked(guildId, async store => {
      await store.requireIdle(guildId);
      const pick = await store.ratedPick(guildId, id);
      if (!pick) throw new UserError('That album was not found in this server. Search again.');
      if (Object.values(changes).every(value => value === undefined)) throw new UserError('Choose at least one field to change.');
      if ((await store.current(guildId))?.id === id && changes.end !== undefined) throw new UserError('The active album ends when the next album is picked.');
      const title = cleanName(changes.title ?? pick.title);
      const artist = cleanName(changes.artist ?? pick.artist);
      const start = changes.start ?? pick.scheduled_at;
      const end = changes.end ?? pick.ended_at;
      validateNames(title, artist);
      store.validatePeriod(start, end);
      await store.requireUniqueStart(guildId, start, id);
      await store.db.query('UPDATE aotw.picks SET title=$1,artist=$2,scheduled_at=$3,ended_at=$4,user_id=$5 WHERE guild_id=$6 AND id=$7',
        [title, artist, start, end, changes.user ?? pick.user_id, guildId, id]);
      return (await store.ratedPick(guildId, id))!;
    });
  }

  async deleteHistory(guildId: string, id: number): Promise<RatedPick> {
    return this.locked(guildId, async store => {
      await store.requireIdle(guildId);
      const pick = await store.ratedPick(guildId, id);
      if (!pick) throw new UserError('That album was not found in this server. Search again.');
      if ((await store.current(guildId))?.id === id) throw new UserError('The active album cannot be deleted from history.');
      await store.db.query('DELETE FROM aotw.picks WHERE guild_id=$1 AND id=$2', [guildId, id]);
      return pick;
    });
  }

  async participantCount(guildId: string): Promise<number> {
    return (await this.one<{ count: number }>('SELECT COUNT(*)::int AS count FROM aotw.participants WHERE guild_id=$1', [guildId]))!.count;
  }

  participantRounds(guildId: string, limit = 10, offset = 0) {
    return this.db.query<{ user_id: string; last_round: number; queued: number }>(`SELECT p.user_id,p.last_round,COUNT(a.id)::int AS queued FROM aotw.participants p
      LEFT JOIN aotw.albums a ON a.guild_id=p.guild_id AND a.user_id=p.user_id WHERE p.guild_id=$1
      GROUP BY p.guild_id,p.user_id ORDER BY p.last_round,p.user_id COLLATE "C" LIMIT $2 OFFSET $3`, [guildId, limit, offset]);
  }

  async setParticipantRound(guildId: string, userId: string, round: number): Promise<void> {
    await this.locked(guildId, async (store, guild) => {
      await store.requireIdle(guildId);
      const current = guild.round;
      if (!Number.isSafeInteger(round) || round < 0 || round > current) throw new UserError(`Choose a round from 0 to ${current}, the current server round.`);
      await store.db.query(`INSERT INTO aotw.participants(guild_id,user_id,last_round) VALUES ($1,$2,$3)
        ON CONFLICT(guild_id,user_id) DO UPDATE SET last_round=excluded.last_round`, [guildId, userId, round]);
    });
  }

  async markSent(id: number, messageId: string, channelId?: string): Promise<void> {
    await this.db.query("UPDATE aotw.picks SET status='sent', message_id=$1, message_channel_id=COALESCE($2,message_channel_id) WHERE id=$3", [messageId, channelId ?? null, id]);
  }

  async markRerollNotice(id: number, messageId: string): Promise<void> {
    await this.db.query('UPDATE aotw.picks SET reroll_notice_id=$1 WHERE id=$2', [messageId, id]);
  }

  async markSummaryPage(id: number, pagesSent: number): Promise<void> {
    await this.db.query('UPDATE aotw.picks SET summary_pages_sent=$1 WHERE id=$2', [pagesSent, id]);
  }

  async reserveNow(guildId: string, now = Date.now(), choose: (size: number) => number = randomInt, rerolledBy?: string): Promise<Pick> {
    return this.locked(guildId, async (store, guild) => {
      if (!guild.enabled || !guild.channel_id || !guild.role_id) throw new UserError('Run /aotw admin setup to enable announcements first.');
      if (await store.pending(guildId)) throw new UserError('An announcement is awaiting delivery. Wait for it to finish before rerolling.');
      const result = await store.draw(guild, now, choose);
      if (!result) throw new UserError('No albums are queued. Add one with /aotw queue add first.');
      if (rerolledBy) {
        await store.db.query('UPDATE aotw.picks SET rerolled_by=$1 WHERE id=$2', [rerolledBy, result.id]);
        result.rerolled_by = rerolledBy;
      }
      // A manual draw at/after a due slot satisfies it; avoid a second draw on the next tick.
      if (guild.next_run !== null && guild.next_run <= now) {
        await store.db.query('UPDATE aotw.guilds SET next_run=$1 WHERE id=$2', [nextRun(guild, now), guildId]);
      }
      return result;
    });
  }

  async reserveDue(guildId: string, now: number, choose: (size: number) => number = randomInt): Promise<Pick | undefined> {
    return this.locked(guildId, async (store, guild) => {
      if (!guild.enabled || await store.pending(guildId) || guild.next_run === null || guild.next_run > now) return undefined;
      // One catch-up after downtime, never a burst of historical announcements.
      await store.db.query('UPDATE aotw.guilds SET next_run=$1 WHERE id=$2', [nextRun(guild, now), guildId]);
      return store.draw(guild, guild.next_run, choose);
    });
  }

  private async draw(guild: Guild, scheduledAt: number, choose: (size: number) => number): Promise<Pick | undefined> {
    const guildId = guild.id;
    const participants = await this.db.query<{ user_id: string; last_round: number }>(`SELECT p.user_id, p.last_round FROM aotw.participants p
      WHERE p.guild_id=$1 AND EXISTS (SELECT 1 FROM aotw.albums a WHERE a.guild_id=p.guild_id AND a.user_id=p.user_id)
      ORDER BY p.user_id COLLATE "C"`, [guildId]);
    if (!participants.length) return undefined;
    let round = guild.round;
    let eligible = participants.filter(p => p.last_round < round);
    if (!eligible.length) {
      round++;
      await this.db.query('UPDATE aotw.guilds SET round=$1 WHERE id=$2', [round, guildId]);
      eligible = participants;
    }
    const user = eligible[choose(eligible.length)];
    if (!user) throw new Error('Random selector returned an invalid user index.');
    // Each user's queue is first-in, first-out: their oldest submission is picked.
    const album = (await this.albums(guildId, user.user_id))[0];
    if (!album) throw new Error('Selected user has no queued albums.');
    await this.db.query('UPDATE aotw.participants SET last_round=$1 WHERE guild_id=$2 AND user_id=$3', [round, guildId, user.user_id]);
    await this.db.query('DELETE FROM aotw.albums WHERE id=$1', [album.id]);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 24);
    const previous = await this.current(guildId);
    // Freeze the outgoing album's final ratings in the same transaction as the new draw.
    const summary: AlbumSummary | null = previous ? {
      title: previous.title, artist: previous.artist, user_id: previous.user_id,
      average: previous.average, rating_count: previous.rating_count,
      ratings: await this.db.query<{ user_id: string; score: number }>('SELECT user_id,score FROM aotw.ratings WHERE pick_id=$1 ORDER BY score DESC, user_id COLLATE "C"',
        [previous.id]),
    } : null;
    // Preserve the existing timestamp uniqueness constraint for draws in the same millisecond.
    while (await this.one('SELECT 1 FROM aotw.picks WHERE guild_id=$1 AND scheduled_at=$2', [guildId, scheduledAt])) scheduledAt++;
    if (previous) await this.db.query('UPDATE aotw.picks SET ended_at=$1 WHERE id=$2', [scheduledAt, previous.id]);
    await this.db.query(`INSERT INTO aotw.picks(guild_id,user_id,title,artist,round,scheduled_at,nonce,summary_json)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [guildId, user.user_id, album.title, album.artist, round, scheduledAt, nonce, summary ? JSON.stringify(summary) : null]);
    return this.pending(guildId);
  }
}
