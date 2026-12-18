#!/usr/bin/env node
// "Call Jimmy now" demo gateway (issue #971).
//
// Exposes a handful of plain HTTP endpoints that let a visitor's OWN agent drive
// one bot in one call, and nothing else. Each bot in the pool runs the real MCP
// server as a child (stdio), and the gateway calls a fixed allowlist of its
// tools, so all the conversation logic (transcript cursors, barge-in,
// formatting) is the shipped code, not a reimplementation. Everything the MCP
// server can do beyond the allowlist (inspect_dom, eval_share, logs,
// preferences, load_url, ...) is unreachable to visitors (the greeter uses
// load_url itself, to put the board back on screen).
//
// SESSIONS. Every visitor gets their own token. A session is either:
//   - bound: made by the operator (the website) for one Meet. A bot starts
//     joining at once. The session ends with its call (leave, or the call time
//     cap) and the token stops working. If the join fails, POST join retries.
//   - open: the visitor's agent brings the bot into a Meet of its choosing with
//     POST join, and can do so again after a call ends, until the token expires.
//     DEMO_TOKEN, when set, is a standing open session (the milestone 1 link).
// A bot is borrowed from the pool when a call starts and given back when it
// ends, so a token never holds a bot while nobody is in a call.
//
// CALL TOKENS (#971, "sign in last"). The website's /try page mints one per
// page load, with no Meet and no bot behind it yet: the prompt carries it, and
// the call link vibeconferencing.com/c/<token> that the agent hands its user.
// It's signed (see verifyCall), so nothing is stored until it's used: the
// agent's first request makes a session in state "waiting", where POST join
// long-polls. When the user opens the link and signs in, the website makes
// the Meet and binds it here (POST /admin/calls/<token>), a bot starts
// joining, and the waiting join returns once it's in. A token runs one call.
//
// GREETER. In a bound session the bot is in the call before the visitor's agent
// connects, so until then it greets: it shares a welcome card (the disclaimer,
// and the one line that connects an agent: "Read <base>/prompt and follow it"),
// posts the same line in the Meet chat, and the first time someone speaks it
// says the disclaimer aloud. It steps aside on the agent's first request.
//
// Visitor endpoints, all under /s/<token>/ (plain text replies, made for agents):
//   GET  status              where the session stands (JSON with Accept: application/json)
//   GET  prompt              the full prompt for an agent, with this session's address in it
//   POST join   {url?}       bring the bot into the call (url only for open sessions)
//   GET  listen              wait for speech (long poll, up to ~55 s); returns text
//   POST say    {text, emoji?}
//   POST board  {markdown}   replaces the whiteboard and presents it; a bare
//                            http(s) URL shows that web page instead
//   POST chat   {text}
//   POST leave               the bot leaves and the call is over
//
// REMOTE MCP (#971 step 1). POST /mcp/<token> is a Streamable HTTP MCP server
// for the same session: an allowlist of the bot's real tools, plus join_call /
// leave_call / call_status run through the pool. Standing users come from
// MCP_TOKENS="Stan:<token>,Seth:<token>".
//
// The URL to publish is POST /mcp, with OAuth 2.1 (Google sign-in through the
// website). Clients register by DCR (POST /oauth/register) or use a Client ID
// Metadata Document URL as their client_id (CIMD). Every tool carries a title
// and hints from mcp-server/tool-annotations.js. For directory listings (#982):
//   MCP_ALLOWED_EMAILS         who may sign in; "*" lets any Google account in. Accounts
//                              named here are the team: no daily allowance.
//   MCP_PUBLIC_CALL_MINUTES    longest call for everyone else (default 15)
//   MCP_PUBLIC_DAILY_CALLS     their calls per rolling 24 hours (default 5)
//   MCP_PUBLIC_DAILY_MINUTES   their call minutes per rolling 24 hours (default 45)
//   OPENAI_APPS_CHALLENGE      served at /.well-known/openai-apps-challenge
//
// Operator endpoints, under /admin/, with "Authorization: Bearer <ADMIN_TOKEN>"
// (JSON replies):
//   POST   /admin/sessions   {meetUrl?, minutes?, hours?, label?}
//          with meetUrl: a bound session; a bot starts joining now (503 if
//          none is free). Without: an open session, valid for `hours`
//          (default 24). `minutes` caps each call (default CALL_MINUTES).
//          -> {token, base, id, state, bot, ...}
//   GET    /admin/sessions   list (6-character ids, never tokens)
//   DELETE /admin/sessions/<token>   end it now
//   DELETE /admin/calls/<t>  mark a call link used (ends a session waiting on it)
//   GET    /admin/pool       bots, whether each is up, and which session holds each
//   GET    /admin/calls/<call token>   {state, meetUrl}: where a call link stands
//   POST   /admin/calls/<call token>   {meetUrl, minutes?}: bind the Meet the
//          website made for it and start a bot (503 if none is free). Already
//          bound: {existing: true, meetUrl} with the first Meet, untouched.
//
// Env:
//   ADMIN_TOKEN                required, 16+ chars
//   DEMO_TOKEN                 optional standing open session, 16+ chars
//   BOTS                       pool, "Bob=http://127.0.0.1:7870,Carl=http://127.0.0.1:7871"
//                              (or VIBECONF_BASE_URL + VIBECONF_BOT_NAME for one bot)
//   PUBLIC_BASE                e.g. https://3-17-181-198.sslip.io: the remote MCP's URL and OAuth issuer
//   KEEP_LOGS_FOR              whose call logs outlive the 30-day cleanup: emails, @domains, MCP_TOKENS labels
//   KEPT_LOGS_DIR              where those are saved (default ~/demo-gateway/kept-logs)
//   SESSION_BASE               e.g. https://gw.openmeetings.ai: session URLs in prompts (default PUBLIC_BASE)
//   CALL_MINUTES               default per-call cap, default 15
//   MCP_DIR                    folder holding server.js and its node_modules
//   MCP_SERVER                 server script, default MCP_DIR/server.js
//   NODE_BIN                   binary that runs server.js (Electron with
//                              ELECTRON_RUN_AS_NODE=1 works); default: this node
//   VIBECONF_SUPERVISOR_URL    default http://127.0.0.1:7864
//   PORT                       default 8787, bound to 127.0.0.1 only (Caddy in
//                              front makes it public)

import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import os from "node:os";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import { fileURLToPath } from "node:url";

// Every log line starts with the time (UTC, to the millisecond), so a slow
// join or a long silence can be timed from gateway.log.
for (const level of ["log", "warn", "error"]) {
  const write = console[level].bind(console);
  console[level] = (...args) => write(new Date().toISOString().slice(11, 23), ...args);
}

const env = process.env;
const ADMIN_TOKEN = env.ADMIN_TOKEN || "";
const DEMO_TOKEN = env.DEMO_TOKEN || "";
if (ADMIN_TOKEN.length < 16 || (DEMO_TOKEN && DEMO_TOKEN.length < 16)) {
  console.error("ADMIN_TOKEN must be set (16+ chars); DEMO_TOKEN, if set, too.");
  process.exit(1);
}
const MCP_DIR = env.MCP_DIR || path.resolve(new URL(".", import.meta.url).pathname, "../../mcp-server");
const MCP_SERVER = env.MCP_SERVER || path.join(MCP_DIR, "server.js");
const PORT = Number(env.PORT || 8787);
const PUBLIC_BASE = (env.PUBLIC_BASE || `http://127.0.0.1:${PORT}`).replace(/\/$/, "");
// Where the session URLs in prompts point (the curl flow). Separate from
// PUBLIC_BASE, which the remote MCP's OAuth issuer and resource are built on:
// moving that breaks connectors already added with the old URL.
const SESSION_BASE = (env.SESSION_BASE || PUBLIC_BASE).replace(/\/$/, "");
// Tool titles and hints (#982), shared with mcp-server/server.js. deploy.sh copies
// the file in next to this one; in the repo it's two folders up.
const { TOOL_ANNOTATIONS } = await import(existsSync(new URL("./tool-annotations.mjs", import.meta.url))
  ? "./tool-annotations.mjs" : "../../mcp-server/tool-annotations.js");
// The call summary and who is in the call, as the bot's own get_room_info
// reports them (without its local, owner-only section). Copied in the same way.
const { callRoster, inTheCallLine, callSummary } = await import(existsSync(new URL("./participants.mjs", import.meta.url))
  ? "./participants.mjs" : "../../mcp-server/participants.js");
const SUPERVISOR = env.VIBECONF_SUPERVISOR_URL || "http://127.0.0.1:7864";
const CALL_MINUTES = Number(env.CALL_MINUTES || 15);

const MAX_BODY = 64 * 1024;
const MAX_SAY = 600;        // characters per say
const MAX_CHAT = 500;
const SPEECH_BUDGET = 6000; // characters spoken per call (demo cap)
const ENDED_KEEP_MS = 60 * 60_000;
// Leaving an empty call: wait longer before anyone has shown up (the visitor is
// still pasting the prompt) than after everyone has left.
const ALONE_BEFORE_ANYONE_MS = Number(env.ALONE_BEFORE_ANYONE_MS || 5 * 60_000);
const ALONE_AFTER_LEFT_MS = Number(env.ALONE_AFTER_LEFT_MS || 60_000);
// Where the bot's shared board lives (openmeetings.ai/room/<meet code>).
const WEBSITE_URL = (env.WEBSITE_URL || "https://openmeetings.ai").replace(/\/$/, "");
const ALONE_POLL_MS = Number(env.ALONE_POLL_MS || 10_000); // keep ended sessions this long, to answer "ended" instead of 404
const MEET_URL = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?[^\s]*)?$/;
// The room id the app files a call under: the Meet code, zoom-<meeting number>,
// or teams-<key>; null for anything else. Parsed like mcp-server/server.js's
// join_call (keep the two in step), so it names the same room the app syncs.
function roomOf(url) {
  const u = String(url || "");
  const meet = u.match(/^https:\/\/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#]|$)/);
  if (meet) return meet[1];
  const zoom = /^https:\/\/([a-z0-9-]+\.)*zoom\.us\//i.test(u) && u.match(/\/(?:j|wc(?:\/join)?)\/(\d{9,11})/);
  if (zoom) return `zoom-${zoom[1]}`;
  const teams = /^https:\/\/([a-z0-9-]+\.)*teams\.(live|microsoft)\.com\//i.test(u)
    && (u.match(/\/meet\/(\d{6,20})/) || u.match(/\/l\/meetup-join\/19(?:%3a|:)meeting_([^%@/]+)(?:%40|@)thread\.v2/i));
  if (teams) return "teams-" + teams[1].toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 40);
  return null;
}
// Replies name the caller's own commands: MCP tools, or the curl endpoints.
const cmd = (s, verb) => (s.viaMcp ? { join: "join_call", say: "speak", leave: "leave_call" } : { join: "POST join", say: "POST say", leave: "POST leave" })[verb];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROMPT_TEMPLATE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "prompt.md"), "utf8");

