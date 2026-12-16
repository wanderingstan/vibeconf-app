#!/usr/bin/env node

/**
 * MCP Server for Vibeconferencing Agent
 *
 * Lets AI agents (Claude Code, etc.) interact with a Google Meet call
 * through the vibeconferencing.com sync API. The Chrome extension
 * handles the Meet-side (virtual camera, mic, captions, TTS).
 *
 * Tools:
 *   - read_transcripts: Read what people are saying in the call
 *   - wait_for_speech: Long-poll — blocks until someone finishes speaking
 *   - speak: Say something in the call (spoken via TTS)
 *   - update_whiteboard: Update the shared whiteboard/screen
 *   - get_room_info: Get current room state
 *
 * Configuration via environment variables:
 *   VIBECONF_ROOM_ID   - The Meet code / room ID (required)
 *   VIBECONF_BOT_NAME  - Bot's display name (default: "Unnamed bot")
 *   VIBECONF_BASE_URL  - API base URL (default: http://127.0.0.1:7865 — the Electron app's local server)
 *   VIBECONF_PORT_BASE - shifts the whole local port block (default 7865; see port-layout.js).
 *                        The defaults above and below move with it; explicit values still win.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execSync, execFileSync } from "child_process";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { resolveInstance, joinNameFromRouting } from "./instance-routing.js";
import { formatCallClock } from './call-time.js';
import { parseMeetRoomId } from "./meet-room.js";
import { describeNoCall } from "./detected-calls.js";
import { callRoster, formatRosterLines, inTheCallLine } from "./participants.js";
import { resolvePortBase, portLayout } from "./port-layout.js";
import { findLocalImages, rewriteLocalImages } from "./whiteboard-images.js";
import { TOOL_ANNOTATIONS } from "./tool-annotations.js";

// The app's local port block (port-layout.js). 7865 and friends unless
// VIBECONF_PORT_BASE moves it, which the app does for a second macOS user on
// the same machine so the two users' bots never find each other.
const PORT_LAYOUT = (() => {
  const r = resolvePortBase({ env: process.env });
  if (r.warning) console.error(`[vibeconf-mcp] ${r.warning}`);
  return portLayout(r.base);
})();

let ROOM_ID = process.env.VIBECONF_ROOM_ID || "";
let BOT_NAME = process.env.VIBECONF_BOT_NAME || "Unnamed bot";
// The local app instance this session drives. Starts at the env/default port, but
// join_call RE-BINDS it to the instance matching the requested profile name, so a
// single agent session can target any running profile regardless of which port
// the app baked into the MCP config (#301). Reassigned in routeToInstance().
let BASE_URL = process.env.VIBECONF_BASE_URL || `http://127.0.0.1:${PORT_LAYOUT.defaultBot}`;
// The port this session was EXPLICITLY pinned to, captured before anything can
// re-bind BASE_URL. The app writes VIBECONF_BASE_URL into each profile's own MCP
// config, so when it's set we know which instance this terminal belongs to and
// can skip the "which profile did you mean?" prompt. Null when unset — the
// default 7865 happens to be the default profile's port, and inferring from that
// would silently pick a profile the user never named.
const PINNED_PORT = (() => {
  const m = String(process.env.VIBECONF_BASE_URL || "").match(/:(\d+)/);
  return m ? Number(m[1]) : null;
})();
// Backend (Vercel) base — used for REMOTE session logs shipped by other machines
// (get_session_log with an `instance` arg / list_log_instances). Distinct from
// BASE_URL, which is this machine's local Electron app.
const WEBSITE_URL = (process.env.VIBECONF_WEBSITE_URL || "https://vibeconferencing.com").replace(/\/$/, "");
const LOGS_TOKEN = process.env.VIBECONF_LOGS_TOKEN || "";

// Remote-log READS authorize by the logged-in user, the same way #386 made
// remote-log WRITES work — the app already sends `Cookie: vc_session=…` beside
// the shared token on every flush (electron-app/session-log.js), and the
// backend accepts it. Reads never followed, so they were stuck on a shared
// secret that has to be distributed and rotated by hand.
//
// Measured 2026-08-18: `x-vibe-logs-token` gets a flat 401 from /api/logs while
// the session cookie gets a 200. So the token path was not merely unset on this
// machine, it was dead — which is why rotating the key never helped anyone.
//
// The session lives in the app's own store, written at login. Read fresh per
// call rather than cached at startup, so logging in (or out) takes effect
// without restarting this server — an MCP server started days ago is the normal
// case, not the exception.
//
// NOT a fix for bots: a bot profile has no vc_session, because nobody logs bot
// profiles into vibeconferencing.com. Their remote logging is separately broken
// and needs its own answer.
// The app's data folder. "Open Meetings" since the Dec 2026 rename; an older
// build still writes "Vibeconferencing" (the app leaves that path as a link to
// the new one once it has migrated), so fall back to it when the new folder
// isn't there yet.
const APP_DATA_NAMES = ["Open Meetings", "Vibeconferencing"];
function _appDataParent() {
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support");
  if (process.platform === "win32") return process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  return process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
}
function _appUserDataDir() {
  const parent = _appDataParent();
  for (const name of APP_DATA_NAMES) {
    const dir = join(parent, name);
    if (existsSync(dir)) return dir;
  }
  return join(parent, APP_DATA_NAMES[0]);
}

function _sessionCookie() {
  // The top-level config.json is the Default profile's store, which is where a
  // human actually logs in. A named profile's store is checked first so a
  // pinned bot profile that HAS been logged in is honoured.
  const base = _appUserDataDir();
  const candidates = [];
  const prof = process.env.VIBECONF_PROFILE;
  if (prof) candidates.push(join(base, "profiles", prof, "config.json"));
  candidates.push(join(base, "config.json"));
  for (const p of candidates) {
    try {
      const tok = JSON.parse(readFileSync(p, "utf8")).vcSessionToken;
      if (tok) return `vc_session=${tok}`;
    } catch { /* not this one */ }
  }
  return null;
}

// Headers for a backend log request: the user session when we have one, and the
// shared token when it is set. Sending both mirrors the app's write path and
// costs nothing — whichever the backend still honours wins.
function _logAuthHeaders() {
  const headers = {};
  const cookie = _sessionCookie();
  if (cookie) headers.Cookie = cookie;
  if (LOGS_TOKEN) headers["x-vibe-logs-token"] = LOGS_TOKEN;
  return Object.keys(headers).length ? headers : undefined;
}

