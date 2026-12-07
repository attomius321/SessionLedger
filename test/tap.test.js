import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { Ledger } from '../src/ledger.js';
import { createServer } from '../src/server.js';
import { tempHome } from './helpers.js';

const TAP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'statusline-tap.js');
let home;
let server;
let ledger;
let port;

const STATUS = {
  session_id: '0b8e3a5e-1111-4222-8333-944444444444',
  session_name: 'tap test',
  model: { id: 'claude-opus-5-5' },
  workspace: { current_dir: '/w', project_dir: '/w' },
  cost: { total_cost_usd: 0.42 },
  rate_limits: { five_hour: { used_percentage: 7, resets_at: 1800000000 }, seven_day: { used_percentage: 30, resets_at: 1800500000 } },
};

function writeConfig(extra) {
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ port, autoStart: false, statusline: { command: 'echo own-status-line', shell: null }, ...extra }),
  );
}

function runTap(input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TAP], { env: { ...process.env, SESSION_LEDGER_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

before(async () => {
  home = tempHome();
  ledger = new Ledger(':memory:');
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  port = probe.address().port;
  await new Promise((r) => probe.close(r));
  server = createServer({ ledger, secret: 'x'.repeat(64), port });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
});

after(() => {
  server.close();
  ledger.close();
});

test('prints your own status line and sends the reading', async () => {
  writeConfig();
  const r = await runTap(JSON.stringify(STATUS));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), 'own-status-line');
  const rep = ledger.report(0, Date.now() + 1000);
  assert.equal(rep.sessions[0].name, 'tap test');
  assert.equal(rep.sessions[0].reported, 0.42);
  assert.equal(rep.status.latestPlan.seven_pct, 30);
});

test('when the server is down it keeps the reading, and hands it over next time', async () => {
  writeConfig({ port: 1 }); // nothing listens on port 1
  const r = await runTap(JSON.stringify({ ...STATUS, cost: { total_cost_usd: 0.9 } }));
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.trim(), 'own-status-line');
  const spool = path.join(home, 'spool.jsonl');
  assert.equal(fs.readFileSync(spool, 'utf8').trim().split('\n').length, 1);

  writeConfig();
  await runTap(JSON.stringify({ ...STATUS, cost: { total_cost_usd: 1.0 } }));
  assert.equal(fs.existsSync(spool), false);
  assert.equal(ledger.report(0, Date.now() + 1000).sessions[0].reported, 1.0);
  assert.equal(ledger.db.prepare('SELECT COUNT(*) n FROM status_readings').get().n, 3);
});

test('never breaks the status line on bad input', async () => {
  writeConfig({ statusline: { command: null } });
  const r = await runTap('not json');
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});
