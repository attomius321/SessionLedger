// Where SessionLedger keeps its data: ~/.session-ledger (%USERPROFILE%\.session-ledger on Windows).
// SESSION_LEDGER_HOME moves it, which the tests use.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function home() {
  return process.env.SESSION_LEDGER_HOME || path.join(os.homedir(), '.session-ledger');
}

export function file(name) {
  return path.join(home(), name);
}

export function ensureHome() {
  fs.mkdirSync(home(), { recursive: true, mode: 0o700 });
  return home();
}

/** Writes through a temp file and a rename, so a crash never leaves half a file. */
export function writeFileAtomic(target, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  try {
    fs.renameSync(tmp, target);
  } catch (e) {
    // Windows refuses to rename over a file another process holds open; fall back to a plain write.
    fs.writeFileSync(target, data, { mode });
    fs.rmSync(tmp, { force: true });
    if (e.code !== 'EPERM' && e.code !== 'EACCES' && e.code !== 'EBUSY') throw e;
  }
}

export function readJson(target, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch {
    return fallback;
  }
}
