# Style guide: the app and the website

One visual system for vibeconferencing.com and the desktop app's windows.
**Open Meetings** (Dec 2026): ink on warm paper, one teal accent, Bricolage
Grotesque, Inter, JetBrains Mono. It replaced the Fluent palette + Syne of
2026-09-06. Site first (`src/theme.ts`, `openmeetings` branch), app after, no
piecemeal.

This document is the written form of a system that until now lived only in
code and PR descriptions. The code is still the source of truth; when this
page and the code disagree, fix one of them.

| Where the tokens live | What it covers |
| --- | --- |
| `src/theme.ts` in [wanderingstan/vibeconferencing](https://github.com/wanderingstan/vibeconferencing) | the site (MUI theme, `FLUENT` tokens exported) |
| `electron-app/renderer/panel.css` (`:root` block) | the app's windows; `about.html`, `app-settings.html`, `onboarding.html` repeat the same block inline |
| `electron-app/renderer/fonts.css` | the vendored fonts |

History: site restyle in vibeconferencing PR 536 (merged 2026-09-15);
app windows in vibeconf-app PR 713 (merged 2026-09-25); the palette and type
comparison that fed both is parked on vibeconferencing PR 538, "not for merge",
with a token map at `public/design/app/`.

## Colour tokens

The app keeps its old token names so the stylesheets still read; the values
are the site's `OM` set.

| Token | Hex | Site name | Use |
| --- | --- | --- | --- |
| `--cream` | `#F6F5F1` | `paper` | page and window ground |
| `--paper` | `#FFFFFF` | `white` | cards, panels, secondary buttons |
| `--paper-lo` | `#E2F7F7` | `tealTint` | hover, selected, chips, disabled primary |
| `--ink` | `#111114` | `ink` | text, borders, links, the strongest line |
| `--ink-soft` | `#5D5D66` | `muted` | secondary text, hints, mono eyebrows |
| `--ink-faint` | `#8A8A93` | | decorative only; fails contrast for body text |
| `--accent` (`--pink`, `--go`) | `#3ECFCF` | `teal` | the one primary action (Call), focus rings, the ✦ |
| `--accent-hover` (`--go-deep`) | `#2EBDBD` | `tealHover` | hover on the accent |
| `--danger` (`--pink-deep`) | `#C2412D` | | error text, Leave Call, Delete |
| `--magenta` | = `--ink` | | legacy name for links |
| `--line` | `#E4E2DB` | `line` | hairlines, dividers, card borders |

Contrast rules that shaped the table:

- Teal is bright: it is a **fill with ink text**, never text on paper.
- Call is teal, Leave is red with a white label, so hang up and call never
  look alike (the reason green call came in, Stan 2026-09-24, still holds).
- A success state is a glyph plus a word in ink (`--ok-ink` for "works").

In-call (`html.on-air`), the main pane flips to the site's call palette
(`darkTheme.ts`, unchanged by the redesign): ground `#202124`, panels
`#2d2e30`, text `#e8eaed`; there teal may be text.

Shadows (app): soft and neutral, `rgba(17,17,20,…)`. The site uses none.
The Sept 2026 values, for reference:

| | site (`theme.ts`) | app (`panel.css`) |
| --- | --- | --- |
| `shadow` | `-1px 2px 8px rgba(74,49,64,.24)` | `-1px 2px 6px rgba(74,49,64,.20)` |
| `shadow-lo` | `-1px 1px 4px rgba(74,49,64,.18)` | `-1px 1px 3px rgba(74,49,64,.14)` |

## Type

| Role | Family | Weights | Fallback stack |
| --- | --- | --- | --- |
| Display | Bricolage Grotesque | 600, 700 | Inter, system-ui, sans-serif |
| Body | Inter | 400, 500, 600, 700 | system-ui, -apple-system, sans-serif |
| Mono | JetBrains Mono | 400, 500 | ui-monospace, Menlo, monospace |

- **Bricolage Grotesque** is for names and headings, at 700 with `-0.01em`
  to `-0.02em` tracking.
- **Inter** is everything else people read, buttons included: buttons are
  Inter 600, sentence case, no uppercase transform (the site's `pill`).
- These match the Open Meetings site (`src/theme.ts` on the website's
  `openmeetings` branch, Dec 2026), which replaced Syne + DM Sans.
- **JetBrains Mono** is for fine print and eyebrows: 10 to 11px, 500 or 700,
  uppercase, tracked `.06em` on the site and `.18em` in the app.
- The **mono eyebrow** is the strongest brand tell at app scale. In the app
  it is magenta with a pink `✦` before it. Section headers in the app's
  windows are eyebrows, not headings.

Loading: the site fetches all three from Google Fonts. The app **vendors**
them (latin woff2, about 280 KB, in `electron-app/renderer/fonts/`) so every
window paints the same offline and on first launch, with no request to
Google. If you add a weight, add it to `fonts.css` and the site's font link
both.

Known gap: the shared whiteboard blocks external font loading, so brand type
silently falls back there (vibeconf-app issue 704). Brand type on the board is
an opt-in preset, never the default (vibeconferencing issue 541).

## Shape and lines

| | Site | App |
| --- | --- | --- |
| Corner radius | 4px | 5 to 6px (controls want a touch more); buttons are pills |
| Primary border | 2px ink | 1.5px ink (2px reads heavy at native density) |
| Hairline | 2px `--line` dividers | 1px `--line` |
| Button hover | shadow drops to `shadow-lo`, nudges `translate(-1px, 1px)` | background shifts to the next ground |
| Focus ring | MUI default | 2px teal outline, 1px offset |

Site components (from `theme.ts`): outlined inputs with a 2px ink border on
white; chips in mono, uppercase, on paper-lo with a 1.5px ink border; links
in magenta, always underlined, 1.5px thick, 3px offset; the app bar is ink
with cream text.

## The app: Layer 1 only

The app's windows take the site's grounds, ink lines, palette, and mono
eyebrows, and keep the bot's face big. They do **not** take the site's
billboard type, seals, or grain. At app density those read as noise.

- **Native controls stay native.** Selects, checkboxes, and text fields keep
  their shape; only colour, border, and type change.
- **One primary per window.** Everything else is `.secondary` (paper, ink
  text). A second filled button is a bug, not emphasis.
- **State is a glyph plus a word**, in ink or `--danger`. No traffic lights.
- **The window is the bot** (Stan, 2026-09-07). The user's avatar artwork
  fills the main panel. The chrome on top of it (name, gear) sits on a
  translucent ink chip with light text (`--on-art: #FFFFFF`) and a tight
  black outline, so it reads on any artwork, including near-white. This is
  the one surface in the app that is not paper.
- Long bot names step down from 26px to a 15px floor before the ellipsis
  (`fitBotName()` in `panel.js`).
- The Brain and Troubleshooting windows are paper like everything else, with
  no developer-surface special case.
- The app icon is untouched.

Not yet restyled, as of PR 713: `call-recording-window.html`,
`call-recording-merge-window.html`, and `idle.html`.

## What stays dark

The room / call view on the site keeps `src/darkTheme.ts` (Google Meet-style
dark, Google Sans + Roboto). It goes out as video among camera tiles, and so
do the whiteboard renderer and the other on-air surfaces. Do not bring cream
into anything a Meet participant sees as a tile.

## Writing

No em-dashes anywhere, in copy or comments. Use commas, colons, or
parentheses. Lowercase wordmark on the site. Sentence case on buttons.
