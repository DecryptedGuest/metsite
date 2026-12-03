// client/public/js/discord-moderation.js — Dev Panel · Discord Moderation
// Ban / unban / kick / timeout MET server members, searchable by username or
// Discord ID, with a live banned-users list and an audit trail.

// ── Which server ───────────────────────────────────────────────────
// The bot is in more than one, and every action was silently going to whichever
// one the server-side default named. The picker makes that a choice.
var dmGuildId = '';

function dmGuildParam(prefix) {
  return dmGuildId ? (prefix || '&') + 'guildId=' + encodeURIComponent(dmGuildId) : '';
}

async function loadDiscordGuilds() {
  const sel = document.getElementById('dm-guild');
  if (!sel) return;
  try {
    const guilds = await api('/api/admin/discord/guilds');
    if (!guilds || !guilds.length) { sel.innerHTML = '<option value="">No servers</option>'; return; }
    const primary = guilds.find(g => g.primary) || guilds[0];
    dmGuildId = dmGuildId || primary.id;
    sel.innerHTML = guilds.map(g =>
      '<option value="' + escapeHtmlDM(g.id) + '"' + (g.id === dmGuildId ? ' selected' : '') + '>'
      + escapeHtmlDM(g.name) + (g.primary ? ' (MET)' : '') + '</option>').join('');
  } catch (err) {
    sel.innerHTML = '<option value="">Couldn\'t load servers</option>';
  }
}

window.changeDmGuild = function (id) {
  dmGuildId = id || '';
  // Everything on screen is about the old server — reload it all.
  const box = document.getElementById('dm-results');
  if (box) box.innerHTML = '';
  loadDiscordBans();
  loadDiscordAuditLog();
};

