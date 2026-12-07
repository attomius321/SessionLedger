// Decodes OTLP/HTTP JSON log exports (what Claude Code sends with OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json).
//
// Shape: { resourceLogs: [{ resource: { attributes }, scopeLogs: [{ logRecords: [{ timeUnixNano, body,
// attributes }] }] }] }. Attribute values are { stringValue | intValue | doubleValue | boolValue |
// arrayValue | kvlistValue }; intValue may be a string, since JSON numbers cannot hold every int64.

export function attrValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('intValue' in v) return Number(v.intValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('boolValue' in v) return Boolean(v.boolValue);
  if ('arrayValue' in v) return (v.arrayValue?.values ?? []).map(attrValue);
  if ('kvlistValue' in v) return attrsToObject(v.kvlistValue?.values);
  return null;
}

export function attrsToObject(list) {
  const out = {};
  if (!Array.isArray(list)) return out;
  for (const kv of list) if (kv && typeof kv.key === 'string') out[kv.key] = attrValue(kv.value);
  return out;
}

function nanosToMs(n) {
  if (n == null || n === '' || n === 0 || n === '0') return null;
  try {
    return Number(BigInt(n) / 1000000n);
  } catch {
    return null;
  }
}

/**
 * The events in one export, flattened: { name, ts (ms), attrs, resource }.
 * `name` drops the "claude_code." prefix: "api_request", "user_prompt", ...
 */
export function logEvents(body) {
  const out = [];
  for (const rl of body?.resourceLogs ?? []) {
    const resource = attrsToObject(rl?.resource?.attributes);
    for (const sl of rl?.scopeLogs ?? []) {
      for (const lr of sl?.logRecords ?? []) {
        if (!lr || typeof lr !== 'object') continue;
        const attrs = attrsToObject(lr?.attributes);
        const bodyName = typeof lr?.body?.stringValue === 'string' ? lr.body.stringValue : null;
        const name = String(attrs['event.name'] ?? bodyName ?? lr?.eventName ?? '').replace(/^claude_code\./, '');
        const parsed = typeof attrs['event.timestamp'] === 'string' ? Date.parse(attrs['event.timestamp']) : NaN;
        const ts = Number.isFinite(parsed) ? parsed : (nanosToMs(lr?.timeUnixNano) ?? nanosToMs(lr?.observedTimeUnixNano) ?? Date.now());
        out.push({ name, ts, attrs, resource });
      }
    }
  }
  return out;
}
