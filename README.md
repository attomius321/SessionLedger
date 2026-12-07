# SessionLedger

What each Claude Code session costs, per month, recorded from Claude Code's own telemetry. It runs on
your machine and shows a monthly page in the browser.

- **Per request, from Claude Code itself.** Claude Code sends an OpenTelemetry `api_request` event for
  every API call: session id, model, tokens and `cost_usd`, the same estimate `/usage` shows. SessionLedger
  receives the events on `127.0.0.1` and keeps them in a SQLite file. It does no token counting or
  pricing of its own.
- **Plan usage, from the status line.** The 5-hour and 7-day limit bars (Pro, Max) are not in the
  telemetry. Claude Code passes them only to the status line, so SessionLedger puts a small tap in front
  of your status line. Your status line still shows as before. Each rise in the weekly % is shared among
  the sessions that made requests while it rose.
- **Day view first.** A strip of the last 30 days to pick from; the day's cost against your 7-day
  average; the token mix (input, output, cache read, cache write); cost by hour; plan usage across
  the day; and the day's sessions with their tokens, models and requests. Point at a session and the
  hour chart shows its share.
- **Month view.** The month's total and where it is heading, cost by day (click a day to open it), and
  every session of the month. Export CSV, or `session-ledger report` in the terminal.
- Keys: `←` `→` move by a day or a month, `T` today, `D` day view, `M` month view. Links keep the
  period: `#2026-12-08` or `#2026-12`.

It records sessions from the moment they report here. Older sessions are not read from logs.

Runs on Linux, macOS, Windows and WSL. Needs Node 22.13 or newer. No dependencies, no build: the same
folder runs on every platform.

## Install

```sh
git clone <this repository> SessionLedger && cd SessionLedger
npm link                   # optional: puts `session-ledger` on your PATH
session-ledger setup       # or: node bin/session-ledger.js setup
```

`setup` edits your Claude Code user settings (`~/.claude/settings.json`). It keeps a backup in
`~/.session-ledger/backups`, and `session-ledger setup --undo` puts everything back. It:

- adds to `env`: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_LOGS_EXPORTER=otlp`,
  `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`,
  `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://127.0.0.1:4318/v1/logs`, `OTEL_LOGS_EXPORT_INTERVAL=5000`,
  `OTEL_LOG_USER_PROMPTS=1` (labels sessions by their first prompt; leave out with `--no-prompts`) and
  `OTEL_LOG_ASSISTANT_RESPONSES=0`;
- sets `statusLine.command` to the tap, and saves your own status line command in
  `~/.session-ledger/config.json`; the tap runs it and prints its output.

**Restart open Claude Code sessions afterwards.** They read the telemetry settings when they start.

## Use

```sh
session-ledger                 # run the server and print the page's link
session-ledger --open          # ...and open it in the browser
session-ledger status          # set up? running? receiving?
session-ledger report          # this month, per session, in the terminal
session-ledger report 2026-11 --csv
session-ledger stop
```

You don't have to keep a terminal open. When the tap cannot reach the server, it starts one in the
background (`serve --quiet`, logging to `~/.session-ledger/server.log`), so the server comes up with
your first Claude Code session.

### WSL and Windows

Claude Code on Windows and in WSL have separate settings, so run `setup` on each side. Keep **one
server**, so the month is in one ledger:

- Windows reaches a server in WSL at `127.0.0.1` (WSL forwards localhost). Run the server in WSL.
- On the Windows side, run setup with Windows' Node, from a copy of this folder or from
  `\\wsl.localhost\<distro>\...`. Then set `startCommand` in `%USERPROFILE%\.session-ledger\config.json`,
  so Windows starts the WSL server and not a second one:

  ```json
  "startCommand": ["wsl.exe", "-d", "Ubuntu", "--", "node", "/home/<you>/projects/SessionLedger/bin/session-ledger.js", "serve", "--quiet"]
  ```

The reverse (WSL reaching a server on Windows) works only with WSL's mirrored networking.

## What the numbers mean

- **Cost** is the sum of `cost_usd` over the session's requests in that month. Claude Code works it out
  at API list prices. On a subscription you pay a flat fee, so it is the API value of what you used, not
  a bill. A session that crosses midnight at the end of a month is split between the two months.
- **Counter** is Claude Code's own running total for the session, as the status line saw it. It is
  the number `/usage` shows. It is a cross-check: it can be higher when it includes cost from before
  setup, or from an earlier run it resumed. A session with a counter but no cost (⚠) sent no telemetry:
  it was started before setup, or the server was down.
- **7-day pts**: points of the weekly plan limit (100 = one full week's limit). When the weekly %
  rises between two status line readings, the rise is shared among the sessions by their cost in
  between. A rise with no request here (claude.ai, another machine) counts as *elsewhere*. These are
  estimates: the % is account-wide and arrives as whole numbers.
- **Days** are in your browser's time zone.

## When the server is down

- **Telemetry:** Claude Code's exporter retries for a short while, then drops the events. The tap
  starts the server within seconds of a session starting, so this should be rare.
- **Status line readings:** these are kept in `spool.jsonl` and handed over when the server is back.
  The counter is a running total, so a session's counter still ends up right.

## Files

Everything is in `~/.session-ledger` (`%USERPROFILE%\.session-ledger`), readable only by you.
`SESSION_LEDGER_HOME` moves it.

| File | What it holds |
| --- | --- |
| `ledger.db` | The ledger (SQLite): requests, sessions, status and plan readings |
| `config.json` | `port` (4318), `autoStart`, `startCommand`, your own status line, what `setup` changed |
| `auth.json` | The secret in the page's link |
| `server.json` | The running server's pid and port |
| `spool.jsonl` | Status readings waiting for the server |
| `server.log` | The background server's log |
| `backups/` | Copies of `settings.json` from before each `setup` |

Only what the report needs is stored. Telemetry also carries your email and account ids; those are
dropped on arrival.

## Security

- The server listens on `127.0.0.1` only, and checks the `Host` header, which blocks DNS rebinding.
- **Reading** (the page and `/api/*`) needs a 256-bit secret. The link carries it once; then it lives
  in an `HttpOnly`, `SameSite=Strict` cookie. A strict Content-Security-Policy forbids framing, and
  session text is never inserted as HTML.
- **Writing** (`/v1/logs`, `/ingest/statusline`) needs no secret. Claude Code and the tap may run on
  the other side of WSL, where this side's secret file is not at hand. Browsers are kept out instead:
  requests with an `Origin` header are refused, and only `application/json` is accepted, which a
  website cannot send without a CORS preflight that this server never answers. Any program running on
  this machine can write to it, as it can to any local port.

## Tests

```sh
npm test
```

They pass on Linux (WSL) and on native Windows. They cover the telemetry format, counting each request
once, month edges, the status line counter, sharing plan rises out, the server's checks, `setup` and
`--undo`, and the tap (including the spool).
