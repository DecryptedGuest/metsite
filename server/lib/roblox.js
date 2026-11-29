// server/lib/roblox.js
// Roblox integration: RoVer lookup, group membership, group exile.

const fetch = require('node-fetch');

const ROVER_API  = 'https://registry.rover.link/api/guilds';
const ROBLOX_API = 'https://apis.roblox.com/cloud/v2';

// In-process RoVer cache — avoids hammering rate limits for repeated lookups.
// A Discord↔Roblox link almost never changes, so cache it for a long time.
const roverCache  = new Map(); // discordId → { robloxId, expires }
const ROVER_TTL   = 6 * 60 * 60 * 1000; // 6 hours

// When RoVer rate-limits us (429), stop calling it entirely until this time —
// hammering during a ban only extends it. Serve cached values meanwhile.
let roverCooldownUntil = 0;
function roverOnCooldown() { return Date.now() < roverCooldownUntil; }
function tripRoverCooldown(retryAfterSec) {
  const ms = (Number(retryAfterSec) > 0 ? Number(retryAfterSec) : 900) * 1000; // default 15 min
  roverCooldownUntil = Date.now() + ms;
  console.warn(`[RoVer] rate-limited · pausing all RoVer lookups for ${Math.round(ms / 60000)} min.`);
}

// Called on server startup — warm up the Roblox CSRF token if a cookie is set.
async function initCsrf() { await initCsrfReal(); }

/**
 * Look up a Roblox user ID from a Discord user ID via RoVer.
 *
 * Strategy:
 *   1. If ROVER_API_KEY + DISCORD_GUILD_ID are set → use the registry API
 *      (registry.rover.link) which is guild-scoped and authoritative.
 *   2. Otherwise fall back to the public RoVer API (verify.eryn.io) which
 *      requires no key but is rate-limited to ~60 req/min.
 *
 * Returns { robloxId: string } or null if not linked.
 * Throws an Error with a human-readable message if the API is unreachable
 * or returns an unexpected error, so callers can surface the reason.
 */
// Look up a stored Roblox link for a Discord ID from our own DB (set at login).
async function storedRobloxId(discordUserId) {
  try {
    const prisma = require('./db');
    const u = await prisma.user.findUnique({
      where: { discordId: String(discordUserId) }, select: { robloxId: true },
    });
    return (u && u.robloxId) ? String(u.robloxId) : null;
  } catch (e) { return null; }
}

async function getRobloxIdFromDiscord(discordUserId, opts = {}) {
  const fresh = !!opts.fresh; // login forces a fresh RoVer lookup to refresh the link
  // Serve from cache if still fresh
  const hit = roverCache.get(discordUserId);
  if (!fresh && hit && Date.now() < hit.expires) return hit.robloxId;

  // DB-FIRST: every logged-in user's link is stored on their account. Use it
  // and skip RoVer entirely — this is what keeps us off RoVer's rate limit.
  if (!fresh) {
    const dbId = await storedRobloxId(discordUserId);
    if (dbId) { roverCache.set(discordUserId, { robloxId: dbId, expires: Date.now() + ROVER_TTL }); return dbId; }
  }

  // While rate-limited, never call RoVer — serve any cached/stored value or
  // null. This prevents extending the ban and keeps the app responsive.
  if (roverOnCooldown()) return hit ? hit.robloxId : (await storedRobloxId(discordUserId));

  const guildId = process.env.DISCORD_GUILD_ID;
  const apiKey  = process.env.ROVER_API_KEY;

  let robloxId;

  if (guildId && apiKey) {
    // Registry API — Bearer scheme as per RoVer API docs
    const url = `${ROVER_API}/${guildId}/discord-to-roblox/${discordUserId}`;
    const res  = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });

    if (res.status === 404) {
      roverCache.set(discordUserId, { robloxId: null, expires: Date.now() + ROVER_TTL });
      return null;
    }

    if (!res.ok) {
      const contentType = res.headers.get('content-type') || '';
      const body = contentType.includes('application/json')
        ? await res.json()
        : { errorCode: 'cloudflare', message: await res.text() };

      // Rate limited → pause all RoVer calls and return cached/null (no throw,
      // no retry storm) so we don't extend the ban.
      if (res.status === 429) {
        tripRoverCooldown(body && body.detail && body.detail.retryAfter);
        return hit ? hit.robloxId : (await storedRobloxId(discordUserId)); // fall back to the stored DB link
      }

      // "not verified" is a normal, non-error outcome — cache as unlinked
      if (body.errorCode === 'user_not_found') {
        roverCache.set(discordUserId, { robloxId: null, expires: Date.now() + ROVER_TTL });
        return null;
      }

      console.error(`RoVer registry API error [${res.status}]:`, body);
      throw new Error(
        body.message
          ? `${body.errorCode}: ${body.message}`
          : `RoVer returned ${res.status}`,
      );
    }

    const data = await res.json();
    robloxId = data.robloxId ? String(data.robloxId) : null;
  } else {
    // Public fallback — no key required
    console.warn('ROVER_API_KEY not set · falling back to public RoVer API (rate-limited).');
    const res = await fetch(`https://verify.eryn.io/api/user/${discordUserId}`);

    if (res.status === 404) {
      roverCache.set(discordUserId, { robloxId: null, expires: Date.now() + ROVER_TTL });
      return null;
    }
    if (res.status === 429) {
      tripRoverCooldown(parseInt(res.headers.get('retry-after'), 10));
      return hit ? hit.robloxId : (await storedRobloxId(discordUserId)); // fall back to the stored DB link
    }
    if (!res.ok) {
      console.error(`Public RoVer API error [${res.status}]`);
      throw new Error(`RoVer public API returned ${res.status}`);
    }

    const data = await res.json();
    robloxId = (data.status === 'error' || !data.robloxId) ? null : String(data.robloxId);
  }

  roverCache.set(discordUserId, { robloxId, expires: Date.now() + ROVER_TTL });
  // Persist the resolved link onto the user (if they exist) so all future
  // lookups hit the DB instead of RoVer.
  if (robloxId) {
    try {
      const prisma = require('./db');
      await prisma.user.updateMany({ where: { discordId: String(discordUserId) }, data: { robloxId: String(robloxId) } });
    } catch (e) { /* non-blocking */ }
  }
  return robloxId;
}

