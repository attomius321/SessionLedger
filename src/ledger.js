// The ledger: a SQLite file (node:sqlite, no native module) holding
//   requests         one row per API request, from Claude Code's `api_request` telemetry event
//   sessions         what is known about each session: label, folder, first prompt, client
//   status_readings  the session's running cost as the status line saw it (Claude Code's own counter)
//   plan_readings    the account's plan usage (5-hour and 7-day %) as the status line saw it
//
// Only what the report needs is kept. Telemetry also carries the account's email and ids; those are
// dropped here.
import { DatabaseSync } from 'node:sqlite';
import { logEvents } from './otlp.js';

export { compactStatus } from './status.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS requests (
  request_id     TEXT PRIMARY KEY,
  session_id     TEXT NOT NULL,
  ts             INTEGER NOT NULL,
  model          TEXT,
  cost_usd       REAL NOT NULL DEFAULT 0,
  input          INTEGER NOT NULL DEFAULT 0,
  output         INTEGER NOT NULL DEFAULT 0,
  cache_read     INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  duration_ms    INTEGER,
  query_source   TEXT,
  speed          TEXT,
  effort         TEXT,
  prompt_id      TEXT
);
CREATE INDEX IF NOT EXISTS requests_ts ON requests(ts);
CREATE INDEX IF NOT EXISTS requests_session ON requests(session_id, ts);
CREATE TABLE IF NOT EXISTS sessions (
  session_id      TEXT PRIMARY KEY,
  first_ts        INTEGER,
  last_ts         INTEGER,
  name            TEXT,
  first_prompt    TEXT,
  cwd             TEXT,
  project_dir     TEXT,
  transcript_path TEXT,
  model           TEXT,
  client_version  TEXT,
  os              TEXT,
  terminal        TEXT,
  plan            TEXT
);
CREATE TABLE IF NOT EXISTS status_readings (
  session_id TEXT NOT NULL,
  ts         INTEGER NOT NULL,
  cost_usd   REAL NOT NULL,
  PRIMARY KEY (session_id, ts)
);
CREATE TABLE IF NOT EXISTS plan_readings (
  ts          INTEGER PRIMARY KEY,
  five_pct    REAL,
  five_reset  INTEGER,
  seven_pct   REAL,
  seven_reset INTEGER
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

const TEXT_MAX = 200;
const QUARTER_HOUR = 15 * 60 * 1000;

function int(x) {
  const n = Number(x);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function num(x) {
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
}

function str(x, max = 1000) {
  if (typeof x !== 'string') return null;
  const s = x.trim();
  return s ? s.slice(0, max) : null;
}

/**
 * A plan reading is usable when it has a % and a window end still ahead of it. Before its first reply
 * a session reports 0% with resets_at 0, and an idle one can repeat a window that already ended.
 */
function validWindow(pct, reset, ts) {
  return pct != null && pct >= 0 && reset != null && reset * 1000 > ts;
}

function isSessionId(x) {
  return typeof x === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(x);
}

/** A prompt shortened to one line, for labelling a session. Slash commands and wrappers are skipped. */
export function promptLabel(text) {
  if (typeof text !== 'string') return null;
  const s = text.replace(/\s+/g, ' ').trim();
  if (!s || s.startsWith('<') || s.startsWith('Caveat:')) return null;
  return s.length > TEXT_MAX ? s.slice(0, TEXT_MAX - 1) + '…' : s;
}

export class Ledger {
  constructor(dbFile) {
    this.db = new DatabaseSync(dbFile);
    this.db.exec(SCHEMA);
    this.version = 0; // bumps on every change, so the page knows when to reload
    const q = (sql) => this.db.prepare(sql);
    this.q = {
      insertRequest: q(`INSERT OR IGNORE INTO requests (request_id, session_id, ts, model, cost_usd, input, output,
        cache_read, cache_write_5m, cache_write_1h, duration_ms, query_source, speed, effort, prompt_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
      touchSession: q(`INSERT INTO sessions (session_id, first_ts, last_ts) VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          first_ts = MIN(COALESCE(first_ts, excluded.first_ts), excluded.first_ts),
          last_ts  = MAX(COALESCE(last_ts, excluded.last_ts), excluded.last_ts)`),
      clientInfo: q(`UPDATE sessions SET client_version = COALESCE(?, client_version), os = COALESCE(?, os),
        terminal = COALESCE(?, terminal), plan = COALESCE(?, plan) WHERE session_id = ?`),
      firstPrompt: q(`UPDATE sessions SET first_prompt = ? WHERE session_id = ? AND first_prompt IS NULL`),
      statusInfo: q(`UPDATE sessions SET name = COALESCE(?, name), cwd = COALESCE(?, cwd),
        project_dir = COALESCE(?, project_dir), transcript_path = COALESCE(?, transcript_path),
        model = COALESCE(?, model), client_version = COALESCE(?, client_version) WHERE session_id = ?`),
      prevStatus: q(`SELECT cost_usd FROM status_readings WHERE session_id = ? AND ts <= ? ORDER BY ts DESC LIMIT 1`),
      insertStatus: q(`INSERT OR IGNORE INTO status_readings (session_id, ts, cost_usd) VALUES (?, ?, ?)`),
      prevPlan: q(`SELECT * FROM plan_readings WHERE ts <= ? ORDER BY ts DESC LIMIT 1`),
      insertPlan: q(`INSERT OR IGNORE INTO plan_readings (ts, five_pct, five_reset, seven_pct, seven_reset) VALUES (?,?,?,?,?)`),
      setMeta: q(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
      getMeta: q(`SELECT value FROM meta WHERE key = ?`),
    };
  }

  close() {
    this.db.close();
  }

  meta(key) {
    return this.q.getMeta.get(key)?.value ?? null;
  }

  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Stores the events of one OTLP/JSON log export. Returns how many requests were new. */
  ingestOtlpLogs(body) {
    const events = logEvents(body);
    let added = 0;
    this.transaction(() => {
      for (const ev of events) {
        const a = ev.attrs;
        const sid = a['session.id'];
        if (!isSessionId(sid)) continue;
        if (ev.name === 'api_request') {
          const w5 = int(a.cache_creation_5m_tokens);
          const w1 = int(a.cache_creation_1h_tokens);
          const wAll = int(a.cache_creation_tokens);
          const id =
            str(a.request_id, 200) ??
            `${sid}:${str(a.client_request_id, 200) ?? `${ev.ts}:${a['event.sequence'] ?? ''}`}`;
          const cost = num(a.cost_usd) ?? (num(a.cost_usd_micros) ?? 0) / 1e6;
          const r = this.q.insertRequest.run(
            id, sid, ev.ts, str(a.model, 100), cost,
            int(a.input_tokens), int(a.output_tokens), int(a.cache_read_tokens),
            w5 + w1 === 0 ? wAll : w5, w1,
            num(a.duration_ms), str(a.query_source, 100), str(a.speed, 50), str(a.effort, 50), str(a['prompt.id'], 100),
          );
          if (r.changes) {
            added++;
            this.q.touchSession.run(sid, ev.ts, ev.ts);
            this.q.clientInfo.run(
              str(ev.resource['service.version'], 50),
              str(ev.resource['os.type'], 50),
              str(a['terminal.type'], 100),
              str(a['anthropic.plan'], 50),
              sid,
            );
          }
        } else if (ev.name === 'user_prompt') {
          const label = promptLabel(a.prompt ?? a.prompt_text);
          if (label) {
            this.q.touchSession.run(sid, ev.ts, ev.ts);
            this.q.firstPrompt.run(label, sid);
          }
        }
      }
      if (events.length) this.q.setMeta.run('lastTelemetry', String(Date.now()));
    });
    if (events.length) this.version++;
    return { events: events.length, added };
  }

  /** Stores one compact status reading (see compactStatus). Returns false if it was not valid. */
  ingestStatus(r) {
    if (!r || !isSessionId(r.session_id)) return false;
    const ts = num(r.ts);
    if (!ts || ts < 1.5e12 || ts > Date.now() + 86_400_000) return false;
    const sid = r.session_id;
    this.transaction(() => {
      this.q.touchSession.run(sid, ts, ts);
      this.q.statusInfo.run(
        str(r.session_name, TEXT_MAX), str(r.cwd), str(r.project_dir), str(r.transcript_path),
        str(r.model, 100), str(r.version, 50), sid,
      );
      const cost = num(r.cost_usd);
      if (cost != null && cost >= 0) {
        const prev = this.q.prevStatus.get(sid, ts);
        if (!prev || Math.abs(prev.cost_usd - cost) > 1e-9) this.q.insertStatus.run(sid, ts, cost);
      }
      const plan = [num(r.five_pct), num(r.five_reset), num(r.seven_pct), num(r.seven_reset)];
      if (!validWindow(plan[0], plan[1], ts)) plan[0] = plan[1] = null;
      if (!validWindow(plan[2], plan[3], ts)) plan[2] = plan[3] = null;
      if (plan[0] != null || plan[2] != null) {
        const p = this.q.prevPlan.get(ts);
        const same = p && p.five_pct === plan[0] && p.five_reset === plan[1] && p.seven_pct === plan[2] && p.seven_reset === plan[3];
        if (!same) this.q.insertPlan.run(ts, ...plan);
      }
      this.q.setMeta.run('lastStatus', String(Date.now()));
    });
    this.version++;
    return true;
  }

  status() {
    const c = (sql) => this.db.prepare(sql).get().n;
    return {
      sessions: c('SELECT COUNT(*) n FROM sessions'),
      requests: c('SELECT COUNT(*) n FROM requests'),
      lastTelemetry: num(this.meta('lastTelemetry')),
      lastStatus: num(this.meta('lastStatus')),
      firstRequest: this.db.prepare('SELECT MIN(ts) n FROM requests').get().n ?? null,
      latestPlan: this.db.prepare('SELECT * FROM plan_readings ORDER BY ts DESC LIMIT 1').get() ?? null,
      version: this.version,
    };
  }

  /**
   * Everything the monthly page shows, for [from, to) in ms.
   *  - cost: summed from api_request events (Claude Code's own per-request cost)
   *  - reported: the rise of Claude Code's running session cost (status line) inside the range
   *  - plan: rises in plan usage %, split over the sessions that made requests while it rose
   */
  report(from, to) {
    const rows = this.db
      .prepare(
        `SELECT session_id, model, COUNT(*) requests, SUM(cost_usd) cost, SUM(input) input, SUM(output) output,
          SUM(cache_read) cache_read, SUM(cache_write_5m) cache_write_5m, SUM(cache_write_1h) cache_write_1h,
          MIN(ts) first_ts, MAX(ts) last_ts
         FROM requests WHERE ts >= ? AND ts < ? GROUP BY session_id, model`,
      )
      .all(from, to);

    const sessions = new Map();
    const blank = (id) => ({
      session_id: id, requests: 0, cost: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0,
      cache_write_1h: 0, first_ts: null, last_ts: null, models: [], reported: 0, plan5h: 0, plan7d: 0,
    });
    const get = (id) => sessions.get(id) ?? (sessions.set(id, blank(id)), sessions.get(id));
    for (const r of rows) {
      const s = get(r.session_id);
      for (const k of ['requests', 'cost', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h']) s[k] += r[k];
      s.first_ts = s.first_ts == null ? r.first_ts : Math.min(s.first_ts, r.first_ts);
      s.last_ts = s.last_ts == null ? r.last_ts : Math.max(s.last_ts, r.last_ts);
      s.models.push({ model: r.model, requests: r.requests, cost: r.cost });
    }

    // Claude Code's running cost per session: it only rises, except that it starts again from 0 (a new
    // process for the same session). Each rise counts on the day it was seen.
    const readings = this.db
      .prepare(
        `SELECT session_id, ts, cost_usd FROM status_readings
         WHERE ts < ? AND session_id IN (SELECT DISTINCT session_id FROM status_readings WHERE ts >= ? AND ts < ?)
         ORDER BY session_id, ts`,
      )
      .all(to, from, to);
    let cur = null;
    let prev = 0;
    for (const r of readings) {
      if (r.session_id !== cur) {
        cur = r.session_id;
        prev = 0;
      }
      const d = r.cost_usd >= prev ? r.cost_usd - prev : r.cost_usd;
      prev = r.cost_usd;
      if (r.ts >= from && d > 0) get(r.session_id).reported += d;
    }

    // Requests in time order, for the per-day chart and for sharing plan rises out.
    const reqs = this.db
      .prepare('SELECT ts, session_id, cost_usd FROM requests WHERE ts >= ? AND ts < ? ORDER BY ts')
      .all(from, to);
    // Cost per quarter hour and session: the page sums them into hours or days in its own time zone,
    // and can pick out one session's share.
    const buckets = new Map();
    for (const r of reqs) {
      const key = `${r.ts - (r.ts % QUARTER_HOUR)}|${r.session_id}`;
      buckets.set(key, (buckets.get(key) ?? 0) + r.cost_usd);
    }

    // Plan usage. Every open session reports its own last-known %, so readings from two sessions can
    // go 56, 57, 56, 57. Within one window usage never goes down: only a new high is a rise. A window
    // is told apart by its resets_at, which can wobble by seconds but moves by hours for a new window.
    // Readings from 8 days back give each window's high so far when the range starts.
    const raw = this.db
      .prepare('SELECT * FROM plan_readings WHERE ts >= ? AND ts < ? ORDER BY ts')
      .all(from - 8 * 86_400_000, to);
    const FIELDS = [['plan5h', 'five_pct', 'five_reset'], ['plan7d', 'seven_pct', 'seven_reset']];
    const windows = { plan5h: null, plan7d: null };
    const elsewhere = { plan5h: 0, plan7d: 0 };
    const plans = [];
    let planStart = null; // the last reading before the range: where the lines start
    let i = 0; // first request after the previous reading
    let prevTs = null;
    for (const b of raw) {
      const rises = {};
      const clean = { ts: b.ts, five_pct: null, five_reset: null, seven_pct: null, seven_reset: null };
      for (const [field, pct, reset] of FIELDS) {
        if (!validWindow(b[pct], b[reset], b.ts)) continue;
        const w = windows[field];
        if (w && Math.abs(w.reset - b[reset]) < 1800) {
          rises[field] = Math.max(0, b[pct] - w.high);
          w.high = Math.max(w.high, b[pct]);
        } else {
          // A new window: what it shows was used since it began. The first reading ever is only a
          // starting point: that use happened before the ledger saw anything.
          if (w) rises[field] = b[pct];
          windows[field] = { reset: b[reset], high: b[pct] };
        }
        clean[pct] = windows[field].high;
        clean[reset] = windows[field].reset;
      }
      if (clean.five_pct == null && clean.seven_pct == null) continue;
      if (b.ts < from) planStart = clean;
      if (b.ts >= from) {
        plans.push(clean);
        if ((rises.plan5h ?? 0) > 0 || (rises.plan7d ?? 0) > 0) {
          while (i < reqs.length && prevTs != null && reqs[i].ts <= prevTs) i++;
          const bySession = new Map();
          let total = 0;
          for (let j = i; j < reqs.length && reqs[j].ts <= b.ts; j++) {
            bySession.set(reqs[j].session_id, (bySession.get(reqs[j].session_id) ?? 0) + reqs[j].cost_usd);
            total += reqs[j].cost_usd;
          }
          for (const [field] of FIELDS) {
            const rise = rises[field] ?? 0;
            if (!(rise > 0)) continue;
            if (total > 0) for (const [sid, c] of bySession) get(sid)[field] += (rise * c) / total;
            else elsewhere[field] += rise;
          }
        }
      }
      prevTs = b.ts;
    }

    const ids = [...sessions.keys()];
    const meta = new Map();
    const metaQ = this.db.prepare('SELECT * FROM sessions WHERE session_id = ?');
    for (const id of ids) meta.set(id, metaQ.get(id) ?? {});
    const list = ids.map((id) => {
      const m = meta.get(id);
      const s = sessions.get(id);
      s.models.sort((x, y) => y.cost - x.cost);
      return {
        ...s,
        name: m.name ?? null,
        first_prompt: m.first_prompt ?? null,
        cwd: m.cwd ?? null,
        project_dir: m.project_dir ?? null,
        client: [m.os, m.terminal].filter(Boolean).join(' · ') || null,
        session_first_ts: m.first_ts ?? null,
        session_last_ts: m.last_ts ?? null,
      };
    });
    list.sort((x, y) => y.cost - x.cost || y.reported - x.reported);

    const totals = list.reduce(
      (t, s) => {
        for (const k of ['requests', 'cost', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reported', 'plan5h', 'plan7d'])
          t[k] += s[k];
        return t;
      },
      { sessions: list.length, requests: 0, cost: 0, input: 0, output: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0, reported: 0, plan5h: 0, plan7d: 0 },
    );
    totals.plan5h += elsewhere.plan5h;
    totals.plan7d += elsewhere.plan7d;

    return {
      from,
      to,
      totals,
      elsewhere,
      sessions: list,
      buckets: [...buckets].map(([key, cost]) => {
        const [t, sid] = key.split('|');
        return { t: Number(t), s: sid, cost };
      }),
      plan: plans,
      planStart,
      status: this.status(),
    };
  }

  /** Cost per quarter hour in [from, to), for the page's strip of recent days. */
  costBuckets(from, to) {
    return this.db
      .prepare(
        `SELECT ts - (ts % ${QUARTER_HOUR}) t, SUM(cost_usd) cost, COUNT(*) requests
         FROM requests WHERE ts >= ? AND ts < ? GROUP BY t ORDER BY t`,
      )
      .all(from, to);
  }

  /** One session's requests in [from, to), newest first. */
  sessionRequests(id, from, to) {
    return this.db
      .prepare(
        `SELECT request_id, ts, model, cost_usd, input, output, cache_read, cache_write_5m, cache_write_1h,
          duration_ms, query_source, speed, effort
         FROM requests WHERE session_id = ? AND ts >= ? AND ts < ? ORDER BY ts DESC LIMIT 5000`,
      )
      .all(id, from, to);
  }
}
