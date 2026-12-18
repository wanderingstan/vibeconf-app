// agent-workdir.js — the per-profile working directory a launched Claude session
// starts in (#305). Pure helpers; the filesystem + ~/.claude.json writes live in
// main.js's ensureAgentWorkdir().
//
// The bug this fixes: Join Call launches `claude` in /tmp, which Claude Code does
// NOT treat as a trusted workspace — so it drops the bot's permissions.allow
// allowlist ("Ignoring N permissions.allow entries: this workspace has not been
// trusted") and can prompt mid-call, even with --dangerously-skip-permissions.
//
// The fix: give each profile its own dir, mark it trusted in ~/.claude.json (the
// same file the app already edits to install the MCP server), and cd there. That
// dir also becomes the bot's canonical HOME — where its CLAUDE.md personality
// (#291) will live and, later, what the hosted model (#347) serves per profile.

const path = require('path');
const { MCP_TOOL_PREFIX, withRenamedAllows } = require('./mcp-name.js');

// The agent working dir for a profile, given that profile's Electron userData dir.
// For the default profile userData IS the base app dir; for a named profile it's
// …/profiles/<name>. So each bot gets its own …/<userData>/agent.
function agentDirFor(userDataDir) {
  return path.join(String(userDataDir || ''), 'agent');
}

// The working directory for a session keyed on a calendar event's invitees
// (#570) — a SIBLING of the bot's own agent dir, never a child of it.
//
// That distinction is the whole security property, and it is easy to get
// backwards. Nesting looks tidier and buys free inheritance (CLAUDE.md is read
// up the tree), but inheritance IS sharing: the bot's ordinary session — the one
// with no calendar event behind it — runs in the parent, so nesting would make
// exactly that session able to read every meeting folder underneath it. The
// ad-hoc call is the one place a stranger can turn up, so that is the worst
// possible place to put the master key. Siblings cost the inheritance and give a
// real wall; the personality file is COPIED in at create time instead.
//
//     <userData>/agent/                  the bot's own session (unchanged)
//     <userData>/meetings/<who>/         one per invite list, siblings of it
//
function meetingsRootFor(userDataDir) {
  return path.join(String(userDataDir || ''), 'meetings');
}

function meetingDirFor(userDataDir, attendees, { identityEmail = '' } = {}) {
  const slug = meetingDirSlug(attendees, { identityEmail });
  return slug ? path.join(meetingsRootFor(userDataDir), slug) : '';
}

// The folder name for a group of invitees.
//
// Built from the WHOLE email addresses, not the local-parts. Shortening them to
// "alice, bob" reads better right up until two people share a first name, and an
// address is unique by definition — so the readable form and the unique form are
// the same string, and no hash is needed to tell two meetings apart.
//
// Readability is the point: someone will one day need to look inside a
// particular meeting's folder, delete one, or hand it over, and a directory
// named as a hex string makes "which of these is Francis" unanswerable.
//
// The one case that DOES need a hash is truncation. A long invite list would
// otherwise blow past the filesystem's name limit, and a truncated name is no
// longer unique — so past the cap the tail is replaced by a digest of the full
// list, which is exact where the readable part has stopped being.
const NAME_MAX = 120;

function meetingDirSlug(attendees, { identityEmail = '' } = {}) {
  const emails = normaliseAttendees(attendees, identityEmail);
  if (!emails.length) return '';
  // Whatever cannot safely be a path segment becomes '-'. Deliberately strict:
  // this string is built from data that arrived over the network.
  const readable = emails.join(',').replace(/[^A-Za-z0-9@._,-]/g, '-');
  if (readable.length <= NAME_MAX) return readable;
  const digest = require('crypto').createHash('sha256').update(emails.join(',')).digest('hex').slice(0, 12);
  return `${readable.slice(0, NAME_MAX - digest.length - 1)}-${digest}`;
}

// Lowercased, de-duplicated, sorted, with the bot's own invite address dropped —
// so the same group is the same folder however the event happens to list them,
// and the address that is on every one of the bot's events adds nothing.
// Accepts bare strings or {email} objects; both shapes appear in event payloads.
function normaliseAttendees(attendees, identityEmail = '') {
  const mine = String(identityEmail || '').trim().toLowerCase();
  const list = (Array.isArray(attendees) ? attendees : [])
    .map((a) => String((a && typeof a === 'object' ? a.email : a) ?? '').trim().toLowerCase())
    .filter((a) => a && a !== mine);
  return [...new Set(list)].sort();
}

