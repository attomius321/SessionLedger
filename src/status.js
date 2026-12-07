// The status line's JSON reduced to what the ledger keeps. Kept apart from ledger.js so the status
// line tap, which runs after every reply, loads no database code.

/** The status line's JSON (as Claude Code passes it) reduced to what the ledger keeps. */
export function compactStatus(s, ts = Date.now()) {
  if (!s || typeof s !== 'object') return null;
  const rl = s.rate_limits ?? {};
  return {
    session_id: s.session_id,
    ts,
    session_name: s.session_name ?? null,
    cwd: s.workspace?.current_dir ?? s.cwd ?? null,
    project_dir: s.workspace?.project_dir ?? null,
    transcript_path: s.transcript_path ?? null,
    model: s.model?.id ?? null,
    version: s.version ?? null,
    cost_usd: s.cost?.total_cost_usd ?? null,
    five_pct: rl.five_hour?.used_percentage ?? null,
    five_reset: rl.five_hour?.resets_at ?? null,
    seven_pct: rl.seven_day?.used_percentage ?? null,
    seven_reset: rl.seven_day?.resets_at ?? null,
  };
}
