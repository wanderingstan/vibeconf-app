// caption-replay.test.mjs — regression tests for #12/#402: Meet re-rendering
// the caption container used to hand every historical turn a FRESH scraper
// turnId, and the old ingest matched by turnId (with a fingerprint/alias
// fallback), so a re-render could re-ingest history as brand-new speech and
// wait_for_speech would re-deliver a growing prefix of the whole call.
//
// The fix (2026-08-14, Stan): stop keying identity on the scraper's turnId
// at all. Meet's own behavior guarantees an invariant per PARTICIPANT: it
// never revises an older turn of theirs, and never touches another
// participant's turn — it only ever appends to a participant's own latest
// turn. So updateTurns() tracks, per speaker, how many turns they've
// produced (a count) and a pointer to the current/open one, and ignores
// turnId entirely. A re-render changes every turnId but never a speaker's
// turn count or content, so there is no identity to lose — replay simply
// cannot reproduce the bug anymore, by construction, however the ids churn.
//
// Run: node --test tests/   (or `pnpm test:unit`)
//
// LIVE REPRODUCTION (2026-08-14, verified with Stan): these are all unit
// tests against synthetic batches — none of them drive an actual Google Meet
// re-render. To force a REAL one for live/manual testing, open DevTools on
// the bot's Meet BrowserView (`scripts/dev.sh --devtools`) and run:
//
//   document.querySelector('div[role="region"][aria-label="Captions"]').innerHTML = ''
//
// This empties the live captions region (keeping the container node itself).
// Confirmed live: Meet notices within ~10s and self-heals, rebuilding the
// region with entirely fresh DOM nodes/turnIds — exactly the container
// re-render this fix defends against, and more aggressive than anything
// inferred from the organic bug reports. Watch the app's session log
// (`get_session_log`) for `[caption-health] turnNodes` dropping to 0 and
// bouncing back, and confirm no duplicate `[delivered]` lines or `#12-diag`/
// replay-alarm hits follow. If this ever becomes an automated (not just
// unit) test, this is the mechanism to drive it — e.g. via inspect_dom/CDP
// against the real Meet page rather than synthetic updateTurns() batches.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('../electron-app/local-server.js'); // registers globalThis.LocalServer
const LocalServer = globalThis.LocalServer;

function makeServer() {
  const s = new LocalServer({ port: 0 });
  s.setRoom('test-room');
  return s;
}

// Simulates Meet's caption container: an ordered list of rows (one per DOM
// child), growing over the call. Every `feed()` call re-sends the FULL
// current snapshot — exactly the contract CaptionScraper honors in
// google-meet-provider.js (it re-reads and re-sends every visible child on
// every poll, never a delta). `turnIdBase` lets a "re-render" hand out an
// entirely fresh id range for the identical rows, proving the fix doesn't
// care.
function makeFeed(s) {
  let rows = [];
  const feed = (turnIdBase = 1) => {
    s.updateTurns(rows.map((r, i) => ({ turnId: turnIdBase + i, speaker: r.speaker, text: r.text })));
  };
  return {
    // Append a new row (a new turn starts) and send the full snapshot.
    say(speaker, text, turnIdBase) { rows.push({ speaker, text }); feed(turnIdBase); },
    // Extend that speaker's most recent row — simulates Meet still typing.
    grow(speaker, text, turnIdBase) {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].speaker === speaker) { rows[i].text = text; break; }
      }
      feed(turnIdBase);
    },
    // Re-send the current rows verbatim (or cosmetically mutated) under a
    // fresh turnId range — a container re-render.
    rerender(turnIdBase, mutate) {
      if (mutate) rows = rows.map((r) => ({ ...r, text: mutate(r.speaker, r.text) }));
      feed(turnIdBase);
    },
    // #389: Meet drops the oldest rows out of the caption region on a long
    // call — the snapshot SHRINKS, without any row's content changing.
    prune(count, turnIdBase) { rows = rows.slice(count); feed(turnIdBase); },
    // #389: a rejoin empties the pane entirely; the server-side state is
    // untouched, so the next snapshot starts from scratch.
    wipe(turnIdBase) { rows = []; feed(turnIdBase); },
    rows: () => rows,
  };
}

