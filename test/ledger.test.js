import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactStatus, Ledger, promptLabel } from '../src/ledger.js';
import { apiRequest, exportOf, userPrompt } from './helpers.js';

const T0 = Date.UTC(2026, 11, 1, 10); // 1 Dec 2026, 10:00 UTC
const MIN = 60_000;
const DEC = [Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)];

function ledger() {
  return new Ledger(':memory:');
}

test('api_request events become requests, counted once by request id', () => {
  const l = ledger();
  const body = exportOf([
    apiRequest({ session: 's1', ts: T0, id: 'req_1', cost: 0.5, input: 3, output: 40, cacheRead: 900, w1: 100 }),
    apiRequest({ session: 's1', ts: T0 + MIN, id: 'req_2', cost: 0.25, model: 'claude-haiku-5-5' }),
  ]);
  assert.deepEqual(l.ingestOtlpLogs(body), { events: 2, added: 2 });
  // The exporter retries: the same batch again adds nothing.
  assert.deepEqual(l.ingestOtlpLogs(body), { events: 2, added: 0 });
  const r = l.report(...DEC);
  assert.equal(r.sessions.length, 1);
  const s = r.sessions[0];
  assert.equal(s.requests, 2);
  assert.equal(s.cost, 0.75);
  assert.equal(s.input, 13);
  assert.equal(s.cache_write_1h, 600);
  assert.deepEqual(s.models.map((m) => m.model), ['claude-opus-5-5', 'claude-haiku-5-5']);
  assert.equal(s.client, 'linux · vscode');
  assert.equal(r.totals.cost, 0.75);
});

test('the account email and ids are not stored', () => {
  const l = ledger();
  l.ingestOtlpLogs(exportOf([apiRequest({ session: 's1', ts: T0, id: 'req_1' })]));
  const dump = JSON.stringify([
    l.db.prepare('SELECT * FROM requests').all(),
    l.db.prepare('SELECT * FROM sessions').all(),
  ]);
  assert.ok(!dump.includes('someone@example.com'));
  assert.ok(!dump.includes('u'.repeat(64)));
});

test('the first usable prompt labels the session', () => {
  const l = ledger();
  l.ingestOtlpLogs(
    exportOf([
      userPrompt({ session: 's1', ts: T0, prompt: '<command-name>/clear</command-name>' }),
      userPrompt({ session: 's1', ts: T0 + 1, prompt: '  fix the\nflaky   test ' }),
      userPrompt({ session: 's1', ts: T0 + 2, prompt: 'second prompt' }),
      apiRequest({ session: 's1', ts: T0 + 3, id: 'r' }),
    ]),
  );
  assert.equal(l.report(...DEC).sessions[0].first_prompt, 'fix the flaky test');
  assert.equal(promptLabel('x'.repeat(500)).length, 200);
});

test('requests count in the month they were made', () => {
  const l = ledger();
  const lastNov = Date.UTC(2026, 10, 30, 23, 59);
  l.ingestOtlpLogs(exportOf([apiRequest({ session: 's1', ts: lastNov, id: 'a', cost: 1 }), apiRequest({ session: 's1', ts: T0, id: 'b', cost: 2 })]));
  assert.equal(l.report(...DEC).totals.cost, 2);
  assert.equal(l.report(Date.UTC(2026, 10, 1), DEC[0]).totals.cost, 1);
});

test("the status line's running cost: rises count, a restart from 0 starts a new run", () => {
  const l = ledger();
  const r = (ts, cost) => l.ingestStatus({ session_id: 's1', ts, cost_usd: cost, session_name: 'My session' });
  r(T0 - 2 * 86_400_000, 1.0); // before the month: not counted
  r(T0, 1.5); // +0.5
  r(T0 + MIN, 1.5); // unchanged: not even stored
  r(T0 + 2 * MIN, 2.0); // +0.5
  r(T0 + 3 * MIN, 0.25); // a new run of the same session: +0.25
  r(T0 + 4 * MIN, 0.75); // +0.5
  const s = l.report(...DEC).sessions[0];
  assert.equal(s.reported, 1.75);
  assert.equal(s.name, 'My session');
  assert.equal(s.cost, 0);
  assert.equal(l.db.prepare('SELECT COUNT(*) n FROM status_readings').get().n, 5);
});

