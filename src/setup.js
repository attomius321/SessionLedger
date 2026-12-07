// `session-ledger setup`: points Claude Code's telemetry at the server and puts the tap in front of the
// status line, in the user's Claude Code settings.json (~/.claude, or $CLAUDE_CONFIG_DIR). Claude Code
// reads OTEL_* settings only from user or managed settings, never from a project's.
// The previous values are kept in config.json, and the settings file is backed up, so `--undo` restores them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from './config.js';
import { ensureHome, file, writeFileAtomic } from './paths.js';

const TAP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'statusline-tap.js');

export function claudeSettingsPath() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(dir, 'settings.json');
}

export function telemetryEnv(port, { prompts = true } = {}) {
  const env = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${port}/v1/logs`,
    OTEL_LOGS_EXPORT_INTERVAL: '5000',
    // Prompt text labels sessions that have no name. Replies are never sent.
    OTEL_LOG_ASSISTANT_RESPONSES: '0',
  };
  if (prompts) env.OTEL_LOG_USER_PROMPTS = '1';
  return env;
}

function onPath(name) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const ext of exts) {
      const p = path.join(dir, name + ext.toLowerCase());
      try {
        if (fs.statSync(p).isFile()) return p;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

function slash(p) {
  return process.platform === 'win32' ? p.replaceAll('\\', '/') : p;
}

/** The status line command that runs the tap. Works in sh, bash and cmd. */
export function tapCommand() {
  const node = onPath('node') ? 'node' : slash(process.execPath);
  return `${node.includes(' ') ? `"${node}"` : node} "${slash(TAP)}"`;
}

/** Git Bash on Windows, for running a status line written for bash. */
function windowsBash() {
  const candidates = [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ];
  return candidates.find((p) => p && fs.existsSync(p)) ?? null;
}

function readSettings(settingsFile) {
  if (!fs.existsSync(settingsFile)) return {};
  const text = fs.readFileSync(settingsFile, 'utf8');
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${settingsFile} is not valid JSON; fix it first`);
  }
}

function writeSettings(settingsFile, settings) {
  if (fs.existsSync(settingsFile)) {
    ensureHome();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = file(path.join('backups', `settings-${stamp}.json`));
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.copyFileSync(settingsFile, backup);
  }
  writeFileAtomic(settingsFile, JSON.stringify(settings, null, 2) + '\n', 0o644);
}

/**
 * @returns {{ changes: string[], warnings: string[] }}
 */
export function install({ settingsFile = claudeSettingsPath(), prompts = true, force = false } = {}) {
  const cfg = loadConfig();
  const settings = readSettings(settingsFile);
  const changes = [];
  const warnings = [];
  const prev = cfg.installed?.settingsFile === settingsFile ? cfg.installed : { settingsFile, env: {}, statusLine: undefined };

  const env = (settings.env ??= {});
  const want = telemetryEnv(cfg.port, { prompts });
  const ownedBefore = new Set(Object.keys(prev.env ?? {}));
  if (!force && env.OTEL_LOGS_EXPORTER && env.OTEL_LOGS_EXPORTER !== 'otlp' && !ownedBefore.has('OTEL_LOGS_EXPORTER'))
    throw new Error(`OTEL_LOGS_EXPORTER is already set to "${env.OTEL_LOGS_EXPORTER}" in ${settingsFile}. Run with --force to replace it.`);
  if (!force && env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT && env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT !== want.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT && !ownedBefore.has('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT'))
    throw new Error(`Claude Code already sends its logs to ${env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT}. Run with --force to send them here instead.`);
  if (env.OTEL_EXPORTER_OTLP_HEADERS)
    warnings.push('OTEL_EXPORTER_OTLP_HEADERS is set; its headers are sent here too, and ignored.');
  // Keep the values that were there before we first touched each key, for --undo.
  const keptEnv = { ...(prev.env ?? {}) };
  for (const [k, v] of Object.entries(want)) {
    if (!(k in keptEnv)) keptEnv[k] = k in env ? env[k] : null;
    if (env[k] !== v) {
      env[k] = v;
      changes.push(`env.${k} = ${v}`);
    }
  }
  if (!prompts && 'OTEL_LOG_USER_PROMPTS' in keptEnv && env.OTEL_LOG_USER_PROMPTS === '1') {
    if (keptEnv.OTEL_LOG_USER_PROMPTS == null) delete env.OTEL_LOG_USER_PROMPTS;
    else env.OTEL_LOG_USER_PROMPTS = keptEnv.OTEL_LOG_USER_PROMPTS;
    changes.push('env.OTEL_LOG_USER_PROMPTS removed');
  }

  const tap = tapCommand();
  const current = settings.statusLine;
  const isTap = (c) => typeof c?.command === 'string' && c.command.includes('statusline-tap.js');
  let keptStatusLine = prev.statusLine;
  if (!isTap(current)) {
    keptStatusLine = current ?? null;
    cfg.statusline = {
      command: current?.type === 'command' && current.command ? current.command : null,
      shell: process.platform === 'win32' && current?.command ? windowsBash() : null,
    };
    if (current?.type && current.type !== 'command')
      warnings.push(`Your status line has type "${current.type}", which the tap cannot run; it will be replaced while installed.`);
  }
  if (current?.command !== tap) {
    settings.statusLine = { ...(current ?? {}), type: 'command', command: tap };
    changes.push(`statusLine.command = ${tap}` + (cfg.statusline.command ? ` (runs yours: ${cfg.statusline.command})` : ''));
  }

  if (changes.length) writeSettings(settingsFile, settings);
  cfg.installed = { settingsFile, env: keptEnv, statusLine: keptStatusLine ?? null };
  saveConfig(cfg);
  return { changes, warnings, settingsFile };
}

export function uninstall({ settingsFile } = {}) {
  const cfg = loadConfig();
  const inst = cfg.installed;
  if (!inst) return { changes: [], settingsFile: settingsFile ?? claudeSettingsPath() };
  settingsFile ??= inst.settingsFile;
  const settings = readSettings(settingsFile);
  const changes = [];
  const env = settings.env ?? {};
  for (const [k, old] of Object.entries(inst.env ?? {})) {
    if (old == null) {
      if (k in env) {
        delete env[k];
        changes.push(`env.${k} removed`);
      }
    } else if (env[k] !== old) {
      env[k] = old;
      changes.push(`env.${k} = ${old}`);
    }
  }
  if (settings.env && !Object.keys(settings.env).length) delete settings.env;
  if (typeof settings.statusLine?.command === 'string' && settings.statusLine.command.includes('statusline-tap.js')) {
    if (inst.statusLine) settings.statusLine = inst.statusLine;
    else delete settings.statusLine;
    changes.push(inst.statusLine ? `statusLine.command = ${inst.statusLine.command ?? '(restored)'}` : 'statusLine removed');
  }
  if (changes.length) writeSettings(settingsFile, settings);
  delete cfg.installed;
  saveConfig(cfg);
  return { changes, settingsFile };
}

/** What `status` reports about the settings. */
export function installState(settingsFile = claudeSettingsPath()) {
  let settings = {};
  try {
    settings = readSettings(settingsFile);
  } catch {
    /* reported as not installed */
  }
  const env = settings.env ?? {};
  return {
    settingsFile,
    telemetry: env.CLAUDE_CODE_ENABLE_TELEMETRY === '1' && env.OTEL_LOGS_EXPORTER === 'otlp' && /\/v1\/logs$/.test(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? ''),
    endpoint: env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT ?? null,
    tap: typeof settings.statusLine?.command === 'string' && settings.statusLine.command.includes('statusline-tap.js'),
  };
}
