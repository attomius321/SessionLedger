// SessionLedger page. Day view first (a strip of recent days to pick from, the day by hour, its
// sessions); month view second. Plain DOM, no libraries.
// Text from sessions (names, prompts, folders) only ever goes in through textContent, never as HTML.

const $ = (sel) => document.querySelector(sel);
const SVG = 'http://www.w3.org/2000/svg';
const HOUR = 3_600_000;
const DAY = 86_400_000;
const RIBBON_DAYS = 30;
const COLS = 10;

const state = {
  view: 'day',
  anchor: startOfDay(new Date()), // the day shown, or a day in the month shown
  report: null,
  ribbon: null, // { from, start, end, days: [{ t, cost, requests }] }
  sort: { key: 'cost', dir: -1 },
  filter: '',
  open: new Set(),
  requests: new Map(),
  highlight: null, // a session id whose share the activity chart picks out
  version: null,
  loading: 0,
};

// ---------- tiny DOM helpers ----------

function h(tag, props = {}, ...kids) {
  return fill(document.createElement(tag), props, kids);
}

function s(tag, props = {}, ...kids) {
  return fill(document.createElementNS(SVG, tag), props, kids);
}

function fill(el, props, kids) {
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

// ---------- dates & formatting ----------

function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function addDays(d, n) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
}
function sameDay(a, b) {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
}
function today() {
  return startOfDay(new Date());
}
function daysInMonth(d) {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
}
function iso(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const fmt = {
  day: new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' }),
  dayLong: new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long' }),
  dayMid: new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' }),
  time: new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }),
  dateTime: new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }),
  month: new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }),
  monthShort: new Intl.DateTimeFormat(undefined, { month: 'long' }),
};

function money(n) {
  if (!n) return '$0';
  const a = Math.abs(n);
  if (a >= 1000) return '$' + Math.round(n).toLocaleString('en-US');
  if (a >= 0.01) return '$' + n.toFixed(2);
  return '$' + n.toPrecision(2);
}

function moneyShort(n) {
  if (!n) return '$0';
  if (n >= 1000) return '$' + (n / 1000).toFixed(n >= 10_000 ? 0 : 1) + 'K';
  if (n >= 10) return '$' + Math.round(n);
  return money(n);
}

function compact(n) {
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'K';
  return String(Math.round(n));
}

const int = (n) => Math.round(n).toLocaleString();

function ago(t) {
  if (!t) return 'never';
  const d = Date.now() - t;
  if (d < 60_000) return 'just now';
  if (d < HOUR) return `${Math.round(d / 60_000)} min ago`;
  if (d < DAY) return `${Math.round(d / HOUR)} h ago`;
  return fmt.day.format(t);
}