// #356: attach the local control token to calls aimed at a 127.0.0.1 app instance.
// The Electron app writes a per-launch bearer token to
// ~/.vibeconferencing/local-tokens/<port>.token (0600). We read it per-request and
// send `Authorization: Bearer <token>`; a browser page can't read that file, so it
// can't forge the header. Remote (WEBSITE_URL) calls pass straight through
// unchanged. A missing token file sends no header, which now means a 401 rather
// than nothing (#201 turned enforcement on by default) — and that is the point:
// no token for this port means this is not our app, most likely another macOS
// user account's instance holding the port. Failing loudly there beats driving
// the wrong bot. All local calls go through vfetch(), so this is one choke point.
const _nativeFetch = globalThis.fetch;
function _localToken(port) {
  try {
    return readFileSync(join(homedir(), ".vibeconferencing", "local-tokens", `${port}.token`), "utf8").trim() || null;
  } catch { return null; }
}
function vfetch(url, opts = {}) {
  try {
    const u = new URL(typeof url === "string" ? url : url.url);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost") {
      const tok = _localToken(u.port || "80");
      if (tok) opts = { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${tok}` } };
      // Marks this as the agent's own call, which is what the app counts as
      // proof the agent is alive (agent-liveness.js requestIsAgentActivity).
      opts = { ...opts, headers: { ...(opts.headers || {}), "X-Open-Meetings-Client": "agent" } };
    }
  } catch { /* non-URL input — pass through untouched */ }
  return _nativeFetch(url, opts);
}
const MCP_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf-8')).version;
  } catch {
    return "unknown";
  }
})();
const MCP_VERSIONS = {
  mcp: MCP_VERSION,
  node: process.version,
};

// ── Multi-profile instance discovery + routing (#301) ────────────────────────
// Multiple app instances (profiles) can run at once, each on its own local-server
// port. The agent's MCP config bakes ONE port, so without this a single session
// could only ever reach one instance. Instead we discover running instances by
// probing the local port range (each /api/sync/no-room reports its profile, port,
// and bot name) and, on join_call, RE-BIND this session's BASE_URL to the instance
// whose PROFILE matches the requested name. (Per the profile==agent direction, the
// name passed to /join-call is the profile to drive, not a display name.)

function probePorts() {
  // The env BASE_URL's port is always probed; plus a default range. Override the
  // range via VIBECONF_PORT_RANGE="7865-7910" (the default, which moves with
  // VIBECONF_PORT_BASE: base .. base+45).
  const set = new Set();
  const envPort = Number((BASE_URL.match(/:(\d+)/) || [])[1]);
  if (envPort) set.add(envPort);
  const range = process.env.VIBECONF_PORT_RANGE || `${PORT_LAYOUT.scanFirst}-${PORT_LAYOUT.scanLast}`;
  const [lo, hi] = range.split("-").map(Number);
  if (Number.isFinite(lo) && Number.isFinite(hi)) for (let p = lo; p <= hi; p++) set.add(p);
  return [...set];
}

// The supervisor's directory (#301) — one call to a fixed port instead of 46
// probes, and an authoritative answer rather than an inferred one.
//
// A scan can only report who is LISTENING. The supervisor knows what each bot
// is supposed to be, because it is the thing that launched them — which is the
// difference that matters in #517, where a bot is answering on a port that is
// not its own.
//
// Null (never a throw) when there is no supervisor, so the caller falls back to
// the scan. That fallback is not ceremony: the supervisor is an ordinary app
// window the user is free to quit, and an agent must keep working when they do.
const SUPERVISOR_URL = process.env.VIBECONF_SUPERVISOR_URL
  || `http://127.0.0.1:${process.env.VIBECONF_SUPERVISOR_PORT || PORT_LAYOUT.supervisor}`;

async function askSupervisor() {
  try {
    const resp = await vfetch(`${SUPERVISOR_URL}/api/instances`, { signal: AbortSignal.timeout(900) });
    if (!resp.ok) return null;
    const body = await resp.json();
    if (!body?.ok || !Array.isArray(body.instances)) return null;
    // A supervisor that is up but has found nothing is a real answer — an empty
    // fleet — and must not be mistaken for "no supervisor", which would send us
    // scanning for bots it already knows are absent.
    return body.instances.map((i) => ({ ...i, baseUrl: i.baseUrl || `http://127.0.0.1:${i.port}` }));
  } catch {
    return null;
  }
}

// The launcher's browser scan: the call links it has found in Chrome/Brave/
// Safari tabs. The scan lives in the launcher, not in any one bot, so this is
// the answer to "what call is the user in" even when no bot is running.
// Null when there is no launcher.
async function askSupervisorForCalls() {
  try {
    const resp = await vfetch(`${SUPERVISOR_URL}/api/detected-calls`, { signal: AbortSignal.timeout(900) });
    if (!resp.ok) return null;
    const body = await resp.json();
    return body?.ok ? body : null;
  } catch {
    return null;
  }
}

// Returns [{ port, baseUrl, profile, botName, callStatus, roomId }] for live instances.
async function scanForInstances() {
  const results = await Promise.all(probePorts().map(async (port) => {
    try {
      const resp = await vfetch(`http://127.0.0.1:${port}/api/sync/no-room`, { signal: AbortSignal.timeout(900) });
      if (!resp.ok) return null;
      const d = await resp.json();
      const s = d.status || {};
      return {
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        // The default profile reports null — normalize so it's addressable as "default".
        profile: s.localProfile || "default",
        botName: s.currentCallBotName || s.configuredBotName || null,
        // Kept separate from botName: this is the profile's OWN display name (what
        // the panel is set to), which is what a profile-addressed join should join
        // under — not currentCallBotName, a per-call override from a past call.
        configuredBotName: (s.configuredBotName || "").trim() || null,
        callStatus: s.callStatus || null,
        roomId: d.roomId || null,
        // Where this instance's bot works (#517). A session running in that
        // folder IS this bot, regardless of the port its config baked.
        agentWorkdir: s.agentWorkdir || null,
      };
    } catch { return null; }
  }));
  return results.filter(Boolean);
}

// Ask the supervisor; scan only if there isn't one.
async function discoverInstances() {
  const fromSupervisor = await askSupervisor();
  if (fromSupervisor) return fromSupervisor;
  return scanForInstances();
}

// resolveInstance lives in ./instance-routing.js (pure, unit-tested). Behaviour:
// name = profile (preferred) or display name. Backward-compatible — a single
// running instance is used as-is (the name is then just the display name), and
// discovery turning up nothing keeps the current BASE_URL (env default) so
// existing single-instance setups are unaffected.

// Say it out loud when the baked port pointed somewhere else (#517).
//
// This is the whole reason that bug was expensive: every call SUCCEEDED. Buddy
// spoke, and the words came out of Pepper's tile, and neither app saw anything
// wrong — Pepper's instance was asked to speak, so it spoke. Working it out took
// asking get_room_info which profile had answered. Once is enough; a warning
// per tool call would be its own kind of noise.
let warnedAboutPin = false;
function warnIfPinMisleads(routed, instances) {
  if (warnedAboutPin || routed.matchedBy !== "workdir" || !PINNED_PORT) return;
  if (routed.instance.port === PINNED_PORT) return;
  warnedAboutPin = true;
  const pinned = instances.find((i) => i.port === PINNED_PORT);
  console.error(
    `[vibeconferencing] This session's MCP config points at port ${PINNED_PORT}`
    + (pinned ? ` (profile "${pinned.profile}")` : " (not running)")
    + `, but it is running in profile "${routed.instance.profile}"'s folder`
    + ` — using :${routed.instance.port}. A terminal started by hand inherits the`
    + ` user-scoped MCP config, which bakes the primary app's port; that is how a`
    + ` second bot ends up speaking through the first bot's tile.`,
  );
}

// Bind this session's BASE_URL to the instance the name targets. Returns
// { ok, instance?, matchedBy? } or { error }. matchedBy tells the caller whether
// the name was an ADDRESS (a profile) or a label — see instance-routing.js.
async function routeToInstance(name) {
  let instances;
  try { instances = await discoverInstances(); }
  catch { return { ok: true }; } // discovery failed → keep current BASE_URL, let the join surface a real error
  let cwd = null;
  try { cwd = process.cwd(); } catch { /* no cwd — fall back to the pin */ }
  const r = resolveInstance(name, instances, { pinnedPort: PINNED_PORT, cwd });
  if (r.error) return { error: r.error };
  if (r.keep) return { ok: true };
  if (r.instance) {
    warnIfPinMisleads(r, instances);
    BASE_URL = r.instance.baseUrl;
    return { ok: true, instance: r.instance, matchedBy: r.matchedBy };
  }
  return { ok: true };
}

function botSyncPayload(name = BOT_NAME, payload = {}) {
  return {
    sender: name,
    role: "bot",
    ownerName: name,
    versions: MCP_VERSIONS,
    ...payload,
  };
}

// #360: render the "your previous utterance was cut off" record (from a
// wait_for_speech poll's `speechTruncated` or a speak result's
// `previousSpeechTruncated`) as an agent-facing note. speak() answers at
// dispatch time, so a barge-in that truncated playback is only learnable
// here, after the fact. Empty string when there is nothing to report.
function formatSpeechTruncation(t) {
  if (!t) return '';
  const where = t.cutSeconds != null ? `~${t.cutSeconds}s in` : 'between sentences';
  const heard = t.spoken ? `Heard: ${JSON.stringify(t.spoken)}. ` : 'NOTHING of it was heard. ';
  // A #350 resume replays the cut sentence's tail on its own; only what the
  // synth loop never produced stays unheard in that case.
  if (t.resumed) {
    return `\n[CUT OFF — your previous utterance was interrupted ${where}. ${heard}`
      + `The cut sentence is auto-resuming now — do NOT repeat it. `
      + `But this part was never synthesized and will NOT play: ${JSON.stringify(t.unspokenRest)}. `
      + `If it still matters, work it into your next turn, reworded for where the conversation is now.]`;
  }
  const unheard = [t.unspokenTail, t.unspokenRest].filter(Boolean).join(' ');
  return `\n[CUT OFF — your previous utterance was interrupted ${where}, though speak() reported it as spoken. ${heard}`
    + `NOT heard: ${JSON.stringify(unheard)}. `
    + `The room only got the first part. If the unheard part still matters, work it into your next turn — `
    + `reworded for where the conversation is now, without re-saying what already played. If it's been overtaken, let it go.]`;
}

let lastPollTime = null;
// Locks BOT_NAME for the duration of the current call. Once a join_call
// succeeds, the bot's identity is fixed until the call ends — a mid-call
// rename would leave the Meet display name, the already-registered
// local-server member, and post-rename POST senders mismatched.
//
// The lock auto-clears on leave_call and on the next join_call when the
// local-server reports callStatus is no longer 'in-call' (handles
// host-ended, network drop, user-clicked-Leave, app-restart cases without
// a push channel from the app to the MCP server).
let botNameLocked = false;

// When the agent omits bot_name, prefer the user's live panel preference
// (the local-server's configuredBotName) over the frozen env default — so an
// env default like VIBECONF_BOT_NAME never silently flows into the call and
// overwrites what the user set in the panel (#212). Cached for the process
// lifetime to avoid repeated GETs; falls back to the env BOT_NAME when the
// local-server isn't reachable (cold start).
let cachedConfiguredName; // undefined = not fetched, null = unavailable
async function fetchConfiguredBotName() {
  if (cachedConfiguredName !== undefined) return cachedConfiguredName;
  try {
    const resp = await vfetch(`${BASE_URL}/api/sync/no-room`);
    const data = await resp.json();
    cachedConfiguredName = String(data?.status?.configuredBotName || '').trim() || null;
  } catch {
    cachedConfiguredName = null;
  }
  return cachedConfiguredName;
}

async function resolveBotName(name) {
  const explicit = String(name || '').trim();
  if (explicit) return explicit;
  const configured = await fetchConfiguredBotName();
  return configured || BOT_NAME;
}

// The display name to join under. joinNameFromRouting decides it from the routed
// instance (see instance-routing.js — a profile-matched name is an ADDRESS and
// must not overwrite that profile's own name); only when routing says nothing do
// we fall back to the cached configured name / env default.
async function displayNameForJoin(argName, routed) {
  return joinNameFromRouting(argName, routed) || (await resolveBotName(null));
}

// Sent to the agent when it connects. A Claude agent also gets the join-call
// skill, but nothing else does (Codex, any MCP client), so the one thing every
// agent needs first, how to find the call, is said here (#953).
const SERVER_INSTRUCTIONS = [
  "These tools drive a bot in a video call (Google Meet, Zoom, Teams, Slack huddles) through the Vibeconferencing app running on this machine.",
  "To join a call: call get_room_info with no arguments. If the app is already in a call it says so; otherwise it lists the call URLs it has detected in the user's browser. Pass that URL to join_call. If several bots are running, list_call_instances shows them.",
  "Don't look for calls yourself (AppleScript, osascript, reading browser tabs): the app already scans the browsers, and get_room_info reports what it found. If nothing is detected, ask the user for the link.",
  "Once in the call, call wait_for_speech to hear the room, then answer with speak. speak keeps listening by default and returns what is said next, so answer that with speak again: the loop is speak, speak, speak. Call wait_for_speech again only after a timeout or a speak with listen_after: false.",
].join("\n\n");

const server = new McpServer({
  name: "vibeconferencing",
  version: "0.1.0",
}, { instructions: SERVER_INSTRUCTIONS });

// Every tool gets its title and hints from tool-annotations.js (#982). Set on the
// registered tool directly: update() would announce a tool-list change.
{
  const registerTool = server.tool.bind(server);
  server.tool = (name, ...rest) => {
    const t = registerTool(name, ...rest);
    const a = TOOL_ANNOTATIONS[name];
    if (a) { t.title = a.title; t.annotations = a; }
    return t;
  };
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function getRoomStatus(roomId) {
  const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`);
  return resp.json();
}

async function waitForSharingState(roomId, expected, { timeoutMs = 7000, intervalMs = 300, stablePolls = 1 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = null;
  let matches = 0;

  while (Date.now() < deadline) {
    await sleep(intervalMs);
    lastStatus = await getRoomStatus(roomId);
    if (lastStatus.status?.sharing === expected) {
      matches++;
      if (matches >= stablePolls) return lastStatus;
    } else {
      matches = 0;
    }
  }

  return lastStatus || await getRoomStatus(roomId);
}

// --- get_session_log ---
// Returns recent lines from the Electron app's session log (#173). Useful for
// post-mortem debugging when something went weird mid-call — e.g. a share
// dropped, a whiteboard rendered blank, or two bots in the same room
// diverged in behavior. The log file lives at status.sessionLogPath (also
// returned in get_room_info), and persists across MCP polls.
server.tool(
  "get_session_log",
  "Read recent lines from a Vibeconferencing session log. By default reads THIS machine's local Electron app (post-mortem mid-call weirdness — failed shares, blank whiteboards, unexpected state). Pass 'instance' to instead read a REMOTE bot's log shipped to the backend (another machine running with the remoteLogging pref on, e.g. for debugging Seth's bots) — list available instance IDs with list_log_instances. Optional 'grep' filters by case-insensitive regex (e.g. 'screen|share|present').",
  {
    lines: z.number().optional().describe("How many recent log lines to return. Default 200 (local) / 500 (remote). Max 5000."),
    grep: z.string().optional().describe("Case-insensitive regex filter applied before truncation. E.g. 'screen|share' to focus on screen-share activity."),
    instance: z.string().optional().describe("Remote instance ID (from list_log_instances, e.g. 'seths-mbp--default'). When set, reads the remote log from the backend instead of this machine's local app."),
  },
  async ({ lines, grep, instance }) => {
    const params = new URLSearchParams();
    if (lines) params.set('lines', String(lines));
    if (grep) params.set('grep', grep);
    const isRemote = !!instance;
    const url = isRemote
      ? `${WEBSITE_URL}/api/logs/${encodeURIComponent(instance)}${params.toString() ? '?' + params.toString() : ''}`
      : `${BASE_URL}/api/session-log${params.toString() ? '?' + params.toString() : ''}`;
    const auth = isRemote ? _logAuthHeaders() : undefined;
    const resp = await vfetch(url, auth ? { headers: auth } : undefined);
    const data = await resp.json();
    if (!data.success) {
      return { content: [{ type: "text", text: `Error: ${data.error || "Unknown error"}` }] };
    }
    if (data.error) {
      return { content: [{ type: "text", text: `Error: ${data.error}` }] };
    }
    const label = isRemote ? `Remote log: ${instance}` : (data.filePath ? `Session log: ${data.filePath}` : '');
    const header = label ? `${label} (${data.returnedLines}/${data.totalLines} lines${data.truncated ? ', truncated' : ''})\n---\n` : '';
    return { content: [{ type: "text", text: header + (data.content || '(empty)') }] };
  }
);

// --- get_call_log ---
// Returns just ONE call's slice of this machine's session log (#287), bounded
// by the `[call] id=...` markers written at call start/end (#292). This is the
// after-call-work counterpart to the "share this call's log" UI button (#255):
// same underlying slice, but returned directly instead of uploaded, so an
// agent can save it (e.g. calls/<call-id>/session-log.txt) alongside a
// summary, or a script can pull it for offline analysis. Call IDs come from
// get_room_info / call-status responses seen earlier in the call — this
// works for any past call ID, not just the currently-active one, since
// after-call work runs post-hangup once the live call ID has been cleared.
server.tool(
  "get_call_log",
  "Get just one call's slice of this machine's session log — the events between that call's start and end markers, with no earlier or later calls mixed in. This is for after-call work (e.g. saving a log alongside a call summary) or scripts that need one call's events; unlike get_session_log it returns exactly one call, not a recent-lines window. Pass the call_id seen earlier (e.g. from get_room_info) — works for past calls too, not just the current one.",
  {
    call_id: z.string().describe("The call ID to slice out, e.g. 'abc-defg-hij-20260809T164900Z' (from get_room_info or a `[call] id=...` log line)."),
  },
  async ({ call_id }) => {
    const url = `${BASE_URL}/api/call-log?callId=${encodeURIComponent(call_id)}`;
    const resp = await vfetch(url);
    const data = await resp.json();
    if (!data.success) {
      return { content: [{ type: "text", text: `Error: ${data.error || "Unknown error"}` }] };
    }
    if (!data.lineCount) {
      return { content: [{ type: "text", text: `No log lines found for call_id "${call_id}". Check the ID matches a '[call] id=...' marker in the session log.` }] };
    }
    const header = `Call log: ${call_id} (${data.lineCount} lines, ${data.filePath})\n---\n`;
    return { content: [{ type: "text", text: header + data.content }] };
  }
);

// --- list_log_instances ---
// List remote bots currently shipping session logs to the backend (remoteLogging
// pref on). Returns instance IDs to pass to get_session_log({ instance }).
server.tool(
  "list_log_instances",
  "List remote Vibeconferencing instances that are shipping their session logs to the backend (machines/bots with the remoteLogging pref on). Returns each instance's ID, app version, profile, current room, and how long ago it was last seen. Use the returned instanceId with get_session_log({ instance }) to read that bot's log — handy for debugging another person's bots (e.g. Seth's) without terminal access to their machine.",
  {},
  async () => {
    const auth = _logAuthHeaders();
    const resp = await vfetch(`${WEBSITE_URL}/api/logs`, auth ? { headers: auth } : undefined);
    const data = await resp.json();
    if (!data.success) {
      // "unauthorized" is the common failure and the least self-explanatory:
      // say which credentials were actually offered, so the next person does
      // not spend an afternoon rotating a key that was never the problem.
      const why = data.error === 'unauthorized'
        ? `unauthorized — sent: ${[_sessionCookie() ? 'vc_session (app login)' : null,
            LOGS_TOKEN ? 'x-vibe-logs-token' : null].filter(Boolean).join(' + ') || 'no credentials'}.`
          + ' Log in to vibeconferencing.com in the app to authorize reads as your user.'
        : (data.error || "Unknown error");
      return { content: [{ type: "text", text: `Error: ${why}` }] };
    }
    const insts = data.instances || [];
    if (!insts.length) return { content: [{ type: "text", text: "No instances are reporting (remoteLogging may be off everywhere)." }] };
    const lines = insts.map((i) => {
      const age = i.lastSeen ? `${Math.round((Date.now() - new Date(i.lastSeen).getTime()) / 1000)}s ago` : '?';
      return `• ${i.instanceId} — v${i.version || '?'}, profile=${i.profile || '?'}, room=${i.room || '—'}${i.callStatus ? ` (${i.callStatus})` : ''}, seen ${age}`;
    });
    return { content: [{ type: "text", text: `Remote logging instances (${insts.length}):\n${lines.join('\n')}\n\nRead one: get_session_log({ instance: "<id>" })` }] };
  }
);

// --- read_transcripts ---
server.tool(
  "read_transcripts",
  "Read recent transcripts from the Google Meet call. Returns what participants have said. Use the 'since' parameter for incremental updates (pass the 'asOf' value from the previous call).",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
    since: z.string().optional().describe("ISO timestamp for incremental polling. Omit for recent history. Use the asOf value from the previous response."),
  },
  async ({ room_id, since }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    const sinceParam = since ? `?since=${since}` : "";
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}${sinceParam}`);
    const data = await resp.json();

    if (!data.success) {
      return { content: [{ type: "text", text: `Error: ${data.error || "Unknown error"}` }] };
    }

    lastPollTime = data.asOf;

    const entries = data.transcript?.entries || [];
    const members = data.members || [];

    // Each entry is now one logical speaker turn (#178 snapshot model); no
    // dedup needed. The old dedup-by-keep-longest was a workaround for the
    // accumulating-text bug and would now drop legitimate consecutive turns
    // from the same speaker.
    const deduped = entries;

    const transcriptText = deduped
      .filter((e) => e.participantName !== BOT_NAME || e.role === "bot")
      .map((e) => `[${e.participantName}]: ${e.text}`)
      .join("\n");

    const memberList = members.map((m) => m.name).join(", ");

    const result = [
      `Room: ${roomId}`,
      `Polled at: ${data.asOf}`,
      `Members: ${memberList || "none detected"}`,
      ``,
      transcriptText || "(no new transcripts)",
    ].join("\n");

    return { content: [{ type: "text", text: result }] };
  }
);

// --- wait_for_speech ---
server.tool(
  "wait_for_speech",
  "Long-poll: blocks until someone in the call finishes speaking (a pause in conversation). Returns the complete transcript of what was said. Much more efficient than polling read_transcripts repeatedly. The server waits for new speech, then waits for a conversation break (silence) before returning, so you get complete thoughts rather than fragments. Note that speak already does this by default (listen_after), so you only need this after a speak with listen_after: false, after a timeout, or to start listening.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
    silence_seconds: z.number().optional().describe("How many seconds of silence to wait before considering speech 'done'. If omitted, the app's defaultSilenceSeconds preference is used (1.4 by default)."),
    timeout_seconds: z.number().optional().describe("Maximum seconds to wait before returning even if nobody speaks. Default: 55"),
  },
  async ({ room_id, silence_seconds, timeout_seconds }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    return listenForSpeech({ roomId, silence_seconds, timeout_seconds });
  }
);

// The body of wait_for_speech, shared with speak's listen_after (#974). Both
// MUST go through this one function: the poll cursor (lastPollTime) advances
// on every call, so a second copy of this logic would be a second reader of
// the same stream, and each would silently eat turns the other never saw.
async function listenForSpeech({ roomId, silence_seconds, timeout_seconds }) {
  // Only send silence= when the agent explicitly overrides it; otherwise omit
  // it so the server applies the defaultSilenceSeconds preference (tunable via
  // set_preference). Previously this hardcoded a default and ALWAYS sent it,
  // which dead-lettered the pref entirely.
  const silenceParam = silence_seconds != null ? `&silence=${silence_seconds}` : '';
  const waitSec = Math.min(55, timeout_seconds || 55);

  // Get baseline timestamp if we don't have one
  if (!lastPollTime) {
    const baseline = await vfetch(`${BASE_URL}/api/sync/${roomId}`);
    const baseData = await baseline.json();
    lastPollTime = baseData.asOf;
  }

  // Single server-side long-poll request
  const url = `${BASE_URL}/api/sync/${roomId}?since=${lastPollTime}&wait=${waitSec}${silenceParam}&bot=${encodeURIComponent(BOT_NAME)}`;
  const startTime = Date.now();
  const resp = await vfetch(url);
  const data = await resp.json();

  lastPollTime = data.asOf;

  // Terminal conditions — exit the conversation loop without retrying.
  if (data.callFailed) {
    return {
      content: [{
        type: "text",
        text: "Call failed: the bot couldn't enter the Meet (denied or removed). Exiting the conversation loop. Do not retry — tell the user the join failed.",
      }],
    };
  }
  // Single-agent enforcement: server displaced us because another agent
  // started a wait_for_speech against this room. Bail out cleanly so the
  // skill ends its loop instead of fighting for the call.
  if (data.displaced) {
    return {
      content: [{
        type: "text",
        text: "Session displaced: another agent started listening on this call. Exiting the conversation loop. Do not retry wait_for_speech.",
      }],
    };
  }
  // Auto-leave: the bot ended up alone and signed off on its own (#145).
  // Exit the loop — leave_call already fired.
  //
  // #757: say WHICH ending this was. This used to report "everyone else left
  // and the bot was alone" for every autoLeft, which was already loose for the
  // call-ended path and is flatly untrue for a meeting nobody came to — an
  // agent told that goes off and writes up a discussion that never happened.
  // The after-call work is genuinely different work in each case, so the
  // distinction has to survive the trip.
  if (data.autoLeft) {
    const mins = Number.isFinite(data.aloneMinutes) ? data.aloneMinutes : null;
    const waited = mins === null ? "" : ` after about ${mins} minute${mins === 1 ? "" : "s"} alone`;
    const what = {
      "no-show": "Auto-left the call: NOBODY ELSE EVER JOINED" + waited + ". "
        + "There was no meeting — you have no transcript and nothing was discussed, so do not "
        + "write one up. If there is a follow-up to do, it is with whoever did not come.",
      "left-alone": "Auto-left the call: everyone else left and the bot was alone" + waited + ".",
      "call-ended": "Auto-left the call: it ended (the room emptied out or the call was closed).",
      // #555: someone cancelled the join before the bot got in.
      "aborted": "The join was cancelled before the bot got into the call"
        + (data.autoLeftDetail ? ` (${data.autoLeftDetail})` : "") + ". There was no meeting, so there is nothing to write up.",
      // #749: the app left because no agent was driving the bot.
      "no-agent": "Left the call: no agent started listening in time, so the bot was sitting in the meeting mute.",
      "agent-gone": "Left the call: the agent driving the bot disconnected and did not come back.",
    }[data.autoLeftReason] || "Auto-left the call: everyone else left and the bot was alone.";
    return {
      content: [{
        type: "text",
        text: what + " The app has already hung up. "
          + "Do not retry wait_for_speech and do not call leave_call."
          + afterCallWorkNote(data.afterCallWork),
      }],
    };
  }

  const entries = (data.transcript?.entries || []).filter(
    (e) => e.participantName !== BOT_NAME
  );

  const status = data.status || {};
  const statusLine = status.callStatus && status.callStatus !== 'in-call'
    ? `\n[Call status: ${status.callStatus}]` : '';
  // #617 — the bot's sense of time. Bethany: the bots don't know where they
  // are in an hour-long meeting. Both facts were already in this payload and
  // simply never rendered, so the agent could not see what the app knew.
  // Printed on EVERY outcome below, including the silent ones: a bot that has
  // been quiet for ten minutes is the one that most needs to know that.
  const clockLine = '\n' + formatCallClock(status);
  const errorLines = (status.errors || []).length > 0
    ? '\n[Errors: ' + status.errors.map(e => e.message).join('; ') + ']' : '';
  // Surface unread chat on every lull — this is the natural moment to check
  // chat without missing speech. The agent should call read_chat when it sees this.
  const chatLine = data.chatUnread
    ? '\n[Unread chat messages — call read_chat to see them, then respond.]' : '';
  // #673: the shared screen changed while the room was silent. The app noticed
  // it (electron-app/screen-settle.js) and handed us a finished verdict — this
  // side just phrases it. Nothing is computed across the packaging boundary.
  // `attached` is passed in, NOT inferred from data.screenShot: the picture is
  // spliced into one branch only, and this line is appended to three. Keying
  // the wording on the payload told the agent "the picture is attached" in
  // branches that attach nothing.
  //
  // And when a picture IS attached, what it shows depends on whether the crop
  // succeeded — reported by the app as screenShotCropped rather than assumed
  // here. An uncropped capture is the whole Meet view, faces and Meet chrome
  // included; describing that as "the shared screen itself" would have the
  // agent reason from a false account of its own evidence.
  const screenDescription = (attached) => {
    if (!attached) {
      return 'Call get_call_screenshot to LOOK before you say anything: somebody is showing '
        + 'you something rather than telling you.';
    }
    return data.screenShotCropped
      ? 'The picture is attached, cropped to the shared screen itself. LOOK at it before you '
        + 'say anything — somebody is showing you something rather than telling you.'
      : 'The picture is attached, but it is the WHOLE Meet view — the share could not be '
        + 'located, so it is one tile among the participants rather than the screen itself. '
        + 'LOOK before you say anything, and if you cannot read it, say so rather than guessing.';
  };
  const screenLineFor = (attached) => data.screenWake
    ? '\n[The SHARED SCREEN just changed and settled' + (data.screenChange?.regions
        ? ' (' + data.screenChange.regions + ' region(s) of it)' : '')
      + ' — nobody spoke. ' + screenDescription(attached)
      + ' If it does not need a comment, stay silent and wait again.]'
    : '';
  // The branches that do NOT splice an image must not promise one.
  const screenLine = screenLineFor(false);
  // Continuation: this window is the same speaker extending the utterance you
  // already answered. Stay quiet unless there's genuinely new content, to
  // avoid responding twice to one thought.
  const continuationLine = data.continuationOfPriorResponse
    ? '\n[Note: this continues what you already responded to — only reply if it adds genuinely new information; otherwise stay silent and wait again.]' : '';
  // Fast-ack feedback: a short discourse filler (e.g. "Mm-hmm.", "Got it.")
  // already played for the user before your previous response. If your last
  // reply contradicted the ack's tone (e.g. the ack said "Uh-huh." but you
  // ended up saying "no" / "actually I disagree"), you may briefly clarify
  // the mismatch in your next turn. If the ack and your response were
  // consistent, ignore this note.
  // The voice model asked you for something. It is not in the transcript,
  // because a tool call is not speech — this is the only place it appears,
  // and it has usually already told the room it was checking.
  const voiceLine = (data.voiceRequests && data.voiceRequests.length)
    ? `\n\n[THE VOICE ASKED YOU FOR THIS — it has likely already said out loud that it is checking, so answer with brief() rather than leaving it hanging]\n`
      + data.voiceRequests.map((q) => `  • ${q}`).join('\n')
    : '';

  const ackLine = data.previousAckPhrase
    ? `\n[Previous fast-ack played: ${JSON.stringify(data.previousAckPhrase)}. If it didn't fit your real response, you may briefly clarify.]`
    : '';
  // The local-server auto-replayed bot speech that had been queued before
  // a barge-in interruption — the queued thought went out as soon as the
  // floor was clear. Don't try to repeat it; either build on it or stay
  // silent if it already covered what you wanted to say.
  const replayLine = Array.isArray(data.replayedBargeInStash) && data.replayedBargeInStash.length
    ? `\n[Auto-replayed your previously-yielded speech on the silence gap: ${data.replayedBargeInStash.map(s => JSON.stringify(s)).join(' · ')}. That speech already played — do NOT repeat it. Either build on it or stay silent.]`
    : '';

  // #109: the opposite outcome. speak() promised the held reply would
  // auto-replay, and it didn't — so say so out loud. Until now the only
  // signal was the ABSENCE of the replay note above, which is a negative an
  // agent can't read reliably; the reply just vanished and the agent carried
  // on as though the room had heard it.
  const d = data.discardedBargeInStash;
  const discardLine = d && Array.isArray(d.texts) && d.texts.length
    ? `\n[NOT SPOKEN — your held reply was dropped, not replayed (${d.reason}): ${d.texts.map(s => JSON.stringify(s)).join(' · ')}. The room never heard this. If it still matters, say it again — reworded for where the conversation is NOW, not where it was. If it's been overtaken, let it go.]`
    : '';

  // #360: the previous utterance PLAYED but was cut off partway by a
  // barge-in — speak() had already reported it as spoken in full.
  const truncLine = formatSpeechTruncation(data.speechTruncated);

  if (entries.length === 0) {
    const elapsed = Math.round((Date.now() - startTime) / 1000);
    // Chat-triggered wake: a new chat message arrived while the room was quiet
    // (the loop now pipelines chat like speech). Lead with that instead of a
    // misleading "no one spoke / timed out".
    if (data.chatWake) {
      return { content: [{ type: "text", text: `(New chat message — the room was quiet, so you were woken to handle it.)${clockLine}${chatLine || '\n[Call read_chat to see it, then respond aloud and/or in chat.]'}${statusLine}${errorLines}` }] };
    }
    // #673: same shape for a screen that changed in silence. Lead with it, for
    // the same reason: "no one spoke / timed out" is true and useless here.
    if (data.screenWake) {
      // Image FIRST, then the words about it: the agent is being woken
      // specifically to look, so the thing to look at leads.
      const shot = screenshotBlocks(data.screenShot);
      return { content: [
        ...shot,
        { type: "text", text: `(The shared screen changed — the room was quiet, so you were woken to look.)${clockLine}${screenLineFor(shot.length > 0)}${chatLine}${statusLine}${errorLines}` },
      ] };
    }
    // Deaf-bot hint: if Meet captions are off, the bot can't hear anything.
    // Distinguish that from "the room is silent" so the agent can ask humans
    // to re-enable captions instead of looping silent timeouts.
    const deafLine = status.captionsOn === false
      ? '\n[Captions are OFF in Meet — the bot hears via captions, so it is DEAF until they are re-enabled. The app is retrying automatically; if this persists, say or chat: "Could someone turn captions back on? (CC button in Meet\'s toolbar)"]'
      : '';
    return { content: [{ type: "text", text: `(No one spoke. Timed out after ${elapsed} seconds.)${clockLine}${statusLine}${errorLines}${chatLine}${voiceLine}${ackLine}${replayLine}${discardLine}${truncLine}${deafLine}${screenLine}` }] };
  }

  // Each entry is now one logical speaker turn (#178 snapshot model); no
  // dedup needed. The old dedup-by-keep-longest was a workaround for the
  // accumulating-text bug and would now drop legitimate consecutive turns
  // from the same speaker.
  const deduped = entries;

  const transcriptText = deduped
    .map((e) => `[${e.participantName}]: ${e.text}`)
    .join("\n");

  const elapsed = data.elapsed || Math.round((Date.now() - startTime) / 1000);

  // Active-listening background tick (#245): the floor is STILL BUSY — others
  // are talking and you are NOT being addressed. You were surfaced early only
  // so you can keep your understanding current and (optionally) bank a brief
  // active-listening probe for later. Do NOT speak now; update and loop.
  if (data.backgroundTick) {
    return {
      content: [{
        type: "text",
        text: `[BACKGROUND TICK] The conversation is ongoing and you are not being directly addressed. This is mainly your chance to THINK, not to talk.${clockLine}\n\nLatest (${deduped.length} turn(s), ${elapsed}s):\n${transcriptText}\n\nUsually you should just silently update your sense of the discussion (optionally call post_understanding), keep any short interjection you can imagine in mind, then call wait_for_speech again WITHOUT speaking — most ticks should end in silence.\n\nBUT: if something just said genuinely compels you — a point you are uniquely able to add, a question squarely in your wheelhouse, a moment you'd regret staying silent on — you MAY speak ONE short interjection now. Use this sparingly and only when you truly feel you must; if in doubt, stay silent and keep listening.${chatLine}`,
      }],
    };
  }

  return {
    content: [{
      type: "text",
      text: `Speech detected (${deduped.length} speaker turn(s), ${elapsed}s elapsed):${clockLine}\n\n${transcriptText}${chatLine}${voiceLine}${continuationLine}${ackLine}${replayLine}${discardLine}${truncLine}${screenLine}`,
    }],
  };
}

// The operating prompt for a bot whose voice belongs to the realtime model.
//
// Returned by join_call INSTEAD of the normal one, never alongside it, so a
// realtime agent never reads a contract that does not apply to it. The two
// share almost nothing: no speaking, no turn-taking, no urgency judgement.
// This is why there is no separate slash command — the bot's own
// realtimeVoice preference decides, and /join-call does the right thing either
// way.
function realtimeJoinInstructions(botName, room, routedNote, alreadyIn) {
  return [
    alreadyIn
      ? `The bot is already in call ${room} as "${botName}"${routedNote} — nothing was disturbed.`
      : `Joining Meet call ${room} as "${botName}"${routedNote}. **This bot's voice belongs to the realtime model, not to you.**`,
    ``,
    `You are the SLOW half. A speech-to-speech model is in the call: it hears the room as audio, answers in under a second, handles interruption and turn-taking, and speaks in its own voice. **You never speak.** Do not call \`speak\`; it is not your job here.`,
    ``,
    `What it lacks is your access: the repo, your tools, anything you can look up. What you lack is speed. So you feed it facts and it decides, in its own words and its own timing, what to do with them.`,
    ``,
    `**The loop:** \`wait_for_speech\` → decide whether it needs anything → \`brief\` if so → repeat. It returns when a turn ends, whether a human spoke **or the voice model did**; both matter.`,
    ``,
    `**Most turns need nothing from you.** Returning to \`wait_for_speech\` without briefing is a good outcome, not a missed one.`,
    ``,
    `**brief(note)** puts a fact in its context without making it say anything. Write knowledge, not instructions: "the auth refactor is still open" survives being used three turns late; "tell them the auth refactor is open" reads as a script. Brief BEFORE a topic is needed, not after it has been promised — asked for news it had been promised but not given, it once invented a project timeline and named staff who do not exist.`,
    ``,
    `**Correcting it is a first-class job.** Its own words appear in the transcript under the bot's name; read them. It states things confidently and wrongly and cannot detect that itself. But you can be wrong too, and a correction is laundered into confident speech: match your certainty to your source. Flat on the repo, the tests, a file on disk; provenance rather than verdict on anything you looked up ("a search says 69 and raining", not "you were wrong").`,
    ``,
    `**It can ask you directly.** Requests arrive in your \`wait_for_speech\` result under "THE VOICE ASKED YOU FOR THIS". They are not in the transcript, because a tool call is not speech. Treat one as a commitment already made: it has usually told the room out loud that it is checking, so answer with \`brief\` even if the answer is that there is nothing.`,
    ``,
    `**hold_voice(seconds)** when two OTHER people are mid-exchange and nothing the bot says would help. The name gate cannot see that, because such an exchange often names nobody. It expires on its own.`,
    ``,
    `Briefs die with the session: if the bot rejoins, its context is empty and everything you briefed is gone.`,
    ``,
    `**Do not send a final response to the user while the call is active** — if you stop, nothing drives the loop. When the call ends, \`leave_call\` then \`end_session\`.`,
  ].join('\n');
}

// --- hold_voice (EXPERIMENT: realtime voice) ---
server.tool(
  "hold_voice",
  "Ask the voice model to stay quiet for a few seconds. Use it when two OTHER people " +
  "are mid-exchange and nothing the bot says will help: the name gate cannot see that, " +
  "because a back-and-forth between two people often names nobody at all. You can, " +
  "because you are reading the transcript. " +
  "Always short. It expires on its own, so a hold you forget about cannot mute the bot " +
  "for the rest of the call, and there is no need to release it by hand. " +
  "Pass seconds: 0 to release one early if the conversation turns back to the bot.",
  {
    seconds: z.number().min(0).max(120).describe("How long to stay quiet. Keep it to the length of the exchange you are staying out of; 0 releases an active hold."),
    reason: z.string().optional().describe("Why, for the log — e.g. 'Stan and Seth are working through the pricing question'."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ seconds, reason, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    let resp;
    try {
      resp = await vfetch(`${BASE_URL}/api/realtime/hold`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seconds, reason, room_id: roomId }),
      });
    } catch (err) {
      return { content: [{ type: "text", text: `Could not reach the app: ${err.message}` }] };
    }
    let data = {};
    try { data = await resp.json(); } catch { /* non-JSON */ }
    if (resp.status === 409) {
      return { content: [{ type: "text", text: `Not held — ${data.error || "no realtime session"}.` }] };
    }
    if (!resp.ok || !data.success) {
      return { content: [{ type: "text", text: `Not held: ${data.error || resp.status}` }] };
    }
    return { content: [{ type: "text", text: seconds
      ? `Holding for ${data.seconds}s. It expires on its own; call again with seconds: 0 to release sooner.`
      : "Hold released." }] };
  }
);