// roblox-to-discord cache: robloxId → { members, expires }
const roverReverseCache = new Map();

/**
 * Resolve the Discord member(s) in this guild that have verified as a given
 * Roblox user ID, via RoVer's roblox-to-discord endpoint.
 *
 * Returns an array of { discordId, username, displayName, roleIds } — possibly
 * empty (nobody in the guild has verified as that Roblox account) or with more
 * than one entry (the same Roblox account verified on multiple Discord users).
 * Throws only on genuine API errors (not on "not found").
 */
async function getDiscordFromRoblox(robloxUserId) {
  const key = String(robloxUserId);
  const hit = roverReverseCache.get(key);
  if (hit && Date.now() < hit.expires) return hit.members;

  const guildId = process.env.DISCORD_GUILD_ID;
  const apiKey  = process.env.ROVER_API_KEY;
  if (!guildId || !apiKey) return [];

  // RoVer's rate limit is per key, so it is SHARED with getRobloxIdFromDiscord —
  // and that one is what every login uses to find somebody's Roblox account, and
  // through it their divisions. This direction is the bulk one (a leaderboard
  // import asks it a thousand times), so ignoring the cooldown here meant a batch
  // job could spend the whole budget and leave ordinary logins unable to resolve
  // anybody. It throws rather than returning [] because "nobody is linked to this
  // account" is a fact, and this is not that.
  if (roverOnCooldown()) throw new Error('RoVer is rate-limited · paused');

  const url = `${ROVER_API}/${guildId}/roblox-to-discord/${key}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${apiKey}` } });

  if (res.status === 404) {
    roverReverseCache.set(key, { members: [], expires: Date.now() + ROVER_TTL });
    return [];
  }
  if (res.status === 429) {
    // Trip the SAME cooldown the forward direction respects, so one hammered
    // endpoint cannot keep hammering the other's budget.
    let retryAfter = parseInt(res.headers.get('retry-after'), 10);
    try {
      const body = await res.json();
      if (body && body.detail && body.detail.retryAfter) retryAfter = Number(body.detail.retryAfter);
    } catch (e) { /* the header, or the default */ }
    tripRoverCooldown(retryAfter);
    throw new Error('RoVer rate-limited this lookup');
  }
  if (!res.ok) {
    const contentType = res.headers.get('content-type') || '';
    const body = contentType.includes('application/json')
      ? await res.json()
      : { errorCode: 'cloudflare', message: await res.text() };
    if (body.errorCode === 'user_not_found') {
      roverReverseCache.set(key, { members: [], expires: Date.now() + ROVER_TTL });
      return [];
    }
    console.error(`RoVer roblox-to-discord error [${res.status}]:`, body);
    throw new Error(body.message ? `${body.errorCode}: ${body.message}` : `RoVer returned ${res.status}`);
  }

  const data    = await res.json();
  const members = (data.discordUsers || []).map(m => ({
    discordId:   m.user?.id || null,
    username:    m.user?.username || null,
    displayName: m.nick || m.user?.global_name || m.user?.username || null,
    roleIds:     Array.isArray(m.roles) ? m.roles : [],
  })).filter(m => m.discordId);

  roverReverseCache.set(key, { members, expires: Date.now() + ROVER_TTL });
  return members;
}

/**
 * Fetch a Roblox user's username and displayName by Roblox user ID.
 * Uses the public Roblox Users API — no auth needed.
 */
async function getRobloxUserInfo(robloxUserId) {
  const url = `https://users.roblox.com/v1/users/${encodeURIComponent(String(robloxUserId))}`;
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { timeout: 12000 });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after'));
        if (attempt < 3) {
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(8000, retryAfter * 1000)
            : attempt * 1200;
          await new Promise(resolve => setTimeout(resolve, waitMs));
          continue;
        }
        console.warn(`Roblox user info API unavailable after retries [${res.status}] for user ${robloxUserId}`);
        return null;
      }
      if (!res.ok) {
        console.warn(`Roblox user info lookup rejected [${res.status}] for user ${robloxUserId}`);
        return null;
      }
      const data = await res.json();
      if (!data || !data.id || !data.name) return null;
      return {
        id:          String(data.id),
        username:    data.name,
        displayName: data.displayName,
        createdAt:   data.created || null,
        description: data.description || null,
        banned:      !!data.isBanned,
      };
    } catch (err) {
      lastError = err;
      if (attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1200));
        continue;
      }
    }
  }
  console.error('Roblox user info error after retries:', lastError?.message || 'unknown error');
  return null;
}

