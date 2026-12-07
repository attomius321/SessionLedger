// SessionLedger page: one month of Claude Code sessions. Plain DOM, no libraries.
// Text from sessions (names, prompts, folders) only ever goes in through textContent, never as HTML.

const $ = (sel) => document.querySelector(sel);
const SVG = 'http://www.w3.org/2000/svg';
const DAY = 86_400_000;

const now = new Date();
const state = {
  y: now.getFullYear(),
  m: now.getMonth(),
  report: null,
  sort: { key: 'cost', dir: -1 },
  filter: '',
  open: new Set(),
  requests: new Map(),
  version: null,
};

// ---------- tiny DOM helpers ----------

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  setProps(el, props);
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

function s(tag, props = {}, ...kids) {
  const el = document.createElementNS(SVG, tag);
  setProps(el, props);
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

function setProps(el, props) {
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style') Object.assign(el.style, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
}

// ---------- formatting ----------

function money(n) {
  if (!n) return '$0';
  const a = Math.abs(n);
  if (a >= 1000) return '$' + Math.round(n).toLocaleString('en-US');
  if (a >= 0.995) return '$' + n.toFixed(2);
  if (a >= 0.01) return '$' + n.toFixed(2);
  return '$' + n.toPrecision(2);
}

function compact(n) {
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'K';
  return String(Math.round(n));
}

const int = (n) => Math.round(n).toLocaleString();
const dayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const dayLongFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const dateTimeFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });

function sameDay(a, b) {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}

function ago(t) {
  if (!t) return 'never';
  const d = Date.now() - t;
  if (d < 60_000) return 'just now';
  if (d < 3_600_000) return `${Math.round(d / 60_000)} min ago`;
  if (d < DAY) return `${Math.round(d / 3_600_000)} h ago`;
  return dayFmt.format(t);
}

function resetText(sec) {
  if (!sec) return '';
  const t = sec * 1000;
  return `resets ${sameDay(t, Date.now()) ? timeFmt.format(t) : dateTimeFmt.format(t)}`;
}

function base(p) {
  return p ? p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
}

function labelOf(x) {
  return x.name || x.first_prompt || base(x.project_dir || x.cwd) || x.session_id;
}

function shortModel(m) {
  return String(m ?? '?').replace(/^claude-/, '').replace(/-\d{8}$/, '');
}

// ---------- tooltip ----------

const tip = $('#tooltip');
function showTip(ev, ...content) {
  tip.replaceChildren(...content);
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14;
  let y = ev.clientY + 14;
  if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - 14;
  if (y + r.height > innerHeight - 8) y = ev.clientY - r.height - 14;
  tip.style.left = `${Math.max(8, x)}px`;
  tip.style.top = `${Math.max(8, y)}px`;
}
function hideTip() {
  tip.hidden = true;
}

// ---------- data ----------

function range() {
  return [new Date(state.y, state.m, 1).getTime(), new Date(state.y, state.m + 1, 1).getTime()];
}

