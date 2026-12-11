#!/usr/bin/env node
// "Call Jimmy now" demo gateway, milestone 1 (issue #971).
//
// Exposes a handful of plain HTTP endpoints that let a visitor's OWN agent drive
// one bot in one call, and nothing else. It runs the real MCP server as a child
// (stdio) and calls a fixed allowlist of its tools, so all the conversation
// logic (transcript cursors, barge-in, formatting) is the shipped code, not a
// reimplementation. Everything the MCP server can do beyond the allowlist
// (inspect_dom, eval_share, logs, preferences, load_url, ...) is unreachable.
//
// Endpoints, all under /s/<DEMO_TOKEN>/:
//   POST join   {url}        bring the bot into a Google Meet (meet.google.com only)
//   GET  listen          wait for speech (long poll, up to ~55 s); returns text
//   POST say    {text, emoji?}
//   POST board  {markdown}   replaces the whiteboard and presents it
//   POST chat   {text}
//   POST leave
// Operator only, under /admin/<ADMIN_TOKEN>/:
//   POST join   {url}        sends the bot into a call
//
// Env:
//   DEMO_TOKEN, ADMIN_TOKEN    required, long random strings
//   VIBECONF_BASE_URL          the bot's local server, e.g. http://127.0.0.1:7870
//   VIBECONF_BOT_NAME          display name, e.g. Luna
//   MCP_DIR                    folder holding server.js and its node_modules
//   NODE_BIN                   binary that runs server.js (Electron with
//                              ELECTRON_RUN_AS_NODE=1 works); default: this node
//   PORT                       default 8787, bound to 127.0.0.1 only (a tunnel
//                              in front makes it public)

import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import os from "node:os";
import { readFileSync } from "node:fs";

const env = process.env;
const DEMO_TOKEN = env.DEMO_TOKEN || "";
const ADMIN_TOKEN = env.ADMIN_TOKEN || "";
if (DEMO_TOKEN.length < 16 || ADMIN_TOKEN.length < 16) {
  console.error("DEMO_TOKEN and ADMIN_TOKEN must be set (16+ chars).");
  process.exit(1);
}
const MCP_DIR = env.MCP_DIR || path.resolve(new URL(".", import.meta.url).pathname, "../../mcp-server");
const PORT = Number(env.PORT || 8787);

const MAX_BODY = 64 * 1024;
const MAX_SAY = 600;      // characters per say
const MAX_CHAT = 500;
const SPEECH_BUDGET = 6000; // characters spoken per session (demo cap)

const sdk = (p) => import(pathToFileURL(path.join(MCP_DIR, "node_modules/@modelcontextprotocol/sdk/dist/esm", p)).href);
const { Client } = await sdk("client/index.js");
const { StdioClientTransport } = await sdk("client/stdio.js");

const client = new Client({ name: "vibeconf-demo-gateway", version: "0.1.0" });
await client.connect(new StdioClientTransport({
  command: env.NODE_BIN || process.execPath,
  args: [path.join(MCP_DIR, "server.js")],
  env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
  stderr: "inherit",
}));
console.log("[gateway] MCP server connected");

async function tool(name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 90_000 });
  const text = (res.content || []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { ok: !res.isError, text };
}

// --- state for limits -------------------------------------------------------
let spoken = 0;
let shared = false;
let listening = false;
const hits = new Map(); // endpoint -> timestamps in the last minute
function rateOk(key, perMin) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < 60_000);
  if (arr.length >= perMin) return false;
  arr.push(now); hits.set(key, arr); return true;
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

function send(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text.endsWith("\n") ? text : text + "\n");
}

// The supervisor lists every bot with its callStatus; find ours by port.
const SUPERVISOR = env.VIBECONF_SUPERVISOR_URL || "http://127.0.0.1:7864";
const BOT_PORT = Number(new URL(env.VIBECONF_BASE_URL || "http://127.0.0.1:7865").port);
async function callStatus() {
  try {
    const r = await fetch(`${SUPERVISOR}/api/instances`, { signal: AbortSignal.timeout(3000) });
    const j = await r.json();
    return (j.instances || []).find((i) => i.port === BOT_PORT)?.callStatus || null;
  } catch { return null; }
}
async function waitForCallStatus(wanted, ms) {
  const end = Date.now() + ms;
  let s = null;
  while (Date.now() < end) {
    s = await callStatus();
    if (wanted.includes(s)) return s;
    if (s === "idle" && Date.now() > end - ms + 8000) return s; // the join gave up (ignore the first seconds, before it starts)
    await new Promise((r) => setTimeout(r, 1500));
  }
  return s;
}

