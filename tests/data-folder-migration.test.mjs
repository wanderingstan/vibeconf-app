// The one-time move from the "Vibeconferencing" data folder to "Open Meetings".
// Everything runs in throwaway folders; nothing touches the real data folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  migrateDataFolder, runStartupMigration, migrationPending, claudeProjectName, DECLINED_MARKER,
  parseAskAnswer,
} = require('../electron-app/data-folder-migration.js');

const quiet = () => {};

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'om-migrate-'));
  const appData = path.join(home, 'Library', 'Application Support');
  const oldDir = path.join(appData, 'Vibeconferencing');
  const newDir = path.join(appData, 'Open Meetings');
  const agentDir = path.join(oldDir, 'profiles', 'bot2', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'config.json'), JSON.stringify({ portBase: 7865 }));
  fs.writeFileSync(path.join(oldDir, 'profiles', 'bot2', 'Cookies'), 'cookie-db');
  fs.writeFileSync(path.join(agentDir, 'config.json'), JSON.stringify({
    agentSessionCache: {
      [`${agentDir}\njimmy`]: 'sess-1',
      '/somewhere/else\nother': 'sess-2',
    },
  }));
  const projects = path.join(home, '.claude', 'projects');
  const oldProject = path.join(projects, claudeProjectName(agentDir));
  fs.mkdirSync(oldProject, { recursive: true });
  fs.writeFileSync(path.join(oldProject, 'sess-1.jsonl'), '{}\n');
  return { home, appData, oldDir, newDir, agentDir, projects, oldProject };
}

test('moves the folder, leaves a link behind, and keeps everything in it', () => {
  const f = fixture();
  const r = migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  assert.equal(r.migrated, true);
  assert.equal(fs.readFileSync(path.join(f.newDir, 'profiles', 'bot2', 'Cookies'), 'utf8'), 'cookie-db');
  assert.ok(fs.lstatSync(f.oldDir).isSymbolicLink(), 'the old path is a link now');
  assert.equal(fs.realpathSync(f.oldDir), fs.realpathSync(f.newDir));
  // An old path still reads, through the link.
  assert.equal(fs.readFileSync(path.join(f.oldDir, 'profiles', 'bot2', 'Cookies'), 'utf8'), 'cookie-db');
});

test('re-keys session caches that embed the old path, and only those', () => {
  const f = fixture();
  migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  const cfg = JSON.parse(fs.readFileSync(path.join(f.newDir, 'profiles', 'bot2', 'agent', 'config.json'), 'utf8'));
  const newAgentDir = path.join(f.newDir, 'profiles', 'bot2', 'agent');
  assert.deepEqual(cfg.agentSessionCache, {
    [`${newAgentDir}\njimmy`]: 'sess-1',
    '/somewhere/else\nother': 'sess-2',
  });
});

test('links Claude Code history under the new path name, without moving it', () => {
  const f = fixture();
  const r = migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  assert.equal(r.claudeLinks, 1);
  const newAgentDir = path.join(f.newDir, 'profiles', 'bot2', 'agent');
  const linked = path.join(f.projects, claudeProjectName(newAgentDir));
  assert.ok(fs.lstatSync(linked).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(linked, 'sess-1.jsonl')));
  assert.ok(fs.lstatSync(f.oldProject).isDirectory(), 'the original stays where it was');
});

test('runs once: a second start finds the link and does nothing', () => {
  const f = fixture();
  migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  const again = migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  assert.deepEqual(again, { migrated: false, reason: 'already-migrated' });
  assert.equal(migrationPending({ appData: f.appData, userData: f.newDir }), false);
});

test('never merges into a new folder that already holds data', () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.newDir, 'profiles'), { recursive: true });
  const r = migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  assert.equal(r.reason, 'both-have-data');
  assert.ok(fs.lstatSync(f.oldDir).isDirectory() && !fs.lstatSync(f.oldDir).isSymbolicLink());
});

test('parks a near-empty new folder (made before the move) instead of deleting it', () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.newDir, 'Crashpad'), { recursive: true });
  const r = migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  assert.equal(r.migrated, true);
  const parked = fs.readdirSync(f.appData).filter((n) => n.startsWith('Open Meetings.pre-migration-'));
  assert.equal(parked.length, 1);
  assert.ok(fs.existsSync(path.join(f.appData, parked[0], 'Crashpad')));
});

