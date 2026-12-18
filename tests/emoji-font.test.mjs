import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { PREFERENCES, validate } = require('../electron-app/preferences-schema.js');
const panel = readFileSync(join(root, 'electron-app/renderer/panel.js'), 'utf8');
const inject = readFileSync(join(root, 'electron-app/page-avatar.js'), 'utf8');

// emojiSet answers ONE question — how is the face drawn — so a machine-local
// font is encoded in it rather than living in a second preference with a
// precedence rule between them. Two settings that can disagree is a bug waiting
// to be filed; there is nothing to disagree with here.
test('emojiSet accepts a bundled set OR font:<Family>, and nothing else', () => {
  for (const ok of ['native', 'twemoji', 'fluent3d', 'font:UnifontExMono', 'font:Comic Sans MS']) {
    assert.equal(validate('emojiSet', ok).ok, true, `${ok} should be valid`);
  }
  for (const bad of ['bogus', 'font:', 'font:has;semicolon', 'font:quote"here', '']) {
    assert.equal(validate('emojiSet', bad).ok, false, `${bad} should be rejected`);
  }
  assert.ok(!('emojiFont' in PREFERENCES), 'no second preference — the font lives in emojiSet');
});

test('the error message names the font form, so a wrong guess is actionable', () => {
  const err = validate('emojiSet', 'bogus').error;
  assert.match(err, /native, twemoji/);
  assert.match(err, /font:/, 'a user told only the enum would never discover the font form');
});

test('a font family is sanitised before reaching a CSS font shorthand', () => {
  // ctx.font is CSS. A malformed shorthand is a SILENT no-op — the assignment is
  // ignored and the previous font stays — so an unsanitised name would render
  // the wrong face with nothing logged.
  assert.match(inject, /function sanitizeFontFamily/);
  assert.match(inject, /replace\(\/\[\^A-Za-z0-9 _-\]\/g, ''\)/);
  assert.match(panel, /function fontFamilyFromSet/);
  assert.match(panel, /replace\(\/\[\^A-Za-z0-9 _-\]\/g, ''\)/);
});

test('an uninstalled family falls back to a real face, not tofu', () => {
  // Both stacks are built as a list now — user font, then the bundled set's
  // font, then the OS emoji font — but the invariant is unchanged: something
  // that can actually draw a face is always last.
  const stack = inject.slice(inject.indexOf('function emojiFontStack'));
  assert.match(stack.slice(0, 600), /families\.push\('serif'\);/);
  assert.match(panel, /const NATIVE_EMOJI_STACK/);
  const pstack = panel.slice(panel.indexOf('function emojiFontStackFor'));
  assert.match(pstack.slice(0, 400), /parts\.push\(NATIVE_EMOJI_STACK\);/);
});

