'use strict';
// Practical fault-injection tests for the SOCIA Self-Healing & Autonomous Monitoring engine.
// Uses a real temporary Postgres schema-free database (DATABASE_URL), temp backup/release dirs, a local
// alert log file and a fake webhook receiver. No production data, no deploys.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Pool } = require('pg');
const { createSelfHeal } = require('../src/selfheal');
const { createSupervisor } = require('../src/supervisor');
const rm = require('../scripts/selfheal/release-manager');

const DB = process.env.DATABASE_URL;
const schema = fs.readFileSync(path.join(__dirname, '..', 'src', 'schema.sql'), 'utf8');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function boot(extraEnv = {}) {
  const pool = new Pool({ connectionString: DB });
  await pool.query(schema);
  const dir = tmp('socia-sh-');
  const backups = path.join(dir, 'backups'); fs.mkdirSync(path.join(backups, '20260101T000000Z'), { recursive: true });
  fs.writeFileSync(path.join(backups, '20260101T000000Z', 'SHA256SUMS.txt'), 'x');
  const logFile = path.join(dir, 'alerts.log');
  const alerts = [];
  const wh = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { alerts.push(JSON.parse(b)); res.writeHead(200); res.end('ok'); }); });
  await new Promise(r => wh.listen(0, '127.0.0.1', r));
  const env = { SELFHEAL_AUTO_REPAIR: '1', SELFHEAL_BACKOFF_MS: '10', SELFHEAL_BACKOFF_MAX_MS: '50', SELFHEAL_INTERVAL_MS: '60000', SELFHEAL_MAX_ATTEMPTS: '3', SELFHEAL_CIRCUIT_THRESHOLD: '2', SELFHEAL_CIRCUIT_MS: '60000', SELFHEAL_CPU_WARN: '101', SELFHEAL_MEM_WARN: '101', BACKUP_DIR: backups, ALERT_LOG_FILE: logFile, ALERT_WEBHOOK_URL: `http://127.0.0.1:${wh.address().port}/hook`, RELEASES_DIR: path.join(dir, 'releases'), ...extraEnv };
  const sh = createSelfHeal({ pool, env, log: { warn() {}, log() {}, error() {} }, version: 'testver' });
  await pool.query('TRUNCATE sys_metrics, sys_incidents, sys_repairs, sys_alerts, sys_repair_state, sys_approvals, sys_error_groups, notification_outbox, sys_external_heartbeats RESTART IDENTITY CASCADE');
  return { pool, sh, dir, logFile, alerts, wh, close: async () => { sh.stop(); await pool.end(); await new Promise(r => wh.close(r)); } };
}

test('healthy tick records real metrics and delivers alerts via webhook + log', async () => {
  const c = await boot();
  try {
    c.sh.setRealtime({ toUser() {}, isOnline() { return false; } });
    const m = await c.sh.monitorOnce();
    assert.equal(m.db_ok, true); assert.equal(m.socket_ok, true); assert.ok(m.rss_mb > 0);
    const rows = (await c.pool.query('SELECT * FROM sys_metrics')).rows;
    assert.equal(rows.length, 1); assert.equal(rows[0].db_ok, true);
    const a = await c.sh.createAlert({ event: 'test.alert', severity: 'warning', title: 'اختبار', body: 'نص' });
    assert.equal(a.status, 'delivered');
    assert.equal(c.alerts.length, 1); assert.match(fs.readFileSync(c.logFile, 'utf8'), /test\.alert/);
    const snap = await c.sh.snapshot();
    assert.equal(snap.counts.alerts_pending, 0); assert.equal(snap.services.find(s => s.name === 'database').ok, true);
    assert.equal(snap.monitoring.running, false); assert.equal(snap.backup.hasChecksums, true);
  } finally { await c.close(); }
});

test('database outage is detected, alert sent, and repair fails safely when DB is unreachable', async () => {
  const dir = tmp('socia-sh-db-');
  const bad = new Pool({ connectionString: DB.replace(/\/[^/]+$/, '/definitely_missing_db'), connectionTimeoutMillis: 400 });
  const got = [];
  const wh = http.createServer((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { got.push(JSON.parse(b)); res.writeHead(200); res.end('ok'); }); });
  await new Promise(r => wh.listen(0, '127.0.0.1', r));
  const sh = createSelfHeal({ pool: bad, env: { SELFHEAL_AUTO_REPAIR: '0', BACKUP_DIR: dir, ALERT_LOG_FILE: path.join(dir, 'a.log'), ALERT_WEBHOOK_URL: `http://127.0.0.1:${wh.address().port}/hook` }, log: { warn() {}, log() {}, error() {} }, version: 'v' });
  try {
    const m = await sh.monitorOnce();
    assert.equal(m.db_ok, false);
    const log = fs.readFileSync(path.join(dir, 'a.log'), 'utf8');
    assert.match(log, /incident\.detected/); assert.match(log, /db_down/);
    assert.ok(got.some(g => g.event === 'incident.detected' && /db_down/.test(g.title)), 'webhook must be called when DB is down');
    const r = await sh.runRepair(null, 'db.reconnect', { actor: 'test' });
    assert.equal(r.ok, false); assert.equal(r.status, 'failed');
  } finally { sh.stop(); await new Promise(r => wh.close(r)); await bad.end().catch(() => {}); }
});

