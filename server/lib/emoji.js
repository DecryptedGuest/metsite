// server/lib/emoji.js
// The MET custom emoji, everywhere.
//
// Every emoji the bot, its embeds and the webhooks use is a MET emoji rather
// than a stock unicode one. This module owns three things:
//
//   * SYNC   — on bot ready, every emoji in scripts/emoji/manifest.js that is
//              missing is uploaded from its committed PNG. Ones already there
//              are adopted by name, so a re-sync is free.
//
//              They are uploaded as APPLICATION emoji, and ONLY as application
//              emoji. An application emoji belongs to the bot rather than to a
//              server, so it renders in DMs, in servers the bot was never given
//              emoji permissions in, and in every embed the bot sends anywhere
//              — which a guild emoji does not. There are 2000 slots instead of
//              50, and no "Manage Expressions" permission to chase.
//
//              Nothing is ever uploaded into the MET server. These are the
//              bot's own marks; putting them in the server would fill 50 slots
//              nobody asked for with emoji only the bot uses. If the
//              application route is unavailable, e() falls back to unicode —
//              which is the whole point of the fallback — rather than quietly
//              dumping them somewhere they don't belong.
//
//              EMOJI_STORE=guild opts back into the old behaviour, for a
//              deployment that genuinely wants them in a server. It has to be
//              asked for; it never happens by accident.
//   * RESOLVE— e('met_tick') → "<:met_tick:123…>" for use in message content
//              and embeds.
//   * FALL BACK — if the upload never happened (no Manage Expressions
//              permission, guild emoji slots full, bot offline, someone deleted
//              one), e() returns the unicode character that emoji replaced.
//              Nothing ever renders as a broken tag; the worst case is that a
//              message looks the way it did before this existed.
//
// Site-only emoji (the seasonal effects) are marked `discord: false` in the
// manifest and never uploaded — a non-boosted guild only has 50 slots and they
// are better spent on the ones Discord actually shows.

const fs   = require('fs');
const path = require('path');
const { EMOJI } = require('../../scripts/emoji/manifest');

const PNG_DIR = path.join(__dirname, '../../client/public/img/emoji');

// name → { id, animated } once resolved from the guild.
const resolved = new Map();
let lastSync = null;

const byName = new Map(EMOJI.map(d => [d.name, d]));

function guildId() {
  return process.env.EMOJI_GUILD_ID || process.env.MET_GUILD_ID || process.env.DISCORD_GUILD_ID || null;
}

// ── Other people's emoji ──────────────────────────────────────────
// The MET server already has rank emoji (:CON:, :SGT:, :INS:, :CINS: …) that
// long predate this file. Rank displays should use those rather than anything
// we drew — they are the marks the server already recognises.
//
// Resolved from the bot's guild caches by name, case-insensitively, and cached
// so a lookup is free after the first.
//
// Keyed by CLIENT, not module-global. A single shared index would answer for
// whichever client happened to build it first — harmless in production, where
// there is one, but it means a lookup with no client returns somebody else's
// answer instead of nothing, which is the wrong shape for something whose whole
// contract is "returns '' if it isn't there".
const foreignByClient = new WeakMap();   // client → { at, map }
const FOREIGN_TTL = 10 * 60 * 1000;      // adding an emoji shouldn't need a restart

function foreignIndex(client) {
  if (!client || !client.guilds || !client.guilds.cache) return null;
  const hit = foreignByClient.get(client);
  if (hit && Date.now() - hit.at < FOREIGN_TTL) return hit.map;

  const map = new Map();
  for (const guild of client.guilds.cache.values()) {
    const cache = guild && guild.emojis && guild.emojis.cache;
    if (!cache) continue;
    for (const em of cache.values()) {
      if (!em || !em.name) continue;
      const key = em.name.toLowerCase();
      // First guild wins, so a duplicate name elsewhere can't shadow the one
      // in the server people actually look at.
      if (!map.has(key)) map.set(key, { id: em.id, name: em.name, animated: !!em.animated });
    }
  }
  foreignByClient.set(client, { at: Date.now(), map });
  return map;
}

/**
 * An emoji that already exists in one of the bot's servers, by name.
 * @returns {string} "<:CON:123…>", or '' when there is no such emoji
 */
function byGuildName(client, name) {
  if (!name) return '';
  const idx = foreignIndex(client);
  if (!idx) return '';
  const hit = idx.get(String(name).toLowerCase());
  // Its real casing, not what was asked for.
  return hit ? `<${hit.animated ? 'a' : ''}:${hit.name}:${hit.id}>` : '';
}

/** The first of `names` that exists, or ''. */
function firstGuildEmoji(client, names) {
  for (const n of (names || [])) {
    const hit = byGuildName(client, n);
    if (hit) return hit;
  }
  return '';
}

