import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { install, installState, uninstall } from '../src/setup.js';
import { tempHome } from './helpers.js';

function settingsWith(obj) {
  const home = tempHome();
  const file = path.join(home, 'claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (obj) fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  return file;
}

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('setup adds telemetry and taps the status line, and --undo puts it all back', () => {
  const original = {
    model: 'opus',
    env: { FOO: 'bar', OTEL_LOG_USER_PROMPTS: '0' },
    statusLine: { type: 'command', command: '~/.claude/statusline.sh', padding: 1 },
  };
  const file = settingsWith(original);
  const r = install({ settingsFile: file });
  assert.ok(r.changes.length > 0);
  const s = read(file);
  assert.equal(s.model, 'opus');
  assert.equal(s.env.FOO, 'bar');
  assert.equal(s.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(s.env.OTEL_LOGS_EXPORTER, 'otlp');
  assert.equal(s.env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL, 'http/json');
  assert.equal(s.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://127.0.0.1:4318/v1/logs');
  assert.equal(s.env.OTEL_LOG_USER_PROMPTS, '1');
  assert.match(s.statusLine.command, /statusline-tap\.js"$/);
  assert.equal(s.statusLine.padding, 1);
  assert.equal(loadConfig().statusline.command, '~/.claude/statusline.sh');
  assert.deepEqual(installState(file), { settingsFile: file, telemetry: true, endpoint: 'http://127.0.0.1:4318/v1/logs', tap: true });
  assert.equal(fs.readdirSync(path.join(process.env.SESSION_LEDGER_HOME, 'backups')).length, 1);

  // Again: nothing to change, and the saved status line is still yours, not the tap.
  assert.deepEqual(install({ settingsFile: file }).changes, []);
  assert.equal(loadConfig().statusline.command, '~/.claude/statusline.sh');

  uninstall();
  assert.deepEqual(read(file), original);
  assert.equal(loadConfig().installed, undefined);
});

test('setup on empty settings, then undo, leaves no trace', () => {
  const file = settingsWith(null);
  install({ settingsFile: file, prompts: false });
  const s = read(file);
  assert.equal(s.env.OTEL_LOG_USER_PROMPTS, undefined);
  assert.equal(loadConfig().statusline.command, null);
  uninstall();
  assert.deepEqual(read(file), {});
});

test('setup will not take over another telemetry destination without --force', () => {
  const file = settingsWith({ env: { OTEL_LOGS_EXPORTER: 'console' } });
  assert.throws(() => install({ settingsFile: file }), /already set/);
  const file2 = settingsWith({ env: { OTEL_LOGS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://collector.example/v1/logs' } });
  assert.throws(() => install({ settingsFile: file2 }), /--force/);
  install({ settingsFile: file2, force: true });
  assert.equal(read(file2).env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'http://127.0.0.1:4318/v1/logs');
  uninstall();
  assert.equal(read(file2).env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, 'https://collector.example/v1/logs');
});