const stamps = (s) => new Map([...s.turns].map(([id, t]) => [id, t.lastUpdated]));
const redelivered = (s, snap) =>
  [...s.turns].filter(([id, t]) => t.lastUpdated !== snap.get(id) || !snap.has(id));
const tick = () => new Promise((r) => setTimeout(r, 2)); // clear the ms boundary

test('turnId churn from a container re-render is a complete non-event', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'Hi Jimmy, can you summarize the history of the site?', 1);
  feed.say('Kate', 'I think brighter colors would work better here.', 1);
  feed.say('Stan', 'Yeah, and check the accessibility contrast too.', 1);
  feed.say('Kate', 'Sounds good, let us', 1);
  assert.equal(s.turns.size, 4);
  const snap = stamps(s);

  // Re-render: identical content, entirely fresh turnIds.
  feed.rerender(101);
  assert.equal(s.turns.size, 4, 'replay must not create new turns');
  assert.deepEqual(redelivered(s, snap), [], 'replay is invisible — nothing re-surfaces to waiters');

  // The live turn keeps growing — still lands on the same original turn.
  feed.grow('Kate', 'Sounds good, let us try the green palette next.', 101);
  assert.equal(s.turns.size, 4);
  const grown = [...s.turns.values()].find((t) => /green palette/.test(t.text));
  assert.ok(grown, 'growth after replay lands on the original turn, not a new one');
});

test('a live turn that GREW during the re-render still lands on the original', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'First settled thing that was said here.', 1);
  feed.say('Kate', 'Second settled thing that was said here.', 1);
  feed.say('Kate', 'And the live turn was mid-sentence when', 1);
  // Replay where the live turn's text has grown past what we stored — Meet's
  // re-render snapshot can lag or lead the live edit by a few words.
  feed.rerender(101, (speaker, text) =>
    text.startsWith('And the live turn') ? text + ' the container re-rendered.' : text);
  assert.equal(s.turns.size, 3, 'grown live turn must update in place, not duplicate');
  const kate = [...s.turns.values()].find((t) => /re-rendered/.test(t.text));
  assert.ok(kate);
});

test('genuine repeated utterance by the same speaker is NOT swallowed', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Kate', 'Yeah.', 1);
  feed.say('Stan', 'So what do we think about the tagline?', 1);
  // Minutes later Kate says the exact same thing again — a genuinely NEW row.
  feed.say('Kate', 'Yeah.', 1);
  assert.equal(s.turns.size, 3, 'a real repeated utterance is a distinct new turn');
});

test('punctuation/case-only re-render does not re-deliver history', async () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'Hi Jimmy, can you summarize the history of the site?', 1);
  feed.say('Kate', 'I think brighter colors would work better here.', 1);
  feed.say('Stan', 'Yeah, and check the accessibility contrast too.', 1);
  feed.say('Kate', 'Sounds good, let us try the green palette.', 1);
  const snap = stamps(s);
  await tick();

  feed.rerender(101, (speaker, text) =>
    text.replace(/,/g, speaker === 'Stan' ? ' —' : '').replace(/\.$/, '').replace(/\s+/g, ' '));
  assert.equal(s.turns.size, 4, 'no duplicate inserts');
  assert.deepEqual(redelivered(s, snap), [], 'cosmetic revision is not new speech');

  await tick();
  feed.grow('Kate', 'Sounds good, let us try the green palette next week.', 101);
  assert.equal(redelivered(s, snap).length, 1, 'genuine growth still re-surfaces');
});

test('a re-render mid-call delivers only the new turn to a waiter', async () => {
  const s = makeServer();
  const feed = makeFeed(s);
  for (let n = 1; n <= 12; n++) {
    const speaker = n % 2 ? 'Stan' : 'Kate';
    feed.say(speaker, `Point number ${n} about the redesign, roughly.`, 1);
    await tick();
  }
  const cursor = new Date().toISOString();
  await tick();

  // Container re-render: the whole call replays under fresh ids with
  // cosmetic differences, PLUS one genuinely new line from Kate.
  feed.rerender(500, (speaker, text) => text.replace(/,/g, '').replace(/\.$/, '') + '!');
  feed.say('Kate', 'And one brand new thing nobody has said yet.', 500);

  const fresh = s._entriesSince(cursor);
  assert.equal(fresh.length, 1, `waiter must see 1 new turn, saw ${fresh.length}`);
  assert.match(fresh[0].text, /brand new thing/);

  // A second poll from the updated cursor (still replaying, no new content) sees nothing.
  await tick();
  const afterCursor = new Date().toISOString();
  feed.rerender(700);
  assert.equal(s._entriesSince(afterCursor).length, 0, 'no re-delivery on the next poll');
});