/**
 * Get a Roblox user's role in a SPECIFIC group (public API, no auth).
 * Returns { id, name, rank } or null if not a member / lookup failed.
 */
const groupRoleCache = new Map(); // `${robloxUserId}:${groupId}` → { role, expires }
const GROUP_ROLE_TTL = 30 * 60 * 1000; // 30 min — ranks rarely change minute-to-minute
async function getUserGroupRole(robloxUserId, groupId, diag) {
  const roles = await getUserGroupRoles(robloxUserId, groupId, diag);
  if (!roles || !roles.length) return null;
  // Backwards-compatible single-role callers get the highest-rank role held.
  return roles.reduce((a, b) => (Number(b.rank) > Number(a.rank) ? b : a));
}

// Every group a Roblox user is in, with the rank they hold in each. Public v2
// endpoint (no auth). Returns [{ group:{id,name,memberCount}, role:{id,name,rank} }]
// sorted by rank (highest first). Cached ~15 min. Empty on error / no groups.
const userGroupsCache = new Map(); // robloxUserId → { groups, expires }
async function getUserGroups(robloxUserId) {
  if (!robloxUserId) return [];
  const hit = userGroupsCache.get(String(robloxUserId));
  if (hit && Date.now() < hit.expires) return hit.groups;
  try {
    const res = await fetch(`https://groups.roblox.com/v2/users/${robloxUserId}/groups/roles`);
    if (!res.ok) return hit ? hit.groups : [];
    const data = await res.json();
    const groups = (data.data || [])
      .filter(x => x && x.group && x.role)
      .map(x => ({
        group: { id: String(x.group.id), name: x.group.name, memberCount: x.group.memberCount },
        role:  { id: x.role.id, name: x.role.name, rank: x.role.rank },
      }))
      .sort((a, b) => Number(b.role.rank) - Number(a.role.rank));
    userGroupsCache.set(String(robloxUserId), { groups, expires: Date.now() + 15 * 60 * 1000 });
    return groups;
  } catch (err) {
    console.error('User groups lookup error:', err.message);
    return hit ? hit.groups : [];
  }
}

/**
 * Gang screening needs to distinguish a real empty group list from a failed
 * Roblox request. The legacy getUserGroups() intentionally returns [] on
 * failures for older callers; this variant carries that distinction.
 */
async function getUserGroupsDetailed(robloxUserId) {
  if (!robloxUserId) return { groups: [], ok: false };
  const hit = userGroupsCache.get(String(robloxUserId));
  if (hit && Date.now() < hit.expires) return { groups: hit.groups, ok: true, cached: true };
  try {
    const res = await fetch(`https://groups.roblox.com/v2/users/${robloxUserId}/groups/roles`);
    if (!res.ok) return { groups: hit ? hit.groups : [], ok: false, status: res.status, cached: !!hit };
    const data = await res.json();
    const groups = (data.data || []).filter(x => x && x.group && x.role).map(x => ({
      group: { id: String(x.group.id), name: x.group.name, memberCount: x.group.memberCount },
      role: { id: x.role.id, name: x.role.name, rank: x.role.rank },
    })).sort((a, b) => Number(b.role.rank) - Number(a.role.rank));
    userGroupsCache.set(String(robloxUserId), { groups, expires: Date.now() + 15 * 60 * 1000 });
    return { groups, ok: true, cached: false };
  } catch (err) {
    console.error('User groups detailed lookup error:', err.message);
    return { groups: hit ? hit.groups : [], ok: false, cached: !!hit };
  }
}

// Get ALL of a user's roles in a SPECIFIC group. Roblox now lets a member hold
// more than one role in a single group; the public v2 endpoint surfaces that as
// multiple `{ group, role }` entries for the same group id, so we collect every
// match (not just the first). Returns [{ id, name, rank }] — empty if not a
// member / lookup failed. Cached for 30 min (ranks rarely change minute-to-minute).
const groupRolesCache = new Map(); // `${robloxUserId}:${groupId}` → { roles, expires }
/**
 * @param {object} [diag] filled in with { failed, stale } — whether the lookup
 *        could not be completed, and whether a stale cached answer was served in
 *        its place.
 *
 *        This exists because an empty array is TWO different answers: "I asked, and
 *        they hold no rank in that group" and "I could not ask". Everything here
 *        returns [] for both, which is right for a reader — but callers that WRITE
 *        the result have to tell them apart, or a Roblox rate limit becomes a
 *        member losing their divisions. That is not hypothetical: it happened, and
 *        the guard added afterwards could not see it, because a failure inside this
 *        function never reached the caller in any form.
 *
 *        A FRESH cache hit is a real answer and is not flagged. A failure that was
 *        covered by stale cache is still flagged — over-reporting only means a
 *        caller declines to shrink a list this pass, which is the safe direction.
 */
