#!/usr/bin/env node
// session-ledger: a local ledger of what each Claude Code session costs, fed by Claude Code's own
// telemetry. Run `session-ledger --help`.

// node:sqlite prints an "experimental" warning on some Node versions; it is stable enough for this.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => {
  if (/SQLite/i.test(String(w?.message ?? w))) return;
  return emitWarning.call(process, w, ...rest);
};

const HELP = `session-ledger: what each Claude Code session costs, per month.

Usage:
  session-ledger [serve]        run the server (127.0.0.1:4318) and print the page's link
      --open                    also open the page in your browser
      --quiet                   log to ~/.session-ledger/server.log instead of the terminal
  session-ledger setup          send Claude Code's telemetry and status line here (edits ~/.claude/settings.json)
      --no-prompts              do not send prompt text (sessions are then named by folder)
      --force                   replace another OpenTelemetry logs destination
      --undo                    put the settings back as they were
  session-ledger status         is it set up, running, receiving?
  session-ledger report [YYYY-MM] [--csv]   one month, per session, in the terminal
  session-ledger open           open the page in your browser
  session-ledger url            print the page's link
  session-ledger stop           stop the running server

Data lives in ~/.session-ledger (SESSION_LEDGER_HOME to move it).
Restart Claude Code sessions after setup: they read the settings when they start.`;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const words = args.filter((a) => !a.startsWith('--'));
const cmd = words[0] ?? 'serve';

function money(n) {
  if (!n) return '$0';
  if (n >= 100) return `$${n.toFixed(0)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${n.toPrecision(2)}`;
}

function compact(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n));
}

