// config.json in the data folder. Written with defaults on first use; the user may edit it.
import fs from 'node:fs';
import { ensureHome, file, readJson, writeFileAtomic } from './paths.js';

export const DEFAULTS = {
  // The server listens on 127.0.0.1 only. 4318 is OpenTelemetry's usual OTLP/HTTP port.
  port: 4318,
  // The status line tap starts the server when it cannot reach it.
  autoStart: true,
  // A command (array) the tap runs to start the server instead of this folder's own, e.g. on Windows
  // with the server in WSL: ["wsl.exe", "-d", "Ubuntu", "--", "node", "/home/me/SessionLedger/bin/session-ledger.js", "serve", "--quiet"]
  startCommand: null,
  // Your own status line, which the tap still runs and shows. `setup` fills it in.
  statusline: { command: null, shell: null },
};

export function configPath() {
  return file('config.json');
}

export function loadConfig() {
  const saved = readJson(configPath(), {});
  return { ...DEFAULTS, ...saved, statusline: { ...DEFAULTS.statusline, ...(saved.statusline ?? {}) } };
}

export function saveConfig(cfg) {
  ensureHome();
  writeFileAtomic(configPath(), JSON.stringify(cfg, null, 2) + '\n');
}

/** Creates config.json with defaults if it is missing, and returns the config. */
export function initConfig() {
  ensureHome();
  if (!fs.existsSync(configPath())) saveConfig(DEFAULTS);
  return loadConfig();
}
