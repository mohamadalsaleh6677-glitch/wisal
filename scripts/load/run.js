'use strict';
// Wave1 local load generator — coordinator.
// Spawns sharded worker processes, ramps live Socket.IO users + paced HTTP traffic stage by stage,
// samples CPU/RAM (per server process + generator) and PostgreSQL activity, stops a stage early
// when the configured degradation criteria trip, and writes raw JSON + CSV results + latencies.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawn } = require('node:child_process');
const { Pool } = require('pg');
const { completionRps, rpsGate, finalGate } = require('./pacing');

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt; };
const RUN_ID = arg('label', 'wave1-' + new Date().toISOString().replace(/[:.]/g, '-'));
const USERS_FILE = arg('users-file', '/tmp/socia-wave1/load-users.json');
const STAGES = String(arg('stages', '100,250,500,1000')).split(',').map(Number).filter(n => n > 0);
const WARMUP_S = Number(arg('warmup', 8));
const MEASURE_S = Number(arg('measure', 20));
const SHARDS = Math.max(1, Number(arg('shards', 4)));
const RPS_FACTOR = Number(arg('rps-factor', 0.2));
const SOCKET_URLS = String(arg('socket-urls', 'http://127.0.0.1:3101,http://127.0.0.1:3102')).split(',').filter(Boolean);
const HTTP_URLS = String(arg('http-urls', 'http://127.0.0.1:3100')).split(',').filter(Boolean);
const SERVER_PIDS = String(arg('server-pids', '')).split(',').filter(Boolean).map(Number).filter(Boolean);
const SERVER_LABELS = String(arg('server-labels', 'instance-a,instance-b')).split(',');
const PROXY_PID = Number(arg('proxy-pid', 0)) || 0;
const OUT_DIR = arg('out-dir', '/tmp/socia-wave1/results');
const MONITOR_DB_URL = arg('monitor-db-url', '');
const MAX_RSS_MB = Number(arg('max-rss-mb', 900));
const MIN_AVAIL_MB = Number(arg('min-avail-mb', 150));
const MAX_5XX_RATE = Number(arg('max-5xx-rate', 0.01));
const MAX_NET_ERR_RATE = Number(arg('max-net-err-rate', 0.02));
const MAX_P95_MS = Number(arg('max-p95-ms', 2500));
const RAMP_TIMEOUT_MS = Number(arg('ramp-timeout-ms', 90000));
const RT_FACTOR = Number(arg('rt-emit-factor', 0.05));
// Wave4: open-loop by default (due-time schedule, latency measured from due time, RPS gate).
// --mode closed re-runs the wave1–wave3 closed-loop budget model for comparison only.
const MODE = String(arg('mode', 'open')).toLowerCase() === 'closed' ? 'closed' : 'open';
const posNum = (v, dflt) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : dflt; };
const MAX_INFLIGHT_CLOSED = posNum(arg('max-inflight', 128), 128);
const MAX_INFLIGHT_OPEN = posNum(arg('max-inflight-open', 4000), 4000);
const HTTP_MAX_SOCKETS = posNum(arg('http-max-sockets', MODE === 'open' ? 1024 : 256), MODE === 'open' ? 1024 : 256);
const DRAIN_TIMEOUT_MS = posNum(arg('drain-ms', 15000), 15000);
// A stage only passes when delivered RPS ≥ target × ratio (default 1.0 = 100% of the target).
// Values outside (0, 10] fall back to 1 in rpsGate (a ratio can never disable the gate).
const MIN_RPS_RATIO = Number(arg('min-rps-ratio', 1));
const PIN_REQUIRED = Number(arg('min-sockets-pct', 0.95));
const RECONNECT_PCT = Number(arg('reconnect-pct', 0));
const GEN_CPUS = arg('gen-cpus', '');
const GEN_NICE = Number(arg('gen-nice', 0));
const SYNTH_PASSWORD = arg('password', 'loadtest-pass-123');
const SAMPLE_MS = 2000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
function pct(arr, p) {
  if (!arr || !arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return round(s[i]);
}
function stats(arr) {
  if (!arr || !arr.length) return { n: 0, p50: null, p95: null, p99: null, max: null, avg: null };
  const s = arr.slice().sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  return { n: s.length, p50: pctFromSorted(s, 50), p95: pctFromSorted(s, 95), p99: pctFromSorted(s, 99), max: round(s[s.length - 1]), avg: round(sum / s.length) };
}
function pctFromSorted(s, p) { return round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]); }

// ---- process resource readers ----
const CLK = 100;
function readProc(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(rest[11]) + Number(rest[12]);
    let rssKb = 0;
    try {
      const st = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(st); if (m) rssKb = Number(m[1]);
    } catch (_) { rssKb = Number(rest[21]) * 4; }
    return { ticks, rssMb: rssKb / 1024 };
  } catch (_) { return null; }
}
function readHostCpu() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).map(Number).slice(1);
    const idle = line[3] + (line[4] || 0);
    return { total: line.reduce((a, b) => a + b, 0), idle };
  } catch (_) { return null; }
}
function readMemAvailMb() {
  try { const m = /MemAvailable:\s+(\d+)\s+kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8')); return m ? Math.round(Number(m[1]) / 1024) : null; } catch (_) { return null; }
}

// Sum CPU ticks + RSS of every postgres process (the database is a separate layer from node app/generator).
function readPostgres() {
  let ticks = 0, rssKb = 0, n = 0;
  try {
    for (const d of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(d)) continue;
      try {
        if (fs.readFileSync('/proc/' + d + '/comm', 'utf8').trim() !== 'postgres') continue;
        const r = readProc(d); if (!r) continue;
        ticks += r.ticks; rssKb += r.rssMb * 1024; n++;
      } catch (_) {}
    }
  } catch (_) {}
  return { ticks, rssMb: rssKb / 1024, n };
}