test('a fresh install with no old folder does nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'om-migrate-'));
  const appData = path.join(home, 'AS');
  assert.equal(runStartupMigration({ appData, userData: path.join(appData, 'Open Meetings'), log: quiet,
    ask: () => { throw new Error('must not ask'); } }), 'none');
});

test('on macOS it asks first; "Move my bots" moves', () => {
  const f = fixture();
  let asked = 0;
  const r = runStartupMigration({ appData: f.appData, userData: f.newDir, platform: 'darwin', env: {},
    ask: () => { asked++; return 'move'; }, log: quiet });
  assert.equal(asked, 1);
  assert.equal(r, 'moved');
  assert.ok(fs.lstatSync(f.oldDir).isSymbolicLink());
});

test('"Start fresh" leaves the old data alone and is not asked again', () => {
  const f = fixture();
  const r = runStartupMigration({ appData: f.appData, userData: f.newDir, platform: 'darwin', env: {},
    ask: () => 'fresh', log: quiet });
  assert.equal(r, 'fresh');
  assert.ok(fs.existsSync(path.join(f.newDir, DECLINED_MARKER)));
  assert.ok(!fs.lstatSync(f.oldDir).isSymbolicLink(), 'old data untouched');
  const again = runStartupMigration({ appData: f.appData, userData: f.newDir, platform: 'darwin', env: {},
    ask: () => { throw new Error('asked twice'); }, log: quiet });
  assert.equal(again, 'none');
});

test('"Quit" changes nothing', () => {
  const f = fixture();
  const r = runStartupMigration({ appData: f.appData, userData: f.newDir, platform: 'darwin', env: {},
    ask: () => 'quit', log: quiet });
  assert.equal(r, 'quit');
  assert.ok(!fs.existsSync(f.newDir));
  assert.ok(!fs.existsSync(path.join(f.appData, '.open-meetings-migration.lock')), 'lock released');
});

test('VIBECONF_MIGRATE answers for scripts, and other platforms move without asking', () => {
  const a = fixture();
  assert.equal(runStartupMigration({ appData: a.appData, userData: a.newDir, platform: 'darwin',
    env: { VIBECONF_MIGRATE: 'move' }, ask: () => { throw new Error('asked'); }, log: quiet }), 'moved');
  const b = fixture();
  assert.equal(runStartupMigration({ appData: b.appData, userData: b.newDir, platform: 'linux',
    env: {}, ask: () => { throw new Error('asked'); }, log: quiet }), 'moved');
});

test('an empty new folder (Electron makes one at startup) is simply replaced', () => {
  const f = fixture();
  fs.mkdirSync(f.newDir, { recursive: true });
  const r = migrateDataFolder({ appData: f.appData, userData: f.newDir, home: f.home, log: quiet });
  assert.equal(r.migrated, true);
  assert.deepEqual(fs.readdirSync(f.appData).filter((n) => n.includes('pre-migration')), []);
});

test('the macOS dialog answer: a timed-out or unreadable dialog quits, changing nothing', () => {
  assert.equal(parseAskAnswer('button returned:Move my bots, gave up:false\n'), 'move');
  assert.equal(parseAskAnswer('button returned:Start fresh, gave up:false\n'), 'fresh');
  assert.equal(parseAskAnswer('button returned:, gave up:true\n'), 'quit');
  assert.equal(parseAskAnswer(''), 'quit');
});

test('a test script seeding the OLD folder before the first launch still gets moved (#1006)', () => {
  // scripts/lib/vc-data-dir.zsh points the test scripts at the old folder until
  // the app has moved it; the move must carry what they wrote.
  const f = fixture();
  const seeded = path.join(f.appData, 'Vibeconferencing', 'profiles', 'test-meet-guest-1', 'agent');
  fs.mkdirSync(seeded, { recursive: true });
  fs.writeFileSync(path.join(seeded, 'config.json'), '{"botName":"Alice"}');
  assert.equal(runStartupMigration({ appData: f.appData, userData: f.newDir, platform: 'darwin',
    env: {}, ask: () => 'move', log: quiet }), 'moved');
  assert.ok(fs.existsSync(path.join(f.newDir, 'profiles', 'test-meet-guest-1', 'agent', 'config.json')));
});