// ── Resolution ────────────────────────────────────────────────────
// The string to drop into message content or an embed. Falls back to the
// unicode character the emoji replaces, so callers never have to check.
function e(name) {
  const hit = resolved.get(name);
  if (hit) return `<${hit.animated ? 'a' : ''}:${name}:${hit.id}>`;
  const def = byName.get(name);
  return def ? def.fallback : '';
}

// The form Discord's reaction API wants: "name:id" for a custom emoji, or the
// raw unicode character.
function reactionFor(name) {
  const hit = resolved.get(name);
  if (hit) return `${name}:${hit.id}`;
  const def = byName.get(name);
  return def ? def.fallback : null;
}

// The form a BUTTON wants. discord.js takes an object here, not a string:
// { id } for a custom emoji, { name } for a unicode one — and passing the
// "name:id" reaction form to setEmoji() renders nothing at all.
//
// Falls back to the unicode character the same way e() does, so a button always
// has an icon even before the application emoji have been uploaded.
function buttonEmoji(name) {
  const hit = resolved.get(name);
  if (hit) return { id: hit.id, name, animated: !!hit.animated };
  const def = byName.get(name);
  return def && def.fallback ? { name: def.fallback } : null;
}

// Absolute URL of the emoji's PNG, for embed thumbnails and the site.
function urlFor(name, base) {
  if (!byName.has(name)) return null;
  const rel = `/img/emoji/${name}.png`;
  return base ? String(base).replace(/\/+$/, '') + rel : rel;
}

function isSynced(name) { return resolved.has(name); }
function status() {
  const wanted = EMOJI.filter(d => d.discord !== false);
  return {
    guildId: guildId(),
    store: lastSync ? lastSync.where : null,
    total: wanted.length,
    synced: wanted.filter(d => resolved.has(d.name)).length,
    missing: wanted.filter(d => !resolved.has(d.name)).map(d => d.name),
    lastSync,
  };
}

