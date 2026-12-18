# Quickstart: your first call

You'll press one button in the app and be in a Google Meet with a bot you can talk to. Or, if you already have a call open, you'll run `/join-call` in Claude Code and the bot will join that one.

Prereqs: you've [installed](install.md) the app and opened it once, and restarted Claude Code at least once after that. Signing in to openmeetings.ai is optional (it gives the bot a natural voice and a sharable whiteboard).

## The quick path: one button

1. Open **Open Meetings**. The window shows your bot.
2. Press **Call *name* now**. The app creates a Google Meet, opens it in your browser, sends the bot in, and starts a Claude Code session for it in a terminal.
3. Admit the bot if Meet asks, then just talk.

## Joining a call you already have

### 1. Open your call

Any Google Meet works: a personal room, a calendar event, an instant meeting. Open it in your browser like normal. The bot joins as a guest.

> **Tip:** this walkthrough uses Google Meet. The same steps work for Zoom, Microsoft Teams and Slack huddles (pass the link instead of a Meet code), and the bot can answer Telegram, WhatsApp and phone calls. See [the platform notes](api/platforms.md) for what each platform supports.

### 2. Make sure the app is running

Open it from Applications (or `pnpm dev` from source).

### 3. In Claude Code, run `/join-call`

```
/join-call
```

The skill:
- Finds the call you have open. On macOS, with Browser Automation allowed, it reads the link from Chrome, Brave or Safari; otherwise it asks you for the link.
- Reads your project's `CLAUDE.md` for a bot persona or character name (falls back to the bot's name in the app).
- Calls `join_call` on the MCP server.
- Starts listening.

Other agents do the same in plain language: *"join the Meet I have open"*. You can also paste the link into the app and press **Add *name* to call**.

### 4. Let the bot in

Meet shows "X wants to join". Click **Admit**. (If Meet shows a *"review potential risks"* prompt with only a **Deny** button, Admit is in that prompt's ⋮ menu.) The bot shows up as a participant with its name and avatar on the tile.

If captions aren't already on, the bot turns them on (it reads captions to "hear" you).

### 5. Talk to it

Just talk. After a brief pause, the bot answers out loud, like any other participant. If you don't want it to speak aloud (a shared room, say), ask it to "go silent" and subtitles appear on its avatar instead.

To end the call: tell the bot ("we're done"), or press **Leave call** in the app.

## What just happened under the hood

```
You ─── speak in Meet ──→ Meet captions ──→ the app's page script ──→ local server
                                                                           │
                                                                           ↓
                                                wait_for_speech long-poll resolves
                                                                           │
                                                                           ↓
           Claude Code's agent ←──── MCP stdio ─── mcp-server/server.js ───┘
                           │
                           ↓
                       speak("…") ─── MCP ─── local server ─── TTS ──→ virtual mic ──→ Meet audio
```

The agent never sees Meet directly. It reads transcripts and writes speech through the local server, which manages the virtual camera, the virtual mic, and the call's page.

## Useful first commands

Once the bot is in the call, say any of these out loud:

| Want to… | Ask the bot |
|---|---|
| See the whiteboard | "Look at the whiteboard" (calls `get_room_info`) |
| Draft something visually | "Write a list of X on the whiteboard" (calls `update_whiteboard`) |
| Change the voice | "Change your voice" (calls `set_voice`), or the gear on the bot in the app |
| Change its face | "Set your idle emoji to 🤔" (calls `set_avatar_emoji`) |
| Make the bot stop speaking aloud | "Go silent" (calls `set_mode`) |

## Common first-call gotchas

| Symptom | What it means | Fix |
|---|---|---|
| Bot sits at "Waiting to be admitted" | You haven't clicked Admit yet | Click Admit in your Meet window |
| Bot doesn't respond after you speak | Captions might not be on, or it didn't hear a full utterance | Check that Meet shows the CC button as enabled. Try speaking a full sentence. |
| Bot speaks over you | It missed that you started speaking | Pause and let it catch up |
| Audio sounds robotic | Without an account the bot uses the OS voice | Sign in to openmeetings.ai, or see [Configuring voices](../README.md#configuring-voices) |
| Others can't open the whiteboard link | The sharable whiteboard needs an account | Sign in from the app |

## Next

- Two bots in one call: **[Multi-bot setups](multi-bot.md)**
- Bot modes (active, passive, silent), states (yielding, thinking), avatar tuning: [modes-and-states.md](modes-and-states.md)
- Full list of MCP tools: [mcp-tools.md](mcp-tools.md)
- The HTTP API under the tools: [api/README.md](api/README.md)
