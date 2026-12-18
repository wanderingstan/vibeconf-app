# @vibeconferencing/calls

Be a participant in a call: join, speak, hear, chat and screen share in Google
Meet, Zoom, Teams, Slack huddles, WhatsApp, Telegram and phone calls (Twilio).

This is the calling layer of the Open Meetings app (formerly Vibeconferencing), extracted into a
standalone MIT library. It lives in the app's repo as a local package until its
API holds; the app (`electron-app/`) is its first user.

**Alpha.** Published to npm under the `alpha` tag. The API will change
between alphas, and a platform can break overnight when it changes its web
client; the nightly canary is how we find out.

```sh
npm install @vibeconferencing/calls@alpha playwright-core
```

## How it compares

Most ways to put a bot in a call run somewhere else: a hosted API, or a Docker
service you deploy and talk to over HTTP. This is a plain JavaScript library.
It runs in your own Node process, on your own machine, and drives a browser
with tools you already know: Playwright, or Electron for a desktop app. No
cloud account, no container, no API key for the calling layer.

| | Runs as | You need | License | Speak, chat, share | Beyond Meet, Zoom, Teams |
| --- | --- | --- | --- | --- | --- |
| **@vibeconferencing/calls** | **npm library, in your process** | **Node and Chrome** | **MIT** | **Yes¹** | **Slack huddles, WhatsApp, Telegram, phone¹** |
| Recall.ai | Hosted API | An account; bots run in their cloud | Commercial | Yes | Slack huddles, Webex |
| AgentCall | Hosted backend, MIT client | Their backend | MIT client only | Yes, aimed at coding agents | No |
| joinly | MCP server | Docker | MIT | Speak and chat, no share | No |
| Attendee | Service | Docker | Elastic 2.0 (not OSI) | Yes | No |
| Vexa | Service | Docker | Apache-2.0 open core | Mostly listen-only | No |
| Pipecat, LiveKit Agents | Frameworks | Your server | Permissive | Yes, in their own rooms | Phone, WhatsApp Business 1:1 |

¹ On the Playwright host today: Meet, Zoom, Teams and Slack, without share.
Share, WhatsApp, Telegram and phone calls run on the Electron host.

The trade: you run the browser. If you want a fleet of bots in someone else's
cloud, a hosted API is the better fit. Pipecat and LiveKit are complements
rather than rivals: they have no way into Meet, Zoom or Teams, and this can be
that way in. Survey as of 2026-10-29.

![Architecture: app, library core, hosts, page](docs/diagrams/architecture.svg)

- [docs/design.md](docs/design.md): the design draft, kept as written
  (goals, boundary, public API, hosts, platforms, plan, risks).
- [docs/status.md](docs/status.md): what was built phase by phase, where it
  departs from the design, conformance results, and what's open.

## Layout

| Folder | What's in it |
| --- | --- |
| `core/` | The `CallProvider` contract and its IPC wire (`call-provider.js`, `call-client.js`), platform detection from a join URL (`call-target.js`), the calling-app base class, call phases |
| `providers/` | One provider per platform, with its DOM selectors next to it; Zoom's and Teams' sessions (`zoom-session.js`, `teams-session.js`: the heartbeat and speaking poll that run each call); the Twilio phone page and Voice SDK |
| `inject/` | The media core that runs inside the call page (`page-inject.js`: virtual mic and camera, the `getUserMedia` / `getDisplayMedia` overrides, audio taps, recorder), and `load.js` to put it there |
| `hearing/` | Captions and speech-to-text plumbing (`caption-source.js`, speech gate) |
| `recording/` | Per-track call recording and the ffmpeg merge |
| `hosts/electron/` | The Electron host: Slack's two surfaces, the recording windows, tab sharing, browser identity |
| `hosts/playwright/` | The Playwright host: a bot from plain Node, with Playwright driving Chrome. Meet, Zoom, Teams and Slack (see below) |
| `conformance/` | The conformance suite: the same two-bot checks for every provider on every host, plus its Playwright bot and test clip |
| `docs/` | The design draft, the build status, and their diagrams |

## Rules

- **Calls and media, never agents.** No LLM, turn-taking or MCP code here; the
  app draws its avatar and voices its agent through the media core's API
  (`window.__vibeconfMedia`) as page plugins of its own.
