# Album of the week

A Discord bot that gives each server one shared album to listen to each week. Default schedule: Sunday at 12:00 UTC/GMT.
Uses Bun, TypeScript, Express, discord.js and Postgres. Vibe coded for 99% by Astra :))

## Run in WSL

Install **Bun 1.4.3 or newer** in WSL using the [Bun installation instructions](https://bun.com/docs/installation). The tested version is recorded in `.bun-version`. From this project directory in Ubuntu:

```bash
bun install --frozen-lockfile
cp .env.example .env
```

1. Create an application and bot in the [Discord Developer Portal](https://discord.com/developers/applications). Put its bot token in `DISCORD_TOKEN` and application ID in `DISCORD_APPLICATION_ID` in `.env`. Keep the token private.
2. Install the bot in your server with the `bot` and `applications.commands` scopes. Grant **View Channel**, **Send Messages** and **Embed Links** in the announcement channel. No privileged gateway intents are needed.
3. Create a mentionable role named `album-of-the-week` (or choose another role during setup). Alternatively, allow the bot **Mention Everyone** in that channel. The bot restricts announcement mentions to the configured role.
4. Put a Postgres connection string in `DATABASE_URL`, for example a [Neon](https://neon.tech) database (use its pooled connection string). On startup the bot creates its tables in the `aotw` schema if they do not exist yet; it does not touch other schemas.
5. Optionally set `DISCORD_GUILD_ID` to your test server ID for server-scoped commands. Leave it empty for global registration. Registration replaces this application's commands in the selected scope; it is intentionally separate from startup.
6. Register and start:

```bash
bun run register
bun run dev
```

In Discord, run `/aotw admin setup channel:#album-club`. The account configuring the bot needs **Manage Server**. The role defaults to `album-of-the-week`; if there are duplicate roles with that name, select the intended role explicitly. Submit your first album with `/aotw queue add`.

For a compiled production run:

```bash
bun run build
bun run start
```

## Commands

| Command | Purpose |
| --- | --- |
| `/aotw help` | Browse Listen & rate, Your queue and Admin help using section buttons |
| `/aotw queue add title artist` | Add a submission, up to five queued albums per user per server |
| `/aotw timezone [timezone]` | Set your personal timezone for album pickers; omit to reset to the server setting |
| `/aotw queue list` | View your queued albums |
| `/aotw queue rename album title [artist]` | Rename a queued album (submitter or Manage Server required) |
| `/aotw queue remove album` | Remove an album you own in this server |
| `/aotw current` | View the latest successfully announced album |
| `/aotw history [page]` | Browse albums and average ratings with Previous/Next buttons, five per page |
| `/aotw rate score [album]` | Rate the active album or a previous pick from 0 to 10, updating your existing rating |
| `/aotw leaderboard` | Browse rated albums ranked by average score with Previous/Next buttons |
| `/aotw ratings album` | Look back at individual scores for a previous pick, highest first, with Previous/Next buttons |
| `/aotw status` | View schedule, channel, role, round and delivery status |
| `/aotw admin reroll` | Immediately draw, announce and record a new album (Manage Server required) |
| `/aotw admin setup channel [role] [day] [time] [timezone]` | Configure or resume weekly announcements |
| `/aotw admin pause` | Pause announcements while keeping queues and history |
| `/aotw admin add-history title artist start end user` | Import a past album without changing the active album, queue, schedule or round counters |
| `/aotw admin edit album [title] [artist] [start] [end] [user]` | Edit a historical or active album, preserving ratings; the active album cannot have an end time |
| `/aotw admin delete-history album` | Delete a past album and all its ratings; cannot delete the active album |
| `/aotw admin rounds` | Browse each participant’s last selected round, queue count and eligibility |
| `/aotw admin set-round user round` | Set a user’s last selected round, from 0 through the current server round |


Ratings and averages are visible right away, also for the active album, so the bot and the website show the same scores. Individual scores are available through `/aotw ratings album:<selection>`. Previous ratings can still be updated with `/aotw rate score:8.5 album:<selection>`.

The `album` option is a searchable picker: type part of the title or artist, then select a suggestion. It shows up to 25 matches; narrow your search to find older albums. Rename only offers queued albums. Admin edit offers historical and active albums. Picked albums include their selection date and time in your saved timezone (or the server timezone by default), formatted using your Discord language to distinguish repeat picks. Only entries you can change are suggested. Omit `album` when rating the active album.

For queue rename, the artist is unchanged if omitted. Editing an announced album requires `/aotw admin edit`; existing ratings are preserved. Previously sent Discord messages and captured summaries are not edited.

## Deploy to Railway

Deploy the repository using its Dockerfile. All data lives in Postgres, so the service needs no volume. Set these service variables:

```text
DISCORD_TOKEN=<your bot token>
DATABASE_URL=<your Postgres connection string>
```

Keep one replica and disable service sleeping. Leave the start command unset to use the Dockerfile's command. If configuring an HTTP health check, use `/readyz`. Register commands locally using the steps above, then redeploy after saving the variables. Startup logs show record counts, so you can check that the bot is using the database you expect.

Local Docker Compose reads `DATABASE_URL` from `.env`:

```bash
docker compose up --build -d
```

### Sharing the database

Other applications, such as a website, may read and write the same `aotw` tables. Every transaction that changes a server's queue, participants, picks or rounds first makes sure the server's row exists (`INSERT INTO aotw.guilds(id) VALUES ($1) ON CONFLICT DO NOTHING`) and then locks it with `SELECT ... FROM aotw.guilds WHERE id=$1 FOR UPDATE`. Other writers must follow the same rule. Writes that only change ratings need no lock. The bot records each user's server display name and avatar in `aotw.members` whenever they use a command or button.

## Moving from SQLite

Earlier versions stored everything in a SQLite file. To copy that data into Postgres, stop the old bot, copy its database file (for example `album-of-the-week.sqlite` or `aotw.sqlite` from the Railway volume) to your machine, set `DATABASE_URL` in `.env` and run:

```bash
bun run migrate:sqlite ./album-of-the-week.sqlite
```

The script creates the tables if needed and copies servers, participants, queued albums, picks, ratings and timezone preferences in one transaction, keeping their IDs. It refuses to run if any of those tables already contain rows, so it cannot mix two databases. Start the new bot once the copy has finished.

Discord does not expose your device timezone to bots. Set `/aotw timezone timezone:Europe/Amsterdam` once to personalize picker times across servers. Daylight saving is handled automatically; the UTC offset is shown to avoid ambiguity. This does not change the weekly schedule.