test('db.reconnect repair succeeds, is audited, and resolves the incident', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0' });
  try {
    const { incident } = await c.sh.raiseIncident('db_down', { severity: 'critical', title: 'DB down test' });
    const r = await c.sh.runRepair(incident.id, 'db.reconnect', { actor: 'auto-healer' });
    assert.equal(r.ok, true);
    const inc = (await c.pool.query('SELECT * FROM sys_incidents WHERE id=$1', [incident.id])).rows[0];
    assert.equal(inc.status, 'resolved');
    const au = (await c.pool.query("SELECT actor_username, action FROM admin_audit_log WHERE action LIKE 'selfheal.%' ORDER BY id DESC LIMIT 3")).rows;
    assert.ok(au.some(x => x.action === 'selfheal.repair_succeeded' && x.actor_username === 'auto-healer'));
    const rep = (await c.pool.query('SELECT * FROM sys_repairs ORDER BY id DESC LIMIT 1')).rows[0];
    assert.equal(rep.status, 'succeeded');
  } finally { await c.close(); }
});

test('realtime.recover restores a broken realtime service automatically', async () => {
  const c = await boot();
  try {
    let calls = 0;
    c.sh.setRealtime(null, async () => { calls++; return { toUser() {}, isOnline() { return false; } }; });
    const m = await c.sh.monitorOnce({ socket_ok: false });
    assert.equal(calls >= 1, true);
    const inc = (await c.pool.query("SELECT * FROM sys_incidents WHERE kind='realtime_down' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.equal(inc.status, 'resolved');
    const m2 = await c.sh.monitorOnce();
    assert.equal(m2.socket_ok, true);
    const evs = c.alerts.map(a => a.event); assert.ok(evs.includes('repair.started') && evs.includes('repair.succeeded'));
  } finally { await c.close(); }
});

test('memory threshold triggers load shedding and blocks heavy writes until it clears', async () => {
  const c = await boot({ SELFHEAL_MEM_WARN: '90' });
  try {
    c.sh.setRealtime({ toUser() {}, isOnline() { return false; } });
    await c.sh.monitorOnce({ mem_pct: 95 });
    assert.equal(c.sh.state.shedding, true);
    let nexted = false, status = 0, json = null;
    const mw = c.sh.middleware();
    await new Promise(resolve => {
      const req = { path: '/api/posts', method: 'POST', headers: {} };
      const res = { set() {}, status(s) { status = s; return this; }, json(j) { json = j; resolve(); return this; }, on() {} };
      mw(req, res, () => { nexted = true; resolve(); });
    });
    assert.equal(nexted, false); assert.equal(status, 503); assert.equal(json.error, 'server_busy');
    await c.sh.monitorOnce({ mem_pct: 40 });
    assert.equal(c.sh.state.shedding, false);
    const rep = (await c.pool.query("SELECT * FROM sys_repairs WHERE action='memory.shed_load' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.equal(rep.status, 'succeeded');
  } finally { await c.close(); }
});

test('broken repair opens the circuit breaker and stops automatic retries (no infinite loop)', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0', SELFHEAL_MAX_ATTEMPTS: '9' });
  try {
    const { incident } = await c.sh.raiseIncident('realtime_down', { severity: 'critical', title: 'RT broken' });
    const r1 = await c.sh.runRepair(incident.id, 'realtime.recover', { actor: 'auto-healer' });
    const r2 = await c.sh.runRepair(incident.id, 'realtime.recover', { actor: 'auto-healer' });
    assert.equal(r1.status, 'failed'); assert.equal(r2.status, 'failed');
    const r3 = await c.sh.runRepair(incident.id, 'realtime.recover', { actor: 'auto-healer' });
    assert.equal(r3.status, 'blocked'); assert.equal(r3.reason, 'circuit_open');
    const st = (await c.pool.query("SELECT * FROM sys_repair_state WHERE action='realtime.recover'")).rows[0];
    assert.ok(new Date(st.circuit_open_until) > new Date());
    assert.equal(st.consecutive_failures, 2);
    const inc = (await c.pool.query('SELECT * FROM sys_incidents WHERE id=$1', [incident.id])).rows[0];
    assert.equal(inc.needs_human, true);
    const human = (await c.pool.query("SELECT count(*)::int n FROM sys_alerts WHERE event='human.required'")).rows[0].n;
    assert.ok(human >= 1);
    await c.sh.resetCircuit('realtime.recover', 'admin:owner');
    const st2 = (await c.pool.query("SELECT * FROM sys_repair_state WHERE action='realtime.recover'")).rows[0];
    assert.equal(st2.circuit_open_until, null);
  } finally { await c.close(); }
});

test('max attempts stops repeated repairs for the same incident', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0', SELFHEAL_CIRCUIT_THRESHOLD: '99' });
  try {
    const { incident } = await c.sh.raiseIncident('realtime_down', { severity: 'critical', title: 'RT broken 2' });
    for (let i = 0; i < 3; i++) await c.sh.runRepair(incident.id, 'realtime.recover', { actor: 'auto-healer' });
    const r4 = await c.sh.runRepair(incident.id, 'realtime.recover', { actor: 'auto-healer' });
    assert.equal(r4.status, 'blocked'); assert.equal(r4.reason, 'max_attempts');
    const inc = (await c.pool.query('SELECT * FROM sys_incidents WHERE id=$1', [incident.id])).rows[0];
    assert.equal(inc.repair_attempts, 3); assert.equal(inc.needs_human, true);
  } finally { await c.close(); }
});

test('only allow-listed actions run; dangerous rollback needs fresh backup and approval', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0' });
  try {
    const bad = await c.sh.runRepair(null, 'DELETE FROM users', { actor: 'auto-healer' });
    assert.equal(bad.status, 'blocked'); assert.equal(bad.reason, 'action_not_allowed');
    const bad2 = await c.sh.runRepair(null, 'admin.grant_owner', {});
    assert.equal(bad2.status, 'blocked');
    // make backup stale (mtime 3 days old)
    const old = new Date(Date.now() - 3 * 86400000);
    const bdir = path.join(c.dir, 'backups', '20260101T000000Z'); fs.utimesSync(bdir, old, old);
    assert.equal(c.sh.backupStatus().stale, true);
    const r = await c.sh.runRepair(null, 'release.rollback', { actor: 'auto-healer' });
    assert.equal(r.status, 'pending_approval'); assert.equal(r.reason, 'backup_stale');
    const ap = (await c.pool.query("SELECT * FROM sys_approvals WHERE status='pending'")).rows[0];
    assert.equal(ap.action, 'release.rollback');
    const dec = await c.sh.decideApproval(ap.id, 'rejected', 'admin:owner', 'not now');
    assert.equal(dec.approval.status, 'rejected');
  } finally { await c.close(); }
});

test('release rollback: automatic on failed health checks, verified, and previous release restored', async () => {
  const dir = tmp('socia-rel-');
  const state = { healthy: true };
  const fetchImpl = async (url) => ({ ok: state.healthy, status: state.healthy ? 200 : 503, json: async () => ({ ok: state.healthy, version: url.includes('good') ? 'v1' : 'v2' }) });
  rm.recordRelease({ releasesDir: dir, version: 'v1', healthUrl: 'http://x/good', meta: {} });
  rm.recordRelease({ releasesDir: dir, version: 'v2', healthUrl: 'http://x/bad', meta: {} });
  let cur = rm.readState(dir);
  assert.equal(cur.current.version, 'v2'); assert.equal(cur.previous.version, 'v1');
  state.healthy = false;
  const e1 = await rm.evaluateRelease({ releasesDir: dir, healthUrl: 'http://x/bad', failChecks: 2, fetchImpl });
  assert.equal(e1.unhealthy, false);
  const e2 = await rm.evaluateRelease({ releasesDir: dir, healthUrl: 'http://x/bad', failChecks: 2, fetchImpl });
  assert.equal(e2.unhealthy, true);
  state.healthy = true;
  // now rollback engine end-to-end via self-heal env
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0', RELEASES_DIR: dir });
  c.sh.setFetch(fetchImpl);
  try {
    const before = fs.readFileSync(path.join(dir, 'releases.json'), 'utf8');
    const r = await c.sh.runRepair(null, 'release.rollback', { actor: 'auto-healer' });
    assert.equal(r.ok, true); assert.equal(r.verify.ok, true);
    const after = rm.readState(dir);
    assert.equal(after.current.version, 'v1'); assert.equal(after.previous.version, 'v2');
    assert.ok(after.history.some(h => h.action === 'rollback' && h.verified === true));
    assert.notEqual(before, fs.readFileSync(path.join(dir, 'releases.json'), 'utf8'));
  } finally { await c.close(); }
  // explicit approval path executes rollback through decideApproval
  const c2 = await boot({ SELFHEAL_AUTO_REPAIR: '0', RELEASES_DIR: dir });
  c2.sh.setFetch(fetchImpl);
  try {
    rm.recordRelease({ releasesDir: dir, version: 'v3', healthUrl: 'http://x/bad', meta: {} });
    const ap = await c2.sh.requestApproval(null, 'release.rollback', 'test approval');
    const out = await c2.sh.decideApproval(ap.id, 'approved', 'admin:owner', 'go');
    assert.equal(out.repair.ok, true);
    assert.equal(rm.readState(dir).current.version, 'v1');
  } finally { await c2.close(); }
});

test('notifications outbox: failures retry idempotently without duplicates and self-repair delivers', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0' });
  try {
    const uid = (await c.pool.query("INSERT INTO users(username, display_name, password_hash) VALUES('sh_test_u','SH','x') ON CONFLICT (username) DO UPDATE SET display_name=EXCLUDED.display_name RETURNING id")).rows[0].id;
    for (let i = 0; i < 5; i++) await c.sh.enqueueNotification({ userId: uid, actorId: null, type: 'like', postId: 'p' + i, dedupeKey: 'k' + i + '_' + Date.now() });
    await c.pool.query("DELETE FROM notification_outbox");
    for (let i = 0; i < 5; i++) await c.sh.enqueueNotification({ userId: uid, actorId: null, type: 'like', postId: 'p' + i, dedupeKey: 'k' + i });
    const dup = await c.sh.enqueueNotification({ userId: uid, actorId: null, type: 'like', postId: 'p0', dedupeKey: 'k0' });
    assert.equal(dup.duplicate, true);
    // deliverFn fails -> stays pending with attempts, no duplicates created
    const r1 = await c.sh.deliverOutbox(10, { deliverFn: async () => { throw new Error('push down'); } });
    assert.equal(r1.failed, 5); assert.equal(r1.delivered, 0);
    const pend = (await c.pool.query("SELECT count(*)::int n FROM notification_outbox WHERE status='pending'")).rows[0].n;
    assert.equal(pend, 5);
    await sleep(80);
    const m = await c.sh.monitorOnce();
    assert.equal(m.outbox_pending, 5);
    const inc = (await c.pool.query("SELECT * FROM sys_incidents WHERE kind='notifications_failing' ORDER BY id DESC LIMIT 1")).rows[0];
    assert.ok(inc);
    // fix the underlying problem: manual repair delivers all 5 exactly once
    const rep = await c.sh.runRepair(inc.id, 'notifications.retry', { actor: 'admin:owner' });
    assert.equal(rep.ok, true); assert.equal(rep.detail.delivered, 5);
    const rows = (await c.pool.query("SELECT count(*)::int n FROM notification_outbox WHERE status='delivered'")).rows[0].n;
    assert.equal(rows, 5);
    const m2 = await c.sh.monitorOnce();
    assert.equal(m2.outbox_pending, 0);
  } finally { await c.close(); }
});

