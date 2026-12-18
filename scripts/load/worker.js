'use strict';
// Wave1 local load generator — one shard worker (forked by run.js).
// Holds a slice of synthetic users: live Socket.IO connections (websocket) + HTTP traffic against
// the target cluster. Reports per-second samples and exact latency arrays at stage end over IPC.
const fs = require('node:fs');
const http = require('node:http');
const { io } = require('socket.io-client');

const cfg = JSON.parse(process.env.LOAD_CFG || '{}');
const users = JSON.parse(fs.readFileSync(cfg.usersFile, 'utf8')).users;
const shardIndex = Number(cfg.shardIndex || 0);
const shardCount = Number(cfg.shardCount || 1);
const myUsers = users.filter(u => (u.idx % shardCount) === shardIndex);
const socketUrls = cfg.socketUrls || [];
const httpUrls = cfg.httpUrls || [];
const RT_FACTOR = Number(cfg.rtEmitFactor === undefined ? 0.05 : cfg.rtEmitFactor);
// Positive-number parsing: an explicit 0 or a non-numeric value falls back to the default instead of
// silently changing the meaning (0 is not a valid safety cap, socket limit or drain timeout).
const posNum = (v, dflt) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : dflt; };
const MAX_INFLIGHT = posNum(cfg.maxInflight, 128);
// Wave4: open-loop is the default. In open-loop mode requests are launched on a due-time schedule
// and latency is measured from the due time (not from when a slot was free). MAX_INFLIGHT becomes a
// memory/socket safety cap only; the closed-loop budget loop stays available with --mode closed.
const MODE = String(cfg.mode || 'open').toLowerCase() === 'closed' ? 'closed' : 'open';
const { advanceOpenLoop } = require('./pacing');
const DRAIN_TIMEOUT_MS = posNum(cfg.drainTimeoutMs, 15000);
const CONNECT_CONCURRENCY = Number(cfg.connectConcurrency || 25);
const SYNTH_PASSWORD = String(cfg.password || 'loadtest-pass-123');
const RECONNECT_PCT = Number(cfg.reconnectPct === undefined ? 0 : cfg.reconnectPct);

// Open-loop needs concurrency ≈ RPS × latency per worker (Little's law); 256 sockets per worker
// capped the old generator at ~1024 in flight across 4 shards. Configurable, still bounded.
const agent = new http.Agent({ keepAlive: true, maxSockets: posNum(cfg.httpMaxSockets, 256), maxFreeSockets: 128, keepAliveMsecs: 1000 });

const SCENARIOS = [
  { name: 'profile', weight: 22, method: 'GET', path: u => '/api/users/' + users[Math.floor(Math.random() * users.length)].username },
  { name: 'feed', weight: 25, method: 'GET', path: () => '/api/posts?limit=20' },
  { name: 'messages_read', weight: 14, method: 'GET', path: u => '/api/messages?with=' + u.peerId },
  { name: 'threads', weight: 4, method: 'GET', path: () => '/api/messages/threads' },
  { name: 'notifications', weight: 4, method: 'GET', path: () => '/api/notifications' },
  { name: 'groups_read', weight: 8, method: 'GET', path: u => '/api/groups/' + u.groupId + '/messages' },
  { name: 'dm_send', weight: 12, method: 'POST', path: () => '/api/messages', body: u => ({ to_id: u.peerId, body: 'ldm:' + Date.now() + ':' + u.idx + ':' + Math.random().toString(36).slice(2, 8) }) },
  { name: 'group_send', weight: 6, method: 'POST', path: u => '/api/groups/' + u.groupId + '/messages', body: u => ({ body: 'lgm:' + Date.now() + ':' + u.idx + ':' + Math.random().toString(36).slice(2, 8) }) },
  // Real users mostly keep an existing session; login is the small slice that re-authenticates
  // (POST /api/auth/login with the synthetic account password; the returned token is ignored).
  { name: 'login', weight: 1, method: 'POST', path: () => '/api/auth/login', body: () => { const x = users[Math.floor(Math.random() * users.length)]; return { username: x.username, password: SYNTH_PASSWORD }; } },
];
const TOTAL_W = SCENARIOS.reduce((s, x) => s + x.weight, 0);
const SCENARIO_NAMES = SCENARIOS.map(s => s.name);
function pickScenario() {
  let r = Math.random() * TOTAL_W;
  for (const s of SCENARIOS) { r -= s.weight; if (r <= 0) return s; }
  return SCENARIOS[SCENARIOS.length - 1];
}

