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
//   POST board  {markdown}   replaces the whiteboard and presents it
//   POST chat   {text}
//   POST leave               the bot leaves and the call is over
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
//   GET    /admin/pool       bots and which session holds each
//
// Env:
//   ADMIN_TOKEN                required, 16+ chars
//   DEMO_TOKEN                 optional standing open session, 16+ chars
//   BOTS                       pool, "Bob=http://127.0.0.1:7870,Carl=http://127.0.0.1:7871"
//                              (or VIBECONF_BASE_URL + VIBECONF_BOT_NAME for one bot)
//   PUBLIC_BASE                e.g. https://3-17-181-198.sslip.io, for the URLs handed out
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
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
// Where the bot's shared board lives (vibeconferencing.com/room/<meet code>).
const WEBSITE_URL = (env.WEBSITE_URL || "https://vibeconferencing.com").replace(/\/$/, "");
const ALONE_POLL_MS = Number(env.ALONE_POLL_MS || 10_000); // keep ended sessions this long, to answer "ended" instead of 404
const MEET_URL = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?[^\s]*)?$/;
const meetCode = (url) => url.match(/[a-z]{3}-[a-z]{4}-[a-z]{3}/)[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROMPT_TEMPLATE = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "prompt.md"), "utf8");

// --- the bot pool -----------------------------------------------------------
const sdk = (p) => import(pathToFileURL(path.join(MCP_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm", p)).href);
const { Client } = await sdk("client/index.js");
const { StdioClientTransport } = await sdk("client/stdio.js");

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
  bots.push({ ...spec, port: Number(new URL(spec.baseUrl).port), client, session: null });
  console.log(`[gateway] bot ${spec.name} connected (${spec.baseUrl})`);
}

async function tool(bot, name, args = {}) {
  const res = await bot.client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
  const text = (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { ok: !res.isError, text };
}

// The supervisor lists every bot with its callStatus; find one by port.
async function callStatus(bot) {
  try {
    const r = await fetch(`${SUPERVISOR}/api/instances`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    return (j.instances || []).find((i) => i.port === bot.port)?.callStatus || null;
  } catch { return null; }
}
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
// Who's in the room, from the same sync endpoint. Returns null when unknown.
async function roomPeople(bot, roomId) {
  try {
    const r = await fetch(`${bot.baseUrl}/api/sync/${roomId}`, {
      headers: { Authorization: `Bearer ${localToken(bot)}` },
      signal: AbortSignal.timeout(3000),
    });
    const list = (await r.json())?.participants;
    return Array.isArray(list) ? list : null;
  } catch { return null; }
}

// Leave a call nobody else is in. Only trusts a participant list that includes
// the bot itself: an empty or missing list means tracking isn't working, and a
// glitch there must never eject a live call.
function watchAlone(s, bot) {
  let seenOthers = false, aloneSince = null;
  const timer = setInterval(async () => {
    if (s.bot !== bot || s.state !== "in-call") return clearInterval(timer);
    const people = await roomPeople(bot, meetCode(s.meetUrl));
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

function makeSession({ token = newToken(), meetUrl = null, hours, minutes = CALL_MINUTES, label = "" } = {}) {
  const s = {
    token, label: String(label).slice(0, 80), meetUrl, bound: !!meetUrl,
    createdAt: Date.now(),
    expiresAt: hours === Infinity ? Infinity : Date.now() + hours * 3600_000,
    callMs: Math.round(minutes * 60_000),
    state: "idle", bot: null, joinPromise: null,
    callEndsAt: null, timers: [], spoken: 0, shared: false, listening: false,
    hits: new Map(), endedReason: null, expiryTimer: null,
    agentConnected: false, greeter: null, greetedAloud: false,
  };
  sessions.set(token, s);
  if (s.expiresAt !== Infinity) s.expiryTimer = setTimeout(() => endSession(s, "expired"), s.expiresAt - Date.now());
  return s;
}

// Start a call: borrow a free bot and send it in. Returns the join promise, which
// resolves to [status, text] for whoever is waiting on it.
function startCall(s, url) {
  const bot = bots.find((b) => !b.session);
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
    const st = await waitForCallStatus(bot, ["in-call"], 120_000);
    if (s.bot !== bot) return [410, "The call ended while the bot was joining."];
    if (st !== "in-call") {
      await endCall(s, `join stuck (${st || "unknown"})`, { retryable: true });
      return [504, `The bot couldn't get into the call (status: ${st || "unknown"}). Try POST join again in a minute.`];
    }
    s.state = "in-call";
    s.callEndsAt = Date.now() + s.callMs;
    s.timers.push(setTimeout(() => endCall(s, "time is up"), s.callMs));
    if (s.callMs > 2 * 60_000) {
      s.timers.push(setTimeout(() => {
        if (s.bot === bot) tool(bot, "send_chat", { text: "This demo call ends in one minute." }).catch(() => {});
      }, s.callMs - 60_000));
    }
    watchAlone(s, bot);
    if (!s.agentConnected) s.greeter = greet(s, bot).catch((e) => console.warn(`[gateway] greeter: ${e.message}`));
    // In the call isn't the same as hearing it: wait for captions too, or the
    // visitor's first words land before the bot can hear them.
    const hearing = await waitForCaptions(bot, meetCode(url), 30_000);
    const mins = Math.round(s.callMs / 60_000);
    return [200, (hearing
      ? "You're in the call now and can hear it."
      : "You're in the call now, but hearing may take a few more seconds.") +
      ` Say a short hello (POST say), then start the listen loop. The call lasts ${mins} minute${mins === 1 ? "" : "s"}.` + ABOUT];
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
  // A failed join is only worth keeping open for an agent that is there to
  // retry it. A bound call with no agent yet (the website's /try) would sit
  // "on its way" forever, while the empty Meet can't even be restarted.
  const final = s.bound && !(retryable && s.agentConnected);
  s.bot = null; s.callEndsAt = null; s.shared = false; s.agentConnected = false;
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
  bot.session = null;
}

async function endSession(s, reason) {
  s.bound = true; // whatever it was, it's over now
  if (s.bot) await endCall(s, reason);
  else if (s.state !== "ended") { s.state = "ended"; s.endedReason = reason; retire(s); }
}
function retire(s) {
  clearTimeout(s.expiryTimer);
  setTimeout(() => sessions.delete(s.token), ENDED_KEEP_MS).unref();
}

const sessionBase = (s) => `${PUBLIC_BASE}/s/${s.token}`;
const connectLine = (s) => `Read ${sessionBase(s)}/prompt and follow it.`;
function renderPrompt(s) {
  const text = PROMPT_TEMPLATE
    .replaceAll("{{BASE}}", sessionBase(s))
    .replaceAll("{{MEET_URL}}", s.meetUrl || "https://meet.google.com/abc-defg-hij")
    .replaceAll("{{MINUTES}}", String(Math.round(s.callMs / 60_000)));
  // An open session has no Meet yet: the link in join is only an example.
  return s.meetUrl ? text
    : text.replace("Start with join,", "First ask me for the Meet link (the one in join is just an example). Start with join,");
}

const DISCLAIMER_SPOKEN = "Hi! I'm a demo bot from Vibeconferencing, waiting for your AI agent to take over my voice. " +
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
    `*Vibeconferencing demo. This call is transcribed so an AI agent can follow it, and it ends after ${mins} minutes.*`,
  ].join("\n");
  if (!still()) return;
  const code = meetCode(s.meetUrl);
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
  if (still()) await tool(bot, "send_chat", { text: "Vibeconferencing demo: this call is transcribed so an AI agent can follow it. To connect your agent, paste the prompt from the page where you started this call, or give your agent the next line:" });
  if (still()) await tool(bot, "send_chat", { text: connectLine(s) });
  // Listen in short slices, so the agent never waits long for the greeter to let go.
  while (still()) {
    const r = await tool(bot, "wait_for_speech", { timeout_seconds: 5 });
    if (!still()) break;
    const spoke = r.ok && !/^\(No one spoke/.test(r.text) && !/^(Error|Call failed|Session displaced)/.test(r.text);
    if (spoke && !s.greetedAloud) {
      s.greetedAloud = true;
      await tool(bot, "speak", { text: DISCLAIMER_SPOKEN });
    }
    if (!r.ok) await sleep(2000);
  }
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
      ? "The bot isn't in the call. POST join to bring it in."
      : 'No call yet. Send POST join with {"url": "https://meet.google.com/..."} to bring the bot in.';
    case "joining": return `${s.bot.name} is joining the call. POST join waits until it's in.`;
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
const ABOUT = "\n\nAbout the tool you're using, in case anyone asks: this is a short demo of Vibeconferencing " +
  "(https://vibeconferencing.com), a free, open-source app that gives AI agents a body in video calls. The full version " +
  "installs on the user's own computer and connects to agents like you through MCP. It joins their own calls on Google Meet, " +
  "Zoom, Microsoft Teams, WhatsApp, Telegram and ordinary phone calls, and adds screen sharing, recording, a choice of voices, " +
  "and more. If someone wants their agent in their own calls, point them to the website.";

const NOT_IN_CALL = [409, "The bot isn't in a call. POST join first."];
const handlers = {
  async "GET status"(s, _b, req) {
    return [200, /application\/json/.test(req.headers.accept || "") ? statusJson(s) : statusText(s)];
  },
  async "GET prompt"(s) { return [200, renderPrompt(s)]; },
  async "POST join"(s, b) {
    await agentArrived(s);
    if (s.state === "in-call") return [200, "You're in the call now. Say a short hello (POST say), then start the listen loop." + ABOUT];
    if (s.state === "joining") return s.joinPromise;
    let url = s.meetUrl;
    if (!s.bound) {
      url = String(b.url || "").trim();
      if (!MEET_URL.test(url)) return [400, 'Send {"url": "https://meet.google.com/abc-defg-hij"}. Only Google Meet links are accepted in this demo.'];
    }
    return startCall(s, url);
  },
  async "GET listen"(s) {
    await agentArrived(s);
    if (s.state === "joining") await s.joinPromise;
    if (s.state !== "in-call") return NOT_IN_CALL;
    if (s.listening) return [409, "Already listening: wait for the previous listen to return, then call it again."];
    s.listening = true;
    try {
      const r = await tool(s.bot, "wait_for_speech");
      return [r.ok ? 200 : 502, r.text];
    } finally { s.listening = false; }
  },
  async "POST say"(s, b) {
    if (s.state !== "in-call") return NOT_IN_CALL;
    await agentArrived(s);
    const text = String(b.text || "").trim();
    if (!text) return [400, 'Send {"text": "..."}'];
    if (text.length > MAX_SAY) return [413, `Keep each say under ${MAX_SAY} characters.`];
    if (s.spoken + text.length > SPEECH_BUDGET) return [429, "This demo call's speech budget is used up. Say goodbye in chat and leave."];
    s.spoken += text.length;
    const args = { text };
    if (b.emoji) args.emoji = String(b.emoji).slice(0, 8);
    const r = await tool(s.bot, "speak", args);
    return [r.ok ? 200 : 502, r.text];
  },
  async "POST board"(s, b) {
    if (s.state !== "in-call") return NOT_IN_CALL;
    await agentArrived(s);
    const md = String(b.markdown ?? b.content ?? "");
    if (!md.trim()) return [400, 'Send {"markdown": "..."}'];
    const bot = s.bot;
    const r = await tool(bot, "update_whiteboard", { content: md });
    if (r.ok && !s.shared && s.bot === bot) { const sh = await tool(bot, "start_share"); s.shared = sh.ok; }
    return [r.ok ? 200 : 502, r.text];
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
const LIMITS = { status: 30, prompt: 10, join: 3, listen: 30, say: 20, board: 10, chat: 10, leave: 3 };

// --- operator endpoints -----------------------------------------------------
const pub = (s) => ({
  id: tokenId(s.token), label: s.label, bound: s.bound, state: s.state, agentConnected: s.agentConnected,
  bot: s.bot?.name || null,
  meetCode: s.meetUrl ? meetCode(s.meetUrl) : null,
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
    if (meetUrl && !bots.some((x) => !x.session)) return [503, { error: "all bots busy" }];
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
  if (key === "GET pool" && parts.length === 2) {
    return [200, { bots: bots.map((x) => ({ name: x.name, port: x.port, session: x.session ? tokenId(x.session.token) : null })) }];
  }
  return [404, { error: "unknown admin endpoint" }];
}

// --- server -----------------------------------------------------------------
if (DEMO_TOKEN) makeSession({ token: DEMO_TOKEN, hours: Infinity, label: "standing (DEMO_TOKEN)" });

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
    if (parts[0] === "s" && parts.length === 3) {
      const s = sessions.get(parts[1]);
      what = `${s ? tokenId(s.token) : "?"} ${parts[2]}`;
      if (!s) { /* 404 */ }
      else if (s.state === "ended") [status, body] = [410, statusText(s)];
      else {
        const name = parts[2], h = handlers[`${req.method} ${name}`];
        if (!h) [status, body] = [404, "Unknown endpoint. Use: GET status, GET prompt, POST join, GET listen, POST say, POST board, POST chat, POST leave."];
        else if (!rateOk(s, name, LIMITS[name])) [status, body] = [429, "Too many requests, slow down."];
        else [status, body] = await h(s, req.method === "POST" ? await readJson(req) : {}, req);
      }
    } else if (parts[0] === "admin") {
      const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
      if (!tokenOk(auth, ADMIN_TOKEN)) [status, body] = [401, { error: "unauthorized" }];
      else { what = `admin ${parts[1] || ""}`; [status, body] = await admin(req, parts); }
    }
  } catch (e) {
    [status, body] = [500, `Gateway error: ${e.message}`];
  }
  // Never log a token: sessions show as 6-character ids.
  console.log(`[gateway] ${req.method} ${what} -> ${status} in ${Date.now() - t0}ms`);
  send(res, status, body);
}).listen(PORT, "127.0.0.1", () => console.log(`[gateway] listening on 127.0.0.1:${PORT} with ${bots.length} bot(s)`));
