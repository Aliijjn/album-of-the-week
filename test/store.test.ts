import assert from 'node:assert/strict';
import { test, onTestFinished } from 'bun:test';
import { Store } from '../src/store.js';
import { memoryDb, memoryStore } from './pglite.js';

const start = Date.parse('2026-09-18T10:00:00Z');
async function fixture() {
  const store = await memoryStore();
  await store.configure('guild', 'channel', 'role', undefined, start);
  return store;
}
async function pick(store: Store) {
  const result = (await store.reserveDue('guild', (await store.guild('guild')).next_run!, () => 0))!;
  assert.ok(result);
  await store.markSent(result.id, `message-${result.id}`);
  return result;
}

test('limits, normalization, ownership and server isolation', async () => {
  const store = await fixture();
  const first = await store.addAlbum('guild', 'alice', '  Album   One  ', 'ARTIST');
  assert.equal(first.title, 'Album One');
  await assert.rejects(() => store.addAlbum('guild', 'alice', 'album one', 'artist'), /already in your queue/);
  for (let i = 0; i < 4; i++) await store.addAlbum('guild', 'alice', `Album ${i}`, 'Artist');
  await assert.rejects(() => store.addAlbum('guild', 'alice', 'Sixth', 'Artist'), /5 albums/);
  await assert.rejects(() => store.addAlbum('guild', 'bob', ' ', 'Artist'), /1-150/);
  await assert.rejects(() => store.addAlbum('guild', 'bob', 'a'.repeat(151), 'Artist'), /1-150/);
  assert.equal(await store.removeAlbum('guild', 'bob', first.id), false);
  assert.equal(await store.removeAlbum('other', 'alice', first.id), false);
  await store.addAlbum('other', 'alice', 'Album One', 'Artist');
  assert.equal((await store.albums('other', 'alice')).length, 1);
  assert.equal(await store.removeAlbum('guild', 'alice', first.id), true);
  assert.equal((await store.albums('guild', 'alice')).length, 4);
});

test('draw is user-first and users cannot repeat before the round completes', async () => {
  const store = await fixture();
  for (let i = 0; i < 5; i++) await store.addAlbum('guild', 'alice', `A${i}`, 'Artist');
  await store.addAlbum('guild', 'bob', 'B', 'Artist');
  const sizes: number[] = [];
  const first = (await store.reserveDue('guild', (await store.guild('guild')).next_run!, size => { sizes.push(size); return 0; }))!;
  assert.deepEqual(sizes, [2]);
  assert.equal(first.user_id, 'alice');
  await store.markSent(first.id, 'message');
  assert.equal((await pick(store)).user_id, 'bob');
  const third = await pick(store);
  assert.equal(third.user_id, 'alice');
  assert.equal(third.round, 2);
  assert.equal((await store.history('other')).length, 0);
});

test('each user queue is first-in, first-out, and renaming keeps an album’s place', async () => {
  const store = await fixture();
  const first = await store.addAlbum('guild', 'alice', 'First', 'Artist');
  await store.addAlbum('guild', 'alice', 'Second', 'Artist');
  await store.addAlbum('guild', 'alice', 'Third', 'Artist');
  await store.rename('guild', 'alice', false, 'queue', first.id, 'First (Renamed)');
  assert.deepEqual([await pick(store), await pick(store), await pick(store)].map(p => p.title), ['First (Renamed)', 'Second', 'Third']);
});

test('late joiners get one current-round turn, without historical catch-up', async () => {
  const store = await fixture();
  for (const user of ['alice', 'bob']) {
    await store.addAlbum('guild', user, 'One', 'Artist');
    await store.addAlbum('guild', user, 'Two', 'Artist');
  }
  assert.equal((await pick(store)).user_id, 'alice');
  await store.addAlbum('guild', 'charlie', 'One', 'Artist');
  await store.addAlbum('guild', 'charlie', 'Two', 'Artist');
  assert.equal((await pick(store)).user_id, 'bob');
  const late = await pick(store);
  assert.equal(late.user_id, 'charlie');
  assert.equal(late.round, 1);
  assert.equal((await pick(store)).round, 2);
});

test('removing and re-adding a queue does not reset participation', async () => {
  const store = await fixture();
  await store.addAlbum('guild', 'alice', 'A', 'Artist');
  await store.addAlbum('guild', 'bob', 'B', 'Artist');
  assert.equal((await pick(store)).user_id, 'alice');
  await store.removeMember('guild', 'alice');
  await store.addAlbum('guild', 'alice', 'New', 'Artist');
  assert.equal((await pick(store)).user_id, 'bob');
});

test('empty schedules advance, paused servers do not draw, and downtime catches up once', async () => {
  const store = await fixture();
  const due = (await store.guild('guild')).next_run!;
  assert.equal(await store.reserveDue('guild', due - 1), undefined);
  assert.equal(await store.reserveDue('guild', due), undefined);
  assert.ok((await store.guild('guild')).next_run! > due);
  await store.addAlbum('guild', 'alice', 'A', 'Artist');
  await store.pause('guild');
  assert.equal(await store.reserveDue('guild', due + 30 * 86400000), undefined);
  await store.configure('guild', 'channel', 'role', undefined, start);
  const now = due + 30 * 86400000;
  assert.ok(await store.reserveDue('guild', now));
  assert.ok((await store.guild('guild')).next_run! > now);
  assert.equal(await store.reserveDue('guild', now), undefined);
});

