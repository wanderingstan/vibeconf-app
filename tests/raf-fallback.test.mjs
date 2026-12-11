// raf-fallback.test.mjs: requestAnimationFrame callbacks keep running when the
// page stops getting animation frames.
//
// The 2026-12-11 Ted incident: with the bot's macOS account logged in but not at
// the screen, native requestAnimationFrame stopped firing while timers and the
// camera kept running, and WhatsApp sent no video. installRafFallback runs the
// waiting callbacks from a timer during such a stall.
//
// page-inject.js is a browser-context IIFE (not importable), so this pulls the
// pure installRafFallback function out of the source and drives it with a fake
// window whose frames, clock and timer the test controls.
// Run: node --test tests/   (or `pnpm test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'packages/calls/inject/page-inject.js'), 'utf8');
const fnSrc = /\n {2}function installRafFallback\([\s\S]*?\n {2}\}\n/.exec(src);
assert.ok(fnSrc, 'installRafFallback not found in page-inject.js');
// eslint-disable-next-line no-new-func
const installRafFallback = new Function(`${fnSrc[0]}\nreturn installRafFallback;`)();

function fakeWindow() {
  let clock = 0;
  let nativeId = 0;
  const frameQueue = new Map(); // native id -> cb
  const win = {
    timers: [],
    thrown: [],
    performance: { now: () => clock },
    requestAnimationFrame(cb) { nativeId++; frameQueue.set(nativeId, cb); return nativeId; },
    cancelAnimationFrame(id) { frameQueue.delete(id); },
    setInterval(fn, ms) { win.timers.push({ fn, ms }); return win.timers.length; },
    setTimeout(fn) { try { fn(); } catch (e) { win.thrown.push(e); } },
    advance(ms) { clock += ms; },
    // One native frame: runs every callback queued before it, like a browser.
    frame() {
      const batch = [...frameQueue.values()];
      frameQueue.clear();
      for (const cb of batch) cb(clock);
    },
    tick() { for (const t of win.timers) t.fn(); },
  };
  return win;
}

function setup(opts) {
  const win = fakeWindow();
  const logs = [];
  const api = installRafFallback(win, { log: (m) => logs.push(m), ...opts });
  return { win, logs, api };
}

test('native frames run callbacks; the timer stays out of the way', () => {
  const { win, logs } = setup();
  const runs = [];
  win.requestAnimationFrame((t) => runs.push(['a', t]));
  win.advance(16);
  win.tick(); // frames are recent: no flush
  win.frame();
  assert.deepEqual(runs, [['a', 16]]);
  win.advance(16);
  win.tick();
  win.frame();
  assert.equal(runs.length, 1, 'a callback runs once');
  assert.deepEqual(logs, []);
});

test('during a stall the timer runs waiting callbacks once each, in order', () => {
  const { win, logs, api } = setup();
  win.frame(); // heartbeat at t=0
  const runs = [];
  win.requestAnimationFrame((t) => runs.push(['a', t]));
  win.requestAnimationFrame((t) => runs.push(['b', t]));
  win.advance(50);
  win.tick();
  assert.deepEqual(runs, [], 'no flush before stallMs');
  win.advance(60);
  win.tick();
  assert.deepEqual(runs, [['a', 110], ['b', 110]]);
  assert.equal(api.isStalled(), true);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /no animation frames for 100ms/);
  win.frame(); // a late native frame must not run them again
  assert.equal(runs.length, 2);
});

test('a callback that asks for the next frame runs on the next tick, not the same one', () => {
  const { win } = setup();
  let count = 0;
  const loop = () => { count++; win.requestAnimationFrame(loop); };
  win.requestAnimationFrame(loop);
  win.advance(200);
  win.tick();
  assert.equal(count, 1);
  win.advance(33);
  win.tick();
  assert.equal(count, 2);
});

test('cancelAnimationFrame cancels both the native request and the fallback', () => {
  const { win } = setup();
  const runs = [];
  const id = win.requestAnimationFrame(() => runs.push('x'));
  win.cancelAnimationFrame(id);
  win.frame();
  win.advance(200);
  win.tick();
  assert.deepEqual(runs, []);
});

test('when native frames return, the stall ends and is logged once', () => {
  const { win, logs, api } = setup();
  win.advance(200);
  win.tick();
  win.tick();
  assert.equal(api.isStalled(), true);
  win.frame(); // heartbeat fires
  assert.equal(api.isStalled(), false);
  assert.equal(logs.length, 2);
  assert.match(logs[1], /animation frames are back/);
});

test('a throwing callback does not stop the others', () => {
  const { win } = setup();
  const runs = [];
  win.requestAnimationFrame(() => { throw new Error('boom'); });
  win.requestAnimationFrame(() => runs.push('after'));
  win.advance(200);
  win.tick();
  assert.deepEqual(runs, ['after']);
  assert.equal(win.thrown.length, 1);
});

test('installs nothing without a native requestAnimationFrame', () => {
  assert.equal(installRafFallback({ performance: { now: () => 0 } }), null);
});