// --- brief (EXPERIMENT: realtime voice) ---
// Registered unconditionally FOR NOW so it can be tried on a live call. The
// intended end state is a disjoint contract: a realtime-mode agent sees brief
// and never sees speak, and a normal agent the reverse. Until that lands, this
// answers with a plain 409 on a bot that has no realtime session, rather than
// pretending to work.
server.tool(
  "brief",
  "Tell the voice model something it could not know, WITHOUT asking it to say anything. " +
  "This is your main verb. The voice model is fast and conversational but has no access to " +
  "the repo, your tools, or anything you have looked up; you have all of that and are too " +
  "slow to hold a conversation. So you feed it facts and it decides, in its own words and " +
  "its own timing, whether and how to use them. " +
  "Write knowledge, not instructions: 'the auth refactor is still open' survives being used " +
  "three turns late, whereas 'tell them the auth refactor is open' reads as a script. " +
  "Correcting the voice model is a first-class use: it will state things confidently and " +
  "wrongly, it cannot detect that itself, and you can see what it said in the transcript. " +
  "There is no guarantee any given brief is used, or when. Most turns need nothing from you, " +
  "and saying nothing is a good outcome.",
  {
    note: z.string().describe("What the voice model should know, as a plain statement of fact. One or two sentences."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ note, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    let resp;
    try {
      resp = await vfetch(`${BASE_URL}/api/realtime/brief`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note, room_id: roomId }),
      });
    } catch (err) {
      return { content: [{ type: "text", text: `Could not reach the app: ${err.message}` }] };
    }

    let data = {};
    try { data = await resp.json(); } catch { /* non-JSON */ }

    if (resp.status === 409) {
      return { content: [{ type: "text", text:
        `Not briefed — ${data.error || "no realtime session"}. This bot is not running the realtime voice, ` +
        `so there is nothing to brief. Use speak() instead.` }] };
    }
    if (!resp.ok || !data.success) {
      return { content: [{ type: "text", text: `Not briefed: ${data.error || resp.status}` }] };
    }
    return { content: [{ type: "text", text:
      "Briefed. The voice model has it now. It may use it in its own words, at a moment of its " +
      "choosing, or not at all — do not repeat it, and do not expect a confirmation that it landed." }] };
  }
);

// --- speak ---
server.tool(
  "speak",
  "Say something aloud in the call, in the bot's voice, then by default keep listening and return what is said next (see listen_after), so your next move is to answer that. Keep messages concise since they are spoken aloud. Optionally pass an emoji to set the avatar face for this response — match the tone (e.g. 😂 for a joke, 😟 for a concern, 😎 for confidence, 🤓 for a technical answer). Default is 😄.",
  {
    text: z.string().describe("What to say in the call. Will be spoken via TTS."),
    voice: z.string().optional().describe("Override TTS voice for this message (e.g. 'Daniel', 'Karen'). Uses default voice if not specified."),
    emoji: z.string().optional().describe("Single emoji to display on the avatar while speaking this response. Match the tone of what you're saying — e.g. 😂 for funny, 😟 for sympathetic, 😎 confident, 🤓 technical. Falls back to 😄 if not specified."),
    urgency: z.number().min(0).max(1).optional().describe("How much the room needs to hear THIS, RIGHT NOW, over the top of someone else — 0.0 to 1.0. Anchors: 0.0 = filler, only worth saying into dead silence; 0.2 = mildly useful aside; 0.4 = A NORMAL ANSWER TO A NORMAL QUESTION, where most turns belong; 0.6 = the room is blocked on this or it goes stale in seconds; 0.9 = something is wrong right now and waiting makes it worse; 1.0 = genuine danger. GATES INTERRUPTION: 0.5 is the line where you may cut someone off — below it your reply waits for a gap, at or above it plays over them. The question is not 'is this good?' but 'is this worth interrupting a person for?', and for a normal answer that is no. (0.9 previously meant 'a direct answer to a question', so bots scored 0.9 on nearly everything and interrupted constantly.) Omit if you truly can't judge."),
    listen_after: z.boolean().optional().describe("Default true: after speaking, keep listening and return what is said next, exactly as wait_for_speech would, so the conversation loop cannot drop. Pass false only when you are NOT about to listen: a quick acknowledgement before you go off and do work (\"Sure, building that diagram now.\"), or a line you will follow with another speak."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ text, voice, emoji, urgency, listen_after, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    // #974: speak, then (by default) listen. An agent that only ever calls
    // speak still holds a conversation: the most common way a non-Claude agent
    // fell out of a call was answering once and never calling wait_for_speech
    // again. Every outcome below except a hard error goes through here, because
    // each of them, held, dropped, queued or spoken, ends in "now listen".
    const done = async (spokenText) => {
      if (listen_after === false) {
        return { content: [{ type: "text", text: spokenText
          + "\n(listen_after: false, so you are not listening now. Call wait_for_speech as soon as you are done.)" }] };
      }
      const heard = await listenForSpeech({ roomId });
      const [first, ...rest] = heard.content;
      const header = spokenText
        + "\n\n--- Then listened (listen_after). This is what came next; respond to it now. "
        + "Do NOT call wait_for_speech first: these turns are already consumed, and listening again would skip past them. ---\n\n";
      // Keep an image-first result (a screen wake) image-first.
      return first && first.type === "text"
        ? { content: [{ type: "text", text: header + first.text }, ...rest] }
        : { content: [{ type: "text", text: header }, ...heard.content] };
    };

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        transcript: [{ text, ...(voice ? { voice } : {}), ...(emoji ? { emoji } : {}), ...(urgency != null ? { urgency } : {}) }],
      })),
    });

    const data = await resp.json();
    const tx = data.results?.transcript;
    if (tx?.reason === 'mode-silent') {
      return done("Speech suppressed (silent mode).");
    }
    if (tx?.reason === 'user-speaking-stashed') {
      return done("Speech held (not dropped) — the user started talking before your reply could play, so it's been STASHED to auto-replay the moment the floor goes quiet. Do NOT recompose or repeat it now. Keep listening; the next listen result will tell you which way this went. Either it played, and you'll get an 'Auto-replayed your previously-yielded speech' note — build on it, don't repeat it. Or the conversation moved on and it was dropped, and you'll get a 'NOT SPOKEN — your held reply was dropped' note — the room never heard it, so say it again if it still matters. You do not have to infer either outcome from silence.");
    }
    if (tx?.reason === 'user-speaking') {
      return done("Speech dropped — the user started speaking before your response could play. Respond to what they said instead of repeating this one.");
    }
    // #253: the PREVIOUS speech never reached anyone. Playback happens after the
    // speak call has already answered, so this is the first honest moment to say
    // so — and it matters most right here, where the agent is about to build on
    // a reply the room never heard.
    const failed = tx?.previousPlaybackFailed;
    let priorWarning = failed
      ? `⚠️ Your PREVIOUS speech was NOT heard — audio playback failed (${failed.reason}). `
        + `Nobody in the room got it. If it still matters, say it again.\n\n`
      : '';
    // #360: the previous speech played but was cut off partway — the agent is
    // about to speak again, believing its full point landed.
    const trunc = tx?.previousSpeechTruncated;
    if (trunc) priorWarning += `⚠️${formatSpeechTruncation(trunc).slice(1)}\n\n`;

    // #199: accepted but NOT yet audible. The app queues speech until the bot is
    // actually in the call, because the virtual mic isn't connected to the other
    // participants before then — speaking earlier plays into the void. Saying
    // "Spoken" here is what sent a stranger-drill debug down a TTS rabbit hole
    // for ~8 minutes while the app sat wedged at 'navigating'.
    if (data.success && tx?.queuedUntilInCall) {
      return done(priorWarning +
        `QUEUED, not spoken — the bot is not in the call yet (status: ${tx.callStatus || 'unknown'}), `
        + `so nobody has heard this. It will play automatically once the bot is in-call; do NOT repeat it. `
        + `If the status does not reach 'in-call' shortly, the join is stuck — check get_room_info rather `
        + `than assuming a voice or TTS problem.`);
    }
    if (data.success && tx?.ok !== false) {
      // #360: "Speaking", not "Spoken" — this answer arrives at dispatch time,
      // before playback finishes (or even starts). If a barge-in cuts the
      // utterance short, the next wait_for_speech/speak result carries the
      // CUT OFF note; this line must not claim delivery it can't know about.
      return done(priorWarning + `Speaking: "${text}"`);
    } else {
      return { content: [{ type: "text", text: `Error: ${data.error || tx?.reason || "Failed to post"}` }] };
    }
  }
);

// --- Preferences: read and write through the APP, not the config file ---
//
// Settings belong to the running bot, and only the app knows which bot that is.
// Its /api/preferences routes each key to the right store (app-level secrets vs
// the per-profile config for whichever profile is running), applies the change
// live, and works on every platform.
//
// This used to write the config file directly, at a hardcoded macOS path that
// pointed at the APP-LEVEL config — so a voice change during a call landed in a
// file the app reads no voice keys from. It looked saved, reported "applies on
// next restart", and was silently ignored forever. Don't reintroduce a file
// write here; add the key to preferences-schema.js instead.

async function getPrefs() {
  try {
    const resp = await vfetch(`${BASE_URL}/api/preferences`);
    const data = await resp.json();
    if (!data?.success) return {};
    return Object.fromEntries((data.preferences || []).map((p) => [p.key, p.value]));
  } catch { return {}; }
}

// One request for the whole set: the app validates every update before writing
// any, so a rejected key can't leave a half-changed voice behind.
async function setPrefs(updates) {
  const resp = await vfetch(`${BASE_URL}/api/preferences`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ updates }),
  });
  const data = await resp.json();
  if (!data?.success) throw new Error(data?.error || 'Failed to save preferences');
  return data;
}

// The handoff into after-call work (#139). Three different endings lead here —
// the agent leaving, everyone else leaving, the meeting ending — and they must
// all say the same thing, or an agent will learn one ending and be surprised by
// the next.
//
// Says "you are still running" as plainly as possible: the previous behaviour was
// an unambiguous STOP, so anything less than explicit will be read as one.
function afterCallWorkNote(plan) {
  if (!plan || !plan.enabled) {
    return ' Your work here is done — exit the conversation loop.';
  }
  // The bot's after-call duties live in the workdir CLAUDE.md, which only
  // app-spawned agents auto-load (they cd into the workdir; a terminal-driven
  // session runs wherever it was launched). The local-server therefore ships
  // the actual "## After the call" section in the plan, and it is inlined
  // here so EVERY transport sees the same checklist. On the 2026-08-10 Seth
  // call the old "its CLAUDE.md says what that is" phrasing left a
  // terminal-driven agent with nothing in context — it ended the session in
  // 0.6s and the summary + log copy were silently skipped.
  const duties = plan.duties
    ? `Your after-call duties, from the bot's CLAUDE.md${plan.workdir ? ` (workdir: ${plan.workdir} — file paths below are relative to it)` : ''}:\n\n${plan.duties}\n\n`
    : `Use them for whatever wrap-up this bot is meant to do — its CLAUDE.md says what that is (a summary, a receipt, notes filed somewhere)${plan.workdir ? `; if you don't have that file in context, read it at ${plan.workdir}/CLAUDE.md` : ''}.\n\n`;
  return ` You are now in AFTER-CALL WORK. You have up to ${plan.seconds} seconds, and you are still running.\n\n`
    + 'The call is over but its state is NOT gone: read_transcripts, read_whiteboard and get_room_info all still '
    + 'work, and still describe the call that just ended. '
    + duties
    + 'Do NOT call speak or send_chat: you have left the meeting, so nobody will hear or see it.\n\n'
    + 'Call end_session as soon as you are finished. That releases the app immediately instead of making it wait out '
    + 'the whole window. If there is nothing to do, call it now.';
}

// --- Helper: the app-level config file ---
//
// Still a direct file read, and correctly so: the ElevenLabs key is app-level
// (one secret per machine, see electron-app/config-scope.js) and preferences
// deliberately don't expose secrets, so there is no API to ask for it. This is
// the ONLY thing that should be read this way.
function getConfigPath() {
  // Where Electron puts userData per platform. The old macOS-only path meant
  // readConfig() returned {} on Windows and Linux, so the bot there believed no
  // ElevenLabs key was configured and quietly fell back to the OS voice.
  return join(_appUserDataDir(), 'config.json');
}

function readConfig() {
  try { return JSON.parse(readFileSync(getConfigPath(), 'utf-8')); } catch { return {}; }
}

function isElevenLabsActive() {
  return !!readConfig().ttsApiKey;
}

// The OS's built-in voices as [{ name, locale, sample, tier }], quality first
// (Premium > Enhanced > plain), English first, then name.
//
// macOS reads `say -v '?'`; Windows has no `say`, so it asks SAPI through
// PowerShell (#18) — the same two commands the app itself renders with.
//
// DUPLICATED from electron-app/system-voices.js on purpose: this file is copied
// into the packaged app standalone (extraResources) and cannot require() into
// electron-app/. Keep the two in sync, same as elevenLabsErrorText below.
function listSystemVoices() {
  if (process.platform === 'win32') return listSapiVoices();
  if (process.platform !== 'darwin') return [];
  return listMacosVoices();
}

// PowerShell that prints "Name|Culture|Gender" per installed SAPI voice, passed
// via -EncodedCommand (base64 UTF-16LE) so execution policy never applies.
function listSapiVoices() {
  const script = [
    `$ErrorActionPreference = 'Stop'`,
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8`,
    `Add-Type -AssemblyName System.Speech`,
    `$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer`,
    `foreach ($v in $synth.GetInstalledVoices()) {`,
    `  if (-not $v.Enabled) { continue }`,
    `  $i = $v.VoiceInfo`,
    `  Write-Output ("{0}|{1}|{2}" -f $i.Name, $i.Culture.Name, $i.Gender)`,
    `}`,
    `$synth.Dispose()`,
  ].join('\n');
  let output;
  try {
    // PowerShell's cold start needs more headroom than `say`'s 5s.
    output = execFileSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { encoding: 'utf-8', timeout: 15000 });
  } catch { return []; }
  const voices = [];
  for (const line of String(output).split('\n')) {
    const parts = line.trim().split('|');
    if (parts.length < 2) continue;
    const name = parts[0].trim();
    if (!name) continue;
    const gender = (parts[2] || '').trim();
    // tier 1, not 2: David/Zira are all most Windows machines have, so demoting
    // them to "lower quality" would leave the recommended group empty.
    voices.push({
      name,
      locale: parts[1].trim().replace('-', '_') || 'en_US',
      sample: gender && gender !== 'NotSet' ? gender : '',
      tier: 1,
    });
  }
  const seen = new Set();
  return voices.filter(v => (seen.has(v.name) ? false : seen.add(v.name)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Parse `say -v '?'` into [{ name, locale, sample, tier }]. Robust to the
// parenthetical multi-locale voices ("Eddy (English (US)) en_US") and numeric
// locales ("Majed ar_001") that the simple column regex drops.
function listMacosVoices() {
  let output;
  try { output = execSync('say -v "?"', { encoding: 'utf-8', timeout: 5000 }); }
  catch { return []; }
  const voices = [];
  for (const line of output.split('\n')) {
    const hash = line.indexOf('#');
    if (hash < 0) continue;
    const left = line.slice(0, hash).trim();
    const sample = line.slice(hash + 1).trim();
    const m = /^(.*\S)\s+([A-Za-z]{2,3}(?:_[A-Za-z0-9]+)?)$/.exec(left);
    if (!m) continue;
    const name = m[1].trim();
    const tier = /\(Premium\)/i.test(name) ? 0 : /\(Enhanced\)/i.test(name) ? 1 : 2;
    voices.push({ name, locale: m[2], sample, tier });
  }
  const seen = new Set();
  const deduped = voices.filter(v => (seen.has(v.name) ? false : seen.add(v.name)));
  deduped.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    const ae = a.locale.startsWith('en'), be = b.locale.startsWith('en');
    if (ae !== be) return ae ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return deduped;
}

// #340: standard macOS voices are mostly robotic — keep only a couple tolerable
// ones up-top; the rest are demoted to "Other". MUST match the panel's
// WHITELISTED_MACOS_STANDARD (electron-app/renderer/panel.js) so the agent's
// list and the settings picker agree.
// TODO(#342): single-source this + the merge logic behind one /api/voices endpoint
// so panel.js and this file stop duplicating the list.
const WHITELISTED_MACOS_STANDARD = ['Daniel', 'Samantha', 'Karen'];
const isWhitelistedStandard = (name) => WHITELISTED_MACOS_STANDARD.some((w) => name === w || name.startsWith(w + ' '));

// Turn a failed ElevenLabs response into a reason the agent can relay.
// ElevenLabs keys are SCOPED: a key that speaks fine can still lack
// `voices_read`, which 401s the list call. A bare "API error 401" sends the
// agent (and the user) hunting for a bad key that isn't bad. The body carries
// detail.status ('missing_permissions' | 'invalid_api_key' | …) and a message
// naming the permission.
//
// Deliberately duplicated from electron-app/elevenlabs-errors.js rather than
// imported: this file is copied into the packaged app standalone
// (extraResources) and cannot reach into electron-app/. Keep the two in sync.
async function elevenLabsErrorText(resp) {
  let detail = {};
  try {
    const body = await resp.json();
    detail = typeof body?.detail === 'string' ? { message: body.detail } : (body?.detail || {});
  } catch { /* empty or non-JSON body — fall through to the status alone */ }
  const status = String(detail.status || '');
  const message = String(detail.message || '');

  if (status === 'missing_permissions' || /missing the permission/i.test(message)) {
    const named = /permission\s+([a-z_]+)/i.exec(message);
    const perm = named ? named[1] : 'voices_read';
    return `the API key lacks the "${perm}" permission (HTTP ${resp.status}). ` +
      `Speaking may still work. Fix it at elevenlabs.io -> Profile -> API Keys by enabling "${perm}".`;
  }
  if (status === 'invalid_api_key' || /invalid api key/i.test(message)) {
    return `the API key was rejected as invalid (HTTP ${resp.status}).`;
  }
  if (status === 'quota_exceeded' || /quota/i.test(message)) {
    return `the ElevenLabs account is out of quota (HTTP ${resp.status}).`;
  }
  return `API error ${resp.status}${message ? ` — ${message}` : ''}`;
}

// Voicebox local-TTS profiles (#340) — mirror the app's list-voicebox-profiles so
// the agent sees the same voices the settings picker does. Best-effort: returns
// [] if Voicebox isn't running.
async function listVoiceboxProfiles() {
  const config = readConfig();
  const url = `${config.voiceboxUrl || 'http://127.0.0.1:17493'}/profiles`;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const resp = await vfetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    if (!resp.ok) return [];
    const profiles = await resp.json();
    return Array.isArray(profiles) ? profiles : [];
  } catch { return []; }
}

// --- suggest_bot_names ---
server.tool(
  "suggest_bot_names",
  "A list of candidate names for this bot, from the app's own curated pool — the same one the panel's name spinner draws from. Use it in the guided setup call so the user PICKS from real options instead of being asked to invent one cold. Names already used by other bots on this machine are excluded. Prefer these over names you make up: the pool is curated for names the bot reliably hears itself called, which is not obvious from a name alone.",
  {
    count: z.number().optional().describe("How many to return (default 12, max 24)."),
  },
  async ({ count }) => {
    try {
      const resp = await vfetch(`${BASE_URL}/api/name-suggestions?count=${count || 12}`);
      const data = await resp.json();
      if (!data.success) {
        return { content: [{ type: "text", text: `Error: ${data.error || "could not get name suggestions"}` }] };
      }
      return { content: [{ type: "text", text: (data.names || []).join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server: ${err.message}` }] };
    }
  },
);

// "Screen sharing:" line for get_room_info.
//
// Reads the people pane, which lists every share as its own entry, rather than
// the toolbar's single "<name> is presenting" slot. Measured live with three
// shares up at once: the toolbar named only the most recent, and named nobody
// while the bot was presenting.
function formatScreenShares(status, data) {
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
  return `Screen sharing: ${names.length} — ${names.join(', ')}`
    + (status.sharing ? ' (one of them is you)' : '');
}

