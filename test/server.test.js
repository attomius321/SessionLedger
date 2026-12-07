import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import { Ledger } from '../src/ledger.js';
import { createServer } from '../src/server.js';
import { apiRequest, exportOf } from './helpers.js';

const SECRET = 'a'.repeat(64);
let server;
let port;
let ledger;

before(async () => {
  ledger = new Ledger(':memory:');
  // Port 0 picks a free port; the Host check needs the real one, so make the server after listening.
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  port = probe.address().port;
  await new Promise((r) => probe.close(r));
  server = createServer({ ledger, secret: SECRET, port });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
});

after(() => {
  server.close();
  ledger.close();
});

function request(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = { 'content-type': 'application/json' };
const T = Date.UTC(2026, 11, 3, 12);

test('accepts OTLP JSON logs, plain and gzipped', async () => {
  const body = JSON.stringify(exportOf([apiRequest({ session: 's1', ts: T, id: 'r1', cost: 1.5 })]));
  assert.equal((await request('/v1/logs', { method: 'POST', headers: json, body })).status, 200);
  const gz = zlib.gzipSync(JSON.stringify(exportOf([apiRequest({ session: 's1', ts: T + 1, id: 'r2', cost: 0.5 })])));
  assert.equal((await request('/v1/logs', { method: 'POST', headers: { ...json, 'content-encoding': 'gzip' }, body: gz })).status, 200);
  assert.equal((await request('/v1/metrics', { method: 'POST', headers: json, body: '{}' })).status, 200);
  assert.equal(ledger.report(T - 1e6, T + 1e6).totals.cost, 2);
});

test('accepts status readings, one or many', async () => {
  const one = { session_id: 's1', ts: T + 5, cost_usd: 1.9, session_name: 'Named' };
  let r = await request('/ingest/statusline', { method: 'POST', headers: json, body: JSON.stringify(one) });
  assert.deepEqual(JSON.parse(r.body), { accepted: 1 });
  r = await request('/ingest/statusline', {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ readings: [{ session_id: 's1', ts: T + 6, cost_usd: 2 }, { session_id: 'bad id!', ts: T }] }),
  });
  assert.deepEqual(JSON.parse(r.body), { accepted: 1 });
  assert.equal(ledger.report(T - 1e6, T + 1e6).sessions[0].name, 'Named');
});

test('keeps browsers out of the write endpoints', async () => {
  const body = '{}';
  assert.equal((await request('/v1/logs', { method: 'POST', headers: { ...json, origin: 'https://evil.example' }, body })).status, 403);
  assert.equal((await request('/v1/logs', { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).status, 415);
  assert.equal((await request('/v1/logs', { method: 'POST', headers: { 'content-type': 'application/x-protobuf' }, body })).status, 415);
  assert.equal((await request('/v1/logs', { method: 'POST', headers: json, body: 'not json' })).status, 400);
});

test('refuses other Host names (DNS rebinding)', async () => {
  assert.equal((await request('/healthz', { headers: { host: `evil.example:${port}` } })).status, 421);
  assert.equal((await request('/healthz')).status, 200);
  assert.equal((await request('/healthz', { headers: { host: `localhost:${port}` } })).status, 200);
});

test('the page and its data need the secret', async () => {
  assert.equal((await request('/api/status')).status, 401);
  assert.equal((await request('/')).status, 401);
  assert.equal((await request('/?token=wrong')).status, 401);
  const login = await request(`/?token=${SECRET}`);
  assert.equal(login.status, 302);
  assert.equal(login.headers.location, '/');
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.match(login.headers['set-cookie'][0], /HttpOnly/);
  assert.match(login.headers['set-cookie'][0], /SameSite=Strict/);
  assert.equal((await request('/sprint')).status, 401);
  assert.equal((await request('/sprint', { headers: { cookie } })).status, 200);
  const page = await request('/', { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  const rep = await request(`/api/report?from=${T - 1e6}&to=${T + 1e6}`, { headers: { cookie } });
  assert.equal(rep.status, 200);
  assert.equal(JSON.parse(rep.body).sessions.length, 1);
  const reqs = await request(`/api/session?id=s1&from=${T - 1e6}&to=${T + 1e6}`, { headers: { cookie } });
  assert.equal(JSON.parse(reqs.body).requests.length, 2);
  assert.equal((await request('/api/report?from=5&to=1', { headers: { cookie } })).status, 400);
});