async function getUserGroupRoles(robloxUserId, groupId, diag, forceRefresh = false) {
  const d = diag || {};
  d.failed = false; d.stale = false;
  if (!groupId || !robloxUserId) return [];
  const key = `${robloxUserId}:${groupId}`;
  const hit = groupRolesCache.get(key);
  if (!forceRefresh && hit && Date.now() < hit.expires) return hit.roles;
  try {
    const res = await fetch(`https://groups.roblox.com/v2/users/${robloxUserId}/groups/roles`);
    if (!res.ok) {
      // The one that actually happens: 429. Reported, not swallowed.
      d.failed = true; d.stale = !!hit;
      return hit ? hit.roles : []; // serve stale on transient error
    }
    const data = await res.json();
    const roles = (data.data || [])
      .filter(x => x && x.group && String(x.group.id) === String(groupId) && x.role)
      .map(x => x.role);
    groupRolesCache.set(key, { roles, expires: Date.now() + GROUP_ROLE_TTL });
    // Keep the legacy single-role cache warm too, for getGroupMembership callers.
    groupRoleCache.set(key, {
      role: roles.length ? roles.reduce((a, b) => (Number(b.rank) > Number(a.rank) ? b : a)) : null,
      expires: Date.now() + GROUP_ROLE_TTL,
    });
    return roles;
  } catch (err) {
    console.error('Group roles lookup error:', err.message);
    d.failed = true; d.stale = !!hit;
    return hit ? hit.roles : [];
  }
}

/**
 * Public (no-auth) list of a group's roles: [{ id, name, rank }]. Uses the
 * groups.roblox.com v1 endpoint. Returns [] on error. Used to map role ids
 * (e.g. from the Open Cloud memberships API) to their real names + ranks.
 */
const publicRolesCache = new Map(); // groupId → { roles, expires }
async function getGroupRolesPublic(groupId) {
  if (!groupId) return [];
  const key = String(groupId);
  const hit = publicRolesCache.get(key);
  if (hit && Date.now() < hit.expires) return hit.roles;
  try {
    const res = await fetch(`https://groups.roblox.com/v1/groups/${key}/roles`);
    if (!res.ok) return hit ? hit.roles : [];
    const data = await res.json();
    const roles = (data.roles || []).map(r => ({ id: String(r.id), name: r.name, rank: r.rank }));
    publicRolesCache.set(key, { roles, expires: Date.now() + 60 * 60 * 1000 }); // 1h — ranks rarely change
    return roles;
  } catch (err) {
    console.error('Group public roles error:', err.message);
    return hit ? hit.roles : [];
  }
}

/**
 * Batch-resolve many Roblox user IDs to { id, username, displayName } in one
 * request (public Users API, no auth). Returns a Map keyed by string id.
 * Best-effort: unresolved / errored ids are simply absent from the map.
 */
async function getRobloxUsersInfo(userIds) {
  const ids = [...new Set((userIds || []).map(String).filter(Boolean))].map(Number).filter(Number.isFinite);
  const out = new Map();
  if (!ids.length) return out;
  try {
    const res = await fetch('https://users.roblox.com/v1/users', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ userIds: ids, excludeBannedUsers: false }),
    });
    if (!res.ok) return out;
    const data = await res.json();
    for (const u of (data.data || [])) out.set(String(u.id), { id: String(u.id), username: u.name, displayName: u.displayName });
    return out;
  } catch (err) {
    console.error('Roblox batch user info error:', err.message);
    return out;
  }
}

/**
 * Resolve a Roblox username to a user record via the public Users API.
 * Returns { id, username, displayName } or null if no such user.
 */
async function getRobloxIdFromUsername(username) {
  try {
    const res = await fetch('https://users.roblox.com/v1/usernames/users', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ usernames: [String(username)], excludeBannedUsers: false }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const u = (data.data || [])[0];
    return u ? { id: String(u.id), username: u.name, displayName: u.displayName } : null;
  } catch (err) {
    console.error('Roblox username lookup error:', err.message);
    return null;
  }
}

/**
 * Resolve many Roblox usernames at once.
 *
 * The same endpoint takes an array, so a thousand names cost eleven calls rather
 * than a thousand. Returns a Map keyed on the LOWERCASED name that was asked
 * for — Roblox usernames are unique case-insensitively, and the caller needs to
 * find its own entry again.
 *
 * Only exact matches go in the Map. Roblox will answer a request for "the" with
 * the real account called "the", which is a stranger rather than the person a
 * truncated leaderboard row meant, so a caller has to be able to tell an exact
 * hit from a miss.
 *
 * Two things this has to be careful about, both learned the hard way:
 *
 *   RATE LIMITS ARE THE NORM HERE, not the exception. Unauthenticated, this
 *   endpoint starts answering 429 after a couple of batches. So batches are
 *   PACED, and a 429 is retried with backoff (honouring Retry-After) rather than
 *   dropped.
 *
 *   "WE COULDN'T ASK" IS NOT "THEY DON'T EXIST". A batch that never succeeded is
 *   reported in `failed`, separately from names Roblox answered about and did not
 *   know. Folding the two together told a caller that 820 real officers were not
 *   Roblox accounts, which was false and would have been acted on.
 *
 * @param {string[]} names
 * @param {{ chunk?: number, gapMs?: number, attempts?: number, onBatch?: function }} [opts]
 *        onBatch({ done, total, failed }) after each batch, for a progress line —
 *        a three-minute job with no visible progress looks like a hang.
 * @returns {Promise<{ users: Map<string, {id, username, displayName}>, failed: string[], calls: number, retries: number }>}
 */
