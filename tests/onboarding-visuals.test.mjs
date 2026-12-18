// onboarding-visuals.test.mjs — show the options, don't list them.
//
// The guided setup asked people to pick an emoji set from the words
// "fluent3d, twemoji, openmoji, noto, native", and a background from eight
// filenames. Both are questions a picture answers instantly, on a call where a
// whiteboard is already being shared.
//
// Run: node --test tests/onboarding-visuals.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skill = readFileSync(join(root, 'mcp-server/onboarding-call-skill.md'), 'utf8');
const mcp = readFileSync(join(root, 'mcp-server/server.js'), 'utf8');
require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;

// Slice a reference section ("Changing one setting") by its TITLE. They were
// lettered Step 4 sub-steps until the one-screen setup, and letter-based slices
// silently started reading the wrong section whenever one was inserted.
const step = (title) => {
  const m = skill.match(new RegExp('^### .*' + title, 'm'));
  if (!m) throw new Error(`no step titled ${title}`);
  const from = skill.indexOf(m[0]);
  const next = skill.indexOf('\n### ', from + 1);
  return skill.slice(from, next === -1 ? skill.length : next);
};

test('the app can hand the agent real paths to its own sample art', () => {
  // The agent cannot construct these: every emoji set names its files
  // differently (1f642.png / 1F642.svg / emoji_u1f642.svg), and a packaged
  // build resolves them somewhere else entirely.
  const v = new LocalServer({ port: 0 }).visualAssets();
  assert.ok(v.emojiSets.length >= 3, `expected several emoji sets, got ${v.emojiSets.length}`);
  assert.ok(v.backgrounds.length >= 5, `expected the preset backgrounds, got ${v.backgrounds.length}`);
  for (const e of v.emojiSets) {
    assert.ok(existsSync(e.path), `${e.set} sample missing at ${e.path}`);
    assert.equal(e.emoji, '🙂');
  }
  for (const b of v.backgrounds) {
    assert.ok(existsSync(b.path), `${b.name} missing at ${b.path}`);
  }
  assert.ok(v.backgrounds.some((b) => b.name === 'snowy-hills'), 'the named presets should be there');
  // felt-puppet ships as a pair: the face set and its matching sky.
  assert.ok(v.emojiSets.some((e) => e.set === 'felt-puppet'), 'felt-puppet should be offered in the picker');
  assert.ok(v.backgrounds.some((b) => b.name === 'felt-puppet-sky'), 'felt-puppet-sky should be a preset');
  // geometric pairs with a plain black background.
  assert.ok(v.emojiSets.some((e) => e.set === 'geometric'), 'geometric should be offered in the picker');
  assert.ok(v.backgrounds.some((b) => b.name === 'black'), 'black should be a preset');
});

test('presets are listed whatever image format they are authored in', () => {
  // The presets were hand-written SVG; they are now generated PNGs. The filter
  // was `.endsWith('.svg')`, so the swap would have listed NOTHING — an empty
  // picker, no error, nothing in a log. Pin the extension set rather than the
  // current contents, so the next format change can't silently empty it again.
  const v = new LocalServer({ port: 0 }).visualAssets();
  assert.ok(v.backgrounds.length > 0, 'the picker must not be empty');
  for (const b of v.backgrounds) {
    assert.doesNotMatch(b.name, /\.(svg|png|jpe?g|webp|gif)$/i,
      `${b.name} still carries its extension — the name is what a human picks by`);
  }
  // Exercise the real predicate rather than grepping for spellings: pull the
  // constant out of the source and run filenames through it.
  const src = readFileSync(join(root, 'electron-app/local-server.js'), 'utf8');
  const m = src.match(/const BG_EXTS = (\/.+?\/[a-z]*);/);
  assert.ok(m, 'the accepted extensions are one named constant, used for both filter and strip');
  const re = new Function(`return ${m[1]}`)();
  for (const f of ['a.svg', 'a.png', 'a.jpg', 'a.jpeg', 'a.webp', 'a.PNG']) {
    assert.ok(re.test(f), `${f} should be accepted`);
  }
  for (const f of ['a.txt', 'a.mp4', 'notes.md', '.DS_Store']) {
    assert.ok(!re.test(f), `${f} must not be offered as a background`);
  }
});