async function getJson(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (res.status === 401) throw new Error('Signed out: open the link that `session-ledger url` prints.');
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

async function load() {
  const [from, to] = range();
  const want = `${state.y}-${state.m}`;
  try {
    const r = await getJson(`/api/report?from=${from}&to=${to}`);
    if (want !== `${state.y}-${state.m}`) return; // the month changed while loading
    state.report = r;
    state.version = r.status.version;
    render();
  } catch (e) {
    $('#health').className = 'health warn';
    $('#health').textContent = e.message;
  }
}

async function poll() {
  try {
    const st = await getJson('/api/status');
    if (st.version !== state.version) await load();
    else if (state.report) {
      state.report.status = st;
      renderHealth();
    }
  } catch {
    $('#health').className = 'health warn';
    $('#health').textContent = 'Server not reachable';
  }
}

// ---------- render ----------

function render() {
  const r = state.report;
  const [from] = range();
  $('#month-label').textContent = monthFmt.format(from);
  const thisMonth = state.y === now.getFullYear() && state.m === now.getMonth();
  $('#next').disabled = thisMonth || new Date(state.y, state.m, 1) > now;
  history.replaceState(null, '', `#${state.y}-${String(state.m + 1).padStart(2, '0')}`);
  $('#setup').hidden = !(r.status.requests === 0 && !r.status.lastStatus);
  renderHealth();
  renderSummary();
  renderDays();
  renderPlan();
  renderTable();
}

function renderHealth() {
  const st = state.report.status;
  const el = $('#health');
  if (!st.lastTelemetry && !st.lastStatus) {
    el.className = 'health warn';
    el.textContent = 'Waiting for telemetry';
    el.title = 'Run `session-ledger setup`, then restart Claude Code.';
    return;
  }
  el.className = st.lastTelemetry ? 'health ok' : 'health warn';
  el.textContent = st.lastTelemetry ? `Telemetry ${ago(st.lastTelemetry)}` : 'No telemetry yet, status line only';
  el.title = `Telemetry last received: ${st.lastTelemetry ? dateTimeFmt.format(st.lastTelemetry) : 'never'}\nStatus line last received: ${st.lastStatus ? dateTimeFmt.format(st.lastStatus) : 'never'}`;
}

function tile(label, value, sub, meter) {
  const t = h('div', { class: 'tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value));
  if (meter != null) {
    const fill = h('i');
    fill.style.width = `${Math.max(0, Math.min(100, meter))}%`;
    t.append(h('div', { class: `meter${meter >= 90 ? ' high' : ''}`, role: 'meter', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': meter }, fill));
  }
  if (sub) t.append(h('div', { class: 'sub', title: typeof sub === 'string' ? sub : null }, sub));
  return t;
}

function renderSummary() {
  const { totals: t, elsewhere, status } = state.report;
  $('#hero').textContent = money(t.cost);
  const sub = [`${int(t.sessions)} session${t.sessions === 1 ? '' : 's'}`, `${int(t.requests)} requests`];
  if (t.reported) sub.push(`Claude Code's counter ${money(t.reported)}`);
  $('#hero-sub').textContent = sub.join(' · ');

  const tokens = t.input + t.output + t.cache_read + t.cache_write_5m + t.cache_write_1h;
  const lp = status.latestPlan;
  const tiles = [
    tile('Sessions', int(t.sessions), t.sessions ? `${money(t.cost / t.sessions)} on average` : null),
    tile('Requests', int(t.requests), t.requests ? `${money(t.cost / t.requests)} per request` : null),
    tile('Tokens', compact(tokens), tokens ? `${Math.round((t.cache_read / tokens) * 100)}% cache reads · ${compact(t.output)} out` : null),
    tile(
      'Weekly limit used this month',
      t.plan7d ? `${t.plan7d.toFixed(0)} pts` : '–',
      t.plan7d ? `≈ ${(t.plan7d / 100).toFixed(1)} weeks${elsewhere.plan7d >= 0.5 ? ` · ${elsewhere.plan7d.toFixed(0)} pts elsewhere` : ''}` : 'From the status line, on Pro/Max plans',
    ),
  ];
  const stale = lp && Date.now() - lp.ts > 6 * 3_600_000 ? ` · as of ${ago(lp.ts)}` : '';
  const fiveGone = lp?.five_reset && lp.five_reset * 1000 < Date.now();
  const sevenGone = lp?.seven_reset && lp.seven_reset * 1000 < Date.now();
  tiles.push(
    lp?.five_pct != null
      ? tile('5-hour limit now', fiveGone ? '0%' : `${Math.round(lp.five_pct)}%`, fiveGone ? 'window has reset' : resetText(lp.five_reset) + stale, fiveGone ? 0 : lp.five_pct)
      : tile('5-hour limit now', '–', 'No reading yet'),
    lp?.seven_pct != null
      ? tile('7-day limit now', sevenGone ? '0%' : `${Math.round(lp.seven_pct)}%`, sevenGone ? 'window has reset' : resetText(lp.seven_reset) + stale, sevenGone ? 0 : lp.seven_pct)
      : tile('7-day limit now', '–', 'No reading yet'),
  );
  $('#tiles').replaceChildren(...tiles);
}

function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = 0; v < max + step * 0.999; v += step) ticks.push(+v.toPrecision(10));
  return ticks;
}

/** A bar with 4px rounded top corners, anchored square to the baseline. */
function barPath(x, y, w, hgt) {
  const r = Math.min(4, w / 2, hgt);
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}

function dayTicks(n) {
  const out = [1];
  for (let d = 5; d <= n; d += 5) if (n - d >= 2 || d === n) out.push(d);
  return out;
}

function renderDays() {
  const el = $('#days-chart');
  const { buckets, totals } = state.report;
  const n = new Date(state.y, state.m + 1, 0).getDate();
  const days = Array.from({ length: n }, (_, i) => ({ d: i + 1, cost: 0, t: new Date(state.y, state.m, i + 1).getTime() }));
  for (const b of buckets) {
    const dt = new Date(b.t);
    if (dt.getFullYear() === state.y && dt.getMonth() === state.m) days[dt.getDate() - 1].cost += b.cost;
  }
  const W = Math.max(320, el.clientWidth || 800);
  const H = 210;
  const pad = { l: 52, r: 8, t: 20, b: 26 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;
  const max = Math.max(0, ...days.map((d) => d.cost));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1];
  const y = (v) => pad.t + ph - (v / top) * ph;
  const step = pw / n;
  const bw = Math.max(2, Math.min(step - 2, 26));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': `Cost per day, ${monthFmt.format(days[0].t)}` });

  const grid = s('g', { class: 'grid axis' });
  for (const v of ticks) {
    grid.append(s('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
    grid.append(s('text', { x: pad.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, money(v)));
  }
  svg.append(grid);

  const today = new Date();
  const isThisMonth = today.getFullYear() === state.y && today.getMonth() === state.m;
  const xAxis = s('g', { class: 'axis' });
  for (const d of dayTicks(n)) {
    const cls = isThisMonth && d === today.getDate() ? 'today' : null;
    xAxis.append(s('text', { x: pad.l + step * (d - 1) + step / 2, y: H - 6, 'text-anchor': 'middle', class: cls }, d));
  }
  if (isThisMonth && !dayTicks(n).includes(today.getDate()))
    xAxis.append(s('text', { x: pad.l + step * (today.getDate() - 1) + step / 2, y: H - 6, 'text-anchor': 'middle', class: 'today' }, today.getDate()));
  svg.append(xAxis);

  const bars = s('g');
  const peak = days.reduce((a, b) => (b.cost > a.cost ? b : a), days[0]);
  for (const d of days) {
    const x = pad.l + step * (d.d - 1) + (step - bw) / 2;
    if (d.cost > 0) {
      const hgt = Math.max(1, (d.cost / top) * ph);
      bars.append(s('path', { class: 'bar', d: barPath(x, pad.t + ph - hgt, bw, hgt) }));
    }
    const hit = s('rect', { class: 'hit', x: pad.l + step * (d.d - 1), y: pad.t, width: step, height: ph });
    hit.addEventListener('mousemove', (ev) =>
      showTip(
        ev,
        h('b', {}, dayLongFmt.format(d.t)),
        h('br'),
        d.cost ? `${money(d.cost)} · ${Math.round((d.cost / (totals.cost || 1)) * 100)}% of the month` : 'No requests',
      ),
    );
    hit.addEventListener('mouseleave', hideTip);
    bars.append(hit);
  }
  svg.append(bars);
  svg.append(s('line', { class: 'baseline', x1: pad.l, x2: W - pad.r, y1: pad.t + ph, y2: pad.t + ph }));
  if (peak.cost > 0) {
    const px = pad.l + step * (peak.d - 1) + step / 2;
    svg.append(s('text', { class: 'peak', x: px, y: y(peak.cost) - 6, 'text-anchor': 'middle' }, money(peak.cost)));
  } else {
    svg.append(s('text', { class: 'empty', x: pad.l + pw / 2, y: pad.t + ph / 2, 'text-anchor': 'middle' }, 'No requests this month'));
  }
  el.replaceChildren(svg);
  const active = days.filter((d) => d.cost > 0).length;
  $('#days-note').textContent = active ? `${active} active day${active === 1 ? '' : 's'} · ${money(totals.cost / active)} per active day` : '';
}

/** Steps for one plan window: holds each reading until the next, and drops to 0 when the window resets. */
function planSteps(readings, pctKey, resetKey, end) {
  const pts = [];
  for (let i = 0; i < readings.length; i++) {
    const r = readings[i];
    if (r[pctKey] == null) continue;
    const next = readings.slice(i + 1).find((x) => x[pctKey] != null);
    const until = next ? next.ts : end;
    pts.push([r.ts, r[pctKey]]);
    const reset = r[resetKey] ? r[resetKey] * 1000 : null;
    if (reset && reset > r.ts && reset < until) {
      pts.push([reset, r[pctKey]]);
      pts.push([reset, 0]);
    }
    if (!next) pts.push([until, reset && reset <= until ? 0 : r[pctKey]]);
  }
  return pts;
}

function valueAt(pts, t) {
  let v = null;
  for (const [x, y] of pts) {
    if (x > t) break;
    v = y;
  }
  return v;
}

function renderPlan() {
  const el = $('#plan-chart');
  const [from, to] = range();
  const readings = state.report.plan;
  const end = Math.min(to, Date.now());
  const series = [
    { key: 's1', name: '5-hour', pts: planSteps(readings, 'five_pct', 'five_reset', end) },
    { key: 's2', name: '7-day', pts: planSteps(readings, 'seven_pct', 'seven_reset', end) },
  ].filter((x) => x.pts.length);
  $('#plan-legend').replaceChildren(...series.map((x) => h('span', {}, h('i', { class: x.key }), x.name)));

  const W = Math.max(320, el.clientWidth || 800);
  const H = 190;
  const pad = { l: 52, r: 96, t: 14, b: 26 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;
  const x = (t) => pad.l + ((t - from) / (to - from)) * pw;
  const y = (v) => pad.t + ph - (Math.min(100, Math.max(0, v)) / 100) * ph;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': 'Plan usage, 5-hour and 7-day windows' });
  const grid = s('g', { class: 'grid axis' });
  for (const v of [0, 25, 50, 75, 100]) {
    grid.append(s('line', { x1: pad.l, x2: pad.l + pw, y1: y(v), y2: y(v) }));
    grid.append(s('text', { x: pad.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, `${v}%`));
  }
  svg.append(grid);
  const n = new Date(state.y, state.m + 1, 0).getDate();
  const xAxis = s('g', { class: 'axis' });
  for (const d of dayTicks(n)) {
    xAxis.append(s('text', { x: x(new Date(state.y, state.m, d, 12).getTime()), y: H - 6, 'text-anchor': 'middle' }, d));
  }
  svg.append(xAxis);

  if (!series.length) {
    svg.append(s('text', { class: 'empty', x: pad.l + pw / 2, y: pad.t + ph / 2, 'text-anchor': 'middle' }, 'No plan readings this month. They come from the status line, on Pro and Max plans.'));
    el.replaceChildren(svg);
    return;
  }

  const ends = [];
  for (const sr of series) {
    let d = '';
    sr.pts.forEach(([t, v], i) => {
      d += i === 0 ? `M${x(t)},${y(v)}` : `H${x(t)}V${y(v)}`;
    });
    svg.append(s('path', { class: `line ${sr.key}`, d }));
    const [lt, lv] = sr.pts[sr.pts.length - 1];
    ends.push({ sr, x: x(lt), y: y(lv), v: lv });
  }
  // End labels name each line (the light-mode orange is below 3:1, so color alone is not enough).
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 14) ends[i].y = ends[i - 1].y + 14;
  for (const e of ends) {
    svg.append(s('circle', { class: `dot ${e.sr.key}`, cx: e.x, cy: y(e.v), r: 4 }));
    svg.append(s('text', { class: 'end-label', x: e.x + 8, y: e.y + 4 }, `${e.sr.name} ${Math.round(e.v)}%`));
  }

  const cross = s('line', { class: 'crosshair', y1: pad.t, y2: pad.t + ph, visibility: 'hidden' });
  svg.append(cross);
  const hit = s('rect', { class: 'hit', x: pad.l, y: pad.t, width: pw, height: ph });
  hit.addEventListener('mousemove', (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    const t = from + ((px - pad.l) / pw) * (to - from);
    if (t > end) return hideTip(), cross.setAttribute('visibility', 'hidden');
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');
    const lines = series
      .map((sr) => [sr, valueAt(sr.pts, t)])
      .filter(([, v]) => v != null)
      .map(([sr, v]) => [h('br'), h('span', { class: `sw ${sr.key}` }), `${sr.name}: ${Math.round(v)}%`]);
    showTip(ev, h('b', {}, dateTimeFmt.format(t)), lines.length ? lines : [h('br'), 'No reading yet']);
  });
  hit.addEventListener('mouseleave', () => {
    hideTip();
    cross.setAttribute('visibility', 'hidden');
  });
  svg.append(hit);
  el.replaceChildren(svg);
}

function rowsForTable() {
  const q = state.filter.trim().toLowerCase();
  let rows = state.report.sessions.map((x) => ({
    ...x,
    label: labelOf(x),
    tokens: x.input + x.output + x.cache_read + x.cache_write_5m + x.cache_write_1h,
  }));
  if (q)
    rows = rows.filter((x) =>
      [x.label, x.name, x.first_prompt, x.cwd, x.project_dir, x.session_id, ...x.models.map((m) => m.model)]
        .filter(Boolean)
        .some((v) => v.toLowerCase().includes(q)),
    );
  const { key, dir } = state.sort;
  rows.sort((a, b) => {
    const va = a[key] ?? 0;
    const vb = b[key] ?? 0;
    const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return c * dir || b.cost - a.cost;
  });
  return rows;
}

function activeText(x) {
  const a = x.first_ts ?? x.session_first_ts;
  const b = x.last_ts ?? x.session_last_ts;
  if (!a) return '–';
  if (sameDay(a, b)) return `${dayFmt.format(a)}, ${timeFmt.format(a)}–${timeFmt.format(b)}`;
  return `${dayFmt.format(a)} – ${dayFmt.format(b)}`;
}

function counterCell(x) {
  if (!x.reported) return h('td', { class: 'muted' }, '–');
  const td = h('td', {}, money(x.reported));
  const diff = x.reported - x.cost;
  if (x.cost === 0) {
    td.append(h('span', { class: 'diff', title: 'No telemetry for this session: it started before setup, or the server was not running. This counter is the only figure for it.' }, '⚠'));
  } else if (Math.abs(diff) > Math.max(0.05, 0.1 * Math.max(x.cost, x.reported))) {
    td.append(
      h('span', {
        class: 'diff',
        title: `Differs from the requests by ${money(Math.abs(diff))}. ${diff > 0 ? 'The counter can include cost from before setup, or from an earlier run it resumed.' : 'Some status line readings were missed; the request total is the reliable figure.'}`,
      }, '≠'),
    );
  }
  return td;
}

function renderTable() {
  const rows = rowsForTable();
  const all = state.report.sessions.length;
  $('#session-count').textContent = rows.length === all ? `${all}` : `${rows.length} of ${all}`;
  for (const th of document.querySelectorAll('#sessions th[data-sort]')) {
    if (th.dataset.sort === state.sort.key) th.setAttribute('aria-sort', state.sort.dir < 0 ? 'descending' : 'ascending');
    else th.removeAttribute('aria-sort');
  }
  const body = $('#sessions tbody');
  if (!rows.length) {
    body.replaceChildren(h('tr', { class: 'empty-row' }, h('td', { colspan: 7 }, all ? 'No session matches the filter.' : 'No sessions this month.')));
    return;
  }
  const maxCost = Math.max(...rows.map((x) => x.cost), 0.000001);
  const out = [];
  for (const x of rows) {
    const open = state.open.has(x.session_id);
    const share = h('div', { class: 'share' });
    share.style.width = `${Math.max(2, (x.cost / maxCost) * 100)}%`;
    if (!x.cost) share.style.visibility = 'hidden';
    const meta = [];
    const folder = base(x.project_dir || x.cwd);
    if (folder && folder !== x.label) meta.push(folder, ' · ');
    for (const m of x.models.slice(0, 3)) meta.push(h('span', { class: 'chip' }, shortModel(m.model)));
    meta.push(h('code', {}, x.session_id.slice(0, 8)));
    const row = h(
      'tr',
      { class: `row${open ? ' open' : ''}`, tabindex: 0, 'aria-expanded': open ? 'true' : 'false' },
      h('td', { class: 'left session' }, h('div', { class: 's-name', title: x.label }, x.label), h('div', { class: 's-meta' }, meta)),
      h('td', { class: 'muted' }, activeText(x)),
      h('td', {}, x.requests ? int(x.requests) : '–'),
      h('td', { title: `input ${int(x.input)}\noutput ${int(x.output)}\ncache read ${int(x.cache_read)}\ncache write ${int(x.cache_write_5m + x.cache_write_1h)}` }, x.tokens ? compact(x.tokens) : '–'),
      h('td', { class: x.plan7d ? '' : 'muted' }, x.plan7d ? x.plan7d.toFixed(1) : '–'),
      counterCell(x),
      h('td', { class: 'cost', title: `${((x.cost / (state.report.totals.cost || 1)) * 100).toFixed(1)}% of the month` }, money(x.cost), share),
    );
    const toggle = () => {
      if (state.open.has(x.session_id)) state.open.delete(x.session_id);
      else state.open.add(x.session_id);
      renderTable();
    };
    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        toggle();
      }
    });
    out.push(row);
    if (open) out.push(detailRow(x));
  }
  body.replaceChildren(...out);
}

function kv(pairs) {
  return h('dl', { class: 'kv' }, pairs.filter(([, v]) => v != null && v !== '').map(([k, v, cls]) => [h('dt', {}, k), h('dd', { class: cls }, v)]));
}

function detailRow(x) {
  const models = h(
    'table',
    { class: 'mini' },
    h('thead', {}, h('tr', {}, h('th', { class: 'left' }, 'Model'), h('th', {}, 'Requests'), h('th', {}, 'Cost'))),
    h('tbody', {}, x.models.map((m) => h('tr', {}, h('td', { class: 'left' }, shortModel(m.model)), h('td', {}, int(m.requests)), h('td', {}, money(m.cost))))),
  );
  const tokens = kv([
    ['Input', int(x.input)],
    ['Output', int(x.output)],
    ['Cache read', int(x.cache_read)],
    ['Cache write (5 min)', int(x.cache_write_5m)],
    ['Cache write (1 h)', int(x.cache_write_1h)],
  ]);
  const about = kv([
    ['Session', x.session_id],
    ['Name', x.name],
    ['First prompt', x.first_prompt],
    ['Folder', x.project_dir || x.cwd, 'path'],
    ['Client', x.client],
    ['Seen', x.session_first_ts ? `${dateTimeFmt.format(x.session_first_ts)} – ${dateTimeFmt.format(x.session_last_ts)}` : null],
  ]);
  const reqBox = h('div');
  const cached = state.requests.get(x.session_id);
  if (cached) reqBox.append(requestTable(cached));
  else if (x.requests) {
    const btn = h('button', { type: 'button' }, `Show ${int(x.requests)} request${x.requests === 1 ? '' : 's'}`);
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      btn.disabled = true;
      const [from, to] = range();
      try {
        const r = await getJson(`/api/session?id=${encodeURIComponent(x.session_id)}&from=${from}&to=${to}`);
        state.requests.set(x.session_id, r.requests);
        reqBox.replaceChildren(requestTable(r.requests));
      } catch (e) {
        btn.disabled = false;
        btn.textContent = e.message;
      }
    });
    reqBox.append(btn);
  }
  const cell = h(
    'td',
    { colspan: 7 },
    h('div', { class: 'detail-grid' }, h('div', {}, h('h3', {}, 'By model'), models), h('div', {}, h('h3', {}, 'Tokens'), tokens), h('div', {}, h('h3', {}, 'About'), about)),
    reqBox,
  );
  cell.addEventListener('click', (ev) => ev.stopPropagation());
  return h('tr', { class: 'detail' }, cell);
}

function requestTable(reqs) {
  return h(
    'div',
    { class: 'req-wrap' },
    h(
      'table',
      { class: 'mini' },
      h('thead', {}, h('tr', {}, ['Time', 'Model', 'Source', 'Input', 'Output', 'Cache read', 'Cache write', 'Cost'].map((t, i) => h('th', { class: i < 3 ? 'left' : null }, t)))),
      h(
        'tbody',
        {},
        reqs.map((r) =>
          h(
            'tr',
            {},
            h('td', { class: 'left' }, dateTimeFmt.format(r.ts)),
            h('td', { class: 'left' }, shortModel(r.model) + (r.speed && r.speed !== 'normal' ? ` (${r.speed})` : '')),
            h('td', { class: 'left muted' }, r.query_source ?? ''),
            h('td', {}, int(r.input)),
            h('td', {}, int(r.output)),
            h('td', {}, int(r.cache_read)),
            h('td', {}, int(r.cache_write_5m + r.cache_write_1h)),
            h('td', {}, money(r.cost_usd)),
          ),
        ),
      ),
    ),
  );
}

// ---------- CSV ----------

function csvCell(v) {
  const t = v == null ? '' : String(v);
  return /[",\n\r]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t;
}

function exportCsv() {
  const r = state.report;
  const head = ['session_id', 'label', 'folder', 'first_request', 'last_request', 'requests', 'cost_usd', 'claude_code_counter_usd', 'plan_7d_pts', 'plan_5h_pts', 'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'models'];
  const lines = [head.join(',')];
  for (const x of r.sessions) {
    lines.push(
      [x.session_id, labelOf(x), x.project_dir || x.cwd, x.first_ts && new Date(x.first_ts).toISOString(), x.last_ts && new Date(x.last_ts).toISOString(), x.requests,
        x.cost.toFixed(4), x.reported.toFixed(4), x.plan7d.toFixed(2), x.plan5h.toFixed(2), x.input, x.output, x.cache_read, x.cache_write_5m, x.cache_write_1h,
        x.models.map((m) => m.model).join(' ')].map(csvCell).join(','),
    );
  }
  const a = h('a', { href: URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' })), download: `session-ledger-${state.y}-${String(state.m + 1).padStart(2, '0')}.csv` });
  document.body.append(a);
  a.click();
  setTimeout(() => (URL.revokeObjectURL(a.href), a.remove()), 1000);
}

// ---------- wiring ----------

function goMonth(delta) {
  const d = new Date(state.y, state.m + delta, 1);
  if (d > now && delta > 0) return;
  state.y = d.getFullYear();
  state.m = d.getMonth();
  state.open.clear();
  state.requests.clear();
  $('#month-label').textContent = monthFmt.format(d);
  load();
}

const hashMonth = /^#(\d{4})-(\d{2})$/.exec(location.hash);
if (hashMonth) {
  state.y = Number(hashMonth[1]);
  state.m = Number(hashMonth[2]) - 1;
}

$('#prev').addEventListener('click', () => goMonth(-1));
$('#next').addEventListener('click', () => goMonth(1));
$('#csv').addEventListener('click', () => state.report && exportCsv());
$('#filter').addEventListener('input', (ev) => {
  state.filter = ev.target.value;
  if (state.report) renderTable();
});
for (const th of document.querySelectorAll('#sessions th[data-sort]')) {
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: key === 'label' ? 1 : -1 };
    renderTable();
  });
}
addEventListener('keydown', (ev) => {
  if (ev.target.closest?.('input, textarea')) return;
  if (ev.key === 'ArrowLeft') goMonth(-1);
  if (ev.key === 'ArrowRight') goMonth(1);
});
let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.report && (renderDays(), renderPlan()), 120);
});

load();
setInterval(poll, 10_000);