async function getRobloxIdsFromUsernames(names, opts = {}) {
  const users = new Map();
  const failed = [];
  const chunk = Math.max(1, Math.min(100, opts.chunk || 100));
  // Measured against the live endpoint with 1,120 names: at a 400ms gap and four
  // retries topping out at 8s, 300 names were still being refused at the end. The
  // window Roblox counts over is longer than that, so the gap is a second and the
  // backoff goes to a minute.
  const gapMs = opts.gapMs == null ? 1000 : Math.max(0, opts.gapMs);
  const attempts = Math.max(1, opts.attempts || 8);
  const backoff = (n) => Math.min(60000, 2000 * Math.pow(2, n - 1));
  const wanted = [...new Set((names || []).map(n => String(n || '').trim()).filter(Boolean))];
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  let calls = 0, retries = 0;

  for (let i = 0; i < wanted.length; i += chunk) {
    const slice = wanted.slice(i, i + chunk);
    if (i && gapMs) await sleep(gapMs);

    let done = false;
    for (let attempt = 1; attempt <= attempts && !done; attempt++) {
      try {
        calls++;
        const res = await fetch('https://users.roblox.com/v1/usernames/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ usernames: slice, excludeBannedUsers: false }),
        });

        if (res.status === 429 || res.status >= 500) {
          if (attempt === attempts) break;
          // Retry-After when they give one, otherwise 1s, 2s, 4s, 8s.
          const after = parseFloat(res.headers.get('retry-after') || '');
          const wait = Number.isFinite(after) && after > 0
            ? Math.min(60000, after * 1000)
            : backoff(attempt);
          retries++;
          await sleep(wait);
          continue;
        }
        if (!res.ok) break;   // a 4xx that is not a rate limit will not improve

        const data = await res.json();
        for (const u of (data.data || [])) {
          // requestedUsername is what we asked for; name is what the account is
          // called now. Key on both, so a row written under an old name still
          // finds its account.
          const rec = { id: String(u.id), username: u.name, displayName: u.displayName };
          if (u.requestedUsername) users.set(String(u.requestedUsername).toLowerCase(), rec);
          if (u.name) users.set(String(u.name).toLowerCase(), rec);
        }
        done = true;
      } catch (err) {
        if (attempt === attempts) {
          console.warn('Roblox batch username lookup error:', err.message);
          break;
        }
        retries++;
        await sleep(backoff(attempt));
      }
    }

    if (!done) {
      // Say which names we never got an answer about, so nobody reports them as
      // non-existent.
      failed.push(...slice);
      console.warn(`Roblox batch username lookup gave up on ${slice.length} name(s) after ${attempts} attempts`);
    }
    if (typeof opts.onBatch === 'function') {
      try {
        opts.onBatch({ done: Math.min(i + chunk, wanted.length), total: wanted.length,
                       failed: failed.length });
      } catch (err) { /* a progress line must never break the run */ }
    }
  }
  return { users, failed, calls, retries };
}

/**
 * Fetch a Roblox user's headshot thumbnail URL. Public API, no auth.
 * Returns a PNG URL or null. Cached per user id (headshots change rarely) so the
 * topbar/sidebar don't re-hit Roblox on every dashboard load.
 */
const headshotCache = new Map(); // robloxUserId → { url, expires }
const HEADSHOT_TTL = 6 * 60 * 60 * 1000; // 6h
async function getRobloxAvatarHeadshot(robloxUserId) {
  if (!robloxUserId) return null;
  const key = String(robloxUserId);
  const hit = headshotCache.get(key);
  if (hit && Date.now() < hit.expires) return hit.url;
  try {
    const res = await fetch(
      `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${key}&size=150x150&format=Png&isCircular=false`,
    );
    if (!res.ok) return hit ? hit.url : null;
    const data = await res.json();
    const url = (data.data && data.data[0] && data.data[0].imageUrl) || null;
    headshotCache.set(key, { url, expires: Date.now() + HEADSHOT_TTL });
    return url;
  } catch (err) {
    console.error('Roblox avatar lookup error:', err.message);
    return hit ? hit.url : null;
  }
}

/**
 * Fetch group icons for a batch of group ids from the public Roblox thumbnails
 * API (no auth). Returns { [groupId]: imageUrl }. Missing/failed ids are simply
 * absent. Cached per group id (icons basically never change) so repeated
 * profile lookups don't re-hit Roblox.
 */
const groupIconCache = new Map(); // groupId → { url, expires }
const GROUP_ICON_TTL = 24 * 60 * 60 * 1000; // 24h
async function getGroupIcons(groupIds) {
  const out = {};
  const want = [...new Set((groupIds || []).map(String).filter(Boolean))];
  const need = [];
  for (const id of want) {
    const hit = groupIconCache.get(id);
    if (hit && Date.now() < hit.expires) { if (hit.url) out[id] = hit.url; }
    else need.push(id);
  }
  if (!need.length) return out;
  try {
    const res = await fetch(`https://thumbnails.roblox.com/v1/groups/icons?groupIds=${need.join(',')}&size=150x150&format=Png&isCircular=false`);
    if (res.ok) {
      const data = await res.json();
      for (const x of (data.data || [])) {
        const id = String(x.targetId);
        const url = (x.state === 'Completed' && x.imageUrl) ? x.imageUrl : null;
        groupIconCache.set(id, { url, expires: Date.now() + GROUP_ICON_TTL });
        if (url) out[id] = url;
      }
    }
  } catch (err) {
    console.error('Group icons lookup error:', err.message);
  }
  return out;
}

/**
 * Check whether a Roblox user is a member of the configured group.
 * Uses the public Roblox Groups API — no auth needed.
 * Returns the membership object { group, role } or null if not in group.
 */
