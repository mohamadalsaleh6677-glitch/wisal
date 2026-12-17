'use strict';
// A9: structured, secret-redacting logging helpers.
// Each log line is one JSON object; anything that looks like a credential (JWT, Bearer token,
// password=..., signed URL signature, DB/Redis URL with password) is replaced with [redacted].
const SECRET_PATTERNS = [
  // JWTs (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, '[redacted-jwt]'],
  // Authorization header values
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [redacted]'],
  // key=value / key: value pairs for common secret names
  [/((?:[A-Za-z0-9]+_)*(?:password|passwd|pwd|secret|token|authorization|api[_-]?key|access[_-]?key(?:_id)?|secret[_-]?access[_-]?key|refresh[_-]?token|current_password|new_password|jwt_secret|media_sign_secret)\s*["']?\s*[=:]\s*["']?)[^\s&"',;}]+/gi, '$1[redacted]'],
  // Signature-style query parameters (?s=..., &token=..., &sig=...)
  [/([?&](?:s|sig|signature|token|key|access_token|e_sig)=)[^&\s"']+/gi, '$1[redacted]'],
  // Credentials embedded in URLs (postgres://user:pass@host, redis://:pass@host)
  [/\b([a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:)[^@\s/]+@/gi, '$1[redacted]@'],
  // Bare connection strings are replaced completely.
  [/\bpostgres(?:ql)?:\/\/[^\s"']+/gi, 'postgres://[redacted]'],
  [/\brediss?:\/\/[^\s"']+/gi, 'redis://[redacted]'],
];

function redact(input, maxLen = 500) {
  let s = input === undefined || input === null ? '' : (typeof input === 'string' ? input : String(input));
  for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep);
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length > maxLen) s = s.slice(0, maxLen) + '…';
  return s;
}

function safeError(err) {
  if (!err) return { name: 'Error', message: 'unknown error' };
  const out = { name: redact(err.name || 'Error', 80), message: redact(err.message || String(err), 500) };
  if (err.code !== undefined && err.code !== null) out.code = redact(err.code, 60);
  if (err.stack) out.stack = redact(err.stack, 1500);
  return out;
}

function logEvent(level, event, fields = {}, sink = console) {
  const rec = { ts: new Date().toISOString(), level, event };
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined) continue;
    rec[k] = v;
  }
  let line;
  try {
    line = JSON.stringify(rec, (k, v) => (typeof v === 'string' ? redact(v, 1500) : v));
  } catch (e) {
    line = JSON.stringify({ ts: rec.ts, level, event, log_error: 'unserializable_fields' });
  }
  const fn = level === 'error' ? (sink.error || sink.log) : level === 'warn' ? (sink.warn || sink.log) : (sink.log || sink.info);
  if (typeof fn === 'function') fn.call(sink, line);
  return line;
}

// A tiny logger whose methods all emit structured JSON lines (used for startup/shutdown/db errors).
function createLogger(sink = console) {
  return {
    info: (event, fields) => logEvent('info', event, fields, sink),
    warn: (event, fields) => logEvent('warn', event, fields, sink),
    error: (event, fields) => logEvent('error', event, fields, sink),
  };
}

module.exports = { redact, safeError, logEvent, createLogger };