test('two participants interleaving does not confuse per-speaker identity', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Seth', 'There is Jimmy, we need quorum, come on Pepper.', 1);
  feed.say('Stan', 'Yeah, that is southwest Colorado for sure.', 1);
  feed.say('Seth', 'I was training for a century so I did a sixty mile ride.', 1);
  feed.say('Stan', 'Nice, I bet that was hot out there.', 1);
  assert.equal(s.turns.size, 4);

  // Re-render under fresh ids — must not create or drop anything.
  feed.rerender(101);
  assert.equal(s.turns.size, 4);
  const snap = stamps(s);
  feed.rerender(201);
  assert.deepEqual(redelivered(s, snap), [], 'a second replay is still a non-event');
});

test('a participant can grow their turn after someone else has spoken since (the QED case)', () => {
  // The insight this design is built on: Meet only ever appends to a
  // speaker's OWN latest turn — it does not matter that Stan's line is no
  // longer the visually-last row once Seth has spoken.
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Seth', 'Hi', 1);
  feed.say('Stan', 'Whatsup?', 1);
  // Seth's turn grows even though it is not the newest row overall.
  s.updateTurns([
    { turnId: 1, speaker: 'Seth', text: 'Hi there' },
    { turnId: 2, speaker: 'Stan', text: 'Whatsup?' },
  ]);
  const seth = [...s.turns.values()].find((t) => t.speaker === 'Seth');
  assert.equal(seth.text, 'Hi there', "Seth's turn grows even though Stan's row is below it");
  const stan = [...s.turns.values()].find((t) => t.speaker === 'Stan');
  assert.equal(stan.text, 'Whatsup?');
  assert.equal(s.turns.size, 2, 'no duplicate turns created');
});

test('room reset clears per-speaker turn tracking', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'Something from the first call entirely.', 1);
  feed.say('Stan', 'More from the first call to reach batch size.', 1);
  feed.say('Stan', 'Third line from the first call here.', 1);
  assert.equal(s.turns.size, 3);

  s.setRoom('second-room');
  assert.equal(s.turns.size, 0);
  assert.equal(s._speakerTurnCount.size, 0, 'per-speaker counts reset with the room');
  s.updateTurns([{ turnId: 11, speaker: 'Stan', text: 'Something from the first call entirely.' }]);
  assert.equal(s.turns.size, 1, 'new room = fresh identity space, not aliased to the old call');
});

test('a growing open turn never gets pruned out from under itself', () => {
  const s = makeServer();
  s.maxTurns = 4;
  const feed = makeFeed(s);
  // Kate keeps one long-running open turn while Stan racks up settled ones,
  // pushing the map past maxTurns — Kate's open turn must survive the prune.
  feed.say('Kate', 'K', 1);
  for (let n = 1; n <= 8; n++) feed.say('Stan', `Line ${n} spoken during the pruning test call.`, 1);
  assert.ok(s.turns.size <= 4, 'map stays bounded');
  feed.grow('Kate', 'K, and one more thing.', 1);
  const kate = [...s.turns.values()].find((t) => t.speaker === 'Kate');
  assert.equal(kate.text, 'K, and one more thing.', "Kate's open turn survived the prune and still grows");
});

// ---------------------------------------------------------------------------
// #12-diag: a pure-logging signal (no effect on ingest) so a live test can
// confirm it actually exercised a container re-render, not just that the
// call stayed healthy for unrelated reasons.
// ---------------------------------------------------------------------------

function captureLogs(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try { fn(); } finally { console.log = orig; }
  return lines;
}