test("only image sets are listed — 'native' has no file", () => {
  // Shipping a path for the OS font would put a broken image on the board.
  const v = new LocalServer({ port: 0 }).visualAssets();
  assert.ok(!v.emojiSets.some((e) => e.set === 'native'));
  assert.match(mcp, /native.*no file.*operating system/i, 'the tool must say so in words');
});

test('several images can go on one board, so a grid is possible', () => {
  // image_path handles ONE image appended after the text, which cannot express
  // "eight backgrounds in a table". Local paths written into the markdown are
  // registered and rewritten in place, so the agent controls the layout.
  // The matching itself (paths with spaces, file:// URLs) lives in
  // mcp-server/whiteboard-images.js, covered by whiteboard-images.test.mjs.
  const fn = mcp.slice(mcp.indexOf('const imageFailures = []'));
  const body = fn.slice(0, fn.indexOf('if (image_path)'));
  assert.match(body, /findLocalImages\(content\)/);
  assert.match(body, /api\/whiteboard-asset/);
  // A path that will not register is left alone rather than deleted: a broken
  // image is visible and findable; a silently dropped one looks like a choice.
  // rewriteLocalImages only touches registered paths (whiteboard-images.test).
  assert.match(body, /rewriteLocalImages\(content, seen\)/);
  // ...and the agent is told which ones failed and why.
  assert.match(body, /imageFailures\.push/);
});

test('the same image is registered once, not per occurrence', () => {
  const fn = mcp.slice(mcp.indexOf('const imageFailures = []'));
  const body = fn.slice(0, fn.indexOf('if (image_path)'));
  assert.match(body, /if \(tried\.has\(p\)\) continue;/);
});

test('the docs no longer forbid what now works', () => {
  // The old text said "do not embed local images here — use image_path", which
  // was true when it was written and is the reason nobody tried a grid.
  const desc = mcp.slice(mcp.indexOf('content: z.string().optional()'));
  const line = desc.slice(0, desc.indexOf('\n'));
  assert.doesNotMatch(line, /Do not embed local images/);
  assert.match(line, /!\[city\]\(\/abs\/path\/city\.svg\)/, 'show the exact syntax');
  assert.match(line, /Base64 data URIs are still not supported/, 'the real limit stays stated');
});