function resetText(sec) {
  if (!sec) return '';
  const t = sec * 1000;
  return `resets ${sameDay(t, Date.now()) ? fmt.time.format(t) : fmt.dateTime.format(t)}`;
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

function plural(n, word) {
  return `${int(n)} ${word}${n === 1 ? '' : 's'}`;
}

const hh = (i) => `${String(i).padStart(2, '0')}:00`;

// ---------- tooltip ----------

const tip = $('#tooltip');
function showTip(ev, ...content) {
  tip.replaceChildren(...content.flat(Infinity).filter((c) => c != null && c !== false));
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
/** A tooltip row: the value leads, the name follows. */
function tipRow(value, label, key) {
  return h('div', { class: 'tip-row' }, key ? h('i', { class: `line-key ${key}` }) : null, h('b', {}, value), h('span', {}, label));
}

// ---------- data ----------

function range() {
  const a = state.anchor;
  if (state.view === 'day') return [a.getTime(), addDays(a, 1).getTime()];
  return [new Date(a.getFullYear(), a.getMonth(), 1).getTime(), new Date(a.getFullYear(), a.getMonth() + 1, 1).getTime()];
}

/** The ribbon's days: the last 30 days, or around the chosen day if that is further back. */
function ribbonRange() {
  const t = today();
  let end = t;
  if (state.anchor < addDays(t, -(RIBBON_DAYS - 1))) end = addDays(state.anchor, 14);
  if (end > t) end = t;
  return [addDays(end, -(RIBBON_DAYS - 1)), end];
}

async function getJson(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  if (res.status === 401) throw new Error('Signed out: open the link that `session-ledger url` prints.');
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
}

async function load() {
  const [from, to] = range();
  const key = `${state.view}:${from}`;
  state.loading++;
  document.body.classList.add('loading');
  try {
    const [rs, re] = ribbonRange();
    // 7 more days before the ribbon, for the "vs your 7-day average" of the day shown.
    const rFrom = addDays(rs < state.anchor ? rs : state.anchor, -7);
    const [report, buckets] = await Promise.all([
      getJson(`/api/report?from=${from}&to=${to}`),
      getJson(`/api/buckets?from=${rFrom.getTime()}&to=${addDays(re, 1).getTime()}`),
    ]);
    if (key !== `${state.view}:${range()[0]}`) return; // moved on while loading
    state.report = report;
    state.version = report.status.version;
    state.ribbon = { start: rs, end: re, days: dailyTotals(buckets.buckets, rFrom, re) };
    render();
  } catch (e) {
    setHealth('warn', e.message);
  } finally {
    state.loading--;
    if (!state.loading) document.body.classList.remove('loading');
  }
}

function dailyTotals(buckets, start, end) {
  const days = [];
  for (let d = startOfDay(start); d <= end; d = addDays(d, 1)) days.push({ t: d.getTime(), cost: 0, requests: 0 });
  const index = new Map(days.map((d, i) => [iso(new Date(d.t)), i]));
  for (const b of buckets) {
    const i = index.get(iso(new Date(b.t)));
    if (i != null) {
      days[i].cost += b.cost;
      days[i].requests += b.requests;
    }
  }
  return days;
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
    setHealth('warn', 'Server not reachable.');
  }
}

// ---------- render ----------

function render() {
  const r = state.report;
  const isDay = state.view === 'day';
  const a = state.anchor;
  const t = today();
  $('#period-label').textContent = isDay ? (sameDay(a, t) ? `Today, ${fmt.day.format(a)}` : fmt.dayLong.format(a)) : fmt.month.format(a);
  $('#next').disabled = isDay ? a >= t : a.getFullYear() * 12 + a.getMonth() >= t.getFullYear() * 12 + t.getMonth();
  $('#today').disabled = isDay ? sameDay(a, t) : a.getFullYear() === t.getFullYear() && a.getMonth() === t.getMonth();
  for (const b of document.querySelectorAll('.seg button')) b.setAttribute('aria-pressed', String(b.dataset.view === state.view));
  history.replaceState(null, '', `#${isDay ? iso(a) : iso(a).slice(0, 7)}`);
  document.title = `${isDay ? fmt.dayMid.format(a) : fmt.month.format(a)} · SessionLedger`;
  $('#setup').hidden = !(r.status.requests === 0 && !r.status.lastStatus);
  $('#ribbon').hidden = !isDay;
  renderHealth();
  if (isDay) renderRibbon();
  renderSummary();
  renderActivity();
  renderPlan();
  renderTable();
}

function setHealth(cls, text, title) {
  const el = $('#health');
  el.className = `health ${cls}`;
  el.textContent = text;
  el.title = title ?? '';
}

function renderHealth() {
  const st = state.report.status;
  if (!st.lastTelemetry && !st.lastStatus) return setHealth('warn', 'Waiting for telemetry: run `session-ledger setup`, then restart Claude Code.');
  const title = `Status line last received: ${st.lastStatus ? fmt.dateTime.format(st.lastStatus) : 'never'}`;
  if (!st.lastTelemetry) return setHealth('warn', 'Only the status line is reporting. Restart Claude Code sessions after setup to get telemetry.', title);
  setHealth('ok', `Receiving. Last telemetry ${ago(st.lastTelemetry)}; ${plural(st.requests, 'request')} recorded since ${fmt.day.format(st.firstRequest)}.`, title);
}

// ----- the strip of recent days (day view) -----

function renderRibbon() {
  const el = $('#ribbon');
  const { days: all, start, end } = state.ribbon;
  const days = all.filter((d) => d.t >= start.getTime() && d.t <= end.getTime());
  const total = days.reduce((acc, d) => acc + d.cost, 0);
  const active = days.filter((d) => d.cost > 0).length;
  const head = h(
    'div',
    { class: 'ribbon-head' },
    h('span', {}, h('b', {}, money(total)), ` over the last ${days.length} days`),
    h('span', { class: 'muted' }, active ? `${plural(active, 'active day')} · ${money(total / active)} per active day · pick a day` : 'No requests in these days'),
  );
  const W = Math.max(320, el.clientWidth - 40 || 900);
  const H = 84;
  const pad = { t: 6, b: 22 };
  const stepW = W / days.length;
  const bw = Math.max(3, Math.min(stepW - 4, 22));
  const ph = H - pad.t - pad.b;
  const max = Math.max(...days.map((d) => d.cost), 0.0001);
  const selIndex = days.findIndex((d) => sameDay(d.t, state.anchor));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': `Cost per day, last ${days.length} days` });
  days.forEach((d, i) => {
    const x = stepW * i + (stepW - bw) / 2;
    const selected = i === selIndex;
    const isToday = sameDay(d.t, Date.now());
    const hgt = d.cost > 0 ? Math.max(2, (d.cost / max) * ph) : 0;
    if (selected) svg.append(s('rect', { class: 'sel-wash', x: stepW * i + 1, y: 0, width: stepW - 2, height: H - pad.b + 2, rx: 6 }));
    if (hgt) svg.append(s('path', { class: `bar ${selected ? 'selected' : 'soft'}`, d: barPath(x, pad.t + ph - hgt, bw, hgt) }));
    else svg.append(s('rect', { class: `nil${selected ? ' selected' : ''}`, x, y: pad.t + ph - 2, width: bw, height: 2, rx: 1 }));
    const date = new Date(d.t);
    const nearSel = Math.abs(i - selIndex) <= 2 && !selected;
    const nearToday = !isToday && i >= days.length - 3;
    const showLabel = selected || isToday || (!nearSel && !nearToday && (date.getDate() === 1 || (days.length - 1 - i) % 7 === 0));
    if (showLabel)
      svg.append(s('text', { class: `tick${selected ? ' strong' : ''}`, x: x + bw / 2, y: H - 6, 'text-anchor': 'middle' }, isToday ? 'Today' : fmt.day.format(d.t)));
    const hit = s('rect', { class: 'hit pick', x: stepW * i, y: 0, width: stepW, height: H, 'aria-label': `${fmt.dayMid.format(d.t)}: ${money(d.cost)}` });
    hit.addEventListener('pointermove', (ev) =>
      showTip(ev, h('div', { class: 'tip-title' }, fmt.dayMid.format(d.t)), tipRow(money(d.cost), d.requests ? plural(d.requests, 'request') : 'no requests')),
    );
    hit.addEventListener('pointerleave', hideTip);
    hit.addEventListener('click', () => {
      hideTip();
      goTo('day', new Date(d.t));
    });
    svg.append(hit);
  });
  el.replaceChildren(head, svg);
}

// ----- summary -----

function sevenDayAverage(day) {
  const from = addDays(day, -7).getTime();
  const days = (state.ribbon?.days ?? []).filter((d) => d.t >= from && d.t < day.getTime());
  if (days.length < 7) return null;
  return days.reduce((acc, d) => acc + d.cost, 0) / 7;
}

function renderSummary() {
  const { totals: t, elsewhere, status } = state.report;
  const isDay = state.view === 'day';
  const a = state.anchor;
  const isToday = isDay && sameDay(a, Date.now());
  const now = new Date();
  const thisMonth = !isDay && a.getFullYear() === now.getFullYear() && a.getMonth() === now.getMonth();

  // The period's cost, and something to compare it with.
  let delta = null;
  let deltaDir = '';
  if (isDay) {
    const avg = sevenDayAverage(a);
    if (avg > 0 && t.cost > 0) {
      const pct = Math.round(((t.cost - avg) / avg) * 100);
      deltaDir = pct > 0 ? 'up' : pct < 0 ? 'down' : '';
      delta = pct === 0 ? `Same as your 7-day average` : `${Math.abs(pct)}% ${pct > 0 ? 'above' : 'below'} your 7-day average of ${money(avg)}`;
      if (isToday) delta += ', so far';
    } else if (avg > 0) delta = `Your 7-day average is ${money(avg)} a day`;
  } else if (thisMonth && t.cost > 0) {
    const elapsed = (Date.now() - range()[0]) / DAY;
    delta = `On track for ${money((t.cost / Math.max(1, elapsed)) * daysInMonth(a))} by the end of ${fmt.monthShort.format(a)}`;
  } else if (t.cost > 0) {
    const activeDays = new Set(state.report.buckets.map((b) => iso(new Date(b.t)))).size;
    delta = `${money(t.cost / Math.max(1, activeDays))} per active day, over ${plural(activeDays, 'day')}`;
  }
  const sub = [plural(t.sessions, 'session'), plural(t.requests, 'request')];
  if (t.reported) sub.push(`Claude Code's counter ${money(t.reported)}`);
  const hero = h(
    'div',
    { class: 'hero' },
    h('div', { class: 'eyebrow' }, `API-equivalent cost${isToday ? ' today' : isDay ? '' : ` in ${fmt.monthShort.format(a)}`}`),
    h('div', { class: 'hero-value' }, money(t.cost)),
    delta ? h('div', { class: `delta ${deltaDir}` }, deltaDir ? h('span', { class: 'arrow', 'aria-hidden': 'true' }, deltaDir === 'up' ? '↑' : '↓') : null, delta) : null,
    h('div', { class: 'hero-sub' }, sub.join(' · ')),
  );

  // Tokens: one segmented bar, every value written out beside it.
  const parts = [
    ['Input', t.input, 'c1'],
    ['Output', t.output, 'c2'],
    ['Cache read', t.cache_read, 'c3'],
    ['Cache write', t.cache_write_5m + t.cache_write_1h, 'c4'],
  ];
  const tokens = parts.reduce((acc, p) => acc + p[1], 0);
  const bar = h('div', { class: `segbar${tokens ? '' : ' empty'}`, role: 'img', 'aria-label': parts.map(([n, v]) => `${n} ${compact(v)}`).join(', ') });
  for (const [, v, c] of parts) {
    if (!v) continue;
    const seg = h('i', { class: c });
    seg.style.flexGrow = String(v);
    bar.append(seg);
  }
  const tokenBox = h(
    'div',
    { class: 'fact' },
    h('div', { class: 'fact-head' }, h('span', {}, 'Tokens'), h('b', {}, tokens ? compact(tokens) : '–')),
    bar,
    h(
      'dl',
      { class: 'mix' },
      parts.map(([n, v, c]) => [
        h('dt', {}, h('i', { class: `key ${c}` }), n),
        h('dd', {}, compact(v), h('span', { class: 'pct' }, tokens ? `${Math.round((v / tokens) * 100)}%` : '')),
      ]),
    ),
  );

  // Plan: where the limits stand now, and what this period used.
  const lp = status.latestPlan;
  const planRow = (name, pct, reset) => {
    const gone = reset && reset * 1000 < Date.now();
    const v = pct == null ? null : gone ? 0 : pct;
    const fillBar = h('i');
    fillBar.style.width = `${Math.max(0, Math.min(100, v ?? 0))}%`;
    return h(
      'div',
      { class: 'plan-row' },
      h('div', { class: 'plan-top' }, h('span', {}, name), h('b', {}, v == null ? '–' : `${Math.round(v)}%`)),
      h('div', { class: `meter${v >= 90 ? ' high' : ''}`, role: 'meter', 'aria-label': `${name} limit`, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': v ?? 0 }, fillBar),
      h('div', { class: 'plan-sub' }, v == null ? 'No reading yet' : gone ? 'Window has reset' : resetText(reset)),
    );
  };
  const period = isDay ? (isToday ? 'today' : 'this day') : 'this month';
  const used = t.plan7d
    ? `Used ${t.plan7d.toFixed(t.plan7d < 10 ? 1 : 0)} pts of a weekly limit ${period}${elsewhere.plan7d >= 0.5 ? `, ${elsewhere.plan7d.toFixed(0)} of them elsewhere` : ''}.`
    : `No rise in the weekly limit ${period}.`;
  const planBox = h(
    'div',
    { class: 'fact' },
    h('div', { class: 'fact-head' }, h('span', {}, 'Plan limits now'), lp ? h('span', { class: 'small' }, `as of ${ago(lp.ts)}`) : null),
    planRow('5-hour', lp?.five_pct, lp?.five_reset),
    planRow('7-day', lp?.seven_pct, lp?.seven_reset),
    h('div', { class: 'plan-used' }, used),
  );

  $('#summary').replaceChildren(hero, tokenBox, planBox);
}

// ----- bar charts -----

function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const stepV = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const ticks = [];
  for (let v = 0; v < max + stepV * 0.999; v += stepV) ticks.push(+v.toPrecision(10));
  return ticks;
}

/** A bar with 4px rounded top corners, square on the baseline. */
function barPath(x, y, w, hgt) {
  const r = Math.min(4, w / 2, hgt);
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}

/** Cost per slot (hour or day) and per session in it, from the report's quarter-hour buckets. */
function slots(count, slotOf) {
  const out = Array.from({ length: count }, () => ({ cost: 0, bySession: new Map() }));
  for (const b of state.report.buckets) {
    const i = slotOf(new Date(b.t));
    if (i == null || i < 0 || i >= count) continue;
    out[i].cost += b.cost;
    out[i].bySession.set(b.s, (out[i].bySession.get(b.s) ?? 0) + b.cost);
  }
  return out;
}

function sessionLabel(id) {
  const x = state.report.sessions.find((y) => y.session_id === id);
  const l = x ? labelOf(x) : id.slice(0, 8);
  return l.length > 48 ? l.slice(0, 47) + '…' : l;
}

function renderActivity() {
  const el = $('#activity-chart');
  const isDay = state.view === 'day';
  const a = state.anchor;
  const count = isDay ? 24 : daysInMonth(a);
  const data = isDay
    ? slots(24, (d) => (sameDay(d, a) ? d.getHours() : null))
    : slots(count, (d) => (d.getFullYear() === a.getFullYear() && d.getMonth() === a.getMonth() ? d.getDate() - 1 : null));
  const hl = state.highlight;
  const total = state.report.totals.cost;
  const peak = data.reduce((m, d, i) => (d.cost > data[m].cost ? i : m), 0);
  const activeSlots = data.filter((d) => d.cost > 0).length;
  $('#activity-title').textContent = isDay ? 'Cost by hour' : 'Cost by day';
  const note = $('#activity-note');
  if (hl) note.textContent = `Highlighted: ${sessionLabel(hl)}`;
  else if (!activeSlots) note.textContent = '';
  else if (isDay) note.textContent = `${plural(activeSlots, 'active hour')} · busiest ${hh(peak)}`;
  else note.textContent = `${plural(activeSlots, 'active day')} · ${money(total / activeSlots)} per active day · click a day to open it`;

  const W = Math.max(320, el.clientWidth || 900);
  const H = 220;
  const pad = { l: 48, r: 4, t: 22, b: 26 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;
  const max = Math.max(0, ...data.map((d) => d.cost));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1];
  const y = (v) => pad.t + ph - (v / top) * ph;
  const stepW = pw / count;
  const bw = Math.max(3, Math.min(stepW - 4, isDay ? 28 : 22));
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': isDay ? 'Cost by hour of the day' : 'Cost by day of the month' });

  const grid = s('g', { class: 'grid' });
  for (const v of ticks) {
    grid.append(s('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
    grid.append(s('text', { class: 'tick', x: pad.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, moneyShort(v)));
  }
  svg.append(grid);

  const now = new Date();
  const nowSlot = isDay ? (sameDay(now, a) ? now.getHours() : -1) : now.getFullYear() === a.getFullYear() && now.getMonth() === a.getMonth() ? now.getDate() - 1 : -1;
  for (let i = 0; i < count; i++) {
    const cx = pad.l + stepW * i + stepW / 2;
    const show = isDay ? i % 3 === 0 : i === 0 || (i + 1) % 5 === 0;
    const nearNow = nowSlot >= 0 && i !== nowSlot && Math.abs(i - nowSlot) < (isDay ? 2 : 3);
    if ((show && !nearNow) || i === nowSlot)
      svg.append(s('text', { class: `tick${i === nowSlot ? ' strong' : ''}`, x: cx, y: H - 6, 'text-anchor': 'middle' }, isDay ? (i === nowSlot ? 'Now' : hh(i)) : i === nowSlot ? 'Today' : i + 1));
    if (nowSlot >= 0 && i > nowSlot) svg.append(s('rect', { class: 'future', x: pad.l + stepW * i, y: pad.t, width: stepW, height: ph }));
  }

  data.forEach((d, i) => {
    const x = pad.l + stepW * i + (stepW - bw) / 2;
    const mine = hl ? d.bySession.get(hl) ?? 0 : 0;
    if (d.cost > 0) {
      const hgt = Math.max(1.5, (d.cost / top) * ph);
      svg.append(s('path', { class: `bar${hl ? ' soft' : ''}`, d: barPath(x, pad.t + ph - hgt, bw, hgt) }));
    }
    if (mine > 0) {
      const hgt = Math.max(1.5, (mine / top) * ph);
      svg.append(s('path', { class: 'bar selected', d: barPath(x, pad.t + ph - hgt, bw, hgt) }));
    }
    const slotStart = isDay ? new Date(a.getFullYear(), a.getMonth(), a.getDate(), i) : new Date(a.getFullYear(), a.getMonth(), i + 1);
    const hit = s('rect', { class: `hit${isDay ? '' : ' pick'}`, x: pad.l + stepW * i, y: pad.t, width: stepW, height: ph });
    hit.addEventListener('pointermove', (ev) => {
      const title = isDay ? `${hh(i)} – ${hh((i + 1) % 24)}` : fmt.dayMid.format(slotStart);
      const top3 = [...d.bySession].sort((p, q) => q[1] - p[1]).slice(0, 3);
      const rows = top3.map(([sid, c]) => tipRow(money(c), sessionLabel(sid)));
      showTip(
        ev,
        h('div', { class: 'tip-title' }, title),
        tipRow(money(d.cost), d.cost ? `${Math.round((d.cost / (total || 1)) * 100)}% of the ${isDay ? 'day' : 'month'}` : 'no requests'),
        rows.length ? h('div', { class: 'tip-sep' }) : null,
        rows,
        d.bySession.size > 3 ? h('div', { class: 'tip-more' }, `and ${d.bySession.size - 3} more`) : null,
        isDay ? null : h('div', { class: 'tip-more' }, 'Click to open this day'),
      );
    });
    hit.addEventListener('pointerleave', hideTip);
    if (!isDay) hit.addEventListener('click', () => (hideTip(), goTo('day', slotStart)));
    svg.append(hit);
  });

  svg.append(s('line', { class: 'baseline', x1: pad.l, x2: W - pad.r, y1: pad.t + ph, y2: pad.t + ph }));
  if (max > 0 && !hl) svg.append(s('text', { class: 'peak', x: pad.l + stepW * peak + stepW / 2, y: y(data[peak].cost) - 7, 'text-anchor': 'middle' }, money(data[peak].cost)));
  if (max === 0) svg.append(s('text', { class: 'empty', x: pad.l + pw / 2, y: pad.t + ph / 2, 'text-anchor': 'middle' }, isDay ? 'No requests on this day' : 'No requests this month'));
  el.replaceChildren(svg);
}

// ----- plan usage -----

/** Steps for one plan window: each reading holds until the next; it drops to 0 when the window resets. */
function planSteps(readings, pctKey, resetKey, end) {
  const pts = [];
  const list = readings.filter((r) => r[pctKey] != null);
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const until = list[i + 1]?.ts ?? end;
    pts.push([r.ts, r[pctKey]]);
    const reset = r[resetKey] ? r[resetKey] * 1000 : null;
    if (reset && reset > r.ts && reset < until) pts.push([reset, r[pctKey]], [reset, 0]);
    if (i === list.length - 1) pts.push([until, reset && reset <= until ? 0 : r[pctKey]]);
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
  const isDay = state.view === 'day';
  const [from, to] = range();
  const start = state.report.planStart ? [{ ...state.report.planStart, ts: from }] : [];
  const readings = [...start, ...state.report.plan];
  const end = Math.min(to, Date.now());
  const series = [
    { key: 's1', name: '5-hour', pts: planSteps(readings, 'five_pct', 'five_reset', end) },
    { key: 's2', name: '7-day', pts: planSteps(readings, 'seven_pct', 'seven_reset', end) },
  ].filter((x) => x.pts.length);
  $('#plan-legend').replaceChildren(...series.map((x) => h('span', {}, h('i', { class: `line-key ${x.key}` }), x.name)));

  const W = Math.max(320, el.clientWidth || 900);
  const H = 170;
  const pad = { l: 48, r: 92, t: 12, b: 26 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;
  const x = (t) => pad.l + ((t - from) / (to - from)) * pw;
  const y = (v) => pad.t + ph - (Math.min(100, Math.max(0, v)) / 100) * ph;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'img', 'aria-label': 'Plan usage, 5-hour and 7-day windows' });
  const grid = s('g', { class: 'grid' });
  for (const v of [0, 50, 100]) {
    grid.append(s('line', { x1: pad.l, x2: pad.l + pw, y1: y(v), y2: y(v) }));
    grid.append(s('text', { class: 'tick', x: pad.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, `${v}%`));
  }
  svg.append(grid);
  const a = state.anchor;
  if (isDay) for (let hr = 0; hr < 24; hr += 3) svg.append(s('text', { class: 'tick', x: x(from + (hr + 0.5) * HOUR), y: H - 6, 'text-anchor': 'middle' }, hh(hr)));
  else
    for (let d = 1; d <= daysInMonth(a); d++)
      if (d === 1 || d % 5 === 0) svg.append(s('text', { class: 'tick', x: x(new Date(a.getFullYear(), a.getMonth(), d, 12).getTime()), y: H - 6, 'text-anchor': 'middle' }, d));
  if (end > from && end < to) svg.append(s('rect', { class: 'future', x: x(end), y: pad.t, width: pad.l + pw - x(end), height: ph }));

  if (!series.length) {
    svg.append(s('text', { class: 'empty', x: pad.l + pw / 2, y: pad.t + ph / 2 + 4, 'text-anchor': 'middle' }, 'No plan readings. They come from the status line, on Pro and Max plans.'));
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
  // End labels name each line, so color is never the only key.
  ends.sort((p, q) => p.y - q.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 15) ends[i].y = ends[i - 1].y + 15;
  for (const e of ends) {
    svg.append(s('circle', { class: `dot ${e.sr.key}`, cx: e.x, cy: y(e.v), r: 4 }));
    svg.append(s('text', { class: 'end-label', x: e.x + 9, y: e.y + 4 }, `${e.sr.name} ${Math.round(e.v)}%`));
  }
  const cross = s('line', { class: 'crosshair', y1: pad.t, y2: pad.t + ph, visibility: 'hidden' });
  svg.append(cross);
  const hit = s('rect', { class: 'hit', x: pad.l, y: pad.t, width: pw, height: ph });
  hit.addEventListener('pointermove', (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    const t = from + ((px - pad.l) / pw) * (to - from);
    if (t > end) return hideTip(), cross.setAttribute('visibility', 'hidden');
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');
    const rows = series.map((sr) => [sr, valueAt(sr.pts, t)]).filter(([, v]) => v != null).map(([sr, v]) => tipRow(`${Math.round(v)}%`, sr.name, sr.key));
    showTip(ev, h('div', { class: 'tip-title' }, isDay ? fmt.time.format(t) : fmt.dateTime.format(t)), rows.length ? rows : h('div', {}, 'No reading yet'));
  });
  hit.addEventListener('pointerleave', () => {
    hideTip();
    cross.setAttribute('visibility', 'hidden');
  });
  svg.append(hit);
  el.replaceChildren(svg);
}

// ----- sessions table -----

function rowsForTable() {
  const q = state.filter.trim().toLowerCase();
  let rows = state.report.sessions.map((x) => ({ ...x, label: labelOf(x), cache_write: x.cache_write_5m + x.cache_write_1h }));
  if (q)
    rows = rows.filter((x) =>
      [x.label, x.name, x.first_prompt, x.cwd, x.project_dir, x.session_id, ...x.models.map((m) => m.model)].filter(Boolean).some((v) => v.toLowerCase().includes(q)),
    );
  const { key, dir } = state.sort;
  rows.sort((p, q2) => {
    const va = p[key] ?? 0;
    const vb = q2[key] ?? 0;
    const c = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
    return c * dir || q2.cost - p.cost;
  });
  return rows;
}

function activeText(x) {
  const a = x.first_ts ?? x.session_first_ts;
  const b = x.last_ts ?? x.session_last_ts;
  if (!a) return '–';
  if (sameDay(a, b)) return `${state.view === 'day' ? '' : `${fmt.day.format(a)}, `}${fmt.time.format(a)}–${fmt.time.format(b)}`;
  return `${fmt.day.format(a)} – ${fmt.day.format(b)}`;
}

function tokenCell(n, title) {
  return h('td', { class: n ? null : 'muted', title: n ? `${int(n)}${title ? `\n${title}` : ''}` : null }, n ? compact(n) : '–');
}

function counterCell(x) {
  if (!x.reported) return h('td', { class: 'muted' }, '–');
  const td = h('td', {}, money(x.reported));
  const diff = x.reported - x.cost;
  if (x.cost === 0) {
    td.append(h('span', { class: 'flag', title: 'No telemetry for this session: it started before setup, or the server was not running. This counter is the only figure for it.' }, '⚠'));
  } else if (Math.abs(diff) > Math.max(0.05, 0.1 * Math.max(x.cost, x.reported))) {
    td.append(
      h('span', {
        class: 'flag',
        title: `Differs from the requests by ${money(Math.abs(diff))}. ${diff > 0 ? 'The counter can include cost from before setup, or from an earlier run it resumed.' : 'Some status line readings were missed; the request total is the reliable figure.'}`,
      }, '≠'),
    );
  }
  return td;
}

function renderFooter(rows) {
  const foot = $('#sessions-table tfoot');
  if (rows.length < 2) return foot.replaceChildren();
  const sum = (k) => rows.reduce((acc, x) => acc + (x[k] ?? 0), 0);
  const plan = sum('plan7d');
  const reported = sum('reported');
  foot.replaceChildren(
    h(
      'tr',
      { class: 'total' },
      h('td', { class: 'left' }, rows.length === state.report.sessions.length ? 'Total' : `Total of ${rows.length} shown`),
      h('td'),
      h('td', {}, int(sum('requests'))),
      tokenCell(sum('input')),
      tokenCell(sum('output')),
      tokenCell(sum('cache_read')),
      tokenCell(sum('cache_write')),
      h('td', {}, plan ? plan.toFixed(1) : '–'),
      h('td', {}, reported ? money(reported) : '–'),
      h('td', { class: 'cost' }, money(sum('cost'))),
    ),
  );
}

function renderTable() {
  const rows = rowsForTable();
  const all = state.report.sessions.length;
  $('#session-count').textContent = rows.length === all ? `${all}` : `${rows.length} of ${all}`;
  for (const th of document.querySelectorAll('#sessions-table th[data-sort]')) {
    if (th.dataset.sort === state.sort.key) th.setAttribute('aria-sort', state.sort.dir < 0 ? 'descending' : 'ascending');
    else th.removeAttribute('aria-sort');
  }
  const body = $('#sessions-table tbody');
  renderFooter(rows);
  if (!rows.length) {
    const msg = all ? 'No session matches the filter.' : state.view === 'day' ? 'No Claude Code sessions on this day.' : 'No sessions this month.';
    body.replaceChildren(h('tr', { class: 'empty-row' }, h('td', { colspan: COLS }, msg)));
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
    if (folder && folder !== x.label) meta.push(h('span', { class: 'folder' }, folder));
    for (const m of x.models.slice(0, 3)) meta.push(h('span', { class: 'chip' }, shortModel(m.model)));
    meta.push(h('code', { class: 'sid' }, x.session_id.slice(0, 8)));
    const row = h(
      'tr',
      { class: `row${open ? ' open' : ''}`, tabindex: 0, 'aria-expanded': open ? 'true' : 'false' },
      h('td', { class: 'left session' }, h('div', { class: 's-name', title: x.label }, x.label), h('div', { class: 's-meta' }, meta)),
      h('td', { class: 'muted when' }, activeText(x)),
      h('td', {}, x.requests ? int(x.requests) : '–'),
      tokenCell(x.input),
      tokenCell(x.output),
      tokenCell(x.cache_read),
      tokenCell(x.cache_write, `5-minute ${int(x.cache_write_5m)}\n1-hour ${int(x.cache_write_1h)}`),
      h('td', { class: x.plan7d ? '' : 'muted' }, x.plan7d ? x.plan7d.toFixed(1) : '–'),
      counterCell(x),
      h('td', { class: 'cost', title: `${((x.cost / (state.report.totals.cost || 1)) * 100).toFixed(1)}% of the ${state.view === 'day' ? 'day' : 'month'}` }, money(x.cost), share),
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
    // Linked highlight: the activity chart picks out this session's share.
    row.addEventListener('pointerenter', () => setHighlight(x.session_id));
    row.addEventListener('focus', () => setHighlight(x.session_id));
    out.push(row);
    if (open) out.push(detailRow(x));
  }
  body.replaceChildren(...out);
}

let highlightTimer;
function setHighlight(id) {
  clearTimeout(highlightTimer);
  if (state.highlight === id) return;
  state.highlight = id;
  renderActivity();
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
  const about = kv([
    ['Session', x.session_id, 'mono'],
    ['Name', x.name],
    ['First prompt', x.first_prompt],
    ['Folder', x.project_dir || x.cwd, 'mono'],
    ['Client', x.client],
    ['Seen', x.session_first_ts ? `${fmt.dateTime.format(x.session_first_ts)} – ${fmt.dateTime.format(x.session_last_ts)}` : null],
  ]);
  const reqBox = h('div', { class: 'req-box' });
  const cached = state.requests.get(x.session_id);
  if (cached) reqBox.append(requestTable(cached));
  else if (x.requests) {
    const btn = h('button', { type: 'button', class: 'quiet' }, `Show ${plural(x.requests, 'request')}`);
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      btn.disabled = true;
      btn.textContent = 'Loading…';
      const [from, to] = range();
      try {
        const r = await getJson(`/api/session?id=${encodeURIComponent(x.session_id)}&from=${from}&to=${to}`);
        state.requests.set(x.session_id, r.requests);
        reqBox.replaceChildren(requestTable(r.requests));
      } catch (e) {
        btn.disabled = false;
        btn.textContent = `Could not load the requests: ${e.message}`;
      }
    });
    reqBox.append(btn);
  }
  const cell = h(
    'td',
    { colspan: COLS },
    h('div', { class: 'detail-grid' }, h('div', {}, h('h3', {}, 'By model'), models), h('div', {}, h('h3', {}, 'About'), about)),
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
            h('td', { class: 'left' }, state.view === 'day' ? fmt.time.format(r.ts) : fmt.dateTime.format(r.ts)),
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
  const name = state.view === 'day' ? iso(state.anchor) : iso(state.anchor).slice(0, 7);
  const a = h('a', { href: URL.createObjectURL(new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/csv' })), download: `session-ledger-${name}.csv` });
  document.body.append(a);
  a.click();
  setTimeout(() => (URL.revokeObjectURL(a.href), a.remove()), 1000);
}

// ---------- navigation ----------

function goTo(view, date) {
  let d = startOfDay(date);
  if (d > today()) d = today();
  const changed = view !== state.view || d.getTime() !== state.anchor.getTime();
  state.view = view;
  state.anchor = d;
  if (!changed) return;
  state.open.clear();
  state.requests.clear();
  state.highlight = null;
  load();
}

function step(delta) {
  const a = state.anchor;
  if (state.view === 'day') return goTo('day', addDays(a, delta));
  const target = new Date(a.getFullYear(), a.getMonth() + delta, 1);
  goTo('month', new Date(target.getFullYear(), target.getMonth(), Math.min(a.getDate(), daysInMonth(target))));
}

function fromHash() {
  const d = /^#(\d{4})-(\d{2})-(\d{2})$/.exec(location.hash);
  if (d) return ['day', new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]))];
  const m = /^#(\d{4})-(\d{2})$/.exec(location.hash);
  if (m) return ['month', new Date(Number(m[1]), Number(m[2]) - 1, 1)];
  return ['day', today()];
}

[state.view, state.anchor] = fromHash();
if (state.anchor > today()) state.anchor = today();

$('#prev').addEventListener('click', () => step(-1));
$('#next').addEventListener('click', () => step(1));
$('#today').addEventListener('click', () => goTo(state.view, today()));
for (const b of document.querySelectorAll('.seg button')) b.addEventListener('click', () => goTo(b.dataset.view, state.anchor));
$('#csv').addEventListener('click', () => state.report && exportCsv());
$('#filter').addEventListener('input', (ev) => {
  state.filter = ev.target.value;
  if (state.report) renderTable();
});
for (const th of document.querySelectorAll('#sessions-table th[data-sort]')) {
  th.addEventListener('click', () => {
    const key = th.dataset.sort;
    state.sort = state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: key === 'label' || key === 'first_ts' ? 1 : -1 };
    renderTable();
  });
}
$('#sessions-table tbody').addEventListener('pointerleave', () => {
  highlightTimer = setTimeout(() => setHighlight(null), 80);
});
addEventListener('keydown', (ev) => {
  if (ev.target.closest?.('input, textarea') || ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if (ev.key === 'ArrowLeft') step(-1);
  else if (ev.key === 'ArrowRight') step(1);
  else if (ev.key === 't' || ev.key === 'T') goTo(state.view, today());
  else if (ev.key === 'd' || ev.key === 'D') goTo('day', state.anchor);
  else if (ev.key === 'm' || ev.key === 'M') goTo('month', state.anchor);
});
addEventListener('hashchange', () => goTo(...fromHash()));
let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.report && render(), 120);
});

load();
setInterval(poll, 10_000);
