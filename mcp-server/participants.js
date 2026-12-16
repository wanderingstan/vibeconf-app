// Who is in the call, for the agent: get_room_info's participants section and
// the hosted gateway's join_call / call_status replies (experiments/demo-gateway,
// whose deploy.sh copies this file in next to gateway.mjs as participants.mjs).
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