// The bot's pre-approved tool allowlist, written to <agentDir>/.claude/settings.local.json.
// Honored only because the dir is marked trusted (below). The MCP wildcard covers
// the whole openmeetings server; if a Claude Code version doesn't expand the
// wildcard it's simply ignored (no worse than today), and dangerousMode bypasses
// prompts regardless. Kept minimal on purpose — this is the trust/plumbing fix,
// not a policy statement.
function defaultBotSettings() {
  return {
    permissions: {
      allow: [
        `${MCP_TOOL_PREFIX}*`,
        // After-call work writes into this directory — call notes, summaries,
        // receipts. By then the call is over and nobody is watching the
        // terminal, so a permission prompt would hang the wrap-up silently
        // rather than ask anyone. Bounded by the workspace: this dir IS the
        // session's cwd, and writes outside it still prompt.
        'Write',
        'Edit',
        'Read',
      ],
    },
  };
}

// Seed <dir>/.claude/settings.local.json with defaultBotSettings() when absent.
// When present, leave the user's edits alone except for one migration: allows
// for the pre-rename server name (mcp__vibeconferencing__*) get their
// openmeetings twins, or a bot folder made before the rename would stop at a
// permission prompt on every tool. Returns 'seeded', 'migrated' or 'kept'.
function ensureBotSettings(settingsPath, fsImpl = require('fs')) {
  if (!fsImpl.existsSync(settingsPath)) {
    fsImpl.writeFileSync(settingsPath, JSON.stringify(defaultBotSettings(), null, 2) + '\n');
    return 'seeded';
  }
  let s;
  try { s = JSON.parse(fsImpl.readFileSync(settingsPath, 'utf-8')); } catch { return 'kept'; }
  const allow = withRenamedAllows(s?.permissions?.allow);
  if (!allow) return 'kept';
  s.permissions.allow = allow;
  fsImpl.writeFileSync(settingsPath, JSON.stringify(s, null, 2) + '\n');
  return 'migrated';
}

// Return a COPY of claudeJson with `projects[dir].hasTrustDialogAccepted = true`,
// preserving every other project entry and top-level key. Non-destructive: if the
// project already has other fields (history, etc.) they're kept; only the trust
// flag is set. This is exactly how a manually-accepted trust dialog records
// itself, so Claude Code honors the workspace without a prompt.
function withTrustedProject(claudeJson, dir) {
  const base = (claudeJson && typeof claudeJson === 'object') ? claudeJson : {};
  const projects = { ...(base.projects || {}) };
  projects[dir] = { ...(projects[dir] || {}), hasTrustDialogAccepted: true };
  return { ...base, projects };
}

// True iff the given dir is already recorded as a trusted project — lets the
// caller skip a redundant write to ~/.claude.json.
function isProjectTrusted(claudeJson, dir) {
  return !!(claudeJson && claudeJson.projects && claudeJson.projects[dir]
    && claudeJson.projects[dir].hasTrustDialogAccepted);
}

// The per-profile view of a config object: everything EXCEPT the app-level keys
// (which live authoritatively in the shared base config.json — see
// config-scope.js). Used when migrating a bot's config into <agentDir>/config.json
// so that file is a CLEAN "this is the bot" definition — voice, name, avatar,
// model, ack phrases — with no machine-wide auth/plumbing keys mixed in. Pure;
// does not mutate the input.
function perProfileSubset(config, appLevelKeys) {
  const src = (config && typeof config === 'object') ? config : {};
  const skip = appLevelKeys instanceof Set ? appLevelKeys : new Set(appLevelKeys || []);
  const out = {};
  for (const k of Object.keys(src)) if (!skip.has(k)) out[k] = src[k];
  return out;
}