// --- the bot pool -----------------------------------------------------------
const sdk = (p) => import(pathToFileURL(path.join(MCP_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm", p)).href);
const { Client } = await sdk("client/index.js");
const { StdioClientTransport } = await sdk("client/stdio.js");
const { Server: McpServer } = await sdk("server/index.js");
const { StreamableHTTPServerTransport } = await sdk("server/streamableHttp.js");
const { ListToolsRequestSchema, CallToolRequestSchema, ListPromptsRequestSchema, GetPromptRequestSchema } = await sdk("types.js");

const botSpecs = (env.BOTS || `${env.VIBECONF_BOT_NAME || "Bot"}=${env.VIBECONF_BASE_URL || "http://127.0.0.1:7865"}`)
  .split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [name, baseUrl] = x.split("=");
    return { name: name.trim(), baseUrl: baseUrl.trim().replace(/\/$/, "") };
  });

const bots = [];
for (const spec of botSpecs) {
  const client = new Client({ name: "vibeconf-demo-gateway", version: "0.2.0" });
  await client.connect(new StdioClientTransport({
    command: env.NODE_BIN || process.execPath,
    args: [MCP_SERVER],
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", VIBECONF_BASE_URL: spec.baseUrl, VIBECONF_BOT_NAME: spec.name },
    stderr: "inherit",
  }));
  bots.push({ ...spec, port: Number(new URL(spec.baseUrl).port), client, session: null, up: false });
  console.log(`[gateway] bot ${spec.name} connected (${spec.baseUrl})`);
}

async function tool(bot, name, args = {}) {
  const res = await bot.client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 });
  const text = (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { ok: !res.isError, text };
}

// The supervisor lists every bot with its callStatus; find one by port.
// undefined: the supervisor doesn't list the bot (or didn't answer).
async function instanceOf(bot) {
  try {
    const r = await fetch(`${SUPERVISOR}/api/instances`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    return (j.instances || []).find((i) => i.port === bot.port);
  } catch { return undefined; }
}
async function callStatus(bot) {
  return (await instanceOf(bot))?.callStatus || null;
}

// Bot health. The app under a bot can die with nothing in the pool noticing:
// on 2026-12-13 an unattended OS update restarted the X display the app draws
// on, the app crashed, and the next visitor's call waited two minutes for a bot
// that wasn't there. A bot is up while the supervisor lists it. Checked every
// 20 s, and again (refreshHealth) right before a call takes a bot.
const isFree = (b) => !b.session && b.up;
async function checkHealth(bot) {
  const up = (await instanceOf(bot)) !== undefined;
  if (up !== bot.up) console[up ? "log" : "warn"](`[gateway] bot ${bot.name} is ${up ? "up" : "DOWN (the supervisor doesn't list it)"}`);
  bot.up = up;
  return up;
}
const refreshHealth = () => Promise.all(bots.filter((b) => !b.session).map(checkHealth));
await refreshHealth();
setInterval(refreshHealth, 20_000).unref();
async function waitForCallStatus(bot, wanted, ms, { graceMs = 8000 } = {}) {
  const start = Date.now();
  let st = null;
  while (Date.now() - start < ms) {
    st = await callStatus(bot);
    if (wanted.includes(st)) return st;
    if (st === "idle" && graceMs && Date.now() - start > graceMs) return st; // the join gave up (ignore the first seconds, before it starts)
    await sleep(1500);
  }
  return st;
}

// captionsOn is reported by the room's sync endpoint (not the no-room one),
// which needs the bot's local API token.
function localToken(bot) {
  try {
    return readFileSync(path.join(os.homedir(), ".vibeconferencing", "local-tokens", `${bot.port}.token`), "utf8").trim();
  } catch { return ""; }
}
// Logs kept past the 30-day cleanup (#1012). The privacy page promises call
// logs are deleted after 30 days; prune-logs.sh does that. The team's own
// calls are the exception: KEEP_LOGS_FOR lists who they are, each entry a
// Google email (alice@example.com), a whole domain (@example.com) or an
// MCP_TOKENS label (Stan). The bot's session log is one file per app launch,
// shared by every call the bot took, so it can't be kept whole for one
// person: when a matching session's call ends, the gateway asks the bot for
// that call's slice and saves it under KEPT_LOGS_DIR, which the cleanup never
// touches.
const KEEP_LOGS_FOR = (env.KEEP_LOGS_FOR || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
const KEPT_LOGS_DIR = env.KEPT_LOGS_DIR || path.join(os.homedir(), "demo-gateway", "kept-logs");
// Who a session belongs to: the signed-in Google email, else the MCP_TOKENS label.
function sessionOwner(s) {
  if (s.userEmail) return String(s.userEmail).toLowerCase();
  const m = /^mcp (.+)$/.exec(s.label || "");
  return m ? m[1].toLowerCase() : null;
}
function keepsLogs(who, list = KEEP_LOGS_FOR) {
  if (!who) return false;
  return list.some((e) => (e.startsWith("@") ? who.endsWith(e) : who === e));
}
async function botCallId(bot) {
  try {
    const r = await fetch(`${bot.baseUrl}/api/sync/no-room`, {
      headers: { Authorization: `Bearer ${localToken(bot)}` },
      signal: AbortSignal.timeout(3000),
    });
    return (await r.json())?.callId || null;
  } catch { return null; }
}
// Save one call's slice of the bot's log, for a session keepsLogs() matched.
async function keepCallLog(s, bot, callId) {
  const who = sessionOwner(s);
  try {
    const r = await fetch(`${bot.baseUrl}/api/call-log?callId=${encodeURIComponent(callId)}`, {
      headers: { Authorization: `Bearer ${localToken(bot)}` },
      signal: AbortSignal.timeout(10_000),
    });
    const j = await r.json();
    if (!j?.success || !j.lineCount) throw new Error(j?.error || "empty slice");
    const dir = path.join(KEPT_LOGS_DIR, who.replace(/[^a-z0-9@._-]/g, "_"));
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${callId.replace(/[^A-Za-z0-9._-]/g, "_")}.log`);
    writeFileSync(file, j.content + "\n");
    console.log(`[gateway] session ${tokenId(s.token)} call log kept (${j.lineCount} lines)`);
  } catch (e) {
    console.log(`[gateway] session ${tokenId(s.token)} couldn't keep its call log (${e.message})`);
  }
}

// The bot's view of the room, from the same sync endpoint. Returns null when unknown.
async function roomSync(bot, roomId) {
  try {
    const r = await fetch(`${bot.baseUrl}/api/sync/${roomId}`, {
      headers: { Authorization: `Bearer ${localToken(bot)}` },
      signal: AbortSignal.timeout(3000),
    });
    return await r.json();
  } catch { return null; }
}

// Who's in the room. Returns null when unknown.
async function roomPeople(bot, roomId) {
  const list = (await roomSync(bot, roomId))?.participants;
  return Array.isArray(list) ? list : null;
}

// "In the call: Ana, Nano (you, this bot)." for the agent, or "" when unknown.
// For join_call / call_status replies; get_room_info has the full list.
async function whoIsHere(s) {
  const bot = s.bot;
  if (!bot || s.state !== "in-call") return "";
  const data = await roomSync(bot, roomOf(s.meetUrl));
  const line = data && inTheCallLine(callRoster(data, bot.name));
  return line ? ` ${line}` : "";
}

// The hosted get_room_info: the call summary only, built from the bot's own
// view of the call. Never the desktop tool's output, whose second half is
// about the machine the bot runs on.
async function roomInfo(s) {
  const bot = s.bot;
  const data = await roomSync(bot, roomOf(s.meetUrl));
  if (!data?.success) return mcpText(`${statusText(s)}\n\nCouldn't read the call's state just now. Try again in a few seconds.`, true);
  return mcpText(`${statusText(s)}\n\n${callSummary({ roomId: roomOf(s.meetUrl), data, selfName: bot.name })}`);
}

// Leave a call nobody else is in. Only trusts a participant list that includes
// the bot itself: an empty or missing list means tracking isn't working, and a
// glitch there must never eject a live call.
function watchAlone(s, bot) {
  let seenOthers = false, aloneSince = null;
  const timer = setInterval(async () => {
    if (s.bot !== bot || s.state !== "in-call") return clearInterval(timer);
    const people = await roomPeople(bot, roomOf(s.meetUrl));
    if (!people || !people.some((p) => p.isSelf)) { aloneSince = null; return; }
    const others = people.filter((p) => !p.isSelf && !p.isPseudo).length;
    if (others > 0) { seenOthers = true; aloneSince = null; return; }
    aloneSince ??= Date.now();
    if (Date.now() - aloneSince >= (seenOthers ? ALONE_AFTER_LEFT_MS : ALONE_BEFORE_ANYONE_MS)) {
      clearInterval(timer);
      endCall(s, seenOthers ? "everyone left" : "nobody joined");
    }
  }, ALONE_POLL_MS);
  s.timers.push(timer);
}

// The join's own reply if it finishes by `until`, else a plain "still joining"
// that tells the agent to ask again (never an empty reply or a timeout).
async function joinWithin(s, until, p = s.joinPromise) {
  if (!p) return [500, statusText(s)];
  const late = Symbol();
  const r = await Promise.race([p, sleep(Math.max(1000, until - Date.now())).then(() => late)]);
  if (r !== late) return r;
  return [200, `${s.bot?.name || "The bot"} is still getting into the call (Meet can take a minute or two). ${cmd(s, "join")} again: it waits until it's in.`];
}

async function untilNotJoining(s) {
  while (s.state === "joining") await sleep(250);
}

async function waitForCaptions(bot, roomId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${bot.baseUrl}/api/sync/${roomId}`, {
        headers: { Authorization: `Bearer ${localToken(bot)}` },
        signal: AbortSignal.timeout(3000),
      });
      const j = await r.json();
      if (j?.status?.captionsOn === true) return true;
    } catch { /* not up yet */ }
    await sleep(1000);
  }
  return false;
}

// --- sessions ---------------------------------------------------------------
// state: idle (no call) | joining | in-call | ended
const sessions = new Map(); // token -> session
const newToken = () => crypto.randomBytes(24).toString("base64url");
const tokenId = (t) => t.slice(0, 6);

function makeSession({ token = newToken(), meetUrl = null, hours, minutes = CALL_MINUTES, label = "", speechBudget = SPEECH_BUDGET, call = null, store = true } = {}) {
  const s = {
    token, label: String(label).slice(0, 80), meetUrl, bound: !!meetUrl || !!call, call,
    createdAt: Date.now(),
    expiresAt: hours === Infinity ? Infinity : Date.now() + hours * 3600_000,
    callMs: Math.round(minutes * 60_000),
    state: "idle", bot: null, joinPromise: null,
    callEndsAt: null, timers: [], spoken: 0, speechBudget, shared: false, listening: false,
    hits: new Map(), endedReason: null, expiryTimer: null,
    agentConnected: false, greeter: null, greetedAloud: false,
  };
  if (call) s.state = "waiting";
  if (!store) return s; // a look at a call token nobody has used yet: kept nowhere
  sessions.set(token, s);
  if (s.expiresAt !== Infinity) s.expiryTimer = setTimeout(() => endSession(s, "expired"), s.expiresAt - Date.now());
  return s;
}

// Move a session's expiry (a call link that got its Meet: the call's length
// from now, plus half an hour for retries, like a bound session).
function expireAt(s, ms) {
  clearTimeout(s.expiryTimer);
  s.expiresAt = ms;
  s.expiryTimer = setTimeout(() => endSession(s, "expired"), ms - Date.now());
}

// Call tokens: <jti>.<expiry, unix s, base 36>.<site>.<signature>, minted by the
// website (api/lib/try.ts mintCallToken; keep the two in step). The signature
// is HMAC-SHA256 under a key derived from MCP_HANDOFF_SECRET, cut to 22
// characters (128 bits). <site> picks the origin of the call link, so the
// stan.* preview hands out its own links, and openmeetings.ai (the new name) its own.
const CALL_SITES = { p: "https://vibeconferencing.com", s: "https://stan.vibeconferencing.com", o: "https://openmeetings.ai" };
// Used call links: jti -> the token's expiry (ms). An ended call's link can't
// start another. Kept on disk, because a restart that forgot them revived used
// links (2026-12-13: after two deploys, a /try tab still showing the morning's
// prompt opened the used link again, and the website failed to make its Meet).
const SPENT_FILE = env.SPENT_CALLS_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "spent-calls.json");
const spentCalls = new Map();
try {
  const now = Date.now();
  for (const [jti, exp] of Object.entries(JSON.parse(readFileSync(SPENT_FILE, "utf8")))) if (exp > now) spentCalls.set(jti, exp);
} catch (e) { if (e.code !== "ENOENT") console.warn(`[gateway] couldn't read ${SPENT_FILE}: ${e.message}`); }
function saveSpent() {
  try {
    writeFileSync(`${SPENT_FILE}.tmp`, JSON.stringify(Object.fromEntries(spentCalls)));
    renameSync(`${SPENT_FILE}.tmp`, SPENT_FILE);
  } catch (e) { console.warn(`[gateway] couldn't save used call links: ${e.message}`); }
}
const jtiOf = (tok) => String(tok).slice(0, 16);

// Accounts that have joined a call through the remote MCP before, kept on disk
// (as hashes, not emails) so an account's first join_call can warn about tool
// approvals once: an agent stuck on an approval prompt leaves the bot silent
// in the call (2026-12-17, Antigravity CLI).
const KNOWN_FILE = env.KNOWN_USERS_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "known-users.json");
const knownUsers = new Set();
try { for (const h of JSON.parse(readFileSync(KNOWN_FILE, "utf8"))) knownUsers.add(h); }
catch (e) { if (e.code !== "ENOENT") console.warn(`[gateway] couldn't read ${KNOWN_FILE}: ${e.message}`); }
const userHash = (email) => crypto.createHash("sha256").update(`known|${String(email).toLowerCase()}`).digest("hex").slice(0, 32);
function firstJoin(email) {
  const h = userHash(email);
  if (knownUsers.has(h)) return false;
  knownUsers.add(h);
  try {
    writeFileSync(`${KNOWN_FILE}.tmp`, JSON.stringify([...knownUsers]));
    renameSync(`${KNOWN_FILE}.tmp`, KNOWN_FILE);
  } catch (e) { console.warn(`[gateway] couldn't save known users: ${e.message}`); }
  return true;
}
// The daily allowance for accounts that aren't on the team (#982): once sign-in
// is open to any Google account, one person could otherwise keep the shared bot
// busy all day. Per account (hashed, like known-users), over a rolling 24
// hours, kept on disk so a deploy doesn't reset it. The team, the accounts
// MCP_ALLOWED_EMAILS names, has none, and neither do MCP_TOKENS sessions.
const PUBLIC_CALL_MINUTES = Number(env.MCP_PUBLIC_CALL_MINUTES || 15);
const PUBLIC_DAILY_CALLS = Number(env.MCP_PUBLIC_DAILY_CALLS || 5);
const PUBLIC_DAILY_MINUTES = Number(env.MCP_PUBLIC_DAILY_MINUTES || 45);
const DAY_MS = 24 * 3600_000;
const USAGE_FILE = env.USAGE_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), "usage.json");
const usage = new Map(); // account hash -> [[startMs, usedMs], ...], within the last day
try { for (const [h, calls] of Object.entries(JSON.parse(readFileSync(USAGE_FILE, "utf8")))) usage.set(h, calls); }
catch (e) { if (e.code !== "ENOENT") console.warn(`[gateway] couldn't read ${USAGE_FILE}: ${e.message}`); }
function saveUsage() {
  const cutoff = Date.now() - DAY_MS;
  for (const [h, calls] of usage) {
    const live = calls.filter(([t]) => t > cutoff);
    if (live.length) usage.set(h, live); else usage.delete(h);
  }
  try {
    writeFileSync(`${USAGE_FILE}.tmp`, JSON.stringify(Object.fromEntries(usage)));
    renameSync(`${USAGE_FILE}.tmp`, USAGE_FILE);
  } catch (e) { console.warn(`[gateway] couldn't save usage: ${e.message}`); }
}
const onTeam = (email) => ALLOWED_EMAILS.has(String(email || "").toLowerCase());
const limited = (s) => !!s.userEmail && !onTeam(s.userEmail);
const fmtWhen = (ms) => {
  const mins = Math.max(1, Math.ceil((ms - Date.now()) / 60_000));
  return mins < 90 ? `in ${mins} minute${mins === 1 ? "" : "s"}` : `in about ${Math.round(mins / 60)} hours`;
};
// Before a call starts: null if the account may start one (and sets this call's
// length to what's left), or the reason it can't.
function allowanceCheck(s) {
  if (!limited(s)) { s.callMs = MCP_CALL_MINUTES * 60_000; return null; }
  const cutoff = Date.now() - DAY_MS;
  const calls = (usage.get(userHash(s.userEmail)) || []).filter(([t]) => t > cutoff);
  const usedMs = calls.reduce((a, [, ms]) => a + ms, 0);
  const leftMs = PUBLIC_DAILY_MINUTES * 60_000 - usedMs;
  const more = " For unlimited calls, the Open Meetings desktop app runs the bot on your own computer: https://openmeetings.ai/#app";
  if (calls.length >= PUBLIC_DAILY_CALLS) {
    return `This account has used its ${PUBLIC_DAILY_CALLS} hosted calls for today. The next one frees up ${fmtWhen(calls[0][0] + DAY_MS)}.` + more;
  }
  if (leftMs < 60_000) {
    return `This account has used its ${PUBLIC_DAILY_MINUTES} minutes of hosted calls for today. More frees up ${fmtWhen(calls[0][0] + DAY_MS)}.` + more;
  }
  s.callMs = Math.min(PUBLIC_CALL_MINUTES * 60_000, leftMs);
  return null;
}
// When the bot is in: count the call. When it ends: record how long it ran.
function chargeStart(s) {
  if (!limited(s)) return;
  const h = userHash(s.userEmail);
  const entry = [Date.now(), 0];
  usage.set(h, [...(usage.get(h) || []), entry]);
  s.usageEntry = entry;
  saveUsage();
}
function chargeEnd(s, startedAt) {
  if (!s.usageEntry) return;
  s.usageEntry[1] = Math.max(0, Date.now() - startedAt);
  s.usageEntry = null;
  saveUsage();
}