function label(s) {
  const base = s.name || s.first_prompt || (s.project_dir || s.cwd || '').split(/[\\/]/).pop() || s.session_id;
  return base.length > 60 ? base.slice(0, 59) + '…' : base;
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

async function main() {
  if (flags.has('--help') || cmd === 'help') return console.log(HELP);
  const { loadConfig } = await import('../src/config.js');

  if (cmd === 'serve') {
    const { serve } = await import('../src/runtime.js');
    await serve({ quiet: flags.has('--quiet'), open: flags.has('--open') });
    return;
  }

  if (cmd === 'url') {
    const { pageUrl } = await import('../src/runtime.js');
    return console.log(pageUrl());
  }

  if (cmd === 'open') {
    const { openBrowser, pageUrl, ping } = await import('../src/runtime.js');
    if (!(await ping(loadConfig().port))) console.log('The server is not running: start it with `session-ledger`.');
    openBrowser(pageUrl());
    return console.log(pageUrl());
  }

  if (cmd === 'stop') {
    const { file, readJson } = await import('../src/paths.js');
    const info = readJson(file('server.json'));
    if (!info?.pid) return console.log('Not running.');
    try {
      process.kill(info.pid, 'SIGTERM');
      console.log(`Stopped (pid ${info.pid}).`);
    } catch {
      console.log('Not running.');
    }
    return;
  }

  if (cmd === 'setup') {
    const { install, uninstall } = await import('../src/setup.js');
    const opts = {};
    const i = args.indexOf('--settings');
    if (i >= 0) opts.settingsFile = args[i + 1];
    if (flags.has('--undo')) {
      const r = uninstall(opts);
      console.log(r.changes.length ? `Restored ${r.settingsFile}:\n  ${r.changes.join('\n  ')}` : 'Nothing to undo.');
      console.log('Restart Claude Code sessions for this to take effect.');
      return;
    }
    const r = install({ ...opts, prompts: !flags.has('--no-prompts'), force: flags.has('--force') });
    for (const w of r.warnings) console.log(`Note: ${w}`);
    console.log(r.changes.length ? `Updated ${r.settingsFile} (backup in ~/.session-ledger/backups):\n  ${r.changes.join('\n  ')}` : `${r.settingsFile} is already set up.`);
    console.log('\nNew Claude Code sessions will report here. Restart the ones already open.');
    console.log('The status line starts the server when it is not running; or start it yourself: session-ledger');
    return;
  }

  if (cmd === 'status') {
    const { installState } = await import('../src/setup.js');
    const { ping, pageUrl } = await import('../src/runtime.js');
    const { Ledger } = await import('../src/ledger.js');
    const { file } = await import('../src/paths.js');
    const cfg = loadConfig();
    const st = installState(cfg.installed?.settingsFile);
    const running = await ping(cfg.port);
    const ledger = new Ledger(file('ledger.db'));
    const s = ledger.status();
    ledger.close();
    const ago = (t) => (t ? `${new Date(t).toLocaleString()}` : 'never');
    console.log(`Settings      ${st.settingsFile}`);
    console.log(`  telemetry   ${st.telemetry ? `on → ${st.endpoint}` : 'off (run: session-ledger setup)'}`);
    console.log(`  status line ${st.tap ? 'tapped' : 'not tapped (run: session-ledger setup)'}`);
    console.log(`Server        ${running ? `running on 127.0.0.1:${cfg.port}` : 'not running'}`);
    console.log(`Ledger        ${s.sessions} sessions, ${s.requests} requests`);
    console.log(`  telemetry   last received ${ago(s.lastTelemetry)}`);
    console.log(`  status line last received ${ago(s.lastStatus)}`);
    if (running) console.log(`\n${pageUrl(cfg.port)}`);
    return;
  }

  if (cmd === 'report') {
    const { Ledger } = await import('../src/ledger.js');
    const { file } = await import('../src/paths.js');
    const now = new Date();
    const m = /^(\d{4})-(\d{2})$/.exec(words[1] ?? '');
    const [y, mo] = m ? [Number(m[1]), Number(m[2]) - 1] : [now.getFullYear(), now.getMonth()];
    const from = new Date(y, mo, 1).getTime();
    const to = new Date(y, mo + 1, 1).getTime();
    const ledger = new Ledger(file('ledger.db'));
    const r = ledger.report(from, to);
    ledger.close();
    const month = new Date(from).toLocaleString(undefined, { month: 'long', year: 'numeric' });
    if (flags.has('--csv')) {
      const head = ['session_id', 'label', 'project', 'first_request', 'last_request', 'requests', 'cost_usd', 'claude_code_counter_usd',
        'plan_7d_pct_points', 'plan_5h_pct_points', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'models'];
      const lines = [head.join(',')];
      for (const s of r.sessions)
        lines.push([s.session_id, label(s), s.project_dir ?? s.cwd, s.first_ts && new Date(s.first_ts).toISOString(), s.last_ts && new Date(s.last_ts).toISOString(),
          s.requests, s.cost.toFixed(4), s.reported.toFixed(4), s.plan7d.toFixed(2), s.plan5h.toFixed(2), s.input, s.output, s.cache_read,
          s.cache_write_5m, s.cache_write_1h, s.models.map((x) => x.model).join(' ')].map(csvCell).join(','));
      return console.log(lines.join('\n'));
    }
    const t = r.totals;
    console.log(`${month}: ${money(t.cost)} API-equivalent over ${t.sessions} sessions, ${t.requests} requests`);
    if (t.plan7d) console.log(`Plan: ${t.plan7d.toFixed(0)} points of the 7-day limit used (100 = one full week's limit)`);
    console.log('');
    const rows = r.sessions.map((s) => [money(s.cost), s.reported ? money(s.reported) : '', s.plan7d ? s.plan7d.toFixed(1) : '', String(s.requests),
      compact(s.input), compact(s.output), compact(s.cache_read), compact(s.cache_write_5m + s.cache_write_1h), label(s)]);
    const head = ['Cost', 'Counter', '7d pts', 'Reqs', 'Input', 'Output', 'Cache rd', 'Cache wr', 'Session'];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
    const fmt = (row) => row.map((c, i) => (i === row.length - 1 ? c : c.padStart(widths[i]))).join('  ');
    console.log(fmt(head));
    for (const row of rows) console.log(fmt(row));
    if (!rows.length) console.log('No sessions this month yet.');
    return;
  }

  console.error(`Unknown command: ${cmd}\n\n${HELP}`);
  process.exitCode = 2;
}

main().catch((e) => {
  console.error(e.message ?? e);
  process.exitCode = 1;
});