test('repeated errors are grouped, sanitized, classified, and secret-looking values are redacted', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0' });
  try {
    for (let i = 0; i < 5; i++) c.sh.recordError(new Error('connect ECONNREFUSED 127.0.0.1:5432 token=supersecret Bearer abc.def.ghi'), { source: 'GET /api/x' });
    await c.sh.monitorOnce();
    const g = (await c.pool.query('SELECT * FROM sys_error_groups')).rows[0];
    assert.ok(g.count >= 5); assert.equal(g.diagnosis.category, 'transient');
    assert.ok(!/supersecret/.test(g.sample)); assert.ok(!/Bearer abc/.test(g.sample));
    const inc = (await c.pool.query("SELECT * FROM sys_incidents WHERE kind='error_repeated'")).rows[0];
    assert.ok(inc); assert.match(inc.title, /Transient database/i);
    const d = c.sh.suggestFix('TypeError: x is not a function', '');
    assert.equal(d.category, 'bug'); assert.ok(d.suggestions.length > 0);
    assert.equal(c.sh.sanitizeErr('postgres://user:pass@host/db password=hunter2'), 'postgres://[redacted] password=[redacted]');
  } finally { await c.close(); }
});

test('alert failures are tracked, retried, and reported in snapshot', async () => {
  const c = await boot({ ALERT_WEBHOOK_URL: 'http://127.0.0.1:1/unreachable' });
  try {
    const a = await c.sh.createAlert({ event: 'test.fail', title: 'fail', body: 'b' });
    assert.equal(a.status, 'failed'); assert.ok(a.last_error);
    const snap = await c.sh.snapshot();
    assert.equal(snap.alerts.failed >= 1, true); assert.equal(snap.alerts.webhook_configured, true);
    const row = (await c.pool.query('SELECT * FROM sys_alerts WHERE id=$1', [a.id])).rows[0];
    assert.equal(row.attempts, 1); assert.equal(row.channel, 'webhook+log');
  } finally { await c.close(); }
});