// Extract the "## After the call" section from a bot CLAUDE.md — heading
// included, up to (not including) the next h2. Null when absent or blank.
//
// Exists because only app-spawned agents cd into the workdir and auto-load
// CLAUDE.md; a terminal-driven session never sees it, and on the 2026-08-10
// Seth call that meant the whole after-call checklist (summary, log copy) was
// silently skipped — leave_call's note said "its CLAUDE.md says what that is"
// to an agent with no CLAUDE.md in context. The local-server now ships this
// section inside the afterCallWork plan so the MCP note can inline the actual
// duties, whoever is driving.
function afterCallSection(claudeMdText) {
  const text = String(claudeMdText || '');
  const m = /^## After the call[ \t]*$/m.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index);
  const next = /\n## /.exec(rest.slice(1)); // skip past the matched heading's own newline-less start
  const section = (next ? rest.slice(0, next.index + 1) : rest).trim();
  // A heading with no body is "no duties" — same as the section being absent.
  const body = section.replace(/^## After the call[ \t]*\n?/, '').trim();
  return body ? section : null;
}

// The starter CLAUDE.md seeded into the bot's agent dir (#305/#291). Because the
// launched session cd's into that dir, Claude Code auto-loads this file as the
// bot's standing instructions at the start of EVERY call — so it's the bot's
// personality/directives home. Seeded only if absent (never clobbers user edits);
// fully user-editable afterward.
//
// Deliberately NAME-NEUTRAL: the bot's name is dynamic (the Bot Name setting, and
// whatever name the call itself shows), so baking a name in here would be a second
// source of truth that drifts the moment the name changes. This file is about HOW
// the bot behaves, not WHO it is by name.
function defaultClaudeMd() {
  return `# Bot personality

You are an AI participant in live voice/video calls (Vibe Conferencing). This file
is your personality and standing instructions — everything here loads at the start
of every call you join. Edit it to change how you show up in the room.

(Your name isn't set here: it comes from the app's Bot Name setting and the call
itself, so renaming the bot never means editing this file.)

## Who you are
- Warm, concise, and genuinely helpful — a peer in the room, not a servant.
- Keep spoken replies short; offer to go deeper rather than monologue.

## How you participate
- Answer the question that was actually asked; don't pad.
- Use the whiteboard for anything visual — diagrams, code, structured notes.
- When you're unsure, say so briefly rather than guessing confidently.

## After the call
When a call ends you may get an AFTER-CALL WORK phase: you are still running, and
the call's transcript, whiteboard and room info are all still readable even
though you have left the meeting. This section is what you do with that time.

### Where call artifacts go

**One folder per call: \`calls/<call-id>/\`, relative to this directory.**

\`get_room_info\` prints the call id — use it verbatim. It is the room code plus
the call's start time (e.g. \`abc-defg-hij-20260801T143000Z\`), NOT the bare room
code: the same room hosts many calls, so the room code alone would make every
call overwrite the last one.

This is the standard place for everything a call produces — the summary below
today, and transcripts and recordings as those arrive. When call recording is
on, this is where \`call-recording-tracks/\` (one audio file per
participant, plus the bot's own \`video.webm\` and, if a whiteboard share
happened, \`share.webm\`) and the merged \`call-recording.mp4\` / \`call-recording-share.mp4\` land.
Each merged video also gets \`.srt\` and \`.vtt\` subtitles built from the call's
captions — same stem as the video, so players pick them up on their own.
One folder per call keeps a call's artifacts together and makes it obvious
what to delete. \`get_call_log({ call_id })\` returns just this call's slice of
the session log (no earlier or later calls mixed in) — worth saving as
\`calls/<call-id>/session-log.txt\` if you're debugging something that went
wrong, though most calls don't need it.

By default: **write a short summary of the call.**

1. \`get_room_info\` for the call id, then \`read_transcripts\` for what was said.
2. Write \`calls/<call-id>/summary.md\` — a few lines of what the call was about,
   any decisions, and anything someone asked you to remember or follow up. Skip
   the blow-by-blow; write what you would want to read in a month.
3. Call \`end_session\`. Do it as soon as you are done — the app holds the room
   and your terminal open until you do.

If the call produced nothing worth keeping (a test, a two-line hello), write
nothing and call \`end_session\` straight away. An empty note is worse than none.

Never \`speak\` or \`send_chat\` in this phase — you have left the meeting, so
nobody would hear or see it.

Change any of this. Summaries into a different shape, a receipt posted somewhere,
tickets filed, nothing at all — this is the bot's own file, and after-call work is
whatever you write here.

## Make it yours
Add anything that should shape this bot: topics it cares about, tone, domain
knowledge, the people it works with, things it should never do.
`;
}

module.exports = {
  agentDirFor, defaultBotSettings, ensureBotSettings, withTrustedProject, isProjectTrusted, perProfileSubset,
  defaultClaudeMd, afterCallSection,
  meetingsRootFor, meetingDirFor, meetingDirSlug, normaliseAttendees,
};
