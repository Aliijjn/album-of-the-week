import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown, MessageFlags, PermissionFlagsBits, type ButtonInteraction } from 'discord.js';
import { Store, UserError, type RatedPick } from './store.js';
import { helpReply, type HelpSection } from './commands.js';

export const albumText = (pick: { title: string; artist: string }) => `**${escapeMarkdown(pick.title)}** - ${escapeMarkdown(pick.artist)}`;
export const ratingText = (pick: RatedPick) => pick.average === null ? 'No ratings' : `${pick.average.toFixed(2)}/10 (${pick.rating_count} ${pick.rating_count === 1 ? 'rating' : 'ratings'})`;
export type PageKind = 'history' | 'leaderboard';

export async function roundsPage(store: Store, guildId: string, userId: string, requestedPage = 1) {
  const pages = Math.max(1, Math.ceil(await store.participantCount(guildId) / 10));
  const page = Math.min(pages, Math.max(1, requestedPage));
  const round = (await store.guild(guildId)).round;
  const participants = await store.participantRounds(guildId, 10, (page - 1) * 10);
  const button = (label: string, target: number, disabled: boolean) => new ButtonBuilder().setCustomId(`aotw:rounds:${userId}:${target}`).setLabel(label).setStyle(ButtonStyle.Secondary).setDisabled(disabled);
  return {
    embeds: [new EmbedBuilder().setTitle(`Participant rounds - Server round ${round}`)
      .setDescription(participants.map(p => `<@${p.user_id}> - Last selected round: ${p.last_round} - ${p.queued} queued\n${!p.queued ? 'No queued albums' : p.last_round < round ? 'Eligible this round' : 'Waiting for the next round'}`).join('\n\n') || 'No participants yet.')
      .setFooter({ text: `Page ${page} of ${pages} · A counter below the server round makes a queued user eligible.` })],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(button('Previous', Math.max(1, page - 1), page === 1), button('Next', page + 1, page === pages))],
    allowedMentions: { parse: [] as [] },
  };
}

export async function albumPage(store: Store, guildId: string, userId: string, kind: PageKind, requestedPage = 1) {
  const total = kind === 'history' ? await store.historyCount(guildId) : await store.leaderboardCount(guildId);
  const pages = Math.max(1, Math.ceil(total / 5));
  // Keep requested pages within the current result set, including empty results.
  const page = Math.min(pages, Math.max(1, requestedPage));
  const offset = (page - 1) * 5;
  const picks = kind === 'history' ? await store.history(guildId, 5, offset) : await store.leaderboard(guildId, 5, offset);
  const embed = new EmbedBuilder().setTitle(kind === 'history' ? 'Album history' : 'Album leaderboard')
    .setDescription(picks.map((pick, i) => `${kind === 'leaderboard' ? `${offset + i + 1}. ` : ''}${albumText(pick)}\nSubmitted by <@${pick.user_id}> · <t:${Math.floor(pick.scheduled_at / 1000)}:f>${pick.ended_at === null ? '' : ` - <t:${Math.floor(pick.ended_at / 1000)}:f>`}\n${ratingText(pick)}`).join('\n\n') || (kind === 'history' ? 'No albums announced yet.' : 'No rated albums yet. Use /aotw rate to get started.'))
    .setFooter({ text: `Page ${page} of ${pages} · ${total} albums · Individual scores: /aotw ratings album:<search>` });
  const button = (label: string, target: number, disabled: boolean) => new ButtonBuilder()
    .setCustomId(`aotw:${kind}:${userId}:${target}`).setLabel(label).setStyle(ButtonStyle.Secondary).setDisabled(disabled);
  return {
    embeds: [embed], components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      button('Previous', Math.max(1, page - 1), page === 1), button('Next', page + 1, page === pages),
    )], allowedMentions: { parse: [] as [] }
  };
}

export async function ratingsPage(store: Store, guildId: string, userId: string, id: number, requestedPage = 1) {
  const { pick } = await store.ratings(guildId, id, 0);
  const pages = Math.max(1, Math.ceil(pick.rating_count / 20));
  const page = Math.min(pages, Math.max(1, requestedPage));
  const { ratings } = await store.ratings(guildId, id, 20, (page - 1) * 20);
  return {
    embeds: [new EmbedBuilder().setTitle('Album ratings')
      .setDescription(`${albumText(pick)}\n${ratingText(pick)}\n\n${ratings.map(r => `<@${r.user_id}>: ${r.score}/10`).join('\n') || 'No ratings were submitted.'}`)
      .setFooter({ text: `Page ${page} of ${pages}` })],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`aotw:ratings:${userId}:${id}:${Math.max(1, page - 1)}`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(page === 1),
      new ButtonBuilder().setCustomId(`aotw:ratings:${userId}:${id}:${page + 1}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(page === pages),
    )], allowedMentions: { parse: [] as [] },
  };
}

export async function handlePageButton(interaction: ButtonInteraction, store: Store): Promise<void> {
  const helpMatch = /^aotw:help:([^:]+):(listen|queue|admin)$/.exec(interaction.customId);
  if (helpMatch && interaction.inGuild()) {
    if (helpMatch[1] !== interaction.user.id) {
      await interaction.reply({ content: 'Open your own guide with /aotw help.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
    await interaction.editReply(helpReply(interaction.user.id, helpMatch[2] as HelpSection));
    return;
  }
  const roundsMatch = /^aotw:rounds:([^:]+):(\d+)$/.exec(interaction.customId);
  if (roundsMatch && interaction.inGuild()) {
    if (roundsMatch[1] !== interaction.user.id || !interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await interaction.reply({ content: 'You need Manage Server permission and your own /aotw admin rounds result.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
    await interaction.editReply(await roundsPage(store, interaction.guildId, interaction.user.id, Number(roundsMatch[2])));
    return;
  }
  const ratingsMatch = /^aotw:ratings:([^:]+):(\d+):(\d+)$/.exec(interaction.customId);
  if (ratingsMatch && interaction.inGuild()) {
    if (ratingsMatch[1] !== interaction.user.id) {
      await interaction.reply({ content: 'Open your own result with /aotw ratings.', flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferUpdate();
    try {
      await interaction.editReply({ content: null, ...(await ratingsPage(store, interaction.guildId, interaction.user.id, Number(ratingsMatch[2]), Number(ratingsMatch[3]))) });
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      await interaction.editReply({ content: error.message, embeds: [], components: [] });
    }
    return;
  }
  const match = /^aotw:(history|leaderboard):([^:]+):(\d+)$/.exec(interaction.customId);
  if (!match || !interaction.inGuild()) return;
  if (match[2] !== interaction.user.id) {
    await interaction.reply({ content: 'Open your own result with /aotw history or /aotw leaderboard.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferUpdate();
  await interaction.editReply(await albumPage(store, interaction.guildId, interaction.user.id, match[1] as PageKind, Number(match[3])));
}