function freshWindow() {
  const lat = {}; SCENARIO_NAMES.forEach(n => { lat[n] = []; });
  return {
    http: { total: 0, ok: 0, s429: 0, s4xx: 0, s5xx: 0, netErr: 0, bytes: 0, missed: 0 },
    // first/last completion wall-clock (ms) in this window → completion-to-completion RPS
    firstDoneAt: null, lastDoneAt: null,
    // generator health: lag between due time and actual send, and wait for a launch slot
    sched: { lagSum: 0, lagN: 0, lagMax: 0 },
    lat, rt: { typing: 0, messageNew: 0, groupMessage: 0, notify: 0, selfEcho: 0, typingSent: 0, dmDelivery: [], groupDelivery: [], presenceReady: 0, reconnectAttempts: 0, reconnectOk: 0, reconnectFail: 0 },
  };
}
let win = freshWindow();
let sample = freshWindow();

const live = {
  reconnectBudget: 0, missed: 0, nextDue: null,
  stageUsers: 0, targetRps: 0, running: false, inflight: 0, budget: 0, typingBudget: 0,
  connecting: 0, connected: 0, connectErrors: 0, disconnects: 0, lastError: null,
  httpSeq: 0, startedAt: Date.now(), activeUsers: [],
};

// ---- HTTP ----
function record(scenario, ms, status, err, extra) {
  const doneAt = Date.now();
  for (const st of [win, sample]) {
    st.http.total++;
    if (st.firstDoneAt === null || doneAt < st.firstDoneAt) st.firstDoneAt = doneAt;
    if (st.lastDoneAt === null || doneAt > st.lastDoneAt) st.lastDoneAt = doneAt;
    if (extra && Number.isFinite(extra.queueMs)) {
      const q = Math.max(0, extra.queueMs);
      st.sched.queueSum = (st.sched.queueSum || 0) + q; st.sched.queueN = (st.sched.queueN || 0) + 1;
      if (q > (st.sched.queueMax || 0)) st.sched.queueMax = q;
    }
    if (err) { st.http.netErr++; continue; }
    if (status === 429) st.http.s429++;
    else if (status >= 500) st.http.s5xx++;
    else if (status >= 400) st.http.s4xx++;
    else st.http.ok++;
    if (scenario) st.lat[scenario].push(Math.round(ms * 100) / 100);
  }
}
function httpCall(base, method, p, user, bodyObj, dueAt) {
  return new Promise(resolve => {
    const t0 = process.hrtime.bigint();
    // Open-loop: latency is measured from the scheduled due time so queueing delay inside the
    // generator (before the request is even sent) is part of what the user would experience.
    const dueMs = Number.isFinite(dueAt) ? dueAt : null;
    const queueMs = dueMs === null ? null : Math.max(0, Date.now() - dueMs);
    const elapsed = () => { const svc = Number(process.hrtime.bigint() - t0) / 1e6; return svc + (queueMs || 0); };
    const body = bodyObj ? Buffer.from(JSON.stringify(bodyObj)) : null;
    const headers = {
      Authorization: 'Bearer ' + user.token,
      'X-Forwarded-For': user.ip,
      'Accept-Encoding': 'identity',
      Accept: 'application/json',
    };
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = String(body.length); }
    const req = http.request(base + p, { method, headers, agent }, res => {
      let bytes = 0;
      res.on('data', c => { bytes += c.length; });
      res.on('end', () => {
        win.http.bytes += bytes; sample.http.bytes += bytes;
        resolve({ status: res.statusCode, ms: elapsed(), queueMs });
      });
    });
    req.on('error', e => { live.lastError = String(e.code || e.message); resolve({ status: 0, ms: elapsed(), queueMs, error: true }); });
    req.setTimeout(30000, () => { req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })); });
    if (body) req.write(body);
    req.end();
  });
}
async function launchOp(dueAt) {
  if (!live.activeUsers.length) return;
  const user = live.activeUsers[Math.floor(Math.random() * live.activeUsers.length)];
  const sc = pickScenario();
  const base = httpUrls[live.httpSeq++ % httpUrls.length];
  let path;
  try { path = sc.path(user); } catch (e) { live.lastError = 'path:' + e.message; return; }
  const body = sc.body ? sc.body(user) : null;
  const r = await httpCall(base, sc.method, path, user, body, dueAt);
  record(sc.name, r.ms, r.status, r.error, { queueMs: r.queueMs });
}