const APPROVAL_NOTE = "\n\nFirst call from this account: the user's app may ask them to approve each Open Meetings tool " +
  "(speak, wait_for_speech, update_whiteboard and the rest) the first time you use it. Tell them so in one line now, and " +
  "suggest they allow this server's tools for the session: while a tool waits for approval, the bot sits silent in the call.";
setInterval(() => {
  const now = Date.now(), before = spentCalls.size;
  for (const [t, exp] of spentCalls) if (exp < now) spentCalls.delete(t);
  if (spentCalls.size !== before) saveSpent();
}, 10 * 60_000).unref();
function verifyCall(tok) {
  if (HANDOFF_SECRET.length < 32 || typeof tok !== "string") return null;
  const m = tok.match(/^([A-Za-z0-9_-]{16})\.([0-9a-z]{1,10})\.([a-z])\.([A-Za-z0-9_-]{22})$/);
  if (!m) return null;
  const [, jti, exp36, site, sig] = m;
  const want = b64u(crypto.createHmac("sha256", CALL_KEY).update(`call|${jti}|${exp36}|${site}`).digest()).slice(0, 22);
  if (!tokenOk(sig, want)) return null;
  const exp = parseInt(exp36, 36) * 1000;
  if (!CALL_SITES[site] || exp < Date.now()) return null;
  return { exp, link: `${CALL_SITES[site]}/c/${tok}` };
}
const SPENT = { state: "ended", endedReason: "this call link has been used", hits: new Map() };
// The session behind a token: a live one, or (for a valid call token nobody has
// used yet) a fresh "waiting" one, stored only when `create` (a status check or
// a prompt fetch shouldn't make one per page load).
function findSession(token, create) {
  const s = sessions.get(token);
  if (s) return s;
  if (spentCalls.has(jtiOf(token))) return SPENT;
  const call = verifyCall(token);
  if (!call) return null;
  return makeSession({ token, call, hours: (call.exp - Date.now()) / 3600_000, label: "call link", store: create });
}

// Start a call: borrow a free bot and send it in. Returns the join promise, which
// resolves to [status, text] for whoever is waiting on it.
function startCall(s, url) {
  const bot = bots.find(isFree);
  if (!bot) return Promise.resolve([503, "All demo bots are busy right now. Try again in a few minutes."]);
  bot.session = s;
  Object.assign(s, { bot, meetUrl: url, state: "joining", spoken: 0, shared: false });
  console.log(`[gateway] session ${tokenId(s.token)} -> bot ${bot.name} joining`);
  s.joinPromise = (async () => {
    const r = await tool(bot, "join_call", { room_id: url });
    if (!r.ok) { await endCall(s, "join failed", { retryable: true }); return [502, r.text]; }
    // Wait until the bot is really in the call, so the agent's next step (the
    // hello) lands. Agents tend to skip straight to listen otherwise.
    // Two minutes: Meet sometimes fails the first attempt and the app retries.
    let st = await waitForCallStatus(bot, ["in-call"], JOIN_STUCK_MS);
    if (s.bot !== bot) return [410, "The call ended while the bot was joining."];
    if (st !== "in-call") {
      // Stuck (2026-12-13: two minutes at "navigating"): start the join over
      // once ourselves, which got it in within 20 s, instead of handing the
      // agent an error to retry.
      console.log(`[gateway] session ${tokenId(s.token)} join stuck (${st || "unknown"}), retrying`);
      await tool(bot, "leave_call").catch(() => {});
      for (const end = Date.now() + 20_000; Date.now() < end; await sleep(1000)) {
        if (!["in-call", "joining", "in-lobby", "navigating"].includes(await callStatus(bot))) break;
      }
      if (s.bot !== bot) return [410, "The call ended while the bot was joining."];
      const r2 = await tool(bot, "join_call", { room_id: url });
      st = r2.ok ? await waitForCallStatus(bot, ["in-call"], JOIN_STUCK_MS) : st;
      if (s.bot !== bot) return [410, "The call ended while the bot was joining."];
    }
    if (st !== "in-call") {
      await endCall(s, `join stuck (${st || "unknown"})`, { retryable: true });
      return [504, `The bot couldn't get into the call (status: ${st || "unknown"}). Try ${cmd(s, "join")} again in a minute.`];
    }
    s.state = "in-call";
    s.callStartedAt = Date.now();
    chargeStart(s);
    s.callEndsAt = Date.now() + s.callMs;
    s.timers.push(setTimeout(() => endCall(s, "time is up"), s.callMs));
    if (s.callMs > 2 * 60_000) {
      s.timers.push(setTimeout(() => {
        if (s.bot === bot) tool(bot, "send_chat", { text: "This demo call ends in one minute." }).catch(() => {});
      }, s.callMs - 60_000));
    }
    watchAlone(s, bot);
    if (!s.agentConnected) s.greeter = greet(s, bot).catch((e) => console.warn(`[gateway] greeter: ${e.message}`));
    else nudgeLater(s, bot);
    // In the call isn't the same as hearing it: wait for captions too, or the
    // visitor's first words land before the bot can hear them.
    const hearing = await waitForCaptions(bot, roomOf(url), 10_000);
    const mins = Math.round(s.callMs / 60_000);
    const here = await whoIsHere(s);
    return [200, (hearing
      ? "You're in the call now and can hear it."
      : "You're in the call now, but hearing may take a few more seconds.") + here +
      ` Say a short hello (${cmd(s, "say")}): it keeps listening and returns what people say next, so answer that the same way. The call lasts ${mins} minute${mins === 1 ? "" : "s"}.` + about(s)];
  })().catch(async (e) => {
    await endCall(s, `join error: ${e.message}`, { retryable: true });
    return [502, `Join failed: ${e.message}`];
  });
  return s.joinPromise;
}

