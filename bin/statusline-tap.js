#!/usr/bin/env node
// Claude Code's status line command, installed by `session-ledger setup`.
//
// Claude Code runs it after each reply with the session's JSON on stdin. It:
//   1. runs your own status line command (saved in config.json) with the same input and prints its output;
//   2. sends the session's running cost and the plan usage % to the server, or keeps them in the spool
//      if the server is not running, and starts the server.
// It must stay quick and must never break the status line, so every failure is swallowed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { ensureHome, file } from '../src/paths.js';
import { drainSpool, spoolReading } from '../src/spool.js';
import { compactStatus } from '../src/status.js';

const POST_TIMEOUT_MS = 700;
const OWN_TIMEOUT_MS = 10_000;
const AUTOSTART_EVERY_MS = 30_000;

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

/** Runs the user's own status line command with the same input, and returns what it printed. */
function runOwn({ command, shell }, input) {
  if (!command) return Promise.resolve('');
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = shell
        ? spawn(shell, ['-c', command], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
        : spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      return resolve('');
    }
    const timer = setTimeout(() => child.kill(), OWN_TIMEOUT_MS);
    child.stdout.on('data', (c) => (out += c));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(out);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function post(port, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/ingest/statusline',
        method: 'POST',
        timeout: POST_TIMEOUT_MS,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
      },
      (res) => {
        res.resume();
        res.on('end', () => (res.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${res.statusCode}`))));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(data);
  });
}

function autoStart(cfg) {
  if (!cfg.autoStart) return;
  ensureHome();
  const lock = file('autostart.lock');
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < AUTOSTART_EVERY_MS) return;
  } catch {
    /* never tried */
  }
  fs.writeFileSync(lock, String(Date.now()));
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'session-ledger.js');
  const [cmd, ...args] =
    Array.isArray(cfg.startCommand) && cfg.startCommand.length ? cfg.startCommand : [process.execPath, cli, 'serve', '--quiet'];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir() });
  child.on('error', () => {});
  child.unref();
}

async function deliver(cfg, reading) {
  try {
    await post(cfg.port, reading);
  } catch {
    spoolReading(reading);
    autoStart(cfg);
    return;
  }
  // The server is up: hand over anything kept while it was not.
  await drainSpool((readings) => post(cfg.port, { readings })).catch(() => {});
}

const input = await readStdin();
let cfg;
try {
  cfg = loadConfig();
} catch {
  cfg = { port: 4318, autoStart: false, statusline: {} };
}
let reading = null;
try {
  reading = compactStatus(JSON.parse(input));
} catch {
  /* not JSON: nothing to record */
}
const [own] = await Promise.all([
  runOwn(cfg.statusline ?? {}, input),
  reading?.session_id ? deliver(cfg, reading).catch(() => {}) : null,
]);
process.stdout.write(own);
