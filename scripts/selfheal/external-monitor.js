#!/usr/bin/env node
'use strict';
// SOCIA external health monitor — runs OUTSIDE the SOCIA server process (cron, GitHub Actions, a Worker,
// or any other host). It is what makes 24/7 detection possible when the app process is down, hung, or
// asleep (Render Free). One invocation = one probe (safe for cron / scheduled workflows).
//
// Config (env only — never put secrets in files):
//   MONITOR_TARGET_URL          required, e.g. https://socia-staging-api.onrender.com/health
//   MONITOR_STATE_FILE          optional, JSON state (failure streak, alert cooldown)
//   MONITOR_LOG_FILE            optional, JSONL log of every check outcome
//   MONITOR_WEBHOOK_URL         optional, POST JSON alert payload (generic webhook)
//   MONITOR_WEBHOOK_TOKEN       optional, sent as Authorization: Bearer <token>
//   MONITOR_HEARTBEAT_URL       optional, SOCIA endpoint /api/external-monitor/heartbeat
//   EXTERNAL_MONITOR_TOKEN      shared secret for the heartbeat endpoint (sent as X-Monitor-Token)
//   MONITOR_FAIL_THRESHOLD      consecutive failed probes before declaring DOWN (default 2)
//   MONITOR_TIMEOUT_MS          probe timeout (default 8000) — detects hung/unresponsive API
//   MONITOR_ALERT_COOLDOWN_MS   reminder interval while still down (default 30 min)
//   MONITOR_EXPECT_SERVICE      expected JSON "service" value (default socia-backend)
//
// Nothing here ever logs tokens, query strings with credentials, or full response bodies.
const fs = require('fs');
const os = require('os');
const path = require('path');

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const clamp = (s, n = 300) => String(s == null ? '' : s).slice(0, n);
const iso = d => new Date(d || Date.now()).toISOString();