test('the skill shows the emoji sets and the background grid', () => {
  assert.match(skill, /Show the sets, do not list them/);
  assert.match(skill, /list_visual_assets/);
  // The grid's last cell is the custom path — the presets are a menu, not a
  // limit, and nobody discovers "describe your own" from eight filenames.
  assert.match(skill, /…or describe one/);
  assert.match(skill, /Tell me the image you'd like/);
  assert.match(skill, /One grid, all of them at once/);
  // And the tool is actually allowed, or the agent cannot call it.
  assert.match(skill, /allowed-tools:.*mcp__openmeetings__list_visual_assets/);
});

test('the skill version was bumped, or nobody gets any of this', () => {
  // The skill installer moved to agent-integration.js (#301).
  const main = readFileSync(join(root, 'electron-app/agent-integration.js'), 'utf8');
  const m = main.match(/const SKILL_VERSION = '(\d+)'/);
  assert.ok(m && Number(m[1]) >= 39, `SKILL_VERSION is ${m && m[1]}, expected >= 39`);
});

test('both grids restyle before drawing, because markdown cannot size an image', () => {
  // Observed on a real call: the fluent3d PNG rendered several hundred pixels
  // wide beside a tiny noto SVG, which reads as "these sets differ in quality"
  // rather than "these are the same face drawn four ways". The background grid
  // had it worse — uneven images AND ragged columns, because the table sizes
  // itself around whatever the widest image happens to be.
  //
  // set_whiteboard_style is the only lever: the whiteboard is rendered by the
  // website, so its stylesheet is not ours to patch, and markdown has no way to
  // size an image.
  assert.match(skill, /Size the images first — this is not optional/);
  assert.match(skill, /table-layout: fixed/, 'the part that equalises the columns');
  // Emoji are square glyphs: fix the HEIGHT. Backgrounds are 16:9 scenes: fix
  // the WIDTH. Applying the emoji rule to backgrounds leaves ragged columns,
  // which is exactly what the second screenshot showed.
  assert.match(skill, /table img \{ height: 84px/, 'emoji sized by height');
  assert.match(skill, /table img \{ width: 100%/, 'backgrounds sized by width');
  assert.match(skill, /Restyle for these before drawing the grid/);
});

test("native is a real cell showing the real character", () => {
  // It has no file because it IS the machine's own emoji font — so the honest
  // preview is the character itself, drawn by the machine. A footnote saying
  // "native — whatever this computer uses" describes the option instead of
  // showing it, which is the thing this whole step is fixing.
  assert.match(skill, /Include `native` as a real cell, not a footnote/);
  assert.match(skill, /class="native-face">🙂</);
  assert.match(skill, /\.native-face \{ font-size: 68px/, 'sized to match its neighbours');
  assert.match(mcp, /put the character itself/, 'the tool says so too');
});

test('the native cell names the platform only when it is known', () => {
  // First pass here forbade naming the platform outright. That was wrong: the
  // agent runs on the same machine as the app and its environment states the
  // OS, so "whatever this Mac already uses (Apple's own)" is BETTER than a
  // generic label — it tells the user what they will actually get.
  //
  // The rule that survives is narrower: do not GUESS. An invented OS or font
  // vendor is a confident-sounding error in the first minute of use.
  assert.match(skill, /do not guess/i);
  assert.match(skill, /whatever this machine already uses/, 'the fallback when it is unknown');
  assert.match(skill, /your environment tells you its platform/);
  // The tool description stays neutral — it has no machine to speak of.
  assert.match(mcp, /operating system's own emoji font/);
});


test('a rejoin cancels the pending after-call teardown', () => {
  // leave_call arms a timer (afterCallWorkSeconds, 300 by default) that ends the
  // agent when the wrap-up window expires. Nothing cleared it on a JOIN, so an
  // agent that left and came back inside that window was carrying its own
  // execution date: the timer fired mid-call, tore the call down and killed the
  // agent, with no cause visible from inside the room.
  //
  // This is what makes leave-then-rejoin viable, and leave-then-rejoin is the
  // only way to change the Meet display name — Meet takes it at join (#249).
  const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
  const fn = main.slice(main.indexOf('onJoinCall: (meetCode, botName)'));
  const body = fn.slice(0, fn.indexOf('logSessionHeaderUpdate'));
  assert.match(body, /clearTimeout\(_afterCallWorkTimer\)/);
  assert.match(body, /_afterCallWorkTimer = null/);
});

test('both skills give the rename flow in the order that works', () => {
  // A guided setup renamed the bot and the tile kept the old name. The agent
  // would not leave and rejoin (correctly — leaving alone ends its session), so
  // it joined again WITHOUT leaving and left a zombie participant.
  //
  // Leave-then-rejoin is fine; the order is the whole thing.
  const joinSkill = readFileSync(join(root, 'mcp-server/join-call-skill.md'), 'utf8');
  for (const [name, text] of [['onboarding', skill], ['join-call', joinSkill]]) {
    assert.match(text, /Leave BEFORE (you )?rejoin/i, `${name} must state the order`);
    assert.match(text, /zombie/, `${name} should say what going the other way costs`);
    assert.match(text, /after-call work window/, `${name} should explain why it is safe`);
  }
  // And promptness matters: the window is finite.
  assert.match(skill, /rejoin as the very next tool call/);
});


test('the naming step offers options before testing one', () => {
  // Every new bot now gets a seeded name so it is never "Unnamed bot" — which
  // made the skill's "if a name was already chosen, skip to the check" branch
  // fire ALWAYS. The bot opened with "let's check that Bjorn works", so the name
  // read as decided before the user had seen a single alternative.
  assert.match(skill, /Offer names first/);
  assert.match(skill, /suggest_bot_names/);
  assert.match(skill, /placeholder, not a choice/);
  // Order matters, not just presence.
  const offer = skill.indexOf('suggest_bot_names');
  const check = skill.indexOf('check the name actually works');
  assert.ok(offer > -1 && check > offer, 'suggest, then verify — not the other way round');
});

test('the naming step does not explain the machinery', () => {
  // "so we can hear how Google's live transcript renders it back" is true and
  // irrelevant: the user did not ask, cannot act on it, and it turns picking a
  // name into a technical decision instead of a fun one.
  const nameStep = step('Name');
  assert.match(nameStep, /Keep the reason to yourself/);
  assert.match(nameStep, /Do NOT explain transcription, captions, or Google Meet/);
  assert.match(nameStep, /make sure I catch it when you say it/, 'give the words to use instead');
  // The agent still needs to KNOW why, or it cannot do the check.
  assert.match(nameStep, /read_transcripts/);
});

test('suggested names come from the curated pool, minus the taken ones', () => {
  // Not invented on the spot: the pool exists BECAUSE names differ in how
  // reliably the bot hears itself addressed, which is not visible from a name.
  // And two bots answering to one name makes MCP routing by name ambiguous.
  const server = readFileSync(join(root, 'electron-app/local-server.js'), 'utf8');
  const route = server.slice(server.indexOf("'/api/name-suggestions'"));
  const body = route.slice(0, route.indexOf('return;'));
  assert.match(body, /randomBotName/);
  assert.match(body, /this\.getTakenBotNames\(\)/);
  assert.match(body, /\[\.\.\.taken, \.\.\.picks\]/, 'no repeats within one list either');
  assert.match(mcp, /suggest_bot_names/);
});

test('setup joins a call in progress instead of opening a second one', () => {
  // The main button has always switched to "Add <bot> to call" when a call is
  // detected. Setup did not, so pressing it mid-call opened a brand-new Meet and
  // left the user in the wrong room — with whoever they were talking to still in
  // the old one.
  const panelJs = readFileSync(join(root, 'electron-app/renderer/panel.js'), 'utf8');
  const h = panelJs.slice(panelJs.indexOf("setupCallBtn?.addEventListener('click'"));
  const body = h.slice(0, h.indexOf('\n});'));
  assert.match(body, /const existing = detectedCallUrl;/);
  assert.match(body, /api\.send\('join-meet', existing, \{ onboardingCall: true \}\)/);
  // Only a DETECTED call counts. manualUrlEntry means the user opened the URL
  // field themselves — a request to type one, not evidence a call exists.
  // Comments stripped first: the code explains that distinction in prose, and
  // matching the prose would defeat the check.
  const code = body.replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /manualUrlEntry/);
  // And the join must reach the onboarding agent, not the ordinary one.
  const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
  assert.match(main, /ipcMain\.on\('join-meet', \(_event, meetUrl, opts\)/);
  assert.match(main, /onboardingCall: !!\(opts && opts\.onboardingCall\)/);
});

test('the skill checks for an existing call before starting one', () => {
  // Covers the hand-typed /onboarding-call path, where no button made the choice.
  const step = skill.slice(skill.indexOf('## Step 1:'), skill.indexOf('## Step 2:'));
  assert.match(step, /`get_room_info` FIRST, before `start_call`/);
  assert.match(step, /detected Google Meet URLs/);
  assert.match(step, /join_call` that room instead of creating one/);
  assert.match(step, /Setting yourself up is not a reason to move the meeting/);
});

test('whiteboard style offers describe-it, like the background step', () => {
  // Presets are a starting menu, not the limit. set_whiteboard_style takes
  // arbitrary CSS, so "make it look like a chalkboard" is the NATIVE way to use
  // the tool — and someone with a look in mind will describe it far better than
  // they can pick it out of three samples.
  const styleStep = step('Whiteboard style');
  assert.match(styleStep, /…or describe the look you want/);
  assert.match(styleStep, /equal option, not a fallback/);
  assert.match(styleStep, /Put it\s+on the board/, 'shown, not just mentioned once');
  // And a described style should be rendered back for adjustment, since the
  // first attempt at someone else's taste is rarely right.
  assert.match(styleStep, /show the same sample content in it/);
  // The reason it cannot be a grid, so nobody "fixes" it into one later.
  assert.match(styleStep, /style applies to the whole board/);
});

test('the capabilities step covers connected MCP servers, not just skills', () => {
  // A live setup listed the machine's skills and never mentioned Gmail or the
  // image generator, both connected in that very session. The bot undersold
  // itself, and the user had no way to know what was left out — which also
  // hollowed out the after-call step, since you cannot ask for an emailed
  // summary if nobody said email was available.
  const capStep = step('skills AND connected tools');
  assert.match(capStep, /Connected MCP servers/);
  assert.match(capStep, /in your own tool list/, 'the agent already has this — no discovery needed');
  assert.match(capStep, /Gmail/);
  // Named by capability, not by package: "nanobanana" tells a user nothing.
  assert.match(capStep, /what they let you DO rather than what they are\s+called/);
  assert.match(capStep, /nanobanana. tells them nothing/);

  // And the after-call step should build on it rather than asking an open question.
  const after = step('After-call routine');
  assert.match(after, /connected servers are the menu/);
  assert.match(after, /invites\s+a shrug/, 'open questions get shrugs from people who do not know the options');
});

test('the wrap-up says how to end the call, and how to invite people', () => {
  // Setup finishes and nothing indicates the call is now idle rather than
  // working. Without being told, people close the tab on the bot or sit through
  // a silence wondering whether something is still running.
  const wrap = skill.slice(skill.indexOf('## Step 6:'));
  assert.match(wrap, /Tell me when you're done and I'll drop off/);
  assert.match(wrap, /invite them in/);
  assert.match(wrap, /the call does not end itself/);
  // And a newcomer should be greeted rather than walked back through setup.
  assert.match(wrap, /you are a normal call now, not a\s+wizard/);
});

test('language is settled FIRST, before the card, when the locale is not English', () => {
  // Mechanical, not politeness: the bot hears the room by reading Meet's
  // captions, which transcribe in ONE configured language. Set wrong, Meet turns
  // correct speech into nonsense and the bot answers the nonsense. So the
  // language fallback is the one question allowed before the card — and only
  // when the computer's locale is not English or cannot be read.
  const step2 = skill.slice(skill.indexOf('## Step 2:'), skill.indexOf('## Step 3:'));
  assert.match(step2, /defaults read -g AppleLocale/, 'the locale is read, not asked');
  assert.match(step2, /\*\*English\*\*[^]*No question/, 'an English locale asks nothing');
  assert.match(step2, /\*\*Not English, or the read failed\?\*\*[^]*BEFORE the card/);
  assert.match(skill, /allowed-tools:.*Bash\(defaults read -g AppleLocale\)/);
  const lang = skill.indexOf('### Language');
  const name = skill.indexOf('### Name');
  assert.ok(lang > -1 && name > lang, 'the language reference still precedes the name one');
  assert.match(skill, /set_caption_language/);
  assert.match(skill, /allowed-tools:.*mcp__openmeetings__set_caption_language/);
});

test('the language board is usable by someone with little English', () => {
  const langStep = step('Language');
  // Numbers WERE the point — "almost anyone can say one in English". Live
  // testing killed that: repeating "one" produced nothing in the captions,
  // while "Deutsch" came through immediately. A single short word is the least
  // reliable thing a caption engine can settle on.
  //
  // The language name is better on both counts: it transcribes, and it is
  // already written in the user's own language on the board.
  assert.match(langStep, /say the language's name, as written on the board/);
  // Each language written in ITS OWN language — a list in English is unreadable
  // to exactly the people this step exists for.
  for (const endonym of ['Español', 'Français', '日本語', 'Português', 'العربية', '中文']) {
    assert.ok(langStep.includes(endonym), `${endonym} should be written in its own script`);
  }
  assert.doesNotMatch(langStep, /\| Spanish \|/, 'not the English exonyms');
  // Concrete tags, so the agent does not invent ones Meet does not accept.
  for (const tag of ['es-ES', 'ja-JP', 'cmn-Hans-CN', 'pt-BR']) {
    assert.ok(langStep.includes(tag), `${tag} should be given explicitly`);
  }
  // And the list is a shortcut, not a limit.
  assert.match(langStep, /not on the board, just set it/);
});

test('picking a language changes what the bot speaks, too', () => {
  const langStep = step('Language');
  assert.match(langStep, /switch to\s+speaking that language yourself/);
  assert.match(langStep, /prefer a voice suited to it/, 'the voice step should follow the language');
});

test('the multilingual welcome is gated on ElevenLabs being available', () => {
  // ElevenLabs voices speak other languages transparently and pronounce them
  // properly — one voice, any language. So a hello in three or four languages
  // shows a non-English speaker, by ear rather than by a sentence they cannot
  // read, that this will work for them.
  const langStep = step('Language');
  assert.match(langStep, /If ElevenLabs is available, greet them in a few languages first/);
  assert.match(langStep, /list_voices/, 'that is how availability is detected');
  // And skipped otherwise, for a concrete reason: OS voices are tied to a
  // language, so Spanish through an English system voice sounds mangled and
  // advertises the opposite of the point.
  assert.match(langStep, /Skip it when there is no ElevenLabs key/);
  assert.match(langStep, /mangled\s+accent/);
});