test('process supervisor restarts a crashed child, then opens the circuit after too many crashes', async () => {
  const dir = tmp('socia-sup-');
  const alertLog = path.join(dir, 'a.log');
  const sup = createSupervisor({ cmd: process.execPath, args: ['-e', 'process.exit(3)'], cwd: dir, env: { ...process.env, ALERT_LOG_FILE: alertLog }, stateFile: path.join(dir, 'state.json'), alertLogFile: alertLog, maxRestarts: 2, windowMs: 60000, backoffMs: 20, maxBackoffMs: 40, spawnImpl: require('child_process').spawn, fetchImpl: async () => ({ ok: true, status: 200 }), log: { warn() {}, error() {}, log() {} } });
  sup.start();
  const t0 = Date.now();
  while (Date.now() - t0 < 4000 && sup.state.status !== 'circuit_open') await sleep(30);
  assert.equal(sup.state.status, 'circuit_open');
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(st.status, 'circuit_open'); assert.equal(st.max_restarts, 2); assert.equal(sup.state.spawnCount, 3);
  const log = fs.readFileSync(alertLog, 'utf8');
  assert.match(log, /supervisor\.circuit_open/); assert.match(log, /المشكلة/); assert.match(log, /النتيجة/);
  sup.stop();
});

test('process supervisor health watchdog restarts a hung child (no exit) and reports running again', async () => {
  const dir = tmp('socia-sup2-');
  let n = 0, hung = null;
  const fakeSpawn = () => {
    n++;
    const { EventEmitter } = require('events');
    const ch = new EventEmitter(); ch.pid = 1000 + n; ch.exitCode = null;
    ch.kill = (sig) => { if (ch.exitCode !== null) return; ch.exitCode = 0; setImmediate(() => ch.emit('exit', 0, sig)); };
    if (n === 1) hung = ch;
    return ch;
  };
  let healthy = true;
  const sup = createSupervisor({ cmd: 'x', args: [], cwd: dir, healthUrl: 'http://svc/health', healthIntervalMs: 60000, stateFile: path.join(dir, 'state.json'), alertLogFile: path.join(dir, 'a.log'), maxRestarts: 5, backoffMs: 10, spawnImpl: fakeSpawn, fetchImpl: async () => ({ ok: healthy, status: healthy ? 200 : 503 }), healthFailLimit: 2, log: { warn() {}, error() {}, log() {} } });
  sup.start();
  assert.equal(sup.state.spawnCount, 1);
  healthy = false;
  await sup.checkHealthOnce();
  assert.equal(sup.state.spawnCount, 1);
  await sup.checkHealthOnce(); // limit reached -> SIGTERM to hung child -> exit -> restart
  for (let i = 0; i < 60 && sup.state.spawnCount < 2; i++) await sleep(25);
  assert.equal(sup.state.spawnCount, 2);
  assert.equal(sup.state.healthFails, 0);
  healthy = true;
  const h = await sup.checkHealthOnce();
  assert.equal(h.ok, true);
  assert.ok(fs.readFileSync(path.join(dir, 'a.log'), 'utf8').includes('supervisor.health_restart'));
  sup.stop();
});

