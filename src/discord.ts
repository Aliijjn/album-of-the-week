import { parseHistoryTime } from './admin.js';
import { parseAlbum } from './autocomplete.js';
import { helpReply } from './commands.js';
import {
  Client, DiscordAPIError, EmbedBuilder, MessageFlags, PermissionFlagsBits,
  type ButtonInteraction, type ChatInputCommandInteraction,
} from 'discord.js';
import type { Delivery, Scheduler } from './scheduler.js';
import { createHash } from 'node:crypto';
import { Store, UserError, type AlbumSummary } from './store.js';

import { albumText, ratingText, albumPage, ratingsPage, roundsPage } from './pages.js';

export function discordDelivery(client: Client): Delivery {
  return {
    available: id => client.isReady() && (client.guilds.cache.get(id)?.available ?? false),
    async isMember(guildId, userId) {
      try {
        await client.guilds.cache.get(guildId)!.members.fetch({ user: userId, force: true });
        return true;
      } catch (error) {
        if (error instanceof DiscordAPIError && error.code === 10007) return false;
        throw error;
      }
    },
    async send(guild, pick, noticeSent, summaryPageSent) {
      const channel = await client.channels.fetch(guild.channel_id!);
      if (!channel || !channel.isTextBased() || channel.isDMBased() || !channel.isSendable() || channel.guildId !== guild.id) {
        throw new Error('The configured announcement channel is unavailable. Run /aotw admin setup.');
      }
      const role = guild.role_id ? await channel.guild.roles.fetch(guild.role_id) : null;
      const me = await channel.guild.members.fetchMe();
      const permissions = channel.permissionsFor(me);
      if (!role || role.id === guild.id || !permissions?.has([
        PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks,
      ]) || (!role.mentionable && !permissions.has(PermissionFlagsBits.MentionEveryone))) {
        throw new Error('Announcement permissions or ping role need repair. Run /aotw admin setup.');
      }
      if (pick.rerolled_by && !pick.reroll_notice_id) {
        const notice = await channel.send({
          content: `<@${pick.rerolled_by}> rerolled...`,
          allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
          nonce: `r${pick.nonce}`, enforceNonce: true,
        });
        await noticeSent?.(notice.id);
      }
      if (pick.summary_json) {
        const summary = JSON.parse(pick.summary_json) as AlbumSummary;
        const pages = Math.max(1, Math.ceil(summary.ratings.length / 30));
        for (let page = pick.summary_pages_sent ?? 0; page < pages; page++) {
          const ratings = summary.ratings.slice(page * 30, (page + 1) * 30);
          await channel.send({
            embeds: [new EmbedBuilder().setColor(0x815ac0).setTitle('Previous album - final ratings')
              .setDescription(`${albumText(summary)}\nSubmitted by <@${summary.user_id}>\nAverage: ${summary.average === null ? 'No ratings' : `${summary.average.toFixed(2)}/10 (${summary.rating_count} ratings)`}\n\n${ratings.map(r => `<@${r.user_id}>: ${r.score}/10`).join('\n') || 'No ratings were submitted.'}`)
              .setFooter({ text: `Ratings summary · Page ${page + 1} of ${pages}` })],
            allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
            nonce: createHash('sha256').update(`${pick.nonce}:summary:${page}`).digest('hex').slice(0, 24),
            enforceNonce: true,
          });
          await summaryPageSent?.(page + 1);
        }
      }
      const payload = {
        content: `<@&${role.id}> this week’s album is here!`,
        embeds: [new EmbedBuilder().setColor(0x815ac0).setTitle('Album of the week')
          .setDescription(albumText(pick)).addFields({ name: 'Submitted by', value: `<@${pick.user_id}>` })
          .setFooter({ text: `Round ${pick.round}` }).setTimestamp(pick.scheduled_at)],
        allowedMentions: { parse: [] as [], roles: [role.id], users: [], repliedUser: false },
      };
      const message = await channel.send({ ...payload, nonce: pick.nonce, enforceNonce: true });
      return message.id;
    },
  };
}

// The website shows these names and avatars instead of raw user IDs.
export async function recordMember(interaction: ChatInputCommandInteraction | ButtonInteraction, store: Store): Promise<void> {
  const member = interaction.member;
  const name = (member && 'displayName' in member ? member.displayName : member?.nick) ?? interaction.user.displayName;
  await store.upsertMember(interaction.user.id, name, interaction.user.displayAvatarURL());
}

