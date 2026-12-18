#!/usr/bin/env node
// make-geometric.mjs — draws the "geometric" emoji set (#1041): one plain shape
// per state instead of a face, for calls where a cartoon face feels out of place.
//
//   node scripts/emoji-sets/make-geometric.mjs                 # writes electron-app/emoji/geometric/*.png
//   node scripts/emoji-sets/make-geometric.mjs --sheet out.png # also a contact sheet on black, for review
//
// Needs rsvg-convert and pngquant (Homebrew: librsvg, pngquant).
//
// The design language, so new glyphs stay consistent:
//   · ONE shape per state: a circle or a square, nothing else.
//   · Colour says what is happening (the logo's colours): teal = the room
//     (listening), violet = the agent's own mind, orange = its voice, rose =
//     something is wrong, grey = not there.
//   · Shape says talking vs doing: circles for conversation, squares for acting.
//     Squares also go wherever the avatar rotates hard (working's ±30° jostle,
//     settling's pendulum), since a circle hides its own rotation.
//   · Variants: filled = active, outline = holding back, dotted = absent.
//
// Only the emojis the app shows ON ITS OWN are drawn (page-avatar.js and
// renderer/panel.js). Every other emoji (an agent's pick when it speaks, a
// set_avatar_emoji face) is the orange diamond, other.png: the set's `fallback`
// in EMOJI_SETS, so no native face ever leaks into the tile.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'electron-app', 'emoji', 'geometric');
const SIZE = 256, C = SIZE / 2;

// The logo's colours (electron-app/vibeconferencing-liquid-glass.icon/Assets/favicon.svg).
const ORANGE = '#D97757', VIOLET = '#7765E3', ROSE = '#E8547A', TEAL = '#3ECFCF', GREY = '#8A8A94';

// A circle and a square of the same area read as different sizes; these two
// look equal side by side.
const CIRCLE_D = 168, SQUARE_W = 150;
const STROKE = 14;

// style: 'fill' | 'outline' | 'dotted'
function shape(kind, color, style = 'fill', { scale = 1, rx = 0 } = {}) {
  const inset = style === 'fill' ? 0 : STROKE / 2;
  const r = (CIRCLE_D * scale) / 2 - inset;
  const w = SQUARE_W * scale - 2 * inset;
  // Dots: a whole number of them around the perimeter, so none bunch at the seam.
  const perimeter = kind === 'circle' ? 2 * Math.PI * r : 4 * w;
  const gap = perimeter / Math.round(perimeter / 26);
  const paint = style === 'fill' ? `fill="${color}"`
    : `fill="none" stroke="${color}" stroke-width="${STROKE}"`
      + (style === 'dotted' ? ` stroke-dasharray="0.001 ${(gap - 0.001).toFixed(3)}" stroke-linecap="round"` : '');
  if (kind === 'circle') {
    return `<circle cx="${C}" cy="${C}" r="${r}" ${paint}/>`;
  }
  if (kind === 'diamond') {
    return `<rect x="${C - w / 2}" y="${C - w / 2}" width="${w}" height="${w}" ${paint} transform="rotate(45 ${C} ${C})"/>`;
  }
  return `<rect x="${C - w / 2}" y="${C - w / 2}" width="${w}" height="${w}" rx="${rx * scale}" ${paint}/>`;
}

const REST = shape('circle', TEAL);