// End the current call: the bot leaves and goes back to the pool. A bound
// session ends with its call (unless the join itself failed, which the visitor
// can retry); an open one goes back to idle.
async function endCall(s, reason, { retryable = false } = {}) {
  const bot = s.bot;
  if (!bot) return;
  s.timers.forEach(clearTimeout); s.timers = [];
  chargeEnd(s, s.callStartedAt);
  if (s.createdSpace) { // a Meet start_call made: close it, so nobody can wander back in
    const spaceName = s.createdSpace; s.createdSpace = null;
    meetRequest({ action: "end", email: s.userEmail, spaceName })
      .catch((e) => console.log(`[gateway] session ${tokenId(s.token)} couldn't close its Meet (${e.message}); the reaper will`));
  }
  // A failed join is only worth keeping open for an agent that is there to
  // retry it. A bound call with no agent yet (the website's /try) would sit
  // "on its way" forever, while the empty Meet can't even be restarted.
  const final = s.bound && !(retryable && s.agentConnected);
  // The call id has to be read while the bot is still in the call.
  const keptCallId = keepsLogs(sessionOwner(s)) ? await botCallId(bot) : null;
  s.bot = null; s.callEndsAt = null; s.shared = false; s.showingPage = false; s.agentConnected = false;
  s.state = final ? "ended" : "idle";
  if (final) { s.endedReason = reason; retire(s); }
  console.log(`[gateway] session ${tokenId(s.token)} call over (${reason}), bot ${bot.name} leaving`);
  try { await tool(bot, "leave_call"); } catch (e) { console.warn(`[gateway] leave failed for ${bot.name}: ${e.message}`); }
  // Give the bot back only once it's really out, so the next join doesn't see
  // a stale "in-call" and think it's already in.
  // (After leaving, the app reports "after-call-work" for a while, not "idle":
  // anything that isn't still in or entering the call will do.)
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(1000)) {
    const st = await callStatus(bot);
    if (!["in-call", "joining", "in-lobby"].includes(st)) break;
  }
  if (keptCallId) await keepCallLog(s, bot, keptCallId);
  bot.session = null;
}

async function endSession(s, reason) {
  s.bound = true; // whatever it was, it's over now
  if (s.bot) await endCall(s, reason);
  else if (s.state !== "ended") { s.state = "ended"; s.endedReason = reason; retire(s); }
}
function retire(s) {
  clearTimeout(s.expiryTimer);
  if (s.call) { spentCalls.set(jtiOf(s.token), s.call.exp); saveSpent(); }
  setTimeout(() => sessions.delete(s.token), ENDED_KEEP_MS).unref();
}

const sessionBase = (s) => `${SESSION_BASE}/s/${s.token}`;
const connectLine = (s) => `Read ${sessionBase(s)}/prompt and follow it.`;
function renderPrompt(s) {
  const text = PROMPT_TEMPLATE
    .replaceAll("{{BASE}}", sessionBase(s))
    .replaceAll("{{MEET_URL}}", s.call?.link || s.meetUrl || "https://meet.google.com/abc-defg-hij")
    .replaceAll("{{MINUTES}}", String(Math.round(s.callMs / 60_000)));
  // An open session has no Meet yet: the link in join is only an example.
  return s.meetUrl || s.call ? text
    : text.replace(/First tell me in one line to join the call at \S+, then carry on without waiting for my answer: start with join,/,
      "First ask me for the Meet link (the one in join is just an example). Then start with join,");
}

const DISCLAIMER_SPOKEN = "Hi! I'm a demo bot from Open Meetings, waiting for your AI agent to take over my voice. " +
  "This call is transcribed so the agent can follow it. To connect yours, see the chat or my shared screen.";

// The board page shows a dead end if it loads before its room exists, and never
// looks again. Wait for the room (the website creates it as the call starts).
async function waitForBoardRoom(code, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${WEBSITE_URL}/api/sync/${code}`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

// Board content that is nothing but one http(s) URL is shown as that web page
// (load_url), not as markdown: "put google.com on the board" means the page.
function pageUrl(text) {
  const t = String(text).trim();
  if (!/^https?:\/\/\S+$/i.test(t)) return null;
  try { return new URL(t).href; } catch { return null; }
}

// Get the share ready for what comes next, BEFORE writing it, so the write's own
// report ("nobody is presenting", "you're presenting something else") is about
// the screen the room will actually see. kind: "board" (markdown) or "page"
// (a URL load_url will show). A board after a page loads the board back.
async function showOnShare(s, bot, kind) {
  if (s.bot !== bot) return;
  if (!s.shared) { const sh = await tool(bot, "start_share"); s.shared = sh.ok; }
  else if (kind === "board" && s.showingPage) {
    await tool(bot, "load_url", { url: `${WEBSITE_URL}/room/${roomOf(s.meetUrl)}?mode=whiteboard&surface=share` });
  }
  s.showingPage = kind === "page";
}

// Until the box runs an app release with the update_whiteboard fix (it read the
// sharing flag from the wrong place, so it said this after EVERY write), drop
// the false "nobody is presenting" sentence while we know the bot is sharing.
// Remove once the box's app is past 0.8.71.
const FALSE_NOBODY = / Nobody is presenting anything right now — the room CANNOT see this\. Use start_share to present the whiteboard, or send_chat instead\./;
const boardText = (s, text) => (s.shared ? String(text).replace(FALSE_NOBODY, "") : text);

async function greet(s, bot) {
  const still = () => s.bot === bot && s.state === "in-call" && !s.agentConnected;
  const mins = Math.round(s.callMs / 60_000);
  const card = [
    "# Waiting for your agent",
    "",
    "This bot is a body for **your own AI agent**: it will hear the call, talk, and draw here.",
    "",
    "**To connect your agent, give it this line:**",
    "",
    "`" + connectLine(s) + "`",
    "",
    "Or paste the full prompt from the page where you started the call.",
    "",
    "---",
    "",
    `*Open Meetings demo. This call is transcribed so an AI agent can follow it, and it ends after ${mins} minutes.*`,
  ].join("\n");
  if (!still()) return;
  const code = roomOf(s.meetUrl);
  const roomReady = await waitForBoardRoom(code);
  if (!roomReady) console.log(`[gateway] session ${tokenId(s.token)} board room never appeared; sharing anyway`);
  const b = still() ? await tool(bot, "update_whiteboard", { content: card }) : { ok: false };
  if (b.ok && still()) {
    const sh = await tool(bot, "start_share"); s.shared = sh.ok;
    // Belt and braces: load the board once more after the share settles, so a
    // page that loaded too early (or wandered off) shows the board.
    if (sh.ok) {
      await new Promise((r) => setTimeout(r, 5000));
      if (still()) await tool(bot, "load_url", { url: `${WEBSITE_URL}/room/${code}?mode=whiteboard&surface=share` });
    }
  }
  // Two messages, so the line stands alone and copies cleanly.
  if (still()) await tool(bot, "send_chat", { text: "Open Meetings demo: this call is transcribed so an AI agent can follow it. To connect your agent, paste the prompt from the page where you started this call, or give your agent the next line:" });
  if (still()) await tool(bot, "send_chat", { text: connectLine(s) });
  // Listen in short slices, so the agent never waits long for the greeter to let go.
  while (still()) {
    const r = await tool(bot, "wait_for_speech", { timeout_seconds: 5 });
    if (!still()) break;
    const spoke = r.ok && !/^\(No one spoke/.test(r.text) && !/^(Error|Call failed|Session displaced)/.test(r.text);
    if (spoke && !s.greetedAloud) {
      s.greetedAloud = true;
      await tool(bot, "speak", { text: DISCLAIMER_SPOKEN, listen_after: false });
    }
    if (!r.ok) await sleep(2000);
  }
}

// The agent handed its user the link and then stopped to wait for them, which
// agents in apps that show nothing mid-turn (Claude on the web, on a phone) do:
// the user is in the call with a silent bot. If no agent request comes in
// NUDGE_MS after the bot is in, the bot tells the user to go back to their agent.
const NUDGE_MS = Number(env.NUDGE_MS || 30_000);
const NUDGE = "Your agent should take over my voice in a moment. If it doesn't, go back to your agent and tell it you're in the call.";
function nudgeLater(s, bot) {
  const inAt = Date.now();
  s.timers.push(setTimeout(async () => {
    if (s.bot !== bot || s.state !== "in-call" || (s.agentReqAt || 0) > inAt || s.agentInFlight > 0) return;
    console.log(`[gateway] session ${tokenId(s.token)} no agent request since the bot got in: nudging`);
    await tool(bot, "send_chat", { text: NUDGE }).catch(() => {});
    if (s.bot === bot && (s.agentReqAt || 0) <= inAt) await tool(bot, "speak", { text: NUDGE, listen_after: false }).catch(() => {});
  }, NUDGE_MS));
}

// Track the agent's requests for the nudge: one in flight (a join waiting for
// the bot, a listen) or one that just returned means it's still at the wheel.
async function agentRequest(s, fn, counts = true) {
  if (!counts) return fn();
  s.agentInFlight = (s.agentInFlight || 0) + 1; s.agentReqAt = Date.now();
  try { return await fn(); } finally { s.agentInFlight--; s.agentReqAt = Date.now(); }
}

// The visitor's agent has made a real request: the greeter steps aside. Waits
// for a greeter listen in flight (at most ~5 s) so the two never overlap.
async function agentArrived(s) {
  if (s.agentConnected) return;
  s.agentConnected = true;
  console.log(`[gateway] session ${tokenId(s.token)} agent connected`);
  if (s.greeter) await s.greeter;
}

function statusJson(s) {
  return {
    state: s.state, bot: s.bot?.name || null, agentConnected: s.agentConnected,
    secondsLeft: s.callEndsAt ? Math.max(0, Math.round((s.callEndsAt - Date.now()) / 1000)) : null,
    endedReason: s.endedReason, text: statusText(s),
  };
}

function statusText(s) {
  const left = (t) => `${Math.max(0, Math.round((t - Date.now()) / 1000))} s`;
  switch (s.state) {
    case "ended": return `This session has ended (${s.endedReason || "over"}).`;
    case "idle": return s.bound
      ? `The bot isn't in the call. ${cmd(s, "join")} brings it in.`
      : `No call yet. ${cmd(s, "join")} with ${s.viaMcp ? "a Meet, Zoom or Teams meeting link" : "a Meet link (https://meet.google.com/...)"} brings the bot in.`;
    case "waiting": return `Waiting for your user to open ${s.call.link}. ${cmd(s, "join")} waits until they do.`;
    case "joining": return `${s.bot.name} is joining the call. ${cmd(s, "join")} waits until it's in.`;
    case "in-call": return `${s.bot.name} is in the call. ${left(s.callEndsAt)} left.`;
  }
  return s.state;
}

