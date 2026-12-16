import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { handleCommand, handleEnvelope, type CommandContext } from '../src/slackCommands.js';

function ctx(allowed = ['U111']): CommandContext & { said: string[]; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goof-slack-'));
  const said: string[] = [];
  return { allowedUserIds: allowed, status: () => 'balance 1 SOL', announce: (t) => said.push(t), dir, said };
}

test('/stop1 creates STOP, /stop1 all creates STOP_ALL, /start1 removes both', () => {
  const c = ctx();
  assert.match(handleCommand('/stop1', '', 'U111', 'kris', c), /no new buys/);
  assert.ok(fs.existsSync(path.join(c.dir, 'STOP')));
  assert.match(handleCommand('/stop1', 'ALL ', 'U111', 'kris', c), /STOP_ALL/);
  assert.ok(fs.existsSync(path.join(c.dir, 'STOP_ALL')));
  assert.match(handleCommand('/start1', '', 'U111', 'kris', c), /Removed STOP \+ STOP_ALL/);
  assert.ok(!fs.existsSync(path.join(c.dir, 'STOP')) && !fs.existsSync(path.join(c.dir, 'STOP_ALL')));
  assert.match(handleCommand('/start1', '', 'U111', 'kris', c), /Already running/);
  assert.equal(c.said.length, 3); // stop, stop all, start announced; no-op start is not
  assert.match(c.said[0]!, /kris/);
});

test('users not on the allowlist (or an empty allowlist) are refused and nothing changes', () => {
  for (const c of [ctx(['U111']), ctx([])]) {
    assert.match(handleCommand('/stop1', '', 'U999', 'eve', c), /Not allowed.*U999/);
    assert.ok(!fs.existsSync(path.join(c.dir, 'STOP')));
    assert.equal(c.said.length, 0);
  }
});

test('/status1 returns the bot status', () => {
  assert.equal(handleCommand('/status1', '', 'U111', 'kris', ctx()), 'balance 1 SOL');
});

test('socket mode envelopes: slash command is acked with the reply, other events acked empty', () => {
  const c = ctx();
  const ack = handleEnvelope(
    JSON.stringify({ type: 'slash_commands', envelope_id: 'e1', payload: { command: '/status1', text: '', user_id: 'U111', user_name: 'kris' } }),
    c,
  );
  assert.deepEqual(ack, { envelope_id: 'e1', payload: { response_type: 'ephemeral', text: 'balance 1 SOL' } });
  assert.deepEqual(handleEnvelope(JSON.stringify({ type: 'events_api', envelope_id: 'e2', payload: {} }), c), { envelope_id: 'e2' });
  assert.equal(handleEnvelope(JSON.stringify({ type: 'hello' }), c), null);
  assert.equal(handleEnvelope('not json', c), null);
});

test('/stop1 ends the session and posts its report; /start1 opens a new one; /report1 shows it', () => {
  const c = ctx();
  let running = true;
  c.onStop = () => (running ? ((running = false), 'REPORT #1') : null);
  c.onStart = () => (running ? false : ((running = true), true));
  c.report = () => 'REPORT so far';

  assert.match(handleCommand('/stop1', '', 'U111', 'kris', c), /report posted/);
  assert.match(c.said.at(-1)!, /stopped the bot[\s\S]*REPORT #1/);
  // second stop (e.g. /stop1 all): no session left, no report
  assert.doesNotMatch(handleCommand('/stop1', 'all', 'U111', 'kris', c), /report posted/);
  assert.doesNotMatch(c.said.at(-1)!, /REPORT/);

  assert.match(handleCommand('/start1', '', 'U111', 'kris', c), /Started/);
  assert.match(c.said.at(-1)!, /New session/);
  assert.equal(handleCommand('/report1', '', 'U111', 'kris', c), 'REPORT so far');
  assert.match(handleCommand('/report1', '', 'U999', 'eve', c), /Not allowed/);
});