// captionsOn is reported by the room's sync endpoint (not the no-room one),
// which needs the bot's local API token.
function localToken() {
  try {
    return readFileSync(path.join(os.homedir(), ".vibeconferencing", "local-tokens", `${BOT_PORT}.token`), "utf8").trim();
  } catch { return ""; }
}
async function waitForCaptions(roomId, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(`${env.VIBECONF_BASE_URL}/api/sync/${roomId}`, {
        headers: { Authorization: `Bearer ${localToken()}` },
        signal: AbortSignal.timeout(3000),
      });
      const j = await r.json();
      if (j?.status?.captionsOn === true) return true;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

const MEET_URL = /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(\?[^\s]*)?$/;

const handlers = {
  async "POST join"(b) {
    const url = String(b.url || "").trim();
    if (!MEET_URL.test(url)) return [400, 'Send {"url": "https://meet.google.com/abc-defg-hij"}. Only Google Meet links are accepted in this demo.'];
    spoken = 0; shared = false;
    const r = await tool("join_call", { room_id: url });
    if (!r.ok) return [502, r.text];
    // Wait until the bot is really in the call, so the agent's next step (the
    // hello) lands. Agents tend to skip straight to listen otherwise.
    const status = await waitForCallStatus(["in-call"], 75_000);
    if (status === "in-call") {
      // In the call isn't the same as hearing it: wait for captions too, or the
      // visitor's first words land before the bot can hear them.
      const hearing = await waitForCaptions(url.match(/[a-z]{3}-[a-z]{4}-[a-z]{3}/)[0], 30_000);
      return [200, hearing
        ? "You're in the call now and can hear it. Say a short hello (POST say), then start the listen loop."
        : "You're in the call now, but hearing may take a few more seconds. Say a short hello (POST say), then start the listen loop."];
    }
    return [504, `The bot hasn't got into the call yet (status: ${status || "unknown"}). ` +
      "Call listen to keep waiting, or try join again in a minute."];
  },
  async "GET listen"() {
    if (listening) return [409, "Already listening: wait for the previous listen to return, then call it again."];
    listening = true;
    try { const r = await tool("wait_for_speech"); return [r.ok ? 200 : 502, r.text]; }
    finally { listening = false; }
  },
  async "POST say"(b) {
    const text = String(b.text || "").trim();
    if (!text) return [400, 'Send {"text": "..."}'];
    if (text.length > MAX_SAY) return [413, `Keep each say under ${MAX_SAY} characters.`];
    if (spoken + text.length > SPEECH_BUDGET) return [429, "This demo session's speech budget is used up. Say goodbye in chat and leave."];
    spoken += text.length;
    const args = { text };
    if (b.emoji) args.emoji = String(b.emoji).slice(0, 8);
    const r = await tool("speak", args);
    return [r.ok ? 200 : 502, r.text];
  },
  async "POST board"(b) {
    const md = String(b.markdown ?? b.content ?? "");
    if (!md.trim()) return [400, 'Send {"markdown": "..."}'];
    const r = await tool("update_whiteboard", { content: md });
    if (r.ok && !shared) { const s = await tool("start_share"); shared = s.ok; }
    return [r.ok ? 200 : 502, r.text];
  },
  async "POST chat"(b) {
    const text = String(b.text || "").trim();
    if (!text) return [400, 'Send {"text": "..."}'];
    const r = await tool("send_chat", { text: text.slice(0, MAX_CHAT) });
    return [r.ok ? 200 : 502, r.text];
  },
  async "POST leave"() {
    const r = await tool("leave_call");
    shared = false;
    return [r.ok ? 200 : 502, r.text];
  },
};

const LIMITS = { join: 3, listen: 30, say: 20, board: 10, chat: 10, leave: 3 };

http.createServer(async (req, res) => {
  const t0 = Date.now();
  const parts = new URL(req.url, "http://x").pathname.split("/").filter(Boolean);
  let status = 404, body = "Not found.";
  try {
    if (parts[0] === "s" && parts.length === 3 && tokenOk(parts[1], DEMO_TOKEN)) {
      const name = parts[2], h = handlers[`${req.method} ${name}`];
      if (!h) [status, body] = [404, "Unknown endpoint. Use: POST join, GET listen, POST say, POST board, POST chat, POST leave."];
      else if (!rateOk(name, LIMITS[name])) [status, body] = [429, "Too many requests, slow down."];
      else [status, body] = await h(req.method === "POST" ? await readJson(req) : {});
    } else if (parts[0] === "admin" && parts[2] === "join" && req.method === "POST" && tokenOk(parts[1], ADMIN_TOKEN)) {
      const b = await readJson(req);
      const r = await tool("join_call", { room_id: String(b.url || "") });
      spoken = 0; shared = false;
      [status, body] = [r.ok ? 200 : 502, r.text];
    }
  } catch (e) {
    [status, body] = [500, `Gateway error: ${e.message}`];
  }
  // Never log the token: log the endpoint name only.
  console.log(`[gateway] ${req.method} ${parts[0] === "s" ? parts[2] : parts[0]} -> ${status} in ${Date.now() - t0}ms`);
  send(res, status, body);
}).listen(PORT, "127.0.0.1", () => console.log(`[gateway] listening on 127.0.0.1:${PORT}`));