test('#12-diag fires on a re-render (many unseen turnIds, no new turns)', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'First thing that was said here.', 1);
  feed.say('Kate', 'Second thing that was said here.', 1);
  feed.say('Stan', 'Third thing that was said here.', 1);
  feed.say('Kate', 'Fourth thing that was said here.', 1);

  const lines = captureLogs(() => feed.rerender(101));
  assert.ok(lines.some((l) => l.includes('#12-diag') && l.includes('container re-render observed')),
    'diagnostic should fire when a burst of unseen turnIds carries no new turns');
});

test('#12-diag stays silent on ordinary new speech', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  const lines = captureLogs(() => {
    feed.say('Stan', 'First thing that was said here.', 1);
    feed.say('Kate', 'Second thing that was said here.', 1);
    feed.say('Stan', 'Third thing that was said here.', 1);
  });
  assert.ok(!lines.some((l) => l.includes('#12-diag')), 'ordinary new turns must not be mistaken for a re-render');
});

// ---------------------------------------------------------------------------
// #389 — the caption pane SHRINKS. The #12 fix assumed a speaker's visible
// turn count could only ever grow, and skipped the whole batch (before
// updating any state) when it didn't. Meet prunes old rows on a long call and
// a rejoin empties the pane, so the count dropped below the high-water mark
// and could never climb back: that speaker went permanently unheard for the
// rest of the call, with only a console.warn to show for it. Observed live on
// 2026-08-15 — 561 consecutive skipped batches for one participant over ~45
// minutes, while everyone else came through fine.
// ---------------------------------------------------------------------------

test('#389: speech after Meet prunes old caption rows is still heard', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'One, said early in a very long call.', 1);
  feed.say('Stan', 'Two, said early in a very long call.', 1);
  feed.say('Stan', 'Three, which is still on screen.', 1);
  assert.equal(s.turns.size, 3);

  // Meet drops the two oldest rows; Stan's visible count falls 3 -> 1.
  feed.prune(2, 50);
  // ...and then he says something new.
  feed.say('Stan', 'Four, said AFTER the prune.', 60);

  const texts = [...s.turns.values()].filter((t) => t.speaker === 'Stan').map((t) => t.text);
  assert.ok(texts.includes('Four, said AFTER the prune.'),
    'post-prune speech must be ingested, not skipped forever');
});

test('#389: pruning re-anchors without re-ingesting the rows that survived', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'One, said early in a very long call.', 1);
  feed.say('Stan', 'Two, said early in a very long call.', 1);
  feed.say('Stan', 'Three, which is still on screen.', 1);
  const before = s.turns.size;

  feed.prune(2, 50); // 'Three' survives, and must NOT come back as a new turn
  assert.equal(s.turns.size, before, 'a surviving row is re-anchored, not re-created');
});

test('#389: only the pruned speaker is affected; others keep flowing', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'Stan talks a lot on this call.', 1);
  feed.say('Stan', 'Stan again, second turn here.', 1);
  feed.say('Kate', 'Kate has said one thing.', 1);

  feed.prune(2, 50); // drops both of Stan's rows, keeps Kate's
  feed.say('Kate', 'Kate says a second thing.', 60);
  feed.say('Stan', 'Stan speaks again after the prune.', 70);

  const texts = [...s.turns.values()].map((t) => t.text);
  assert.ok(texts.includes('Kate says a second thing.'), "Kate's speech is unaffected");
  assert.ok(texts.includes('Stan speaks again after the prune.'), 'Stan recovers too');
});

test('#389: a rejoin empties the pane — hearing resumes rather than deadlocking', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  for (let n = 1; n <= 4; n++) feed.say('Stan', `Turn ${n}, before the rejoin.`, 1);

  // The rejoin resets Meet's pane but NOT the server-side counters, which is
  // what used to wedge this permanently (knownCount=4 vs n=0, forever).
  feed.wipe(100);
  feed.say('Stan', 'First thing said after the rejoin.', 110);

  const texts = [...s.turns.values()].map((t) => t.text);
  assert.ok(texts.includes('First thing said after the rejoin.'),
    'post-rejoin speech must be heard — the old guard skipped it forever');
});