// --- request plumbing -------------------------------------------------------
function rateOk(s, key, perMin) {
  const now = Date.now();
  const arr = (s.hits.get(key) || []).filter((t) => now - t < 60_000);
  if (arr.length >= perMin) return false;
  arr.push(now); s.hits.set(key, arr); return true;
}
const tokenOk = (given, want) => {
  const a = Buffer.from(given || ""), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve({ text: raw, markdown: raw }); } // plain text bodies are fine too
    });
    req.on("error", reject);
  });
}
function send(res, status, body) {
  const json = typeof body !== "string";
  const text = json ? JSON.stringify(body, null, 2) : body;
  res.writeHead(status, { "content-type": json ? "application/json" : "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text.endsWith("\n") ? text : text + "\n");
}

// --- visitor endpoints ------------------------------------------------------
// Context for the agent, in its join reply: what it's using, in case anyone in
// the call asks. Facts it may pass on, not instructions to sell.
const ABOUT = "\n\nAbout the tool you're using, in case anyone asks: this is a short demo of Open Meetings " +
  "(https://openmeetings.ai), a free, open-source app that gives AI agents a body in video calls. The full version " +
  "installs on the user's own computer and connects to agents like you through MCP. It joins their own calls on Google Meet, " +
  "Zoom, Microsoft Teams, WhatsApp, Telegram and ordinary phone calls, and adds screen sharing, recording, a choice of voices, " +
  "and more. If someone wants their agent in their own calls, point them to the website.";
const ABOUT_MCP = "\n\nAbout the tool you're using, in case anyone asks: this is the hosted version of Open Meetings " +
  "(https://openmeetings.ai), a free, open-source app that gives AI agents a body in video calls. Here the bot runs " +
  "on a server, so it can't see the user's screen or use their logins. The desktop app runs on the user's own computer " +
  "and adds Slack huddles, WhatsApp, Telegram and phone calls, recording, and more.";
const about = (s) => (s.viaMcp ? ABOUT_MCP : ABOUT);

const NOT_IN_CALL = [409, "The bot isn't in a call. POST join first."];
// A speak sent while another listen runs skips its own listen; its reply would
// otherwise tell the agent it isn't listening.
const ALREADY_LISTENING_NOTE = "(Spoken without listening, because a listen is already running: its reply brings what is said next.)";
const noteListening = (t) => String(t).replace(/\(listen_after: false, so you are not listening now\.[^)]*\)/, ALREADY_LISTENING_NOTE);
// The bot's replies name its MCP tools; a curl agent knows them as listen and say.
const curlWords = (t) => String(t)
  .replace(/listen_after:\s*false/g, '"listen": false')
  .replace(/\(listen_after\)/g, "(say listens)")
  .replace(/\blisten_after\b/g, '"listen"')
  .replace(/\bwait_for_speech\b/g, "listen")
  .replace(/\bspeak\b/g, "say");
const handlers = {
  async "GET status"(s, _b, req) {
    return [200, /application\/json/.test(req.headers.accept || "") ? statusJson(s) : statusText(s)];
  },
  async "GET prompt"(s) { return [200, renderPrompt(s)]; },
  async "POST join"(s, b) {
    await agentArrived(s);
    // One budget for the whole request: agents' tools time out (Claude Code's
    // shell at 2 minutes), and a cut-off request reads as an empty reply.
    const until = Date.now() + JOIN_WAIT_MS;
    // No early hand-back of the link: an agent that ended its turn to show it
    // wasn't there when its user arrived (2026-12-13). The /try page shows the
    // same link, so the agent just waits here.
    if (s.state === "waiting") {
      // A call link nobody has opened yet. Wait like listen does, then hand the
      // turn back: agents' tools time out (Claude Code's shell at 2 minutes).
      while (s.state === "waiting" && Date.now() < until) await sleep(500);
      if (s.state === "waiting") return [200, `Still waiting for your user to open ${s.call.link}. Call POST join again (remind them of the link in one line if it's been a while).`];
      if (s.state === "ended") return [410, statusText(s)];
    }
    if (s.state === "in-call") return [200, "You're in the call now. Say a short hello (POST say): it keeps listening and returns what people say next, so answer that the same way." + ABOUT];
    if (s.state === "joining") return joinWithin(s, until);
    let url = s.meetUrl;
    if (!s.bound) {
      url = String(b.url || "").trim();
      if (!MEET_URL.test(url)) return [400, 'Send {"url": "https://meet.google.com/abc-defg-hij"}. Only Google Meet links are accepted in this demo.'];
    }
    await refreshHealth();
    return joinWithin(s, until, startCall(s, url));
  },
  async "GET listen"(s) {
    await agentArrived(s);
    if (s.state === "joining") await s.joinPromise;
    if (s.state !== "in-call") return NOT_IN_CALL;
    if (s.listening) return [409, "Already listening: the say or listen still running will return what is said next."];
    s.listening = true;
    try {
      const r = await tool(s.bot, "wait_for_speech");
      return [r.ok ? 200 : 502, curlWords(r.text)];
    } finally { s.listening = false; }
  },
  async "POST say"(s, b) {
    if (s.state !== "in-call") return NOT_IN_CALL;
    await agentArrived(s);
    const text = String(b.text || "").trim();
    if (!text) return [400, 'Send {"text": "..."}'];
    if (text.length > MAX_SAY) return [413, `Keep each say under ${MAX_SAY} characters.`];
    if (s.spoken + text.length > s.speechBudget) return [429, "This demo call's speech budget is used up. Say goodbye in chat and leave."];
    s.spoken += text.length;
    // say keeps listening and returns what is said next (the app's listen_after,
    // #974), unless {"listen": false} or another listen is running.
    const busy = s.listening && b.listen !== false;
    const listens = b.listen !== false && !s.listening;
    const args = { text, listen_after: listens };
    if (b.emoji) args.emoji = String(b.emoji).slice(0, 8);
    if (listens) s.listening = true;
    try {
      const r = await tool(s.bot, "speak", args);
      return [r.ok ? 200 : 502, curlWords(busy ? noteListening(r.text) : r.text)];
    } finally { if (listens) s.listening = false; }
  },
  async "POST board"(s, b) {
    if (s.state !== "in-call") return NOT_IN_CALL;
    await agentArrived(s);
    const md = String(b.markdown ?? b.content ?? b.url ?? "");
    if (!md.trim()) return [400, 'Send {"markdown": "..."}, or a bare https:// URL to show that page'];
    const bot = s.bot;
    const url = pageUrl(md);
    await showOnShare(s, bot, url ? "page" : "board");
    const r = url ? await tool(bot, "load_url", { url }) : await tool(bot, "update_whiteboard", { content: md });
    return [r.ok ? 200 : 502, boardText(s, r.text)];
  },
  async "POST chat"(s, b) {
    if (s.state !== "in-call") return NOT_IN_CALL;
    await agentArrived(s);
    const text = String(b.text || "").trim();
    if (!text) return [400, 'Send {"text": "..."}'];
    const r = await tool(s.bot, "send_chat", { text: text.slice(0, MAX_CHAT) });
    return [r.ok ? 200 : 502, r.text];
  },
  async "POST leave"(s) {
    if (!s.bot) return [200, "Not in a call."];
    const bound = s.bound;
    await endCall(s, "left");
    return [200, bound ? "Left the call. This session is over: thanks for trying it!" : "Left the call."];
  },
};
const JOIN_WAIT_MS = Number(env.JOIN_WAIT_MS || 50_000);
const JOIN_STUCK_MS = Number(env.JOIN_STUCK_MS || 120_000); // in the call by then, or the join starts over (once)
const LIMITS = { status: 30, prompt: 10, join: 6, listen: 30, say: 20, board: 10, chat: 10, leave: 3 };

// --- operator endpoints -----------------------------------------------------
const pub = (s) => ({
  id: tokenId(s.token), label: s.label, bound: s.bound, call: !!s.call, state: s.state, agentConnected: s.agentConnected,
  bot: s.bot?.name || null,
  meetCode: s.meetUrl ? roomOf(s.meetUrl) : null,
  callEndsAt: s.callEndsAt ? new Date(s.callEndsAt).toISOString() : null,
  expiresAt: s.expiresAt === Infinity ? null : new Date(s.expiresAt).toISOString(),
  endedReason: s.endedReason,
});

async function admin(req, parts) {
  const key = `${req.method} ${parts[1] || ""}`;
  if (key === "POST sessions" && parts.length === 2) {
    const b = await readJson(req);
    const minutes = b.minutes == null ? CALL_MINUTES : Number(b.minutes);
    if (!(minutes >= 0.1 && minutes <= 120)) return [400, { error: "minutes must be 0.1 to 120" }];
    const meetUrl = b.meetUrl ? String(b.meetUrl).trim() : null;
    if (meetUrl && !MEET_URL.test(meetUrl)) return [400, { error: "meetUrl must be a meet.google.com link" }];
    // A bound token outlives its call by half an hour, for retries; an open one
    // lasts `hours`.
    const hours = b.hours != null ? Number(b.hours) : meetUrl ? minutes / 60 + 0.5 : 24;
    if (!(hours > 0 && hours <= 24 * 30)) return [400, { error: "hours must be over 0 and at most 720" }];
    if (meetUrl) await refreshHealth();
    if (meetUrl && !bots.some(isFree)) return [503, { error: "all bots busy" }];
    const s = makeSession({ meetUrl, minutes, hours, label: b.label || "" });
    if (meetUrl) startCall(s, meetUrl); // don't wait: the visitor's page polls status
    return [200, { token: s.token, base: sessionBase(s), connectLine: connectLine(s), prompt: renderPrompt(s), ...pub(s) }];
  }
  if (key === "GET sessions" && parts.length === 2) {
    return [200, { sessions: [...sessions.values()].map(pub) }];
  }
  if (key === "DELETE sessions" && parts.length === 3) {
    const s = sessions.get(parts[2]);
    if (!s) return [404, { error: "no such session" }];
    await endSession(s, "ended by operator");
    return [200, pub(s)];
  }
  if (parts[1] === "calls" && parts.length === 3 && req.method === "DELETE") {
    // The website found the link already used (its Meet is closed): end any
    // session waiting on it, so the agent's join hears so, and refuse it from now on.
    const call = verifyCall(parts[2]);
    if (!call) return [404, { error: "not a valid call token (or it expired)" }];
    const s = sessions.get(parts[2]);
    if (s) await endSession(s, "this call link has been used");
    else { spentCalls.set(jtiOf(parts[2]), call.exp); saveSpent(); }
    console.log(`[gateway] session ${tokenId(parts[2])} call link marked used`);
    return [200, { ok: true }];
  }
  if (parts[1] === "calls" && parts.length === 3 && (req.method === "GET" || req.method === "POST")) {
    const b = req.method === "POST" ? await readJson(req) : {};
    if (req.method === "POST") await refreshHealth(); // before the checks below, so nothing awaits between them and the bind
    const seen = findSession(parts[2], false);
    if (seen?.state === "ended") return [410, { error: "this call is over" }];
    if (!seen?.call) return [404, { error: "not a valid call token (or it expired)" }];
    if (req.method === "GET" || seen.meetUrl) return [200, { existing: !!seen.meetUrl, meetUrl: seen.meetUrl, ...pub(seen) }];
    const meetUrl = String(b.meetUrl || "").trim();
    if (!MEET_URL.test(meetUrl)) return [400, { error: "meetUrl must be a meet.google.com link" }];
    const minutes = b.minutes == null ? CALL_MINUTES : Number(b.minutes);
    if (!(minutes >= 0.1 && minutes <= 120)) return [400, { error: "minutes must be 0.1 to 120" }];
    if (!bots.some(isFree)) return [503, { error: "all bots busy" }];
    const s = findSession(parts[2], true);
    s.meetUrl = meetUrl; s.callMs = Math.round(minutes * 60_000);
    expireAt(s, Date.now() + s.callMs + 30 * 60_000);
    startCall(s, meetUrl); // the agent's waiting join picks it up
    console.log(`[gateway] session ${tokenId(s.token)} call link opened, Meet bound`);
    return [200, { existing: false, meetUrl, ...pub(s) }];
  }
  if (key === "GET pool" && parts.length === 2) {
    await refreshHealth();
    return [200, { bots: bots.map((x) => ({ name: x.name, port: x.port, up: x.up, session: x.session ? tokenId(x.session.token) : null })) }];
  }
  return [404, { error: "unknown admin endpoint" }];
}

// --- the remote MCP endpoint (#971, step 1) ---------------------------------
// POST /mcp/<token>: a Streamable HTTP MCP server, stateless (a fresh server per
// request; the gateway session carries the state). It passes an allowlist of the
// bot's REAL tools straight through, with their real schemas and replies, and
// handles join_call / leave_call itself so the pool stays in charge. Tools that
// reach the host or persist settings across users stay out (see #971).
const MCP_PASSTHROUGH = new Set([
  "wait_for_speech", "speak", "read_transcripts", "read_chat", "send_chat",
  "set_avatar_emoji", "set_camera", "play_sound", "hold_voice",
  "update_whiteboard", "read_whiteboard", "set_whiteboard_style", "share_whiteboard",
  "start_share", "stop_sharing", "load_url", "reload_share", "get_shared_screenshot",
]);
// Arguments that pick a room or a bot: the session decides those, not the caller.
const ROUTING_ARGS = ["room_id", "bot_name", "instance", "port", "force"];
const MCP_CALL_MINUTES = Number(env.MCP_CALL_MINUTES || 60);
const MCP_PER_MIN = 120;

const stripRouting = (schema) => {
  const props = { ...(schema?.properties || {}) };
  ROUTING_ARGS.forEach((k) => delete props[k]);
  return { ...schema, properties: props, required: (schema?.required || []).filter((k) => !ROUTING_ARGS.includes(k)) };
};
let mcpTools = null; // built once, from the first bot's own tool list
async function mcpToolList() {
  if (mcpTools) return mcpTools;
  const { tools } = await bots[0].client.listTools();
  const pass = tools.filter((t) => MCP_PASSTHROUGH.has(t.name)).map((t) => ({ ...t, inputSchema: stripRouting(t.inputSchema) }));
  const own = [
    {
      name: "join_call",
      description: "Send the hosted bot into a Google Meet, Zoom or Microsoft Teams call. Pass the meeting link. Returns once the bot is in the call " +
        "(up to two minutes), with who is in it, or says why it couldn't get in. Then say hello with speak, which returns what's said next. " +
        "There is one shared bot, so it may be busy: try again in a few minutes.",
      inputSchema: { type: "object", properties: { url: { type: "string", description: "The meeting link: Google Meet (https://meet.google.com/abc-defg-hij), Zoom (https://zoom.us/j/...) or Teams (https://teams.microsoft.com/... or https://teams.live.com/meet/...)" } }, required: ["url"] },
    },
    {
      name: "start_call",
      description: "Create a new Google Meet and send the hosted bot into it. Returns the Meet link at once: give it to the " +
        "user so they can join (on any device). The bot joins in the background, usually within a minute; " +
        "wait_for_speech and speak wait for it. Use join_call instead when the user already has a meeting link (Meet, Zoom or Teams).",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "leave_call",
      description: "Take the bot out of the call and give it back to the pool, for when the conversation is over. " +
        "The bot also leaves on its own when the call's time is up.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "call_status",
      description: "Where the bot stands: not in a call, joining, or in the call (how long is left, and who is in it: each person by name, " +
        "marking which one is you, the bot, and which are other bots).",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "get_room_info",
      description: "The call in detail, once the bot is in: who is in it (each person by name, marking which one is you, the bot, " +
        "which are other bots, and who is speaking now), who is screen sharing and what the bot's share shows, unread chat, " +
        "the whiteboard (its links and the start of its text), call status and mode. For a quick check while joining, use call_status.",
      inputSchema: { type: "object", properties: {} },
    },
  ];
  // A bot on an older app has no annotations of its own: fill them in from the table.
  mcpTools = [...own, ...pass].map((t) => {
    const a = TOOL_ANNOTATIONS[t.name];
    return a ? { ...t, title: t.title || a.title, annotations: t.annotations || a } : t;
  });
  return mcpTools;
}

const mcpText = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
async function mcpCall(s, name, args = {}) {
  if (!rateOk(s, "mcp", MCP_PER_MIN)) return mcpText("Too many requests, slow down.", true);
  s.viaMcp = true;
  if (name === "call_status") return mcpText(statusText(s) + await whoIsHere(s));
  if (name === "join_call") {
    await agentArrived(s);
    if (s.state === "in-call") return mcpText("Already in the call." + about(s));
    const raw = String(args.url || args.room_id || "").trim();
    const url = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(raw) ? `https://meet.google.com/${raw}` : raw;
    if (!s.bound && !roomOf(url)) return mcpText("Pass a Google Meet, Zoom or Microsoft Teams meeting link, e.g. https://meet.google.com/abc-defg-hij.", true);
    if (s.state !== "joining") {
      const no = allowanceCheck(s);
      if (no) return mcpText(no, true);
      await refreshHealth();
    }
    const until = Date.now() + JOIN_WAIT_MS;
    const [code, text] = await joinWithin(s, until, s.state === "joining" ? s.joinPromise : startCall(s, s.bound ? s.meetUrl : url));
    const note = code < 400 && s.userEmail && firstJoin(s.userEmail) ? APPROVAL_NOTE : "";
    return mcpText(text + note, code >= 400);
  }
  if (name === "start_call") {
    if (s.state === "in-call" || s.state === "joining") return mcpText("The bot is already in a call. leave_call first.", true);
    if (!s.userEmail) return mcpText("start_call needs a signed-in connector (OAuth). Use join_call with a meeting link instead.", true);
    const no = allowanceCheck(s);
    if (no) return mcpText(no, true);
    await refreshHealth();
    if (!bots.some(isFree)) return mcpText("The hosted bot is busy in another call. Try again in a few minutes.", true);
    let room;
    try {
      room = await meetRequest({ action: "create", email: s.userEmail, idemKey: b64u(crypto.randomBytes(12)) });
    } catch (e) {
      return mcpText(`Couldn't create a Meet: ${e.message}`, true);
    }
    await agentArrived(s);
    const started = startCall(s, room.meetingUri);
    if (s.state !== "joining") { // lost the race for the bot
      meetRequest({ action: "end", email: s.userEmail, spaceName: room.spaceName }).catch(() => {});
      const [, text] = await started;
      return mcpText(text, true);
    }
    s.createdSpace = room.spaceName;
    console.log(`[gateway] session ${tokenId(s.token)} created a Meet for its call`);
    return mcpText(`Created a new Google Meet: ${room.meetingUri}\n\nGive this link to the user so they can join. ` +
      `The bot is joining now (usually under a minute). Then say hello with speak: it keeps listening and returns what's said next, so answer that with speak.` + about(s));
  }
  if (name === "leave_call") {
    if (!s.bot) return mcpText("Not in a call.");
    await endCall(s, "left");
    return mcpText("Left the call.");
  }
  if (name !== "get_room_info" && !MCP_PASSTHROUGH.has(name)) return mcpText(`Unknown tool: ${name}`, true);
  // Wait for the bot to be in the call, not for the whole join: that also waits
  // for captions, and the app only reports those once someone has spoken, so a
  // hello sent during the join would play as a reply to the visitor's first words.
  // The app itself holds speech until it is in the call.
  if (s.state === "joining") await Promise.race([s.joinPromise, untilNotJoining(s)]);
  if (s.state !== "in-call") return mcpText("The bot isn't in a call. Call join_call first.", true);
  await agentArrived(s);
  if (name === "get_room_info") return roomInfo(s);
  const a = { ...args };
  ROUTING_ARGS.forEach((k) => delete a[k]);
  if (name === "load_url" && !/^https:\/\//i.test(String(a.url || ""))) return mcpText("The hosted bot only loads https:// pages.", true);
  if (name === "speak") {
    const n = String(a.text || "").length;
    if (s.spoken + n > s.speechBudget) return mcpText("This session's speech budget is used up.", true);
    s.spoken += n;
  }
  // speak listens afterwards by default (listen_after, #974), so it and
  // wait_for_speech share the one listen slot. A speak sent while another listen
  // is running still speaks, just without listening.
  let listens = false, busy = false;
  if (name === "wait_for_speech") {
    if (s.listening) return mcpText("Already listening: the speak or wait_for_speech still running will return what is said next.", true);
    listens = true;
  } else if (name === "speak" && a.listen_after !== false) {
    if (s.listening) { a.listen_after = false; busy = true; } else listens = true;
  }
  if (listens) s.listening = true;
  try {
    const bot = s.bot;
    if (name === "update_whiteboard") await showOnShare(s, bot, "board");
    else if (name === "load_url") await showOnShare(s, bot, "page");
    else if (name === "start_share" || name === "share_whiteboard") s.showingPage = false;
    else if (name === "stop_sharing") s.shared = false;
    const res = await bot.client.callTool({ name, arguments: a }, undefined, { timeout: 120_000 });
    if ((name === "start_share" || name === "share_whiteboard") && !res.isError) s.shared = true;
    if (name === "update_whiteboard") res.content = (res.content || []).map((c) => (c.type === "text" ? { ...c, text: boardText(s, c.text) } : c));
    if (busy) res.content = (res.content || []).map((c) => (c.type === "text" ? { ...c, text: noteListening(c.text) } : c));
    return res;
  } finally {
    if (listens) s.listening = false;
  }
}

// Prompts: the hosted twins of the desktop app's /call and /join-call skills.
// Claude Code lists them as /mcp__<server>__call and /mcp__<server>__join-call.
// The loop text is the desktop skills' (mcp-server/join-call-skill.md), cut to
// the tools this server offers.
const CALL_LOOP = `
## Run the conversation

\`speak\` keeps listening after it talks and returns what is said next (listen_after, on by default), so the loop is speak, speak, speak.

1. Say a one-sentence hello with \`speak\` (for example "Hi, I'm here and ready when you are."), so the people in the call know the agent is on the line. It returns what's said next.
2. Answer what came back with \`speak\`, which again returns the next thing said. If nobody spoke, or it needs no answer, call \`wait_for_speech\` to keep listening. Only one listen runs at a time.
3. When a turn needs real work (looking things up, a diagram with \`update_whiteboard\`, which is markdown on the bot's shared screen, or a web page with \`load_url\`), first acknowledge with \`speak\` and \`listen_after: false\` ("Sure, putting that on the board now."), so it returns at once. Do the work, then \`speak\` the result briefly, which listens again.
4. Speak the way people talk: short sentences, no markdown, lists or URLs read aloud. Put detail on the whiteboard or in chat (\`send_chat\`) instead.
5. Keep taking turns until the user says they're done or everyone has left, then say a short goodbye and call \`leave_call\`.

Other tools: \`read_transcripts\` and \`read_chat\` for what you missed, \`set_avatar_emoji\` to change the bot's face, \`load_url\` with \`start_share\` to show a public web page (the bot has no logins), \`call_status\` to check where things stand, \`get_room_info\` for the call in detail (who is in it and speaking, screen sharing, chat, whiteboard).`;

const MCP_PROMPTS = {
  call: {
    description: "Start a brand-new Google Meet with the hosted bot in it, and talk with the people who join",
    arguments: [],
    text: () => `Start a brand-new video call with the hosted Open Meetings bot, then hold the conversation.

## Start the call

Call \`start_call\`. It creates a Google Meet anyone with the link can join, sends the bot in, and returns the link right away. Give the user the link on its own line so it's easy to open. If it reports a problem (for example the bot is busy in another call), tell the user and stop: don't retry in a loop.

Then wait for the bot: call \`call_status\` every few seconds until it says the bot is in the call (usually under a minute).
${CALL_LOOP}

Hanging up with \`leave_call\` also closes the Meet this created.`,
  },
  "join-call": {
    description: "Send the hosted bot into a Google Meet, Zoom or Teams call that already exists, and talk with the people in it",
    arguments: [{ name: "meet_link", description: "The meeting link (Google Meet, Zoom or Teams), or a Meet code (xxx-xxxx-xxx)", required: false }],
    text: (a) => `Put the hosted Open Meetings bot into an existing Google Meet, Zoom or Microsoft Teams call, then hold the conversation.

## Join

${a.meet_link ? `The call: ${a.meet_link}` : "Ask the user for the meeting link (Google Meet, Zoom or Teams) if they haven't given one."}

Call \`join_call\` with it. It waits until the bot is in (up to two minutes) or says why it couldn't get in. Someone in the call may need to admit the bot (a Meet usually lets it in only once someone is there; a Zoom waiting room or a Teams lobby needs admitting). If the user has no call yet, use \`start_call\` instead. If joining fails, tell the user and stop.
${CALL_LOOP}`,
  },
};

async function handleMcp(req, res, s) {
  const server = new McpServer({ name: "vibeconferencing-hosted", version: "0.1.0" }, {
    capabilities: { tools: {}, prompts: {} },
    instructions: "These tools drive a hosted Open Meetings bot in a Google Meet, Zoom or Microsoft Teams call. Ask the user for the meeting link, " +
      "call join_call with it, and say hello with speak. speak keeps listening and returns what is said next, so answer " +
      "that with speak again (wait_for_speech when nobody spoke) until the conversation is over, and finish with leave_call. update_whiteboard shows markdown on the bot's shared screen; load_url shows a web page there instead. " +
      "Before your first tool call, tell the user in one line that their app may ask them to approve these tools, and that " +
      "allowing them for the session keeps the bot from going silent mid-call while a tool waits for approval.",
  });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await mcpToolList() }));
  server.setRequestHandler(CallToolRequestSchema, async (r) => agentRequest(s, () => mcpCall(s, r.params.name, r.params.arguments || {}), r.params.name !== "call_status"));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: Object.entries(MCP_PROMPTS).map(([name, p]) => ({ name, description: p.description, arguments: p.arguments })),
  }));
  server.setRequestHandler(GetPromptRequestSchema, async (r) => {
    const p = Object.hasOwn(MCP_PROMPTS, r.params.name) && MCP_PROMPTS[r.params.name];
    if (!p) throw new Error(`Unknown prompt: ${r.params.name}`);
    return { description: p.description,
      messages: [{ role: "user", content: { type: "text", text: p.text(r.params.arguments || {}) } }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, await readJson(req));
}

// --- OAuth for the MCP endpoint (#971 step 2) ------------------------------
// The gateway is the OAuth authorization server for POST /mcp, so claude.ai,
// Claude Desktop and Claude Code can add it as a connector by URL: discovery
// (RFC 9728 / 8414), dynamic client registration (RFC 7591), and the
// authorization code flow with PKCE (S256 only). People sign in on the website
// (MCP_AUTH_URL), which shows a consent page and sends back a signed assertion
// of who they are; MCP_ALLOWED_EMAILS decides who gets in.
//
// Nothing is stored: client ids, codes and tokens are all signed, so a restart
// or deploy signs nobody out. Each is HMAC-SHA256 under a key derived from
// MCP_HANDOFF_SECRET (shared with the website for the hand-off only).
const HANDOFF_SECRET = env.MCP_HANDOFF_SECRET || "";
const MCP_AUTH_URL = env.MCP_AUTH_URL || "";
const ALLOWED_EMAILS = new Set((env.MCP_ALLOWED_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean));
const OAUTH_ON = HANDOFF_SECRET.length >= 32 && !!MCP_AUTH_URL;
const GW_KEY = crypto.createHash("sha256").update(HANDOFF_SECRET + "|gateway-tokens").digest();
const CALL_KEY = crypto.createHash("sha256").update(HANDOFF_SECRET + "|call-tokens").digest();
const ACCESS_TTL = 3600, REFRESH_TTL = 30 * 86400;
const RESOURCE = `${PUBLIC_BASE}/mcp`;
const PRM_URL = `${PUBLIC_BASE}/.well-known/oauth-protected-resource/mcp`;

const b64u = (b) => Buffer.from(b).toString("base64url");
const hmac = (key, data) => b64u(crypto.createHmac("sha256", key).update(data).digest());
const nowS = () => Math.floor(Date.now() / 1000);
function signTok(key, payload) { const body = b64u(JSON.stringify(payload)); return `${body}.${hmac(key, body)}`; }
function verifyTok(key, tok, typ) {
  if (typeof tok !== "string" || tok.length > 6000) return null;
  const [body, sig, extra] = tok.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const a = Buffer.from(hmac(key, body)), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return p.typ === typ && typeof p.exp === "number" && p.exp >= nowS() ? p : null;
  } catch { return null; }
}
const sha = (x) => b64u(crypto.createHash("sha256").update(x).digest());
// MCP_ALLOWED_EMAILS="*" lets any Google account in (for a public listing, #982).
const allowed = (email) => !!email && (ALLOWED_EMAILS.has("*") || ALLOWED_EMAILS.has(String(email).toLowerCase()));

// Loopback http, any https, or an app's own scheme; never javascript:, data: and the like.
function okRedirect(u) {
  let url; try { url = new URL(u); } catch { return false; }
  if (url.hash) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !["javascript:", "data:", "file:", "vbscript:", "blob:"].includes(url.protocol);
}
// A registered loopback redirect matches the same one on any port (RFC 8252 7.3):
// native clients like Claude Code listen on whatever port is free.
function redirectMatches(registered, given) {
  if (registered === given) return true;
  let a, b; try { a = new URL(registered); b = new URL(given); } catch { return false; }
  const loop = (u) => u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  return loop(a) && loop(b) && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}
function withParams(u, params) {
  const url = new URL(u);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, v);
  return url.toString();
}
const usedCodes = new Map(); // code id -> expiry, so a code works once
function redirect(res, location) { res.writeHead(302, { location, "cache-control": "no-store" }); res.end(); }

