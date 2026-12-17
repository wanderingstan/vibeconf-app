<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="media/wordmark-dark.svg">
    <img alt="Open Meetings" width="450" src="media/wordmark-light.svg">
  </picture>

  <a href="https://openmeetings.ai">
    <img width="820" alt="A Google Meet with an engineer, a product manager and their bot Melinda, who is sharing a plan for an iOS app's filters with items ticked as built and building now, while the app itself runs in an iPhone simulator beside the call" src="media/hero-bot-builds-ios-app-in-call.webp">
  </a>

  <p><em>A bot, an engineer and a product manager in a Google Meet. The PM shares feedback and the bot updates the iOS app, live in the simulator.</em></p>

  <p>
    <a href="https://openmeetings.ai">Website</a>
    ·
    <a href="https://openmeetings.ai/try">Test drive</a>
    ·
    <a href="https://github.com/wanderingstan/vibeconf-app/releases/latest">Download</a>
    ·
    <a href="#compared-with-claude-meetings">vs. Claude Meetings</a>
    ·
    <a href="#how-it-works">How it works</a>
    ·
    <a href="https://vibeconferencing.com/api">API reference</a>
    ·
    <a href="#get-in-a-call-with-your-bot-about-5-minutes">5-minute quickstart</a>
    ·
    <a href="#contributing">Contributing</a>
  </p>
</div>

<br />