function escapeHtmlDM(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Member search ──────────────────────────────────────────────────
async function searchDiscordMembers() {
  const q = document.getElementById('dm-search').value.trim();
  const box = document.getElementById('dm-results');
  if (!q) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="table-loading"><div class="spinner"></div></div>';
  try {
    const members = await api('/api/admin/discord/members?search=' + encodeURIComponent(q) + dmGuildParam('&'));
    if (!members.length) {
      box.innerHTML = window.metEmpty
        ? window.metEmpty({ icon: 'ti-users', title: 'No matching member', sub: 'They may have left the server · paste their Discord ID above to Ban/Unban directly, then use the Banned Users list to unban.' })
        : '<div class="table-empty-text">No matching member found (they may have left the server · try Ban/Unban directly by pasting their Discord ID above, then use the Banned Users list to unban).</div>';
      return;
    }
    box.innerHTML = members.map(memberRowHtml).join('');
  } catch (err) {
    box.innerHTML = `<div class="table-empty-text">${escapeHtmlDM(err.message)}</div>`;
  }
}

function memberRowHtml(m) {
  const muted = m.timedOutUntil && new Date(m.timedOutUntil) > new Date();
  return `
    <div style="display:flex;align-items:center;gap:10px;padding:9px 12px;border:1px solid var(--border-dim);border-radius:8px;">
      <img src="${m.avatar}" style="width:32px;height:32px;border-radius:50%;flex-shrink:0;" alt="" />
      <div style="flex:1;min-width:0;">
        <div style="font-size:13px;font-weight:600;">${escapeHtmlDM(m.displayName)} ${m.isBot ? '<span class="badge" style="font-size:9px;">BOT</span>' : ''}</div>
        <div style="font-size:11px;color:var(--text-muted);">@${escapeHtmlDM(m.username)} &middot; ${escapeHtmlDM(m.id)}${muted ? ' &middot; <span style="color:var(--amber);">Timed out until ' + formatDateTime(m.timedOutUntil) + '</span>' : ''}</div>
      </div>
      <div class="row-actions" style="flex-shrink:0;">
        <button class="btn btn-ghost btn-sm" onclick="openDmAction('KICK','${m.id}','${escapeHtmlDM(m.username)}')" title="Kick"><i class="ti ti-door-exit"></i></button>
        ${muted
          ? `<button class="btn btn-ghost btn-sm" onclick="doDmUntimeout('${m.id}','${escapeHtmlDM(m.username)}')" title="Remove timeout"><i class="ti ti-volume"></i></button>`
          : `<button class="btn btn-ghost btn-sm" onclick="openDmAction('TIMEOUT','${m.id}','${escapeHtmlDM(m.username)}')" title="Timeout (mute)"><i class="ti ti-volume-3"></i></button>`}
        <button class="btn btn-danger btn-sm" onclick="openDmAction('BAN','${m.id}','${escapeHtmlDM(m.username)}')" title="Ban"><i class="ti ti-gavel"></i></button>
      </div>
    </div>`;
}

// ── Banned users list ────────────────────────────────────────────────
async function loadDiscordBans() {
  const tbody = document.getElementById('dm-bans-tbody');
  const q = document.getElementById('dm-ban-search').value.trim();
  try {
    const bans = await api('/api/admin/discord/bans?search=' + encodeURIComponent(q) + dmGuildParam('&'));
    tbody.innerHTML = bans.length
      ? bans.map(b => `<tr>
          <td>@${escapeHtmlDM(b.username)}<div class="text-muted mono" style="font-size:10px;">${escapeHtmlDM(b.id)}</div></td>
          <td>${escapeHtmlDM(b.reason || '·')}</td>
          <td><button class="btn btn-success btn-sm" onclick="openDmAction('UNBAN','${b.id}','${escapeHtmlDM(b.username)}')"><i class="ti ti-check"></i> Unban</button></td>
        </tr>`).join('')
      : (window.metEmpty
          ? `<tr><td colspan="3">${window.metEmpty({ icon: 'ti-shield', title: 'No banned users' + (q ? ' match that search' : ''), sub: q ? '' : 'Members you ban from the MET server will be listed here.' })}</td></tr>`
          : `<tr><td colspan="3" class="table-empty"><div class="table-empty-text">No bans${q ? ' matching that search' : ''}.</div></td></tr>`);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="3" class="table-empty"><div class="table-empty-text">${escapeHtmlDM(err.message)}</div></td></tr>`;
  }
}

// ── Native Discord server audit log ────────────────────────────────
function updateDmAuditDays(value) {
  const n = Math.max(1, Math.min(45, Number(value) || 45));
  const label = document.getElementById('dm-audit-days-label');
  if (label) label.textContent = n + (n === 1 ? ' day' : ' days');
}
window.updateDmAuditDays = updateDmAuditDays;

function auditActionLabel(action) {
  return String(action || 'Unknown').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
}

async function loadDiscordAuditLog() {
  const tbody = document.getElementById('dm-audit-tbody');
  const status = document.getElementById('dm-audit-status');
  const days = Math.max(1, Math.min(45, Number(document.getElementById('dm-audit-days')?.value) || 45));
  if (!tbody) return;
  tbody.innerHTML = '<tr><td colspan="5" class="table-loading"><div class="spinner"></div><div style="margin-top:8px;">Loading Discord audit log…</div></td></tr>';
  if (status) status.textContent = 'Fetching all audit-log pages from the selected ' + days + '-day period. Large histories may take a little while.';
  try {
    const result = await api('/api/admin/discord/audit-log?days=' + days + dmGuildParam('&'));
    const entries = result.entries || [];
    tbody.innerHTML = entries.length
      ? entries.map(entry => {
          const target = entry.targetId ? escapeHtmlDM(entry.target) + '<div class="text-muted mono" style="font-size:10px;">' + escapeHtmlDM(entry.targetId) + '</div>' : escapeHtmlDM(entry.target || 'Unknown');
          const moderator = entry.executorId ? escapeHtmlDM(entry.executor) + '<div class="text-muted mono" style="font-size:10px;">' + escapeHtmlDM(entry.executorId) + '</div>' : escapeHtmlDM(entry.executor || 'Unknown');
          const detail = entry.changes && entry.changes.length
            ? '<details style="margin-top:4px;"><summary style="cursor:pointer;color:var(--text-muted);font-size:10px;">Changes (' + entry.changes.length + ')</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere;font-size:10px;max-width:420px;">' + escapeHtmlDM(JSON.stringify(entry.changes, null, 2)) + '</pre></details>'
            : '';
          return '<tr><td>' + escapeHtmlDM(auditActionLabel(entry.action)) + '</td><td>' + target + '</td><td>' + escapeHtmlDM(entry.reason || '·') + detail + '</td><td>' + moderator + '</td><td>' + formatDateTime(entry.createdAt) + '</td></tr>';
        }).join('')
      : '<tr><td colspan="5" class="table-empty"><div class="table-empty-text">No Discord audit-log entries found in the selected period.</div></td></tr>';
    if (status) {
      const oldest = result.oldestAvailableAt ? formatDateTime(result.oldestAvailableAt) : 'none returned';
      status.textContent = entries.length + ' entries loaded · requested ' + days + ' days · oldest returned entry: ' + oldest + '. Discord’s maximum retention is 45 days.';
    }
  } catch (err) {
    tbody.innerHTML = '<tr><td colspan="5" class="table-empty"><div class="table-empty-text">' + escapeHtmlDM(err.message) + '</div></td></tr>';
    if (status) status.textContent = 'Could not load the audit log. Check that the bot has View Audit Log permission in this server.';
  }
}

// ── Confirm modal (Ban / Kick / Timeout / Unban) ───────────────────
let dmPending = null; // { action, discordId, username }

function openDmAction(action, discordId, username) {
  dmPending = { action, discordId, username };
  const titles = { BAN: 'Ban User', UNBAN: 'Unban User', KICK: 'Kick User', TIMEOUT: 'Timeout (Mute) User' };
  const descs = {
    BAN:    `Ban <strong>@${escapeHtmlDM(username)}</strong> from the MET server. They can be unbanned later from the Banned Users list.`,
    UNBAN:  `Remove the ban on <strong>@${escapeHtmlDM(username)}</strong>, allowing them to rejoin the server.`,
    KICK:   `Kick <strong>@${escapeHtmlDM(username)}</strong> from the MET server. They can rejoin immediately unless also banned.`,
    TIMEOUT:`Timeout (mute) <strong>@${escapeHtmlDM(username)}</strong> · they won't be able to send messages or speak in voice until it expires.`,
  };
  document.getElementById('dm-action-title').innerHTML = `<i class="ti ti-gavel" style="font-size:18px;"></i> ${titles[action]}`;
  document.getElementById('dm-action-desc').innerHTML = descs[action];
  document.getElementById('dm-duration-group').style.display = action === 'TIMEOUT' ? '' : 'none';
  const loopWrap = document.getElementById('dm-loop-test-wrap');
  if (loopWrap) loopWrap.style.display = action === 'TIMEOUT' ? 'flex' : 'none';
  const loopCheck = document.getElementById('dm-loop-test');
  if (loopCheck) loopCheck.checked = false;
  document.getElementById('dm-reason').value = '';
  const btn = document.getElementById('dm-action-confirm');
  btn.className = action === 'UNBAN' ? 'btn btn-success' : 'btn btn-danger';
  btn.onclick = confirmDmAction;
  openModal('modal-dm-action');
}

async function confirmDmAction() {
  if (!dmPending) return;
  const { action, discordId, username } = dmPending;
  const reason = document.getElementById('dm-reason').value.trim();
  const body = { discordId, username, reason, guildId: dmGuildId || undefined };

  const endpoints = {
    BAN:     ['/api/admin/discord/ban', 'POST'],
    UNBAN:   ['/api/admin/discord/unban', 'POST'],
    KICK:    ['/api/admin/discord/kick', 'POST'],
    TIMEOUT: ['/api/admin/discord/timeout', 'POST'],
  };
  const [path, method] = endpoints[action];
  if (action === 'TIMEOUT') {
    const days = Number(document.getElementById('dm-duration').value);
    if (!Number.isInteger(days) || days < 1 || days > 28) {
      showToast('Choose a whole number of days from 1 to 28.', 'error');
      return;
    }
    body.durationMinutes = days * 24 * 60;
    body.loopTest = !!document.getElementById('dm-loop-test')?.checked;
  }

  try {
    await api(path, { method, body: JSON.stringify(body) });
    showToast(`${DM_ACTION_LABEL[action]} applied to @${username}.`, 'success');
    closeModal('modal-dm-action');
    dmPending = null;
    searchDiscordMembers();
    loadDiscordBans();
    loadDiscordAuditLog();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function doDmUntimeout(discordId, username) {
  try {
    await api(`/api/admin/discord/timeout/${discordId}`, { method: 'DELETE', body: JSON.stringify({ username, guildId: dmGuildId || undefined }) });
    showToast(`Timeout removed for @${username}.`, 'success');
    searchDiscordMembers();
    loadDiscordAuditLog();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// Load the panel's static lists the first time its nav tab is opened.
document.addEventListener('DOMContentLoaded', () => {
  const btn = document.querySelector('.nav-item[data-page="discord-mod"]');
  // The server list first — everything else is scoped to whichever is picked.
  if (btn) btn.addEventListener('click', async () => {
    await loadDiscordGuilds();
    loadDiscordBans();
    loadDiscordAuditLog();
  }, { once: true });
});
