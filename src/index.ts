import { Client, Events, GatewayIntentBits } from 'discord.js';
import { requiredEnv, portFromEnv } from './config.js';
import { Store } from './store.js';
import { discordDelivery, handleCommand, recordMember } from './discord.js';
import { handlePageButton } from './pages.js';
import { Scheduler } from './scheduler.js';
import { createApp } from './http.js';
import { handleAutocomplete } from './autocomplete.js';
import { postgresDb } from './db.js';

const token = requiredEnv('DISCORD_TOKEN');
const port = portFromEnv();
const store = await Store.open(postgresDb(requiredEnv('DATABASE_URL')));
console.log('Database records:', (await store.db.query(`SELECT (SELECT COUNT(*)::int FROM aotw.guilds) AS servers,
  (SELECT COUNT(*)::int FROM aotw.albums) AS queued_albums, (SELECT COUNT(*)::int FROM aotw.picks) AS picks,
  (SELECT COUNT(*)::int FROM aotw.ratings) AS ratings`))[0]);
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const scheduler = new Scheduler(store, discordDelivery(client));
let stopping = false;
const interactions = new Set<Promise<void>>();
const track = (work: Promise<void>, failure: string) => {
  const tracked = work.catch(error => console.error(failure, error));
  interactions.add(tracked);
  void tracked.finally(() => interactions.delete(tracked));
};
client.once(Events.ClientReady, ready => {
  if (stopping) return;
  console.log(`Connected as ${ready.user.tag}`);
  scheduler.start();
});
client.on(Events.InteractionCreate, interaction => {
  if (stopping) return;
  let work: Promise<void> | undefined;
  if (interaction.isAutocomplete()) {
    work = handleAutocomplete(interaction, store);
  } else if (interaction.isButton()) {
    track(recordMember(interaction, store), 'Member update failed');
    work = handlePageButton(interaction, store);
  } else if (interaction.isChatInputCommand()) {
    track(recordMember(interaction, store), 'Member update failed');
    work = handleCommand(interaction, store, scheduler);
  }
  if (work) track(work, 'Interaction failed');
});
client.on(Events.Error, error => console.error('Discord client error', error));
const server = createApp(() => !stopping && client.isReady()).listen(port, () => console.log(`Health endpoint listening on :${port}`));
server.on('error', error => { console.error('HTTP server failed', error); requestShutdown(1); });
async function shutdown(code: number) {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(code || 1), 15_000);
  deadline.unref();
  await scheduler.stop();
  await Promise.allSettled(interactions);
  await client.destroy();
  await new Promise<void>(resolve => server.close(() => resolve()));
  await store.close();
  clearTimeout(deadline);
  process.exitCode = code;
}
function requestShutdown(code: number) {
  void shutdown(code).catch(error => { console.error('Shutdown failed', error); process.exit(1); });
}
process.once('SIGINT', () => requestShutdown(0));
process.once('SIGTERM', () => requestShutdown(0));
try {
  await client.login(token);
} catch (error) {
  console.error('Discord login failed', error);
  await shutdown(1);
}