test('failed selection rolls back all changes', async () => {
  const store = await fixture();
  await store.addAlbum('guild', 'alice', 'A', 'Artist');
  const due = (await store.guild('guild')).next_run!;
  await assert.rejects(() => store.reserveDue('guild', due, () => 99), /invalid user/);
  assert.equal((await store.guild('guild')).next_run, due);
  assert.equal((await store.albums('guild', 'alice')).length, 1);
  assert.equal(await store.pending('guild'), undefined);
});

test('pending picks and fairness survive restarting the bot', async () => {
  const db = await memoryDb();
  onTestFinished(() => db.close());
  let store = await Store.open(db);
  await store.configure('guild', 'channel', 'role', undefined, start);
  await store.addAlbum('guild', 'alice', 'A', 'Artist');
  await store.addAlbum('guild', 'alice', 'A2', 'Artist');
  await store.addAlbum('guild', 'bob', 'B', 'Artist');
  const pending = (await store.reserveDue('guild', (await store.guild('guild')).next_run!, () => 0))!;
  store = await Store.open(db);
  assert.equal((await store.pending('guild'))?.nonce, pending.nonce);
  assert.equal((await store.albums('guild', 'alice')).length, 1);
  assert.equal((await store.history('guild')).length, 0);
  assert.equal(await store.reserveDue('guild', (await store.guild('guild')).next_run!), undefined);
  await store.markSent(pending.id, 'sent');
  assert.equal((await pick(store)).user_id, 'bob');
});

test('reroll adds a new pick, preserves all history and the schedule, and uses fair turns', async () => {
  const store = await fixture();
  for (const user of ['alice', 'bob', 'charlie']) await store.addAlbum('guild', user, user, 'Artist');
  const older = await pick(store);
  const current = await pick(store);
  await store.markSent(current.id, 'announcement', 'original-channel');
  const next = (await store.guild('guild')).next_run;
  const replacement = await store.reserveNow('guild', current.scheduled_at + 1000, () => 0);
  assert.notEqual(replacement.id, current.id);
  assert.equal(replacement.user_id, 'charlie');
  assert.equal(replacement.message_id, null);
  assert.equal(replacement.message_channel_id, null);
  assert.equal(replacement.scheduled_at, current.scheduled_at + 1000);
  assert.equal((await store.guild('guild')).next_run, next);
  await assert.rejects(() => store.reserveNow('guild'), /awaiting delivery/);
  await store.markSent(replacement.id, 'announcement');
  assert.deepEqual((await store.history('guild')).map(p => p.id), [replacement.id, current.id, older.id]);
  assert.equal((await store.history('guild'))[0]?.title, 'charlie');
  assert.equal((await store.albums('guild', 'bob')).length, 0);
});

test('now can make the first pick, while empty and paused rerolls leave the current pick intact', async () => {
  const store = await fixture();
  await store.addAlbum('guild', 'alice', 'A', 'Artist');
  const next = (await store.guild('guild')).next_run;
  const first = await store.reserveNow('guild', start, () => 0);
  await store.markSent(first.id, 'message');
  assert.equal((await store.guild('guild')).next_run, next);
  await assert.rejects(() => store.reserveNow('guild'), /No albums/);
  assert.equal((await store.history('guild'))[0]?.title, 'A');
  assert.equal(await store.pending('guild'), undefined);
  await store.pause('guild');
  await assert.rejects(() => store.reserveNow('guild'), /enable announcements/);
  assert.equal((await store.history('guild'))[0]?.title, 'A');
});

test('a manual draw at the due time satisfies that slot without a duplicate scheduled draw', async () => {
  const store = await fixture();
  await store.addAlbum('guild', 'alice', 'A', 'Artist');
  await store.addAlbum('guild', 'bob', 'B', 'Artist');
  const due = (await store.guild('guild')).next_run!;
  const manual = await store.reserveNow('guild', due, () => 0);
  await store.markSent(manual.id, 'message');
  assert.ok((await store.guild('guild')).next_run! > due);
  assert.equal(await store.reserveDue('guild', due), undefined);
  assert.equal((await store.albums('guild', 'bob')).length, 1);
});

test('changing channels resets pending delivery progress without changing the saved draw', async () => {
  const store = await fixture();
  await store.addAlbum('guild', 'alice', 'Album', 'Artist');
  const pending = await store.reserveNow('guild', start, () => 0, 'admin');
  await store.markRerollNotice(pending.id, 'notice');
  await store.markSummaryPage(pending.id, 2);
  await store.configure('guild', 'channel', 'role', undefined, start);
  assert.equal((await store.pending('guild'))!.summary_pages_sent, 2, 'same-channel updates keep progress');
  await store.configure('guild', 'new-channel', 'role', undefined, start);
  const retry = (await store.pending('guild'))!;
  assert.equal(retry.id, pending.id);
  assert.equal(retry.nonce, pending.nonce);
  assert.equal(retry.rerolled_by, 'admin');
  assert.equal(retry.reroll_notice_id, null);
  assert.equal(retry.summary_pages_sent, 0);
});

test('member names and avatars are upserted for the website', async () => {
  const store = await memoryStore();
  await store.upsertMember('u', 'Old', null, 1);
  await store.upsertMember('u', 'New', 'https://cdn.example/avatar.png', 2);
  assert.deepEqual(await store.db.query('SELECT * FROM aotw.members'), [{ user_id: 'u', name: 'New', avatar_url: 'https://cdn.example/avatar.png', updated_at: 2 }]);
});