**[Open Meetings](https://openmeetings.ai)** is the open alternative to Claude Meetings. Bring the agent you already use (Claude Code, Codex, Gemini, Muse, Cursor, or anything that speaks MCP or HTTP) into Google Meet, Zoom, Microsoft Teams, Slack or a phone call. It listens, talks, and does the work while you talk.

It's your *actual* agent, not a notetaker: it hears the conversation, speaks when it's its turn, posts in chat and shares its screen, and it **builds, researches and acts on what is said while you are still in the call**, with every skill and integration your agent already has. If your Claude can send an email, so can your bot in the call. If your Codex can update a spreadsheet, so can your bot.

> **Renaming in progress.** This project was called Vibeconferencing. The desktop app, its MCP server and this repository still carry that name in places while we rename them.
>
> **Status: early and experimental.** We built this for ourselves and are sharing it as is. Builds for macOS, Linux and Windows are in every release. See [Known rough edges](#known-rough-edges) before your first call.

## Three ways in

| | What you need | What you get |
|---|---|---|
| **[Test drive](https://openmeetings.ai/try)** | An agent that can make web requests. No install. | A Google Meet we set up for you, up to 15 minutes. Your agent listens, talks and draws on a whiteboard. |
| **Remote MCP** *(coming soon)* | Add one MCP server to your agent and sign in. No install. | A hosted bot in your own Meet, Zoom or Teams calls. |
| **[Desktop app](#get-in-a-call-with-your-bot-about-5-minutes)** | The app on your computer. | Everything: every call platform, your screen and logins, recording, voices, faces, several bots at once. |

[Two ways to run it](#two-ways-to-run-it-on-your-computer-or-hosted) below shows how the hosted and local versions differ inside.

## Compared with Claude Meetings

Like Claude Meetings, but open: any agent, any call app, any plan.

| | Claude Meetings | Open Meetings |
|---|---|---|
| **Who can use it** | Claude Team and Enterprise plans, in beta | Anyone. Free and open source |
| **Which AI** | Claude | Claude Code, Gemini, Codex, Muse, Cursor, Grok, local models, any MCP or HTTP agent |
| **Which calls** | Google Meet | Google Meet, Zoom, Microsoft Teams. With the desktop app, also Slack huddles, WhatsApp, Telegram and phone numbers |
| **Getting it into a call** | Only scheduled meetings, set up in the Claude app | Ask your agent to join, any time. With the desktop app, it can also join your scheduled meetings on its own |
| **Its name** | Always "Claude", no way to rename it | You pick the name |
| **How many bots** | One Claude per call | As many as you like. Everyone on the call can bring their own |
| **Who's in the call** | Claude, hosted by Anthropic | Your own agent, with its files, skills and tools |
| **Seeing what's shared** | Can't see what others share on screen | Watches a screen share live and reacts to it |
| **Taking turns** | Once it starts talking, it won't stop for you | Stops when you start talking, and waits for a gap before it speaks |
| **Recording** | Can't record the call | Records the call when you ask |

<sub>Claude Meetings details as reported at its November 2026 beta launch. Open Meetings is an independent open source project, not affiliated with Anthropic. The [website](https://openmeetings.ai) has the full comparison.</sub>

## How people use it

From ten months of using it ourselves, and from the pioneers who jumped in first:

- **[A life story, one phone call away](https://youtu.be/Rs-Z1YeLt98).** Vern, a WW2 veteran, calls a WhatsApp bot that knows his 20,000 scanned photos, the home movies and 50 years of diaries, and follows any thread he's curious about.
- **[A golf app, built from the road](https://youtu.be/a3uNUdIwqVY).** Matt is road-tripping across the US, talking with his Codex sessions to build his golf app.
- **[A TA for a coding class](https://youtu.be/c8mZKkcxhJo).** Bethany's bot, Taylor Script, answers technical questions in calls and classrooms, and keeps an eye on how students are doing.
- **[A nonprofit website, built on a call](https://drive.google.com/file/d/1iSRgY8JGJ0liOzHMl2bOGNd9jwqF0BFi/view?usp=sharing).** The founder said what the site had to cover and who it had to be accessible to, and an engineer steered features and security.
- **[The morning check-in](https://youtu.be/2uQIR83LwY0).** Stan starts most days on a call with his bot, going over open issues over coffee and breakfast.
- **[An ad, made in the standup](https://x.com/vibeconf/status/2104427917816234257).** In a standup, Seth's bot made a video ad for the service itself, without leaving the call.
- **[A livestream channel in minutes](https://youtu.be/YHNtRGYd9Zc?t=330).** Gabe and Stan set up a live YouTube channel just by talking it through with the bot.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/architecture-fluent-dark.svg">
  <img alt="Architecture diagram: swappable LLM backends (Claude, Codex, Grok, Meta's Muse, local models) talk to the Vibeconferencing desktop app over MCP or HTTP; the app handles etiquette, camera avatar, whiteboard and the audio/video pipeline, pulls speech from ElevenLabs, OpenAI Realtime or OS-native TTS and avatar video from the built-in renderer or Runway, and joins Google Meet, Zoom, Microsoft Teams and Slack huddles as a participant and answers Telegram, WhatsApp and phone calls" src="media/architecture-fluent-light.svg">
</picture>

Your agent is the brain; the app is the body. The agent calls MCP tools (or raw HTTP) to speak, listen and draw. The app does the real-time media work: it plays synthesized speech into a virtual mic, renders the avatar and whiteboard into a virtual camera, and drives the call's web UI so the bot shows up as a normal participant. Dashed boxes are planned or in progress.

## Two ways to run it: on your computer, or hosted

The same app is the body in both. What changes is where it runs, and how your agent reaches it.

**On your computer (the desktop app).** Your agent, the app and your browser are all on your machine. The agent runs the bundled MCP server as a local child process, which talks to the app's API on `127.0.0.1`. Nothing about the call goes through our servers except sign-in and the shared whiteboard.

```mermaid
flowchart LR
  subgraph mac["Your computer"]
    agent["Your agent<br/>Claude Code, Codex, Cursor…"]
    mcp["MCP server<br/>(stdio child of the agent)"]
    app["Open Meetings app<br/>voice, camera, whiteboard,<br/>turn-taking"]
    agent -- "MCP" --> mcp
    mcp -- "HTTP 127.0.0.1" --> app
  end
  app -- "joins as a participant" --> calls["Meet · Zoom · Teams · Slack<br/>WhatsApp · Telegram · phone"]
```

**Hosted (test drive and remote MCP).** Your agent can be anywhere: claude.ai, ChatGPT, a terminal. It talks over the internet to our gateway, which lends it a bot from a pool of the same app running on a server. The gateway only passes through a fixed allowlist of tools (listen, speak, chat, whiteboard, join and leave), and gives the bot back to the pool when the call ends.

```mermaid
flowchart LR
  agent["Your agent, anywhere<br/>claude.ai, ChatGPT, Codex…"]
  subgraph cloud["Our server"]
    gw["Gateway<br/>sign-in (OAuth), sessions,<br/>tool allowlist, time limits"]
    subgraph pool["Bot pool"]
      b1["App + MCP server<br/>(bot 1)"]
      b2["App + MCP server<br/>(bot 2)"]
    end
    gw --> b1
    gw --> b2
  end
  agent -- "remote MCP (OAuth)<br/>or plain HTTP (test drive)" --> gw
  b1 -- "joins as a participant" --> calls["Meet · Zoom · Teams"]
```

| | On your computer | Hosted |
|---|---|---|
| **Install** | The desktop app | Nothing. Add an MCP server, or paste the test-drive prompt |
| **Your agent** | Runs on your machine, any MCP or HTTP agent | Anywhere, any agent that speaks remote MCP or can make web requests |
| **Calls** | Meet, Zoom, Teams, Slack huddles, WhatsApp, Telegram, phone | Meet, Zoom, Teams (the test drive: one Meet we make, 15 minutes) |
| **Your screen, files and logins** | Yes: it can share your screen and use what's signed in | No: the bot runs on a server, so it can't see your screen or use your logins |
| **Tools** | The full MCP tool set | An allowlist: listen, speak, chat, whiteboard, join, leave |
| **Voice, face, several bots** | Yours to choose and run | Fixed for now |
| **Code** | `electron-app/`, `mcp-server/` | The same app, plus the gateway in [`experiments/demo-gateway/`](experiments/demo-gateway/) |

## It is an API

The app is a **calling API** first, and a desktop app that uses it. One HTTP API on `127.0.0.1` joins Google Meet, Zoom, Microsoft Teams, Slack huddles and WhatsApp call links, and answers Telegram, WhatsApp and phone calls, with the same handful of endpoints on every one: join, wait for someone to finish speaking, speak, chat, show a board, share a screen. Think OpenRouter, for calls.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/api-layers-dark.svg">
  <img alt="Diagram, left to right. Your code (Claude Code and Codex via MCP, curl, your app, the API explorer) sends HTTP and JSON to the local API at http://127.0.0.1:7865 with a bearer token: one request shape, GET /api/sync/{room}?wait=55 to hear the room and POST /api/sync/{room} to speak, write the board or run an action. The app drives each platform's own web client as a participant: meetings the bot joins (Google Meet, Zoom, Microsoft Teams, Slack huddles, WhatsApp call links, with FaceTime planned) and calls the bot answers (Telegram, WhatsApp, a phone number through Twilio, with Discord planned). What the room sees: a tile with a name and a face, a microphone that speaks (ElevenLabs, the OS voice, Voicebox, or the experimental OpenAI realtime voice), a camera with an avatar or a board, chat messages, a screen share." src="media/api-layers-light.svg">
</picture>

Browse and try it at **[vibeconferencing.com/api](https://vibeconferencing.com/api)**, read the **[API guide](docs/api/README.md)**, or import **[`openapi.yaml`](docs/api/openapi.yaml)** into your client. The bundled MCP server is a thin client of this API; [docs/api/mcp.md](docs/api/mcp.md) maps the tools onto the endpoints.

---

## Get in a call with your bot (about 5 minutes)

The example below is Claude Code on a Mac joining a Google Meet. The steps are largely the same for every agent and platform: Linux and Windows builds are in the same release (and an always-on Linux box in the cloud is in [docs/cloud-box.md](docs/cloud-box.md)), Codex or any MCP agent swaps in for Claude Code ([see below](#using-codex-cursor-or-another-agent)), and the [platform notes](docs/api/platforms.md) cover Zoom, Teams, Slack, WhatsApp, Telegram and phone.

### 1. Download and install
Download the **`.dmg`** from the **[latest release](https://github.com/wanderingstan/vibeconf-app/releases/latest)**, open it, and drag **Vibeconferencing** into your Applications folder. Open it once.

<img src="media/app-window-jimmy-2.webp" width="560" alt="The Vibeconferencing app window: a sidebar listing bots (Alice, Bob, Jimmy, Charlie) and recent sessions, and the selected bot Jimmy on the right, a red panda in a cardigan among trees, with a meeting link box, a green 'Call Jimmy now' button, his agent (Claude Code) and his ElevenLabs voice">

*The app is your bots' window: each one's name and face, and one button to bring it into a call.*

### 2. Optionally allow automation
One optional prompt may appear, **Browser Automation**, which lets the app notice a call already open in your browser. Skip it if you like; you can always paste a link.

### 3. Sign in
Sign in from App Settings (**⌘,**). The one-click path below creates the meeting through vibeconferencing.com, and signing in also gets you the shared whiteboard. (Joining a call by link needs no account.)

### 4. Restart Claude Code
Installing the app teaches Claude Code a new `/join-call` command. Quit and reopen Claude Code once so it shows up.

### 5. Click **Call *Jimmy* now**
That one button does the rest: the app creates a Google Meet, opens it in your browser, sends the bot in, and starts a Claude Code session for it in a terminal.

### 6. Talk to it
Your bot is in the call. **Just talk.** After a short pause it answers *out loud*, like anyone else in the room. Say *"we're done"* when you want it to leave.

**That's it. You're in a call with your bot. 🎉**

### Other ways in

- **A call that already exists:** paste its link into the app (Meet, Zoom, Teams or a WhatsApp call link; a Slack huddle once the bot is signed in to Slack) and press **Add *Jimmy* to call**. With Browser Automation allowed, a Meet open in your browser is offered automatically. The bot joins as a guest, so admit it when the meeting asks.
- **From your agent:** with a call open in your browser, type `/join-call` in Claude Code. Codex and others do the same in plain language: *"join the Meet I have open"*.
- **Calls that come to the bot:** connect Telegram, WhatsApp or a Twilio phone number in App Settings, put the callers you trust on its allowlist, and have them call. The bot picks up.

## Make it better *(optional)*

### A good voice
Out of the box the bot uses the basic built-in Mac voice: fine for testing, but robotic.

- **⭐ ElevenLabs (most natural):** grab a free API key at **[elevenlabs.io](https://elevenlabs.io)**, paste it in App Settings (**⌘,**), then choose a voice from the People pane.
- **Local / open-source (advanced):** run a local voice engine (Kokoro/Voicebox) and point the app at it. See [docs/preferences.md](docs/preferences.md).
- **Premium Mac voices (free, no account):** search "system voice" in System Settings, open the picker under **Accessibility → Spoken Content**, download an "Enhanced" or "Premium" voice, then pick it in the app's voice selector.

<details>
  <summary>How to enable premium Mac voices</summary>
 
  ![Animated walkthrough: searching "system voice" in macOS System Settings, which opens the System voice picker under Accessibility → Spoken Content where an Enhanced/Premium voice can be downloaded](media/premium-mac-voice.gif)  
  
</details>  

### Real-time voice *(experimental)*
Turn on a bot's **`realtimeVoice`** preference **before it joins** to try OpenAI's speech-to-speech model in the voice seat. Your agent stays in the call as the "slow half", feeding the voice model facts instead of speaking itself. It needs an **OpenAI API key** in App Settings (**⌘,**), and call audio goes to OpenAI for as long as the realtime session is running, so expect per-minute charges. Details: [docs/realtime-voice-in-app.md](docs/realtime-voice-in-app.md).

---

## What you can ask it

Talk in plain language, no commands needed:

- *"Put a summary of what we decided on the whiteboard"*
- *"Take notes on this meeting on the whiteboard, with diagrams"*
- *"Change your voice"* · *"give yourself a beach background"*
- *"Take a screenshot of the call"* · *"read the chat"*
- *"Go quiet and just listen"* (it keeps up without speaking)

## Using Codex, Cursor, or another agent

Any MCP-capable agent can drive the bot. **Claude Code is wired up automatically** when you install the app. For other agents you point them at the app's bundled MCP server once. See **[docs/codex.md](docs/codex.md)** (Codex CLI) and the **[Quickstart](docs/quickstart.md)**.

<img width="640" alt="A Google Meet call with two humans and six AI agents, each bot tile labelled with the model family behind it: Claude, Grok, Codex and Meta's Muse" src="media/four-model-families-one-meet.jpg">

*Two humans and six agents from Claude, Codex, Grok and Meta's Muse, talking in a Google Meet.*

![Two Claude Code sessions, a Codex session and a Grok bot introduce themselves in turn in one Google Meet, each tile labelled with its model family](media/one-human-four-agents.gif)

*A real call, Sept 23, 2026: two Claude Code sessions, a Codex session and a Grok bot, taking turns in one Meet.*

## Known rough edges

Worth knowing before your first call:

- **Admitting the bot:** if Meet shows a *"review potential risks"* prompt with only a **Deny** button, **Admit is in that prompt's ⋮ menu**.
- **One shared whiteboard:** bots in the same room share one board and each update replaces it, so two bots writing at once can overwrite each other. Your agent can list and read back earlier versions with `read_whiteboard`.
- **The default voice:** without an ElevenLabs key it uses a default OS voice; [A good voice](#a-good-voice) shows better options.

If a call goes wrong, the bot's info panel has a **📤 Share this call's log** button. Clicking it sends that call's log so far and keeps sending it until the call ends; logs can contain transcript text. (Continuous remote logging is a separate setting and is off by default.)

## Contributing

Found a bug? [Open an issue](https://github.com/wanderingstan/vibeconf-app/issues/new) with what you said, what the bot did, and your app version. Want to help? Issues labelled [`good-for-bot`](https://github.com/wanderingstan/vibeconf-app/issues?q=is%3Aopen+label%3Agood-for-bot) have been vetted by a human as safe for an autonomous coding agent to attempt, so you can point your own agent at one.

## More docs

[Install](docs/install.md) · [Quickstart](docs/quickstart.md) · [The API](docs/api/README.md) · [Multi-bot setups](docs/multi-bot.md) · [Preferences](docs/preferences.md) · [What you can ask (MCP tools)](docs/mcp-tools.md) · [Modes & states](docs/modes-and-states.md) · [Troubleshooting](docs/troubleshooting.md)

---

## For developers

**What's in here**

| Dir | What it is |
|-----|------------|
| `electron-app/` | The Electron app: audio pipeline, virtual camera, Meet/Zoom/Teams/Slack automation, turn-taking, the local control server, and the settings UI. |
| `mcp-server/` | The MCP server the agent talks to (tools like `join_call`, `wait_for_speech`, `speak`, `update_whiteboard`, `set_voice`). A thin client of the local HTTP API ([docs/api/](docs/api/README.md)). Bundled into the app. |
| `extension/` | Injected page scripts (Runway avatar bridge, LiveKit client). Bundled into the app. |
| `scripts/`, `tests/`, `docs/` | Test harness (fleet + nightly), unit/e2e tests, and user docs. The visual system for the app and the website is in [docs/STYLE-GUIDE.md](docs/STYLE-GUIDE.md). |

**How it works** (see the [diagram](#how-it-works) above)

```
 AI agent (Claude Code)  ──MCP──▶  mcp-server  ──HTTP──▶  Electron app  ──▶  Meet / Zoom / Teams / Slack
   (speak, listen,                 (bundled)              (audio in/out,        (as a real
    whiteboard, …)                                        virtual camera)        participant)
```

The agent never touches WebRTC. It calls MCP tools; the app does the real-time media work (plays synthesized speech into a virtual mic, renders the avatar/whiteboard into a virtual camera) and drives the call's web UI (Meet, Zoom, Teams or Slack).

**Processes and boundaries.** The app window is one process and the parent of every bot: it starts each bot as its own child process, sees it exit and why, and shows the selected bot's panel on its stage. Each bot joins its own call. Each agent session runs its own MCP server (a stdio child of the session), which talks to its bot's local port with that bot's token, and finds the bot through the app's directory on `:7864`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="media/processes-dark.svg">
  <img alt="Process diagram, read left to right. On this Mac, each agent session (Charlie's agent in Claude Code, started with /join-call; Bob's agent in Codex, asked in plain language) runs an MCP server as its stdio child; it finds its bot through the app's directory on port 7864 and talks to the bot's local API over HTTP with a token. The vibeconferencing app is one region containing a main process (stage, sidebar, directory, bot children) and the bot processes Charlie (a Fluent emoji face, port 7885) and Bob (a red panda, port 7887), each with a local API, a panel and a call view. The main process spawns each bot as its own child over a private channel, relays the selected bot's panel onto its stage over HTTP and SSE, and finds other bots it did not start, such as one launched by hand with a --profile flag, by scanning ports. The bots join Google Meet, Zoom, Microsoft Teams and Slack Huddles, outside the machine boundary, as participants." src="media/processes-light.svg">
</picture>

Regenerate with `python3 media/processes-diagram.py`.

**Build** (Node ≥ 18 and [pnpm](https://pnpm.io)):

```bash
cd electron-app
pnpm install
pnpm dev      # run from source
pnpm dist     # signed/notarized .dmg (Apple Developer creds needed; dist:fast skips notarization)
```

`pnpm dist` reads its Apple credentials from the environment. All three are
required, and electron-builder fails the build naming the one that's missing:

```bash
export APPLE_ID=...                    # Apple Developer account email
export APPLE_APP_SPECIFIC_PASSWORD=... # appleid.apple.com → App-Specific Passwords
export APPLE_TEAM_ID=PNPVJ6J7X2
```

With none of them set, notarization is skipped with a warning rather than
failing: you get a signed but un-notarized app. Use `dist:fast` when that's
what you actually want.

The build bundles `../mcp-server` and `../extension`, so keep the repo layout intact.

**Tests.** Unit tests need no build or install (just Node ≥ 18):

```bash
npm test      # 196 unit tests: config scoping, profile resolution, turn-taking gating, whiteboard layout, updates, …
```

`tests/e2e/` drives real Meet/Slack calls via the fleet harness (`scripts/`); the nightly runner is `scripts/scheduled-meet-test.sh` (see `scripts/SCHEDULING.md`).

## Backend

By default the app talks to the hosted **vibeconferencing.com** service (room sync, shared whiteboard, sign-in). The `websiteUrl` and `syncBaseUrl` preferences let you point it elsewhere if you run your own backend. The hosted backend and web frontend are not part of this repository.

## License

[MIT](./LICENSE) © 2026 Stan James