async function readForm(req) {
  const raw = await new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
  if (/json/.test(req.headers["content-type"] || "")) { try { return JSON.parse(raw || "{}"); } catch { return {}; } }
  return Object.fromEntries(new URLSearchParams(raw));
}

// Client ID Metadata Documents (CIMD): a client may use the https URL of a JSON
// document describing itself as its client_id, instead of registering (DCR).
// Fetched with care: public https hosts only, no redirects, small, cached.
const cimdCache = new Map(); // url -> { at, client }
const isCimdId = (id) => typeof id === "string" && /^https:\/\/[^/]+\/./.test(id) && id.length <= 2000;
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::1" || v === "::" || /^(fc|fd|fe8|fe9|fea|feb)/.test(v);
}
async function cimdClient(id) {
  const hit = cimdCache.get(id);
  if (hit && Date.now() - hit.at < 3600_000) return hit.client;
  let url; try { url = new URL(id); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || net.isIP(url.hostname.replace(/^\[|\]$/g, ""))) return null;
  try {
    const addrs = await dns.lookup(url.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => privateIp(a.address))) return null;
    const r = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(5000), headers: { accept: "application/json" } });
    if (!r.ok) return null;
    const raw = await r.text();
    if (raw.length > 20_000) return null;
    const doc = JSON.parse(raw);
    const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris.map(String) : [];
    if (doc.client_id !== id || !uris.length || uris.length > 10 || !uris.every(okRedirect)) return null;
    const client = { name: String(doc.client_name || url.hostname).slice(0, 80), uris };
    cimdCache.set(id, { at: Date.now(), client });
    if (cimdCache.size > 500) cimdCache.delete(cimdCache.keys().next().value);
    return client;
  } catch { return null; }
}