test('process supervisor: stale in-flight health probes never alert twice nor kill the fresh child', async () => {
  const dir = tmp('socia-sup3-');
  const { EventEmitter } = require('events');
  const children = [];
  const fakeSpawn = () => {
    const ch = new EventEmitter(); ch.pid = 2000 + children.length + 1; ch.exitCode = null;
    ch.kill = (sig) => { if (ch.exitCode !== null) return; ch.exitCode = 0; setImmediate(() => ch.emit('exit', 0, sig)); };
    children.push(ch); return ch;
  };
  const pending = [];
  const fetchImpl = () => new Promise((resolve, reject) => { pending.push({ resolve, reject }); });
  const alertLog = path.join(dir, 'a.log');
  const sup = createSupervisor({ cmd: 'x', args: [], cwd: dir, healthUrl: 'http://svc/health', healthIntervalMs: 60000, stateFile: path.join(dir, 'state.json'), alertLogFile: alertLog, maxRestarts: 5, backoffMs: 10, spawnImpl: fakeSpawn, fetchImpl, healthFailLimit: 2, log: { warn() {}, error() {}, log() {} } });
  sup.start();
  assert.equal(children.length, 1);
  // the hung child's slow probes overlap: three are in flight when the first two time out
  const p1 = sup.checkHealthOnce(), p2 = sup.checkHealthOnce(), p3 = sup.checkHealthOnce();
  pending.shift().reject(new Error('timeout')); await sleep(5);
  assert.equal(sup.state.healthFails, 1);
  pending.shift().reject(new Error('timeout')); await sleep(5);
  await p1; await p2;
  // the hung child gets SIGTERM -> exits -> replacement spawned
  for (let i = 0; i < 60 && children.length < 2; i++) await sleep(10);
  assert.equal(children.length, 2, 'replacement child spawned after hung child exited');
  assert.equal(children[0].exitCode, 0);
  // the third probe (started against the old child) times out only now: it must be ignored
  pending.shift().reject(new Error('timeout'));
  const r3 = await p3;
  assert.equal(r3.stale, true);
  assert.equal(sup.state.healthFails, 0);
  assert.equal(sup.state.healthRestartPending, false);
  assert.equal(children[1].exitCode, null, 'fresh child must not be killed by stale probe');
  const alerts = fs.readFileSync(alertLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(alerts.filter(l => l.event === 'supervisor.health_restart').length, 1, 'exactly one alert per hung episode');
  // a fresh probe now belongs to the new child and succeeds
  const p4 = sup.checkHealthOnce();
  pending.shift().resolve({ ok: true, status: 200 });
  assert.equal((await p4).ok, true);
  sup.stop();
});


test('external heartbeat: token enforced, System Health shows external monitor ok/down/stale/not-configured', async () => {
  const c = await boot({ EXTERNAL_MONITOR_TOKEN: 'ext-token-123456', EXTERNAL_MONITOR_STALE_S: '60' });
  try {
    let snap = await c.sh.snapshot();
    assert.equal(snap.external_monitor.configured, true); assert.equal(snap.external_monitor.state, 'no_heartbeat');
    assert.equal((await c.sh.ingestExternalHeartbeat('wrong', { ok: true })).status, 403);
    assert.equal((await c.sh.ingestExternalHeartbeat('', { ok: true })).status, 403);
    const okr = await c.sh.ingestExternalHeartbeat('ext-token-123456', { ok: true, latency_ms: 42, version: 'v9', target: 'staging', consecutive_failures: 0, source: 'external-monitor' });
    assert.equal(okr.ok, true);
    snap = await c.sh.snapshot();
    assert.equal(snap.external_monitor.state, 'ok'); assert.equal(snap.external_monitor.latency_ms, 42);
    assert.equal(snap.services.find(s => s.name === 'external_monitor').ok, true);
    assert.ok(snap.last_incident !== undefined && snap.last_repair !== undefined);
    await c.sh.ingestExternalHeartbeat('ext-token-123456', { ok: false, latency_ms: 0, consecutive_failures: 3 });
    snap = await c.sh.snapshot(); assert.equal(snap.external_monitor.state, 'down');
    assert.equal(snap.services.find(s => s.name === 'external_monitor').ok, false);
    await c.pool.query("UPDATE sys_external_heartbeats SET received_at = now() - interval '10 minutes'");
    snap = await c.sh.snapshot(); assert.equal(snap.external_monitor.state, 'stale');
  } finally { await c.close(); }
  const c2 = await boot({});
  try {
    const s2 = await c2.sh.snapshot();
    assert.equal(s2.external_monitor.state, 'not_configured');
    assert.equal(s2.services.find(s => s.name === 'external_monitor').state, 'not_configured');
    assert.equal((await c2.sh.ingestExternalHeartbeat('x', { ok: true })).status, 503);
  } finally { await c2.close(); }
});

test('failed repair is followed by a successful scheduled retry and the incident resolves', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '1', SELFHEAL_CIRCUIT_THRESHOLD: '5', SELFHEAL_BACKOFF_MS: '5', SELFHEAL_BACKOFF_MAX_MS: '10' });
  try {
    // realtime is broken and there is no restore hook yet -> first automatic attempt fails
    c.sh.setRealtime({});
    const { incident } = await c.sh.raiseIncident('realtime_down', { severity: 'critical', title: 'RT down for retry' });
    let reps = (await c.pool.query('SELECT * FROM sys_repairs ORDER BY id')).rows;
    assert.equal(reps.filter(r => r.status === 'failed').length, 1);
    assert.equal(reps.filter(r => r.status === 'started').length, 1);
    // next attempt: restore hook now works; scheduled retry should succeed and resolve the incident
    c.sh.setRealtime({}, async () => ({ toUser() {}, isOnline() { return false; } }));
    await sleep(30);
    await c.sh.monitorOnce();
    reps = (await c.pool.query('SELECT * FROM sys_repairs ORDER BY id')).rows;
    assert.equal(reps.filter(r => r.status === 'failed').length, 1);
    assert.equal(reps.filter(r => r.status === 'succeeded').length, 1);
    assert.equal(reps[reps.length - 1].status, 'succeeded');
    const inc = (await c.pool.query('SELECT * FROM sys_incidents WHERE id=$1', [incident.id])).rows[0];
    assert.equal(inc.status, 'resolved'); assert.equal(inc.needs_human, false);
    const st = (await c.pool.query("SELECT * FROM sys_repair_state WHERE action='realtime.recover'")).rows[0];
    assert.equal(st.consecutive_failures, 0); assert.equal(st.total_success, 1); assert.equal(st.total_failures, 1);
  } finally { await c.close(); }
});

