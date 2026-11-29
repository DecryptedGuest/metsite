'use strict';
const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { e } = require('./emoji');
const roblox = require('./roblox');
const PAGE_SIZE = 10;
function gangSignal(item) {
  const id = String(item.group.id);
  const configured = new Set(String(process.env.SLR_GANG_GROUP_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
  if (configured.has(id)) return 'Configured SLR gang group';
  return /\bslr\b|\b(gang|cartel|mafia|street\s*crew|street\s*gang|criminal\s*crew|hood|bloods|crips)\b/.test(String(item.group.name || '').toLowerCase()) ? 'Possible gang-related group' : null;
}
function clean(v, n) { return String(v || 'Unknown').replace(/[*_~|]/g, '').slice(0, n || 90); }
function groupLine(item) {
  const g = item.group, r = item.role, signal = gangSignal(item);
  return '**[' + clean(g.name) + '](https://www.roblox.com/communities/' + encodeURIComponent(g.id) + ')**\n'
    + e('ia_roblox') + ' Group ID: **' + g.id + '** • Role: **' + clean(r.name, 50) + '** (Rank ' + (Number(r.rank) || 0) + ')'
    + (signal ? '\n' + e('met_warning') + ' ' + signal : '');
}
function mainEmbed(user, robloxId, info, groups, headshot) {
  const username = info && info.username || 'Roblox user ' + robloxId;
  const candidates = groups.filter(gangSignal);
  const known = candidates.filter(x => gangSignal(x) === 'Configured SLR gang group');
  const possible = candidates.filter(x => gangSignal(x) !== 'Configured SLR gang group');
  const embed = new EmbedBuilder().setColor(candidates.length ? 0xb7791f : 0x26364f)
    .setTitle(e('ia_roblox') + ' Roblox Group Check')
    .setDescription(e('ia_discord') + ' **Discord:** ' + user + ' (' + user.id + ')\n'
      + e('ia_roblox') + ' **Roblox:** [' + clean(username, 40) + '](https://www.roblox.com/users/' + robloxId + '/profile)\n'
      + '**Groups found:** ' + groups.length)
    .setThumbnail(headshot || user.displayAvatarURL({ size: 256 }))
    .setFooter({ text: 'SLR gang screening • Roblox user ID ' + robloxId }).setTimestamp();
  if (known.length) embed.addFields({ name: e('met_warning') + ' Configured SLR gang groups (' + known.length + ')', value: known.slice(0, 4).map(groupLine).join('\n\n').slice(0, 1024) });
  if (possible.length) embed.addFields({ name: e('met_search') + ' Possible gang-related groups (' + possible.length + ')', value: possible.slice(0, 4).map(groupLine).join('\n\n').slice(0, 1024) });
  if (!candidates.length) embed.addFields({ name: e('met_tick') + ' Gang group result', value: '**No known gang groups identified.**\nNo configured or name-matched possible SLR gang groups were found in their public Roblox group list. This is not a guarantee that no unrecognised group is gang-related.' });
  else embed.addFields({ name: 'Review note', value: 'Name matching is a screening signal, not confirmation. Use **View all Roblox groups** to manually review the full list.' });
  return embed;
}
function allEmbed(user, robloxId, info, groups, page) {
  const pages = Math.max(1, Math.ceil(groups.length / PAGE_SIZE)), start = page * PAGE_SIZE;
  const slice = groups.slice(start, start + PAGE_SIZE);
  const username = info && info.username || 'Roblox user ' + robloxId;
  const embed = new EmbedBuilder().setColor(0x26364f).setTitle(e('ia_roblox') + ' All Roblox Groups')
    .setDescription(e('ia_roblox') + ' [' + clean(username, 40) + '](https://www.roblox.com/users/' + robloxId + '/profile) • ' + user
      + '\nShowing ' + (groups.length ? start + 1 : 0) + '-' + Math.min(start + PAGE_SIZE, groups.length) + ' of ' + groups.length + ' groups.')
    .setThumbnail(user.displayAvatarURL({ size: 256 })).setFooter({ text: 'Page ' + (page + 1) + '/' + pages + ' • Roblox user ID ' + robloxId });
  if (slice.length) embed.setDescription(embed.data.description + '\n\n' + slice.map(groupLine).join('\n\n').slice(0, 3900));
  else embed.addFields({ name: 'Groups', value: 'This Roblox account is not in any public groups.' });
  return embed;
}
function pageRow(owner, robloxId, page, total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':back').setLabel('Back to summary').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':' + (page - 1)).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
    new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':' + (page + 1)).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
  );
}
function buildCommand() {
  return new SlashCommandBuilder().setName('gangcheck')
    .setDescription('Check a MET member’s Roblox groups for possible SLR gang affiliations')
    .addUserOption(o => o.setName('user').setDescription('MET Discord member to check').setRequired(true)).toJSON();
}
async function handle(interaction) {
  const user = interaction.options.getUser('user', true);
  await interaction.deferReply();
  const robloxId = await roblox.getRobloxIdFromDiscord(user.id);
  if (!robloxId) return interaction.editReply({ content: e('ia_discord') + ' ' + user + ' does not have a Roblox account linked through RoVer / MET verification.', embeds: [], components: [] });
  const [info, lookup, headshot] = await Promise.all([roblox.getRobloxUserInfo(robloxId), roblox.getUserGroupsDetailed(robloxId), roblox.getRobloxAvatarHeadshot(robloxId)]);
  if (!lookup.ok) return interaction.editReply({ content: e('met_cross') + ' Roblox group data could not be retrieved right now. No gang-status conclusion was made. Please retry shortly.', embeds: [], components: [] });
  const groups = lookup.groups;
  const button = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('gangcheck:' + interaction.user.id + ':' + robloxId + ':0').setLabel('View all ' + groups.length + ' Roblox groups').setStyle(ButtonStyle.Primary));
  return interaction.editReply({ embeds: [mainEmbed(user, robloxId, info, groups, headshot)], components: [button] });
}
async function handleButton(interaction) {
  const parts = String(interaction.customId).split(':');
  const owner = parts[1], robloxId = parts[2], pagePart = parts[3];
  if (interaction.user.id !== owner) return interaction.reply({ content: 'Only the person who ran /gangcheck can browse this result.', ephemeral: true });
  const [info, lookup] = await Promise.all([roblox.getRobloxUserInfo(robloxId), roblox.getUserGroupsDetailed(robloxId)]);
  if (!lookup.ok) return interaction.reply({ content: e('met_cross') + ' Roblox group data could not be retrieved. Please retry.', ephemeral: true });
  const groups = lookup.groups;
  const originalId = interaction.message.interactionMetadata && interaction.message.interactionMetadata.user && interaction.message.interactionMetadata.user.id;
  const user = await interaction.client.users.fetch(originalId || owner).catch(() => interaction.user);
  if (pagePart === 'back') {
    const headshot = await roblox.getRobloxAvatarHeadshot(robloxId);
    const button = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':0').setLabel('View all ' + groups.length + ' Roblox groups').setStyle(ButtonStyle.Primary));
    return interaction.update({ embeds: [mainEmbed(user, robloxId, info, groups, headshot)], components: [button] });
  }
  const pages = Math.max(1, Math.ceil(groups.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(pages - 1, Number(pagePart) || 0));
  return interaction.update({ embeds: [allEmbed(user, robloxId, info, groups, page)], components: [pageRow(owner, robloxId, page, groups.length)] });
}
module.exports = { buildCommand, handle, handleButton, gangSignal };
