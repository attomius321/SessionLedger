// The local server, on 127.0.0.1 only.
//
//   POST /v1/logs            OTLP/HTTP JSON log export from Claude Code (the api_request events)
//   POST /v1/metrics, /v1/traces   accepted and ignored, in case those exporters are switched on too
//   POST /ingest/statusline  readings from the status line tap
//   GET  /api/report, /api/session, /api/status   the page's data (needs the page's secret)
//   GET  /healthz            "is it running", no secret
//
// Writes need no secret: they come from Claude Code and the tap, which run as you on this machine and
// may be on the other side of WSL, where this side's secret file is not at hand. They are kept away
// from websites instead: a browser always sends Origin on a cross-site POST, and cannot send
// application/json cross-site without a CORS preflight, which this server never answers.
// Reading needs the secret, so other websites cannot see your sessions.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { compactStatus } from './ledger.js';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MAX_BODY = 16 * 1024 * 1024;
const COOKIE = 'session_ledger';
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/sprint': ['sprint.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extra,
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      let buf = Buffer.concat(chunks);
      try {
        const enc = String(req.headers['content-encoding'] ?? '').toLowerCase();
        if (enc === 'gzip') buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_BODY });
        else if (enc === 'deflate') buf = zlib.inflateSync(buf, { maxOutputLength: MAX_BODY });
        else if (enc && enc !== 'identity') throw new HttpError(415, `unsupported content-encoding ${enc}`);
        resolve(JSON.parse(buf.toString('utf8') || '{}'));
      } catch (e) {
        reject(e instanceof HttpError ? e : new HttpError(400, 'body is not valid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function range(url) {
  const from = Number(url.searchParams.get('from'));
  const to = Number(url.searchParams.get('to'));
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 400 * 86_400_000)
    throw new HttpError(400, 'from and to must be a range in ms, at most 400 days');
  return [from, to];
}

/**
 * @param {object} opts
 * @param {import('./ledger.js').Ledger} opts.ledger
 * @param {string} opts.secret the page's secret
 * @param {number} opts.port
 * @param {(msg: string) => void} [opts.log]
 */
export function createServer({ ledger, secret, port, log = () => {} }) {
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

  async function handle(req, res) {
    // DNS rebinding: a hostile page can point its own name at 127.0.0.1, but cannot change the Host.
    if (!hosts.has(String(req.headers.host ?? '').toLowerCase())) throw new HttpError(421, 'wrong host');
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;

    if (req.method === 'POST' && (p.startsWith('/v1/') || p === '/ingest/statusline')) {
      if (req.headers.origin) throw new HttpError(403, 'browsers may not write here');
      const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (type !== 'application/json')
        throw new HttpError(415, 'send JSON: set OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json (run `session-ledger setup`)');
      const body = await readBody(req);
      if (p === '/v1/logs') {
        const r = ledger.ingestOtlpLogs(body);
        if (r.added) log(`telemetry: ${r.added} new request(s)`);
        return send(res, 200, {});
      }
      if (p === '/ingest/statusline') {
        const list = Array.isArray(body?.readings) ? body.readings : [body];
        let ok = 0;
        for (const r of list.slice(0, 50_000)) {
          // The tap sends compact readings; raw status line JSON is accepted too.
          const raw = r && typeof r === 'object' && ('rate_limits' in r || (r.cost && typeof r.cost === 'object'));
          const reading = raw ? compactStatus(r) : r;
          if (ledger.ingestStatus(reading)) ok++;
        }
        return send(res, 200, { accepted: ok });
      }
      if (p === '/v1/metrics' || p === '/v1/traces') return send(res, 200, {});
      throw new HttpError(404, 'not found');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'method not allowed');
    if (p === '/healthz') return send(res, 200, { app: 'session-ledger', ok: true });

    // The link carries the secret once; trade it for a cookie and drop it from the address bar.
    const given = url.searchParams.get('token');
    if (given != null) {
      if (!sameSecret(given, secret)) throw new HttpError(401, 'wrong secret: run `session-ledger url`');
      return send(res, 302, '', 'text/plain', {
        location: '/',
        'set-cookie': `${COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
      });
    }
    if (!sameSecret(cookies(req)[COOKIE], secret)) {
      if (p === '/' || p === '/sprint')
        return send(res, 401, 'Open the link that `session-ledger url` prints.', 'text/plain; charset=utf-8');
      throw new HttpError(401, 'not signed in');
    }

    if (STATIC[p]) {
      const [name, type] = STATIC[p];
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, name)), type, { 'content-security-policy': CSP });
    }
    if (p === '/api/status') return send(res, 200, ledger.status());
    if (p === '/api/report') return send(res, 200, ledger.report(...range(url)));
    if (p === '/api/buckets') return send(res, 200, { buckets: ledger.costBuckets(...range(url)) });
    if (p === '/api/session') {
      const id = url.searchParams.get('id') ?? '';
      return send(res, 200, { requests: ledger.sessionRequests(id, ...range(url)) });
    }
    throw new HttpError(404, 'not found');
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`error: ${e.stack ?? e}`);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : e.message });
      else res.end();
    });
  });
}