// ---- Socket.IO live connections ----
function markerLatency(body) {
  if (typeof body !== 'string') return null;
  const m = /^(?:ldm|lgm):(\d+):/.exec(body);
  if (!m) return null;
  const delta = Date.now() - Number(m[1]);
  return delta >= 0 && delta < 60000 ? delta : null;
}
function onRtMessage(u, payload, kind) {
  for (const st of [win, sample]) {
    if (kind === 'message:new') {
      if (!payload || payload.self || payload.from_id === u.id) { st.rt.selfEcho++; continue; }
      st.rt.messageNew++;
      const d = markerLatency(payload.body); if (d !== null) st.rt.dmDelivery.push(d);
    } else {
      const msg = payload && payload.message ? payload.message : payload;
      if (!msg || msg.from_id === u.id) { continue; }
      st.rt.groupMessage++;
      const d = markerLatency(msg.body); if (d !== null) st.rt.groupDelivery.push(d);
    }
  }
}
function connectOne(u) {
  return new Promise(resolve => {
    const base = socketUrls[u.idx % socketUrls.length];
    let settled = false;
    const fin = ok => {
      if (settled) return; settled = true; clearTimeout(timer);
      live.connecting--;
      if (ok) { u.connected = true; live.connected++; }
      else { u.connected = false; u.socket = null; live.connectErrors++; try { s.close(); } catch (_) {} }
      resolve(ok);
    };
    const s = io(base, {
      auth: { token: u.token }, transports: ['websocket'], forceNew: true, multiplex: false,
      reconnection: false, timeout: 12000, upgrade: false,
    });
    u.socket = s; live.connecting++;
    const timer = setTimeout(() => fin(false), 15000);
    s.on('connect', () => fin(true));
    s.on('connect_error', () => fin(false));
    s.on('disconnect', () => {
      if (u.socket !== s) return; // stale socket from a reconnect cycle
      if (u.connected) { u.connected = false; live.connected--; live.disconnects++; }
    });
    s.on('ready', () => { win.rt.presenceReady++; sample.rt.presenceReady++; });
    s.on('message:new', m => onRtMessage(u, m, 'message:new'));
    s.on('group:message', m => onRtMessage(u, m, 'group:message'));
    s.on('typing', () => { win.rt.typing++; sample.rt.typing++; });
    s.on('notify', () => { win.rt.notify++; sample.rt.notify++; });
  });
}
async function ensureSockets(stageUsers) {
  live.stageUsers = stageUsers;
  live.activeUsers = myUsers.filter(u => u.idx < stageUsers);
  const todo = live.activeUsers.filter(u => !u.connected && !u.connecting && !u.reconnecting);
  let i = 0; let lastErr = null;
  async function runner() {
    while (i < todo.length) {
      const u = todo[i++];
      const ok = await connectOne(u);
      if (!ok) lastErr = 'socket connect failed';
      if (live.lastError && !ok) lastErr = live.lastError;
    }
  }
  await Promise.all(Array.from({ length: CONNECT_CONCURRENCY }, runner));
  return { connected: live.connected, target: live.activeUsers.length, connectErrors: live.connectErrors, lastError: lastErr };
}

// ---- pacing loops ----
let lastTick = Date.now();
const sched = setInterval(() => {
  const now = Date.now();
  const dt = Math.min(250, now - lastTick) / 1000; lastTick = now;
  if (!live.running) return;
  const perWorkerRps = live.targetRps / shardCount;
  if (MODE === 'open') {
    // Wave4 open-loop: due-time schedule. A slow server never slows the arrival rate; the queue
    // shows up as latency (from due time). Dropped ops (safety cap) are counted as `missed`.
    if (live.nextDue == null) live.nextDue = now;
    const plan = advanceOpenLoop({ nextDueMs: live.nextDue, nowMs: now, ratePerSec: perWorkerRps, inflight: live.inflight, maxInflight: MAX_INFLIGHT });
    live.nextDue = plan.nextDueMs;
    if (plan.missed) { live.missed += plan.missed; win.http.missed += plan.missed; sample.http.missed += plan.missed; }
    for (const dueAt of plan.dueAt) {
      const lag = Math.max(0, now - dueAt);
      for (const st of [win, sample]) { st.sched.lagSum += lag; st.sched.lagN++; if (lag > st.sched.lagMax) st.sched.lagMax = lag; }
      live.inflight++;
      launchOp(dueAt).catch(() => {}).finally(() => { live.inflight--; });
    }
  } else {
    live.budget = Math.min(live.budget + perWorkerRps * dt, Math.max(3, perWorkerRps * 0.5));
    while (live.budget >= 1 && live.inflight < MAX_INFLIGHT) {
      live.budget -= 1; live.inflight++;
      launchOp().catch(() => {}).finally(() => { live.inflight--; });
    }
  }
  const rtRps = perWorkerRps * RT_FACTOR;
  live.typingBudget = Math.min(live.typingBudget + rtRps * dt, 3);
  while (live.typingBudget >= 1) {
    live.typingBudget -= 1;
    const connected = live.activeUsers.filter(u => u.connected);
    if (!connected.length) break;
    const u = connected[Math.floor(Math.random() * connected.length)];
    try { u.socket.emit('typing', { to: u.peerId }); win.rt.typingSent++; sample.rt.typingSent++; } catch (_) {}
  }
}, 20);