// --- list_visual_assets ---
server.tool(
  "list_visual_assets",
  "Absolute paths to the sample art bundled with the app: one smiling face per emoji set, and every background preset. Use these with update_whiteboard to SHOW the options rather than list their names — write them as ordinary markdown image links, e.g. ![city](/abs/path/city.svg), and lay several out in a table for a grid. Mainly for the guided setup call, where 'pick an emoji set' and 'pick a background' are questions a picture answers instantly. Note the 'native' set is the OS font and has no file — put the character itself (e.g. 🙂) in that cell and let the machine draw it, which IS what picking native means. Sizes differ wildly between sets (the fluent3d PNG is hundreds of pixels, the noto SVG tiny), and markdown cannot size an image, so normalise with set_whiteboard_style, e.g. `table img { height: 84px; width: auto }`.",
  {},
  async () => {
    try {
      const resp = await vfetch(`${BASE_URL}/api/visual-assets`);
      const data = await resp.json();
      if (!data.success) {
        return { content: [{ type: "text", text: `Error: ${data.error || "could not read bundled assets"}` }] };
      }
      const lines = [];
      lines.push("=== Emoji sets (🙂 sample from each) ===");
      for (const e of data.emojiSets || []) lines.push(`${e.set}: ${e.path}`);
      lines.push("native: (no file — the operating system's own emoji font)");
      lines.push("");
      lines.push("=== Background presets ===");
      for (const b of data.backgrounds || []) lines.push(`${b.name}: ${b.path}`);
      lines.push("");
      lines.push("Embed with update_whiteboard: ![name](/that/path). Several in a markdown table gives you a grid.");
      return { content: [{ type: "text", text: lines.join("\n") }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server: ${err.message}` }] };
    }
  },
);

// --- list_fonts ---
server.tool(
  "list_fonts",
  "Font families installed on the machine running the app. Use with set_preference(\"emojiSet\", \"font:<Family>\") to draw the bot's face with a real font instead of the bundled picture sets — e.g. \"font:UnifontExMono\". Call this rather than guessing a name: a family that is not installed falls back to the system emoji font silently, so a typo looks exactly like the feature not working. Names are returned exactly as the system reports them, which is what the preference needs. Not every font has emoji coverage; the interesting ones are those that do.",
  {},
  async () => {
    try {
      const resp = await vfetch(`${BASE_URL}/api/fonts`);
      const data = await resp.json();
      if (!data.success) {
        return { content: [{ type: "text", text: `Error: ${data.error || "could not list fonts"}` }] };
      }
      const fams = data.families || [];
      if (!fams.length) {
        return { content: [{ type: "text", text: "No fonts reported. The app may not have a window open to ask." }] };
      }
      return {
        content: [{
          type: "text",
          text: `${fams.length} font families installed:\n\n${fams.join("\n")}\n\n`
            + `Use one with set_preference("emojiSet", "font:<Family>") — exact name, as listed above.`,
        }],
      };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server: ${err.message}` }] };
    }
  },
);

// --- list_voices ---
server.tool(
  "list_voices",
  "List available text-to-speech voices across all providers — Voicebox (if its local server is running), ElevenLabs (if an API key is configured), and the operating system's built-in voices (macOS `say` voices, or Windows SAPI voices such as 'Microsoft Zira Desktop') — matching what the settings picker shows. To use one, call set_voice with its EXACT name (e.g. 'Ava (Premium)') or id. Prefer Voicebox/ElevenLabs or the Premium/Enhanced macOS voices; the plain 'Other' macOS ones sound robotic.",
  {},
  async () => {
    // The RUNNING bot's voice, from the app — not the config file. Read from
    // the file, this reported whatever was last written there by the old
    // set_voice, which is a different profile's setting at best and a value the
    // app never used at worst.
    const prefs = await getPrefs();
    const sections = [];

    // Current voice, derived from the active provider.
    const usingVb = prefs.ttsProvider === 'voicebox' && prefs.voiceboxProfileId;
    const osLabel = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'system';
    const usingSys = !usingVb && (prefs.ttsProvider === 'macos-say' || !isElevenLabsActive());
    const sysVoiceName = prefs.macosVoice || (process.platform === 'win32' ? 'the system default' : 'Daniel');
    sections.push(`Current voice: ${usingVb ? `Voicebox profile ${prefs.voiceboxProfileId}` : usingSys ? `${sysVoiceName} (built-in ${osLabel})` : 'ElevenLabs (see below)'}`);

    // Voicebox (local TTS) — listed first when the server is up (#340), matching
    // the settings picker's ordering.
    try {
      const vb = await listVoiceboxProfiles();
      if (vb.length) {
        const lines = vb.map((p) => `${p.name} [id: ${p.id}]${(p.preset_engine || p.default_engine) ? ` (${p.preset_engine || p.default_engine})` : ''}`);
        sections.push(`=== Voicebox voices (local) ===\n${lines.join('\n')}\nTo use one, call set_voice with its name or id.`);
      }
    } catch { /* voicebox not running — skip */ }

    if (isElevenLabsActive()) {
      try {
        const resp = await vfetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': readConfig().ttsApiKey } });
        if (!resp.ok) throw new Error(await elevenLabsErrorText(resp));
        const data = await resp.json();
        const voices = data.voices.map(v =>
          `${v.name} — ${`${v.labels?.accent || ''} ${v.labels?.gender || ''} ${v.labels?.age || ''}`.trim()} [id: ${v.voice_id}]`
        );
        sections.push(`=== ElevenLabs voices ===\n${voices.join('\n')}`);
      } catch (err) {
        sections.push(`=== ElevenLabs voices ===\n(error fetching: ${err.message})`);
      }
    }

    // The OS's built-in voices — always shown so the bot can pick a decent
    // built-in voice even when an ElevenLabs key is set (e.g. to save EL quota).
    const sys = listSystemVoices();
    if (sys.length) {
      const fmt = (v) => `${v.name} (${v.locale})`;
      const lines = [`=== Built-in ${osLabel} voices ===`];
      if (process.platform === 'win32') {
        // SAPI has no Premium/Enhanced tiering — it's one flat list, and every
        // entry is a voice the machine can actually speak in.
        lines.push(sys.map(fmt).join(', '));
        lines.push('These are the machine\'s installed SAPI voices; more can be added in Settings → Time & Language → Speech.');
        lines.push('To use one, call set_voice with the EXACT name (e.g. "Microsoft Zira Desktop").');
      } else {
        const premium = sys.filter(v => v.tier === 0).map(fmt);
        const enhanced = sys.filter(v => v.tier === 1).map(fmt);
        const stdEn = sys.filter(v => v.tier === 2 && v.locale.startsWith('en'));
        const stdWhitelisted = stdEn.filter(v => isWhitelistedStandard(v.name)).map(v => v.name);
        const stdOther = stdEn.filter(v => !isWhitelistedStandard(v.name)).map(v => v.name);
        lines.push('★ HIGH QUALITY (recommended) — Premium: ' + (premium.length ? premium.join(', ') : '(none installed)'));
        lines.push('★ HIGH QUALITY — Enhanced: ' + (enhanced.length ? enhanced.join(', ') : '(none installed)'));
        if (stdWhitelisted.length) lines.push(`Decent standard: ${stdWhitelisted.join(', ')}`);
        if (stdOther.length) lines.push(`Other (lower quality): ${stdOther.join(', ')}`);
        lines.push('To use one, call set_voice with the EXACT name including any "(Premium)"/"(Enhanced)" suffix.');
      }
      sections.push(lines.join('\n'));
    }

    return { content: [{ type: "text", text: sections.join('\n\n') }] };
  }
);

// --- set_voice ---
server.tool(
  "set_voice",
  "Change the bot's text-to-speech voice. Use list_voices to see options. Pass the EXACT voice name — a built-in OS voice (e.g. 'Ava (Premium)' on macOS, 'Microsoft Zira Desktop' on Windows), an ElevenLabs voice name/ID, or a Voicebox profile name/id. Matched in that order; the chosen voice becomes primary (its provider is forced, so e.g. a built-in voice wins even with an ElevenLabs key set). Takes effect immediately and is saved to this bot's profile, so it persists after the call and across restarts.",
  {
    voice: z.string().describe("Exact voice name. Built-in OS voice (macOS 'Ava (Premium)' / 'Samantha', Windows 'Microsoft Zira Desktop') or ElevenLabs voice name/ID."),
  },
  async ({ voice }) => {
    try {
      // Each branch writes the provider AND that provider's identifier in one
      // batched request. They are only meaningful together: a provider without
      // its matching id is a bot that can't speak.
      //
      // Match a built-in OS voice first (case-insensitive, exact) — lets the
      // bot pick a built-in voice regardless of the EL key. The stored keys are
      // still named macosVoice/'macos-say' for config compatibility; on Windows
      // they hold a SAPI voice name (#18).
      const osLabel = process.platform === 'win32' ? 'Windows' : 'macOS';
      const sys = listSystemVoices();
      const sysMatch = sys.find(v => v.name.toLowerCase() === voice.toLowerCase());
      if (sysMatch) {
        await setPrefs([
          { key: 'macosVoice', value: sysMatch.name },
          { key: 'ttsProvider', value: 'macos-say' }, // force the built-in voice as primary
        ]);
        return { content: [{ type: "text", text: `Voice changed to the built-in ${osLabel} voice "${sysMatch.name}". It's now your primary voice (ElevenLabs disabled until you switch back), effective immediately and saved to this bot's profile.` }] };
      }

      // Then a Voicebox profile (by name or id) — local TTS, forces provider (#340).
      const vb = await listVoiceboxProfiles();
      const vbMatch = vb.find(p => (p.name || '').toLowerCase() === voice.toLowerCase() || p.id === voice);
      if (vbMatch) {
        await setPrefs([
          { key: 'voiceboxProfileId', value: vbMatch.id },
          { key: 'voiceboxEngine', value: vbMatch.preset_engine || vbMatch.default_engine || 'kokoro' },
          { key: 'ttsProvider', value: 'voicebox' },
        ]);
        return { content: [{ type: "text", text: `Voice changed to Voicebox profile "${vbMatch.name}". It's now your primary voice, effective immediately and saved to this bot's profile.` }] };
      }

      // Else try ElevenLabs by name or ID. The key is app-level, so it comes
      // from the config file rather than the preferences API (which never
      // exposes secrets).
      if (isElevenLabsActive()) {
        const resp = await vfetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': readConfig().ttsApiKey } });
        if (!resp.ok) throw new Error(await elevenLabsErrorText(resp));
        const data = await resp.json();
        const match = data.voices.find(v => v.name.toLowerCase() === voice.toLowerCase() || v.voice_id === voice);
        if (match) {
          await setPrefs([
            { key: 'ttsVoiceId', value: match.voice_id },
            { key: 'ttsProvider', value: 'elevenlabs' },
          ]);
          return { content: [{ type: "text", text: `Voice changed to ElevenLabs "${match.name}", effective immediately and saved to this bot's profile.` }] };
        }
      }

      return { content: [{ type: "text", text: `Voice "${voice}" not found. Call list_voices to see exact available names (built-in voices need the full name, including any "(Premium)"/"(Enhanced)" suffix).` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error setting voice: ${err.message}` }] };
    }
  }
);

// --- set_whiteboard_style ---
server.tool(
  "set_whiteboard_style",
  "Restyle the shared whiteboard with custom CSS — colors, fonts, spacing, backgrounds. Use it when someone asks the board to look a certain way (e.g. \"make the whiteboard black-on-white with a curvy font and pastel colors\"): translate the request into CSS and set it here. The CSS is applied SCOPED to the whiteboard automatically, so write bare declarations for the board itself (e.g. `background:#fafaf5; color:#222; font-family:Georgia,serif`) and nested selectors for content (`h1 { font-family:'Comic Sans MS',cursive; color:#c9a }`, `code { background:#ffe0f0 }`, `a { color:#7a5 }`). It persists for the room and only affects the board (not the call UI). Pass an empty string to reset to the default style. Separate from update_whiteboard, which sets the CONTENT.",
  {
    css: z.string().describe("CSS for the whiteboard. Bare declarations style the board container; nested selectors (h1{}, p{}, code{}, ul{}, a{}) style the markdown content. No @import or external url() (blocked). Empty string resets to default."),
    room_id: z.string().optional().describe("Room/Meet code, defaulting to the VIBECONF_ROOM_ID env var. This does NOT choose which room to write to: there is one whiteboard, the one belonging to the call this app is in, and a code for any OTHER room is refused with an error naming both rooms rather than quietly retargeted onto this room's board (#586 — it used to silently overwrite the board the call was looking at and report success). Leave it unset unless you are deliberately naming the room you are already in.")
  },
  async ({ css, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    try {
      const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(BOT_NAME, { whiteboardStyle: String(css || "") })),
      });
      const d = await resp.json();
      if (d.success || d.results?.whiteboardStyle?.ok) {
        return { content: [{ type: "text", text: css ? "Whiteboard restyled. It updates live on the shared board." : "Whiteboard style reset to default." }] };
      }
      return { content: [{ type: "text", text: `Couldn't set whiteboard style: ${d.error || d.results?.whiteboardStyle?.error || "unknown error"}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server to set whiteboard style: ${err.message}` }] };
    }
  }
);

// --- reload_share ---
// Not whiteboard-specific: re-fetches whatever is currently loaded in the
// share window, markdown board or a URL loaded via load_url alike. Named to
// match the scroll_share/click_share/type_share/stop_sharing convention.
server.tool(
  "reload_share",
  "Force the share window to refresh WITHOUT changing its content — re-fetches whatever is currently shared (the whiteboard, or a page loaded via load_url) and re-renders it. Reach for it if the share looks stale or out of sync. No-op if nothing is currently being shared. Note: set_whiteboard_style already reloads automatically, so this is mainly a manual escape hatch.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    try {
      const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(BOT_NAME, { reloadWhiteboard: true })),
      });
      const d = await resp.json();
      const r = d.results?.reloadWhiteboard;
      if (r?.ok) {
        return { content: [{ type: "text", text: "Share reloaded." }] };
      }
      return { content: [{ type: "text", text: r?.error || "Nothing is being shared to reload." }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server to reload share: ${err.message}` }] };
    }
  }
);

// --- load_url ---
// Split out of update_whiteboard (which used to double as "load any URL into
// the share window"). An agent showing an unrelated site shouldn't have to
// call a tool literally named "whiteboard" to do it.
server.tool(
  "load_url",
  "Load an arbitrary web page into the bot's share window in the Google Meet call — a website, localhost app, or dashboard, live (not a markdown board). Present it first with start_share if you're not already sharing; calling this while presenting swaps the live content to this URL. For markdown/Mermaid content, use update_whiteboard instead.",
  {
    url: z.string().describe("The URL to load into the share window. A local file (image, video) can be given as file:///abs/path with spaces percent-encoded (%20); if the app cannot read it you get an error saying why."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ url, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "load-url", url },
      })),
    });
    const data = await resp.json();
    // A file:// URL the app cannot read is refused by the app with the reason
    // (e.g. macOS blocking access to an external drive) instead of loading a
    // blank window and reporting success.
    if (data.results?.loadUrl?.ok === false) {
      return { content: [{ type: "text", text: `Error: ${data.results.loadUrl.error}` }] };
    }
    if (data.success) {
      return { content: [{ type: "text", text: `Share window now showing: ${url}` }] };
    } else {
      return { content: [{ type: "text", text: `Error: ${data.error || "Failed to load URL"}` }] };
    }
  }
);

// --- update_whiteboard ---
server.tool(
  "update_whiteboard",
  "Update the shared whiteboard content in the Google Meet call. Supports markdown and Mermaid diagrams. To show a local image (e.g. a generated image), pass image_path (absolute local file path) — it gets registered with the app's local server and embedded as markdown. Do NOT put a raw file:// URL in a markdown image tag inside 'content' and do NOT hand-build a base64 data URI — the whiteboard renders in a sandboxed browser that can't load file:// URLs (broken image), and inlining base64 wastes huge amounts of context. image_path is the only correct way to show a local image. To load an arbitrary website/URL instead of markdown, use load_url.",
  {
    content: z.string().optional().describe("Markdown content for the whiteboard. Supports headings, lists, code blocks, Mermaid diagrams, and images. For SEVERAL images (a grid of options, a comparison), write ordinary markdown image links to absolute local paths — ![city](/abs/path/city.svg) — and they are registered and rewritten for you, so you control the layout. Base64 data URIs are still not supported. For a single image appended after the text, image_path is simpler."),
    image_path: z.string().optional().describe("Absolute local file path to an image (png/jpg/gif/webp/svg/bmp/pdf). The local server registers it and embeds it in the markdown. This is the correct way to show a local/generated image — do not build your own file:// link or base64 data URI. If 'content' is also provided, the image is appended after it."),
    room_id: z.string().optional().describe("Room/Meet code, defaulting to the VIBECONF_ROOM_ID env var. This does NOT choose which room to write to: there is one whiteboard, the one belonging to the call this app is in, and a code for any OTHER room is refused with an error naming both rooms rather than quietly retargeted onto this room's board (#586 — it used to silently overwrite the board the call was looking at and report success). Leave it unset unless you are deliberately naming the room you are already in.")
  },
  async ({ content, image_path, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    if (!content && !image_path) {
      return { content: [{ type: "text", text: "Error: One of 'content' or 'image_path' must be provided." }] };
    }

    // image_path: register with the local server and fold the resulting URL
    // into the markdown content (#157). url mode is unaffected — image_path
    // composes with content, not with url.
    // Local image paths written straight into the markdown, e.g.
    // ![city](/abs/path/city.svg) — registered and rewritten here.
    //
    // image_path below handles ONE image, appended after the text. That is
    // useless for a grid: showing eight backgrounds, or one smiley per emoji
    // set, needs several images laid out in a table. Rewriting in place lets
    // the agent control the layout and use as many as it likes.
    // Paths with spaces and file:// URLs are handled in whiteboard-images.js.
    const imageFailures = [];
    if (content) {
      const seen = new Map();
      const tried = new Set();
      for (const { path: p } of findLocalImages(content)) {
        if (tried.has(p)) continue;
        tried.add(p);
        try {
          const r = await vfetch(`${BASE_URL}/api/whiteboard-asset`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: p }),
          });
          const d = await r.json();
          // A path that will not register is left ALONE rather than dropped:
          // the board then shows a broken image at that spot, which is a
          // visible, findable fault. Silently deleting it looks like the agent
          // simply chose not to show anything.
          // The reason goes back to the agent in the tool result, so it can say
          // why rather than describing an image nobody can see.
          if (d.success && d.url) seen.set(p, d.url);
          else imageFailures.push(`${p}: ${d.error || "registration failed"}`);
        } catch (err) {
          imageFailures.push(`${p}: could not reach the app to register it (${err.message})`);
        }
      }
      if (seen.size) content = rewriteLocalImages(content, seen);
    }

    if (image_path) {
      try {
        const regResp = await vfetch(`${BASE_URL}/api/whiteboard-asset`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: image_path }),
        });
        const regData = await regResp.json();
        if (!regData.success) {
          return { content: [{ type: "text", text: `Error registering image_path: ${regData.error || "unknown"}` }] };
        }
        const imgMd = `![image](${regData.url})`;
        content = content ? `${content}\n\n${imgMd}` : imgMd;
      } catch (err) {
        return { content: [{ type: "text", text: `Error contacting local server to register image: ${err.message}` }] };
      }
    }

    // Markdown content mode
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        whiteboard: { content },
      })),
    });

    const data = await resp.json();
    if (data.success) {
      const wb = data.results?.whiteboard || {};
      // #221: a 200 from the app used to mean "I updated my own copy", which is
      // not what anyone is asking. The board is REMOTE — if the write did not
      // reach it, nobody in the room sees this, and the bot needs to know that
      // while it can still say something useful out loud.
      // Stored, but unreadable — the write worked and the room still sees
      // nothing. Distinct from a failed write, and the bot should say something
      // different about it.
      if (wb.readable === false) {
        return { content: [{ type: "text", text:
          `Saved, but the board CANNOT BE DISPLAYED right now — the sync server is failing to serve `
          + `room state, so the whiteboard is blank for everyone in the call. Do not describe this as `
          + `if it were on screen: say the board is down and send the content with send_chat.` }] };
      }
      if (wb.delivered === false) {
        return { content: [{ type: "text", text:
          `The whiteboard did NOT update — ${wb.error || "the shared board could not be reached"}. `
          + `Nobody in the room can see this content. Do not describe it as if it were on screen: `
          + `say the board is unavailable and send the content with send_chat instead.` }] };
      }

      // #366: the write reaching the board says nothing about whether anyone in
      // the room is actually LOOKING at it. Writing and presenting are two
      // different calls, and a bot that only did the first has no way to know
      // it — caught live on the 2026-08-13 call, then named as the general
      // failure by a bot that hit it from the other side an hour earlier.
      // `status.sharing` / `status.presenterName` are the same room-wide
      // presenting signal `get_room_info` already surfaces (formatScreenShares),
      // read fresh here rather than trusting stale local state.
      let presenceNote = "";
      try {
        // The flags live under `status`, not at the top of the sync payload.
        // Reading them off the top made this say "nobody is presenting" after
        // every write, even mid-share (seen on the hosted demo, 2026-12-13).
        const status = (await getRoomStatus(roomId)).status || {};
        if (!status.sharing && !status.presenterName) {
          presenceNote = ` Nobody is presenting anything right now — the room CANNOT see this. `
            + `Use start_share to present the whiteboard, or send_chat instead.`;
        } else if (status.sharing) {
          const shareUrl = status.screenShareUrl || status.whiteboardLoadedUrl || "";
          // Compare pages, not query strings: the share loads the board with
          // surface=share, whiteboardUrl carries surface=viewer.
          const page = (u) => { try { const x = new URL(u); return x.origin + x.pathname; } catch { return u || ""; } };
          const onBoard = !shareUrl || [status.whiteboardUrl, status.roomUrl, status.localBoardUrl].some((u) => u && page(u) === page(shareUrl));
          if (!onBoard) {
            presenceNote = ` But you're currently presenting something else (${shareUrl}), not this board — `
              + `the room can't see this update until your share points back at the whiteboard.`;
          }
        } else if (status.presenterName) {
          presenceNote = ` Note: ${status.presenterName} is presenting right now, not you — if that's not `
            + `this whiteboard, the room can't see this update.`;
        }
      } catch { /* best-effort — a failed status check shouldn't block the write confirmation */ }

      // How much of it fit (#644). The write reaching the board says nothing
      // about whether the room can READ it: content past the fold is invisible
      // and nobody in the room can scroll a video stream. Reported on the same
      // round trip, so the bot can split the board without measuring first.
      //
      // Arrives ALREADY FORMATTED from the app. This file is copied into the
      // package as extraResources and cannot import from electron-app/ — doing so
      // resolves in the repo and then throws ERR_MODULE_NOT_FOUND in the packaged
      // build, killing the MCP server on startup so no bot can connect at all.
      // Shipped exactly that way in 0.8.50; see the regression test.
      const fitNote = wb.fitNote || "";

      const imageNote = imageFailures.length
        ? ` WARNING: ${imageFailures.length} image(s) could NOT be shown (they appear as broken images): `
          + imageFailures.join("; ")
        : "";

      return { content: [{ type: "text", text: `Whiteboard updated (version ${wb.version}).${imageNote}${presenceNote}${fitNote}` }] };
    } else {
      return { content: [{ type: "text", text: `Error: ${data.error || "Failed to update"}` }] };
    }
  }
);

