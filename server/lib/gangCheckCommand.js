'use strict';
const { SlashCommandBuilder, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { e } = require('./emoji');
const roblox = require('./roblox');
const PAGE_SIZE = 10;
function gangSignal(item) {
  const id = String(item.group.id);
  const configured = new Set(String(process.env.SLR_GANG_GROUP_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
  if (configured.has(id)) return 'Configured gang group';
  const name = String(item.group.name || '').toLowerCase();
  // Deliberately avoid generic SLR/MET/division terms. Only explicit criminal-organisation indicators qualify.
  return /\\b(gang|cartel|mafia|bloods|crips|yakuza|triad|syndicate|crime\\s+family|criminal\\s+(?:crew|organisation|organization))\\b/.test(name)
    ? 'Possible gang-related group'
    : null;
}
function clean(v, n) { return String(v || 'Unknown').replace(/[*_~|]/g, '').slice(0, n || 90); }
function groupLine(item) {
  const g = item.group, r = item.role;
  return '**[' + clean(g.name) + '](https://www.roblox.com/communities/' + encodeURIComponent(g.id) + ')**\\n'
    + e('ia_roblox') + ' ID: **' + g.id + '**  |  Role: **' + clean(r.name, 50) + '** (Rank ' + (Number(r.rank) || 0) + ')';
}
function mainEmbed(user, robloxId, info, groups, headshot) {
  const username = info && info.username || 'Roblox user ' + robloxId;
  const candidates = groups.filter(gangSignal);
  const configured = candidates.filter(x => gangSignal(x) === 'Configured gang group');
  const possible = candidates.filter(x => gangSignal(x) !== 'Configured gang group');
  const embed = new EmbedBuilder()
    .setColor(candidates.length ? 0x8b3030 : 0x26364f)
    .setTitle(e('ia_roblox') + ' Roblox Group Check')
    .setDescription(
      e('ia_discord') + ' **Discord**  ' + user + '  `' + user.id + '`\\n' +
      e('ia_roblox') + ' **Roblox**  [' + clean(username, 40) + '](https://www.roblox.com/users/' + robloxId + '/profile)\\n' +
      '**Public groups**  ' + groups.length
    )
    .setThumbnail(headshot || user.displayAvatarURL({ size: 256 }))
    .setFooter({ text: 'Roblox user ID: ' + robloxId })
    .setTimestamp();

  if (configured.length) {
    embed.addFields({
      name: 'Configured gang groups  •  ' + configured.length,
      value: configured.slice(0, 8).map(groupLine).join('\\n\\n').slice(0, 1024)
    });
  }
  if (possible.length) {
    embed.addFields({
      name: 'Other possible gang-related groups  •  ' + possible.length,
      value: possible.slice(0, 8).map(groupLine).join('\\n\\n').slice(0, 1024)
    });
  }
  if (!candidates.length) {
    embed.addFields({
      name: 'Screening result',
      value: '**No recognised gang-related groups found.**'
    });
  } else {
    embed.addFields({
      name: 'Screening result',
      value: '**' + candidates.length + ' potential match' + (candidates.length === 1 ? '' : 'es') + '** found. This is based on configured group IDs or specific group-name indicators.'
    });
  }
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
function pageRow(owner, robloxId, targetId, page, total) {
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':' + targetId + ':back').setLabel('Back to summary').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':' + targetId + ':' + (page - 1)).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(page <= 0),
    new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':' + targetId + ':' + (page + 1)).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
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
  const button = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('gangcheck:' + interaction.user.id + ':' + robloxId + ':' + user.id + ':0').setLabel('View all ' + groups.length + ' Roblox groups').setStyle(ButtonStyle.Primary));
  return interaction.editReply({ embeds: [mainEmbed(user, robloxId, info, groups, headshot)], components: [button] });
}
async function handleButton(interaction) {
  const parts = String(interaction.customId).split(':');
  const owner = parts[1], robloxId = parts[2], targetId = parts[3], pagePart = parts[4];
  if (interaction.user.id !== owner) return interaction.reply({ content: 'Only the person who ran /gangcheck can browse this result.', ephemeral: true });
  const [info, lookup] = await Promise.all([roblox.getRobloxUserInfo(robloxId), roblox.getUserGroupsDetailed(robloxId)]);
  if (!lookup.ok) return interaction.reply({ content: e('met_cross') + ' Roblox group data could not be retrieved. Please retry.', ephemeral: true });
  const groups = lookup.groups;
  const user = await interaction.client.users.fetch(targetId).catch(() => interaction.user);
  if (pagePart === 'back') {
    const headshot = await roblox.getRobloxAvatarHeadshot(robloxId);
    const button = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('gangcheck:' + owner + ':' + robloxId + ':' + targetId + ':0').setLabel('View all ' + groups.length + ' Roblox groups').setStyle(ButtonStyle.Primary));
    return interaction.update({ embeds: [mainEmbed(user, robloxId, info, groups, headshot)], components: [button] });
  }
  const pages = Math.max(1, Math.ceil(groups.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(pages - 1, Number(pagePart) || 0));
  return interaction.update({ embeds: [allEmbed(user, robloxId, info, groups, page)], components: [pageRow(owner, robloxId, targetId, page, groups.length)] });
}
module.exports = { buildCommand, handle, handleButton, gangSignal };