function sanitize(text) {
  return clamp(String(text == null ? '' : text)
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]')
    .replace(/(token|secret|password|authorization)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/(postgres(?:ql)?:\/\/)[^\s'"]+/gi, '$1[redacted]')
    .replace(/[\r\n]+/g, ' '), 240);
}

function alertBody({ problem, impact, action, result, time }) {
  return `المشكلة: ${clamp(problem, 400)}\nالوقت: ${time || iso()}\nالتأثير: ${clamp(impact, 300)}\nالإجراء المتخذ: ${clamp(action, 300)}\nالنتيجة: ${clamp(result, 300)}`;
}

function createExternalMonitor(opts = {}) {
  const env = opts.env || process.env;
  const cfg = {
    targetUrl: opts.targetUrl || env.MONITOR_TARGET_URL || '',
    stateFile: opts.stateFile || env.MONITOR_STATE_FILE || path.join(os.tmpdir(), 'socia-external-monitor-state.json'),
    logFile: opts.logFile || env.MONITOR_LOG_FILE || '',
    webhookUrl: opts.webhookUrl || env.MONITOR_WEBHOOK_URL || '',
    webhookToken: opts.webhookToken || env.MONITOR_WEBHOOK_TOKEN || '',
    webhookFormat: opts.webhookFormat != null ? opts.webhookFormat : (env.MONITOR_WEBHOOK_FORMAT || ''),
    heartbeatUrl: opts.heartbeatUrl || env.MONITOR_HEARTBEAT_URL || '',
    heartbeatToken: opts.heartbeatToken || env.EXTERNAL_MONITOR_TOKEN || '',
    failThreshold: Math.max(1, num(opts.failThreshold != null ? opts.failThreshold : env.MONITOR_FAIL_THRESHOLD, 2)),
    timeoutMs: Math.max(500, num(opts.timeoutMs != null ? opts.timeoutMs : env.MONITOR_TIMEOUT_MS, 8000)),
    cooldownMs: Math.max(0, num(opts.cooldownMs != null ? opts.cooldownMs : env.MONITOR_ALERT_COOLDOWN_MS, 30 * 60 * 1000)),
    expectService: opts.expectService != null ? opts.expectService : (env.MONITOR_EXPECT_SERVICE || 'socia-backend'),
    fetchImpl: opts.fetchImpl || fetch,
    now: opts.now || (() => Date.now()),
  };
  if (!/^https?:\/\//i.test(cfg.targetUrl)) throw new Error('MONITOR_TARGET_URL must be an http(s) URL');

  function readState() {
    try {
      const s = JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'));
      return { status: 'ok', consecutive_failures: 0, last_alert_at: null, last_alert_kind: null, total_checks: 0, total_failures: 0, ...s };
    } catch (e) {
      return { status: 'ok', consecutive_failures: 0, last_alert_at: null, last_alert_kind: null, total_checks: 0, total_failures: 0 };
    }
  }
  function writeState(st) {
    try {
      fs.mkdirSync(path.dirname(cfg.stateFile), { recursive: true });
      const tmp = cfg.stateFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
      fs.renameSync(tmp, cfg.stateFile);
    } catch (e) { /* state persistence must never crash a probe */ }
  }
  function log(entry) {
    if (!cfg.logFile) return;
    try { fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true }); fs.appendFileSync(cfg.logFile, JSON.stringify(entry) + '\n'); } catch (e) {}
  }
  function hostOf(url) { try { return new URL(url).host; } catch (e) { return 'target'; } }

  async function probe() {
    const t0 = cfg.now();
    try {
      const r = await cfg.fetchImpl(cfg.targetUrl, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(cfg.timeoutMs) });
      const latency = Math.round(cfg.now() - t0);
      let body = null; let parseErr = null;
      try { body = await r.json(); } catch (e) { parseErr = 'invalid_json'; }
      const ok = !!(r && r.ok && body && body.ok === true && (!cfg.expectService || !body.service || body.service === cfg.expectService));
      const error = ok ? null : (r && !r.ok ? 'http_' + r.status : (parseErr || (body && body.ok === false ? 'health_not_ok' : 'unexpected_health_payload')));
      return { ok, http_status: r ? r.status : 0, latency_ms: latency, version: body && body.version ? clamp(body.version, 40) : null, uptime_s: body && body.uptime_s != null ? body.uptime_s : null, error, checked_at: iso(cfg.now()) };
    } catch (e) {
      const timedOut = e && (e.name === 'TimeoutError' || e.name === 'AbortError' || /timeout|aborted/i.test(String(e.message || '')));
      return { ok: false, http_status: 0, latency_ms: Math.round(cfg.now() - t0), version: null, uptime_s: null, error: timedOut ? 'timeout_hang' : sanitize(e && e.message ? e.message : e), checked_at: iso(cfg.now()) };
    }
  }

  async function sendWebhook(payload) {
    if (!cfg.webhookUrl) return { sent: false, reason: 'not_configured' };
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.webhookToken) headers.Authorization = 'Bearer ' + cfg.webhookToken;
      const wire = require('./webhook-format').formatPayload(payload, cfg.webhookFormat);
      const r = await cfg.fetchImpl(cfg.webhookUrl, { method: 'POST', headers, body: JSON.stringify(wire), signal: AbortSignal.timeout(5000) });
      return { sent: !!(r && r.ok), status: r ? r.status : 0 };
    } catch (e) { return { sent: false, error: sanitize(e && e.message ? e.message : e) }; }
  }

  async function sendHeartbeat(result, status, consecutiveFailures) {
    if (!cfg.heartbeatUrl) return { sent: false, reason: 'not_configured' };
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.heartbeatToken) headers['X-Monitor-Token'] = cfg.heartbeatToken;
      const payload = { source: 'external-monitor', target: hostOf(cfg.targetUrl), ok: result.ok, latency_ms: result.latency_ms, version: result.version, status, consecutive_failures: consecutiveFailures, checked_at: result.checked_at };
      const r = await cfg.fetchImpl(cfg.heartbeatUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) });
      return { sent: !!(r && r.ok), status: r ? r.status : 0 };
    } catch (e) { return { sent: false, error: sanitize(e && e.message ? e.message : e) }; }
  }

  async function checkOnce() {
    const prev = readState();
    const now = cfg.now();
    const probeRes = await probe();
    const st = { ...prev };
    st.total_checks = (prev.total_checks || 0) + 1;
    st.last_check_at = probeRes.checked_at;
    st.last_latency_ms = probeRes.latency_ms;
    st.last_http_status = probeRes.http_status;
    st.target = hostOf(cfg.targetUrl);

    let alert = null; // { event, payload }
    if (probeRes.ok) {
      st.consecutive_failures = 0;
      st.last_ok_at = probeRes.checked_at;
      st.last_version = probeRes.version || st.last_version || null;
      st.last_error = null;
      if (prev.status === 'down') {
        const downtimeStart = prev.down_since ? new Date(prev.down_since).getTime() : null;
        const minutes = downtimeStart ? Math.max(0, Math.round((now - downtimeStart) / 60000)) : null;
        alert = {
          event: 'external.recovery', severity: 'info',
          title: 'عادت خدمة SOCIA للاستجابة (مراقب خارجي)',
          payload: {
            source: 'SOCIA External Monitor', event: 'external.recovery', severity: 'info', title: 'عادت خدمة SOCIA للاستجابة',
            occurred_at: iso(now), target: st.target, version: probeRes.version, latency_ms: probeRes.latency_ms,
            body: alertBody({ problem: 'انقطاع الخدمة', impact: 'زالت المشكلة', action: 'فحص خارجي دوري لـ /health', result: 'الخدمة تستجيب مجددًا' + (minutes != null ? ` بعد نحو ${minutes} دقيقة` : '') }),
          },
        };
        st.status = 'ok'; st.down_since = null; st.recovered_at = iso(now);
      } else { st.status = 'ok'; }
      st.last_alert_kind = alert ? 'recovery' : st.last_alert_kind;
      if (alert) st.last_alert_at = iso(now);
    } else {
      st.consecutive_failures = (prev.consecutive_failures || 0) + 1;
      st.total_failures = (prev.total_failures || 0) + 1;
      st.last_failure_at = probeRes.checked_at;
      st.last_error = probeRes.error;
      const thresholdReached = st.consecutive_failures >= cfg.failThreshold;
      const wasDown = prev.status === 'down';
      const lastAlertMs = prev.last_alert_at ? new Date(prev.last_alert_at).getTime() : 0;
      const cooldownElapsed = !lastAlertMs || (now - lastAlertMs) >= cfg.cooldownMs;
      if (thresholdReached && !wasDown) {
        st.status = 'down'; st.down_since = probeRes.checked_at; st.last_alert_at = iso(now); st.last_alert_kind = 'down';
        alert = {
          event: 'external.down', severity: 'critical',
          title: `توقف خدمة SOCIA أو تعطل استجابتها (مراقب خارجي)`,
          payload: {
            source: 'SOCIA External Monitor', event: 'external.down', severity: 'critical',
            title: 'توقف خدمة SOCIA أو تعطل استجابتها (مراقب خارجي)', occurred_at: iso(now), target: st.target,
            consecutive_failures: st.consecutive_failures, error: probeRes.error, http_status: probeRes.http_status,
            body: alertBody({ problem: `${st.target} لم تجتز فحص /health (${probeRes.error || 'failed'})`, impact: 'المستخدمون لا يستطيعون الوصول إلى الخدمة', action: 'المراقب الخارجي المستقل يكتشف العطل', result: `فشل متتالٍ ${st.consecutive_failures} — قد يكون الخادم متوقفًا أو معلّقًا أو نائمًا` }),
          },
        };
      } else if (thresholdReached && wasDown && cooldownElapsed) {
        st.status = 'down'; st.last_alert_at = iso(now); st.last_alert_kind = 'still_down';
        alert = {
          event: 'external.still_down', severity: 'critical',
          title: 'خدمة SOCIA ما زالت متوقفة (تذكير من المراقب الخارجي)',
          payload: {
            source: 'SOCIA External Monitor', event: 'external.still_down', severity: 'critical',
            title: 'خدمة SOCIA ما زالت متوقفة', occurred_at: iso(now), target: st.target,
            consecutive_failures: st.consecutive_failures, error: probeRes.error,
            body: alertBody({ problem: `${st.target} ما زالت لا تستجيب (${probeRes.error || 'failed'})`, impact: 'استمرار انقطاع الخدمة', action: 'تذكير دوري', result: `فشل متتالٍ ${st.consecutive_failures}` }),
          },
        };
      }
    }

    let webhook = null;
    if (alert) {
      webhook = await sendWebhook(alert.payload);
      st.last_webhook = webhook;
      log({ at: iso(now), kind: 'alert', event: alert.event, title: alert.title, target: st.target, consecutive_failures: st.consecutive_failures, error: probeRes.error, webhook });
    }
    const heartbeat = await sendHeartbeat(probeRes, st.status, st.consecutive_failures);
    st.last_heartbeat = heartbeat;
    writeState(st);
    const entry = { at: iso(now), target: st.target, ok: probeRes.ok, http_status: probeRes.http_status, latency_ms: probeRes.latency_ms, version: probeRes.version, error: probeRes.error, status: st.status, consecutive_failures: st.consecutive_failures, alert: alert ? alert.event : null, webhook: webhook ? webhook.sent : null, heartbeat: heartbeat && heartbeat.sent };
    log(entry);
    return { ...entry, state: st, alert: alert ? alert.event : null, payload: alert ? alert.payload : null };
  }

  return { cfg, checkOnce, probe, sendWebhook, sendHeartbeat, readState };
}

module.exports = { createExternalMonitor, sanitize };

if (require.main === module) {
  const mon = createExternalMonitor();
  mon.checkOnce().then(r => {
    // One-line, secret-free summary for cron/workflow logs
    console.log(JSON.stringify({ ok: r.ok, target: r.target, http_status: r.http_status, latency_ms: r.latency_ms, version: r.version, status: r.status, consecutive_failures: r.consecutive_failures, alert: r.alert, webhook: r.webhook, heartbeat: r.heartbeat }));
    process.exit(0);
  }).catch(e => { console.error('external-monitor fatal:', sanitize(e && e.message ? e.message : e)); process.exit(1); });
}