async function getGroupMembership(robloxUserId) {
  const groupId = mainGroupId();
  if (!groupId) return null;

  try {
    const res = await fetch(
      `https://groups.roblox.com/v2/users/${robloxUserId}/groups/roles`,
    );
    if (!res.ok) return null;
    const data = await res.json();
    return (data.data || []).find(g => String(g.group.id) === String(groupId)) || null;
  } catch (err) {
    console.error('Group membership check error:', err.message);
    return null;
  }
}

/**
 * Full Discord → Roblox profile pipeline.
 * Returns:
 *   { robloxId, username, displayName, inGroup, groupRole }
 *   or null if the Discord ID has no RoVer link.
 * Throws if the RoVer API itself errors (key wrong, network down, etc.)
 * so the route can distinguish "not linked" from "lookup failed".
 */
async function getOfficerProfile(discordUserId) {
  const robloxId = await getRobloxIdFromDiscord(discordUserId); // throws on API error
  if (!robloxId) return null;

  const [userInfo, membership] = await Promise.all([
    getRobloxUserInfo(robloxId),
    getGroupMembership(robloxId),
  ]);

  return {
    robloxId,
    username:    userInfo?.username    || null,
    displayName: userInfo?.displayName || null,
    inGroup:     !!membership,
    groupRole:   membership?.role?.name || null,
  };
}

/**
 * Build an officer profile directly from a Roblox user ID — no RoVer required.
 * Used when the submitter provides a Roblox ID instead of a Discord ID.
 * Returns the same shape as getOfficerProfile, or null if the user doesn't exist.
 */
async function getOfficerProfileByRobloxId(robloxUserId) {
  const [userInfo, membership] = await Promise.all([
    getRobloxUserInfo(String(robloxUserId)),
    getGroupMembership(String(robloxUserId)),
  ]);
  if (!userInfo) return null;
  return {
    robloxId:    String(robloxUserId),
    username:    userInfo.username,
    displayName: userInfo.displayName,
    inGroup:     !!membership,
    groupRole:   membership?.role?.name || null,
  };
}

// ── Account-token (cookie) authenticated group management ─────────
// Uses the Roblox web API (groups.roblox.com) authenticated with a bot
// account's .ROBLOSECURITY cookie, supplied via the ROBLOX_COOKIE env var.
// The bot account must be in the group with permission to manage members.

const ROBLOX_GROUPS = 'https://groups.roblox.com/v1';
// X-CSRF-TOKEN is per account/cookie, so cache it keyed by cookie. Different
// divisions can manage their group with a different bot account (e.g. CID uses
// CID_ROBLOX_BOT_COOKIE) — each needs its own token.
const _csrfByCookie = new Map(); // cookie -> token

function robloxCookie() {
  return process.env.ROBLOX_COOKIE || null;
}

// The MET umbrella group id used for the default group operations (exile,
// demote, membership, role list, nickname sync). Historically only
// ROBLOX_GROUP_ID was read, but the deployed config puts the real MET group id
// in GROUP_MET (ROBLOX_GROUP_ID ships empty), which silently disabled every
// main-group action. Fall back GROUP_MET → the known MET group id so those work
// out of the box. Matches divisions.metGroupId().
function mainGroupId() {
  return process.env.ROBLOX_GROUP_ID || process.env.GROUP_MET || '17275620';
}

// The cookie to manage a given division's group. CID uses its own bot account
// (CID_ROBLOX_BOT_COOKIE) when set; everything else uses the default ROBLOX_COOKIE.
function cookieForDivision(division) {
  const d = String(division || '').toUpperCase();
  if (d === 'CID' && process.env.CID_ROBLOX_BOT_COOKIE) return process.env.CID_ROBLOX_BOT_COOKIE;
  return process.env.ROBLOX_COOKIE || null;
}

/**
 * Authenticated fetch against the Roblox web API.
 * Adds the .ROBLOSECURITY cookie + X-CSRF-TOKEN, and transparently refreshes
 * the CSRF token (Roblox returns a fresh one in the 403 response header).
 * `cookie` overrides the default account (for per-division bot accounts).
 */