export async function handleCommand(interaction: ChatInputCommandInteraction, store: Store, scheduler?: Pick<Scheduler, 'reroll' | 'isRunning'>): Promise<void> {
  if (!interaction.inGuild()) {
    await interaction.reply({ content: 'Use this command inside a server.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guildId = interaction.guildId;
  const userId = interaction.user.id;
  const sub = interaction.options.getSubcommand();
  const group = interaction.options.getSubcommandGroup(false);
  const respond = async (content: string) => { await interaction.editReply({ content, allowedMentions: { parse: [] } }); };
  try {
    if (interaction.commandName !== 'aotw') throw new UserError('This command has moved. Use /aotw.');
    const valid = group === 'queue' ? ['add', 'list', 'remove', 'rename']
      : group === 'admin' ? ['setup', 'pause', 'reroll', 'add-history', 'edit', 'delete-history', 'rounds', 'set-round']
      : group === null ? ['help', 'timezone', 'rate', 'ratings', 'status', 'history', 'leaderboard', 'current'] : [];
    if (!valid.includes(sub)) throw new UserError('This command has moved. Refresh Discord and use /aotw help for the current commands.');
    if (group === 'admin' && !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('You need Manage Server permission.');
    if (group === 'admin' && ['add-history', 'edit', 'delete-history', 'set-round'].includes(sub) && scheduler?.isRunning()) {
      throw new UserError('An announcement is being processed. Please try again shortly.');
    }
    if (group === 'admin' && sub === 'rounds') {
      await interaction.editReply(await roundsPage(store, guildId, userId));
      return;
    }
    if (group === 'admin' && sub === 'set-round') {
      const user = interaction.options.getUser('user', true);
      const round = interaction.options.getInteger('round', true);
      await store.setParticipantRound(guildId, user.id, round);
      await respond(`Set <@${user.id}>'s last selected round to ${round}. Server round: ${(await store.guild(guildId)).round}.`);
      return;
    }
    if (group === 'admin' && sub === 'add-history') {
      const album = await store.addHistory(guildId, interaction.options.getUser('user', true).id,
        interaction.options.getString('title', true), interaction.options.getString('artist', true),
        parseHistoryTime(interaction.options.getString('start', true)), parseHistoryTime(interaction.options.getString('end', true)));
      await respond(`Added to history: ${albumText(album)}. The active album and rotation are unchanged.`);
      return;
    }
    if (group === 'admin' && (sub === 'edit' || sub === 'delete-history')) {
      const { id } = parseAlbum(interaction.options.getString('album', true), 'pick');
      if (sub === 'delete-history') {
        const album = await store.deleteHistory(guildId, id);
        await respond(`Deleted from history: ${albumText(album)}, including its ratings. Previously sent Discord messages remain unchanged.`);
      } else {
        const start = interaction.options.getString('start');
        const end = interaction.options.getString('end');
        const album = await store.editPick(guildId, id, {
          title: interaction.options.getString('title') ?? undefined,
          artist: interaction.options.getString('artist') ?? undefined,
          user: interaction.options.getUser('user')?.id,
          start: start === null ? undefined : parseHistoryTime(start),
          end: end === null ? undefined : parseHistoryTime(end),
        });
        await respond(`Updated: ${albumText(album)}. Existing ratings are kept. Previously sent Discord messages remain unchanged.`);
      }
      return;
    }
    if (sub === 'help') {
      await interaction.editReply(helpReply(userId));
    } else if (['add', 'list', 'remove'].includes(sub)) {
      if (sub === 'add') {
        const album = await store.addAlbum(guildId, userId, interaction.options.getString('title', true), interaction.options.getString('artist', true));
        await respond(`Added: ${albumText(album)}. You have ${(await store.albums(guildId, userId)).length}/5 albums queued.`);
      } else if (sub === 'list') {
        const albums = await store.albums(guildId, userId);
        // Embeds accommodate five maximum-length album + artist names safely.
        await interaction.editReply({
          embeds: [new EmbedBuilder().setTitle(`Your queue (${albums.length}/5)`)
            .setDescription(albums.map(a => albumText(a)).join('\n') || 'Your queue is empty. Use /aotw queue add.')], allowedMentions: { parse: [] }
        });
      } else if (sub === 'remove') {
        const removed = await store.removeAlbum(guildId, userId, parseAlbum(interaction.options.getString('album', true), 'queue').id);
        await respond(removed ? 'Album removed from your queue.' : 'That album is not in your queue. Search again with /aotw queue remove.');
      }
    } else if (sub === 'timezone') {
      const timezone = interaction.options.getString('timezone');
      await store.setUserTimezone(userId, timezone);
      await respond(timezone ? `Album picker times will use ${timezone}.` : 'Album picker times will use each server’s configured timezone.');
    } else if (sub === 'rename') {
      const { kind: entry, id } = parseAlbum(interaction.options.getString('album', true), 'queue');
      const album = await store.rename(guildId, userId, interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false,
        entry, id, interaction.options.getString('title', true), interaction.options.getString('artist') ?? undefined);
      await respond(`Renamed: ${albumText(album)}.`);
    } else if (sub === 'ratings') {
      await interaction.editReply(await ratingsPage(store, guildId, userId, parseAlbum(interaction.options.getString('album', true), 'pick').id));
    } else if (sub === 'rate') {
      const score = interaction.options.getNumber('score', true);
      const selected = interaction.options.getString('album');
      const pick = await store.rate(guildId, userId, score, selected === null ? undefined : parseAlbum(selected, 'pick').id);
      await respond(`Your rating for ${albumText(pick)} is ${score}/10. ${ratingText(pick)}.`);
    } else if (['setup', 'pause', 'reroll'].includes(sub)) {
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) throw new UserError('You need Manage Server permission.');
      if (sub === 'reroll') {
        if (!scheduler) throw new Error('Scheduler unavailable.');
        await scheduler.reroll(guildId, userId);
        await respond('A new album has been announced and added to history.');
      } else if (sub === 'pause') {
        await store.pause(guildId);
        await respond('Weekly announcements are paused. Use /aotw admin setup to resume.');
      } else if (sub === 'setup') {
        const guild = interaction.guild ?? await interaction.client.guilds.fetch(guildId);
        const old = await store.guild(guildId);
        const channelId = interaction.options.getChannel('channel', true).id;
        const channel = await guild.channels.fetch(channelId);
        const roles = await guild.roles.fetch();
        const roleId = interaction.options.getRole('role')?.id ?? old.role_id;
        const matches = roles.filter(r => r.name === 'album-of-the-week');
        const role = roleId ? roles.get(roleId) : matches.size === 1 ? matches.first() : undefined;
        if (!role || role.id === guildId) throw new UserError('Choose a role explicitly, or create one role named album-of-the-week. @everyone is not supported.');
        const me = await guild.members.fetchMe();
        const permissions = channel?.permissionsFor(me);
        if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
          throw new UserError('I need View Channel, Send Messages and Embed Links in that channel.');
        }
        if (!role.mentionable && !permissions.has(PermissionFlagsBits.MentionEveryone)) {
          throw new UserError('Make the chosen role mentionable, or grant me Mention Everyone in the announcement channel.');
        }
        const time = interaction.options.getString('time') ?? `${String(old.hour).padStart(2, '0')}:${String(old.minute).padStart(2, '0')}`;
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new UserError('Use a 24-hour time such as 12:00 or 18:30.');
        let configured;
        try {
          // Settings must not move a multi-message delivery between channels mid-flight.
          if (scheduler?.isRunning()) throw new UserError('An announcement is being processed. Please try setup again shortly.');
          configured = await store.configure(guildId, channelId, role.id, {
            weekday: interaction.options.getInteger('day') ?? old.weekday,
            hour: Number(time.slice(0, 2)), minute: Number(time.slice(3)),
            timezone: interaction.options.getString('timezone') ?? old.timezone,
          });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Use a valid timezone')) throw new UserError(error.message);
          throw error;
        }
        await respond(`Weekly picks enabled in <#${channelId}>, pinging <@&${role.id}>. Next pick: <t:${Math.floor(configured.next_run! / 1000)}:F> (${configured.timezone}).`);
      }
    } else if (interaction.commandName === 'aotw') {
      if (sub === 'status') {
        const guild = await store.guild(guildId);
        const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][guild.weekday];
        const next = guild.enabled && guild.next_run ? `<t:${Math.floor(guild.next_run / 1000)}:F>` : 'Paused / not configured';
        await respond(`Schedule: ${day} ${String(guild.hour).padStart(2, '0')}:${String(guild.minute).padStart(2, '0')} (${guild.timezone})\nNext: ${next}\nChannel: ${guild.channel_id ? `<#${guild.channel_id}>` : 'Not configured'}\nRole: ${guild.role_id ? `<@&${guild.role_id}>` : 'Not configured'}\nRound: ${guild.round}\nParticipants with albums: ${(await store.queuedUsers(guildId)).length}\nAnnouncement awaiting delivery: ${await store.pending(guildId) ? 'Yes' : 'No'}`);
      } else {
        if (sub === 'history' || sub === 'leaderboard') {
          const page = sub === 'history' ? interaction.options.getInteger('page') ?? 1 : 1;
          await interaction.editReply(await albumPage(store, guildId, userId, sub, page));
        } else {
          const current = await store.current(guildId);
          await interaction.editReply({
            embeds: [new EmbedBuilder().setTitle('Current album of the week')
              .setDescription(current ? `${albumText(current)}\nSubmitted by <@${current.user_id}>\n${ratingText(current)}` : 'No albums announced yet.')], allowedMentions: { parse: [] }
          });
        }
      }
    }
  } catch (error) {
    if (!(error instanceof UserError)) console.error('Command failed', error);
    await respond(error instanceof UserError ? error.message : 'Something went wrong. Please try again; the error has been logged.');
  }
}
