'use strict';
// SOCIA Self-Healing & Autonomous Monitoring System
// Core engine: metrics sampling, incident detection/diagnosis, guarded auto-repairs with backoff & circuit
// breaker, idempotent notification outbox, alerts (file log + webhook), error grouping and fix suggestions.
// Safety: repairs are allow-listed, never touch user data / admin permissions / security settings / schema,
// dangerous repairs require a fresh backup, risky or paid actions wait for explicit owner approval, and every
// action is written to the admin audit log with actor = auto-healer or admin:<username>.
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { monitorEventLoopDelay } = require('perf_hooks');

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);
const clamp = (s, n = 300) => String(s == null ? '' : s).slice(0, n);

// Only these actions may ever be executed automatically or manually through the self-heal API.
// Nothing in this catalog deletes rows, edits users/content, changes admin permissions/settings, or runs schema DDL.
const REPAIR_CATALOG = {
  'db.reconnect': { label: 'Re-check database and open a fresh pooled connection', timeoutMs: 8000 },
  'realtime.recover': { label: 'Re-attach the Socket.IO realtime service', timeoutMs: 8000, needsSupervisor: false },
  'memory.shed_load': { label: 'Enable load shedding (reject heavy writes while overloaded)', timeoutMs: 4000 },
  'notifications.retry': { label: 'Deliver pending notification outbox items (idempotent)', timeoutMs: 8000 },
  'release.rollback': { label: 'Switch to the previous healthy release', timeoutMs: 15000, dangerous: true },
  'service.restart': { label: 'Ask the supervisor to restart this service', timeoutMs: 2000, risky: true },
};
const AUTO_FOR_KIND = {
  db_down: 'db.reconnect', db_pool_exhausted: 'db.reconnect',
  realtime_down: 'realtime.recover',
  mem_high: 'memory.shed_load', cpu_high: 'memory.shed_load',
  notifications_failing: 'notifications.retry',
  release_unhealthy: 'release.rollback',
};
const RESOURCE_KINDS = new Set(['mem_high', 'cpu_high', 'storage_high', 'disk_high']);
const AUTO_RESOLVE_KINDS = new Set(['db_down', 'realtime_down', 'mem_high', 'cpu_high', 'notifications_failing', 'release_unhealthy', 'db_slow', 'latency_high', 'api_errors']);

// Fix-suggestion knowledge base: classifies repeated errors and explains the likely cause (no code is changed).
const FIX_RULES = [
  { re: /relation .* does not exist|column .* does not exist/i, category: 'config', confidence: 0.8,
    summary: 'Schema drift between code and database.',
    suggestions: ['Run the additive IF NOT EXISTS migrations at boot and verify the deployed build version.', 'Open a fix branch, add the missing column/table with an idempotent migration, run the full test suite on a clean database, then request owner approval. Never ALTER production automatically.'] },
  { re: /ECONNREFUSED|ETIMEDOUT|connection terminated|timeout expired|too many clients|server closed the connection/i, category: 'transient', confidence: 0.85,
    summary: 'Transient database connectivity problem (not a code bug).',
    suggestions: ['Let the guarded db.reconnect repair run and confirm the incident resolves.', 'If it repeats, check database plan/connection limits and pool size.'] },
  { re: /ENOSPC|no space left on device/i, category: 'resource', confidence: 0.95,
    summary: 'Storage is full.', suggestions: ['Free space / expand storage; review media retention and backups off-box. This needs a human.'] },
  { re: /OUT_OF_MEMORY|heap out of memory|Allocation failed/i, category: 'resource', confidence: 0.9,
    summary: 'Node heap exhaustion.', suggestions: ['Keep load shedding enabled, inspect large payload limits, and raise memory/upgrade plan if persistent.'] },
  { re: /duplicate key value violates unique constraint/i, category: 'bug', confidence: 0.7,
    summary: 'A write is not idempotent for this unique key.', suggestions: ['Use ON CONFLICT / idempotency key in the write path, add a regression test, open a fix branch.'] },
  { re: /ECONNRESET|socket hang up|EPIPE/i, category: 'transient', confidence: 0.7,
    summary: 'Transient network/socket reset.', suggestions: ['Client should retry (messages use idempotent client ids). If frequent, inspect proxy idle timeouts.'] },
  { re: /TypeError|ReferenceError|SyntaxError|is not a function|Cannot read propert/i, category: 'bug', confidence: 0.9,
    summary: 'Likely real programming error.', suggestions: ['Group by stack location, write a failing test, create an isolated fix branch, run the full suite before accepting.'] },
  { re: /invalid input syntax|violates .* constraint|null value in column/i, category: 'bug', confidence: 0.75,
    summary: 'Input validation gap reaching the database.', suggestions: ['Validate at the API boundary and add a test for the rejected input.'] },
  { re: /password|jwt|token|unauthorized|forbidden/i, category: 'security', confidence: 0.6,
    summary: 'Possible authorization / credential probing.', suggestions: ['Check security alert counters, tighten rate limits, review audit log. Never log raw tokens.'] },
];
function suggestFix(signature, sample) {
  const text = `${signature || ''} ${sample || ''}`;
  for (const r of FIX_RULES) if (r.re.test(text)) return { category: r.category, confidence: r.confidence, summary: r.summary, suggestions: r.suggestions };
  return { category: 'unknown', confidence: 0.3, summary: 'Unclassified error.', suggestions: ['Collect more samples and stack context, then add a targeted rule or test.'] };
}