async function robloxAuthFetch(url, options = {}, allowRetry = true, cookie) {
  const ck = cookie || robloxCookie();
  if (!ck) throw new Error('ROBLOX_COOKIE is not set');

  const headers = {
    Cookie:         `.ROBLOSECURITY=${ck}`,
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  const tok = _csrfByCookie.get(ck);
  if (tok) headers['X-CSRF-TOKEN'] = tok;

  const res = await fetch(url, { ...options, headers });

  // Roblox hands back a fresh CSRF token on a 403 — capture it and retry once
  if (res.status === 403 && allowRetry) {
    const fresh = res.headers.get('x-csrf-token');
    if (fresh) {
      _csrfByCookie.set(ck, fresh);
      return robloxAuthFetch(url, options, false, ck);
    }
  }
  return res;
}

// Warm the CSRF token on startup so the first action doesn't pay the retry.
async function initCsrfReal() {
  if (!robloxCookie()) return;
  try {
    const res = await robloxAuthFetch('https://auth.roblox.com/v2/logout', { method: 'POST' }, false);
    const fresh = res.headers.get('x-csrf-token');
    if (fresh) _csrfByCookie.set(robloxCookie(), fresh);
  } catch (e) { /* token will be fetched lazily on first real call */ }
}

/**
 * Exile (kick) a Roblox user from the configured group.
 * DELETE /groups/{groupId}/users/{userId}. Returns true/false.
 */
async function exileFromGroup(robloxUserId, gid, cookie) {
  const groupId = gid || mainGroupId();
  const ck = cookie || robloxCookie();
  if (!groupId || !ck) {
    console.warn('Group exile skipped · ROBLOX_GROUP_ID or ROBLOX_COOKIE not set.');
    return false;
  }
  try {
    const res = await robloxAuthFetch(`${ROBLOX_GROUPS}/groups/${groupId}/users/${robloxUserId}`, { method: 'DELETE' }, true, ck);
    if (res.ok) {
      console.log(`Roblox exile: user ${robloxUserId} removed from group ${groupId}`);
      // RoVer-style Discord update — strip the rank prefix on termination.
      try {
        require('./rover').roverUpdate({ robloxId: robloxUserId, groupId, terminated: true }).catch(() => {});
      } catch (e) { /* ignore */ }
      return true;
    }
    const text = await res.text();
    console.error(`Roblox exile failed [${res.status}]:`, text);
    return false;
  } catch (err) {
    console.error('Roblox exile error:', err.message);
    return false;
  }
}

/**
 * List the group's role definitions (ranks).
 * Returns array of { id, path, name, rank, memberCount }.
 */
async function listGroupRoles(gid, cookie) {
  const groupId = gid || mainGroupId();
  if (!groupId) throw new Error('ROBLOX_GROUP_ID is not set');

  const res = await robloxAuthFetch(`${ROBLOX_GROUPS}/groups/${groupId}/roles`, { method: 'GET' }, true, cookie);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Roblox API ${res.status} listing roles: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  return (data.roles || []).map(r => ({
    id:          String(r.id),
    path:        `groups/${groupId}/roles/${r.id}`,
    name:        r.name,
    rank:        r.rank,
    memberCount: r.memberCount ?? 0,
  })).sort((a, b) => a.rank - b.rank);
}

/**
 * List group members, paginated (100/page).
 * Returns { members: [{ userId, username, displayName, roleId }], nextPageToken }.
 * `groupId` defaults to ROBLOX_GROUP_ID; pass one to list a different group
 * (the MET database sync mirrors MET_DB_GROUP_ID, which may differ).
 */
async function listGroupMembers(pageToken = null, gid, cookie) {
  const groupId = gid || mainGroupId();
  if (!groupId) throw new Error('ROBLOX_GROUP_ID is not set');

  let url = `${ROBLOX_GROUPS}/groups/${groupId}/users?limit=100&sortOrder=Asc`;
  if (pageToken) url += `&cursor=${encodeURIComponent(pageToken)}`;

  const res = await robloxAuthFetch(url, { method: 'GET' }, true, cookie);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Roblox API ${res.status} listing members: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const members = (data.data || []).map(m => ({
    userId:      String(m.user.userId),
    username:    m.user.username,
    displayName: m.user.displayName || m.user.username,
    roleId:      String(m.role.id),
    roleName:    m.role.name,
    roleRank:    m.role.rank,
  }));
  return { members, nextPageToken: data.nextPageCursor || null };
}

/**
 * List pending join requests, paginated (100/page).
 * Returns { requests: [{ userId, username, displayName, requestedAt }], nextPageToken }.
 */
async function listJoinRequests(pageToken = null, gid, cookie) {
  const groupId = gid || mainGroupId();
  if (!groupId) throw new Error('ROBLOX_GROUP_ID is not set');

  let url = `${ROBLOX_GROUPS}/groups/${groupId}/join-requests?limit=100&sortOrder=Asc`;
  if (pageToken) url += `&cursor=${encodeURIComponent(pageToken)}`;

  const res = await robloxAuthFetch(url, { method: 'GET' }, true, cookie);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Roblox API ${res.status} listing join requests: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const requests = (data.data || []).map(r => ({
    userId:      String(r.requester.userId),
    username:    r.requester.username,
    displayName: r.requester.displayName || r.requester.username,
    requestedAt: r.created || null,
  }));
  return { requests, nextPageToken: data.nextPageCursor || null };
}

/**
 * One page of the group's own audit log.
 *
 * This is the ONLY way to see an action somebody took on the Roblox website rather
 * than through this app. Everything we do goes through the API as the bot account,
 * so our own actions appear here too — which makes this log the complete record and
 * our audit trail the annotation on it, not the other way round.
 *
 * Needs the bot cookie AND the bot's group role to hold the "view audit log"
 * permission, which is separate from ranking people. A 403 here means that
 * permission, not a bad cookie, and the caller says so.
 *
 * Entries look like:
 *   { actor: { user: { userId, username, displayName },
 *              role: { id, name, rank } },
 *     actionType: 'Change Rank',
 *     description: { TargetId, TargetName, OldRoleSetName, NewRoleSetName, ... },
 *     created: '2026-08-04T20:11:02.123Z' }
 *
 * The `description` shape differs per action type and Roblox adds new ones without
 * notice, so it is returned verbatim for the formatter to deal with.
 *
 * @param {object}  opts
 * @param {string}  [opts.cursor]     page cursor
 * @param {number}  [opts.limit]      10 | 25 | 50 | 100 (Roblox rejects anything else)
 * @param {string}  [opts.actionType] filter to one type; omit for everything
 * @param {string}  [opts.sortOrder]  'Desc' (default, newest first) | 'Asc'
 */
async function getGroupAuditLog(gid, cookie, opts = {}) {
  const groupId = gid || mainGroupId();
  if (!groupId) throw new Error('ROBLOX_GROUP_ID is not set');

  const limit = [10, 25, 50, 100].includes(Number(opts.limit)) ? Number(opts.limit) : 100;
  let url = `${ROBLOX_GROUPS}/groups/${groupId}/audit-log`
    + `?limit=${limit}&sortOrder=${opts.sortOrder === 'Asc' ? 'Asc' : 'Desc'}`;
  if (opts.cursor) url += `&cursor=${encodeURIComponent(opts.cursor)}`;
  if (opts.actionType) url += `&actionType=${encodeURIComponent(opts.actionType)}`;

  const res = await robloxAuthFetch(url, { method: 'GET' }, true, cookie);
  if (res.status === 403) {
    throw new Error('Roblox refused the group audit log (403) · the bot account\'s group '
      + 'role needs the "View audit log" permission, which is separate from ranking members');
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Roblox API ${res.status} reading the group audit log: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const entries = (data.data || []).map(e => ({
    actorId:       e.actor && e.actor.user ? String(e.actor.user.userId) : null,
    actorName:     e.actor && e.actor.user ? (e.actor.user.username || null) : null,
    actorRankName: e.actor && e.actor.role ? (e.actor.role.name || null) : null,
    actorRank:     e.actor && e.actor.role && e.actor.role.rank != null ? Number(e.actor.role.rank) : null,
    actionType:    e.actionType || 'Unknown',
    description:   e.description && typeof e.description === 'object' ? e.description : {},
    created:       e.created || null,
  }));
  return { entries, nextPageToken: data.nextPageCursor || null };
}

/**
 * Approve or decline a join request for a Roblox user.
 * action: 'approve' (POST) | 'decline' (DELETE)
 */
async function resolveJoinRequest(robloxUserId, action, gid, cookie) {
  const groupId = gid || mainGroupId();
  if (!groupId) throw new Error('ROBLOX_GROUP_ID is not set');

  const url = `${ROBLOX_GROUPS}/groups/${groupId}/join-requests/users/${robloxUserId}`;
  const res = await robloxAuthFetch(url, { method: action === 'approve' ? 'POST' : 'DELETE' }, true, cookie);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Roblox API ${res.status} on ${action}: ${body.slice(0, 200)}`);
  }
}

/**
 * Change a group member's rank.
 * PATCH /groups/{groupId}/users/{userId} with { roleId }.
 */
async function changeGroupRank(robloxUserId, roleId, gid, cookie) {
  const groupId = gid || mainGroupId();
  if (!groupId) throw new Error('ROBLOX_GROUP_ID is not set');

  // Accept either a numeric id or a full "groups/x/roles/y" path
  const numericRoleId = String(roleId).includes('/') ? String(roleId).split('/').pop() : String(roleId);

  const res = await robloxAuthFetch(`${ROBLOX_GROUPS}/groups/${groupId}/users/${robloxUserId}`, {
    method: 'PATCH',
    body:   JSON.stringify({ roleId: Number(numericRoleId) }),
  }, true, cookie);
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Roblox API ${res.status} changing rank: ${body.slice(0, 200)}`);
  }
  // RoVer-style Discord update (nickname sync) — fire-and-forget so it never
  // slows or fails the rank change. Lazy require avoids a circular dependency.
  try {
    require('./rover').roverUpdate({ robloxId: robloxUserId, groupId, roleId }).catch(() => {});
  } catch (e) { /* ignore */ }
}

