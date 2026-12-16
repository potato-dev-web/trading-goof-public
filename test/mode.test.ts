import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ModeSwitch, parseMode } from '../src/mode.js';
import { handleCommand, type CommandContext } from '../src/slackCommands.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'goof-mode-')), 'data', 'mode.txt');

test('parseMode: accepts the two modes and a few spellings, rejects the rest', () => {
  assert.equal(parseMode('analytic'), 'analytic');
  assert.equal(parseMode(' COPY\n'), 'copy');
  assert.equal(parseMode('analytics'), 'analytic');
  assert.equal(parseMode('turbo'), null);
  assert.equal(parseMode(''), null);
  assert.equal(parseMode(undefined), null);
});

test('ModeSwitch: no file uses the fallback; set() writes it; a second instance and refresh() see it', () => {
  const file = tmpFile();
  const a = new ModeSwitch('analytic', file);
  assert.equal(a.get(), 'analytic');
  assert.equal(a.set('copy'), 'analytic', 'set returns the previous mode');
  assert.equal(a.get(), 'copy');
  assert.equal(new ModeSwitch('analytic', file).get(), 'copy', 'a fresh start reads the saved mode');
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'copy');
});

test('ModeSwitch: an outside change (Slack in another process, npm run mode, a hand edit) fires onChange once', async () => {
  const file = tmpFile();
  const m = new ModeSwitch('analytic', file);
  const seen: string[] = [];
  m.onChange = (now, prev) => seen.push(`${prev}->${now}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'copy\n');
  m.refresh();
  m.refresh();
  assert.equal(m.get(), 'copy');
  assert.deepEqual(seen, ['analytic->copy']);
  await new Promise((r) => setTimeout(r, 20)); // make sure the mtime moves
  fs.writeFileSync(file, 'analytic\n');
  m.refresh();
  assert.deepEqual(seen, ['analytic->copy', 'copy->analytic']);
  // garbage in the file is ignored: the mode stays as it was
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(file, 'nonsense\n');
  m.refresh();
  assert.equal(m.get(), 'analytic');
  assert.equal(seen.length, 2);
});

test('/mode1: shows the mode, switches it, rejects unknown modes, and is allowlist-only', () => {
  const m = new ModeSwitch('analytic', tmpFile());
  const c: CommandContext = {
    allowedUserIds: ['U111'],
    status: () => '',
    announce: () => {},
    mode: (arg) => {
      if (!arg) return `Mode: ${m.get()}`;
      const next = parseMode(arg);
      if (!next) return `Unknown mode "${arg}"`;
      m.set(next);
      return `Switched to ${next}`;
    },
  };
  assert.match(handleCommand('/mode1', '', 'U111', 'kris', c), /Mode: analytic/);
  assert.match(handleCommand('/mode1', 'copy', 'U111', 'kris', c), /Switched to copy/);
  assert.equal(m.get(), 'copy');
  assert.match(handleCommand('/mode1', 'banana', 'U111', 'kris', c), /Unknown mode/);
  assert.match(handleCommand('/mode1', 'analytic', 'U999', 'eve', c), /Not allowed/);
  assert.equal(m.get(), 'copy', 'a refused user changes nothing');
});

test('/model1 switches to copy, /model2 to analytic; both are allowlist-only', () => {
  const m = new ModeSwitch('analytic', tmpFile());
  const c: CommandContext = {
    allowedUserIds: ['U111'],
    status: () => '',
    announce: () => {},
    mode: (arg) => {
      const next = parseMode(arg);
      if (!next) return 'unknown';
      m.set(next);
      return `Switched to ${next}`;
    },
  };
  assert.match(handleCommand('/model1', '', 'U111', 'kris', c), /Switched to copy/);
  assert.equal(m.get(), 'copy');
  assert.match(handleCommand('/model2', '', 'U111', 'kris', c), /Switched to analytic/);
  assert.equal(m.get(), 'analytic');
  assert.match(handleCommand('/model1', '', 'U999', 'eve', c), /Not allowed/);
  assert.equal(m.get(), 'analytic', 'a refused user changes nothing');
});