test('plan rises are shared by the cost of the sessions active at the time', () => {
  const l = ledger();
  const plan = (ts, five, seven, fiveReset = 1_800_000_000, sevenReset = 1_800_500_000) =>
    l.ingestStatus({ session_id: 'any', ts, five_pct: five, five_reset: fiveReset, seven_pct: seven, seven_reset: sevenReset });
  plan(T0, 10, 20);
  l.ingestOtlpLogs(
    exportOf([
      apiRequest({ session: 'a', ts: T0 + MIN, id: '1', cost: 3 }),
      apiRequest({ session: 'b', ts: T0 + 2 * MIN, id: '2', cost: 1 }),
    ]),
  );
  plan(T0 + 3 * MIN, 18, 24); // 5h +8, 7d +4: a gets 3/4, b 1/4
  plan(T0 + 4 * MIN, 18, 24); // same values: not stored
  plan(T0 + 5 * MIN, 20, 26, 1_800_000_005); // resets_at wobbled by seconds: same window; no requests → elsewhere
  plan(T0 + 6 * MIN, 5, 26, 1_800_018_000); // a new 5-hour window at 5%: elsewhere
  const r = l.report(...DEC);
  const by = Object.fromEntries(r.sessions.map((s) => [s.session_id, s]));
  assert.equal(by.a.plan7d, 3);
  assert.equal(by.b.plan7d, 1);
  assert.equal(by.a.plan5h, 6);
  assert.equal(by.b.plan5h, 2);
  assert.deepEqual(r.elsewhere, { plan5h: 7, plan7d: 2 });
  assert.equal(r.totals.plan7d, 6);
  assert.equal(r.plan.length, 4);
});

test('compactStatus reads the status line JSON', () => {
  const c = compactStatus(
    {
      session_id: 'abc',
      session_name: 'Name',
      transcript_path: '/t.jsonl',
      model: { id: 'claude-opus-5-5', display_name: 'Opus' },
      workspace: { current_dir: '/w/sub', project_dir: '/w' },
      version: '2.1.339',
      cost: { total_cost_usd: 1.23, total_duration_ms: 5 },
      rate_limits: { five_hour: { used_percentage: 12.5, resets_at: 1800000000 }, seven_day: { used_percentage: 40, resets_at: 1800500000 } },
    },
    T0,
  );
  assert.deepEqual(c, {
    session_id: 'abc', ts: T0, session_name: 'Name', cwd: '/w/sub', project_dir: '/w', transcript_path: '/t.jsonl', model: 'claude-opus-5-5',
    version: '2.1.339', cost_usd: 1.23, five_pct: 12.5, five_reset: 1800000000, seven_pct: 40, seven_reset: 1800500000,
  });
});

test('bad input is skipped, not stored', () => {
  const l = ledger();
  assert.equal(l.ingestStatus({ session_id: '../../etc', ts: T0 }), false);
  assert.equal(l.ingestStatus({ session_id: 'ok', ts: 12 }), false);
  assert.deepEqual(l.ingestOtlpLogs({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes: 'nope' }, null] }] }] }), { events: 1, added: 0 });
  assert.deepEqual(l.ingestOtlpLogs({}), { events: 0, added: 0 });
});

test('plan readings from several sessions: stale values and empty windows do not count twice', () => {
  const l = ledger();
  const plan = (ts, five, fiveReset, seven = 8, sevenReset = 1_800_500_000) =>
    l.ingestStatus({ session_id: 'any', ts, five_pct: five, five_reset: fiveReset, seven_pct: seven, seven_reset: sevenReset });
  l.ingestOtlpLogs(exportOf([apiRequest({ session: 'a', ts: T0 + MIN, id: '1', cost: 1 })]));
  plan(T0, 56, 1_800_000_000); // the first reading ever: a starting point, not a rise
  plan(T0 + 2 * MIN, 0, 0, 0, 0); // a session before its first reply: no window, ignored
  plan(T0 + 3 * MIN, 57, 1_800_000_000); // +1
  plan(T0 + 4 * MIN, 56, 1_800_000_000); // another session's stale value
  plan(T0 + 5 * MIN, 57, 1_800_000_000); // back to the high: no rise
  plan(T0 + 6 * MIN, 58, 1_800_000_000); // +1, no request in between: elsewhere
  const r = l.report(...DEC);
  assert.equal(r.sessions.find((s) => s.session_id === 'a').plan5h, 1);
  assert.equal(r.sessions.find((s) => s.session_id === 'a').plan7d, 0);
  assert.deepEqual(r.elsewhere, { plan5h: 1, plan7d: 0 });
  assert.deepEqual(r.plan.map((p) => p.five_pct), [56, 57, 57, 57, 58]);
  assert.equal(l.db.prepare('SELECT COUNT(*) n FROM plan_readings WHERE five_reset = 0').get().n, 0);
});
