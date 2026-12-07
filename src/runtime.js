// Starting and finding the server: its secret, its pid file, the spool, opening the browser.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { initConfig, loadConfig } from './config.js';
import { Ledger } from './ledger.js';
import { ensureHome, file, readJson, writeFileAtomic } from './paths.js';
import { createServer } from './server.js';
import { drainSpool } from './spool.js';

export function secret() {
  ensureHome();
  const saved = readJson(file('auth.json'));
  if (typeof saved?.secret === 'string' && saved.secret.length >= 32) return saved.secret;
  const s = crypto.randomBytes(32).toString('hex');
  writeFileAtomic(file('auth.json'), JSON.stringify({ secret: s }, null, 2) + '\n');
  return s;
}

export function pageUrl(port = loadConfig().port) {
  return `http://127.0.0.1:${port}/?token=${secret()}`;
}

/** GET /healthz: true if a SessionLedger answers on the port. */
export function ping(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body).app === 'session-ledger');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
  });
}

function makeLogger(quiet) {
  const logFile = file('server.log');
  return (msg) => {
    const line = `${new Date().toISOString()} ${msg}`;
    if (!quiet) console.log(line);
    else {
      try {
        if (fs.statSync(logFile).size > 2 * 1024 * 1024) fs.renameSync(logFile, logFile + '.1');
      } catch {
        /* no log yet */
      }
      fs.appendFileSync(logFile, line + '\n', { mode: 0o600 });
    }
  };
}

/** Runs the server until the process ends. Resolves to the http server, or null if one already runs. */
export async function serve({ quiet = false, open = false } = {}) {
  const cfg = initConfig();
  const port = cfg.port;
  const log = makeLogger(quiet);
  if (await ping(port)) {
    if (!quiet) console.log(`SessionLedger is already running.\n${pageUrl(port)}`);
    if (open) openBrowser(pageUrl(port));
    return null;
  }
  const ledger = new Ledger(file('ledger.db'));
  const server = createServer({ ledger, secret: secret(), port, log });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  }).catch((e) => {
    ledger.close();
    if (e.code === 'EADDRINUSE') throw new Error(`port ${port} is taken by another program: set "port" in ${file('config.json')}`);
    throw e;
  });
  writeFileAtomic(file('server.json'), JSON.stringify({ pid: process.pid, port, startedAt: new Date().toISOString() }) + '\n');

  const drain = () =>
    drainSpool((rs) => rs.forEach((r) => ledger.ingestStatus(r)))
      .then((n) => n && log(`spool: ${n} status reading(s)`))
      .catch((e) => log(`spool: ${e.message}`));
  await drain();
  const timer = setInterval(drain, 60_000);
  timer.unref();

  const stop = () => {
    clearInterval(timer);
    server.close();
    ledger.close();
    const pidFile = readJson(file('server.json'));
    if (pidFile?.pid === process.pid) fs.rmSync(file('server.json'), { force: true });
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  log(`listening on 127.0.0.1:${port}, data in ${file('')}`);
  if (!quiet) console.log(`\nOpen: ${pageUrl(port)}\n`);
  if (open) openBrowser(pageUrl(port));
  return server;
}

export function isWsl() {
  return process.platform === 'linux' && /microsoft/i.test(os.release());
}

export function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === 'win32' || isWsl()) [cmd, args] = ['rundll32.exe', ['url.dll,FileProtocolHandler', url]];
  else if (process.platform === 'darwin') [cmd, args] = ['open', [url]];
  else [cmd, args] = ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true, cwd: os.homedir() });
    child.on('error', () => console.log(`Could not open a browser. Open this link: ${url}`));
    child.unref();
  } catch {
    console.log(`Could not open a browser. Open this link: ${url}`);
  }
}