// ── Sync ──────────────────────────────────────────────────────────
// Adopt what's already uploaded, upload what isn't. Never throws: a failure
// here must not stop the bot coming up, it just means e() keeps returning
// unicode.
//
// Application emoji, and nothing else unless a deployment explicitly asks for a
// guild. These belong to the bot: they work in DMs, they work in servers the
// bot has no emoji permission in, and they cost the MET server none of its 50
// slots. A failure here is not a reason to put them somewhere they don't
// belong — e() returns unicode, which is exactly what that fallback is for.
async function syncEmoji(client, opts = {}) {
  const out = { ok: false, where: null, adopted: 0, created: 0, failed: 0, skipped: 0, errors: [], strayGuild: [] };
  if (!client) { out.errors.push('bot not ready'); return out; }

  const wantGuild = opts.store === 'guild' || process.env.EMOJI_STORE === 'guild';

  let store = null;
  if (!wantGuild) {
    if (!client.application || !client.application.emojis) {
      out.errors.push('this discord.js build has no application emoji support · set EMOJI_STORE=guild to upload into a server instead');
      return out;
    }
    try {
      await client.application.emojis.fetch();
      store = { kind: 'application', manager: client.application.emojis, label: 'the bot application' };
    } catch (err) {
      // Deliberately NOT a fallback to the guild. Uploading 40-odd emoji into
      // somebody's server because a fetch failed is not a recovery.
      out.errors.push(`application emoji unavailable (${err.message}) · nothing uploaded; e() will use unicode`);
      return out;
    }
  } else {
    const gid = opts.guildId || guildId();
    if (!gid) {
      out.errors.push('EMOJI_STORE=guild but no guild configured (set EMOJI_GUILD_ID)');
      return out;
    }
    try {
      const guild = await client.guilds.fetch(gid);
      await guild.emojis.fetch();
      store = { kind: 'guild', manager: guild.emojis, label: `"${guild.name}"` };
    } catch (err) {
      out.errors.push(`cannot read guild ${gid}: ${err.message}`);
      return out;
    }
  }
  out.where = store.kind;

  const existing = new Map();
  for (const [, em] of store.manager.cache) if (em.name) existing.set(em.name, em);

  for (const def of EMOJI) {
    if (def.discord === false) { out.skipped++; continue; }

    const already = existing.get(def.name);
    if (already && !opts.force) {
      resolved.set(def.name, { id: already.id, animated: !!already.animated });
      out.adopted++;
      continue;
    }

    const file = path.join(PNG_DIR, def.name + '.png');
    if (!fs.existsSync(file)) {
      out.failed++;
      out.errors.push(`${def.name}: ${path.relative(process.cwd(), file)} is missing · run "node scripts/build-emoji.js"`);
      continue;
    }

    // `force` re-uploads: delete the old one first, or the create 400s on a
    // duplicate name.
    if (already && opts.force) {
      try { await store.manager.delete(already); } catch (err) { /* the create will tell us */ }
    }

    try {
      const created = await store.manager.create({
        attachment: fs.readFileSync(file),
        name: def.name,
        ...(store.kind === 'guild' ? { reason: 'MET emoji sync' } : {}),
      });
      resolved.set(def.name, { id: created.id, animated: !!created.animated });
      out.created++;
    } catch (err) {
      out.failed++;
      // The three that actually happen, named plainly so the log is useful.
      const msg = /Missing Permissions/i.test(err.message)
        ? 'the bot needs the "Manage Expressions" permission in this guild'
        : /Maximum number of emojis/i.test(err.message)
          ? 'no emoji slots left'
          : err.message;
      out.errors.push(`${def.name}: ${msg}`);
      // A permission or slot problem hits every remaining emoji the same way —
      // stop rather than spraying the log and burning rate limit.
      if (/Manage Expressions|slots left/.test(msg)) break;
    }
  }

  // Anything of ours still sitting in a server from before these moved to the
  // bot. Reported every sync so it can't be forgotten about, and removed when
  // asked — deleting from a live server is somebody's decision, not a side
  // effect of a restart.
  if (store.kind === 'application') {
    try {
      out.strayGuild = await findGuildStrays(client);
      if (out.strayGuild.length) {
        if (opts.purgeGuild || process.env.EMOJI_PURGE_GUILD === '1') {
          out.purged = await purgeGuildEmoji(client, out.strayGuild);
        } else {
          console.warn(`[Emoji] ${out.strayGuild.length} MET emoji are still uploaded in `
            + `${[...new Set(out.strayGuild.map(x => x.guildName))].join(', ')}. `
            + `They are on the bot now and those copies are redundant · `
            + `set EMOJI_PURGE_GUILD=1 (or POST the sync with purgeGuild) to remove them.`);
        }
      }
    } catch (err) { /* tidying is never worth failing a sync over */ }
  }

  out.ok = out.failed === 0;
  lastSync = { at: new Date().toISOString(), ...out };
  const total = out.adopted + out.created;
  console.log(`[Emoji] ${total}/${EMOJI.filter(d => d.discord !== false).length} available on ${store.label} `
    + `(${out.created} uploaded, ${out.adopted} already there)`
    + (out.strayGuild && out.strayGuild.length ? ` · ${out.strayGuild.length} stray guild copies` : '')
    + (out.failed ? ` · ${out.failed} failed: ${out.errors[0]}` : ''));
  return out;
}

// ── Guild copies ──────────────────────────────────────────────────
/**
 * MET emoji that are still uploaded into a server the bot is in.
 *
 * Matched by EXACT manifest name only. The MET server's own rank emoji (:CON:,
 * :SGT:, …) are not ours and are never touched — those are the badges the whole
 * rank display depends on.
 */
async function findGuildStrays(client) {
  const ours = new Set(EMOJI.map(d => d.name));
  const out = [];
  if (!client || !client.guilds || !client.guilds.cache) return out;
  for (const guild of client.guilds.cache.values()) {
    const cache = guild && guild.emojis && guild.emojis.cache;
    if (!cache) continue;
    for (const em of cache.values()) {
      if (em && em.name && ours.has(em.name)) {
        out.push({ id: em.id, name: em.name, guildId: guild.id, guildName: guild.name, emoji: em });
      }
    }
  }
  return out;
}

/**
 * Delete those copies. Only ever emoji whose name is exactly one of ours —
 * nothing else in the server is at risk, and the artwork is committed to the
 * repo, so a mistaken removal is one re-sync away from being undone.
 *
 * @returns {Promise<{ removed: string[], failed: string[] }>}
 */
async function purgeGuildEmoji(client, strays) {
  const list = strays || await findGuildStrays(client);
  const out = { removed: [], failed: [] };
  for (const s of list) {
    try {
      await s.emoji.delete('MET emoji live on the bot now, not in the server');
      out.removed.push(`${s.name} (${s.guildName})`);
    } catch (err) {
      out.failed.push(`${s.name} (${s.guildName}): ${err.message}`);
    }
  }
  if (out.removed.length) console.log(`[Emoji] removed ${out.removed.length} guild copies: ${out.removed.join(', ')}`);
  if (out.failed.length) console.warn(`[Emoji] could not remove: ${out.failed.join(' | ')}`);
  // The index is now stale — a deleted emoji must stop resolving.
  foreignByClient.delete(client);
  return out;
}

