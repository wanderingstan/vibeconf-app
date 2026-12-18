# Install

Open Meetings runs on macOS (Apple Silicon), Windows and Linux. Every release has a build for each. There are two install paths: a release build (recommended) or running from source (for testing unreleased changes).

## Requirements

- One of:
  - macOS on Apple Silicon (M1 or later). There is no Intel Mac build.
  - Windows 10 or 11 (x64).
  - Linux (x64), as an AppImage or a `.deb`.
- An agent to drive the bot: Claude Code is set up for you; Codex CLI or any MCP client also works (see [codex.md](codex.md)).
- No Google account is needed. The bot joins Google Meet as a guest, and someone in the call admits it.
<!-- source: electron-app/browser-call-scan.js /browserScanBlock\('Google Chrome'\)[\s\S]*browserScanBlock\('Safari'\)[\s\S]*browserScanBlock\('Brave Browser'\)/ -->
<!-- source: electron-app/browser-call-scan.js /Firefox is not supported — it has no AppleScript tab API\./ -->
<!-- source: electron-app/main.js /You can also just paste the Meet link into the app/ -->
- Any browser for joining your own calls. On macOS the app can **detect** a call you have open in Chrome, Brave or Safari (`electron-app/browser-call-scan.js`). Firefox can't be scanned, and detection is macOS-only for now, so elsewhere paste the meeting link into the app. The bot's own view of the call renders inside the app, not in your browser.

## Install a release build (recommended)

Download from the [latest release](https://github.com/wanderingstan/openmeetings/releases/latest):

| OS | File | Then |
|---|---|---|
| macOS | `Open-Meetings-<version>-arm64.dmg` | Open it and drag **Open Meetings** into Applications. The app is signed and notarized by Apple. |
| Windows | `Open-Meetings-Setup-<version>.exe` | Run the installer. |
| Linux | `Open-Meetings-<version>-x86_64.AppImage` | `chmod +x` it and run it. |
| Linux (Debian, Ubuntu) | `vibeconferencing-agent_<version>_amd64.deb` | `sudo apt install ./vibeconferencing-agent_<version>_amd64.deb` (the package still carries the project's old name). |

Open the app once. It starts with a short setup:

1. **Sign in to openmeetings.ai (optional).** Signing in gives your bot a natural hosted voice and a whiteboard link you can share. The sign-in opens in your default browser and hands a token back to the app. You can skip it and sign in later.
2. **Browser Automation (macOS, optional).** Lets the app see which call you have open in your browser so the bot can join it without a link. Nothing else needs a system permission: the bot's microphone and camera are virtual, so macOS does not ask for Microphone, Camera or Screen Recording.
3. **Pick your agent.** Claude Code is the default, and the app can install it for you.

You can run the setup again from the app menu: **Setup Assistant**.

<!-- source: electron-app/agent-integration.js /const skillDir = path\.join\(claudeDir, 'skills', 'join-call'\);/ -->
The first launch also installs the Claude Code integration (the MCP server entry and `~/.claude/skills/join-call/`). Restart Claude Code afterward so it picks up the new tools and the `/join-call` command.

## Install from source

For development, or to run unreleased `main`. See [RUNNING-FROM-SOURCE.md](../RUNNING-FROM-SOURCE.md) for the full walkthrough. The short version:

```bash
git clone https://github.com/wanderingstan/openmeetings.git
cd openmeetings/electron-app
pnpm install              # Electron app deps
pnpm dev                  # launches the app from your checkout
```

Source-build caveats:
- On macOS, permissions are scoped to the *dev binary path*, not `/Applications/Open Meetings.app`. A fresh checkout means granting Browser Automation again.
<!-- source: electron-app/port-layout.js /const DEFAULT_PORT_BASE = 7865;/ -->
- **Don't run the installed app and `pnpm dev` at the same time.** Both use `127.0.0.1:7865` by default. Use `--profile=<name> --local-port=<n>` to run them side by side (see [Multi-bot setups](multi-bot.md)).

## Verifying the install

After launch:
- The app window shows your bot, with a **Call *name* now** button.
- In Claude Code, the `/join-call` slash command is available. If not, fully restart Claude Code.
- `curl http://127.0.0.1:7864/api/health` answers with the app's version. (Each bot's own API, on `7865` and up, needs a bearer token; see [the API guide](api/README.md).)

## Troubleshooting install

| Symptom | Fix |
|---|---|
| "Electron failed to install correctly" running from source | pnpm's strict mode skipped the binary download. Run `node node_modules/.pnpm/electron@*/node_modules/electron/install.js` from `electron-app/`. |
| `/join-call` missing in Claude Code after first launch | Fully restart Claude Code. MCP servers are loaded at startup. |
| The app won't open on an Intel Mac | The macOS build is Apple Silicon only. |
| The bot has a robotic voice | You are not signed in, so it is using the OS voice. Sign in, or see [Configuring voices](../README.md#configuring-voices). |

More in [Troubleshooting](troubleshooting.md).

## Next

- New to the app: **[Quickstart](quickstart.md)** for your first call.
- Already comfortable: **[Multi-bot setups](multi-bot.md)** for running several bots.