const oauthMeta = () => ({
  issuer: PUBLIC_BASE,
  authorization_endpoint: `${PUBLIC_BASE}/oauth/authorize`,
  token_endpoint: `${PUBLIC_BASE}/oauth/token`,
  registration_endpoint: `${PUBLIC_BASE}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none"],
  scopes_supported: ["mcp"],
  client_id_metadata_document_supported: true,
});

function issueTokens(sub, name, cid) {
  return {
    access_token: signTok(GW_KEY, { typ: "at", exp: nowS() + ACCESS_TTL, sub, name, aud: RESOURCE }),
    token_type: "Bearer", expires_in: ACCESS_TTL, scope: "mcp",
    refresh_token: signTok(GW_KEY, { typ: "rt", exp: nowS() + REFRESH_TTL, sub, name, cid, jti: b64u(crypto.randomBytes(9)) }),
  };
}

// Returns [status, body] for JSON endpoints, or null once it has answered (redirects).
async function oauth(req, res, parts, url) {
  const route = `${req.method} ${parts.join("/")}`;
  if (route === "GET .well-known/oauth-protected-resource" || route === "GET .well-known/oauth-protected-resource/mcp") {
    return [200, { resource: RESOURCE, authorization_servers: [PUBLIC_BASE], scopes_supported: ["mcp"], bearer_methods_supported: ["header"] }];
  }
  if (route === "GET .well-known/oauth-authorization-server" || route === "GET .well-known/oauth-authorization-server/mcp") return [200, oauthMeta()];

  if (route === "POST oauth/register") {
    const b = await readForm(req);
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every(okRedirect)) {
      return [400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be https, loopback http, or an app scheme" }];
    }
    const name = String(b.client_name || "An MCP client").slice(0, 80);
    const client_id = signTok(GW_KEY, { typ: "client", exp: nowS() + 10 * 365 * 86400, name, uris });
    return [201, {
      client_id, client_name: name, redirect_uris: uris, client_id_issued_at: nowS(),
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    }];
  }

  if (route === "GET oauth/authorize") {
    const q = url.searchParams;
    const cid = q.get("client_id");
    const client = isCimdId(cid) ? await cimdClient(cid) : verifyTok(GW_KEY, cid, "client");
    if (!client) return [400, "Unknown client. Remove the connector and add it again."];
    const redirectUri = q.get("redirect_uri") || (client.uris.length === 1 ? client.uris[0] : "");
    if (!client.uris.some((u) => redirectMatches(u, redirectUri))) return [400, "That redirect_uri isn't registered for this client."];
    const back = (params) => redirect(res, withParams(redirectUri, { ...params, state: q.get("state"), iss: PUBLIC_BASE }));
    if (q.get("response_type") !== "code") return back({ error: "unsupported_response_type" }), null;
    if (q.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(q.get("code_challenge") || "")) {
      return back({ error: "invalid_request", error_description: "PKCE with S256 is required" }), null;
    }
    const resource = q.get("resource");
    if (resource && resource.replace(/\/$/, "") !== RESOURCE) return back({ error: "invalid_target" }), null;
    const pending = signTok(HANDOFF_SECRET, {
      typ: "pending", exp: nowS() + 600, clientName: client.name, redirectUri,
      cid: sha(q.get("client_id")), challenge: q.get("code_challenge"), clientState: q.get("state"),
    });
    redirect(res, withParams(MCP_AUTH_URL, { state: pending }));
    return null;
  }

  if (route === "GET oauth/callback") {
    const q = url.searchParams;
    const p = verifyTok(HANDOFF_SECRET, q.get("state"), "pending");
    if (!p) return [400, "This sign-in took too long or was already used. Go back to your app and connect again."];
    const back = (params) => redirect(res, withParams(p.redirectUri, { ...params, state: p.clientState, iss: PUBLIC_BASE }));
    if (q.get("error")) return back({ error: "access_denied" }), null;
    const who = verifyTok(HANDOFF_SECRET, q.get("assertion"), "assertion");
    if (!who) return back({ error: "access_denied", error_description: "sign-in failed" }), null;
    if (!allowed(who.email)) {
      console.log(`[gateway] oauth: ${who.email} is not on the allowlist`);
      return back({ error: "access_denied", error_description: "this account doesn't have access to the hosted bot yet" }), null;
    }
    const code = signTok(GW_KEY, {
      typ: "code", exp: nowS() + 120, jti: b64u(crypto.randomBytes(9)),
      sub: who.email.toLowerCase(), name: who.name, cid: p.cid, redirectUri: p.redirectUri, challenge: p.challenge,
    });
    console.log(`[gateway] oauth: code issued for ${who.email}`);
    back({ code });
    return null;
  }

  if (route === "POST oauth/token") {
    const b = await readForm(req);
    const bad = (error, error_description) => [400, { error, ...(error_description ? { error_description } : {}) }];
    if (b.grant_type === "authorization_code") {
      const c = verifyTok(GW_KEY, b.code, "code");
      if (!c || usedCodes.has(c.jti)) return bad("invalid_grant", "code is invalid, expired or already used");
      if (b.client_id && sha(b.client_id) !== c.cid) return bad("invalid_grant", "code was issued to another client");
      if (b.redirect_uri && b.redirect_uri !== c.redirectUri) return bad("invalid_grant", "redirect_uri mismatch");
      if (!b.code_verifier || sha(String(b.code_verifier)) !== c.challenge) return bad("invalid_grant", "PKCE check failed");
      usedCodes.set(c.jti, c.exp);
      for (const [k, exp] of usedCodes) if (exp < nowS()) usedCodes.delete(k);
      if (!allowed(c.sub)) return bad("invalid_grant", "no access");
      console.log(`[gateway] oauth: tokens issued for ${c.sub}`);
      return [200, issueTokens(c.sub, c.name, c.cid)];
    }
    if (b.grant_type === "refresh_token") {
      const r = verifyTok(GW_KEY, b.refresh_token, "rt");
      if (!r) return bad("invalid_grant", "refresh token is invalid or expired");
      if (b.client_id && sha(b.client_id) !== r.cid) return bad("invalid_grant");
      if (!allowed(r.sub)) return bad("invalid_grant", "no access");
      return [200, issueTokens(r.sub, r.name, r.cid)];
    }
    return bad("unsupported_grant_type");
  }
  return undefined; // not an OAuth route
}

// Meet rooms for start_call come from the website (it holds the Google service
// account): one signed request, valid for a minute.
const WEBSITE_API = MCP_AUTH_URL ? new URL(MCP_AUTH_URL).origin : "";
async function meetRequest(fields) {
  if (!OAUTH_ON) throw new Error("not configured");
  const request = signTok(HANDOFF_SECRET, { typ: "meet-request", exp: nowS() + 60, ...fields });
  const r = await fetch(`${WEBSITE_API}/api/mcp/meet`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ request }), signal: AbortSignal.timeout(30_000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `website said ${r.status}`);
  return j;
}

// One gateway session per signed-in user, made on first use.
const userSessions = new Map(); // email -> session
function sessionForUser(email) {
  let s = userSessions.get(email);
  if (!s || s.state === "ended") {
    s = makeSession({ hours: Infinity, label: `mcp ${email}`, minutes: MCP_CALL_MINUTES, speechBudget: onTeam(email) ? 200_000 : 30_000 });
    s.userEmail = email;
    userSessions.set(email, s);
  }
  return s;
}

// --- server -----------------------------------------------------------------
if (DEMO_TOKEN) makeSession({ token: DEMO_TOKEN, hours: Infinity, label: "standing (DEMO_TOKEN)" });
// Standing MCP users until there's real sign-in: MCP_TOKENS="Stan:<token>,Seth:<token>".
for (const entry of (env.MCP_TOKENS || "").split(",").map((x) => x.trim()).filter(Boolean)) {
  const [label, token] = entry.split(":");
  if (!token || token.length < 16) { console.error(`[gateway] MCP_TOKENS entry for ${label} is too short, skipped`); continue; }
  makeSession({ token, hours: Infinity, label: `mcp ${label}`, minutes: MCP_CALL_MINUTES, speechBudget: 200_000 });
}

// Sessions don't survive a restart, so a bot left in a call is an orphan: send it home.
for (const bot of bots) {
  const st = await callStatus(bot);
  if (st && st !== "idle") {
    console.log(`[gateway] bot ${bot.name} was ${st} at startup, leaving`);
    await tool(bot, "leave_call").catch(() => {});
  }
}

http.createServer(async (req, res) => {
  const t0 = Date.now();
  const parts = new URL(req.url, "http://x").pathname.split("/").filter(Boolean);
  let status = 404, body = "Not found.", what = parts[0] || "/";
  try {
    if (req.method === "GET" && parts.join("/") === ".well-known/openai-apps-challenge") {
      // OpenAI's domain check (#982): the token they give us, exactly as given.
      const tok = (env.OPENAI_APPS_CHALLENGE || "").trim();
      res.writeHead(tok ? 200 : 404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(tok || "Not found.");
      console.log(`[gateway] GET openai-apps-challenge -> ${tok ? 200 : 404} in ${Date.now() - t0}ms`);
      return;
    } else if (OAUTH_ON && (parts[0] === ".well-known" || parts[0] === "oauth")) {
      what = parts.join("/");
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "authorization, content-type, mcp-protocol-version");
      if (req.method === "OPTIONS") [status, body] = [204, ""];
      else {
        const r = await oauth(req, res, parts, new URL(req.url, "http://x"));
        if (r === null) { console.log(`[gateway] ${req.method} ${what} -> ${res.statusCode} in ${Date.now() - t0}ms`); return; }
        if (r) [status, body] = r;
      }
    } else if (parts[0] === "mcp" && parts.length === 1) {
      what = "mcp (oauth)";
      const auth = String(req.headers.authorization || "");
      const at = OAUTH_ON && /^Bearer\s+/i.test(auth) ? verifyTok(GW_KEY, auth.replace(/^Bearer\s+/i, ""), "at") : null;
      if (!at || at.aud !== RESOURCE || !allowed(at.sub)) {
        res.setHeader("www-authenticate", `Bearer resource_metadata="${PRM_URL}"${auth ? ', error="invalid_token"' : ""}`);
        [status, body] = [401, { error: "unauthorized" }];
      } else if (req.method !== "POST") {
        [status, body] = [405, { error: "POST only (stateless Streamable HTTP)" }];
      } else {
        const s = sessionForUser(at.sub);
        what = `${tokenId(s.token)} mcp (${at.sub})`;
        await handleMcp(req, res, s);
        console.log(`[gateway] POST ${what} -> ${res.statusCode} in ${Date.now() - t0}ms`);
        return;
      }
    } else if (parts[0] === "mcp" && parts.length === 2) {
      const s = sessions.get(parts[1]);
      what = `${s ? tokenId(s.token) : "?"} mcp`;
      if (!s || s.state === "ended") { status = s ? 410 : 404; body = { error: s ? "session ended" : "unknown token" }; }
      else if (req.method !== "POST") { status = 405; body = { error: "POST only (stateless Streamable HTTP)" }; }
      else {
        await handleMcp(req, res, s);
        console.log(`[gateway] POST ${what} -> ${res.statusCode} in ${Date.now() - t0}ms`);
        return;
      }
    } else if (parts[0] === "s" && parts.length === 3) {
      // Looking (status, prompt) doesn't make a session for a fresh call token.
      const s = findSession(parts[1], !(req.method === "GET" && (parts[2] === "status" || parts[2] === "prompt")));
      what = `${s ? tokenId(s.token || parts[1]) : "?"} ${parts[2]}`; // SPENT has no token of its own
      if (!s) { /* 404 */ }
      else if (s.state === "ended") [status, body] = [410, statusText(s)];
      else {
        const name = parts[2], h = handlers[`${req.method} ${name}`];
        if (!h) [status, body] = [404, "Unknown endpoint. Use: GET status, GET prompt, POST join, GET listen, POST say, POST board, POST chat, POST leave."];
        else if (!rateOk(s, name, LIMITS[name])) [status, body] = [429, "Too many requests, slow down."];
        else [status, body] = await agentRequest(s, async () => h(s, req.method === "POST" ? await readJson(req) : {}, req), name !== "status" && name !== "prompt");
      }
    } else if (parts[0] === "admin") {
      const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      if (!tokenOk(auth, ADMIN_TOKEN)) [status, body] = [401, { error: "unauthorized" }];
      else { what = `admin ${parts[1] || ""}`; [status, body] = await admin(req, parts); }
    }
  } catch (e) {
    if (res.headersSent) { console.log(`[gateway] ${req.method} ${what} failed mid-reply: ${e.message}`); res.end(); return; }
    [status, body] = [500, `Gateway error: ${e.message}`];
  }
  // Never log a token: sessions show as 6-character ids.
  console.log(`[gateway] ${req.method} ${what} -> ${status} in ${Date.now() - t0}ms`);
  send(res, status, body);
}).listen(PORT, "127.0.0.1", () => console.log(`[gateway] listening on 127.0.0.1:${PORT} with ${bots.length} bot(s)` +
  (OAUTH_ON ? `, OAuth on (${ALLOWED_EMAILS.size} allowed)` : ", OAuth off")));