test('repairs never delete or modify user data (users + posts intact after repairs and rollback)', async () => {
  const c = await boot({ SELFHEAL_AUTO_REPAIR: '0' });
  try {
    const uname = 'ext_keep_' + Date.now().toString(36) + Math.floor(Math.random() * 1e4);
    const u = (await c.pool.query("INSERT INTO users(username,display_name,password_hash) VALUES($1,'Keep','x') RETURNING id", [uname])).rows[0];
    const post = await c.pool.query("INSERT INTO posts(id,user_id,kind,caption) VALUES($1,$2,'text','keep') RETURNING id", ['keep_' + uname, u.id]);
    const before = (await c.pool.query('SELECT count(*)::int n FROM users')).rows[0].n;
    // run every non-dangerous repair + armed rollback pointer (no health url => pointer only)
    for (const action of ['db.reconnect', 'realtime.recover', 'notifications.retry', 'memory.shed_load']) {
      if (action === 'realtime.recover') c.sh.setRealtime({ toUser() {}, isOnline() { return false; } });
      await c.sh.runRepair(null, action, { actor: 'admin:owner', approvedBy: 'admin:owner' });
    }
    const rdir = path.join(c.dir, 'releases');
    rm.recordRelease({ releasesDir: rdir, version: 'v1' }); rm.recordRelease({ releasesDir: rdir, version: 'v2' });
    const rb = await rm.rollback({ releasesDir: rdir, verifyHealth: false });
    assert.equal(rb.ok, true); assert.equal(rb.verified, true);
    const after = (await c.pool.query('SELECT count(*)::int n FROM users')).rows[0].n;
    assert.equal(after, before);
    assert.ok((await c.pool.query('SELECT 1 FROM users WHERE id=$1', [u.id])).rows[0]);
    assert.ok((await c.pool.query('SELECT 1 FROM posts WHERE id=$1', [post.rows[0].id])).rows[0]);
    assert.equal((await c.pool.query('SELECT caption FROM posts WHERE id=$1', [post.rows[0].id])).rows[0].caption, 'keep');
  } finally { await c.close(); }
});