test('the panel understands the font form too', () => {
  // The panel draws its OWN avatar and switcher thumbnail. It not knowing the
  // font form is exactly how this was first spotted: the call showed the font
  // and the app's own picture of the bot did not.
  assert.match(panel, /if \(fontFamilyFromSet\(setName\) \|\| EMOJI_FONT_SETS\[setName\]\) return null;/,
    'glyphs — for a user font OR a bundled set font — must skip the image path');
  assert.match(panel, /emojiFontStackFor\(emojiSet\)/);
  // An unknown <select> value blanks the control, so a font needs a real option.
  assert.match(panel, /data-open-option/);
  // Generic on purpose: this was written for font:, and dir: reintroduced the
  // same blank dropdown a day later.
  assert.match(panel, /const openLabel = \(\(\) => \{/);
  assert.match(panel, /`Folder: \$\{/);
});

test('a font value resolves to the native draw path in the call', () => {
  const h = inject.slice(inject.indexOf("case 'set-emoji-set':"));
  const body = h.slice(0, h.indexOf('break;'));
  assert.match(body, /parseEmojiFontValue\(raw\)/);
  assert.match(body, /emojiSetGlobal = \(!asFont\s*\n?\s*&&/,
    'a font must not also select a picture set — they answer the same question');
});

// A monochrome font has no colour of its own, so it drew in the canvas default:
// black. The colour rides in the same string for the same reason the family
// does — one value answering "how is the face drawn".
test('font:<Family> takes an optional hex colour', () => {
  for (const ok of ['font:UnifontExMono#ffcc00', 'font:UnifontExMono#fff', 'font:X#ffcc00aa']) {
    assert.equal(validate('emojiSet', ok).ok, true, `${ok} should be valid`);
  }
  for (const bad of ['font:UnifontExMono#zzz', 'font:UnifontExMono#', 'font:X#12']) {
    assert.equal(validate('emojiSet', bad).ok, false, `${bad} should be rejected`);
  }
});

test('the colour is strict hex before it reaches fillStyle', () => {
  // An invalid fillStyle is IGNORED SILENTLY, exactly like a malformed ctx.font,
  // so a loose parse would draw the previous colour with nothing logged.
  assert.match(inject, /\^font:\(\[\^#\]\+\)\(\?:#\(\[0-9A-Fa-f\]\{3,8\}\)\)\?\$/);
  assert.match(panel, /\^font:\(\[\^#\]\+\)\(\?:#\(\[0-9A-Fa-f\]\{3,8\}\)\)\?\$/);
  assert.match(inject, /if \(emojiFontColorGlobal\) ctx\.fillStyle = emojiFontColorGlobal;/);
});

test('avatar styling is module state, so a blink cannot wipe it', () => {
  // Regression: font and colour were paintAvatarEmoji PARAMETERS, and the blink
  // path repaints without them — so the styling applied on render and was wiped
  // by the first blink a second later, which read as "the colour does nothing".
  assert.match(panel, /let avatarFontStack = '';/);
  assert.match(panel, /let avatarFontColor = '';/);
  assert.match(panel, /function paintAvatarEmoji\(el, dataUri, emojiChar\) \{/,
    'no styling parameters — every repaint path must get it by construction');
  const fn = panel.slice(panel.indexOf('function paintAvatarEmoji'));
  assert.match(fn.slice(0, 400), /glyph\.style\.color = avatarFontColor \|\| '';/);
});

test('an agent-set face repaints the panel now, not on the 60s timer', () => {
  // The panel and the call disagreeing is what made the font look broken in the
  // first place; a minute of staleness is the same bug, just quieter.
  const h = panel.slice(panel.indexOf("if (message?.action !== 'config-updated') return;"));
  const body = h.slice(0, 1600);  // must reach past the comment block to the focus guard
  assert.match(body, /changed === 'emojiSet' \|\| changed === 'avatarBackgroundSvg'/);
  assert.ok(body.indexOf('renderAgentAvatar()') < body.indexOf('activeElement'),
    'the avatar is a picture, not a form control — it must repaint before the focus guard');
});

// --- bundled sets as colour fonts -------------------------------------------
// twemoji / openmoji / noto were ~11,900 SVGs and 76MB. The same artwork as
// COLR fonts is three files and 8.4MB, drawn as glyphs on the same code path as
// 'native'. Proven in the real Meet page before any of this was written: the
// font loads from bytes and renders in colour, and CSP never applies because a
// FontFace built from an ArrayBuffer has no URL to check.
test('the three big sets ship as fonts, and fluent3d does not', () => {
  const A = require('../electron-app/emoji-assets.js');
  assert.deepEqual(Object.keys(A.EMOJI_FONTS).sort(), ['noto', 'openmoji', 'twemoji']);
  assert.equal(A.EMOJI_FONTS.fluent3d, undefined,
    'fluent3d is rendered 3D raster art — no font exists for it');
  // A font-backed set is NOT an image set: it draws glyphs, like native.
  assert.equal(A.isImageSet('twemoji'), false);
  assert.equal(A.isImageSet('fluent3d'), true);
});

test('the font files are actually bundled', () => {
  for (const set of ['twemoji', 'openmoji', 'noto']) {
    const p = join(root, 'electron-app/emoji/fonts', `${set}.ttf`);
    assert.ok(existsSync(p), `${set}.ttf must ship`);
    assert.ok(statSync(p).size > 500_000, `${set}.ttf looks truncated`);
  }
});

test('font bytes are copied out of the pooled Buffer', () => {
  // Node's readFileSync returns a view into a SHARED arena. Handing .buffer
  // straight to FontFace would pass megabytes of unrelated memory with the
  // wrong length — a real bug, not a style nit.
  const src = readFileSync(join(root, 'electron-app/emoji-assets.js'), 'utf8');
  assert.match(src, /buf\.buffer\.slice\(buf\.byteOffset, buf\.byteOffset \+ buf\.byteLength\)/);
});

test('one sample image per set survives, for the whiteboard picker', () => {
  // list_visual_assets hands the whiteboard a file path per set, and the
  // whiteboard renders on the WEBSITE — which has no access to a font we
  // bundle. Deleting these would silently empty the setup call's picker grid.
  for (const rel of ['twemoji/1f642.svg', 'openmoji/1F642.svg', 'noto/emoji_u1f642.svg']) {
    assert.ok(existsSync(join(root, 'electron-app/emoji', rel)), `${rel} must survive`);
  }
});

test('the OpenMoji art the UI icons are generated from survives', () => {
  // scripts/gen-ui-icons.mjs lifts these from emoji/openmoji/. Deleting the set
  // wholesale broke the icon build — caught by its own test, kept here so the
  // dependency is visible from the emoji side too.
  for (const cp of ['1F440', '1F6A7', '1F5A5', '1F50A', '1F4C2', '1F4CB', '1F9E0']) {
    assert.ok(existsSync(join(root, 'electron-app/emoji/openmoji', `${cp}.svg`)),
      `${cp}.svg is used by gen-ui-icons.mjs`);
  }
});

test('a failed font load leaves a face, not tofu', () => {
  const fn = inject.slice(inject.indexOf('function _ensureEmojiFont'));
  const body = fn.slice(0, fn.indexOf('\n  }\n'));
  assert.match(body, /catch/, 'a broken font must not throw into the draw loop');
  // Not added to document.fonts on failure → the stack falls through to serif.
  assert.ok(body.indexOf('document.fonts.add') < body.indexOf('.catch('),
    'add only on success; the tail of the font stack is the fallback');
});

test('the bundled fonts carry their required attribution', () => {
  // Twemoji is CC-BY 4.0 and OpenMoji CC BY-SA 4.0: attribution is a LICENCE
  // CONDITION, not politeness. Deleting the sets took their NOTICE.md files with
  // them — the same artwork still ships, just as fonts, so the notices must too.
  const n = readFileSync(join(root, 'electron-app/emoji/fonts/NOTICE.md'), 'utf8');
  assert.match(n, /CC-BY 4\.0/, 'Twemoji');
  assert.match(n, /CC BY-SA 4\.0/, 'OpenMoji');
  assert.match(n, /Apache License 2\.0/, 'Noto');
  for (const s of ['twemoji', 'openmoji', 'noto']) {
    assert.match(n, new RegExp(`${s}\\.ttf`), `${s}.ttf must be named in the notice`);
    assert.ok(existsSync(join(root, 'electron-app/emoji', s, 'NOTICE.md')),
      `${s} keeps its own notice alongside its sample`);
  }
});

// --- external sets: dir:<path> ----------------------------------------------
// A folder of images, exactly like fluent3d, so anyone (or an agent) can make
// their own set.
test('emojiSet accepts dir:<absolute path>', () => {
  for (const ok of ['dir:/Users/me/taylor', 'dir:~/taylor emoji', 'dir:/a/b-c_d']) {
    assert.equal(validate('emojiSet', ok).ok, true, `${ok} should be valid`);
  }
  for (const bad of ['dir:', 'dir:relative/path', 'dir:/a"b']) {
    assert.equal(validate('emojiSet', bad).ok, false, `${bad} should be rejected`);
  }
});

test('the folder index accepts every convention the bundled sets use', () => {
  // Each bundled set spells filenames differently, which is a fair sign that
  // imposing one would just be picking whose set is easy to convert. So the
  // folder is INDEXED and all of these normalise to the same key.
  const A = require('../electron-app/emoji-assets.js');
  const k = A.emojiKeyFromBasename;
  assert.equal(k('🙂'), '1f642', 'the emoji itself — easiest to produce by hand');
  assert.equal(k('1f642'), '1f642', 'twemoji / fluent3d');
  assert.equal(k('1F642-FE0F'), '1f642', 'openmoji — uppercase, FE0F kept');
  assert.equal(k('emoji_u1f642'), '1f642', 'noto');
  assert.equal(k('1f9d1-200d-1f4bb'), '1f9d1-200d-1f4bb', 'ZWJ sequences survive');
  // Not emoji filenames.
  assert.equal(k('readme'), null);
  assert.equal(k('id_rsa'), null);
  assert.equal(k(''), null);
});

test('only image files are indexed — this path takes a folder from a preference', () => {
  const A = require('../electron-app/emoji-assets.js');
  for (const e of ['.png', '.svg', '.webp', '.gif', '.jpg']) assert.ok(A.IMAGE_EXTS.has(e), e);
  for (const e of ['.txt', '.pem', '.json', '.js']) assert.ok(!A.IMAGE_EXTS.has(e), e);
  // A cap, because an agent could point this at a huge tree and indexing is sync.
  const src = readFileSync(join(root, 'electron-app/emoji-assets.js'), 'utf8');
  assert.match(src, /MAX_INDEXED_FILES = \d+/);
});

test('a folder that matches nothing is reported, not silent', () => {
  // Every face falling back to native is indistinguishable from "the setting
  // didn't take" — the same honesty problem as a mistyped font family.
  const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
  assert.match(main, /function warnIfEmptyEmojiDir/);
  const fn = main.slice(main.indexOf('function warnIfEmptyEmojiDir'));
  assert.match(fn.slice(0, 900), /addError\(/);
  assert.match(fn.slice(0, 900), /forgetExternalDir/,
    'the folder can change on disk between sets — re-index rather than trust the cache');
});

test('both renderers resolve dir: sets, so the call and the panel agree', () => {
  assert.match(inject, /globalThis\.__vibeEmojiDirUri/);
  assert.match(panel, /api\.invoke\('emoji-dir-uri', dir, emoji\)/);
});

test("the self-view mirroring is written down where a set-maker will read it", () => {
  // Meet puts matrix(-1,0,0,1,0,0) on the local video element, so custom art
  // with text looks backwards in get_call_screenshot while everyone else sees it
  // correctly. Someone WILL try to pre-flip their images to "fix" it.
  const d = PREFERENCES.emojiSet.description;
  assert.match(d, /MIRRORS/);
  assert.match(d, /Do not pre-flip/);
});

test("a bundled set's NOTICE states a count that matches the files on disk", () => {
  // Provenance notes go stale silently. redpanda's claimed 21 PNGs within a day
  // of being written, because a follow-up PR added 15 more faces and nobody
  // reopened the NOTICE. A licence/provenance file that quietly stops being true
  // is worse than none, since it reads as authoritative.
  for (const set of ['redpanda', 'felt-puppet', 'geometric']) {
    const dir = join(root, 'electron-app/emoji', set);
    const actual = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.png')).length;
    const notice = readFileSync(join(dir, 'NOTICE.md'), 'utf8');
    const m = notice.match(/Curated set \((\d+) PNGs\)/);
    assert.ok(m, `${set}: the NOTICE should state how many faces the set has`);
    assert.equal(Number(m[1]), actual,
      `${set}: NOTICE says ${m[1]} PNGs, ${actual} on disk — update electron-app/emoji/${set}/NOTICE.md`);
  }
});