test('#389: a lost anchor must not overwrite the pre-gap turn with the post-gap speech', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  for (let n = 1; n <= 4; n++) feed.say('Stan', `Turn ${n}, before the rejoin.`, 1);
  feed.wipe(100);
  feed.say('Stan', 'First thing said after the rejoin.', 110);

  const texts = [...s.turns.values()].filter((t) => t.speaker === 'Stan').map((t) => t.text);
  assert.ok(texts.includes('Turn 4, before the rejoin.'),
    'the pre-gap open turn is history — rebinding the stale open pointer must not rewrite it');
  assert.equal(s.turns.size, 5, 'post-gap speech is a NEW turn, not a mutation of an old one');
});

test('#389: a prune plus open-turn growth in the same snapshot still anchors', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  feed.say('Stan', 'One, said early in a very long call.', 1);
  feed.say('Stan', 'Two, said early in a very long call.', 1);
  feed.say('Stan', 'Three, which is still', 1);

  // ONE batch in which Meet both dropped the two oldest rows and kept typing
  // the open turn — the feed helpers send after every step, so build the
  // combined snapshot by hand.
  s.updateTurns([{ turnId: 50, speaker: 'Stan', text: 'Three, which is still on screen and growing.' }]);

  const texts = [...s.turns.values()].map((t) => t.text);
  assert.ok(texts.includes('Three, which is still on screen and growing.'), 'growth is applied');
  assert.equal(s.turns.size, 3, 'the grown open turn is re-anchored, not duplicated');
  const errs = (s.errors || []).map((e) => (typeof e === 'string' ? e : e.message || ''));
  assert.ok(!errs.some((m) => m.includes('#389')),
    'nothing was missed here — a grown open turn must anchor, not raise a lost-anchor error');
});

test('#389: losing the anchor entirely raises a visible error, not just a warning', () => {
  const s = makeServer();
  const feed = makeFeed(s);
  for (let n = 1; n <= 4; n++) feed.say('Stan', `Turn ${n}, before the rejoin.`, 1);
  feed.wipe(100);
  feed.say('Stan', 'First thing said after the rejoin.', 110);

  const errs = (s.errors || []).map((e) => (typeof e === 'string' ? e : e.message || ''));
  assert.ok(errs.some((m) => m.includes('#389')),
    'a silently-missed gap must surface through addError, not only console.warn');
});

// ── #389 → #12: an anchor loss must not replay the pane ──────────────────────
//
// Found live on eec-hqcw-wbm-20260911T125930Z, 2026-09-11:
//
//   08:13:55.772 ⚠️  [caption] lost anchor for Stan James (24 -> 23)
//                — ingesting the visible rows as new speech
//   08:13:56.828 🔁 [#12] REPLAY DELIVERED: 22 entries the agent had already
//                been given (reason=silence, session total 22)
//
// One second apart, same speaker, one occurrence of each in the whole call.
// The anchor-loss recovery set `rebased = 0`, so every visible row for that
// speaker was re-ingested as new speech with a fresh lastUpdated — passing the
// `since` filter legitimately and re-delivering most of the call to the agent.
//
// The fix anchors on a second source of truth: _deliveredFps, the record of
// what has actually been handed to the agent. Rows already delivered are
// rebased past instead of replayed.
test('#389: losing the anchor re-delivers only genuinely new rows, not the whole pane', async () => {
  const s = makeServer();
  const feed = makeFeed(s);

  // A stretch of call, all of it already handed to the agent.
  const said = [
    'Can you resolve issue seventy three on the app for me please',
    'So do we know what happened, did it lose track of which bots were in the call',
    'So then what explains the times when the bots were talking over each other',
    'Yeah let us think about this, one approach would be that the winner acts',
  ];
  for (const text of said) { feed.say('Stan', text, 1); await tick(); }
  s._auditDelivery(
    said.map((text) => ({ participantName: 'Stan', text })),
    'silence',
  );
  assert.equal(s.turns.size, 4);

  const cursor = new Date().toISOString();
  await tick();

  // The snapshot SHRINKS and, in the same batch, the open turn is replaced by
  // unrelated text — so re-anchoring on the held turn fails. That is the branch
  // that used to set rebased = 0 and replay everything still on screen.
  // Sent directly rather than through makeFeed: both changes must land in ONE
  // snapshot, which is what makes the anchor unrecoverable.
  const shrunk = [
    { turnId: 900, speaker: 'Stan', text: said[1] },
    { turnId: 901, speaker: 'Stan', text: said[2] },
    { turnId: 902, speaker: 'Stan', text: 'Something else entirely, unrelated to the held turn' },
  ];
  s.updateTurns(shrunk);

  const fresh = s._entriesSince(cursor);
  const texts = fresh.map((e) => e.text);
  assert.equal(
    fresh.length, 1,
    `anchor loss must surface only the new row, surfaced ${fresh.length}: ${JSON.stringify(texts)}`,
  );
  assert.match(texts[0], /Something else entirely/);

  // And nothing the agent already heard came back.
  for (const old of said) {
    assert.ok(!texts.includes(old), `re-delivered an already-heard line: ${old}`);
  }
});