// --- read_whiteboard ---
server.tool(
  "play_audio",
  "Play an audio file INTO the Google Meet call through the bot's virtual mic — everyone hears it. BEST FOR SPEECH/VOICE audio (e.g. a recorded human utterance, a TTS clip): Meet's mic pipeline (noise cancellation + voice-activity detection) aggressively SUPPRESSES non-voice audio, so sound effects and music are filtered out / come through choppy and are NOT reliable through this path — use the whiteboard/screen-share for those instead. Provide exactly ONE source: url (remote audio file), path (absolute local file path — e.g. a clip a local tool just generated), or data (base64-encoded audio bytes). mp3/wav/ogg supported. Sequenced after any spoken ack and treated as speaking (won't talk over itself).",
  {
    url: z.string().optional().describe("Remote audio file URL, e.g. https://example.com/airhorn.mp3"),
    path: z.string().optional().describe("Absolute local file path to an audio file (mp3/wav/ogg). The app reads and plays it — no upload needed."),
    data: z.string().optional().describe("Base64-encoded audio bytes, for audio generated in-memory by a tool."),
    emoji: z.string().optional().describe("Optional emoji to show on the bot's avatar while the audio plays, e.g. 🔊"),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ url, path, data, emoji, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    if (!url && !path && !data) return { content: [{ type: "text", text: "Error: provide one of url, path, or data." }] };
    try {
      const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(BOT_NAME, { meta: { action: "play-audio", url, path, audioData: data, emoji } })),
      });
      const d = await resp.json().catch(() => ({}));
      if (d.success || d.results?.playAudio?.ok) {
        return { content: [{ type: "text", text: `Playing audio (${url ? "url" : path ? "local file" : "inline data"}) into the call.` }] };
      }
      return { content: [{ type: "text", text: `Failed to play audio: ${d.error || "unknown"}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server: ${err.message}` }] };
    }
  }
);

// --- play_sound ---
// Built-in sound-effect library (#sfx). The catalog is generated by
// scripts/build-sounds-manifest.mjs into sounds-catalog.json (committed); the
// actual mp3s ship with the Electron app, which resolves the id → file.
const SOUND_CATALOG = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./sounds-catalog.json', import.meta.url), 'utf-8'));
  } catch { return { ids: [], byCategory: {} }; }
})();

const SOUND_TOOL_DESC = (() => {
  const groups = Object.entries(SOUND_CATALOG.byCategory || {})
    .map(([cat, ids]) => `  ${cat}: ${ids.map((id) => id.split('/')[1]).join(', ')}`)
    .join('\n');
  return [
    "Play a built-in sound effect INTO the call (coin, level-up, success/error chimes, button clicks, portal whoosh, etc.) — a fun way to react. This is a UI/game-feedback library, NOT comedy SFX (no airhorn/rimshot/applause). Pass the sound `name` as \"<category>/<sound>\" (e.g. \"game/coin\", \"notification/success\", \"ui/submit\").",
    "NOTE: sound effects play cleanly only with the Meet 'studio sound' filter OFF — if they come through choppy, set the studioSound preference to false first (set_preference). They go through the bot's virtual mic and are treated as speaking (won't talk over your own speech).",
    "",
    `Available sounds (${SOUND_CATALOG.count || (SOUND_CATALOG.ids || []).length} total), as <category>/<name>:`,
    groups,
  ].join('\n');
})();

server.tool(
  "play_sound",
  SOUND_TOOL_DESC,
  {
    name: z.string().describe('Sound id as "<category>/<name>", e.g. "game/coin", "notification/success", "ui/submit". See the tool description for the full list.'),
    emoji: z.string().optional().describe("Optional emoji to show on the bot's avatar while the sound plays, e.g. 🔊 📣 🎉"),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ name, emoji, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    // Validate against the catalog up front so a typo gets a helpful error
    // instead of silently doing nothing.
    if (!name || !(SOUND_CATALOG.ids || []).includes(name)) {
      const near = (SOUND_CATALOG.ids || []).filter((id) => id.includes((name || '').split('/').pop() || '\0')).slice(0, 8);
      return { content: [{ type: "text", text: `Unknown sound "${name}". ${near.length ? `Did you mean: ${near.join(', ')}? ` : ''}See play_sound's description for the full list.` }] };
    }
    try {
      const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(BOT_NAME, { meta: { action: "play-sound", name, emoji } })),
      });
      const d = await resp.json().catch(() => ({}));
      if (d.success && d.results?.playSound?.ok !== false) {
        return { content: [{ type: "text", text: `Played sound "${name}" into the call.` }] };
      }
      return { content: [{ type: "text", text: `Failed to play sound: ${d.results?.playSound?.reason || d.error || "unknown"}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error contacting local server: ${err.message}` }] };
    }
  }
);

server.tool(
  "read_whiteboard",
  "Read the shared whiteboard: the markdown/Mermaid source text, not a screenshot. By default returns the CURRENT board and its version number. Use that before update_whiteboard to build on what's already there (your own earlier writes or another bot's), or to recall what you put up. Earlier boards are NOT lost when the board is rewritten: the sync server keeps up to 50 prior versions. Pass history: true to list them (newest first, with previews), or version: N to get one prior version back in full, e.g. to recover content that was overwritten or to compare two iterations. (get_room_info also includes the current board, but this is the clean, dedicated read.)",
  {
    history: z.boolean().optional().describe("List the board's stored PRIOR versions (newest first): version number, editor, timestamp, and a short content preview for each. Fetch a full one with version: N."),
    version: z.number().optional().describe("Return one stored prior version in full by its version number, as listed by history: true."),
    room_id: z.string().optional().describe("Room/Meet code, defaulting to the VIBECONF_ROOM_ID env var. This does NOT choose which room to read: the only board readable from here is the one belonging to the call this app is in, and a code for any OTHER room returns an error naming both rooms rather than this room's board under that room's name (#586). Leave it unset unless you are deliberately naming the room you are already in.")
  },
  async ({ history, version, room_id }) => {
    let roomId = room_id || ROOM_ID;
    // Prefer the app's active room when it's in a call — authoritative over a
    // stale env/arg, mirroring get_room_info.
    try {
      const probe = await vfetch(`${BASE_URL}/api/sync/no-room`);
      const probeData = await probe.json();
      const activeStatuses = ["in-call", "joining", "navigating", "waiting-to-be-admitted"];
      if (probeData.roomId && activeStatuses.includes(probeData.status?.callStatus)) {
        // #586: correcting a stale ENV VAR is one thing; overruling an argument
        // the caller actually typed is another. read_whiteboard had the same
        // defect the write tools did — ask for another room's board and you got
        // THIS room's, presented as if it were the one you asked for. A read
        // doesn't destroy anything the way the write did, but a wrong answer
        // here is worse than it looks: reading the board back is exactly how a
        // bot would check whether its cross-room write landed, so the two
        // defects covered for each other. (The 2026-08-28 diagnosis only got
        // anywhere by going around these tools to the sync server directly,
        // where the target room showed total=0.) Name both rooms instead.
        if (room_id && room_id !== probeData.roomId) {
          return { content: [{ type: "text", text:
            `This app is in room ${probeData.roomId}, not ${room_id}, and the only whiteboard it can read `
            + `is that room's. Nothing was read — this did NOT fall back to ${probeData.roomId}'s board, `
            + `because handing you one room's content under another room's name is how #586 happened. `
            + `Omit room_id to read ${probeData.roomId}'s board.` }] };
        }
        roomId = probeData.roomId;
        ROOM_ID = probeData.roomId;
      }
    } catch {
      // Local server unreachable — fall through with whatever roomId we have.
    }
    if (!roomId) {
      return { content: [{ type: "text", text: "Not in a call and no room_id provided — nothing to read." }] };
    }

    // History mode (#380): prior versions live on the sync server, reached
    // through the local server's passthrough so routing matches the rest of
    // whiteboard sync (room code, not call id).
    if (history || version != null) {
      let data;
      try {
        const resp = await vfetch(`${BASE_URL}/api/whiteboard-history?room=${encodeURIComponent(roomId)}&limit=50`);
        data = await resp.json();
      } catch (err) {
        return { content: [{ type: "text", text: `Error contacting local server: ${err.message}` }] };
      }
      if (!data.success) {
        const why = data.error === "no-room"
          ? "Not in a call and no room to look up history for."
          : `Could not fetch whiteboard history: ${data.error || "unknown error"}. The current board may still be readable with a plain read_whiteboard.`;
        return { content: [{ type: "text", text: why }] };
      }
      const entries = data.entries || [];
      if (version != null) {
        const hit = entries.find((e) => Number(e.version) === Number(version));
        if (!hit) {
          return { content: [{ type: "text", text: entries.length
            ? `No stored prior version ${version}. Stored prior versions: ${entries.map((e) => e.version).join(", ")}. For the current board, call read_whiteboard with no version.`
            : "No prior whiteboard versions are stored for this room yet. Only the current board exists." }] };
        }
        const meta = [hit.lastEditor ? `by ${hit.lastEditor}` : null, hit.lastModified ? `at ${hit.lastModified}` : null]
          .filter(Boolean).join(" ");
        const body = (hit.content || "").trim() || "(this version was empty)";
        return { content: [{ type: "text", text: `Whiteboard version ${hit.version}${meta ? ` (${meta})` : ""}:\n\n${body}` }] };
      }
      if (!entries.length) {
        return { content: [{ type: "text", text: "No prior whiteboard versions are stored for this room yet. Only the current board exists (plain read_whiteboard)." }] };
      }
      const lines = entries.map((e) => {
        const preview = (e.content || "").replace(/\s+/g, " ").trim().slice(0, 200) || "(empty)";
        const who = e.lastEditor ? ` by ${e.lastEditor}` : "";
        const when = e.lastModified ? ` at ${e.lastModified}` : "";
        return `- version ${e.version}${who}${when}: ${preview}`;
      });
      const more = data.hasMore ? `\n\n(${data.total} versions stored in total; showing the newest ${entries.length}.)` : "";
      return { content: [{ type: "text", text:
        `Prior whiteboard versions (newest first, previews only). Fetch one in full with read_whiteboard version: N.\n\n${lines.join("\n")}${more}` }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`);
    const data = await resp.json();
    if (!data.success) {
      return { content: [{ type: "text", text: `Error: ${data.error || "Unknown error"}` }] };
    }
    const wb = data.whiteboard || {};
    const content = (wb.content || "").trim();
    if (!content) {
      return { content: [{ type: "text", text: "The whiteboard is currently empty." }] };
    }
    const versionNote = wb.version != null ? ` (version ${wb.version})` : "";
    return { content: [{ type: "text", text: `Current whiteboard contents${versionNote}:\n\n${content}` }] };
  }
);

// --- start_call ---
server.tool(
  "start_call",
  "Start a BRAND-NEW call: creates a fresh Google Meet that anyone with the link can join, sends the bot into it, and opens the user's own browser to it. This is the /call command, and it mirrors the app's \"Call <bot> now\" button. Use it when there is no existing call — to put the bot into a call that ALREADY exists, use join_call instead. If the user is NOT at the machine running the app — driving you from a phone, or from a remote session — pass open_browser: false, and you will get the meeting link back to hand them.",
  {
    bot_name: z.string().optional().describe("Which PROFILE to drive, when several app instances are running. Same routing as join_call. Omit to use the sole running instance, or the one this session is pinned to."),
    open_browser: z.boolean().optional().describe("Whether to open a browser to the meeting ON THE MACHINE RUNNING THE APP. Default true, which is right when the user is sitting at it. Pass false when they are remote (on their phone, in a remote session): no stray tab opens on the unattended desktop, and the response includes the join link so you can give it to them."),
  },
  async ({ bot_name, open_browser }) => {
    try {
      // Same multi-profile routing as join_call: the name selects which running
      // app instance starts the call, so `/call Alice` uses Alice's app.
      const routed = await routeToInstance(bot_name);
      if (routed.error) return { content: [{ type: "text", text: routed.error }] };
      const where = routed.instance
        ? ` (profile "${routed.instance.profile}" on port ${routed.instance.port})`
        : "";

      const remote = open_browser === false;
      const resp = await vfetch(`${BASE_URL}/api/call/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ openBrowser: !remote }),
      });
      const data = await resp.json().catch(() => ({}));

      if (data.success) {
        const room = data.roomId ? ` Room: ${data.roomId}.` : "";
        // The link is always reported: whoever called this is the user's own
        // agent, and without it a remote user can't reach the room they made.
        const link = data.url || (data.roomId ? `https://meet.google.com/${data.roomId}` : null);
        const lead = remote
          ? "No browser was opened on the app's machine — give the user this link so they can join from wherever they are"
          : "The bot is joining and your browser is opening to it. The link, in case you want to pass it on";
        return { content: [{ type: "text", text: link
          ? `Started a new call${where}.${room} ${lead}:\n\n${link}`
          : `Started a new call${where}.${room} The app did not return a join link — check the app's panel for the room.` }] };
      }

      const REASONS = {
        "signed-out": "Not signed in to vibeconferencing.com. Sign in from the app's panel, then try again.",
        "rate-limited": "Too many calls started recently — try again in a few minutes.",
        upstream: "Google couldn't create the room. Try again.",
        "bad-request": "The app sent a malformed request — this is a bug worth reporting.",
        offline: "Couldn't reach vibeconferencing.com. Check the network.",
      };
      const why = REASONS[data.code] || `Couldn't start a call (${data.code || "unknown"}).`;
      return { content: [{ type: "text", text: why }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error starting a call: ${err.message}. Is the Vibeconferencing app running?` }] };
    }
  }
);

// --- start_recording (#209) ---
server.tool(
  "start_recording",
  "Record the current call to disk — one audio file per track (the bot's own voice plus each remote participant's audio, which Meet sends separately) PLUS a video track of the bot's own Meet view, with a manifest that names tracks and time-aligns them. Once recording stops, audio and video are automatically muxed into one playable call-recording.mp4. A small visible status window (elapsed time + Stop button) appears while recording is active — that's expected. Requires an active call. Recording can be started (and stopped, via stop_recording) at ANY point during a live call, not just at launch. Auto-runs on every call when the recordCallAudio pref / VIBECONF_RECORD_CALL is set; this tool starts it on demand otherwise.",
  {
    bot_name: z.string().optional().describe("Which PROFILE to drive, when several app instances are running. Same routing as join_call. Omit to use the sole running instance, or the one this session is pinned to."),
  },
  async ({ bot_name }) => {
    try {
      const routed = await routeToInstance(bot_name);
      if (routed.error) return { content: [{ type: "text", text: routed.error }] };
      const resp = await vfetch(`${BASE_URL}/api/call/record`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on: true }),
      });
      const data = await resp.json().catch(() => ({}));
      if (data.ok) {
        if (data.already) return { content: [{ type: "text", text: `Already recording — files in:\n${data.dir}` }] };
        const notice = data.announced
          ? " I spoke a notice so the room knows it's being recorded — no need to announce it again."
          : "";
        return { content: [{ type: "text", text: `Recording the call (audio, one file per track, + video of the bot's own view).${notice} Saving to:\n${data.dir}` }] };
      }
      const why = data.code === 'not-in-call'
        ? "Not in a call — join or start one first, then record."
        : `Couldn't start recording (${data.code || 'unknown'}${data.detail ? ': ' + data.detail : ''}).`;
      return { content: [{ type: "text", text: why }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error starting recording: ${err.message}. Is the Vibeconferencing app running?` }] };
    }
  }
);

// --- stop_recording (#209) ---
server.tool(
  "stop_recording",
  "Stop the call recording started by start_recording (or by the recordCallAudio pref) — finalizes the per-track audio + video files and manifest, and returns immediately with where they were saved. The mux into one playable call-recording.mp4 continues in the BACKGROUND after this returns (it can take a while on long calls), so the merged file may not exist yet when you read the response — the raw tracks are already safe on disk either way. Can be called at any point mid-call (not just at the end); it never blocks you from speaking or from leave_call. Recording also stops automatically when the bot leaves the call.",
  {
    bot_name: z.string().optional().describe("Which PROFILE to drive, when several app instances are running. Same routing as join_call. Omit to use the sole running instance, or the one this session is pinned to."),
  },
  async ({ bot_name }) => {
    try {
      const routed = await routeToInstance(bot_name);
      if (routed.error) return { content: [{ type: "text", text: routed.error }] };
      const resp = await vfetch(`${BASE_URL}/api/call/record`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on: false }),
      });
      const data = await resp.json().catch(() => ({}));
      if (data.already || !data.dir) return { content: [{ type: "text", text: "No recording was in progress." }] };
      // #388: the merge runs detached in the app now, so its outcome is
      // unknowable at reply time — say what IS true (raw tracks saved) and
      // what is underway, rather than implying the mp4 already exists.
      const mergeNote = data.merging
        ? "\nThe merged call-recording.mp4 is being prepared in the background and will appear in that folder's parent directory when ready."
        : "";
      return { content: [{ type: "text", text: `Recording stopped. ${data.tracks ?? 0} raw track(s) saved to:\n${data.dir}${mergeNote}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error stopping recording: ${err.message}.` }] };
    }
  }
);

// --- leave_call ---
server.tool(
  "leave_call",
  "Leave the Google Meet call. Signals the Electron app to hang up and closes the bot's session.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "leave" },
      })),
    });

    const data = await resp.json();
    if (data.success) {
      botNameLocked = false;
      return { content: [{ type: "text", text: "Left the call successfully."
        + afterCallWorkNote(data.results?.leave?.afterCallWork) }] };
    } else {
      return { content: [{ type: "text", text: `Error: ${data.error || "Failed to leave"}` }] };
    }
  }
);

// --- start_share (alias: share_whiteboard) ---
// "Screen share" is the Meet feature for presenting visual content; the
// whiteboard window is the (only) content source — it can load any URL, not
// just the built-in board. Shared schema + handler so the legacy
// share_whiteboard name keeps working for skills in the wild (#177).
const startShareSchema = {
  room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  width: z.number().optional().describe("Width of the shared board in pixels. Leave unset for the recommended 800 — the whiteboard renderer is TUNED for 800 wide, so markdown/Mermaid boards should keep it. Only change this when sharing a URL whose content wants a different shape."),
  height: z.number().optional().describe("Height of the shared board in pixels. Leave unset for the recommended 800. Square is deliberate: Meet stacks participant tiles down the RIGHT of a shared screen, so a wide board loses its edge behind them."),
  title_bar: z.boolean().optional().describe("Whether the shared window keeps its title bar. Default true — it labels what people are looking at. Pass false for an edge-to-edge capture when the chrome would read as an accident (a screenshot, a design mock, a full-bleed image)."),
};
async function startShareHandler({ room_id, width, height, title_bar }) {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    // Stamp the attempt start so we can filter out stale errors from earlier
    // shares in the same call (e.g. an "ended unexpectedly" from a prior
    // drop must not get mis-reported as the cause of THIS attempt failing).
    const attemptStartedAt = new Date().toISOString();

    // Title bar before the window is built — `frame` is fixed at construction,
    // so asking after the share has started would only affect the NEXT one.
    if (title_bar !== undefined) {
      await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(BOT_NAME, {
          meta: { action: "set-share-title-bar", visible: title_bar },
        })),
      }).catch(() => { /* non-fatal — the share still happens */ });
    }

    // Size first, so the window opens at the requested shape rather than
    // opening square and visibly resizing in front of the room.
    if (width !== undefined || height !== undefined) {
      await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(BOT_NAME, {
          meta: { action: "set-share-size", width, height },
        })),
      }).catch(() => { /* non-fatal — the share still happens at the current size */ });
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "share-whiteboard" },
      })),
    });

    const data = await resp.json();
    if (data.success) {
      // Wait for screen share to complete (or fail) before responding. Polling
      // lets successful shares return quickly and avoids hard-coding a UI delay.
      const statusData = await waitForSharingState(roomId, true, { timeoutMs: 9000, intervalMs: 300, stablePolls: 2 });

      // Check for errors that occurred during THIS share attempt (filter by
      // timestamp — earlier-call errors like "ended unexpectedly" must not
      // bleed into this attempt's diagnostic).
      // Ground truth wins: status.sharing reflects Meet's own "You are
      // presenting" label. If we ARE presenting, it succeeded — even if a
      // transient "Can't share your screen" fired on a first attempt that then
      // recovered. Don't report failure over stale/transient errors when the
      // share is actually live.
      if (statusData.status?.sharing === true) {
        return { content: [{ type: "text", text: "The whiteboard window is now being shared in the call. Use update_whiteboard to change what it shows." }] };
      }

      // Not presenting — explain why, using errors from THIS attempt.
      const errors = statusData.status?.errors || [];
      const shareErrors = errors.filter(
        e => e.message.includes('Screen share') && e.timestamp >= attemptStartedAt
      );
      if (shareErrors.length > 0) {
        const latestError = shareErrors[shareErrors.length - 1];
        return { content: [{ type: "text", text: `Screen sharing failed: ${latestError.message}. The Meet UI may not be in a presentable state. Tell the user the share dropped and offer to retry.` }] };
      }

      return { content: [{ type: "text", text: "Share request was sent but the app reports it isn't presenting yet. The Meet UI may need to be refreshed or focused. Tell the user." }] };
    } else {
      return { content: [{ type: "text", text: `Error: ${data.error || "Failed to share"}` }] };
    }
}
server.tool(
  "start_share",
  "Start sharing the bot's whiteboard window into the call so participants can see it. Set its content with update_whiteboard (markdown/Mermaid), or load_url to show an arbitrary web page instead.",
  startShareSchema,
  startShareHandler
);
server.tool(
  "share_whiteboard",
  "Alias for start_share (kept for back-compat). Starts screen-sharing into the call; defaults to the bot's whiteboard window.",
  startShareSchema,
  startShareHandler
);

// --- share_tab (POC: share the tab you're browsing) ---
// The SAME agent drives a Chrome tab (via the claude-in-chrome extension) and
// this bot, so it already knows the tab's URL — pass it here. The app activates
// that tab and screen-shares its window into the call, live. Reuses the
// screen-share pipeline; the URL is the join key. See share-external-tab.js.
async function shareTabHandler({ room_id, url, app_name }) {
  // Platform guard: the whole locate/isolate/present flow is AppleScript, so this
  // is macOS-only for now. On Windows/Linux, fail LOUD and CLEAR (not with a
  // cryptic "osascript not found") and point at the portable alternatives.
  if (process.platform !== "darwin") {
    return { content: [{ type: "text", text: "Sharing a specific browser tab (share_tab) is macOS-only right now — it uses AppleScript to find and isolate the tab, which Windows/Linux don't support yet. On this platform, tell the user and use start_share to share the whiteboard instead." }] };
  }
  const roomId = room_id || ROOM_ID;
  if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
  if (!url) return { content: [{ type: "text", text: "Error: url is required — the URL of the tab to share (the one you're browsing in Chrome)." }] };

  const attemptStartedAt = new Date().toISOString();
  const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(botSyncPayload(BOT_NAME, { meta: { action: "share-tab", url, appName: app_name } })),
  });
  const data = await resp.json();
  if (!data.success) return { content: [{ type: "text", text: `Error: ${data.error || "Failed to share tab"}` }] };

  const statusData = await waitForSharingState(roomId, true, { timeoutMs: 9000, intervalMs: 300, stablePolls: 2 });
  if (statusData.status?.sharing === true) {
    return { content: [{ type: "text", text: `Now sharing the browser tab (${url}) into the call. It updates live as you browse — narrate or drive it as you like.` }] };
  }
  const errors = (statusData.status?.errors || []).filter(e => e.message.includes('Screen share') && e.timestamp >= attemptStartedAt);
  if (errors.length) {
    return { content: [{ type: "text", text: `Couldn't share the tab: ${errors[errors.length - 1].message}. Common causes: the tab/URL isn't open in Chrome, or screen-recording permission is off.` }] };
  }
  return { content: [{ type: "text", text: "Share request sent but the app isn't presenting yet — the tab may not be open in Chrome, or the Meet UI needs focus. Tell the user." }] };
}
server.tool(
  "share_tab",
  "Share a SPECIFIC browser tab into the Google Meet by its URL — ideal for showing the room the exact page you're browsing with the Chrome tools. Pass the tab's `url`; the app finds that tab in Chrome, makes it active, and screen-shares its window live (participants see it update as you navigate). Prefer this over start_share when you want to present a live external page rather than the bot's own whiteboard. macOS only for now (uses AppleScript to locate the tab); Windows support tracked separately.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
    url: z.string().describe("The URL of the tab to share — the page you're browsing (e.g. from the claude-in-chrome tab you navigated). Matched by substring against open Chrome tabs, so a distinctive URL works best."),
    app_name: z.string().optional().describe("Browser app to search, default 'Google Chrome'. Use 'Brave Browser' if the tab is in Brave."),
  },
  shareTabHandler
);

// --- stop_sharing ---
server.tool(
  "stop_sharing",
  "Stop the bot's screen share in the Google Meet call.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "stop-sharing" },
      })),
    });

    const data = await resp.json();
    if (data.success) {
      // stablePolls 5 x 300ms = 1.5s, deliberately longer than the app's 1s
      // Meet-DOM reconcile tick (#68). Two polls (600ms) could sample the window
      // between our capture stream ending — which sets sharing=false
      // optimistically — and the first reconcile discovering Meet never actually
      // stopped presenting. That would confirm "stopped" from the very
      // optimistic flag this check exists to catch, which is how a bot came to
      // announce it had stopped while its screen was still up in front of the
      // room.
      const statusData = await waitForSharingState(roomId, false, { timeoutMs: 7000, intervalMs: 300, stablePolls: 5 });
      if (statusData.status?.sharing === false) {
        return { content: [{ type: "text", text: "Stopped sharing the whiteboard." }] };
      }
      return { content: [{ type: "text", text: "Stop sharing request was sent, but the app still reports it is presenting. Tell the user it may need a manual Stop presenting click." }] };
    } else {
      return { content: [{ type: "text", text: `Error: ${data.error || "Failed to stop sharing"}` }] };
    }
  }
);

// --- scroll_share ---
server.tool(
  "scroll_share",
  "Scroll the content currently being screen-shared into the call — useful when you've loaded a long website (via load_url) or posted markdown longer than the viewport and want to move down. Scrolls smoothly. Direction: 'down'/'up' move ~one screenful, 'top'/'bottom' jump to the ends. Works on whatever is in the share, URL or markdown alike.",
  {
    direction: z.enum(["down", "up", "top", "bottom"]).optional().describe("Scroll direction. Default: down."),
    amount: z.number().optional().describe("Pixels to scroll for up/down (default: ~85% of the viewport). Ignored for top/bottom."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ direction, amount, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "scroll-share", direction, amount },
      })),
    });
    const data = await resp.json();
    const r = data.results?.scrollShare;
    if (r?.ok) {
      return { content: [{ type: "text", text: `Scrolled ${direction || 'down'}.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "Failed to scroll"}` }] };
  }
);

// --- set_share_size ---
server.tool(
  "set_share_size",
  "Resize the shared board. Works whether or not you are already presenting: with a live share the window resizes and participants see it immediately; otherwise the size is remembered and the next start_share opens at it. RECOMMENDED: 800x800, the default. The whiteboard renderer is tuned for 800 wide, so leave it alone for markdown/Mermaid boards — resizing those makes text and diagrams render at the wrong scale. Change it when the board is showing a URL with its own natural shape: a phone-sized mock (390x844), a wide dashboard (1440x900), a tall document. Square is the default for a reason — Meet stacks the participant tiles down the RIGHT of a shared screen, so a wide board loses its right edge behind them. Clamped to 240-4096px.",
  {
    width: z.number().optional().describe("Width in pixels. Omit to keep the current width."),
    height: z.number().optional().describe("Height in pixels. Omit to keep the current height."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ width, height, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    if (width === undefined && height === undefined) {
      return { content: [{ type: "text", text: "Error: provide width, height, or both." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, { meta: { action: "set-share-size", width, height } })),
    });
    const data = await resp.json();
    const r = data.results?.setShareSize;
    if (r?.ok) {
      const notes = r.notes?.length ? " (" + r.notes.join("; ") + ")" : "";
      return { content: [{ type: "text", text: `Shared board is now ${r.width}x${r.height}${notes}. ${r.applied ? "Applied to the live share." : "Saved — the next share opens at this size."}` }] };
    }
    return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "Failed to resize"}` }] };
  }
);