// [emoji, svg body, label for the review sheet]
const GLYPHS = [
  // ── listening ──
  ['🙂', REST, 'active, at rest'],
  ['😐', shape('circle', TEAL, 'fill', { scale: 1.08 }), 'hearing someone'],
  ['😑', shape('circle', TEAL, 'outline', { scale: 1.08 }), 'ticking (blink)'],
  ['🫤', shape('square', TEAL, 'fill', { rx: 46 }), 'settling'],
  ['🤐', shape('circle', TEAL, 'outline'), 'passive'],
  ['😶', shape('square', TEAL, 'outline'), 'silent'],
  // ── the agent ──
  ['🤔', shape('circle', VIOLET), 'thinking'],
  ['🧑‍💻', shape('square', VIOLET), 'working'],
  // ── voice ──
  ['😄', shape('circle', ORANGE), 'speaking'],
  ['🙋', shape('circle', ORANGE, 'outline'), 'yielding'],
  // ── trouble ──
  ['🙅', shape('square', ROSE), 'blocked'],
  ['🙉', shape('circle', ROSE, 'outline'), 'deaf'],
  ['🥴', shape('circle', ROSE, 'dotted'), 'impaired'],
  // ── not there ──
  ['🫥', shape('circle', GREY, 'dotted'), 'disconnected'],
  ['😔', shape('circle', TEAL, 'dotted'), 'no agent listening'],
  // ── idle mood fidgets: the rest shape, so a fidget changes nothing ──
  ...['😉', '😏', '☺️', '😊', '😛', '🙃', '😌', '🥱'].map((e) => [e, REST, 'mood (= rest)']),
];

// Any emoji the set doesn't draw: the agent expressing something. Orange, the
// voice colour, because nearly all of them arrive with speech. Smaller than the
// square so its corners reach no further than the other shapes.
const OTHER = shape('diamond', ORANGE, 'fill', { scale: 0.86 });

// Filename = canonical hex codepoints, FE0F dropped, hyphen-joined (same as fluent3d).
const hex = (e) => Array.from(e).map((c) => c.codePointAt(0)).filter((cp) => cp !== 0xfe0f)
  .map((cp) => cp.toString(16)).join('-');
const svg = (body) => `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${body}</svg>`;

const tmp = join(tmpdir(), `geometric-${process.pid}`);
mkdirSync(tmp, { recursive: true });
mkdirSync(OUT, { recursive: true });
for (const f of readdirSync(OUT)) if (f.endsWith('.png')) rmSync(join(OUT, f));

for (const [emoji, body] of [...GLYPHS, ['other', OTHER]]) {
  const name = emoji === 'other' ? 'other' : hex(emoji);
  const src = join(tmp, `${name}.svg`);
  const png = join(OUT, `${name}.png`);
  writeFileSync(src, svg(body));
  execFileSync('rsvg-convert', ['-w', String(SIZE), '-h', String(SIZE), '-o', png, src]);
  execFileSync('pngquant', ['--force', '--skip-if-larger', '--quality', '80-100', '--ext', '.png', png]);
}
console.log(`${GLYPHS.length + 1} PNGs -> ${OUT}`);

if (process.argv.includes('--sheet')) {
  // Contact sheet on black, one cell per distinct glyph, for a design review.
  const shown = GLYPHS.filter(([, , label], i) => !label.startsWith('mood') || GLYPHS.findIndex(([, , l]) => l === label) === i)
    .concat([['other', OTHER, 'any other emoji']]);
  const cols = 8, cellW = 180, cellH = 210;
  const rows = Math.ceil(shown.length / cols);
  const parts = shown.map(([, body, label], i) => {
    const x = (i % cols) * cellW, y = Math.floor(i / cols) * cellH;
    return `<g transform="translate(${x + 18} ${y + 14}) scale(${144 / SIZE})">${body}</g>`
      + `<text x="${x + cellW / 2}" y="${y + 190}" font-size="17" fill="#B8B8C0" text-anchor="middle" font-family="Helvetica">${label}</text>`;
  }).join('');
  const sheetSvg = join(tmp, 'sheet.svg');
  writeFileSync(sheetSvg, `<svg xmlns="http://www.w3.org/2000/svg" width="${cols * cellW}" height="${rows * cellH}"><rect width="100%" height="100%" fill="#0B0B0F"/>${parts}</svg>`);
  const arg = process.argv[process.argv.indexOf('--sheet') + 1];
  const out = arg && !arg.startsWith('--') ? arg : join(ROOT, 'geometric-sheet.png');
  execFileSync('rsvg-convert', ['-o', out, sheetSvg]);
  console.log(`sheet -> ${out}`);
}
rmSync(tmp, { recursive: true, force: true });
