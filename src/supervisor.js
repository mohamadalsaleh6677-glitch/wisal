'use strict';
// Process supervisor & health watchdog for SOCIA (used by scripts/socia-supervisor.js).
// Restarts a crashed or hung service with exponential backoff, prevents infinite restart loops
// (max restarts per window -> circuit opens and an alert is emitted), and publishes its state
// to a JSON file that the System Health panel reads.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

function createSupervisor(opts = {}) {
  const {
    cmd = process.execPath, args = [], cwd = process.cwd(), env = process.env, log = console,
    healthUrl = '', stateFile = process.env.SUPERVISOR_STATE_FILE || path.join(os.tmpdir(), 'socia-supervisor-state.json'),
    spawnImpl = spawn, fetchImpl = fetch,
    maxRestarts = num(env.SUPERVISOR_MAX_RESTARTS, 5), windowMs = num(env.SUPERVISOR_WINDOW_MS, 600000),
    backoffMs = num(env.SUPERVISOR_BACKOFF_MS, 1000), maxBackoffMs = num(env.SUPERVISOR_MAX_BACKOFF_MS, 30000),
    stableMs = num(env.SUPERVISOR_STABLE_MS, 30000), healthIntervalMs = num(env.SUPERVISOR_HEALTH_INTERVAL_MS, 10000),
    healthFailLimit = num(env.SUPERVISOR_HEALTH_FAIL_LIMIT, 3), healthTimeoutMs = num(env.SUPERVISOR_HEALTH_TIMEOUT_MS, 4000),
    alertLogFile = env.ALERT_LOG_FILE || path.join(os.tmpdir(), 'socia-alerts.log'),
    webhookUrl = env.ALERT_WEBHOOK_URL || '', webhookToken = env.ALERT_WEBHOOK_TOKEN || '', webhookFormat = env.ALERT_WEBHOOK_FORMAT || '',
    onEvent = null,
  } = opts;
  const state = { stopping: false, child: null, childStartedAt: 0, generation: 0, healthRestartPending: false, restarts: [], healthFails: 0, spawnCount: 0, status: 'stopped', timer: null, restartTimer: null, lastRestartAt: null, lastExit: null, lastAlert: null };

  function writeState() {
    try {
      fs.writeFileSync(stateFile, JSON.stringify({ supervisor_pid: process.pid, child_pid: state.child ? state.child.pid : null, status: state.status, spawn_count: state.spawnCount, restarts: state.restarts.length, max_restarts: maxRestarts, window_ms: windowMs, within_window: state.restarts.filter(t => Date.now() - t < windowMs).length, last_restart_at: state.lastRestartAt, last_exit: state.lastExit, health_fails: state.healthFails, health_url: healthUrl || null, updated_at: new Date().toISOString() }, null, 2));
    } catch (e) {}
  }
  async function emitAlert(event, severity, title, body) {
    const payload = { source: 'SOCIA Supervisor', event, severity, title, occurred_at: new Date().toISOString(), body: `المشكلة: ${title}\nالوقت: ${new Date().toISOString()}\nالتأثير: ${body.impact || 'استقرار الخدمة'}\nالإجراء المتخذ: ${body.action || 'إعادة تشغيل الخدمة'}\nالنتيجة: ${body.result || ''}` };
    state.lastAlert = payload;
    try { fs.appendFileSync(alertLogFile, JSON.stringify(payload) + '\n'); } catch (e) {}
    if (webhookUrl) {
      try {
        const headers = { 'Content-Type': 'application/json' }; if (webhookToken) headers.Authorization = 'Bearer ' + webhookToken;
        const wire = require('../scripts/selfheal/webhook-format').formatPayload(payload, webhookFormat);
        await fetchImpl(webhookUrl, { method: 'POST', headers, body: JSON.stringify(wire), signal: AbortSignal.timeout(4000) });
      } catch (e) {}
    }
    if (onEvent) onEvent(event, payload);
  }
  function spawnChild() {
    if (state.stopping) return;
    state.spawnCount++;
    state.healthFails = 0;
    let child;
    try {
      child = spawnImpl(cmd, args, { cwd, env: { ...env, SOCIA_SUPERVISED: '1', SUPERVISOR_STATE_FILE: stateFile }, stdio: ['ignore', 'inherit', 'inherit'] });
    } catch (e) {
      log.error && log.error('[supervisor] spawn failed:', e.message);
      return onExit(1, null);
    }
    state.child = child; state.childStartedAt = Date.now(); state.status = 'running';
    state.generation++; state.healthRestartPending = false;
    writeState();
    child.on('error', e => { log.error && log.error('[supervisor] child error:', e.message); });
    child.on('exit', (code, signal) => onExit(code, signal));
    if (onEvent) onEvent('spawned', { pid: child.pid });
  }
  function onExit(code, signal) {
    state.child = null;
    if (state.stopping) { state.status = 'stopped'; writeState(); return; }
    state.lastExit = { code, signal, at: new Date().toISOString() };
    const now = Date.now();
    state.restarts = state.restarts.filter(t => now - t < windowMs);
    if (state.restarts.length >= maxRestarts) {
      state.status = 'circuit_open';
      writeState();
      log.error && log.error('[supervisor] restart limit reached — staying down for manual intervention');
      emitAlert('supervisor.circuit_open', 'critical', 'توقف الخدمة وتوقف إعادة التشغيل التلقائي', { impact: 'الخدمة متوقفة', action: `إعادة التشغيل توقفت بعد ${maxRestarts} محاولات خلال ${Math.round(windowMs / 60000)} دقيقة`, result: 'مطلوب تدخل بشري' });
      return;
    }
    const attempt = state.restarts.length + 1;
    const delay = Math.min(backoffMs * Math.pow(2, attempt - 1), maxBackoffMs);
    state.restarts.push(now); state.lastRestartAt = new Date().toISOString(); state.status = 'restarting';
    writeState();
    log.warn && log.warn(`[supervisor] child exited (code=${code} signal=${signal}); restart #${attempt} in ${delay}ms`);
    if (onEvent) onEvent('restart_scheduled', { attempt, delay, code, signal });
    state.restartTimer = setTimeout(() => { if (!state.stopping) spawnChild(); }, delay);
  }
  async function checkHealthOnce() {
    if (!healthUrl || state.stopping) return { ok: true, skipped: true };
    const targetChild = state.child, gen = state.generation;
    let ok = false, status;
    try {
      const r = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(healthTimeoutMs) });
      ok = !!(r && r.ok); status = r && r.status;
    } catch (e) { ok = false; }
    // Probes overlap when the child hangs (each probe times out after healthTimeoutMs while the interval
    // keeps firing). A probe that started before the child was replaced must never count against the
    // fresh child — otherwise stale timeouts emitted duplicate alerts and killed the healthy replacement.
    if (state.stopping || gen !== state.generation || state.child !== targetChild) return { ok, stale: true };
    if (ok) { state.healthFails = 0; state.healthRestartPending = false; writeState(); return { ok: true, status }; }
    state.healthFails++;
    writeState();
    if (state.healthFails >= healthFailLimit && state.child && !state.healthRestartPending) {
      state.healthRestartPending = true;
      log.error && log.error('[supervisor] health check failed ' + state.healthFails + ' times — restarting child');
      emitAlert('supervisor.health_restart', 'critical', 'الخدمة لا تستجيب لفحص الصحة — إعادة تشغيل قسرية', { impact: 'الطلبات قد تتوقف', action: `إعادة تشغيل بعد ${state.healthFails} فحوص فاشلة`, result: 'سيُعاد تشغيل الخدمة' });
      state.healthFails = 0;
      try { state.child.kill('SIGTERM'); } catch (e) {}
      const c = state.child;
      setTimeout(() => { try { if (c && c.exitCode === null) c.kill('SIGKILL'); } catch (e) {} }, num(env.SUPERVISOR_KILL_GRACE_MS, 4000)).unref();
    }
    return { ok: false, fails: state.healthFails };
  }
  function start() {
    state.stopping = false;
    spawnChild();
    if (healthUrl) { state.timer = setInterval(() => { checkHealthOnce().catch(() => {}); }, healthIntervalMs); if (state.timer.unref) state.timer.unref(); }
    return state;
  }
  function stop() {
    state.stopping = true;
    if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = null; }
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (state.child) { try { state.child.kill('SIGTERM'); } catch (e) {} }
    state.status = 'stopped'; writeState();
  }
  return { state, start, stop, checkHealthOnce, spawnChild, writeState, paths: { stateFile } };
}

module.exports = { createSupervisor };