test('ALERT_WEBHOOK_FORMAT=discord wraps alerts as {content} while keeping system tables and audit intact', async () => {
  const c = await boot({ ALERT_WEBHOOK_FORMAT: 'discord' });
  try {
    const body = c.alerts;
    const a = await c.sh.createAlert({ event: 'fmt.test', severity: 'warning', title: 'عنوان', body: 'نص التنبيه' });
    assert.equal(a.status, 'delivered');
    assert.equal(body.length, 1);
    assert.ok(typeof body[0].content === 'string' && body[0].content.includes('عنوان'));
    assert.ok(!('event' in body[0]));
    const row = (await c.pool.query("SELECT event,status FROM sys_alerts WHERE event='fmt.test'")).rows[0];
    assert.equal(row.status, 'delivered'); assert.equal(row.event, 'fmt.test');
  } finally { await c.close(); }
});

test('db outage alerts are deduplicated while the outage persists and exactly one recovery alert is emitted', async () => {
  const c = await boot({ SELFHEAL_ALERT_REPEAT_MS: '600000' });
  try {
    c.sh.setRealtime({ toUser() {}, isOnline() { return false; } });
    let down = false;
    const real = c.pool;
    const flaky = { query: (...a) => down ? Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:5432')) : real.query(...a), connect: () => real.connect(), end: () => real.end(), on: () => flaky, totalCount: 1, idleCount: 1, waitingCount: 0 };
    const sh2 = createSelfHeal({ pool: flaky, env: { SELFHEAL_AUTO_REPAIR: '0', SELFHEAL_INTERVAL_MS: '60000', SELFHEAL_CPU_WARN: '101', SELFHEAL_MEM_WARN: '101', BACKUP_DIR: c.dir, ALERT_LOG_FILE: c.logFile, ALERT_WEBHOOK_URL: `http://127.0.0.1:${c.wh.address().port}/hook`, SELFHEAL_ALERT_REPEAT_MS: '600000' }, log: { warn() {}, log() {}, error() {} }, version: 'v' });
    sh2.setRealtime({ toUser() {}, isOnline() { return false; } });
    down = true;
    for (let i = 0; i < 5; i++) { const m = await sh2.monitorOnce(); assert.equal(m.db_ok, false); }
    const logLines = fs.readFileSync(c.logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const dbDownAlerts = logLines.filter(a => a.event === 'incident.detected' && /db_down/.test(a.title));
    assert.equal(dbDownAlerts.length, 1, 'only one db_down alert per dedupe window');
    // webhook: healthy boot tick? boot does not run monitorOnce, so only the db_down alert reached the webhook.
    assert.equal(c.alerts.filter(g => g.event === 'incident.detected' && /db_down/.test(g.title)).length, 1);
    down = false;
    const m2 = await sh2.monitorOnce();
    assert.equal(m2.db_ok, true);
    const recovery = (await c.pool.query("SELECT * FROM sys_alerts WHERE event='repair.succeeded'")).rows;
    assert.equal(recovery.length, 1, 'exactly one recovery alert stored');
    assert.match(recovery[0].title, /تعافت قاعدة البيانات/);
    // next healthy ticks must not repeat the recovery alert
    await sh2.monitorOnce(); await sh2.monitorOnce();
    assert.equal((await c.pool.query("SELECT count(*)::int c FROM sys_alerts WHERE event='repair.succeeded'")).rows[0].c, 1);
    // a *new* outage after recovery alerts again
    down = true; await sh2.monitorOnce();
    const logLines2 = fs.readFileSync(c.logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(logLines2.filter(a => a.event === 'incident.detected' && /db_down/.test(a.title)).length, 2);
    await real.query("DELETE FROM sys_alerts WHERE event='repair.succeeded'");
    sh2.stop();
  } finally { await c.close(); }
});

test('S9 regression: real p95/latency and error_rate are stored in sys_metrics and drive thresholds, then recover', async () => {
  const c = await boot({ SELFHEAL_P95_WARN_MS: '200', SELFHEAL_ERROR_RATE_WARN: '0.25', SELFHEAL_MEM_WARN: '101', SELFHEAL_CPU_WARN: '101' });
  try {
    c.sh.setRealtime({ toUser() {}, isOnline() { return false; } });
    const mw = c.sh.middleware();
    const fire = (ms, status) => new Promise(resolve => {
      let finish;
      const res = { statusCode: status, set() {}, status() { return this; }, json() { return this; }, on(ev, cb) { if (ev === 'finish') finish = cb; } };
      const req = { path: '/api/feed', method: 'GET', headers: {} };
      mw(req, res, () => { setTimeout(() => { finish(); resolve(); }, ms); });
    });
    // 12 requests: 3 errors (25%) and ~250ms latency (p95 >= 200ms) — all in one HTTP window.
    await Promise.all([
      fire(250, 500), fire(250, 500), fire(250, 500),
      ...Array.from({ length: 9 }, () => fire(250, 200)),
    ]);
    const m1 = await c.sh.monitorOnce();
    assert.equal(m1.req_total, 12);
    assert.equal(m1.req_errors, 3);
    assert.ok(m1.p95_ms >= 200, `expected p95_ms >= 200, got ${m1.p95_ms}`);
    assert.equal(m1.error_rate, 0.25);
    let row = (await c.pool.query('SELECT req_total, req_errors, p95_ms, error_rate FROM sys_metrics ORDER BY id DESC LIMIT 1')).rows[0];
    assert.equal(row.req_total, 12); assert.equal(row.req_errors, 3);
    assert.ok(Number(row.p95_ms) >= 200); assert.equal(Number(row.error_rate), 0.25);
    const kinds = (await c.pool.query("SELECT kind, status FROM sys_incidents WHERE kind IN ('api_errors','latency_high') ORDER BY kind")).rows;
    assert.deepEqual(kinds.map(k => k.kind + ':' + k.status).sort(), ['api_errors:open', 'latency_high:open']);

    // Next window is healthy: 12 fast 200s → incidents resolve and the new sample reflects it.
    await Promise.all(Array.from({ length: 12 }, () => fire(1, 200)));
    const m2 = await c.sh.monitorOnce();
    assert.equal(m2.req_total, 12); assert.equal(m2.req_errors, 0); assert.equal(m2.error_rate, 0);
    assert.ok(m2.p95_ms < 200, `expected p95_ms < 200 after recovery, got ${m2.p95_ms}`);
    row = (await c.pool.query('SELECT req_total, req_errors, p95_ms, error_rate FROM sys_metrics ORDER BY id DESC LIMIT 1')).rows[0];
    assert.equal(row.req_total, 12); assert.equal(row.req_errors, 0); assert.equal(Number(row.error_rate), 0);
    assert.ok(Number(row.p95_ms) < 200);
    const resolved = (await c.pool.query("SELECT kind, status FROM sys_incidents WHERE kind IN ('api_errors','latency_high') ORDER BY kind")).rows;
    assert.deepEqual(resolved.map(k => k.kind + ':' + k.status).sort(), ['api_errors:resolved', 'latency_high:resolved']);
  } finally { await c.close(); }
});