// ---- workers / IPC ----
const workers = [];
let rpcSeq = 0;
const pending = new Map();
let interval = null;
let latestWorkerSamples = [];
let stageCtx = null; // { abortReason, dbSamples, resSamples, ... }

function freshInterval() {
  return {
    http: { total: 0, ok: 0, s429: 0, s4xx: 0, s5xx: 0, netErr: 0, bytes: 0, missed: 0 },
    firstDoneAt: null, lastDoneAt: null, sched: { lagSum: 0, lagN: 0, lagMax: 0, queueSum: 0, queueN: 0, queueMax: 0 },
    lat: {}, rt: { typing: 0, messageNew: 0, groupMessage: 0, notify: 0, selfEcho: 0, typingSent: 0, dmDelivery: [], groupDelivery: [], presenceReady: 0, reconnectAttempts: 0, reconnectOk: 0, reconnectFail: 0 },
    connected: 0, connectErrors: 0, disconnects: 0,
  };
}
function addToInterval(iv, sample) {
  if (!sample) return;
  for (const k of Object.keys(iv.http)) iv.http[k] += Number(sample.http[k] || 0);
  if (sample.firstDoneAt != null && (iv.firstDoneAt === null || sample.firstDoneAt < iv.firstDoneAt)) iv.firstDoneAt = sample.firstDoneAt;
  if (sample.lastDoneAt != null && (iv.lastDoneAt === null || sample.lastDoneAt > iv.lastDoneAt)) iv.lastDoneAt = sample.lastDoneAt;
  // Sched stats are per-worker: sums/counts are added, maxima are the max across workers (not the sum).
  for (const k of Object.keys(iv.sched)) {
    const v = Number(sample.sched && sample.sched[k] || 0);
    if (k === 'lagMax' || k === 'queueMax') iv.sched[k] = Math.max(Number(iv.sched[k] || 0), v);
    else iv.sched[k] += v;
  }
  for (const [name, arr] of Object.entries(sample.lat || {})) {
    if (!iv.lat[name]) iv.lat[name] = [];
    for (const v of arr) iv.lat[name].push(v);
  }
  for (const k of Object.keys(iv.rt)) {
    const v = sample.rt[k];
    if (Array.isArray(v)) for (const x of v) iv.rt[k].push(x); else iv.rt[k] += Number(v || 0);
  }
}
function callWorker(w, payload, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const id = ++rpcSeq; const key = w.pid + ':' + id;
    const timer = setTimeout(() => { if (pending.delete(key)) reject(new Error('ipc timeout: ' + payload.type)); }, timeoutMs);
    pending.set(key, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
    w.send({ ...payload, id });
  });
}
function spawnWorkers() {
  const workerPath = path.join(__dirname, 'worker.js');
  for (let i = 0; i < SHARDS; i++) {
    const cfg = {
      usersFile: USERS_FILE, shardIndex: i, shardCount: SHARDS, socketUrls: SOCKET_URLS, httpUrls: HTTP_URLS,
      rtEmitFactor: RT_FACTOR, reconnectPct: RECONNECT_PCT, password: SYNTH_PASSWORD,
      mode: MODE, maxInflight: MODE === 'open' ? MAX_INFLIGHT_OPEN : MAX_INFLIGHT_CLOSED,
      httpMaxSockets: HTTP_MAX_SOCKETS, drainTimeoutMs: DRAIN_TIMEOUT_MS,
    };
    // Each worker is its own generator "node": separate process (and process group), optional CPU
    // affinity (taskset -c) and niceness, coordinated + aggregated over IPC by this parent process.
    let cmd = process.execPath, cmdArgs = [workerPath];
    if (GEN_NICE > 0) { cmdArgs = ['-n', String(GEN_NICE), cmd, ...cmdArgs]; cmd = 'nice'; }
    if (GEN_CPUS) { cmdArgs = ['-c', GEN_CPUS, cmd, ...cmdArgs]; cmd = 'taskset'; }
    const w = spawn(cmd, cmdArgs, { env: { ...process.env, LOAD_CFG: JSON.stringify(cfg) }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    w.shardIndex = i; w.alive = true;
    w.on('message', msg => {
      if (!msg) return;
      if (msg.type === 'sample') {
        latestWorkerSamples[i] = msg;
        if (interval) addToInterval(interval, msg.sample);
        if (msg.sample && msg.sample.http.total > 0 && msg.sample.http.netErr === msg.sample.http.total && stageCtx && msg.sample.http.total >= 20) {
          // keep as data; stop criteria aggregate across workers
        }
        return;
      }
      if (msg.type === 'workerError') { if (stageCtx && !stageCtx.abortReason) stageCtx.abortReason = 'workerError: ' + msg.message; return; }
      if (msg.id && pending.has(w.pid + ':' + msg.id)) {
        const p = pending.get(w.pid + ':' + msg.id); pending.delete(w.pid + ':' + msg.id);
        if (msg.type === 'error') p.reject(new Error(msg.message)); else p.resolve(msg);
      }
    });
    w.on('exit', code => {
      w.alive = false;
      for (const key of Array.from(pending.keys())) {
        if (key.startsWith(w.pid + ':')) { const p = pending.get(key); pending.delete(key); p.reject(new Error('worker exited ' + code)); }
      }
      if (stageCtx && !stageCtx.abortReason && w.expectedExit !== true) stageCtx.abortReason = `worker shard ${i} exited unexpectedly (code ${code})`;
    });
    workers.push(w);
  }
}
async function broadcast(payload, timeoutMs) {
  const res = await Promise.all(workers.map(w => callWorker(w, payload, timeoutMs)));
  return res;
}

// ---- DB monitor ----
let dbPool = null;
let dbPrev = null;
async function dbSample() {
  if (!dbPool) return null;
  try {
    const act = await dbPool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE state='active')::int AS active,
              count(*) FILTER (WHERE state='idle')::int AS idle,
              count(*) FILTER (WHERE state='active' AND wait_event_type IS NOT NULL)::int AS waiting,
              COALESCE(max(extract(epoch FROM now()-query_start)) FILTER (WHERE state='active'),0)::float AS max_query_s,
              count(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS idle_in_tx
         FROM pg_stat_activity WHERE datname=current_database() AND application_name <> 'wave1-monitor'`);
    const apps = await dbPool.query(
      `SELECT application_name, count(*)::int AS n, count(*) FILTER (WHERE state='active')::int AS active
         FROM pg_stat_activity WHERE datname=current_database() AND application_name <> 'wave1-monitor' GROUP BY 1 ORDER BY 1`);
    const db = await dbPool.query(
      `SELECT xact_commit::bigint AS xact_commit, xact_rollback::bigint AS xact_rollback, deadlocks::bigint AS deadlocks,
              blks_hit::bigint AS blks_hit, blks_read::bigint AS blks_read, temp_bytes::bigint AS temp_bytes
         FROM pg_stat_database WHERE datname=current_database()`);
    const mc = await dbPool.query("SELECT setting::int AS n FROM pg_settings WHERE name='max_connections'");
    const pres = await dbPool.query(
      `SELECT count(*)::int AS rows, count(DISTINCT user_id)::int AS users FROM shared_presence
        WHERE last_seen_at > now() - interval '60 seconds'`);
    // Wave3: lock waits, WAL position and per-table write counters, so every stage reports lock/latch
    // pressure, WAL bytes/s and rows written to notifications / shared_rate_limits / messages.
    const extra = await dbPool.query(
      `SELECT (SELECT count(*)::int FROM pg_locks WHERE NOT granted) AS lock_waits,
              (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND application_name <> 'wave1-monitor'
                  AND state='active' AND wait_event_type='Lock') AS lock_wait_backends,
              (SELECT count(*)::int FROM pg_stat_activity WHERE datname=current_database() AND application_name <> 'wave1-monitor'
                  AND state='active' AND wait_event_type='LWLock') AS lwlock_wait_backends,
              (SELECT COUNT(*)::int FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
                  WHERE c.relname='shared_rate_limits' AND l.mode IN ('RowExclusiveLock','RowShareLock','ExclusiveLock')) AS rate_limit_locks,
              pg_wal_lsn_diff(pg_current_wal_lsn(), '0/0')::bigint AS wal_lsn,
              (SELECT COALESCE(sum(n_tup_ins),0)::bigint FROM pg_stat_user_tables WHERE relname='notifications') AS notif_ins,
              (SELECT COALESCE(sum(n_tup_ins),0)::bigint FROM pg_stat_user_tables WHERE relname='shared_rate_limits') AS rl_ins,
              (SELECT COALESCE(sum(n_tup_upd),0)::bigint FROM pg_stat_user_tables WHERE relname='shared_rate_limits') AS rl_upd,
              (SELECT COALESCE(sum(n_tup_hot_upd),0)::bigint FROM pg_stat_user_tables WHERE relname='shared_rate_limits') AS rl_hot,
              (SELECT COALESCE(sum(n_tup_ins),0)::bigint FROM pg_stat_user_tables WHERE relname='messages') AS msg_ins`);
    const row = { ts: new Date().toISOString(), ...act.rows[0], apps: apps.rows, max_connections: mc.rows[0].n, presence_rows: pres.rows[0].rows, presence_users: pres.rows[0].users, ...db.rows[0], ...extra.rows[0] };
    return row;
  } catch (e) { return { error: String(e.message || e) }; }
}

// ---- resource sampling ----
let resPrev = null;
function resourceSnapshot() {
  const now = Date.now();
  const procs = {};
  const allPids = [...SERVER_PIDS, ...workers.map(w => w.pid), ...(PROXY_PID ? [PROXY_PID] : [])];
  for (const pid of allPids) { const r = readProc(pid); if (r) procs[pid] = r; }
  const hostCpu = readHostCpu();
  const snap = { ts: now, procs, hostCpu, memAvailMb: readMemAvailMb(), byName: {} };
  const dt = resPrev ? (now - resPrev.ts) / 1000 : 1;
  const addCpu = (name, ticks, pid) => {
    if (ticks === null || ticks === undefined) return;
    const prev = resPrev && resPrev.byName[name] && resPrev.byName[name].ticks;
    const cpu = prev !== undefined ? ((ticks - prev) / CLK / dt) * 100 : 0;
    const rss = pid && procs[pid] ? procs[pid].rssMb : null;
    snap.byName[name] = { cpu_pct: round(cpu, 1), rss_mb: round(rss, 1), ticks };
  };
  SERVER_PIDS.forEach((pid, i) => addCpu(SERVER_LABELS[i] || ('server-' + i), procs[pid] ? procs[pid].ticks : null, pid));
  if (PROXY_PID) addCpu('proxy', procs[PROXY_PID] ? procs[PROXY_PID].ticks : null, PROXY_PID);
  let genTicks = 0, genRss = 0, genCount = 0;
  for (const w of workers) { const p = procs[w.pid]; if (p) { genTicks += p.ticks; genRss += p.rssMb; genCount++; } }
  if (genCount && resPrev && resPrev.genTicks !== undefined) {
    snap.byName.generator = { cpu_pct: round((((genTicks - resPrev.genTicks) / CLK / dt) * 100), 1), rss_mb: round(genRss, 1), procs: genCount };
  } else if (genCount) snap.byName.generator = { cpu_pct: 0, rss_mb: round(genRss, 1), procs: genCount };
  if (hostCpu && resPrev && resPrev.hostCpu) {
    const dtot = hostCpu.total - resPrev.hostCpu.total; const didle = hostCpu.idle - resPrev.hostCpu.idle;
    snap.hostCpuPct = dtot > 0 ? round((1 - didle / dtot) * 100, 1) : null;
  } else snap.hostCpuPct = null;
  const pg = readPostgres();
  if (pg.n > 0) {
    const prevPg = resPrev && resPrev.pgTicks;
    const cpu = prevPg !== undefined ? ((pg.ticks - prevPg) / CLK / dt) * 100 : 0;
    snap.byName.postgres = { cpu_pct: round(cpu, 1), rss_mb: round(pg.rssMb, 1), procs: pg.n };
  }
  // Process cpu_pct is "% of ONE core" (100 = 1 full core, read from /proc ticks). hostCpuPct is
  // "% of ALL cores" (100 = the whole 2-core host). trackedCpuInHostPct expresses the sum of the
  // named processes in host units (sum / cores) so it can be compared to hostCpuPct directly.
  const tracked = Object.values(snap.byName).reduce((a, v) => a + (v.cpu_pct || 0), 0);
  snap.trackedCpuOneCorePct = round(tracked, 1);
  snap.trackedCpuInHostPct = round(tracked / (os.cpus().length || 1), 1);
  snap.untrackedCpuInHostPct = snap.hostCpuPct !== null ? round(snap.hostCpuPct - snap.trackedCpuInHostPct, 1) : null;
  snap.genTicks = genTicks; snap.genRss = genRss;
  resPrev = { ...snap, genTicks, pgTicks: pg.ticks };
  return snap;
}

function writeCsv(file, rows, cols) {
  const esc = v => { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  fs.writeFileSync(file, cols.join(',') + '\n' + rows.map(r => cols.map(c => esc(typeof c === 'function' ? c(r) : r[c])).join(',')).join('\n') + '\n');
}

async function runStage(stageUsers, stageIndex) {
  const stageRps = Math.round(stageUsers * RPS_FACTOR);
  const stage = {
    index: stageIndex, users: stageUsers, target_rps: stageRps, status: 'pending', abort_reason: null,
    ramp: null, measure_seconds: 0, warmup_seconds: WARMUP_S, started_at: new Date().toISOString(),
    http: null, scenarios: {}, rt: null, resources: [], db: [], host: {}, samples: [],
  };
  const started = Date.now();
  // 1) connect sockets up to target stage
  const ready = await broadcast({ type: 'stage', users: stageUsers, rps: stageRps }, RAMP_TIMEOUT_MS);
  const connected = ready.reduce((s, r) => s + Number(r.connected || 0), 0);
  const connectErrors = ready.reduce((s, r) => s + Number(r.connectErrors || 0), 0);
  stage.ramp = { connected, target: stageUsers, connect_errors: connectErrors, seconds: round((Date.now() - started) / 1000, 2) };
  if (connected < Math.ceil(stageUsers * PIN_REQUIRED)) {
    stage.status = 'aborted'; stage.abort_reason = `socket ramp shortfall: connected ${connected}/${stageUsers} (connect_errors=${connectErrors})`;
    stage.duration_seconds = round((Date.now() - started) / 1000, 2);
    return stage;
  }
  await sleep(1500);
  // 2) warmup
  stageCtx = { abortReason: null, stage, interval: freshInterval() };
  await broadcast({ type: 'run', rps: stageRps });
  const warmEnd = Date.now() + WARMUP_S * 1000;
  let hostSum = 0, hostN = 0, dbSamplesWarm = [];
  const warmTimer = setInterval(async () => {
    const snap = resourceSnapshot(); stage.resources.push({ phase: 'warmup', ...snap });
    const db = await dbSample(); if (db) { stage.db.push({ phase: 'warmup', ...db }); dbSamplesWarm.push(db); }
  }, SAMPLE_MS);
  while (Date.now() < warmEnd) {
    await sleep(Math.min(500, Math.max(50, warmEnd - Date.now())));
    if (stageCtx.abortReason) break;
  }
  clearInterval(warmTimer);
  if (stageCtx.abortReason) {
    await broadcast({ type: 'stop' }).catch(() => {});
    stage.status = 'aborted'; stage.abort_reason = 'warmup: ' + stageCtx.abortReason;
    stage.duration_seconds = round((Date.now() - started) / 1000, 2);
    return stage;
  }
  // 3) reset stats and measure
  await broadcast({ type: 'resetStats' });
  interval = freshInterval();
  latestWorkerSamples = [];
  const stageIntervalStart = freshInterval(); // unused; per-second samples go to stage.samples
  stageCtx.abortReason = null;
  const measureStart = Date.now();
  let consecutive = { p95: 0, s5xx: 0, netErr: 0 };
  let lastTick = Date.now();
  const seconds = [];
  const measureTimer = setInterval(async () => {
    const now = Date.now();
    const dt = Math.max(0.1, (now - lastTick) / 1000); lastTick = now;
    const iv = interval; interval = freshInterval();
    let latAll = [];
    for (const arr of Object.values(iv.lat)) for (const v of arr) latAll.push(v);
    const p95 = pct(latAll, 95);
    const total = iv.http.total;
    const rps = round(total / dt, 1);
    const row = {
      t: round((now - measureStart) / 1000, 1), stage: stageUsers, http_total: total, rps, ok: iv.http.ok, s429: iv.http.s429,
      s4xx: iv.http.s4xx, s5xx: iv.http.s5xx, netErr: iv.http.netErr, missed: iv.http.missed, p95_sample: p95,
      connected: (latestWorkerSamples.filter(Boolean).reduce((s, x) => s + Number(x.connected || 0), 0)),
      rt_message_new: iv.rt.messageNew, rt_group_message: iv.rt.groupMessage, rt_typing: iv.rt.typing, rt_typing_sent: iv.rt.typingSent,
      rt_presence_ready: iv.rt.presenceReady, rt_reconnect_attempts: iv.rt.reconnectAttempts, rt_reconnect_ok: iv.rt.reconnectOk,
      presence_users: (stage.db.length ? stage.db[stage.db.length - 1].presence_users : null),
      host_cpu_pct: (stage.resources.length ? stage.resources[stage.resources.length - 1].hostCpuPct : null),
    };
    seconds.push(row); stage.samples.push(row);

    // ---- stop criteria ----
    let reason = null;
    if (total >= 20) {
      const r5 = iv.http.s5xx / total, rn = iv.http.netErr / total;
      consecutive.p95 = (p95 !== null && p95 > MAX_P95_MS) ? consecutive.p95 + 1 : 0;
      consecutive.s5xx = r5 > MAX_5XX_RATE ? consecutive.s5xx + 1 : 0;
      consecutive.netErr = rn > MAX_NET_ERR_RATE ? consecutive.netErr + 1 : 0;
      if (consecutive.s5xx >= 2) reason = `5xx rate ${(r5 * 100).toFixed(2)}% > ${(MAX_5XX_RATE * 100).toFixed(1)}% for 2 samples`;
      else if (consecutive.netErr >= 2) reason = `network error rate ${(rn * 100).toFixed(2)}% > ${(MAX_NET_ERR_RATE * 100).toFixed(1)}% for 2 samples`;
      else if (consecutive.p95 >= 2) reason = `sample p95 ${p95}ms > ${MAX_P95_MS}ms for 2 samples`;
    }
    // resources
    const snaps = stage.resources.filter(s => s.phase === 'measure');
    const last = snaps[snaps.length - 1];
    if (last) {
      for (const [name, v] of Object.entries(last.byName || {})) {
        // postgres RSS includes shared_buffers (a fixed shared cache, not a leak) -> not a stop criterion;
        // the generator is the load source, not the system under test. App instances + proxy are checked.
        if (name !== 'generator' && name !== 'proxy' && name !== 'postgres' && v.rss_mb > MAX_RSS_MB) reason = reason || `${name} RSS ${v.rss_mb}MB > ${MAX_RSS_MB}MB`;
      }
      if (last.memAvailMb !== null && last.memAvailMb < MIN_AVAIL_MB) reason = reason || `host MemAvailable ${last.memAvailMb}MB < ${MIN_AVAIL_MB}MB`;
    }
    const dbs = stage.db.filter(s => s.phase === 'measure');
    const ldb = dbs[dbs.length - 1];
    if (ldb && ldb.max_connections) {
      if (ldb.total >= ldb.max_connections - 5) reason = reason || `DB connections ${ldb.total} near max_connections ${ldb.max_connections}`;
      if (ldb.active > ldb.max_connections * 0.9) reason = reason || `DB active queries ${ldb.active} > 90% of max_connections`;
    }
    if (stageCtx.abortReason) reason = reason || stageCtx.abortReason;
    if (reason && !stage.abort_reason) { stage.abort_reason = reason; stage.status = 'aborted'; }
  }, 1000);
  const measureTimerRes = setInterval(async () => {
    const snap = resourceSnapshot(); stage.resources.push({ phase: 'measure', ...snap });
    const db = await dbSample(); if (db) stage.db.push({ phase: 'measure', ...db });
  }, SAMPLE_MS);
  while (Date.now() - measureStart < MEASURE_S * 1000 && !stage.abort_reason) {
    await sleep(Math.min(250, Math.max(25, measureStart + MEASURE_S * 1000 - Date.now())));
  }
  clearInterval(measureTimer); clearInterval(measureTimerRes);
  stage.measure_seconds = round((Math.min(Date.now(), measureStart + MEASURE_S * 1000) - measureStart) / 1000, 2);
  // 4) collect exact stage stats from workers
  // Stop RPC must outlive the worker-side drain (DRAIN_TIMEOUT_MS) plus a margin for IPC and stats.
  const statsOut = await broadcast({ type: 'stop' }, Math.max(30000, DRAIN_TIMEOUT_MS + 10000));
  stageCtx = null;
  const merged = freshInterval();
  for (const r of statsOut) {
    if (!r.window) continue;
    addToInterval(merged, r.window);
    merged.connected += Number(r.connected || 0);
    merged.connectErrors += Number(r.connectErrors || 0);
    merged.disconnects += Number(r.disconnects || 0);
    merged.inflight_left = (merged.inflight_left || 0) + Number(r.inflight_left || 0);
  }
  // last partial second after final tick is not in worker window? Worker windows were reset at resetStats, so
  // merged contains the full measurement including in-flight drained; the 1s samples are only for time series/criteria.
  const dur = Math.max(0.001, stage.measure_seconds);
  // Delivered throughput: completion-to-completion over the busy period (open-loop), or the old
  // wall-clock average (closed-loop) for comparability with wave1–wave3 results.
  const deliveredRps = MODE === 'open'
    ? completionRps({ count: merged.http.total, firstMs: merged.firstDoneAt, lastMs: merged.lastDoneAt })
    : round(merged.http.total / dur, 1);
  const gate = rpsGate({ achievedRps: deliveredRps, targetRps: stageRps, minRatio: MIN_RPS_RATIO });
  // Final verdict on the merged totals (includes drain completions, dropped ops and inflight leftovers).
  const verdict = finalGate({
    achievedRps: deliveredRps, targetRps: stageRps, minRatio: MIN_RPS_RATIO,
    missed: merged.http.missed, inflightLeft: merged.inflight_left || 0,
    s5xx: merged.http.s5xx, netErr: merged.http.netErr, total: merged.http.total,
    max5xxRate: MAX_5XX_RATE, maxNetErrRate: MAX_NET_ERR_RATE,
  });
  stage.http = {
    total: merged.http.total, ok: merged.http.ok, s429: merged.http.s429, s4xx: merged.http.s4xx, s5xx: merged.http.s5xx, netErr: merged.http.netErr,
    bytes: merged.http.bytes, achieved_rps: deliveredRps, wall_rps: round(merged.http.total / dur, 1), target_rps: stageRps,
    error_rate: round((merged.http.s5xx + merged.http.netErr + merged.http.s4xx) / Math.max(1, merged.http.total), 4),
    mode: MODE, missed: merged.http.missed, inflight_left: merged.inflight_left || 0,
    busy_seconds: merged.firstDoneAt != null && merged.lastDoneAt != null ? round((merged.lastDoneAt - merged.firstDoneAt) / 1000, 2) : null,
    rps_gate: gate, final_gate: verdict,
    sched_lag_ms: { avg: round(merged.sched.lagSum / Math.max(1, merged.sched.lagN), 2), max: round(merged.sched.lagMax, 2), samples: merged.sched.lagN },
    queue_ms: { avg: round(merged.sched.queueSum / Math.max(1, merged.sched.queueN), 2), max: round(merged.sched.queueMax, 2), samples: merged.sched.queueN },
  };
  stage.scenarios = {};
  for (const [name, arr] of Object.entries(merged.lat)) {
    const s = stats(arr);
    stage.scenarios[name] = { ...s, rps: round(s.n / dur, 1) };
  }
  stage.rt = {
    connected: merged.connected, connect_errors: merged.connectErrors, disconnects: merged.disconnects,
    typing_sent: merged.rt.typingSent, typing_received: merged.rt.typing, message_new_received: merged.rt.messageNew,
    group_message_received: merged.rt.groupMessage, notify_received: merged.rt.notify,
    dm_delivery: stats(merged.rt.dmDelivery), group_delivery: stats(merged.rt.groupDelivery),
    presence_ready: merged.rt.presenceReady || 0, reconnect_attempts: merged.rt.reconnectAttempts || 0,
    reconnect_ok: merged.rt.reconnectOk || 0, reconnect_fail: merged.rt.reconnectFail || 0,
  };
  // resource summaries
  const measureRes = stage.resources.filter(s => s.phase === 'measure');
  const resSummary = {};
  const names = new Set();
  for (const s of measureRes) for (const n of Object.keys(s.byName || {})) names.add(n);
  for (const n of names) {
    const cpu = measureRes.map(s => s.byName[n] && s.byName[n].cpu_pct).filter(v => typeof v === 'number');
    const rss = measureRes.map(s => s.byName[n] && s.byName[n].rss_mb).filter(v => typeof v === 'number');
    resSummary[n] = { cpu_pct_avg: round(cpu.reduce((a, b) => a + b, 0) / Math.max(1, cpu.length), 1), cpu_pct_max: cpu.length ? Math.max(...cpu) : null, rss_mb_avg: round(rss.reduce((a, b) => a + b, 0) / Math.max(1, rss.length), 1), rss_mb_max: rss.length ? round(Math.max(...rss)) : null };
  }
  stage.resources_summary = resSummary;
  const hostCpu = measureRes.map(s => s.hostCpuPct).filter(v => typeof v === 'number');
  const memAv = measureRes.map(s => s.memAvailMb).filter(v => typeof v === 'number');
  stage.host = { cpu_pct_avg: hostCpu.length ? round(hostCpu.reduce((a, b) => a + b, 0) / hostCpu.length, 1) : null, cpu_pct_max: hostCpu.length ? Math.max(...hostCpu) : null, mem_avail_mb_min: memAv.length ? Math.min(...memAv) : null, cores: os.cpus().length, total_mem_mb: Math.round(os.totalmem() / 1048576) };
  const measureDb = stage.db.filter(s => s.phase === 'measure' && !s.error);
  if (measureDb.length) {
    const last = measureDb[measureDb.length - 1];
    const xactDelta = dbPrev ? Number(last.xact_commit) - Number(dbPrev.xact_commit) : null;
    const first = measureDb[0];
    const secs = Math.max(0.001, measureDb.length > 1 ? (new Date(last.ts) - new Date(first.ts)) / 1000 : 1);
    const dblk = (a, b) => (b >= a ? b - a : b); // stats counters can reset (never negative)
    stage.db_summary = {
      connections_max: Math.max(...measureDb.map(d => d.total)), active_max: Math.max(...measureDb.map(d => d.active)), active_avg: round(measureDb.reduce((a, d) => a + d.active, 0) / measureDb.length, 1),
      idle_avg: round(measureDb.reduce((a, d) => a + d.idle, 0) / measureDb.length, 1), waiting_max: Math.max(...measureDb.map(d => d.waiting)),
      max_query_s_max: round(Math.max(...measureDb.map(d => d.max_query_s || 0)), 3), idle_in_tx_max: Math.max(...measureDb.map(d => d.idle_in_tx)),
      max_connections: last.max_connections, apps_last: last.apps, deadlocks: Number(last.deadlocks), xact_commit_last: Number(last.xact_commit),
      blks_hit_last: Number(last.blks_hit), blks_read_last: Number(last.blks_read),
      // ---- wave3 additions (measure window deltas) ----
      lock_waits_max: Math.max(...measureDb.map(d => d.lock_waits || 0)),
      lock_wait_backends_max: Math.max(...measureDb.map(d => d.lock_wait_backends || 0)),
      lwlock_wait_backends_max: Math.max(...measureDb.map(d => d.lwlock_wait_backends || 0)),
      rate_limit_locks_max: Math.max(...measureDb.map(d => d.rate_limit_locks || 0)),
      cache_hit_pct: (() => { const h = Number(last.blks_hit) - Number(first.blks_hit); const r = Number(last.blks_read) - Number(first.blks_read); return (h + r) > 0 && h >= 0 && r >= 0 ? round(100 * h / (h + r), 2) : null; })(),
      xact_per_s: measureDb.length > 1 ? round((Number(last.xact_commit) - Number(first.xact_commit)) / secs, 1) : null,
      wal_bytes_per_s: (measureDb.length > 1 && last.wal_lsn != null && first.wal_lsn != null) ? round((Number(last.wal_lsn) - Number(first.wal_lsn)) / secs, 0) : null,
      notif_rows_per_s: (measureDb.length > 1 && last.notif_ins != null) ? round((Number(last.notif_ins) - Number(first.notif_ins)) / secs, 1) : null,
      rate_limit_writes_per_s: (measureDb.length > 1 && last.rl_ins != null) ? round(((Number(last.rl_ins) - Number(first.rl_ins)) + (Number(last.rl_upd) - Number(first.rl_upd))) / secs, 1) : null,
      rate_limit_hot_updates_per_s: (measureDb.length > 1 && last.rl_hot != null) ? round((Number(last.rl_hot) - Number(first.rl_hot)) / secs, 1) : null,
      msg_rows_per_s: (measureDb.length > 1 && last.msg_ins != null) ? round((Number(last.msg_ins) - Number(first.msg_ins)) / secs, 1) : null,
    };
  }
  dbPrev = measureDb.length ? measureDb[measureDb.length - 1] : dbPrev;
  // Final gate: "ok" means the stage delivered the target rate with no dropped operations, nothing
  // left in flight after the drain, and final 5xx/network error rates inside the limits.
  if (!stage.abort_reason && !verdict.ok) stage.abort_reason = verdict.reason;
  stage.status = stage.abort_reason ? 'aborted' : 'ok';
  stage.duration_seconds = round((Date.now() - started) / 1000, 2);
  stage.latencies_raw = merged.lat;
  delete merged.lat;
  return stage;
}

async function main() {
  fs.mkdirSync(path.join(OUT_DIR, 'stages'), { recursive: true });
  fs.mkdirSync(path.join(OUT_DIR, 'latencies'), { recursive: true });
  if (MONITOR_DB_URL) dbPool = new Pool({ connectionString: MONITOR_DB_URL, max: 2, options: '-c application_name=wave1-monitor' });
  const meta = {
    run_id: RUN_ID, started_at: new Date().toISOString(), host: os.hostname(), platform: os.platform(), kernel: os.release(),
    cpus: os.cpus().length, cpu_model: (os.cpus()[0] || {}).model || null, total_mem_mb: Math.round(os.totalmem() / 1048576), node: process.version,
    config: { stages: STAGES, warmup_s: WARMUP_S, measure_s: MEASURE_S, shards: SHARDS, rps_factor: RPS_FACTOR, socket_urls: SOCKET_URLS, http_urls: HTTP_URLS,
      server_pids: SERVER_PIDS, server_labels: SERVER_LABELS, proxy_pid: PROXY_PID, max_rss_mb: MAX_RSS_MB, min_avail_mb: MIN_AVAIL_MB,
      max_5xx_rate: MAX_5XX_RATE, max_net_err_rate: MAX_NET_ERR_RATE, max_p95_ms: MAX_P95_MS, rt_emit_factor: RT_FACTOR, min_sockets_pct: PIN_REQUIRED,
      reconnect_pct_per_s: RECONNECT_PCT, generator_cpus: GEN_CPUS, generator_nice: GEN_NICE,
      mode: MODE, min_rps_ratio: MIN_RPS_RATIO, max_inflight: MODE === 'open' ? MAX_INFLIGHT_OPEN : MAX_INFLIGHT_CLOSED,
      http_max_sockets: HTTP_MAX_SOCKETS, drain_ms: DRAIN_TIMEOUT_MS },
  };
  resourceSnapshot(); // prime CPU counters
  spawnWorkers();
  await sleep(500);
  const results = { meta, stages: [] };
  const allSamples = [];
  for (let i = 0; i < STAGES.length; i++) {
    const stage = await runStage(STAGES[i], i);
    const latRaw = stage.latencies_raw || {};
    delete stage.latencies_raw;
    fs.writeFileSync(path.join(OUT_DIR, 'latencies', `stage-${stage.users}.json`), JSON.stringify(latRaw));
    for (const s of stage.samples) allSamples.push(s);
    results.stages.push(stage);
    fs.writeFileSync(path.join(OUT_DIR, 'stages', `stage-${stage.users}.json`), JSON.stringify(stage, null, 2));
    console.log(`STAGE ${stage.users} status=${stage.status} rps=${stage.http && stage.http.achieved_rps} p95=${maxP95(stage)} 5xx=${stage.http && stage.http.s5xx} netErr=${stage.http && stage.http.netErr}` + (stage.abort_reason ? ` abort="${stage.abort_reason}"` : ''));
    if (stage.abort_reason) break;
  }
  // shutdown workers
  try { await Promise.all(workers.map(w => callWorker(w, { type: 'shutdown' }, 3000).catch(() => null))); } catch (_) {}
  await sleep(300);
  for (const w of workers) { try { w.expectedExit = true; w.kill('SIGKILL'); } catch (_) {} }
  results.meta.finished_at = new Date().toISOString();
  fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(results, null, 2));
  writeCsv(path.join(OUT_DIR, 'samples.csv'), allSamples, [
    't', 'stage', 'http_total', 'rps', 'ok', 's429', 's4xx', 's5xx', 'netErr', 'missed', 'p95_sample', 'connected', 'rt_message_new', 'rt_group_message', 'rt_typing', 'rt_typing_sent',
    'rt_presence_ready', 'rt_reconnect_attempts', 'rt_reconnect_ok', 'presence_users', 'host_cpu_pct',
  ]);
  // flatten resource + db time series for raw CSV
  const rsRows = [];
  for (const st of results.stages) {
    for (const r of st.resources) {
      const row = { stage: st.users, phase: r.phase, ts: r.ts, host_cpu_pct: r.hostCpuPct, mem_avail_mb: r.memAvailMb, tracked_in_host_pct: r.trackedCpuInHostPct, untracked_in_host_pct: r.untrackedCpuInHostPct };
      for (const [n, v] of Object.entries(r.byName || {})) { row[n + '_cpu_pct'] = v.cpu_pct; row[n + '_rss_mb'] = v.rss_mb; }
      rsRows.push(row);
    }
  }
  const rsCols = new Set(['stage', 'phase', 'ts', 'host_cpu_pct', 'mem_avail_mb', 'tracked_in_host_pct', 'untracked_in_host_pct']);
  for (const r of rsRows) for (const k of Object.keys(r)) rsCols.add(k);
  writeCsv(path.join(OUT_DIR, 'resources.csv'), rsRows, Array.from(rsCols));
  const dbRows = [];
  for (const st of results.stages) for (const d of st.db) dbRows.push({ stage: st.users, phase: d.phase, ...d, apps: d.apps ? JSON.stringify(d.apps) : '' });
  const dbCols = ['stage', 'phase', 'ts', 'total', 'active', 'idle', 'waiting', 'max_query_s', 'idle_in_tx', 'max_connections', 'presence_rows', 'presence_users', 'xact_commit', 'xact_rollback', 'deadlocks', 'blks_hit', 'blks_read', 'temp_bytes', 'lock_waits', 'lock_wait_backends', 'lwlock_wait_backends', 'rate_limit_locks', 'wal_lsn', 'notif_ins', 'rl_ins', 'rl_upd', 'rl_hot', 'msg_ins', 'apps'];
  writeCsv(path.join(OUT_DIR, 'db.csv'), dbRows, dbCols);
  console.log('RESULTS ' + path.join(OUT_DIR, 'results.json'));
  if (dbPool) await dbPool.end().catch(() => {});
  process.exit(0);
}
function maxP95(stage) {
  if (!stage.scenarios) return null;
  let m = null;
  for (const s of Object.values(stage.scenarios)) if (s.p95 !== null && (m === null || s.p95 > m)) m = s.p95;
  return m;
}
main().catch(async e => {
  console.error('LOAD_RUN_FAILED', e && e.stack ? e.stack : e);
  try { for (const w of workers) w.kill('SIGKILL'); } catch (_) {}
  process.exit(1);
});