// --- set_share_title_bar ---
server.tool(
  "set_share_title_bar",
  "Show or hide the title bar on the window you are screen-sharing. It is SHOWN by default and that is usually right — it labels what people are looking at, and it is the only handle for moving that window by hand. Hide it when the chrome would read as an accident rather than a label: a full-bleed image, a design mock, a screenshot you want edge to edge. Note this cannot change during a live share (the window has to be rebuilt): while presenting, the setting is saved and applies to your next start_share, so set it BEFORE you share, or pass title_bar to start_share directly.",
  {
    visible: z.boolean().describe("true = keep the title bar (default). false = hide it for a clean edge-to-edge capture."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ visible, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, { meta: { action: "set-share-title-bar", visible } })),
    });
    const data = await resp.json();
    const r = data.results?.setShareTitleBar;
    if (r?.ok) {
      const state = r.visible ? "shown" : "hidden";
      if (r.unchanged) return { content: [{ type: "text", text: `Title bar was already ${state}.` }] };
      return { content: [{ type: "text", text: r.applied
        ? `Title bar ${state}.`
        : `Title bar will be ${state} on your next share — it can't change while you're presenting.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "Failed to set the title bar"}` }] };
  }
);

// --- click_share ---
server.tool(
  "click_share",
  "Click inside whatever the bot is screen-sharing — a real mouse event, so the page reacts exactly as it would to a person. Use it to drive an app on the board: press a button, open a menu, follow a link, tick a checkbox. PREFER selector over x/y: pass a CSS selector and the click lands on that element's centre, which you can find with inspect_dom. Raw x/y is for content with no addressable elements (a canvas, a map, an embedded viewer) — and note those coordinates are CSS pixels IN THE PAGE, which are NOT screenshot pixels: get_shared_screenshot is 2x on a Retina host, so halve what you measure there. Whatever you click, the room sees it happen.",
  {
    selector: z.string().optional().describe("CSS selector to click, e.g. 'button.submit', '#next', 'a[href=\"/docs\"]'. Clicks the element's centre and scrolls it into view first. Preferred over x/y."),
    x: z.number().optional().describe("X in CSS pixels within the shared page. Only when no selector fits."),
    y: z.number().optional().describe("Y in CSS pixels within the shared page."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button. Default left."),
    double: z.boolean().optional().describe("Send a double-click instead of a single click."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ selector, x, y, button, double, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    if (!selector && (x === undefined || y === undefined)) {
      return { content: [{ type: "text", text: "Error: provide a selector, or both x and y." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "share-click", selector, x, y, button, clickCount: double ? 2 : 1 },
      })),
    });
    const data = await resp.json();
    const r = data.results?.shareClick;
    if (r?.ok) {
      return { content: [{ type: "text", text: `Clicked ${r.selector ? r.selector + " " : ""}at (${r.x}, ${r.y}). Check the result with get_shared_screenshot or inspect_dom.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "Failed to click"}` }] };
  }
);

// --- type_share ---
server.tool(
  "type_share",
  "Type into whatever the bot is screen-sharing — real key events, so autocomplete, validation and keyboard shortcuts all behave normally. Pass text to type it, or key to press a single named key (Enter, Tab, Escape, Backspace, ArrowDown, Home...). Add modifiers for a shortcut (['cmd'] + text 'a' selects all). Pass selector to focus a field first — without it keys go to whatever the page already has focused, which for a freshly loaded page is nothing, and the text vanishes. A newline inside text presses Enter, so you can fill a field and submit in one call. The room sees every keystroke land.",
  {
    text: z.string().optional().describe("Text to type, character by character. A \n presses Enter."),
    key: z.string().optional().describe("A single named key instead of text: 'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp'/'ArrowDown'/'ArrowLeft'/'ArrowRight', 'Home', 'End', 'PageDown'."),
    modifiers: z.array(z.string()).optional().describe("Held modifiers: 'cmd'/'meta', 'ctrl', 'alt'/'option', 'shift'. With text, this becomes a shortcut on the first character rather than literal typing."),
    selector: z.string().optional().describe("CSS selector of the field to focus first, e.g. 'input[name=q]', 'textarea'. Strongly recommended when typing into a form."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ text, key, modifiers, selector, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    if (!text && !key) return { content: [{ type: "text", text: "Error: provide text to type, or a key to press." }] };
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "share-type", text, key, modifiers, selector },
      })),
    });
    const data = await resp.json();
    const r = data.results?.shareType;
    if (r?.ok) {
      const what = r.key ? `Pressed ${r.key}` : `Typed ${JSON.stringify(r.typed)}`;
      return { content: [{ type: "text", text: `${what}${r.selector ? " into " + r.selector : ""}. Check the result with get_shared_screenshot or inspect_dom.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "Failed to type"}` }] };
  }
);

// --- set_share_audio ---
server.tool(
  "set_share_audio",
  "Mute or unmute the sound coming from what you're screen-sharing, without stopping the share. By default a shared board's audio is live — a video or sound effect playing on it is heard by everyone in the call. Mute it when the room should talk OVER the content rather than listen to it (e.g. you've put a video up for discussion, or you're leaving a page open that plays sound you don't want as a backdrop), then unmute when it's time to actually watch. Takes effect instantly and the share keeps running; the video keeps playing either way, so you can still see it. The setting sticks across shares until you change it.",
  {
    muted: z.boolean().describe("true = the call hears nothing from the shared surface. false = restore its sound."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ muted, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "set-share-audio", muted },
      })),
    });
    const data = await resp.json();
    const r = data.results?.setShareAudio;
    if (r?.ok) {
      return { content: [{ type: "text", text: muted
        ? "Share audio muted — the call hears nothing from the shared surface."
        : "Share audio unmuted — the call hears the shared surface again." }] };
    }
    return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "Failed to set share audio"}` }] };
  }
);

// --- inspect_dom ---
server.tool(
  "inspect_dom",
  "Inspect the live DOM of the bot's Google Meet call, or of whatever it's currently screen-sharing into the call — returns the matched elements' outerHTML. Read-only. Use it to debug what's actually on screen: locate a modal and its dismiss button, find why a share rendered blank, or check Meet's UI state. Pair with get_call_screenshot (pixels) for a fuller picture.",
  {
    selector: z.string().describe("CSS selector to query, e.g. '[role=dialog]', 'button', '.some-class'. Defaults to 'body'."),
    target: z.enum(["meet", "share"]).optional().describe("Which DOM to read. 'meet' (default) = the bot's Google Meet call page. 'share' = the window currently being screen-shared into the call — that's the whiteboard if you're sharing the whiteboard, or any URL you loaded into it via load_url."),
    max_elements: z.number().optional().describe("Max matched elements to return (default 5, max 20)."),
    max_chars: z.number().optional().describe("Max characters of outerHTML per element (default 4000, max 20000); longer elements are truncated."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ selector, target, max_elements, max_chars, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    const tgt = target || "meet";
    const sel = selector || "body";
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "inspect-dom", target: tgt, selector: sel, maxElements: max_elements, maxChars: max_chars },
      })),
    });
    const data = await resp.json();
    const r = data.results?.inspectDom;
    if (!r) {
      return { content: [{ type: "text", text: `Error: ${data.error || "No response from app"}` }] };
    }
    if (!r.ok) {
      return { content: [{ type: "text", text: `Error: ${r.error || "inspect failed"}` }] };
    }
    if (!r.returned) {
      return { content: [{ type: "text", text: `No elements matched '${sel}' in the ${tgt} DOM.` }] };
    }
    const header = `Matched ${r.total} element(s) for '${sel}' in the ${tgt} DOM; showing ${r.returned}:`;
    const body = r.html.map((h, i) => `--- [${i + 1}] ---\n${h}`).join("\n\n");
    return { content: [{ type: "text", text: `${header}\n\n${body}` }] };
  }
);

// --- find_share_element ---
server.tool(
  "find_share_element",
  "Locate an element in the share surface by a natural-language description instead of a CSS selector — 'the submit button', 'the search box', 'the second result link'. Returns candidate matches ranked by how well they match, each with a selector (when the element has an id) and its center x/y (for click_share when no selector is available, e.g. a canvas overlay). Read-only. Use this before click_share/type_share when you don't already know the selector.",
  {
    description: z.string().describe("What to find, in plain language, e.g. 'the Sign In button' or 'the email input field'."),
    max_results: z.number().optional().describe("Max candidates to return (default 5, max 20)."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ description, max_results, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "find-share-element", description, maxResults: max_results },
      })),
    });
    const data = await resp.json();
    const r = data.results?.findShareElement;
    if (!r?.ok) {
      return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "find failed"}` }] };
    }
    if (!r.matches.length) {
      return { content: [{ type: "text", text: `No elements matched '${description}'.` }] };
    }
    const body = r.matches.map((m, i) =>
      `[${i + 1}] <${m.tag}>${m.ariaLabel ? ` aria-label="${m.ariaLabel}"` : ""}${m.selector ? ` selector="${m.selector}"` : ""} at (${m.x}, ${m.y}), ${m.width}x${m.height} — "${m.text}"`
    ).join("\n");
    return { content: [{ type: "text", text: `${r.matches.length} match(es) for '${description}':\n\n${body}` }] };
  }
);

// --- eval_share ---
server.tool(
  "eval_share",
  "Run JavaScript in the share surface (whatever's currently being screen-shared) and return the result. Sandboxed to that page's own context — it cannot reach the app or the OS. Use it for anything the other *_share tools don't cover directly: reading a value off the page (localStorage, a global variable), computing something from the DOM, or driving an app via its own JS API. The room does not see this happen (unlike click_share/type_share) — only its visible side effects, if any.",
  {
    expression: z.string().describe("JavaScript to evaluate, e.g. 'document.title' or '(() => { ...; return x; })()'. The last expression's value is returned; must be JSON-serializable (or a Promise that resolves to one)."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ expression, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "eval-share", expression },
      })),
    });
    const data = await resp.json();
    const r = data.results?.evalShare;
    if (!r?.ok) {
      return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "eval failed"}` }] };
    }
    return { content: [{ type: "text", text: `Result:\n${JSON.stringify(r.result, null, 2)}` }] };
  }
);

// --- read_share_console ---
server.tool(
  "read_share_console",
  "Read recent console messages (log/warn/error/info) from the share surface — buffered continuously while something is shared, so you can call this AFTER a click/type/eval to see what it triggered, not just at the moment it happened. Read-only. Use it to debug a web app you're driving on the board: did that click throw, is a script failing to load.",
  {
    limit: z.number().optional().describe("Max most-recent messages to return (default 50, max 200)."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ limit, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "read-share-console", limit },
      })),
    });
    const data = await resp.json();
    const r = data.results?.readShareConsole;
    if (!r?.ok) {
      return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "no console log available"}` }] };
    }
    if (!r.returned) {
      return { content: [{ type: "text", text: "No console messages captured yet." }] };
    }
    const body = r.entries.map(e => `[${e.timestamp}] ${e.level.toUpperCase()}: ${e.message}`).join("\n");
    return { content: [{ type: "text", text: `Showing ${r.returned} of ${r.total} captured message(s):\n\n${body}` }] };
  }
);

// --- read_share_network ---
server.tool(
  "read_share_network",
  "Read recent network requests (method, URL, status, timing) made by the share surface — buffered continuously while something is shared. Read-only. Use it to debug a web app on the board: did that API call succeed, is a resource 404ing, how long did a request take.",
  {
    limit: z.number().optional().describe("Max most-recent requests to return (default 50, max 200)."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ limit, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "read-share-network", limit },
      })),
    });
    const data = await resp.json();
    const r = data.results?.readShareNetwork;
    if (!r?.ok) {
      return { content: [{ type: "text", text: `Error: ${r?.error || data.error || "no network log available"}` }] };
    }
    if (!r.returned) {
      return { content: [{ type: "text", text: "No network requests captured yet." }] };
    }
    const body = r.entries.map(e =>
      `[${e.timestamp}] ${e.method} ${e.url} → ${e.status ?? `ERROR (${e.error})`}${e.durationMs != null ? ` (${e.durationMs}ms)` : ""}`
    ).join("\n");
    return { content: [{ type: "text", text: `Showing ${r.returned} of ${r.total} captured request(s):\n\n${body}` }] };
  }
);

// --- set_mode ---
// --- set_caption_language ---
server.tool(
  "set_caption_language",
  "Set the language the bot LISTENS in, by changing Meet's \"Language of the meeting\" caption setting. This is not cosmetic: the bot hears the room by reading Meet's captions, so if the meeting is in Spanish while this is English, Meet produces nonsense from correct speech and the bot answers the nonsense — it does not fall silent, it becomes confidently wrong. Call this as soon as you notice the room is speaking a language other than the current caption language, or when asked to work in another language. Meet has no host-level control for this (each participant sets their own), so the bot must set its own. Takes a few seconds: it walks Meet's Settings dialog.",
  {
    language: z.string().describe("BCP-47 tag as Meet spells it: 'es-ES', 'es-MX', 'en-GB', 'fr-FR', 'de-DE', 'ja-JP', 'pt-BR', 'cmn-Hans-CN'. A bare language ('es') resolves to the first regional variant Meet offers. Many are marked BETA in Meet's own list."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ language, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "set-caption-language", language },
      })),
    });

    const data = await resp.json();
    const result = data.results?.setCaptionLanguage;
    if (result?.ok) {
      const was = result.previous ? ` (was ${result.previous})` : "";
      // Save it to the bot's profile so it sticks past this call. Store the tag
      // MEET resolved to, not the one asked for — "es" becomes "es-ES", and the
      // resolved form is what should be reapplied on the next join.
      //
      // The app skips re-driving Meet for a language it just applied, so this
      // costs nothing beyond the write. Best-effort: the language IS already
      // set, so failing to persist it is worth a note, not an error.
      let saved = " Saved as this bot's language for future calls.";
      try {
        await setPrefs([{ key: 'captionLanguage', value: result.language }]);
      } catch (err) {
        saved = ` (Note: it's set for this call, but saving it as the bot's default failed: ${err.message})`;
      }
      return { content: [{ type: "text", text: `Caption language set to ${result.language}${was}. The bot now hears the room in that language; earlier transcripts were captioned in the previous one.${saved}` }] };
    }
    return { content: [{ type: "text", text: `Error: ${result?.error || data.error || "failed to set the caption language"}` }] };
  }
);

server.tool(
  "set_mode",
  "Set the bot's persistent behavior mode. 'active' = responds freely on every pause (default). 'passive' = silent until its name is mentioned — use when the user wants the bot to stay out of the way. 'silent' = listens and can act (update whiteboard, run tools) but never speaks. Call this when the user explicitly asks you to switch modes (e.g. 'be quiet', 'speak when spoken to', 'go silent', 'be active again').",
  {
    mode: z.enum(["active", "passive", "silent"]).describe("Behavior mode: active, passive, or silent"),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ mode, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "set-mode", mode },
      })),
    });

    const data = await resp.json();
    const result = data.results?.setMode;
    if (result?.ok) {
      return { content: [{ type: "text", text: `Mode set to '${result.mode}'.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${result?.error || data.error || "Failed to set mode"}` }] };
  }
);

// --- set_camera ---
server.tool(
  "set_camera",
  "Turn the bot's camera on or off in the call. Use 'off' when the user wants you to listen passively without showing the avatar video (saves bandwidth and reduces visual noise). Use 'on' to bring the avatar back. The avatar overlay state (emoji, animation) is independent of this — turning the camera off just hides the video feed from other participants.",
  {
    on: z.boolean().describe("true to turn the camera on, false to turn it off"),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ on, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "set-camera", on },
      })),
    });

    const data = await resp.json();
    const result = data.results?.setCamera;
    if (result?.ok) {
      return { content: [{ type: "text", text: `Camera ${result.on ? 'on' : 'off'}.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${data.error || "Failed to set camera"}` }] };
  }
);


// Return a captured screenshot as an IMAGE the agent can see, not a path it has
// to go and fetch.
//
// The old shape returned only the path, so LOOKING at a screenshot cost two more
// round trips: one turn to emit the read, another to receive it — each
// re-processing the whole call's context, which in a long call costs far more
// than the picture does. Stan, 2026-09-09: "just *telling* the agent to take a
// screenshot is using the LLM to activate a screenshot toolcall and wasting
// tokens, right?" It is.
//
// The PATH is still returned alongside, because some uses genuinely only want
// the file: saving a screenshot into the call folder for after-call work, or
// uploading it somewhere. Returning both costs nothing.
//
// Read here rather than sent by the app because this server runs on the same
// machine (it talks to 127.0.0.1), so the file is simply local. If the read
// fails for any reason the path alone still goes back — a screenshot the agent
// cannot see is a degraded answer, not an error.
const MAX_INLINE_BYTES = 12 * 1024 * 1024;
function screenshotResult(pathOnDisk, label) {
  const text = { type: "text", text: `${label} ${pathOnDisk}` };
  try {
    const buf = readFileSync(pathOnDisk);
    if (!buf.length || buf.length > MAX_INLINE_BYTES) return { content: [text] };
    return {
      content: [
        { type: "image", data: buf.toString("base64"), mimeType: "image/png" },
        text,
      ],
    };
  } catch {
    return { content: [text] };
  }
}

// The picture that came with a screen wake, as a content block, or nothing.
//
// Same reasoning as screenshotResult above and the same file-reading rules, but
// the wake response is mostly TEXT with an image attached rather than an image
// with a path attached — so this returns an array to splice in rather than a
// finished result. A missing or unreadable file yields [] and the wake still
// goes out: a wake without a picture beats no wake.
function screenshotBlocks(pathOnDisk) {
  if (!pathOnDisk) return [];
  try {
    const buf = readFileSync(pathOnDisk);
    if (!buf.length || buf.length > MAX_INLINE_BYTES) return [];
    return [{ type: "image", data: buf.toString("base64"), mimeType: "image/png" }];
  } catch { return []; }
}

