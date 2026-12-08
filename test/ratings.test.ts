import assert from 'node:assert/strict';
import { test, onTestFinished } from 'bun:test';
import type { ButtonInteraction } from 'discord.js';
import { Store } from '../src/store.js';
import { memoryDb, memoryStore } from './pglite.js';
import { albumPage, handlePageButton, ratingsPage, ratingText } from '../src/pages.js';

async function publish(store: Store, guild = 'g', title = 'Album') {
  await store.addAlbum(guild, 'submitter', title, 'Artist');
  const pick = (await store.reserveDue(guild, (await store.guild(guild)).next_run!))!;
  await store.markSent(pick.id, 'message');
  return pick;
}

test('ratings are visible right away, including for the active album, and stay per server', async () => {
  const store = await memoryStore();
  for (const guild of ['g', 'other']) await store.configure(guild, 'channel', 'role', undefined, 0);
  const first = await publish(store);
  await store.rate('g', 'a', 7.5);
  await publish(store, 'other');
  const current = (await store.history('g'))[0]!;
  assert.match(ratingText(current), /7.50\/10 \(1 rating\)/);
  assert.match((await albumPage(store, 'g', 'a', 'history')).embeds[0]!.toJSON().description!, /7.50\/10/);
  assert.equal(await store.leaderboardCount('g'), 1);
  assert.match((await ratingsPage(store, 'g', 'a', first.id)).embeds[0]!.toJSON().description!, /<@a>: 7.5\/10/);
  await assert.rejects(() => store.ratings('other', first.id), /this server/);
  const second = await publish(store, 'g', 'Next');
  await store.rate('g', 'a', 2);
  assert.equal((await store.ratings('g', second.id)).ratings[0]?.score, 2);
  await store.rate('g', 'a', 9, first.id);
  assert.equal((await store.ratings('g', first.id)).ratings[0]?.score, 9);
});

test('individual ratings paginate in descending score order and protect the requesting user', async () => {
  const store = await memoryStore();
  await store.configure('g', 'channel', 'role', undefined, 0);
  const first = await publish(store);
  for (let i = 0; i < 21; i++) await store.rate('g', `user${i}`, i / 2);
  await publish(store, 'g', 'Next');
  const page = await ratingsPage(store, 'g', 'owner', first.id);
  const description = page.embeds[0]!.toJSON().description!;
  assert.match(description, /<@user20>: 10\/10\n<@user19>: 9.5\/10/);
  assert.doesNotMatch(description, /<@user0>:/);
  assert.deepEqual(page.allowedMentions, { parse: [] });
  let updated = false;
  let denied = false;
  const interaction = {
    inGuild: () => true, guildId: 'g', user: { id: 'owner' },
    customId: `aotw:ratings:owner:${first.id}:2`, deferUpdate: async () => {},
    editReply: async (payload: typeof page) => {
      updated = true;
      assert.match(payload.embeds[0]!.toJSON().description!, /<@user0>: 0\/10/);
      assert.match(payload.embeds[0]!.toJSON().footer!.text, /Page 2 of 2/);
      assert.ok(payload.components[0]!.toJSON().components[1]!.disabled);
    },
    reply: async () => { denied = true; },
  } as unknown as ButtonInteraction;
  await handlePageButton(interaction, store);
  assert.ok(updated);
  updated = false;
  Object.assign(interaction, { user: { id: 'stranger' } });
  await handlePageButton(interaction, store);
  assert.ok(denied);
  assert.equal(updated, false);
});

test('rating a previous pick updates only that user and pick, with server and delivery checks', async () => {
  const store = await memoryStore();
  for (const guild of ['g', 'other']) await store.configure(guild, 'channel', 'role', undefined, 0);
  const first = await publish(store, 'g', 'Previous');
  await store.rate('g', 'a', 2);
  await store.rate('g', 'b', 8);
  const latest = await publish(store, 'g', 'Current');
  await store.rate('g', 'a', 3);
  const updated = await store.rate('g', 'a', 10, first.id);
  assert.equal(updated.id, first.id);
  assert.equal(updated.average, 9);
  assert.equal(updated.rating_count, 2);
  assert.equal((await store.history('g'))[0]?.id, latest.id);
  assert.equal((await store.history('g'))[0]?.average, 3);
  assert.equal((await store.leaderboard('g'))[0]?.id, first.id);
  const other = await publish(store, 'other');
  for (const id of [other.id, 999999]) await assert.rejects(() => store.rate('g', 'a', 5, id), /this server/);
  for (const id of [0, -1, 1.5, NaN]) await assert.rejects(() => store.rate('g', 'a', 5, id), /suggested matches/);
  await store.addAlbum('g', 'submitter', 'Pending', 'Artist');
  const pending = await store.reserveNow('g');
  const snapshot = pending.summary_json;
  await assert.rejects(() => store.rate('g', 'a', 5, pending.id), /announced history/);
  await assert.rejects(() => store.rate('g', 'a', 5), /pending/);
  assert.equal((await store.rate('g', 'a', 7, latest.id)).average, 7);
  assert.equal((await store.pending('g'))?.summary_json, snapshot, 'previously captured summaries remain snapshots');
});