/**
 * Demote a group member by exactly one rank (to the next-lower member rank).
 * Returns { ok, from, to } or { ok:false, reason }.
 */
async function demoteByOneRank(robloxUserId) {
  try {
    const membership = await getGroupMembership(robloxUserId);
    if (!membership) return { ok: false, reason: 'not in the group' };
    const currentRank = membership.role?.rank;
    const currentName = membership.role?.name || '';
    if (currentRank == null) return { ok: false, reason: 'current rank unknown' };

    const roles = await listGroupRoles(); // [{ id, name, rank }]
    // Candidate ranks: member ranks (rank > 0) strictly below the current rank
    const lower = roles.filter(r => r.rank > 0 && r.rank < currentRank);
    if (!lower.length) return { ok: false, reason: 'already at the lowest rank' };
    const target = lower.reduce((a, b) => (b.rank > a.rank ? b : a));

    await changeGroupRank(robloxUserId, target.id);
    return { ok: true, from: currentName, to: target.name };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

module.exports = {
  initCsrf,
  getRobloxIdFromDiscord,
  getDiscordFromRoblox,
  getRobloxIdFromUsername,
  getGroupAuditLog,
  getRobloxIdsFromUsernames,
  getRobloxUserInfo,
  getRobloxUsersInfo,
  getGroupRolesPublic,
  getRobloxAvatarHeadshot,
  getGroupIcons,
  getGroupMembership,
  getUserGroupRole,
  getUserGroupRoles,
  getUserGroups,
  getUserGroupsDetailed,
  getOfficerProfile,
  getOfficerProfileByRobloxId,
  exileFromGroup,
  demoteByOneRank,
  listGroupRoles,
  listGroupMembers,
  listJoinRequests,
  resolveJoinRequest,
  changeGroupRank,
  cookieForDivision,
  mainGroupId,
};