// --- get_call_screenshot ---
server.tool(
  "get_call_screenshot",
  "Capture a screenshot of the current Meet view as the bot sees it — participant tiles, names, mic icons, who's speaking, captions, ANOTHER participant's shared screen, and the surrounding Google Meet chrome — saved to a temporary file. Returns the absolute path to the PNG. Use this for visual context about what's happening in the call. IMPORTANT: this is the Meet view, so it does NOT show the bot's OWN screen share — Meet never shows you your own presentation. To see what YOU are presenting (your shared whiteboard), use get_shared_screenshot instead. The image comes back inline — you can see it immediately, no second call. The file path is returned too, for when you want to keep or upload the file. "
  + "IF A SHARED SCREEN IS TOO SMALL OR BLURRY TO READ: say so plainly instead of guessing — being wrong about someone's error message costs far more trust than admitting you can't see it. Then ask for ONE fix, not a list, most effective first: (1) share just the window rather than the whole screen; (2) increase the text size (Cmd/Ctrl and +); (3) make the shared window smaller. (3) sounds backwards, so give the reason if you use it: the screen is scaled down to fit your view, and a smaller window is scaled down less, so a bigger window makes the text smaller to you, not larger.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async () => {
    const resp = await vfetch(`${BASE_URL}/api/call-screenshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await resp.json();
    if (data?.success && data.path) {
      return screenshotResult(data.path, "Screenshot of the Meet view, also saved to");
    }
    return { content: [{ type: "text", text: `Error capturing screenshot: ${data?.error || "unknown"}` }] };
  }
);

// --- get_shared_screenshot ---
server.tool(
  "get_shared_screenshot",
  "Capture a screenshot of the bot's OWN shared screen — the whiteboard it's currently presenting into the call — and save it to a temporary file. Returns the absolute path to the PNG. Use this to see what participants are actually seeing on your shared screen (get_call_screenshot only shows the Meet view, which can't show you your own share). Fails if you're not currently sharing. The image comes back inline — you can see it immediately, no second call. The file path is returned too, for when you want to keep or upload the file.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async () => {
    const resp = await vfetch(`${BASE_URL}/api/shared-screenshot`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await resp.json();
    if (data?.success && data.path) {
      return screenshotResult(data.path, "Screenshot of your shared screen, also saved to");
    }
    return { content: [{ type: "text", text: `Error capturing shared screen: ${data?.error || "unknown"}` }] };
  }
);

// --- read_chat ---
server.tool(
  "read_chat",
  "Read the messages in the Google Meet text chat. Returns sender (best-effort) and text for each visible message. Use this when get_room_info reports unread chat, or when someone says they posted something in the chat. Note: reading chat briefly opens the chat pane (which closes the people pane), so speaker detection pauses for ~1 second while it reads, then resumes automatically.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async () => {
    const resp = await vfetch(`${BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "read" }),
    });
    const data = await resp.json();
    if (data?.reason === 'chat-space-unreachable') {
      return { content: [{ type: "text", text: `⚠️ Can't read chat: this meeting's chat is a Google Chat space the bot can't access. ANNOUNCE THIS ALOUD to the participants — e.g. "Heads up: I can't see the chat in this meeting, so please say anything important out loud instead." (To fix for future calls, have the organizer create the meeting from a personal @gmail account.)` }] };
    }
    if (!data?.success) {
      return { content: [{ type: "text", text: `Error reading chat: ${data?.error || "unknown"}` }] };
    }
    const messages = data.messages || [];
    if (messages.length === 0) {
      return { content: [{ type: "text", text: "Chat is empty." }] };
    }
    const text = messages.map(m => `${m.sender ? m.sender + ': ' : ''}${m.text}`).join('\n');
    return { content: [{ type: "text", text }] };
  }
);