// The old name, kept because the dev route and older callers use it.
const syncGuildEmoji = syncEmoji;

function startEmojiSync(client) {
  setTimeout(() => { syncEmoji(client).catch(() => {}); }, 12 * 1000);
  setInterval(() => { syncEmoji(client).catch(() => {}); }, 60 * 60 * 1000);
}


// ── Loading ───────────────────────────────────────────────────────
//
// Command loading is a custom-emoji status sequence, not a circular spinner.
// Each frame changes the system glyph while a blue scan sweeps across the
// custom MET progress pips. Determinate callers get a real percentage; callers
// that cannot measure work get an honest animated SCANNING indicator.
// Retained as a small default frame set for backwards-compatible exports.
const LOAD_FRAMES = ['met_bot', 'met_database'];

// One icon for the actual current stage. The scan bar animates; the symbol
// changes only when the caller reports a different operation stage.
function loadingIcon(label) {
  const value = String(label || '').toLowerCase();
  if (/roblox|group rank|group update/.test(value)) return 'ia_roblox';
  if (/discord|member|user|rover/.test(value)) return 'ia_discord';
  if (/leaderboard|chart|standing/.test(value)) return 'met_chart';
  if (/quota|qp|points adjustment|adding points|removing points/.test(value)) return 'met_ia_quota';
  if (/database|sheet|queue|saving|reading|records/.test(value)) return 'met_database';
  if (/xp|experience|balance|record|promotion/.test(value)) return 'met_xp';
  if (/case|investigation|disciplin/.test(value)) return 'met_ia_case';
  if (/ticket|transcript/.test(value)) return 'met_ticket';
  if (/evidence/.test(value)) return 'met_ia_evidence';
  if (/review|approval|decision/.test(value)) return 'met_ia_verdict';
  if (/search|lookup|resolv/.test(value)) return 'met_search';
  return 'met_bot';
}

/** A Discord-safe custom-emoji meter. Null means genuinely indeterminate. */
function renderProgressBar(percent, width = 12, frame = 0) {
  const size = Math.max(8, Math.min(16, Number(width) || 12));
  const on = e('met_dot_on') || '🔵';
  const off = e('met_dot_off') || '⚪';
  if (percent == null || !Number.isFinite(Number(percent))) {
    const span = Math.max(2, Math.round(size / 4));
    const start = frame % Math.max(1, size - span + 1);
    return `${Array.from({ length: size }, (_, i) => i >= start && i < start + span ? on : off).join('')}  **SCANNING**`;
  }
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent))));
  const filled = Math.round(size * pct / 100);
  return `${Array.from({ length: size }, (_, i) => i < filled ? on : off).join('')}  **${pct}%**`;
}

/**
 * Start a custom MET status animation on an already-deferred interaction.
 * update(label, percent) accepts an optional measured percentage. Omit the
 * percentage when the operation has no reliable way to measure its progress.
 */
function startLoading(interaction, label) {
  let i = 0;
  let text = String(label || 'Working');
  let progress = null;
  let live = true;

  const draw = () => {
    if (!live) return;
    const glyph = e(loadingIcon(text)) || e('met_bot');
    const meter = renderProgressBar(progress, 12, i);
    const state = progress == null ? 'IN PROGRESS' : 'TASK PROGRESS';
    i++;
    Promise.resolve()
      .then(() => {
        if (!live) return null;
        return interaction.editReply({
          content: `${glyph} **${text}**\n${meter}\n${e('met_bot')} ${state}`,
          embeds: [],
          components: [],
        });
      })
      .catch(() => { /* the interaction may already have been answered */ });
  };

  draw();
  const timer = setInterval(draw, 900);
  const cutoff = setTimeout(() => { live = false; clearInterval(timer); }, 14 * 60 * 1000);
  if (typeof timer.unref === 'function') { timer.unref(); cutoff.unref(); }

  return {
    update(next, nextProgress) {
      text = String(next || text);
      frames = loadingFrames(text);
      if (arguments.length > 1) {
        progress = nextProgress == null || !Number.isFinite(Number(nextProgress))
          ? null : Math.max(0, Math.min(100, Number(nextProgress)));
      }
      // Icon reflects the reported stage; only the scan segment animates.
      draw();
    },
    stop() { live = false; clearInterval(timer); clearTimeout(cutoff); },
  };
}
module.exports = {
  e, reactionFor, buttonEmoji, urlFor, isSynced, status,
  startLoading, LOAD_FRAMES, renderProgressBar,
  byGuildName, firstGuildEmoji,
  syncEmoji, syncGuildEmoji, startEmojiSync,
  findGuildStrays, purgeGuildEmoji,
  EMOJI, PNG_DIR,
};