test('ratings accept endpoints and decimals, update one vote, and stay with their album and server', async () => {
  const store = await memoryStore();
  for (const guild of ['g', 'other']) await store.configure(guild, 'channel', 'role', undefined, 0);
  await assert.rejects(() => store.rate('g', 'a', 5), /no active album/);
  const first = await publish(store);
  for (const score of [-1, 11, NaN, Infinity]) await assert.rejects(() => store.rate('g', 'a', score), /0 to 10/);
  assert.equal((await store.rate('g', 'a', 0)).average, 0);
  assert.equal((await store.rate('g', 'b', 10)).average, 5);
  const updated = await store.rate('g', 'a', 7.5);
  assert.equal(updated.average, 8.75);
  assert.equal(updated.rating_count, 2);
  await publish(store, 'other');
  await store.rate('other', 'a', 1);
  await publish(store, 'g', 'Next');
  await store.rate('g', 'a', 3);
  assert.equal((await store.history('g'))[1]?.id, first.id);
  assert.equal((await store.history('g'))[1]?.average, 8.75);
  assert.equal((await store.history('g'))[0]?.average, 3);
  assert.equal((await store.history('other'))[0]?.average, 1);
});

test('leaderboard orders by average then vote count, includes the active album, excludes unrated picks, and preserves ratings across rerolls', async () => {
  const store = await memoryStore();
  await store.configure('g', 'channel', 'role', undefined, 0);
  await publish(store, 'g', 'Unrated');
  await publish(store, 'g', 'One vote');
  await store.rate('g', 'a', 8);
  await publish(store, 'g', 'Two votes');
  await store.rate('g', 'a', 8);
  await store.rate('g', 'b', 8);
  await publish(store, 'g', 'Winner');
  await store.rate('g', 'a', 10);
  assert.deepEqual((await store.leaderboard('g')).map(p => p.title), ['Winner', 'Two votes', 'One vote']);
  assert.equal(await store.leaderboardCount('g'), 3);
  assert.equal((await store.leaderboard('g', 1, 1))[0]?.title, 'Two votes');
  await store.addAlbum('g', 'submitter', 'Replacement', 'Artist');
  const reroll = await store.reserveNow('g');
  await assert.rejects(() => store.rate('g', 'a', 1), /pending/);
  await store.markSent(reroll.id, 'message');
  assert.equal((await store.history('g'))[0]?.average, null);
  assert.equal((await store.history('g'))[0]?.rating_count, 0);
  assert.equal(await store.leaderboardCount('g'), 3);
  assert.equal((await store.history('g'))[1]?.title, 'Winner');
  assert.equal((await store.history('g'))[1]?.average, 10);
});

test('button pagination updates the original result and protects the requesting user', async () => {
  const store = await memoryStore();
  await store.configure('g', 'channel', 'role', undefined, 0);
  for (let i = 1; i <= 7; i++) { await publish(store, 'g', `Album ${i}`); await store.rate('g', 'a', i); }
  for (const kind of ['history', 'leaderboard'] as const) {
    const first = await albumPage(store, 'g', 'owner', kind);
    const buttons = first.components[0]!.toJSON().components;
    assert.equal(buttons[0]!.disabled, true);
    assert.equal(buttons[1]!.disabled, false);
    let updates = 0;
    let denied = false;
    const interaction = {
      inGuild: () => true, guildId: 'g', user: { id: 'owner' },
      customId: `aotw:${kind}:owner:2`, deferUpdate: async () => {},
      editReply: async (payload: typeof first) => {
        updates++;
        assert.match(payload.embeds[0]!.toJSON().footer!.text, /Page 2 of 2/);
        const lastButtons = payload.components[0]!.toJSON().components;
        assert.equal(lastButtons[0]!.disabled, false);
        assert.equal(lastButtons[1]!.disabled, true);
        assert.match(payload.embeds[0]!.toJSON().description!, /1.00\/10/);
      },
      reply: async () => { denied = true; },
    } as unknown as ButtonInteraction;
    await handlePageButton(interaction, store);
    assert.equal(updates, 1);
    Object.assign(interaction, { user: { id: 'someone-else' } });
    await handlePageButton(interaction, store);
    assert.equal(denied, true);
    assert.equal(updates, 1);
  }
  const empty = await albumPage(store, 'empty', 'owner', 'leaderboard', 99);
  assert.match(empty.embeds[0]!.toJSON().description!, /No rated albums/);
  assert.ok(empty.components[0]!.toJSON().components.every(button => button.disabled));
});

test('rating data survives restarting the bot', async () => {
  const db = await memoryDb();
  onTestFinished(() => db.close());
  const store = await Store.open(db);
  await store.configure('g', 'channel', 'role', undefined, 0);
  await publish(store);
  await store.rate('g', 'a', 9);
  const reopened = await Store.open(db);
  assert.equal((await reopened.history('g'))[0]?.average, 9);
});
