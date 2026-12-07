// Builders for the OTLP/JSON that Claude Code sends (shape checked against Claude Code 2.1.339).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tempHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-ledger-test-'));
  process.env.SESSION_LEDGER_HOME = dir;
  return dir;
}

function value(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: v } : { doubleValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  return { stringValue: String(v) };
}

export function attrs(o) {
  return Object.entries(o).map(([key, v]) => ({ key, value: value(v) }));
}

/** One api_request event, with the attributes Claude Code sends (ids made up). */
export function apiRequest({ session, ts, id, model = 'claude-opus-5-5', cost = 0.01, input = 10, output = 100, cacheRead = 1000, w5 = 0, w1 = 500, source = 'main' }) {
  return {
    timeUnixNano: String(BigInt(ts) * 1000000n),
    observedTimeUnixNano: String(BigInt(ts) * 1000000n),
    body: { stringValue: 'claude_code.api_request' },
    attributes: attrs({
      'user.id': 'u'.repeat(64),
      'session.id': session,
      'user.email': 'someone@example.com',
      'anthropic.plan': 'max',
      'terminal.type': 'vscode',
      'event.name': 'api_request',
      'event.timestamp': new Date(ts).toISOString(),
      'event.sequence': 10,
      'prompt.id': 'p-1',
      model,
      input_tokens: input,
      output_tokens: output,
      cache_read_tokens: cacheRead,
      cache_creation_tokens: w5 + w1,
      cache_creation_5m_tokens: w5,
      cache_creation_1h_tokens: w1,
      cost_usd: cost,
      cost_usd_micros: Math.round(cost * 1e6),
      duration_ms: 978,
      request_id: id,
      speed: 'normal',
      query_source: source,
      effort: 'high',
    }),
  };
}

export function userPrompt({ session, ts, prompt }) {
  return {
    timeUnixNano: String(BigInt(ts) * 1000000n),
    body: { stringValue: 'claude_code.user_prompt' },
    attributes: attrs({ 'session.id': session, 'event.name': 'user_prompt', 'event.timestamp': new Date(ts).toISOString(), prompt_length: String(prompt.length), prompt }),
  };
}

export function exportOf(records) {
  return {
    resourceLogs: [
      {
        resource: { attributes: attrs({ 'service.name': 'claude-code', 'service.version': '2.1.339', 'os.type': 'linux' }) },
        scopeLogs: [{ scope: { name: 'com.anthropic.claude_code.events' }, logRecords: records }],
      },
    ],
  };
}