- **Look like Chrome, never hide the bot.** A bot presents as the browser it
  runs on: Chrome. The Electron host reports Electron's Chromium as current
  Chrome (user agent and client hints), and the Playwright host turns off
  `navigator.webdriver`; platforms otherwise refuse or block an automated
  browser. Nothing beyond that: no fingerprint spoofing, CAPTCHA solving, proxy
  rotation or rate-limit evasion. And nothing here hides a bot from the people
  in a call: it joins as a visible participant, under the name it is given.
  (Restated 2026-10-30, replacing the design's "no stealth or anti-detection
  features, ever".)
- **Only `hosts/electron/` requires Electron.** Anything else that needs the
  host gets it passed in.
- **Providers don't know the wire.** A provider takes commands as method calls
  and reports through its own events (`provider.on(CALL_EVENTS.x, fn)`); the
  host's preload carries both over IPC. Meet, Zoom and Teams start with
  `startGoogleMeet(host)`, `startZoom(host)` and `startTeams(host)`, which run
  the whole session in the page and ask the host for startup values (bot name,
  join mode, config).
- **Nothing reaches into the app.** No relative require leaves this folder.

`tests/calls-package-boundary.test.mjs` checks the last three.

## How the app uses it

`electron-app/package.json` depends on `file:../packages/calls` (npm links
it), with a pnpm override to `link:` (pnpm would otherwise copy it into its
store). The app requires deep paths, for example
`require('@vibeconferencing/calls/providers/zoom-provider')`.

electron-builder 25 won't pack files whose real path is outside
`electron-app/`, so `before-pack.js` swaps the link for a real copy for the
length of the pack and `after-pack.js` puts the link back.

## Using it

```js
const { join } = require('@vibeconferencing/calls');

const call = await join(link, { name: 'Ada (AI)', profile: './profiles/ada' });
call.on('caption', (turn) => console.log(turn.speaker, turn.text));
call.on('chat', (msg) => console.log(msg.sender, msg.text));
const playback = await call.speak('hello.mp3');
await playback.done;
await call.leave();
```

`examples/hello-call.js` is the whole thing, and `index.d.ts` is the reference.
`scripts/pack.js` builds the tarball a developer installs, which exposes only the
public imports. The repo's `exports` map also lists the internal folders, only
because the app still imports them.

A signed-in platform can need a profile that's signed in once (site only, not
Chrome's own sign-in). Teams removes characters it refuses from a guest name, so
"Ada (AI)" shows there as "Ada AI".

It needs `playwright-core` (an optional peer dependency) and drives the
installed Google Chrome, headed, with `navigator.webdriver` off as in the
Electron host (Meet refuses a webdriver-flagged guest). The media core and the
provider are bundled (`bundle.js`) and added as init scripts; `page-host.js` is
the page's half (one entry per platform: `page-meet.js`, `page-zoom.js`,
`page-teams.js`, `page-slack.js`), the Playwright counterpart of the app's call
preloads.

Open:

- **Teams chat can drop a message on this host.** When the bot opens chat to
  send at the moment another participant's message arrives, Teams' web client
  never renders that message for the bot (its page has no trace of it; a
  message a few seconds earlier shows fine). Unexplained; the same sequence
  passes on the Electron host. The conformance suite catches it (Teams chat).
- **Slack needs signed-in profiles.** There is no guest path into a huddle.
  `node scripts/playwright-profile.mjs --name Alice --url https://app.slack.com`
  opens that bot's Chrome profile for a person to sign in once.
- **Not the calling apps yet.** WhatsApp, Telegram and phone calls are answered
  rather than joined (WhatsApp call links do join, and fit `join(url)`).
- **No share.** Presenting an app-owned page needs the WebRTC loopback the
  design doc proposes; the conformance suite skips share on this host.

## Conformance

`conformance/suite.js` runs two bots through join, roster, hearing both ways
(a played clip must come back as captions), chat, share and leave. A
capability the platform or the host lacks is skipped and says why. It drives
ConformanceBots, so one suite checks every host; `scripts/provider-test.mjs`
runs it (`--host electron` over the app's HTTP API, `--host playwright` here).

Nightly, the canary (`.github/workflows/canary.yml`, on the Mac mini runner)
runs the suite for every platform on both hosts through
`scripts/conformance-matrix.mjs`, records each cell in
`~/vibeconf-test-results/conformance-results.jsonl`, and posts the result and
the green streak to Telegram. The public launch waits on 14 green nights in a
row. Zoom and Teams need the private test-meeting links on the mini in
`~/.config/vibeconf/canary.env`; until then they report "not configured".