function sanitizeErr(err) {
  let msg = err && err.message ? err.message : String(err || '');
  msg = msg.replace(/(password|secret|token|authorization|cookie|jwt)\s*[=:]\s*\S+/gi, '$1=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/g, 'Bearer [redacted]')
    .replace(/\b[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g, '[jwt]')
    .replace(/(postgres(?:ql)?:\/\/)[^\s'"]+/gi, '$1[redacted]');
  return clamp(msg, 400);
}
function signatureOf(msg) { return sanitizeErr(msg).toLowerCase().replace(/\b\d+\b/g, '#').replace(/[0-9a-f]{8,}/g, '[hex]').replace(/\s+/g, ' ').slice(0, 200); }
function iso(d) { return new Date(d || Date.now()).toISOString(); }

function createSelfHeal({ pool, env = {}, log = console, version = 'dev', storage = null, leader = null }) {
  const baseDir = path.resolve(__dirname, '..');
  const cfg = {
    intervalMs: num(env.SELFHEAL_INTERVAL_MS, 15000),
    autoRepair: env.SELFHEAL_AUTO_REPAIR !== '0',
    maxAttempts: num(env.SELFHEAL_MAX_ATTEMPTS, 3),
    backoffMs: num(env.SELFHEAL_BACKOFF_MS, 20000),
    backoffMaxMs: num(env.SELFHEAL_BACKOFF_MAX_MS, 15 * 60 * 1000),
    circuitThreshold: num(env.SELFHEAL_CIRCUIT_THRESHOLD, 3),
    circuitMs: num(env.SELFHEAL_CIRCUIT_MS, 15 * 60 * 1000),
    cpuWarn: num(env.SELFHEAL_CPU_WARN, 88),
    memWarn: num(env.SELFHEAL_MEM_WARN, 90),
    dbLatencyWarnMs: num(env.SELFHEAL_DB_LATENCY_WARN_MS, 1500),
    errorRateWarn: num(env.SELFHEAL_ERROR_RATE_WARN, 0.25),
    p95WarnMs: num(env.SELFHEAL_P95_WARN_MS, 2000),
    diskWarn: num(env.SELFHEAL_DISK_WARN, 90),
    backupStaleHours: num(env.SELFHEAL_BACKUP_STALE_HOURS, 26),
    errorRepeat: num(env.SELFHEAL_ERROR_REPEAT, 5),
    securityBurst: num(env.SELFHEAL_SECURITY_BURST, 40),
    webhookUrl: env.ALERT_WEBHOOK_URL || '',
    webhookToken: env.ALERT_WEBHOOK_TOKEN || '',
    webhookFormat: env.ALERT_WEBHOOK_FORMAT || '',
    alertDedupeMs: num(env.SELFHEAL_ALERT_REPEAT_MS, 10 * 60 * 1000),
    alertLogFile: env.ALERT_LOG_FILE || path.join(os.tmpdir(), 'socia-alerts.log'),
    backupDir: env.BACKUP_DIR || path.join(os.homedir(), 'socia-backups'),
    releasesDir: env.RELEASES_DIR || path.join(os.homedir(), 'socia-releases'),
    releaseHealthUrl: env.RELEASE_HEALTH_URL || '',
    releaseFailChecks: num(env.SELFHEAL_RELEASE_FAIL_CHECKS, 2),
    autoRollback: env.SELFHEAL_AUTO_ROLLBACK !== '0',
    externalMonitorToken: env.EXTERNAL_MONITOR_TOKEN || '',
    externalHeartbeatStaleS: num(env.EXTERNAL_MONITOR_STALE_S, 900),
  };

  const state = {
    running: false, timer: null, lastTickAt: null, ticks: 0, version,
    realtime: null, restoreRealtime: null, onRestart: null, fetchImpl: null,
    shedding: false, shedSince: null, lastMetrics: null, lastError: null,
    http: { total: 0, errors: 0, latencies: [], authFailures: 0, rateLimited: 0, uploadFailures: 0 },
    httpWindow: { reqTotal: 0, reqErrors: 0, p95Ms: 0, errorRate: 0, authFailures: 0, rateLimited: 0, uploadFailures: 0 },
    errorGroups: new Map(), // signature -> {count, sample, source} for the current tick window
    cpuPrev: null, loop: monitorEventLoopDelay({ resolution: 20 }), activeConditions: new Set(),
    alerts: { delivered: 0, failed: 0, lastError: null, lastAt: null, suppressed: 0 },
    fallbackAlerts: new Map(), // dedupe window for DB-down fallback alerts: key -> { at, suppressed }
    dbDownSince: null,
    // S2: optional leader elector (shared state). null = always leader (single-instance default).
    isLeader: !leader, skippedTicks: 0, leaderFallbacks: 0,
  };

  const doFetch = (...a) => (state.fetchImpl || fetch)(...a);
  const q = (text, params) => pool.query(text, params);

  // ---------------- audit ----------------
  async function audit(actor, action, details = {}, targetId = null, targetType = 'system') {
    try {
      await q('INSERT INTO admin_audit_log(admin_id,actor_username,action,target_type,target_id,details) VALUES(NULL,$1,$2,$3,$4,$5)',
        [clamp(actor, 60), clamp('selfheal.' + action, 80), targetType, targetId == null ? null : String(targetId), JSON.stringify(details || {})]);
    } catch (e) { log.warn && log.warn('[selfheal] audit failed', sanitizeErr(e)); }
  }

  // ---------------- alerts ----------------
  async function dispatchAlert(row) {
    const payload = { source: 'SOCIA Self-Healing', alert_id: row.id, incident_id: row.incident_id, event: row.event, severity: row.severity, title: row.title, occurred_at: iso(row.created_at), body: row.body };
    const wire = require('../scripts/selfheal/webhook-format').formatPayload(payload, cfg.webhookFormat);
    let channel = 'local-log', ok = true, lastErr = null;
    try { fs.appendFileSync(cfg.alertLogFile, JSON.stringify(payload) + '\n'); } catch (e) { ok = false; lastErr = 'log_write_failed'; }
    if (cfg.webhookUrl) {
      channel = 'webhook+log';
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (cfg.webhookToken) headers.Authorization = 'Bearer ' + cfg.webhookToken;
        const r = await doFetch(cfg.webhookUrl, { method: 'POST', headers, body: JSON.stringify(wire), signal: AbortSignal.timeout(num(env.ALERT_WEBHOOK_TIMEOUT_MS, 5000)) });
        if (r && r.ok) ok = true; else { ok = false; lastErr = 'http_' + (r ? r.status : 'no_response'); }
      } catch (e) { ok = false; lastErr = sanitizeErr(e); }
    }
    const attempts = (row.attempts || 0) + 1;
    try {
      await q("UPDATE sys_alerts SET status=$2, channel=$3, attempts=$4, last_error=$5, delivered_at=CASE WHEN $2='delivered' THEN now() ELSE delivered_at END WHERE id=$1",
        [row.id, ok ? 'delivered' : 'failed', channel, attempts, lastErr]);
    } catch (e) { /* DB might be down; alert stays pending and is retried */ }
    if (ok) state.alerts.delivered++; else { state.alerts.failed++; state.alerts.lastError = lastErr; }
    state.alerts.lastAt = new Date().toISOString();
    return ok;
  }
  async function createAlert({ incidentId = null, event, severity = 'warning', title, body, incident = null }) {
    const row = { incident_id: incidentId, event, severity, title: clamp(title, 200), body: clamp(body, 2000) };
    try {
      const ins = await q('INSERT INTO sys_alerts(incident_id,event,severity,title,body) VALUES($1,$2,$3,$4,$5) RETURNING *', [row.incident_id, row.event, row.severity, row.title, row.body]);
      const ok = await dispatchAlert(ins.rows[0]);
      return { ...ins.rows[0], status: ok ? 'delivered' : 'failed', last_error: ok ? null : state.alerts.lastError };
    } catch (e) {
      // DB down: still emit to the local log AND the webhook (if configured) so the outage is never silent.
      // Dedupe: while the same outage persists, emit once per window instead of on every tick.
      const key = event + '|' + row.title;
      const nowMs = Date.now();
      const prev = state.fallbackAlerts.get(key);
      if (prev && cfg.alertDedupeMs > 0 && (nowMs - prev.at) < cfg.alertDedupeMs) {
        prev.suppressed++; state.alerts.suppressed++; state.fallbackAlerts.set(key, prev);
        return null;
      }
      const repeatNote = prev && prev.suppressed > 0 ? `\n(تم كبح ${prev.suppressed} تنبيهًا مكررًا خلال ${Math.round((nowMs - prev.at) / 1000)} ثانية)` : '';
      state.fallbackAlerts.set(key, { at: nowMs, suppressed: 0 });
      const fallback = { source: 'SOCIA Self-Healing', event, severity, title: row.title, occurred_at: iso(), body: row.body + repeatNote, db_error: sanitizeErr(e) };
      try { fs.appendFileSync(cfg.alertLogFile, JSON.stringify(fallback) + '\n'); } catch (_) {}
      if (cfg.webhookUrl) {
        try {
          const headers = { 'Content-Type': 'application/json' };
          if (cfg.webhookToken) headers.Authorization = 'Bearer ' + cfg.webhookToken;
          const fallbackWire = require('../scripts/selfheal/webhook-format').formatPayload(fallback, cfg.webhookFormat);
          const r = await doFetch(cfg.webhookUrl, { method: 'POST', headers, body: JSON.stringify(fallbackWire), signal: AbortSignal.timeout(num(env.ALERT_WEBHOOK_TIMEOUT_MS, 5000)) });
          if (r && r.ok) state.alerts.delivered++; else { state.alerts.failed++; state.alerts.lastError = 'http_' + (r ? r.status : 'no_response'); }
        } catch (er) { state.alerts.failed++; state.alerts.lastError = sanitizeErr(er); }
      }
      state.alerts.lastAt = new Date().toISOString();
      return null;
    }
  }
  function alertBody({ problem, impact, action, result, time }) {
    return `المشكلة: ${clamp(problem, 500)}\nالوقت: ${time || iso()}\nالتأثير: ${clamp(impact, 400)}\nالإجراء المتخذ: ${clamp(action, 400)}\nالنتيجة: ${clamp(result, 400)}`;
  }
  async function retryPendingAlerts() {
    try {
      const { rows } = await q("SELECT * FROM sys_alerts WHERE status='pending' AND attempts < 3 ORDER BY id LIMIT 20");
      for (const r of rows) await dispatchAlert(r);
    } catch (e) { /* ignore when DB down */ }
  }

  // ---------------- incidents & guarded repairs ----------------
  async function raiseIncident(kind, { severity = 'warning', title, detail = '', meta = {}, fingerprint = null } = {}) {
    const fp = fingerprint || kind;
    let row, isNew = false;
    try {
      const cur = await q("SELECT * FROM sys_incidents WHERE fingerprint=$1 AND status IN ('open','repairing') LIMIT 1", [fp]);
      if (cur.rows[0]) {
        row = (await q('UPDATE sys_incidents SET occurrences=occurrences+1, last_seen=now(), severity=$2 WHERE id=$1 RETURNING *', [cur.rows[0].id, severity])).rows[0];
      } else {
        isNew = true;
        row = (await q('INSERT INTO sys_incidents(fingerprint,kind,severity,title,detail,meta) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [fp, kind, severity, title, detail, JSON.stringify(meta)])).rows[0];
        await createAlert({
        incidentId: row.id, event: RESOURCE_KINDS.has(kind) ? 'resource.high' : 'incident.detected', severity, title,
        body: alertBody({ problem: title + (detail ? ' — ' + detail : ''), impact: meta.impact || 'خدمة SOCIA', action: 'تسجيل الحادث وتشغيل فحص الإصلاح التلقائي', result: 'الحادث مفتوح', time: iso(row.first_seen) }),
        });
      }
    } catch (e) {
      // database unavailable: emit the alert to the local alert log so the outage is never silent
      await createAlert({ event: 'incident.detected', severity, title: kind + ': ' + title, body: alertBody({ problem: '[' + kind + '] ' + title + (detail ? ' — ' + detail : '') + ' (DB unreachable: ' + sanitizeErr(e) + ')', impact: meta.impact || 'خدمة SOCIA', action: 'محاولة تسجيل الحادث في قاعدة البيانات', result: 'تعذّر الوصول لقاعدة البيانات — أُرسل التنبيه للسجل المحلي', time: iso() }) });
      return { incident: null, isNew: false, db_unavailable: true };
    }
    if (isNew && cfg.autoRepair) {
      const action = AUTO_FOR_KIND[kind];
      if (action) {
        // release rollback is only automatic when explicitly enabled
        if (action === 'release.rollback' && !cfg.autoRollback) {
          await q('UPDATE sys_incidents SET needs_human=true WHERE id=$1', [row.id]);
          await createAlert({ incidentId: row.id, event: 'human.required', severity: 'critical', title: 'فشل إصدار جديد — يلزم قرار التراجع', body: alertBody({ problem: title, impact: 'الإصدار الحالي لا يجتاز فحص الصحة', action: 'لم يُنفَّذ تراجع تلقائي (SELFHEAL_AUTO_ROLLBACK=0)', result: 'بانتظار موافقة المالك' }) });
        } else {
          await runRepair(row.id, action, { actor: 'auto-healer' });
        }
      }
    }
    return { incident: row, isNew };
  }
  async function resolveIncident(id, by = 'auto-healer', note = '') {
    const r = await q("UPDATE sys_incidents SET status='resolved', resolved_at=now(), needs_human=false WHERE id=$1 AND status IN ('open','repairing') RETURNING *", [id]);
    if (r.rows[0]) await audit(by, 'incident_resolved', { kind: r.rows[0].kind, note });
    return r.rows[0] || null;
  }
  async function clearCondition(kind, note = 'observed_healthy') {
    const rows = (await q("SELECT id FROM sys_incidents WHERE kind=$1 AND status IN ('open','repairing')", [kind])).rows;
    for (const r of rows) {
      await resolveIncident(r.id, 'auto-healer', note);
      await createAlert({ incidentId: r.id, event: 'repair.succeeded', severity: 'info', title: 'زالت الحالة تلقائيًا', body: alertBody({ problem: `الحالة ${kind}`, impact: 'لا تأثير حالي', action: 'مراقبة مستمرة', result: 'عادت الخدمة للوضع الطبيعي دون تدخل' }) });
    }
    return rows.length;
  }
  async function stateRow(action) {
    const r = await q('SELECT * FROM sys_repair_state WHERE action=$1', [action]);
    if (r.rows[0]) return r.rows[0];
    return (await q('INSERT INTO sys_repair_state(action) VALUES($1) ON CONFLICT (action) DO UPDATE SET action=EXCLUDED.action RETURNING *', [action])).rows[0];
  }
  async function pendingApprovalExists(incidentId, action) {
    const r = await q("SELECT id FROM sys_approvals WHERE incident_id IS NOT DISTINCT FROM $1 AND action=$2 AND status='pending' LIMIT 1", [incidentId, action]);
    return r.rows[0] || null;
  }
  async function requestApproval(incidentId, action, reason, params = {}) {
    const ex = await pendingApprovalExists(incidentId, action);
    if (ex) return ex;
    const r = await q('INSERT INTO sys_approvals(incident_id,action,params,reason) VALUES($1,$2,$3,$4) RETURNING *', [incidentId, action, JSON.stringify(params), reason]);
    if (incidentId) await q('UPDATE sys_incidents SET needs_human=true WHERE id=$1', [incidentId]);
    await createAlert({ incidentId, event: 'human.required', severity: 'warning', title: 'إجراء يتطلب موافقة المالك: ' + action, body: alertBody({ problem: reason, impact: 'الإجراء محجوب حتى الموافقة', action: 'إنشاء طلب موافقة #' + r.rows[0].id, result: 'بانتظار الموافقة' }) });
    await audit('auto-healer', 'approval_requested', { action, reason, approval_id: r.rows[0].id }, incidentId, 'incident');
    return r.rows[0];
  }

  // ---------------- repair handlers ----------------
  const handlers = {
    async 'db.reconnect'() {
      const c = await pool.connect();
      try { const t0 = Date.now(); await c.query('SELECT 1'); return { ok: true, detail: { latency_ms: Date.now() - t0, total: pool.totalCount, idle: pool.idleCount } }; }
      finally { c.release(); }
    },
    async 'realtime.recover'() {
      const healthy = () => state.realtime && typeof state.realtime.toUser === 'function' && typeof state.realtime.isOnline === 'function';
      if (healthy()) return { ok: true, detail: { already_healthy: true } };
      if (typeof state.restoreRealtime === 'function') {
        const rt = await state.restoreRealtime();
        if (rt) state.realtime = rt;
        if (!healthy()) throw new Error('realtime_restore_failed');
        return { ok: true, detail: { restored: true } };
      }
      throw new Error('realtime_unavailable_no_restore_hook');
    },
    async 'memory.shed_load'() {
      state.shedding = true; state.shedSince = new Date().toISOString();
      return { ok: true, detail: { shedding: true }, verify: { ok: state.shedding === true } };
    },
    async 'notifications.retry'() {
      const r = await deliverOutbox(50);
      if (r.failed > 0) throw new Error('outbox_delivery_failed:' + r.failed);
      return { ok: true, detail: r };
    },
    async 'release.rollback'() {
      const rm = require('../scripts/selfheal/release-manager');
      const r = await rm.rollback({ releasesDir: cfg.releasesDir, fetchImpl: state.fetchImpl || fetch });
      if (!r.ok || !r.verified) throw new Error('rollback_verification_failed:' + JSON.stringify(r.verify || {}));
      return { ok: true, detail: r };
    },
    async 'service.restart'() {
      if (typeof state.onRestart !== 'function') throw new Error('restart_requires_supervisor');
      const fn = state.onRestart; setImmediate(() => fn());
      return { ok: true, detail: { scheduled: true } };
    },
  };

  async function runRepair(incidentId, action, opts = {}) {
    const actor = opts.actor || 'auto-healer';
    const cat = REPAIR_CATALOG[action];
    const base = { incident_id: incidentId, action, actor, approved_by: opts.approvedBy || null };
    const record = async (status, detail = {}, verify = {}) => {
      try {
        const ins = await q('INSERT INTO sys_repairs(incident_id,action,actor,approved_by,status,detail,verify,finished_at) VALUES($1,$2,$3,$4,$5,$6,$7,now()) RETURNING *',
          [incidentId, action, actor, base.approved_by, status, JSON.stringify(detail || {}), JSON.stringify(verify || {})]);
        return ins.rows[0];
      } catch (e) { return { id: null, started_at: new Date().toISOString(), db_error: sanitizeErr(e) }; }
    };
    const safeQ = async (...a) => { try { return await q(...a); } catch (e) { return { rows: [] }; } };
    if (!cat || typeof handlers[action] !== 'function') {
      await record('blocked', { reason: 'action_not_allowed' });
      await audit(actor, 'action_blocked', { action, reason: 'not_in_allowlist' }, incidentId, 'incident');
      return { ok: false, status: 'blocked', reason: 'action_not_allowed' };
    }
    if (opts.requiresApproval && !opts.approvedBy) {
      const ap = await requestApproval(incidentId, action, opts.approvalReason || 'إجراء خطير/مدفوع يتطلب موافقة صريحة');
      await record('pending_approval', { approval_id: ap.id });
      return { ok: false, status: 'pending_approval', approval_id: ap.id };
    }
    const inc = incidentId ? (await safeQ('SELECT * FROM sys_incidents WHERE id=$1', [incidentId])).rows[0] : null;
    let st;
    try { st = await stateRow(action); }
    catch (e) {
      // Storage unavailable: the guarded handler still runs (e.g. db.reconnect) but state cannot be persisted.
      const r0 = await handlers[action](inc).catch(er => ({ ok: false, error: sanitizeErr(er) }));
      const ok0 = !!(r0 && r0.ok !== false && !(r0.verify && r0.verify.ok === false));
      await createAlert({ incidentId, event: ok0 ? 'repair.succeeded' : 'repair.failed', severity: ok0 ? 'info' : 'critical', title: (ok0 ? 'نجح الإصلاح: ' : 'فشل الإصلاح: ') + action, body: alertBody({ problem: inc ? inc.title : 'إصلاح يدوي', impact: 'خدمة SOCIA', action: action, result: ok0 ? 'تم التحقق (تعذّر تسجيل النتيجة في قاعدة البيانات)' : 'فشل: ' + (r0 && r0.error ? r0.error : 'storage_unavailable') }) });
      return { ok: ok0, status: ok0 ? 'succeeded' : 'failed', detail: (r0 && r0.detail) || {}, verify: (r0 && r0.verify) || { ok: ok0 }, persisted: false };
    }
    if (st.circuit_open_until && new Date(st.circuit_open_until) > new Date()) {
      if (inc) await q('UPDATE sys_incidents SET needs_human=true WHERE id=$1', [incidentId]);
      await record('blocked', { reason: 'circuit_open_until', circuit_open_until: st.circuit_open_until });
      if (!opts.suppressAlert) await createAlert({ incidentId, event: 'human.required', severity: 'critical', title: 'الإصلاح التلقائي متوقف مؤقتًا: ' + action, body: alertBody({ problem: 'تكرر فشل الإصلاح ' + st.consecutive_failures + ' مرات', impact: 'الحادث مفتوح دون معالجة تلقائية', action: 'فتح قاطع الدائرة (Circuit Breaker) حتى ' + iso(st.circuit_open_until), result: 'مطلوب تدخل بشري أو إعادة تعيين القاطع' }) });
      return { ok: false, status: 'blocked', reason: 'circuit_open' };
    }
    if (inc && inc.repair_attempts >= cfg.maxAttempts) {
      await q('UPDATE sys_incidents SET needs_human=true WHERE id=$1', [incidentId]);
      await record('blocked', { reason: 'max_attempts', attempts: inc.repair_attempts });
      if (!opts.suppressAlert) await createAlert({ incidentId, event: 'human.required', severity: 'critical', title: 'استنفدت محاولات الإصلاح: ' + action, body: alertBody({ problem: 'بلغ عدد المحاولات الحد الأقصى (' + cfg.maxAttempts + ')', impact: 'الحادث ما زال مفتوحًا', action: 'إيقاف المحاولات التلقائية', result: 'مطلوب تدخل بشري' }) });
      return { ok: false, status: 'blocked', reason: 'max_attempts' };
    }
    if (cat.dangerous) {
      const bk = backupStatus();
      if (bk.stale) {
        const ap = await requestApproval(incidentId, action, 'لا توجد نسخة احتياطية حديثة قبل إجراء خطير (' + (bk.lastBackupAt || 'لا يوجد') + ')');
        await record('pending_approval', { reason: 'backup_stale', approval_id: ap.id });
        return { ok: false, status: 'pending_approval', reason: 'backup_stale', approval_id: ap.id };
      }
    }
    if (cat.risky && env.SOCIA_SUPERVISED !== '1') {
      await record('blocked', { reason: 'requires_supervisor' });
      return { ok: false, status: 'blocked', reason: 'requires_supervisor' };
    }

    // schedule next retry with exponential backoff before running
    const attempt = (inc ? inc.repair_attempts : 0) + 1;
    const delayMs = Math.min(cfg.backoffMs * Math.pow(2, attempt - 1), cfg.backoffMaxMs);
    if (inc) await safeQ('UPDATE sys_incidents SET status=\'repairing\', repair_attempts=$2, next_retry_at=now() + ($3 || \' milliseconds\')::interval WHERE id=$1', [incidentId, attempt, String(delayMs)]);
    await safeQ('UPDATE sys_repair_state SET last_run_at=now() WHERE action=$1', [action]);

    const started = await record('started', { attempt, delay_ms: delayMs });
    await audit(actor, 'repair_started', { action, incident_id: incidentId, attempt }, incidentId, 'incident');
    await createAlert({ incidentId, event: 'repair.started', severity: inc ? inc.severity : 'warning', title: 'بدء إصلاح تلقائي: ' + action, body: alertBody({ problem: inc ? inc.title : 'إصلاح يدوي', impact: inc ? (inc.meta && inc.meta.impact) || 'خدمة SOCIA' : 'لا تأثير', action: action + ' (المحاولة ' + attempt + ')', result: 'جارٍ التنفيذ', time: iso(started.started_at) }) });

    let res, err = null;
    try {
      res = await Promise.race([
        handlers[action](inc),
        new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('repair_timeout')), cat.timeoutMs); if (t.unref) t.unref(); }),
      ]);
      if (!res || res.ok === false) throw new Error((res && res.reason) || 'repair_returned_failure');
      if (res.verify && res.verify.ok === false) throw new Error('verification_failed');
    } catch (e) { err = sanitizeErr(e); }

    if (!err) {
      await q('UPDATE sys_repairs SET status=\'succeeded\', verify=$2, detail=detail || $3::jsonb, finished_at=now() WHERE id=$1', [started.id, JSON.stringify(res.verify || { ok: true }), JSON.stringify({ result: res.detail || {} })]);
      await safeQ('UPDATE sys_repair_state SET consecutive_failures=0, total_success=total_success+1, last_result=\'succeeded\', updated_at=now() WHERE action=$1', [action]);
      if (incidentId) await resolveIncident(incidentId, actor, action);
      await audit(actor, 'repair_succeeded', { action, incident_id: incidentId, verify: res.verify || {} }, incidentId, 'incident');
      await createAlert({ incidentId, event: 'repair.succeeded', severity: 'info', title: 'نجح الإصلاح: ' + action, body: alertBody({ problem: inc ? inc.title : 'إصلاح يدوي', impact: 'تمت المعالجة', action: action, result: 'تم التحقق من نجاح الإصلاح' }) });
      // post-action confirm for memory shedding: keep flag until condition clears on a later tick
      return { ok: true, status: 'succeeded', detail: res.detail || {}, verify: res.verify || { ok: true } };
    }

    const failed = await record('failed', { attempt, error: err });
    await safeQ('UPDATE sys_repairs SET finished_at=now() WHERE id=$1', [failed.id]);
    const st2 = (await safeQ('UPDATE sys_repair_state SET consecutive_failures=consecutive_failures+1, total_failures=total_failures+1, last_result=$2, circuit_open_until=CASE WHEN consecutive_failures+1 >= $3::int THEN now() + ($4 || \' milliseconds\')::interval ELSE circuit_open_until END, updated_at=now() WHERE action=$1 RETURNING *', [action, 'failed:' + err, String(cfg.circuitThreshold), String(cfg.circuitMs)])).rows[0];
    const exhausted = inc && attempt >= cfg.maxAttempts;
    const opened = st2 && st2.circuit_open_until && new Date(st2.circuit_open_until) > new Date();
    if (incidentId && (exhausted || opened)) await q('UPDATE sys_incidents SET needs_human=true WHERE id=$1', [incidentId]);
    await audit(actor, 'repair_failed', { action, incident_id: incidentId, error: err, attempt }, incidentId, 'incident');
    await createAlert({ incidentId, event: 'repair.failed', severity: 'critical', title: 'فشل الإصلاح: ' + action, body: alertBody({ problem: inc ? inc.title : 'إصلاح يدوي', impact: 'الخدمة قد تبقى متأثرة', action: action + ' (المحاولة ' + attempt + ')', result: 'فشل: ' + err }) });
    if (exhausted || opened) {
      await createAlert({ incidentId, event: 'human.required', severity: 'critical', title: 'مطلوب تدخل بشري: ' + (inc ? inc.title : action), body: alertBody({ problem: 'فشل الإصلاح التلقائي ' + (opened ? 'وتوقف القاطع' : 'واستنفد المحاولات'), impact: 'الخدمة تحتاج معالجة يدوية', action: 'إيقاف الإصلاح التلقائي لهذا الإجراء', result: 'بانتظار تدخل المالك/المشرف' }) });
    }
    return { ok: false, status: 'failed', error: err };
  }

  // ---------------- notification outbox (idempotent) ----------------
  async function enqueueNotification({ userId, actorId = null, type, postId = null, dedupeKey = null }) {
    const key = dedupeKey || `${type}:${userId}:${actorId || 0}:${postId || ''}:${Date.now()}`;
    const r = await q('INSERT INTO notification_outbox(dedupe_key,user_id,actor_id,type,post_id) VALUES($1,$2,$3,$4,$5) ON CONFLICT (dedupe_key) DO NOTHING RETURNING *', [key, userId, actorId, type, postId == null ? null : String(postId)]);
    return { queued: !!r.rows[0], duplicate: !r.rows[0], row: r.rows[0] || null };
  }
  async function deliverOutbox(limit = 50, opts = {}) {
    const out = { delivered: 0, failed: 0, pending: 0 };
    const client = await pool.connect();
    try {
      const due = await client.query("SELECT * FROM notification_outbox WHERE status='pending' AND next_attempt_at <= now() ORDER BY id LIMIT $1", [limit]);
      for (const row of due.rows) {
        await client.query('BEGIN');
        try {
          if (typeof opts.deliverFn === 'function') await opts.deliverFn(row, client);
          else await client.query('INSERT INTO notifications(user_id,actor_id,type,post_id) VALUES($1,$2,$3,$4)', [row.user_id, row.actor_id, row.type, row.post_id]);
          await client.query("UPDATE notification_outbox SET status='delivered', delivered_at=now(), attempts=attempts+1, last_error=NULL WHERE id=$1", [row.id]);
          await client.query('COMMIT');
          out.delivered++;
        } catch (e) {
          await client.query('ROLLBACK');
          const attempts = (row.attempts || 0) + 1;
          const delay = Math.min(cfg.backoffMs * Math.pow(2, attempts - 1), cfg.backoffMaxMs);
          await client.query("UPDATE notification_outbox SET attempts=$2, last_error=$3, status=CASE WHEN $2::int >= 5 THEN 'failed' ELSE 'pending' END, next_attempt_at=now() + ($4::text || ' milliseconds')::interval WHERE id=$1", [row.id, attempts, sanitizeErr(e), String(delay)]);
          out.failed++;
        }
      }
      out.pending = (await client.query("SELECT count(*)::int n FROM notification_outbox WHERE status='pending'")).rows[0].n;
    } finally { client.release(); }
    return out;
  }

  // ---------------- backups / releases ----------------
  function backupStatus() {
    const out = { dir: cfg.backupDir, exists: false, lastBackupAt: null, ageHours: null, stale: true, latestDir: null, hasChecksums: false, count: 0, latestFiles: 0 };
    try {
      if (!fs.existsSync(cfg.backupDir)) return out;
      out.exists = true;
      const items = fs.readdirSync(cfg.backupDir).filter(n => /^\d{8}T\d{6}Z$/.test(n)).map(n => ({ n, full: path.join(cfg.backupDir, n), m: fs.statSync(path.join(cfg.backupDir, n)).mtimeMs })).filter(x => fs.statSync(x.full).isDirectory()).sort((a, b) => b.n.localeCompare(a.n));
      out.count = items.length;
      if (items.length) {
        const latest = items[0];
        out.latestDir = latest.full; out.lastBackupAt = new Date(latest.m).toISOString();
        out.ageHours = Math.round(((Date.now() - latest.m) / 3600000) * 10) / 10;
        out.stale = out.ageHours > cfg.backupStaleHours;
        const files = fs.readdirSync(latest.full);
        out.latestFiles = files.length; out.hasChecksums = files.includes('SHA256SUMS.txt');
      }
    } catch (e) { out.error = sanitizeErr(e); }
    return out;
  }
  async function releaseInfo() {
    try {
      const rm = require('../scripts/selfheal/release-manager');
      const s = rm.readState(cfg.releasesDir);
      return { current: s.current ? s.current.version : null, previous: s.previous ? s.previous.version : null, current_info: s.current || null, previous_info: s.previous || null, history: (s.history || []).slice(-10).reverse(), releases_dir: cfg.releasesDir };
    } catch (e) { return { current: null, previous: null, history: [], error: sanitizeErr(e) }; }
  }

  // ---------------- monitoring ----------------
  let lastReleaseCheck = 0;
  function diskPct() {
    try { const s = fs.statfsSync(baseDir); const total = s.blocks * s.bsize; const free = s.bavail * s.bsize; return pct(total - free, total); } catch (e) { return null; }
  }
  function cpuPct() {
    const cpus = os.cpus(); let idle = 0, total = 0;
    for (const c of cpus) { for (const k in c.times) total += c.times[k]; idle += c.times.idle; }
    const cur = { idle, total };
    let p = 0;
    if (state.cpuPrev) { const dt = cur.total - state.cpuPrev.total; const di = cur.idle - state.cpuPrev.idle; p = dt > 0 ? Math.max(0, Math.min(100, Math.round((1 - di / dt) * 1000) / 10)) : 0; }
    state.cpuPrev = cur; return p;
  }
  function realtimeHealthy() {
    return !!(state.realtime && typeof state.realtime.toUser === 'function' && typeof state.realtime.isOnline === 'function');
  }
  function onlineCount() {
    if (!realtimeHealthy()) return 0;
    try { if (state.realtime.io && typeof state.realtime.io.engine === 'object') return state.realtime.io.engine.clientsCount || 0; } catch (e) {}
    return null;
  }
  function collectHttpWindow() {
    const lat = state.http.latencies.slice().sort((a, b) => a - b);
    const p95 = lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))] : 0;
    state.httpWindow = { reqTotal: state.http.total, reqErrors: state.http.errors, p95Ms: Math.round(p95), errorRate: state.http.total ? Math.round((state.http.errors / state.http.total) * 1000) / 1000 : 0, authFailures: state.http.authFailures, rateLimited: state.http.rateLimited, uploadFailures: state.http.uploadFailures };
    state.http = { total: 0, errors: 0, latencies: [], authFailures: 0, rateLimited: 0, uploadFailures: 0 };
    return state.httpWindow;
  }
  async function sample(override = {}) {
    const memTotal = os.totalmem(), memFree = os.freemem();
    const memPct = Math.round((1 - memFree / memTotal) * 1000) / 10;
    const m = { cpu_pct: cpuPct(), mem_pct: memPct, rss_mb: Math.round(process.memoryUsage().rss / 1048576), heap_mb: Math.round(process.memoryUsage().heapUsed / 1048576), loop_lag_ms: Math.round(state.loop.mean / 1e6), db_ok: null, db_latency_ms: null, db_connections: null, db_size_mb: null, socket_ok: realtimeHealthy(), online_users: onlineCount() || 0, outbox_pending: 0, disk_pct: diskPct(), shedding: state.shedding };
    const t0 = Date.now();
    try {
      await pool.query('SELECT 1'); m.db_ok = true;
    } catch (e) { m.db_ok = false; m.db_error = sanitizeErr(e); }
    m.db_latency_ms = Date.now() - t0;
    if (m.db_ok) {
      try {
        const r = await q("SELECT (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database()) AS conns, (SELECT round(pg_database_size(current_database())/1048576.0,1)) AS size_mb, (SELECT count(*)::int FROM notification_outbox WHERE status='pending') AS outbox");
        m.db_connections = r.rows[0].conns; m.db_size_mb = Number(r.rows[0].size_mb); m.outbox_pending = r.rows[0].outbox;
      } catch (e) {}
    }
    Object.assign(m, typeof override === 'object' && override ? override : {});
    return m;
  }
  async function saveMetrics(m) {
    try {
      await q(`INSERT INTO sys_metrics(cpu_pct,mem_pct,rss_mb,heap_mb,loop_lag_ms,db_ok,db_latency_ms,db_connections,db_size_mb,req_total,req_errors,p95_ms,error_rate,socket_ok,online_users,outbox_pending,upload_failures,disk_pct,shedding)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`, [m.cpu_pct, m.mem_pct, m.rss_mb, m.heap_mb, m.loop_lag_ms, m.db_ok, m.db_latency_ms, m.db_connections, m.db_size_mb, m.req_total || 0, m.req_errors || 0, m.p95_ms || 0, m.error_rate || 0, m.socket_ok, m.online_users || 0, m.outbox_pending || 0, m.upload_failures || 0, m.disk_pct, m.shedding]);
      await q("DELETE FROM sys_metrics WHERE created_at < now() - interval '7 days'");
    } catch (e) { /* DB down: metrics stay in memory */ }
  }
  async function evaluate(m) {
    const healthyNow = async (kind) => { if (state.activeConditions.has(kind)) { state.activeConditions.delete(kind); await clearCondition(kind); } };
    if (m.db_ok === false) {
      if (!state.dbDownSince) state.dbDownSince = Date.now();
      await raiseIncident('db_down', { severity: 'critical', title: 'قاعدة البيانات غير متاحة', detail: m.db_error || 'SELECT 1 failed', meta: { impact: 'كل الطلبات التي تحتاج قاعدة البيانات ستفشل', db_latency_ms: m.db_latency_ms } });
      state.activeConditions.add('db_down');
    } else {
      const wasDown = state.activeConditions.has('db_down');
      if (wasDown) {
        state.activeConditions.delete('db_down');
        const resolved = await clearCondition('db_down');
        if (!resolved) {
          // The outage could not be stored while the DB was unreachable, so no incident row exists to auto-resolve:
          // emit exactly one recovery alert here.
          const durS = state.dbDownSince ? Math.round((Date.now() - state.dbDownSince) / 1000) : null;
          state.fallbackAlerts.delete('incident.detected|db_down: قاعدة البيانات غير متاحة');
          await createAlert({ event: 'repair.succeeded', severity: 'info', title: 'تعافت قاعدة البيانات', body: alertBody({ problem: 'قاعدة البيانات كانت غير متاحة', impact: 'كل الطلبات التي تحتاج قاعدة البيانات', action: 'فحص الاتصال وإعادة المحاولة', result: 'عادت الخدمة للوضع الطبيعي دون تدخل' + (durS != null ? ` بعد ${durS} ثانية` : '') }) });
        }
        state.dbDownSince = null;
        state.fallbackAlerts.delete('incident.detected|db_down: قاعدة البيانات غير متاحة');
      } else await healthyNow('db_down');
    }
    if (m.db_ok && m.db_latency_ms >= cfg.dbLatencyWarnMs) {
      await raiseIncident('db_slow', { severity: 'warning', title: 'بطء استجابة قاعدة البيانات', detail: `${m.db_latency_ms}ms`, meta: { impact: 'بطء عام في التطبيق' } });
      state.activeConditions.add('db_slow');
    } else await healthyNow('db_slow');

    if (!m.socket_ok) {
      await raiseIncident('realtime_down', { severity: 'critical', title: 'خدمة المحادثات الفورية (Socket.IO) غير صحية', detail: 'realtime object missing or not responding', meta: { impact: 'انقطاع الرسائل الفورية والمكالمات' } });
      state.activeConditions.add('realtime_down');
    } else await healthyNow('realtime_down');

    if (m.mem_pct >= cfg.memWarn) {
      await raiseIncident('mem_high', { severity: 'warning', title: 'ارتفاع استهلاك الذاكرة', detail: `${m.mem_pct}% of host RAM`, meta: { impact: 'خطر بطء أو توقف الخدمة', mem_pct: m.mem_pct } });
      state.activeConditions.add('mem_high');
    } else {
      await healthyNow('mem_high');
      if (state.shedding && m.mem_pct < cfg.memWarn - 10) { state.shedding = false; state.shedSince = null; await audit('auto-healer', 'load_shed_off', { mem_pct: m.mem_pct }); }
    }
    if (m.cpu_pct >= cfg.cpuWarn) {
      await raiseIncident('cpu_high', { severity: 'warning', title: 'ارتفاع استهلاك المعالج', detail: `${m.cpu_pct}% CPU`, meta: { impact: 'بطء الاستجابة', cpu_pct: m.cpu_pct } });
      state.activeConditions.add('cpu_high');
    } else await healthyNow('cpu_high');
    if (m.disk_pct != null && m.disk_pct >= cfg.diskWarn) await raiseIncident('storage_high', { severity: 'critical', title: 'مساحة القرص على وشك الامتلاء', detail: `${m.disk_pct}% used`, meta: { impact: 'فشل الرفع والنسخ الاحتياطي', needs_human: true } });

    if ((m.req_total || 0) >= 10 && m.error_rate >= cfg.errorRateWarn) {
      await raiseIncident('api_errors', { severity: 'warning', title: 'ارتفاع معدل أخطاء API', detail: `${Math.round(m.error_rate * 100)}% من ${m.req_total} طلب`, meta: { impact: 'تجربة مستخدمين متدهورة' } });
      state.activeConditions.add('api_errors');
    } else await healthyNow('api_errors');
    if ((m.req_total || 0) >= 10 && m.p95_ms >= cfg.p95WarnMs) {
      await raiseIncident('latency_high', { severity: 'warning', title: 'ارتفاع زمن الاستجابة (p95)', detail: `${m.p95_ms}ms`, meta: { impact: 'بطء ملحوظ' } });
      state.activeConditions.add('latency_high');
    } else await healthyNow('latency_high');

    if ((m.authFailures || 0) >= cfg.securityBurst || (m.rateLimited || 0) >= cfg.securityBurst * 2) {
      await raiseIncident('security_threat', { severity: 'critical', fingerprint: 'security_threat:' + Math.floor(Date.now() / 600000), title: 'نشاط أمني مشبوه (محاولات دخول/طلبات مرفوضة كثيفة)', detail: `authFailures=${m.authFailures || 0}, rateLimited=${m.rateLimited || 0}`, meta: { impact: 'محتمل هجوم تخمين أو إساءة استخدام' } });
    }
    if (m.outbox_pending >= 5) {
      await raiseIncident('notifications_failing', { severity: 'warning', title: 'تراكم إشعارات معلّقة في قائمة الانتظار', detail: `${m.outbox_pending} pending`, meta: { impact: 'تأخر وصول الإشعارات' } });
      state.activeConditions.add('notifications_failing');
    } else if (m.outbox_pending === 0) await healthyNow('notifications_failing');

    // repeated errors grouped this window (persist grouped diagnosis first, then clear)
    for (const [sig, g] of state.errorGroups) {
      try {
        const diag = suggestFix(sig, g.sample);
        await q(`INSERT INTO sys_error_groups(signature,sample,source,count,diagnosis) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT (signature) DO UPDATE SET count=sys_error_groups.count+$4, last_seen=now(), sample=$2, diagnosis=$5`, [sig, g.sample, g.source || null, g.count, JSON.stringify(diag)]);
      } catch (e) {}
      if (g.count >= cfg.errorRepeat) {
        const diag = suggestFix(sig, g.sample);
        await raiseIncident('error_repeated', { severity: diag.category === 'security' ? 'critical' : 'warning', fingerprint: 'error_repeated:' + sig.slice(0, 80), title: 'خطأ متكرر: ' + diag.summary, detail: g.sample, meta: { impact: diag.category === 'transient' ? 'قد يكون مؤقتًا' : 'قد يؤثر على المستخدمين', signature: sig, count: g.count, source: g.source || null, diagnosis: diag, needs_human: diag.category !== 'transient' } });
      }
    }
    state.errorGroups.clear();
  }
  async function checkRelease() {
    if (!cfg.releaseHealthUrl || Date.now() - lastReleaseCheck < 30000) return;
    lastReleaseCheck = Date.now();
    try {
      const rm = require('../scripts/selfheal/release-manager');
      const ev = await rm.evaluateRelease({ releasesDir: cfg.releasesDir, healthUrl: cfg.releaseHealthUrl, failChecks: cfg.releaseFailChecks, fetchImpl: state.fetchImpl || fetch });
      if (ev.unhealthy) {
        state.activeConditions.add('release_unhealthy');
        await raiseIncident('release_unhealthy', { severity: 'critical', title: 'الإصدار الحالي لا يجتاز فحص الصحة', detail: `version=${ev.current && ev.current.version} failures=${ev.failCount}`, meta: { impact: 'قد يرى المستخدمون أخطاء أو نسخة معطلة', release: ev.current && ev.current.version, previous: ev.previous && ev.previous.version } });
      }
    } catch (e) { log.warn && log.warn('[selfheal] release check failed', sanitizeErr(e)); }
  }
  async function checkBackups() {
    const b = backupStatus();
    if (b.exists && b.stale) await raiseIncident('backup_stale', { severity: 'warning', title: 'النسخة الاحتياطية قديمة', detail: `آخر نسخة: ${b.lastBackupAt || 'غير موجودة'} (${b.ageHours} ساعة)`, meta: { impact: 'خطر فقدان بيانات عند عطل', needs_human: true } });
  }
  async function processDueRepairs() {
    try {
      const due = await q("SELECT * FROM sys_incidents WHERE status IN ('open','repairing') AND needs_human=false AND next_retry_at IS NOT NULL AND next_retry_at <= now()");
      for (const inc of due.rows) {
        const action = AUTO_FOR_KIND[inc.kind];
        if (!action || inc.repair_attempts >= cfg.maxAttempts) continue;
        await runRepair(inc.id, action, { actor: 'auto-healer' });
      }
    } catch (e) { /* DB down: will retry next tick */ }
  }

  async function tick(override = {}) {
    if (state._ticking) return null;
    state._ticking = true;
    try {
      // Only the instance holding the shared leader lease runs self-heal work (alerts, repairs,
      // incidents). If the elector cannot reach shared state it falls back to local behaviour (true),
      // so a single instance or a database outage never silently disables monitoring.
      if (leader) {
        let ok = true;
        try { ok = await leader.tryAcquire(); } catch (e) { ok = true; state.leaderFallbacks++; }
        state.isLeader = ok;
        if (!ok) { state.skippedTicks++; return null; }
      } else state.isLeader = true;
      const httpW = collectHttpWindow();
      const m = await sample(override);
      // The HTTP window uses camelCase internally, while sys_metrics/evaluate use the snake_case
      // column names (req_total, req_errors, p95_ms, error_rate). Mapping them explicitly keeps both
      // shapes working: previously these four keys were missing on `m`, so every row stored 0 and
      // the api_errors / latency_high thresholds could never fire.
      Object.assign(m, httpW, {
        req_total: httpW.reqTotal, req_errors: httpW.reqErrors,
        p95_ms: httpW.p95Ms, error_rate: httpW.errorRate,
        upload_failures: httpW.uploadFailures,
      });
      state.loop.reset();
      state.lastMetrics = m; state.lastTickAt = new Date().toISOString(); state.ticks++;
      await saveMetrics(m);
      try { await evaluate(m); } catch (e) { state.lastError = sanitizeErr(e); }
      try { await checkRelease(); } catch (e) {}
      if (state.ticks % 4 === 1) { try { await checkBackups(); } catch (e) {} }
      try { await processDueRepairs(); } catch (e) {}
      try { await retryPendingAlerts(); } catch (e) {}
      state.lastError = null;
      return m;
    } catch (e) {
      state.lastError = sanitizeErr(e);
      log.warn && log.warn('[selfheal] tick error', state.lastError);
      return null;
    } finally { state._ticking = false; }
  }
  async function monitorOnce(override = {}) { return tick(override); }
  function start() {
    if (state.running) return;
    state.running = true; state.loop.enable();
    const run = () => { tick().catch(() => {}); };
    const first = setTimeout(run, Math.min(1500, cfg.intervalMs)); if (first.unref) first.unref();
    state.timer = setInterval(run, cfg.intervalMs); if (state.timer.unref) state.timer.unref();
  }
  function stop() {
    state.running = false; if (state.timer) { clearInterval(state.timer); state.timer = null; }
    try { state.loop.disable(); } catch (e) {}
    if (leader && typeof leader.release === 'function') { try { Promise.resolve(leader.release()).catch(() => {}); } catch (e) {} }
  }

  // ---------------- error capture (sanitized) ----------------
  function recordError(err, ctx = {}) {
    const msg = sanitizeErr(err);
    const sig = signatureOf(msg);
    const g = state.errorGroups.get(sig) || { count: 0, sample: msg, source: clamp(ctx.source || ctx.route || '', 120) };
    g.count++; g.sample = msg; state.errorGroups.set(sig, g);
    return { signature: sig, sample: msg, diagnosis: suggestFix(sig, msg) };
  }
  function recordAuthFailure() { state.http.authFailures++; }
  function recordRateLimited() { state.http.rateLimited++; }
  function recordUploadFailure() { state.http.uploadFailures++; }

  // HTTP middleware: latency/error counters + load shedding for heavy writes while overloaded.
  function middleware() {
    return (req, res, next) => {
      const t0 = process.hrtime.bigint();
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        state.http.total++; state.http.latencies.push(ms);
        if (state.http.latencies.length > 2000) state.http.latencies.splice(0, state.http.latencies.length - 2000);
        if (res.statusCode >= 500) state.http.errors++;
        if (res.statusCode === 401 || res.statusCode === 403) state.http.authFailures++;
        if (res.statusCode === 429) state.http.rateLimited++;
      });
      if (state.shedding && req.path && req.path.startsWith('/api/')) {
        const heavy = (req.method === 'POST' && (/^\/api\/posts\/?$/.test(req.path) || /upload|avatar|stories|media/.test(req.path))) || (req.method === 'PATCH' && req.path === '/api/me');
        if (heavy) { res.set('Retry-After', '5'); return res.status(503).json({ error: 'server_busy' }); }
      }
      next();
    };
  }

  // ---------------- external monitor (independent 24/7 probe) ----------------
  function tokenMatches(given) {
    if (!cfg.externalMonitorToken) return false;
    const a = crypto.createHash('sha256').update(String(given || '')).digest();
    const b = crypto.createHash('sha256').update(String(cfg.externalMonitorToken)).digest();
    return crypto.timingSafeEqual(a, b);
  }
  async function ingestExternalHeartbeat(token, body = {}) {
    if (!cfg.externalMonitorToken) return { ok: false, status: 503, error: 'external_monitor_not_configured' };
    if (!tokenMatches(token)) return { ok: false, status: 403, error: 'forbidden' };
    const ok = body && body.ok === true;
    const int = (v, max) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= 0 && n <= max ? n : 0; };
    const lat = Number(body && body.latency_ms);
    const checkedAt = body && body.checked_at && !isNaN(Date.parse(body.checked_at)) ? new Date(body.checked_at).toISOString() : iso();
    const source = clamp((body && body.source) || 'external-monitor', 40).replace(/[^a-zA-Z0-9_.-]/g, '');
    const target = clamp((body && body.target) || '', 200);
    const version = clamp((body && body.version) || '', 40);
    const status = clamp((body && body.status) || (ok ? 'ok' : 'down'), 20);
    const fails = int(body && body.consecutive_failures, 1000000);
    try {
      const r = await q('INSERT INTO sys_external_heartbeats(source,target,ok,latency_ms,version,status,consecutive_failures,checked_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id,received_at',
        [source || 'external-monitor', target, ok, Number.isFinite(lat) && lat >= 0 ? Math.round(lat) : null, version, status, fails, checkedAt]);
      if (Math.random() < 0.05) { try { await q("DELETE FROM sys_external_heartbeats WHERE received_at < now() - interval '7 days'"); } catch (e) {} }
      return { ok: true, id: r.rows[0].id, received_at: iso(r.rows[0].received_at) };
    } catch (e) {
      return { ok: false, status: 503, error: 'heartbeat_store_unavailable', detail: sanitizeErr(e) };
    }
  }
  async function externalMonitorStatus() {
    const out = { configured: !!cfg.externalMonitorToken, state: 'not_configured', healthy: false, stale_after_s: cfg.externalHeartbeatStaleS, last_heartbeat_at: null, age_s: null, last_ok_at: null, target: null, latency_ms: null, consecutive_failures: 0, version: null };
    if (!out.configured) return out;
    try {
      const r = await q('SELECT * FROM sys_external_heartbeats ORDER BY id DESC LIMIT 1');
      const row = r.rows[0];
      if (!row) { out.state = 'no_heartbeat'; return out; }
      out.last_heartbeat_at = iso(row.received_at);
      out.age_s = Math.max(0, Math.round((Date.now() - new Date(row.received_at).getTime()) / 1000));
      out.target = row.target; out.latency_ms = row.latency_ms; out.version = row.version; out.consecutive_failures = row.consecutive_failures || 0;
      const okRow = (await q('SELECT max(received_at) AS t FROM sys_external_heartbeats WHERE ok=true')).rows[0];
      out.last_ok_at = okRow && okRow.t ? iso(okRow.t) : null;
      if (out.age_s > cfg.externalHeartbeatStaleS) out.state = 'stale';
      else if (!row.ok) out.state = 'down';
      else out.state = 'ok';
      out.healthy = out.state === 'ok';
    } catch (e) { out.state = 'error'; out.error = sanitizeErr(e); }
    return out;
  }

  async function snapshot() {
    const out = { monitoring: { running: state.running, interval_ms: cfg.intervalMs, last_tick_at: state.lastTickAt, ticks: state.ticks, last_error: state.lastError, auto_repair: cfg.autoRepair, auto_rollback: cfg.autoRollback, max_attempts: cfg.maxAttempts, backoff_ms: cfg.backoffMs, circuit_threshold: cfg.circuitThreshold, thresholds: { cpu: cfg.cpuWarn, mem: cfg.memWarn, db_latency_ms: cfg.dbLatencyWarnMs, error_rate: cfg.errorRateWarn, p95_ms: cfg.p95WarnMs, disk: cfg.diskWarn, backup_stale_hours: cfg.backupStaleHours }, leader: { enabled: !!leader, is_leader: state.isLeader, skipped_ticks: state.skippedTicks, fallbacks: state.leaderFallbacks } }, alerts: { ...state.alerts, webhook_configured: !!cfg.webhookUrl, log_file: cfg.alertLogFile }, shedding: { active: state.shedding, since: state.shedSince }, realtime: { healthy: realtimeHealthy(), online: onlineCount() }, last_metrics: state.lastMetrics, backup: backupStatus(), releases: await releaseInfo(), supervisor_state: readSupervisorState(), generated_at: new Date().toISOString() };
    try {
      const [counts, metrics, incidents, repairs, alerts, approvals, states, errs] = await Promise.all([
        q(`SELECT (SELECT count(*)::int FROM sys_incidents WHERE status IN ('open','repairing')) AS incidents_open,
                  (SELECT count(*)::int FROM sys_incidents WHERE first_seen > now() - interval '24 hours') AS incidents_24h,
                  (SELECT count(*)::int FROM sys_repairs WHERE status='succeeded') AS repairs_success,
                  (SELECT count(*)::int FROM sys_repairs WHERE status='failed') AS repairs_failed,
                  (SELECT count(*)::int FROM sys_repairs WHERE status IN ('blocked','pending_approval')) AS repairs_blocked,
                  (SELECT count(*)::int FROM sys_alerts WHERE status='pending') AS alerts_pending,
                  (SELECT count(*)::int FROM sys_alerts WHERE status='failed') AS alerts_failed,
                  (SELECT count(*)::int FROM sys_approvals WHERE status='pending') AS approvals_pending`),
        q('SELECT * FROM sys_metrics ORDER BY id DESC LIMIT 30'),
        q('SELECT id,fingerprint,kind,severity,title,detail,status,occurrences,first_seen,last_seen,resolved_at,repair_attempts,next_retry_at,needs_human,meta FROM sys_incidents ORDER BY last_seen DESC LIMIT 30'),
        q('SELECT id,incident_id,action,actor,approved_by,status,detail,verify,started_at,finished_at FROM sys_repairs ORDER BY id DESC LIMIT 50'),
        q('SELECT id,incident_id,event,severity,title,status,channel,attempts,last_error,delivered_at,created_at FROM sys_alerts ORDER BY id DESC LIMIT 30'),
        q('SELECT id,incident_id,action,reason,status,requested_by,decided_by,created_at FROM sys_approvals ORDER BY id DESC LIMIT 20'),
        q('SELECT action,consecutive_failures,total_failures,total_success,circuit_open_until,last_run_at,last_result FROM sys_repair_state ORDER BY action'),
        q('SELECT signature,sample,source,count,last_seen,diagnosis FROM sys_error_groups ORDER BY last_seen DESC LIMIT 20'),
      ]);
      Object.assign(out, { counts: counts.rows[0], metrics: metrics.rows, incidents: incidents.rows, repairs, alerts_list: alerts.rows, approvals: approvals.rows, repair_state: states.rows, error_groups: errs.rows });
      out.last_incident = incidents.rows[0] || null;
      out.last_repair = repairs[0] || null;
      // real service states for the panel
      const dbOk = !!(state.lastMetrics && state.lastMetrics.db_ok !== false);
      const ext = await externalMonitorStatus();
      out.external_monitor = ext;
      out.services = [
        { name: 'api', ok: true, detail: 'HTTP API responding' },
        { name: 'database', ok: dbOk, detail: state.lastMetrics ? `${state.lastMetrics.db_latency_ms} ms · ${state.lastMetrics.db_connections ?? '—'} connections` : 'no sample yet' },
        { name: 'realtime', ok: realtimeHealthy(), detail: realtimeHealthy() ? 'Socket.IO attached' : 'Socket.IO not attached' },
        { name: 'notifications', ok: !state.lastMetrics || state.lastMetrics.outbox_pending === 0, detail: state.lastMetrics ? `${state.lastMetrics.outbox_pending ?? 0} pending` : '—' },
        { name: 'backup', ok: !out.backup.stale && out.backup.exists, detail: out.backup.lastBackupAt ? `${out.backup.ageHours} h ago` : 'no backup found' },
        { name: 'releases', ok: !state.activeConditions.has('release_unhealthy'), detail: (out.releases.current || 'not tracked') },
        { name: 'external_monitor', ok: ext.healthy, optional: true, state: ext.state, detail: ext.state === 'not_configured' ? 'not configured' : (ext.last_heartbeat_at ? `${ext.state} · ${ext.age_s}s ago` : ext.state) },
      ];
    } catch (e) {
      out.db_error = sanitizeErr(e);
      if (!out.external_monitor) out.external_monitor = await externalMonitorStatus();
    }
    return out;
  }
  function readSupervisorState() {
    try {
      const f = env.SUPERVISOR_STATE_FILE || path.join(os.tmpdir(), 'socia-supervisor-state.json');
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch (e) {}
    return null;
  }

  // ---------------- approvals ----------------
  async function decideApproval(id, decision, actor, note = '') {
    if (!['approved', 'rejected'].includes(decision)) throw new Error('invalid_decision');
    const r = await q("UPDATE sys_approvals SET status=$2, decided_by=$3, decided_at=now() WHERE id=$1 AND status='pending' RETURNING *", [id, decision, actor]);
    const ap = r.rows[0]; if (!ap) return null;
    await audit(actor, 'approval_' + decision, { approval_id: id, action: ap.action, note }, ap.incident_id, 'incident');
    if (decision === 'rejected') {
      if (ap.incident_id) await q('UPDATE sys_incidents SET needs_human=true WHERE id=$1', [ap.incident_id]);
      await createAlert({ incidentId: ap.incident_id, event: 'human.required', severity: 'warning', title: 'رُفض طلب الموافقة: ' + ap.action, body: alertBody({ problem: 'رُفض الإجراء من ' + actor, impact: 'يبقى الحادث مفتوحًا', action: 'تسجيل الرفض في سجل التدقيق', result: 'مطلوب معالجة يدوية' }) });
      return { approval: ap };
    }
    const run = await runRepair(ap.incident_id, ap.action, { actor, approvedBy: actor, approved: true, requiresApproval: false });
    return { approval: ap, repair: run };
  }
  async function resetCircuit(action, actor) {
    if (!REPAIR_CATALOG[action]) throw new Error('unknown_action');
    await q('UPDATE sys_repair_state SET consecutive_failures=0, circuit_open_until=NULL WHERE action=$1', [action]);
    await audit(actor, 'circuit_reset', { action });
  }
  async function manualRepair(action, actor, opts = {}) {
    if (!REPAIR_CATALOG[action]) throw new Error('unknown_action');
    const inc = (await q("SELECT id FROM sys_incidents WHERE kind=$1 AND status IN ('open','repairing') ORDER BY id DESC LIMIT 1", [Object.keys(AUTO_FOR_KIND).find(k => AUTO_FOR_KIND[k] === action) || '__none__'])).rows[0];
    if (opts.resetCircuit) await resetCircuit(action, actor);
    return runRepair(inc ? inc.id : null, action, { actor, approvedBy: opts.approvedBy || actor, requiresApproval: !!opts.requiresApproval });
  }

  return {
    cfg, state, REPAIR_CATALOG, REPAIR_ACTIONS: Object.keys(REPAIR_CATALOG),
    middleware, start, stop, monitorOnce, tick, snapshot, backupStatus,
    recordError, recordAuthFailure, recordRateLimited, recordUploadFailure, suggestFix, signatureOf, sanitizeErr,
    setRealtime(rt, restoreFn) { state.realtime = rt || null; if (restoreFn) state.restoreRealtime = restoreFn; },
    setRestartHook(fn) { state.onRestart = fn; },
    setFetch(fn) { state.fetchImpl = fn; },
    raiseIncident, resolveIncident, runRepair, manualRepair, resetCircuit, decideApproval,
    enqueueNotification, deliverOutbox, createAlert, dispatchAlert, retryPendingAlerts, audit,
    requestApproval, releaseInfo, ingestExternalHeartbeat, externalMonitorStatus,
  };
}

module.exports = { createSelfHeal, REPAIR_CATALOG, suggestFix, sanitizeErr, signatureOf };