// Reconnect scenario: every second a small fraction (RECONNECT_PCT of the worker's live sockets) drops
// its socket and reconnects after a short delay, exercising auth + presence add/remove + Socket.IO rejoin.
function scheduleReconnects() {
  if (!(RECONNECT_PCT > 0) || !live.running) return;
  const connected = live.activeUsers.filter(u => u.connected && !u.reconnecting);
  live.reconnectBudget += connected.length * RECONNECT_PCT;
  let n = Math.floor(live.reconnectBudget);
  if (n <= 0) return;
  live.reconnectBudget -= n;
  n = Math.min(n, connected.length);
  for (let i = 0; i < n; i++) {
    const u = connected[Math.floor(Math.random() * connected.length)];
    if (!u || !u.connected || u.reconnecting) continue;
    u.reconnecting = true;
    win.rt.reconnectAttempts++; sample.rt.reconnectAttempts++;
    try { if (u.socket) u.socket.disconnect(); } catch (_) {}
    if (u.connected) { u.connected = false; live.connected--; }
    u.socket = null;
    setTimeout(async () => {
      const ok = await connectOne(u);
      u.reconnecting = false;
      for (const st of [win, sample]) { if (ok) st.rt.reconnectOk++; else st.rt.reconnectFail++; }
    }, 100 + Math.floor(Math.random() * 250));
  }
}

const sampler = setInterval(() => {
  const sampleOut = { sample, connected: live.connected, connecting: live.connecting, connectErrors: live.connectErrors, disconnects: live.disconnects, inflight: live.inflight };
  sample = freshWindow();
  try { process.send({ type: 'sample', ...sampleOut }); } catch (_) {}
  scheduleReconnects();
}, 1000);

process.on('message', async msg => {
  if (!msg || !msg.type) return;
  try {
    if (msg.type === 'stage') {
      live.running = false; live.budget = 0; live.typingBudget = 0; live.nextDue = null; live.missed = 0;
      const r = await ensureSockets(Number(msg.users || 0));
      live.targetRps = Number(msg.rps || 0);
      process.send({ type: 'ready', id: msg.id, ...r });
    } else if (msg.type === 'run') {
      live.targetRps = Number(msg.rps || live.targetRps);
      live.running = true; lastTick = Date.now(); live.nextDue = null;
      process.send({ type: 'ack', id: msg.id });
    } else if (msg.type === 'resetStats') {
      win = freshWindow(); sample = freshWindow(); live.nextDue = null; live.missed = 0; live.budget = 0;
      process.send({ type: 'ack', id: msg.id });
    } else if (msg.type === 'stop') {
      live.running = false;
      // wait for in-flight HTTP calls (including the open-loop drain) to land in the window
      const deadline = Date.now() + DRAIN_TIMEOUT_MS;
      while (live.inflight > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
      const out = { window: win, connected: live.connected, connectErrors: live.connectErrors, disconnects: live.disconnects, inflight_left: live.inflight };
      process.send({ type: 'stats', id: msg.id, ...out });
    } else if (msg.type === 'pingStats') {
      process.send({ type: 'ack', id: msg.id, connected: live.connected, connectErrors: live.connectErrors, disconnects: live.disconnects });
    } else if (msg.type === 'shutdown') {
      clearInterval(sched); clearInterval(sampler);
      for (const u of myUsers) { try { if (u.socket) u.socket.disconnect(); } catch (_) {} }
      agent.destroy();
      process.send({ type: 'bye' });
      setTimeout(() => process.exit(0), 50);
    }
  } catch (e) {
    try { process.send({ type: 'error', id: msg.id, message: e && e.message ? e.message : String(e) }); } catch (_) {}
  }
});

process.on('uncaughtException', e => { try { process.send({ type: 'workerError', message: e && e.message ? e.message : String(e) }); } catch (_) {} });
process.send({ type: 'hello', shardIndex, shardCount, users: myUsers.length });
