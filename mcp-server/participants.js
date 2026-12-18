// The call, as an agent is told it: who is in it (callRoster), and the call
// summary that get_room_info opens with (callSummary). Used by the desktop MCP
// server and by the hosted gateway's get_room_info / join_call / call_status
// (in the private openmeetings-web repo, whose gateway/deploy.sh copies this file in next to
// gateway.mjs as participants.mjs).
//
// Only call-scoped facts belong here: what anyone in the call could see or
// was shown. The hosted gateway hands this text to a stranger's agent, so
// nothing about the machine running the bot goes in (local server, profile,
// session log, versions, calendar, browser tabs, errors). The desktop server
// adds those itself, after the summary.
//
// The input is the local server's /api/sync/<room> payload. Its participants
// are the call's tiles as the speaker tracker sees them: { name, speaking,
// isSelf, isBot?, isPseudo? }. isBot is set by apps that cross-reference the
// registered bot members themselves; an older app leaves it out, so members
// (role 'bot', by name or display name) are checked here too.
//
// No imports: the gateway loads this file on its own, outside the repo.

const lower = (s) => String(s || '').trim().toLowerCase();

// One entry per person in the call: { name, self, bot, speaking }.
// selfName is the bot's own name (status.botName, from newer apps, counts too):
// the tracker does not always mark the bot's tile isSelf, and an agent told
// "the bot is a stranger" talks about itself.
export function callRoster(data, selfName) {
  const participants = Array.isArray(data?.participants) ? data.participants : [];
  const me = new Set([lower(selfName), lower(data?.status?.botName)].filter(Boolean));
  const botNames = new Set();
  for (const m of data?.members || []) {
    if (!m || m.role !== 'bot') continue;
    if (m.name) botNames.add(lower(m.name));
    if (m.displayName) botNames.add(lower(m.displayName));
  }
  const seen = new Set();
  const roster = [];
  for (const p of participants) {
    const name = String(p?.name || '').trim();
    // "You" is Meet's label for the viewer's own tile before it names it.
    if (!name || p.isPseudo || (name === 'You' && !p.isSelf)) continue;
    const key = lower(name);
    if (seen.has(key)) continue;
    seen.add(key);
    const self = !!p.isSelf || me.has(key);
    roster.push({
      name,
      self,
      bot: !self && (!!p.isBot || botNames.has(key)),
      speaking: !!p.speaking,
    });
  }
  return roster;
}

const tagsOf = (p, { speaking = true } = {}) => {
  const tags = [];
  if (p.self) tags.push('you, this bot');
  else if (p.bot) tags.push('bot');
  if (speaking && p.speaking) tags.push('speaking');
  return tags;
};

// The list as indented lines, one person each, for get_room_info.
export function formatRosterLines(roster) {
  if (!roster.length) return '  (none detected yet)';
  return roster.map((p) => {
    const tags = tagsOf(p);
    return `  - ${p.name}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  }).join('\n');
}

// One short line: "In the call: Ana, Ben (bot), Nano (you, this bot)."
// Speaking is left out: it is stale by the time the agent reads a join reply.
// Empty roster -> null, so callers can leave the line out.
export function inTheCallLine(roster) {
  if (!roster.length) return null;
  const names = roster.map((p) => {
    const tags = tagsOf(p, { speaking: false });
    return `${p.name}${tags.length ? ` (${tags.join(', ')})` : ''}`;
  });
  const others = roster.filter((p) => !p.self).length;
  const tail = others === 0 ? ' Nobody else is here yet.' : '';
  return `In the call: ${names.join(', ')}.${tail}`;
}

// "Screen sharing:" line.
//
// Reads the people pane, which lists every share as its own entry, rather than
// the toolbar's single "<name> is presenting" slot. Measured live with three
// shares up at once: the toolbar named only the most recent, and named nobody
// while the bot was presenting.
export function screenSharingLine(status = {}, data = {}) {
  const shares = Array.isArray(data?.screenShares) ? data.screenShares : [];
  if (!shares.length) {
    // Fall back to the toolbar signal rather than asserting "no": on a Meet
    // build where the people-pane markup has moved, silence is better than a
    // confident wrong answer.
    if (status.sharing) return 'Screen sharing: yes (by you)';
    if (status.presenterName) return `Screen sharing: yes, by ${status.presenterName}`;
    return 'Screen sharing: nobody';
  }
  const names = shares.map((s) => s.name).filter(Boolean);
  return `Screen sharing: ${names.length}: ${names.join(', ')}`
    + (status.sharing ? ' (one of them is you)' : '');
}

const WHITEBOARD_EXCERPT = 500;

// The call itself, as text: room, status, mode, sharing, links, chat,
// participants, whiteboard excerpt. `data` is the bot's /api/sync/<room>
// payload; selfName the bot's own name. peerSharing is what other bots
// announced they are sharing (the desktop server reads it from the website;
// the gateway passes none).
//
// Fields are picked one by one on purpose: never spread `status` in here.
export function callSummary({ roomId, data, selfName, peerSharing = [] } = {}) {
  const status = data?.status || {};
  const lines = [
    `Room: ${roomId || data?.roomId || 'unknown'}`,
    // Absent between calls: the id is minted on join and cleared on leave.
    data?.callId ? `Call id: ${data.callId}` : null,
    `Call status: ${status.callStatus || 'unknown'}`,
    `Mode: ${status.mode || 'active'} (active=responds freely, passive=only when named, silent=listens but never speaks)`,
    // Everyone sharing, not just the bot.
    screenSharingLine(status, data),
  ];
  if (status.someoneElsePresenting) lines.push(`Someone else presenting: ${status.presenterName || 'yes'}`);
  const shareUrl = status.screenShareUrl || status.whiteboardLoadedUrl; // #177 rename; tolerate old field
  if (shareUrl) lines.push(`Currently sharing: ${shareUrl} (what the bot's screen share shows now)`);
  const peers = (peerSharing || []).filter((m) => m?.name);
  if (peers.length) {
    // WHO is presenting Meet's own UI says; this is WHAT another bot
    // announced it is sharing, which Meet has no way to tell.
    lines.push('Peer bots sharing:\n'
      + peers.map((m) => `  - ${m.name}: ${m.screenShareUrl || '(url not announced)'}`).join('\n'));
  }
  if (status.whiteboardUrl) {
    lines.push(`Whiteboard URL (just the board, no room UI): ${status.whiteboardUrl} (share this in chat so participants can view the whiteboard)`);
  } else if (status.localBoardUrl) {
    // #976: not signed in to the website, so the app draws the board itself.
    // Says so without printing that local address.
    lines.push('Whiteboard: drawn by the app on this machine (this bot is not signed in to the website), so there is no link to share. '
      + 'People see it only through your screen share: update_whiteboard, then start_share if nothing is being presented.');
  }
  if (status.roomUrl) lines.push(`Full room URL (whole room UI): ${status.roomUrl}`);
  if (status.chatUnread) lines.push('Chat: unread message(s), use read_chat to see them');

  const roster = callRoster(data, selfName || status.botName);
  lines.push('', `## Participants (in call): ${roster.length}`, formatRosterLines(roster));

  const wb = String(data?.whiteboard?.content || '') || '(empty)';
  lines.push('', '## Whiteboard', wb.slice(0, WHITEBOARD_EXCERPT));
  return lines.filter((l) => l != null).join('\n');
}