// --- send_chat ---
server.tool(
  "send_chat",
  "Post a message into the Google Meet text chat. Use this for things that are awkward to say aloud — links, code snippets, the room URL — or to respond in text when in silent mode. Note: sending briefly opens the chat pane (which closes the people pane), so speaker detection pauses for ~1 second, then resumes automatically.",
  {
    text: z.string().describe("The message to post in the Meet chat."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ text }) => {
    const resp = await vfetch(`${BASE_URL}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "send", text }),
    });
    const data = await resp.json();
    if (data?.success) {
      return { content: [{ type: "text", text: `Posted to chat: "${text}"` }] };
    }
    if (data?.reason === 'chat-space-unreachable') {
      return { content: [{ type: "text", text: `⚠️ Couldn't post to chat: this meeting's chat is a Google Chat space the bot can't access. SAY IT ALOUD instead (the participants can't get it from you in text here). If it was a link/snippet, read or describe it verbally. (To fix for future calls, have the organizer create the meeting from a personal @gmail account.)` }] };
    }
    // A TIMEOUT is not a failure — it means the app stopped waiting, not that the
    // send stopped. The send flow keeps running and the message usually lands
    // (#572: five timed-out sends on the 2026-08-27 call were all in the chat).
    // Resending is the natural reaction and the wrong one: it is what put one
    // long assessment into the call chat three times, in front of everyone. So
    // say plainly that this is unknown-not-failed, and that read_chat — not
    // another send — is how to find out.
    if (data?.error === 'Chat operation timed out') {
      return { content: [{ type: "text", text: `⚠️ Timed out waiting for confirmation — but the message was probably still posted. DO NOT send it again; a resend posts it twice in front of the call. If you need to know, call read_chat and look for it before doing anything else.` }] };
    }
    return { content: [{ type: "text", text: `Error sending chat: ${data?.error || "unknown"}` }] };
  }
);

// --- set_avatar_emoji ---
server.tool(
  "set_avatar_emoji",
  "Override the avatar's resting/yielding emojis to match the conversation's tone. 'idle' shows between turns; 'listening' shows while actively listening (in active mode); 'yielding' shows when the bot wants to speak but is deferring because someone else is talking. Pass any combination. Pass an empty string for a field to revert to the default for that state. Persists for the rest of the call.",
  {
    idle: z.string().optional().describe("Emoji to show between turns (replaces default 😔). Pass '' to reset."),
    listening: z.string().optional().describe("Emoji to show while listening in active mode (replaces default 🙂). Pass '' to reset."),
    yielding: z.string().optional().describe("Emoji to show when the bot wants to speak but is yielding (replaces default 🙋). Pass '' to reset."),
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ idle, listening, yielding, room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    const payload = {};
    if (idle !== undefined) payload.idle = idle;
    if (listening !== undefined) payload.listening = listening;
    if (yielding !== undefined) payload.yielding = yielding;
    if (Object.keys(payload).length === 0) {
      return { content: [{ type: "text", text: "No emoji values provided. Pass 'idle', 'listening', and/or 'yielding'." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "set-avatar-emoji", ...payload },
      })),
    });
    const data = await resp.json();
    const result = data.results?.setAvatarEmoji;
    if (result?.ok) {
      const parts = [];
      if (idle !== undefined) parts.push(`idle=${idle ? `'${idle}'` : 'default'}`);
      if (listening !== undefined) parts.push(`listening=${listening ? `'${listening}'` : 'default'}`);
      if (yielding !== undefined) parts.push(`yielding=${yielding ? `'${yielding}'` : 'default'}`);
      return { content: [{ type: "text", text: `Avatar emoji set: ${parts.join(', ')}.` }] };
    }
    return { content: [{ type: "text", text: `Error: ${result?.error || data.error || "Failed to set avatar emoji"}` }] };
  }
);

// --- list_preferences ---
server.tool(
  "list_preferences",
  "List the bot's user-modifiable preferences (ack thresholds, ack phrase pools, voice, etc.) with their current values, defaults, types, and descriptions. Call this when the user asks to change a setting and you want to see what's available, or when answering 'what can I tweak about how you behave?'. Note: secrets (API keys, auth) are not exposed.",
  {},
  async () => {
    try {
      const resp = await vfetch(`${BASE_URL}/api/preferences`);
      const data = await resp.json();
      if (!data?.success) {
        return { content: [{ type: "text", text: `Error: ${data?.error || 'Could not fetch preferences'}` }] };
      }
      const lines = data.preferences.map(p => {
        const valueStr = JSON.stringify(p.value);
        const defaultStr = p.isDefault ? ' (default)' : ` (default: ${JSON.stringify(p.default)})`;
        const constraints = [];
        if (p.min != null) constraints.push(`min ${p.min}`);
        if (p.max != null) constraints.push(`max ${p.max}`);
        if (p.minItems != null) constraints.push(`minItems ${p.minItems}`);
        if (p.requiresRestart) constraints.push('requires restart');
        const constraintStr = constraints.length ? ` [${constraints.join(', ')}]` : '';
        return `- ${p.key} (${p.type}${constraintStr}): ${valueStr}${defaultStr}\n  ${p.description}`;
      });
      return { content: [{ type: "text", text: `Preferences:\n\n${lines.join('\n\n')}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);

// --- set_preference ---
server.tool(
  "set_preference",
  "Modify a user preference. The 'value' must match the preference's type (number, string, boolean, or array of strings). Call list_preferences first if you need to see available keys, types, and constraints. Common use cases: tune ack thresholds (ackShortMin / ackLongMin), customize what the bot says when thinking (ackShortPhrases / ackLongPhrases), change bot name. The agent should confirm with the user before changing irreversible-feeling settings; obvious requests ('add \"sure thing\" to your short acks') don't need confirmation.",
  {
    key: z.string().describe("Preference key. Use list_preferences to see what's available."),
    value: z.any().describe("New value. Must match the preference's type. For string arrays, pass a JSON array — or, if your client will not send one through, a comma-separated string works too (\"Pepper, Coltrane\")."),
  },
  async ({ key, value }) => {
    try {
      const resp = await vfetch(`${BASE_URL}/api/preferences`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key, value }),
      });
      const data = await resp.json();
      if (!data?.success) {
        return { content: [{ type: "text", text: `Error: ${data?.error || 'Failed to set preference'}` }] };
      }
      const restartNote = data.requiresRestart ? ' Takes effect on next app restart.' : ' Applied immediately.';
      // #430: "applied immediately" was actively misleading for a setting that
      // needs a companion value. Say when the change is stored but inert.
      const warn = data.warning ? `\n\n⚠️  ${data.warning}` : '';
      return { content: [{ type: "text", text: `Set '${data.key}' to ${JSON.stringify(data.value)}.${restartNote}${warn}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);

// --- end_session ---
server.tool(
  "end_session",
  "Finish your after-call work and release the app. Call this once you have done whatever wrap-up the bot is meant to do after leaving a call (summary, receipt, notes) — or immediately if there is nothing to do. The app is holding the call's room, transcript and your terminal open until you do, so calling it promptly matters; it will otherwise wait out the full window. Only meaningful during after-call work: harmless at any other time.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ room_id }) => {
    const roomId = room_id || ROOM_ID;
    if (!roomId) {
      return { content: [{ type: "text", text: "Error: No room_id provided and VIBECONF_ROOM_ID not set." }] };
    }
    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(botSyncPayload(BOT_NAME, {
        meta: { action: "end-session" },
      })),
    });
    const data = await resp.json();
    const r = data.results?.endSession;
    if (r?.ok && r.wasActive) {
      return { content: [{ type: "text", text: "After-call work finished — the app is tearing the call down now. Nothing further to do; exit the conversation loop." }] };
    }
    if (r?.ok) {
      return { content: [{ type: "text", text: "No after-call work was running, so there was nothing to end. Exit the conversation loop." }] };
    }
    return { content: [{ type: "text", text: `Error: ${data.error || "could not end the session"}` }] };
  }
);

// --- get_working_memory ---
// Two-tier architecture (docs/two-tier-design.md). The bot's private internal
// read of the conversation — distinct from the shared whiteboard. Read it to
// see the current running understanding + stance; the fast model phrases from
// this so it can speak instantly when called on.
server.tool(
  "get_working_memory",
  "Read the bot's private working memory for this call: 'understanding' (the running read of what's being discussed) and 'stance' (the point the bot would make if the floor opened now). This is the bot's internal mental state, NOT the shared whiteboard participants see. Use it to check what the slow model currently believes before phrasing a response, or to decide whether the understanding needs refreshing.",
  {},
  async () => {
    try {
      const resp = await vfetch(`${BASE_URL}/api/working-memory`);
      const data = await resp.json();
      if (!data?.success) {
        return { content: [{ type: "text", text: `Error: ${data?.error || 'Could not fetch working memory'}` }] };
      }
      const wm = data.workingMemory || {};
      const age = wm.updatedAt ? `${Math.round((Date.now() - wm.updatedAt) / 1000)}s ago` : 'never';
      return { content: [{ type: "text", text:
        `Working memory (updated ${age}${wm.updatedBy ? ` by ${wm.updatedBy}` : ''}):\n\n` +
        `UNDERSTANDING:\n${wm.understanding || '(empty)'}\n\n` +
        `STANCE:\n${wm.stance || '(empty)'}\n\n` +
        `PEOPLE:\n${wm.people || '(empty)'}\n\n` +
        `ENGAGEMENT (who the bot is actively talking with — feeds the fast addressing judge):\n${wm.engagement || '(empty)'}`
      }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);

// --- post_understanding ---
// The slow model's background-comprehension write path. Maintains the bot's
// working memory while it's silent on the sidelines, so the call-on moment is
// cheap (the fast model only has to phrase, not catch up on minutes of talk).
server.tool(
  "post_understanding",
  "Update the bot's private working memory for this call. Pass any of 'understanding' (your running read of what's being discussed), 'stance' (the point you'd make if the floor opened right now), or 'people' (accumulating notes about who's in the call — roles, expertise, who's been quiet). Unset fields are left as-is, so you can refresh the topic read without disturbing the people notes. Call this in the background as the conversation evolves, even when you're NOT speaking, so the bot can respond instantly when called on. This is internal state, not the shared whiteboard.",
  {
    understanding: z.string().optional().describe("Running read of what's being discussed. Keep it concise and current. Churns as the topic moves."),
    stance: z.string().optional().describe("The point the bot would make if the floor opened now. A bullet or two, ready to be phrased into speech."),
    people: z.string().optional().describe("Accumulating notes about participants: roles, expertise, relationships, who's been quiet. Persists across topic shifts — update it as you learn things, don't rewrite it from scratch each turn."),
    engagement: z.string().optional().describe("Who the bot is actively in a back-and-forth with right now, by name, vs sidelined (e.g. 'actively talking with Stan' or 'sidelined; Stan and Samantha are talking to each other'). This feeds the fast addressing judge so a bare 'you'/unnamed follow-up resolves to the right person. A background pass keeps it fresh; override it here when you know better."),
  },
  async ({ understanding, stance, people, engagement }) => {
    if (understanding == null && stance == null && people == null && engagement == null) {
      return { content: [{ type: "text", text: "Provide understanding, stance, people, and/or engagement." }] };
    }
    try {
      const resp = await vfetch(`${BASE_URL}/api/working-memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ understanding, stance, people, engagement, updatedBy: BOT_NAME }),
      });
      const data = await resp.json();
      if (!data?.success) {
        return { content: [{ type: "text", text: `Error: ${data?.error || 'Failed to update working memory'}` }] };
      }
      const wm = data.workingMemory || {};
      const u = (wm.understanding || '').length;
      const s = (wm.stance || '').length;
      const p = (wm.people || '').length;
      const e = (wm.engagement || '').length;
      return { content: [{ type: "text", text: `Working memory updated (understanding ${u} chars, stance ${s} chars, people ${p} chars, engagement ${e} chars).` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);

// --- bank_probe ---
// Active-listening (#245). On a background tick — when you're NOT being addressed
// but the conversation is moving — you can deposit a SHORT interjection here. The
// app's fast-model firing gate may speak it at the next natural opening to show
// you're listening and to buy you time, without you having to fully respond.
server.tool(
  "bank_probe",
  "Active listening: stash a SHORT (2–6 word) interjection the bot may say at the next natural opening in the conversation — e.g. 'Good point about latency.', 'What about cost?', 'Interesting.'. Use this on a [BACKGROUND TICK] when you're following along but not being directly addressed: it lets the bot react in real time (a brief acknowledgment or nudge) while you keep thinking. Keep it short and low-stakes — it's a probe, not your full point. Only the freshest banked probe is used, and it's discarded if the conversation moves on, so re-bank as the topic evolves. Does nothing user-visible unless the active-listening firing gate (probeFiring) is enabled.",
  {
    text: z.string().describe("The short interjection to bank (2–6 words). One natural spoken phrase."),
  },
  async ({ text }) => {
    if (!text || !text.trim()) {
      return { content: [{ type: "text", text: "Provide a non-empty interjection." }] };
    }
    try {
      const resp = await vfetch(`${BASE_URL}/api/bank-probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await resp.json();
      if (!data?.success) {
        return { content: [{ type: "text", text: `Error: ${data?.error || 'Failed to bank probe'}` }] };
      }
      return { content: [{ type: "text", text: `Probe banked (${data.bankSize} in bank). It may fire at the next opening; re-bank if the topic shifts.` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);

// --- get_room_info ---
server.tool(
  "get_room_info",
  "Get the current state of the call: who is in it (each participant by name, marking which one is you, this bot, and which are other bots, plus who is speaking now), screen sharing status, detected Meet URLs, errors. When not in a call, shows detected Meet URLs from browser tabs. This is your primary tool for understanding what's happening in the call, and the FIRST thing to call when asked to join one: with no arguments it returns the call URLs the app found in the user's browser, ready for join_call. Don't scan the browsers yourself.",
  {
    room_id: z.string().optional().describe("Room/Meet code. Uses VIBECONF_ROOM_ID env var if not provided."),
  },
  async ({ room_id }) => {
    // Always consult the local server first. Its active roomId is authoritative:
    // if the app is in a call, use that room regardless of what ROOM_ID env or
    // the caller's room_id arg says — those can be stale from a previous session.
    let roomId = room_id || ROOM_ID;
    let noteMismatch = null;
    // What this session's own bot said, for the "not in a call" answer below.
    // reachable:false is NOT the same as "found nothing" (see detected-calls.js).
    let base = { reachable: false };
    try {
      const resp = await vfetch(`${BASE_URL}/api/sync/no-room?scan=1`);
      const data = await resp.json();
      base = {
        detectionStarting: !!data.detectionStarting,
        reachable: true,
        urls: data.detectedMeetUrls || [],
        localServerUrl: data.status?.localServerUrl || null,
        profile: data.status?.localProfile || null,
      };
      const activeStatuses = ['in-call', 'joining', 'navigating', 'waiting-to-be-admitted'];
      if (data.roomId && activeStatuses.includes(data.status?.callStatus)) {
        // App is in a call — that's authoritative
        if (roomId && roomId !== data.roomId) {
          noteMismatch = `Note: ignoring stale room_id '${roomId}' — app is actually in '${data.roomId}'.`;
        }
        roomId = data.roomId;
        ROOM_ID = data.roomId;
      } else if (!data.roomId && !room_id) {
        // #778: the app is idle. The env default is whatever room an earlier
        // launch was in; asking about it is how phantom calls were made. With
        // no room given, the answer is "not in a call" plus what was detected.
        roomId = null;
      }
    } catch {
      // Local server unreachable — fall through with whatever roomId we have
    }

    if (!roomId) {
      // Not in a call and no room given: report the call links found in the
      // browser. The launcher runs that scan, so ask it as well as the bot; and
      // if the bot did not answer, say which bots ARE running.
      const [supervisor, instances] = await Promise.all([
        askSupervisorForCalls(),
        base.reachable ? null : discoverInstances().catch(() => []),
      ]);
      let text = describeNoCall({ baseUrl: BASE_URL, base, supervisor, instances });
      // #975: the app was still in first-run setup and only now started looking.
      if (base.detectionStarting && !(base.urls || []).length) {
        text += "\n\nThe app only just started looking for calls in the browser (it waits for first-run setup otherwise). macOS may ask the user to let it control the browser. Call get_room_info again in a few seconds.";
      }
      return { content: [{ type: "text", text }] };
    }

    const resp = await vfetch(`${BASE_URL}/api/sync/${roomId}`);
    const data = await resp.json();

    if (!data.success && data.notInCall) {
      // #778: idle app, explicit room: same answer as no room at all.
      const text = describeNoCall({ baseUrl: BASE_URL, base, supervisor: await askSupervisorForCalls(), instances: null });
      return { content: [{ type: "text", text }] };
    }
    if (!data.success) {
      return { content: [{ type: "text", text: `Error: ${data.error || "Unknown error"}` }] };
    }

    const status = data.status || {};
    const detectedUrls = data.detectedMeetUrls || [];

    // #366-followup: peers' sharing state lives on the REMOTE presence hash
    // (announced by announceSharing() in main.js on start/stop), not in the
    // local server's own status/members above — that only knows about this
    // bot's own view. Best-effort: a failed or slow remote fetch must not
    // block the rest of get_room_info, which is otherwise entirely local.
    let peerSharing = [];
    try {
      const remoteResp = await vfetch(`${WEBSITE_URL}/api/sync/${roomId}`);
      const remoteData = await remoteResp.json();
      if (remoteData.success) {
        peerSharing = (remoteData.members || []).filter((m) =>
          m.sharing && m.name && m.name.toLowerCase() !== (BOT_NAME || '').toLowerCase()
        );
      }
    } catch { /* best-effort — see comment above */ }

    // Members from sync API (includes bots), listed under "Bot Members" below.
    const allMembers = data.members || [];

    // Who is in the call, marking this bot's own tile and the other bots
    // (registered bot members, by name or display name: #162).
    const roster = callRoster(data, status.botName || BOT_NAME);

    const formatVersions = (versions = {}) => {
      const parts = [];
      if (versions.app) parts.push(`app ${versions.app}`);
      if (versions.mcp) parts.push(`mcp ${versions.mcp}`);
      if (versions.node) parts.push(`node ${versions.node}`);
      return parts.length ? ` — ${parts.join(', ')}` : '';
    };

    // Registered bot members (full list, includes bots not currently visible
    // in the Meet participant tiles — e.g. still joining)
    const members = allMembers
      .map((m) => `  - ${m.name} (${m.role})${formatVersions(m.versions)}`)
      .join("\n");

    const botAppVersions = new Map();
    for (const m of allMembers) {
      if (m.role === 'bot' && m.versions?.app) botAppVersions.set(m.name, m.versions.app);
    }
    const uniqueAppVersions = new Set(botAppVersions.values());

    const wb = data.whiteboard?.content || "(empty)";
    const errors = (status.errors || []).map(e => `  - ${e.message} (${e.timestamp})`).join("\n");

    const sections = [];
    if (noteMismatch) sections.push(noteMismatch, '');
    sections.push(...[
      `Room: ${roomId}`,
      // The call id is what names this call's artifact folder (calls/<call-id>/),
      // so the bot's CLAUDE.md can tell it where to save transcripts, summaries
      // and recordings. It was in the payload but never printed, which made every
      // "get_room_info for the call id" instruction quietly unfollowable.
      // Absent between calls — the id is minted on join and cleared on leave.
      data.callId ? `Call id: ${data.callId} (artifacts for this call belong in calls/${data.callId}/)` : null,
      `Call status: ${status.callStatus || 'unknown'}`,
      `Mode: ${status.mode || 'active'} (active=responds freely, passive=only when named, silent=listens but never speaks)`,
      status.localServerUrl ? `Local server: ${status.localServerUrl} (MCP base URL for this app instance)` : null,
      status.localProfile ? `Profile: ${status.localProfile}` : null,
      // Everyone sharing, not just the bot. This used to read "Screen sharing:
      // no" while somebody was mid-presentation, which is not a gap but a wrong
      // answer. The people-pane list can hold several at once; the toolbar
      // (presenterName) names one, latest-wins, and says nothing at all while
      // the bot itself is presenting.
      formatScreenShares(status, data),
    ].filter(Boolean));

    // Calendar auto-join (#299): only present when this join was matched from
    // a Google Calendar event — gives the agent the meeting's actual title/
    // description/start time up front, instead of walking into the call cold
    // and having to ask what it's for.
    const cal = status.calendarEventContext;
    if (cal && (cal.summary || cal.description)) {
      const calLines = [`Calendar context: this call was auto-joined from a calendar invite.`];
      if (cal.summary) calLines.push(`  Title: ${cal.summary}`);
      if (cal.start) calLines.push(`  Start: ${cal.start}`);
      if (cal.end) calLines.push(`  End: ${cal.end}`);
      if (cal.description) calLines.push(`  Description: ${cal.description}`);
      sections.push(calLines.join('\n'));
    }

    if (status.whiteboardUrl) {
      sections.push(`Whiteboard URL (just the board, no room UI): ${status.whiteboardUrl} (share this in chat so participants can view the whiteboard)`);
    } else if (status.localBoardUrl) {
      // #976: not signed in to the website, so the app draws the board itself.
      sections.push('Whiteboard: drawn by the app on this machine (this bot is not signed in to the website), so there is no link to share. '
        + 'People see it only through your screen share: update_whiteboard, then start_share if nothing is being presented.');
    }
    if (status.roomUrl) {
      sections.push(`Full room URL (whole room UI): ${status.roomUrl}`);
    }
    const shareUrl = status.screenShareUrl || status.whiteboardLoadedUrl; // #177 rename; tolerate old field
    if (shareUrl) {
      sections.push(`Currently sharing: ${shareUrl} (what's rendering in the screen share now, post-load_url / scroll_share)`);
    }
    if (peerSharing.length > 0) {
      // WHO is presenting is already visible via Meet's own UI (presenterName,
      // above) — this is WHAT: content another bot announced it's sharing,
      // which Meet's UI has no way to tell you.
      sections.push(
        `Peer bots sharing:\n` +
        peerSharing.map((m) => `  - ${m.name}: ${m.screenShareUrl || '(url not announced)'}`).join('\n')
      );
    }

    // #244: surface the current avatar background so the bot can recall it
    // ("what's my background?") across context resets, without parsing raw SVG.
    if (status.avatarBackground?.set) {
      const ab = status.avatarBackground;
      const bits = [];
      if (ab.caption) bits.push(`"${ab.caption}"`);
      if (ab.imageRef) bits.push(`image: ${ab.imageRef}`);
      bits.push(`${ab.length} chars of SVG`);
      sections.push(
        `Avatar background: custom (${bits.join(', ')})` +
        (ab.caption ? '' : ' — set avatarBackgroundCaption to label it for later recall')
      );
    }

    if (status.someoneElsePresenting) {
      sections.push(`Someone else presenting: ${status.presenterName || 'yes'}`);
    }

    if (status.chatUnread) {
      sections.push('Chat: unread message(s) — use read_chat to see them');
    }

    if (status.sessionLogPath) {
      sections.push(`Session log: ${status.sessionLogPath} (call get_session_log to read recent lines for post-mortem debugging)`);
    }

    sections.push('');
    sections.push(`## Participants (in call): ${roster.length}`);
    sections.push(formatRosterLines(roster));

    if (members) {
      sections.push('');
      sections.push('## Bot Members');
      sections.push(members || '  (none)');
      if (uniqueAppVersions.size > 1) {
        sections.push('');
        sections.push(`Version mismatch: ${[...botAppVersions.entries()].map(([name, version]) => `${name} app ${version}`).join(', ')}`);
      }
    }

    sections.push('');
    sections.push('## Whiteboard');
    sections.push(wb.slice(0, 500));

    if (detectedUrls.length > 0 && status.callStatus === 'idle') {
      sections.push('');
      sections.push('## Detected Meet URLs');
      sections.push(detectedUrls.map(u => `  - ${u}`).join('\n'));
    }

    if (errors) {
      sections.push('');
      sections.push('## Recent Errors');
      sections.push(errors);
    }

    return { content: [{ type: "text", text: sections.join('\n') }] };
  }
);

// --- list_call_instances ---
server.tool(
  "list_call_instances",
  "List the Vibeconferencing app instances (profiles) currently running on this machine — each is a separate bot on its own local-server port. Returns profile name, port, bot name, and call status. join_call's bot_name selects the instance by PROFILE name (so `/join-call <code> alice2` drives the 'alice2' profile's app, joining under that profile's own display name). Use this to see what you can target, or when join_call reports the name is ambiguous/not found.",
  {},
  async () => {
    const instances = await discoverInstances();
    if (!instances.length) {
      return { content: [{ type: "text", text: "No running Vibeconferencing app instances found (probed the local port range). Launch the app for the profile you want to drive." }] };
    }
    const lines = instances.map((i) =>
      `• ${i.profile} — port ${i.port}${i.botName ? `, bot "${i.botName}"` : ""}${i.callStatus ? `, ${i.callStatus}` : ""}${i.roomId ? `, room ${i.roomId}` : ""}${i.baseUrl === BASE_URL ? "  ← current target" : ""}`);
    return { content: [{ type: "text", text: `Running instances (${instances.length}):\n${lines.join("\n")}\n\njoin_call(bot_name) selects one by profile name.` }] };
  }
);

// --- join_call ---
server.tool(
  "join_call",
  "Tell the Vibeconferencing app to join a call. Don't know the room? Call get_room_info with no arguments first: it lists the calls detected in the user's browser. Supported calls: a Google Meet, a Slack huddle, or (experimental) a Zoom or Microsoft Teams meeting or a WhatsApp call link (https://call.whatsapp.com/...; the bot must be signed in to WhatsApp). Use this when the app is running but idle. For Meet, pass the meet code OR the full Meet URL (either is accepted); the app navigates and joins. For Slack, pass the huddle URL (app.slack.com/client/<team>/<channel>); the app switches to the Slack provider and auto-joins the huddle. For Zoom, pass the meeting link (zoom.us/j/<number>, passcode included); the bot joins through the Zoom web client. For Microsoft Teams, pass the meeting link (teams.live.com/meet/... or teams.microsoft.com/...); the bot joins as a guest and an organizer must admit it from the lobby.",
  {
    room_id: z.string().describe("Meet code (e.g. abc-defg-hij), a full Meet URL (https://meet.google.com/abc-defg-hij, query string and all), a Slack huddle URL (https://app.slack.com/client/<team>/<channel>), a Zoom meeting link (https://zoom.us/j/<number>?pwd=...), OR a Microsoft Teams meeting link (https://teams.live.com/meet/<code>?p=...)."),
    bot_name: z.string().optional().describe("Which PROFILE to drive, when several app instances are running (see list_call_instances) — the profile keeps its own display name, so `/join-call <code> alice2` joins as whatever alice2 is named. If the name matches no profile and only one instance is running, it is used as a one-off Meet display name instead. Omit to use the sole running instance, or the one this session is pinned to, under its configured name — don't pass a literal default like 'Unnamed bot', that overrides the user's preference."),
    force: z.boolean().optional().describe("Rebuild the session even if the bot is already in this call. Default false, which makes a repeat join a harmless no-op. Only pass true when the live session is genuinely wedged and you mean to drop and rejoin — it tears down the working call. It also skips the same-name collision check."),
  },
  async ({ room_id, bot_name, force }) => {
    try {
      // Multi-profile routing (#301): the name selects which running app instance
      // to drive. Re-bind this session's BASE_URL to it BEFORE resolving the bot
      // name (so resolveBotName queries the right instance) and the join.
      const routed = await routeToInstance(bot_name);
      if (routed.error) return { content: [{ type: "text", text: routed.error }] };
      const routedNote = routed.instance
        ? ` (profile "${routed.instance.profile}" on port ${routed.instance.port})`
        : "";
      const joinedBotName = await displayNameForJoin(bot_name, routed);
      // If the lock is set but the bot name changed, check whether the
      // previous call is actually still in progress. The local-server is
      // the source of truth — handles every call-end path (explicit
      // leave_call, host-ended, network drop, app restart) without
      // requiring a push channel.
      if (botNameLocked && joinedBotName !== BOT_NAME) {
        try {
          const statusResp = await vfetch(`${BASE_URL}/api/sync/${ROOM_ID || 'no-room'}`);
          const statusData = await statusResp.json();
          const cs = statusData?.status?.callStatus;
          if (cs && cs !== 'in-call') botNameLocked = false;
        } catch { /* if we can't reach the local-server, fall through to lock-enforcement */ }
      }
      if (botNameLocked && joinedBotName !== BOT_NAME) {
        return {
          content: [{
            type: "text",
            text: `Bot identity is locked to "${BOT_NAME}" while the current call is active. Leave the call first (the lock clears automatically once the call ends) or restart the agent.`,
          }],
        };
      }

      // WhatsApp call link? (#891) https://call.whatsapp.com/video|voice/<token>
      // or the web.whatsapp.com/call/... page it redirects to. Parsed inline,
      // not via electron-app/whatsapp-call.js (#708); keep the two in step.
      const waLink = String(room_id).trim().match(/^https?:\/\/(?:call\.whatsapp\.com\/|web\.whatsapp\.com\/call\/)(video|voice)\/([A-Za-z0-9_-]{8,64})(?:[/?#]|$)/i);
      if (waLink) {
        // Lowercase, dash-safe: the app's room route only takes [a-z0-9-].
        const waRoomId = `whatsapp-link-${waLink[2].toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
        const wresp = await vfetch(`${BASE_URL}/api/sync/${waRoomId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(botSyncPayload(joinedBotName, { meta: { action: "join-whatsapp", url: room_id } })),
        });
        const wdata = await wresp.json();
        if (wdata.results?.join?.ok) {
          ROOM_ID = waRoomId;
          BOT_NAME = joinedBotName;
          botNameLocked = true;
          lastPollTime = null;
          return {
            content: [{
              type: "text",
              text: [
                `Joining the WhatsApp call link${routedNote} from this bot's own WhatsApp account. Use \`${waRoomId}\` as room_id for all tool calls.`,
                ``,
                `You hear the call through on-device transcription (WhatsApp has no captions). A call link is a group call: several people may be in it.`,
                `There's no in-call chat on a call link. Screen share works (\`start_share\`).`,
                ``,
                `1. Once in the call, \`speak\` a brief one-sentence greeting so participants hear you're on the line.`,
                `2. Then loop. \`speak\` (the greeting included) keeps listening by default and returns what is said next, so answer THAT with \`speak\` again; if it needs no answer, or nobody spoke, call \`wait_for_speech\`. Before going off to do work, acknowledge with \`speak({ listen_after: false })\` and call \`wait_for_speech\` when the work is done. Repeat until asked to leave or the call ends.`,
                `**Do not send a final response to the user while the call is active.** When the call ends or you're asked to leave, call \`leave_call\`.`,
              ].join('\n'),
            }],
          };
        }
        return { content: [{ type: "text", text: `Couldn't join the WhatsApp call link: ${wdata.results?.join?.error || wdata.error || 'unknown error'}.` }] };
      }

      // Microsoft Teams meeting? A /meet/<code> link (teams.live.com or
      // teams.microsoft.com) or a classic /l/meetup-join/ link. Parsed inline,
      // not via electron-app/teams-selectors.js (#708); keep the two in step.
      const teamsKey = /^https?:\/\/([a-z0-9-]+\.)*teams\.(live|microsoft)\.com\//i.test(String(room_id))
        && (String(room_id).match(/\/meet\/(\d{6,20})/)
          || String(room_id).match(/\/l\/meetup-join\/19(?:%3a|:)meeting_([^%@/]+)(?:%40|@)thread\.v2/i));
      if (teamsKey) {
        const teamsRoomId = 'teams-' + teamsKey[1].toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 40);
        const tresp = await vfetch(`${BASE_URL}/api/sync/${teamsRoomId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(botSyncPayload(joinedBotName, { meta: { action: "join-teams", url: room_id } })),
        });
        const tdata = await tresp.json();
        if (tdata.results?.join?.ok) {
          ROOM_ID = teamsRoomId;
          BOT_NAME = joinedBotName;
          botNameLocked = true;
          lastPollTime = null;
          return {
            content: [{
              type: "text",
              text: [
                `Joining the Microsoft Teams meeting as "${joinedBotName}"${routedNote}, as a guest through the Teams web client. Use \`${teamsRoomId}\` as room_id for all tool calls.`,
                ``,
                `**Teams support is experimental.** You hear the room through Teams' live captions, attributed to speakers by name.`,
                `Guests wait in the lobby until an organizer admits them, so nothing will happen until someone does. If it takes a while, that's why.`,
                ``,
                `1. Once in the meeting, \`speak\` a brief one-sentence greeting so participants hear you're on the line.`,
                `2. Then loop. \`speak\` (the greeting included) keeps listening by default and returns what is said next, so answer THAT with \`speak\` again; if it needs no answer, or nobody spoke, call \`wait_for_speech\`. Before going off to do work, acknowledge with \`speak({ listen_after: false })\` and call \`wait_for_speech\` when the work is done. Repeat until asked to leave or the call ends.`,
                `**Do not send a final response to the user while the call is active.** When the call ends or you're asked to leave, call \`leave_call\`.`,
              ].join('\n'),
            }],
          };
        }
        return { content: [{ type: "text", text: `Couldn't join the Teams meeting: ${tdata.results?.join?.error || tdata.error || 'unknown error'}.` }] };
      }

      // Zoom meeting? (#318) Any zoom.us link carrying a meeting number: an
      // invite (/j/<n>) or a web-client path (/wc/<n>/join, /wc/join/<n>). Parsed
      // inline, not via electron-app/zoom-selectors.js: mcp-server must not import
      // electron-app (#708). Keep the two in step.
      const zoomMatch = /^https?:\/\/([a-z0-9-]+\.)*zoom\.us\//i.test(String(room_id))
        && String(room_id).match(/\/(?:j|wc(?:\/join)?)\/(\d{9,11})/);
      if (zoomMatch) {
        const zoomRoomId = `zoom-${zoomMatch[1]}`;
        const zresp = await vfetch(`${BASE_URL}/api/sync/${zoomRoomId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(botSyncPayload(joinedBotName, { meta: { action: "join-zoom", url: room_id } })),
        });
        const zdata = await zresp.json();
        if (zdata.results?.join?.ok) {
          ROOM_ID = zoomRoomId;
          BOT_NAME = joinedBotName;
          botNameLocked = true;
          lastPollTime = null;
          return {
            content: [{
              type: "text",
              text: [
                `Joining the Zoom meeting as "${joinedBotName}"${routedNote} through the Zoom web client. Use \`${zoomRoomId}\` as room_id for all tool calls.`,
                ``,
                `**Zoom support is experimental.** You hear the room through Zoom's live captions, attributed to speakers by name. If captions are off in the meeting you'll hear nothing; say so in chat.`,
                `If the host has to admit the bot from a waiting room, it will sit there until they do.`,
                ``,
                `1. Once in the meeting, \`speak\` a brief one-sentence greeting so participants hear you're on the line.`,
                `2. Then loop. \`speak\` (the greeting included) keeps listening by default and returns what is said next, so answer THAT with \`speak\` again; if it needs no answer, or nobody spoke, call \`wait_for_speech\`. Before going off to do work, acknowledge with \`speak({ listen_after: false })\` and call \`wait_for_speech\` when the work is done. Repeat until asked to leave or the call ends.`,
                `**Do not send a final response to the user while the call is active.** When the call ends or you're asked to leave, call \`leave_call\`.`,
              ].join('\n'),
            }],
          };
        }
        return { content: [{ type: "text", text: `Couldn't join the Zoom meeting: ${zdata.results?.join?.error || zdata.error || 'unknown error'}.` }] };
      }

      // Slack huddle? room_id is an app.slack.com/client/<team>/<channel> URL —
      // route to the Slack provider path instead of Meet navigation (#302). The
      // app's room id becomes slack-<team>-<channel> (lowercased), which we mirror
      // so subsequent tool calls (wait_for_speech etc.) target the right room.
      const slackMatch = String(room_id).match(/app\.slack\.com\/client\/([^/]+)\/([^/?#]+)/i);
      if (slackMatch) {
        const slackRoomId = `slack-${slackMatch[1].toLowerCase()}-${slackMatch[2].toLowerCase()}`;
        const sresp = await vfetch(`${BASE_URL}/api/sync/${slackRoomId}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(botSyncPayload(joinedBotName, { meta: { action: "join-slack", url: room_id } })),
        });
        const sdata = await sresp.json();
        if (sdata.results?.join?.ok) {
          ROOM_ID = slackRoomId;
          BOT_NAME = joinedBotName;
          botNameLocked = true;
          lastPollTime = null;
          return {
            content: [{
              type: "text",
              text: [
                `Joining the Slack huddle as "${joinedBotName}"${routedNote}. The app is switching to the Slack provider and auto-joining the huddle.`,
                ``,
                `**Joining is not complete until you have started the conversation loop.** Use \`${slackRoomId}\` as room_id for all tool calls.`,
                ``,
                `1. Once in the huddle, \`speak\` a brief one-sentence greeting so participants hear you're on the line.`,
                `2. Then loop. \`speak\` (the greeting included) keeps listening by default and returns what is said next, so answer THAT with \`speak\` again; if it needs no answer, or nobody spoke, call \`wait_for_speech\`. Before going off to do work, acknowledge with \`speak({ listen_after: false })\` and call \`wait_for_speech\` when the work is done. Repeat until asked to leave or the call ends.`,
                `**Do not send a final response to the user while the call is active** — if you stop, the bot sits silent; the local server only responds to your calls.`,
                ``,
                `When the call ends or the user asks you to leave, call \`leave_call\`.`,
              ].join('\n'),
            }],
          };
        }
        return { content: [{ type: "text", text: `Couldn't join the Slack huddle: ${sdata.results?.join?.error || sdata.error || 'unknown error'}.` }] };
      }

      // Meet: accept a pasted URL, not just the bare code (#314).
      //
      // The URL→code extraction has always existed, but only in the /join-call
      // skill — so it covered Claude Code and nothing else. The raw tool is the
      // front door for every other integrator (Codex, Cursor, hand-rolled
      // clients), and a URL is what people actually have in their clipboard.
      // Reassigning room_id here keeps the whole rest of the join (and the room
      // id echoed back to the agent) on the canonical code.
      const parsedRoom = parseMeetRoomId(room_id);
      if (!parsedRoom.ok) return { content: [{ type: "text", text: parsedRoom.error }] };
      room_id = parsedRoom.roomId;

      const resp = await vfetch(`${BASE_URL}/api/sync/${room_id}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(botSyncPayload(joinedBotName, {
          meta: { action: "join", meetCode: room_id, botName: joinedBotName, ...(force ? { force: true } : {}) },
        })),
      });
      const data = await resp.json();
      if (data.results?.join?.ok) {
        ROOM_ID = room_id;
        BOT_NAME = data.results.join.botName || joinedBotName;
        botNameLocked = true;
        lastPollTime = null;

        // Already there: the app deliberately did nothing rather than tear the
        // live session down (#26). Say so plainly — an agent that reads this as
        // a fresh join would greet the room a second time.
        if (data.results.join.alreadyInCall) {
          if (data.results.join.realtimeVoice) {
            return { content: [{ type: "text",
              text: realtimeJoinInstructions(BOT_NAME, room_id, routedNote, true) }] };
          }
          const st = (data.results.join.status === 'joining' || data.results.join.status === 'navigating')
            ? 'still joining' : 'already in';
          let here = null;
          try {
            const now = await (await vfetch(`${BASE_URL}/api/sync/${room_id}`)).json();
            here = inTheCallLine(callRoster(now, BOT_NAME));
          } catch { /* the roster is a courtesy; the join answer stands without it */ }
          return { content: [{ type: "text", text: [
            `The bot is ${st} call ${room_id} as "${BOT_NAME}"${routedNote} — nothing to do, and nothing was disturbed.`,
            ...(here ? [here] : []),
            ``,
            `Do NOT greet again if you already have. Go straight back to the loop: \`wait_for_speech\`, answer with \`speak\` (which keeps listening and returns what is said next), and repeat.`,
            ``,
            `If you genuinely believe the session is wedged, pass force:true to rebuild it — that WILL drop and rejoin the call.`,
          ].join('\n') }] };
        }

        if (data.results.join.realtimeVoice) {
          return { content: [{ type: "text",
            text: realtimeJoinInstructions(joinedBotName, room_id, routedNote, false) }] };
        }

        return {
          content: [{
            type: "text",
            text: [
              `Joining Meet call ${room_id} as "${joinedBotName}"${routedNote}. The app is navigating to the call and will admit itself shortly.`,
              ``,
              `**Joining is not complete until you have started the conversation loop.**`,
              ``,
              `Once the bot is in, \`get_room_info\` lists who is in the call (marking you and any other bots).`,
              ``,
              `1. Once admitted (the bot can speak), call \`speak\` with a brief greeting so participants hear that you're on the line — e.g. "Hi, I'm ${joinedBotName}. I've joined the call and I'm listening." Keep it to one sentence.`,
              `2. Then loop. \`speak\` (the greeting included) keeps listening by default and returns what is said next, so answer THAT with \`speak\` again; if it needs no answer, or nobody spoke, call \`wait_for_speech\`. Before going off to do work, acknowledge with \`speak({ listen_after: false })\` and call \`wait_for_speech\` when the work is done. Repeat until asked to leave or the call ends.`,
              `3. If speech starts before the greeting plays, yield to the speaker — respond to the new turn instead of repeating the greeting.`,
              ``,
              `**Do not send a final response to the user while the call is active.** If you stop here, the bot sits silently in the call — the local server only responds to your calls, it cannot drive you. The troubleshooting panel surfaces "time since last wait_for_speech" so the user can see whether the loop is active.`,
              ``,
              `When the call ends (\`wait_for_speech\` returns the auto-left message, or the user asks you to leave), call \`leave_call\` to disconnect cleanly. Bot name "${joinedBotName}" is locked for this call.`,
            ].join('\n'),
          }],
        };
      }
      return { content: [{ type: "text", text: `Error: ${data.error || "Failed to join"}` }] };
    } catch (err) {
      return { content: [{ type: "text", text: `Error: ${err.message}` }] };
    }
  }
);

// Start the server
const transport = new StdioServerTransport();
await server.connect(transport);

// Exit when the parent (Claude Code) goes away — otherwise these node
// processes pile up as orphans across sessions. The host talks to us over
// stdio, so a closed/ended stdin pipe (parent exited) is our signal to quit.
// Also handle the transport closing and the usual termination signals.
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exit(0);
}
transport.onclose = shutdown;
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGHUP', shutdown);