// ── #389 → #12: the delivered-row anchor must not match on a short line ──────
//
// _deliveredFps holds EVERY delivered utterance: the `auditable` length gate in
// _auditDelivery guards its REPEAT warning, not the insertion. So "Yeah",
// "Right?" and friends sit in the map for the whole call, and a fingerprint
// match on one identifies nothing.
//
// That turns the anchor-loss recovery inside out. The scan runs from the END,
// so a FRESH short line at the bottom of the pane anchors at the last row,
// rebases past everything visible, and the genuinely new speech above it is
// dropped without a word — #389's own failure mode, minus the warning that
// would have revealed it. Caught reviewing the fix for it.
//
// Mutation-checked: drop the length gate and this fails with ["Yeah"] as the
// only entry to surface.
test('#389: a repeated short utterance must not anchor away genuinely new speech', async () => {
  const s = makeServer();
  const feed = makeFeed(s);

  // "Yeah" goes out to the agent early, among ordinary long turns.
  const early = [
    'Can you resolve issue seventy three on the app for me please',
    'Yeah',
    'So do we know what happened, did it lose track of which bots were in the call',
    'Right, that makes sense now that you have explained it that way to me',
  ];
  for (const text of early) { feed.say('Stan', text, 1); await tick(); }
  s._auditDelivery(early.map((text) => ({ participantName: 'Stan', text })), 'silence');

  const cursor = new Date().toISOString();
  await tick();

  // The pane shrinks (4 -> 3) and the held open turn is gone, so re-anchoring
  // fails: the lossy branch. It happens to END on a brand-new "Yeah", the same
  // normalized text delivered minutes ago. Above it sits real, never-delivered
  // speech, which is what has to survive.
  s.updateTurns([
    { turnId: 900, speaker: 'Stan', text: 'So then what explains the times the bots talked over each other' },
    { turnId: 901, speaker: 'Stan', text: 'This is brand new speech the agent has never been given' },
    { turnId: 902, speaker: 'Stan', text: 'Yeah' },
  ]);

  const texts = s._entriesSince(cursor).map((e) => e.text);
  assert.ok(texts.some((t) => /talked over each other/.test(t)),
    `new speech was swallowed by a stale short-utterance match; surfaced ${JSON.stringify(texts)}`);
  assert.ok(texts.some((t) => /brand new speech/.test(t)),
    `new speech was swallowed by a stale short-utterance match; surfaced ${JSON.stringify(texts)}`);
});

// The other half of the same review. Finding a delivered row MID-pane says
// nothing about the rows pruned off the TOP: those are gone, and if the agent
// never polled them they are gone unheard. Suppressing #389's addError on that
// evidence restores the exact silence #389 was filed about.
//
// Only the OLDEST visible row being delivered settles it, because delivery is
// cumulative against a monotonic cursor: if row 0 reached the agent, everything
// older than row 0 reached it too.
test('#389: rebasing mid-pane still raises the alarm when the top was pruned unheard', async () => {
  const s = makeServer();
  const feed = makeFeed(s);

  const said = [
    'The first thing they said, which the agent never actually received at all',
    'The second thing they said, also never handed over to the agent anywhere',
    'The third thing they said, likewise never delivered to the agent at all',
    'A line that genuinely did reach the agent before the pane pruned itself',
    'And the open turn, still being typed when the pane pruned underneath it',
  ];
  for (const text of said) { feed.say('Stan', text, 1); await tick(); }
  // ONLY said[3] ever reached the agent. said[0..2] scrolled past unheard.
  s._auditDelivery([{ participantName: 'Stan', text: said[3] }], 'silence');
  await tick();

  // Pane shrinks 5 -> 3 and the open turn (said[4]) is gone, so the held-turn
  // anchor fails. said[3] is visible and delivered, so the rebase succeeds —
  // but said[0..2] are gone from the pane and were never heard.
  s.updateTurns([
    { turnId: 900, speaker: 'Stan', text: said[2] },
    { turnId: 901, speaker: 'Stan', text: said[3] },
    { turnId: 902, speaker: 'Stan', text: 'Something else entirely, unrelated to the held turn' },
  ]);

  const errs = (s.errors || []).map((e) => (typeof e === 'string' ? e : e.message || ''));
  assert.ok(errs.some((m) => m.includes('#389')),
    'a gap above the rebase point must still surface through addError, not vanish quietly');
});

// ── lost anchor: a row Meet re-rendered with its start cut off ───────────────
//
// Found live on bot2 (vibeconf-stan), 2026-12-16:
//
//   11:02:07 📨 [delivered] Stan James: "Um, yeah, but we know there's a catch
//            with setting the display name. Google meet might not allow that,
//            but we're working towards it"
//   11:03:01 ⚠️  [caption] lost anchor for Stan James (3 -> 1), ingesting the
//            visible rows as new speech
//   11:03:02 📨 [delivered] Stan James: "Google meet might not allow that, but
//            we're working towards it."
//
// The one row left on screen was the delivered line minus its first sentence,
// so it fingerprinted as new and went to the agent a second time. Rows
// re-ingested after a lost anchor now hold back words the agent was already
// given for that speaker in the last two minutes.
test('lost anchor: a re-rendered tail of a delivered line is not delivered again', async () => {
  const s = makeServer();
  const feed = makeFeed(s);
  const stan = 'Stan James';
  const earlier = [
    'So can you put the list of open items on the whiteboard for us',
    'And the second one is about the display name the bots show in the call',
  ];
  const full = "Um, yeah, but we know there's a catch with setting the display name. "
    + "Google meet might not allow that, but we're working towards it";
  for (const text of [...earlier, full]) { feed.say(stan, text, 1); await tick(); }
  s._auditDelivery([...earlier, full].map((text) => ({ participantName: stan, text })), 'silence');

  const cursor = new Date().toISOString();
  await tick();

  // 3 -> 1: only the tail of the open turn is left on screen.
  const tail = "Google meet might not allow that, but we're working towards it.";
  s.updateTurns([{ turnId: 900, speaker: stan, text: tail }]);
  let texts = s._entriesSince(cursor).map((e) => e.text);
  assert.deepEqual(texts, [], `already-delivered words went out again: ${JSON.stringify(texts)}`);

  // When Stan keeps talking in that row, only the new words go out.
  await tick();
  s.updateTurns([{ turnId: 900, speaker: stan, text: tail + ' And then we can test it on Zoom.' }]);
  texts = s._entriesSince(cursor).map((e) => e.text);
  assert.deepEqual(texts, ['And then we can test it on Zoom.']);
});

test('lost anchor: a new row that only shares a few words with delivered speech goes through whole', async () => {
  const s = makeServer();
  const feed = makeFeed(s);
  const said = [
    'Can you resolve issue seventy three on the app for me please',
    'Yeah, but we are working towards it and it should land this week',
  ];
  for (const text of said) { feed.say('Stan', text, 1); await tick(); }
  s._auditDelivery(said.map((text) => ({ participantName: 'Stan', text })), 'silence');
  const cursor = new Date().toISOString();
  await tick();

  // 2 -> 1, anchor lost. The row starts with words from a delivered line but
  // stops matching mid-sentence: it is new speech and must not be trimmed.
  const fresh = 'Yeah, but we are going to need a different plan for Teams';
  s.updateTurns([{ turnId: 900, speaker: 'Stan', text: fresh }]);
  const texts = s._entriesSince(cursor).map((e) => e.text);
  assert.deepEqual(texts, [fresh]);
});
