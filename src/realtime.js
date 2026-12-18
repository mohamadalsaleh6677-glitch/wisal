'use strict';
// SOCIA realtime layer (Socket.IO): instant message push, delivery/read receipts, typing,
// chat-group fan-out, and real 1:1 WebRTC call signalling (audio / video).
// The server only relays signalling (SDP/ICE) and keeps call log rows. Media flows peer-to-peer
// over DTLS-SRTP and is never recorded or stored by SOCIA.
const { Server } = require('socket.io');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

const DISCONNECT_GRACE_MS = 10000;

// ---- optional Redis adapter for multi-instance deployments (A7) ----
// Completely disabled unless REDIS_URL is set. The two packages below are NOT installed by default;
// if REDIS_URL is set without them, startup fails fast instead of silently running single-instance.
function loadRedisDeps() {
  try {
    const { createAdapter } = require('@socket.io/redis-adapter');
    const redis = require('redis');
    if (typeof createAdapter !== 'function' || !redis || typeof redis.createClient !== 'function') throw new Error('unexpected module shape');
    return { createAdapter, createClient: redis.createClient };
  } catch (e) {
    const err = new Error('REDIS_URL is set but the Redis adapter packages are missing. Install "@socket.io/redis-adapter" and "redis" (requires owner approval) or unset REDIS_URL.');
    err.code = 'redis_adapter_missing';
    throw err;
  }
}

// ---- alternative multi-instance adapter: official @socket.io/postgres-adapter (MIT) ----
// Enabled with SOCKET_ADAPTER=postgres (and no REDIS_URL). It uses the existing pg pool and
// PostgreSQL LISTEN/NOTIFY + the socket_io_attachments table, so no extra service is required.
function loadPgAdapterDeps() {
  try {
    const { createAdapter } = require('@socket.io/postgres-adapter');
    if (typeof createAdapter !== 'function') throw new Error('unexpected module shape');
    return { createAdapter };
  } catch (e) {
    const err = new Error('SOCKET_ADAPTER=postgres but @socket.io/postgres-adapter is missing. Run "npm ci" to install it, or unset SOCKET_ADAPTER.');
    err.code = 'pg_adapter_missing';
    throw err;
  }
}

async function setupRedisAdapter(io, env, log = console, deps = loadRedisDeps()) {
  const pub = deps.createClient({ url: String(env.REDIS_URL).trim() });
  const sub = pub.duplicate();
  const onErr = who => e => { if (log && log.warn) log.warn('[redis] ' + who + ' error', e && e.message ? e.message : String(e)); };
  pub.on('error', onErr('publisher'));
  sub.on('error', onErr('subscriber'));
  try {
    await Promise.all([pub.connect(), sub.connect()]);
  } catch (e) {
    try { await pub.quit(); } catch (_) {}
    try { await sub.quit(); } catch (_) {}
    throw e;
  }
  io.adapter(deps.createAdapter(pub, sub));
  return {
    pub, sub, close: async () => {
      try { await pub.quit(); } catch (e) {}
      try { await sub.quit(); } catch (e) {}
    },
  };
}

function iceConfigFor(env) {
  const iceServers = [{ urls: String(env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map(s => s.trim()).filter(Boolean) }];
  if (env.TURN_URL) {
    iceServers.push({
      urls: String(env.TURN_URL).split(',').map(s => s.trim()).filter(Boolean),
      username: env.TURN_USERNAME || '',
      credential: env.TURN_CREDENTIAL || '',
    });
  }
  return { iceServers, turn_configured: !!env.TURN_URL };
}

function createRealtime({ pool, env, jwtSecret, log = console, notify = null, presence = null }) {
  let io = null;
  let redisInstalled = false;
  let pgAdapterInstalled = false;
  let redisHandle = null;
  const userSockets = new Map();   // userId -> Set(socketId)
  const socketUsers = new Map();   // socketId -> { id, username }
  const activeCalls = new Map();   // callId -> in-memory call record (ringing / answered only)
  const allowedOrigins = String(env.APP_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  const ringMs = Number(env.CALL_RING_MS || 35000);

  const isOnline = userId => { const s = userSockets.get(Number(userId)); return !!(s && s.size); };
  // Cross-instance presence: when a shared presence store is configured, ask PostgreSQL whether
  // the user has a live socket on ANY instance (TTL-refreshed). Falls back to the local map.
  let presenceWarned = false;
  const isOnlineShared = async userId => {
    if (presence) {
      try { return await presence.isOnline(userId); }
      catch (e) {
        if (!presenceWarned) { presenceWarned = true; log.warn && log.warn('[rt] shared presence lookup failed, using local:', e.message); }
      }
    }
    return isOnline(userId);
  };
  // Batch variant of isOnlineShared for fan-out paths (one DB round-trip instead of one per recipient).
  // Falls back to the local socket map when shared presence is unavailable.
  const onlineSharedAmong = async userIds => {
    const ids = Array.from(new Set((userIds || []).map(Number).filter(Number.isFinite)));
    if (presence) {
      try { return await presence.onlineAmong(ids); }
      catch (e) { if (!presenceWarned) { presenceWarned = true; log.warn && log.warn('[rt] shared presence lookup failed, using local:', e.message); } }
    }
    const out = new Set();
    for (const id of ids) if (isOnline(id)) out.add(id);
    return out;
  };
  const toUser = (userId, event, payload) => { if (io) io.to('u:' + Number(userId)).emit(event, payload); };
  // One broadcast to many personal rooms. Socket.IO accepts an array of rooms in a single emit, so
  // clustered adapters (e.g. the PostgreSQL adapter) publish ONE message per fan-out instead of one
  // per recipient, and every node still delivers only to the sockets in those rooms. Each socket gets
  // the event at most once even if several listed rooms match it.
  const roomNames = ids => Array.from(new Set((ids || []).map(Number).filter(Number.isFinite))).map(id => 'u:' + id);
  const toUsers = (ids, event, payload) => {
    if (!io) return;
    const rooms = roomNames(ids);
    if (rooms.length === 1) io.to(rooms[0]).emit(event, payload);
    else if (rooms.length > 1) io.to(rooms).emit(event, payload);
  };

  async function blockedBetween(a, b) {
    if (!a || !b || a === b) return false;
    const r = await pool.query(
      'SELECT 1 FROM user_blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1) LIMIT 1', [a, b]);
    return !!r.rows[0];
  }

  async function finalize(rec, status, endedBy = null) {
    if (!rec || rec.final) return 0;
    rec.final = true;
    clearTimeout(rec.timer); clearTimeout(rec.grace);
    activeCalls.delete(rec.id);
    const dur = rec.answered_at ? Math.max(0, Math.round((Date.now() - new Date(rec.answered_at).getTime()) / 1000)) : 0;
    try {
      await pool.query(
        `UPDATE calls SET status=$2, ended_at=now(), duration_s=$3
         WHERE id=$1 AND status NOT IN ('ended','declined','missed','canceled','busy','failed')`, [rec.id, status, dur]);
    } catch (e) { log.warn && log.warn('[calls] finalize failed', e.message); }
    if (status === 'missed' && notify) {
      try { await notify(rec.callee_id, rec.caller_id, 'missed_call', null); } catch (e) {}
    }
    return dur;
  }
  function endPayload(rec, status, endedBy) {
    return { callId: rec.id, reason: status, ended_by: endedBy || null, duration_s: rec.answered_at ? Math.max(0, Math.round((Date.now() - new Date(rec.answered_at).getTime()) / 1000)) : 0 };
  }
  async function endAndNotify(rec, status, endedBy) {
    await finalize(rec, status, endedBy);
    const p = endPayload(rec, status, endedBy);
    toUser(rec.caller_id, 'call:ended', p);
    toUser(rec.callee_id, 'call:ended', p);
  }

  async function invite(socket, payload) {
    const me = socket.data.user;
    const to = parseInt(payload && payload.to, 10);
    const kind = payload && payload.kind === 'video' ? 'video' : 'audio';
    if (!Number.isInteger(to) || to <= 0 || to === me.id) return { error: 'invalid_to' };
    const t = (await pool.query('SELECT id, username, display_name, avatar_url, moderation_status FROM users WHERE id=$1', [to])).rows[0];
    if (!t || t.moderation_status !== 'active') return { error: 'not_found' };
    if (await blockedBetween(me.id, to)) return { error: 'blocked' };
    // one active call per person: if either side is already ringing/in a call, tell the caller why
    for (const c of activeCalls.values()) {
      if (c.caller_id === me.id || c.callee_id === me.id) return { error: 'in_call' };
      if (c.caller_id === to || c.callee_id === to) {
        const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 6);
        await pool.query("INSERT INTO calls(id,caller_id,callee_id,kind,status,ended_at,duration_s) VALUES($1,$2,$3,$4,'busy',now(),0)", [id, me.id, to, kind]);
        return { error: 'busy' };
      }
    }
    const id = 'c' + Date.now() + Math.random().toString(36).slice(2, 6);
    const started = await pool.query(
      "INSERT INTO calls(id,caller_id,callee_id,kind,status) VALUES($1,$2,$3,$4,'ringing') RETURNING started_at", [id, me.id, to, kind]);
    const rec = {
      id, caller_id: me.id, callee_id: to, kind, status: 'ringing', answered_at: null, final: false, timer: null, grace: null,
      caller: { id: me.id, username: me.username, display_name: socket.data.display_name || me.username, avatar_url: socket.data.avatar_url || null },
      started_at: started.rows[0].started_at,
    };
    rec.timer = setTimeout(() => {
      if (rec.final || rec.status !== 'ringing') return;
      endAndNotify(rec, 'missed', null).catch(() => {});
    }, ringMs);
    if (rec.timer.unref) rec.timer.unref();
    activeCalls.set(id, rec);
    toUser(to, 'call:invite', { callId: id, kind, from: rec.caller, started_at: rec.started_at });
    return { ok: true, callId: id, kind, callee_online: await isOnlineShared(to), started_at: rec.started_at };
  }

  function otherParty(rec, userId) { return rec.caller_id === userId ? rec.callee_id : rec.caller_id; }
  function participant(rec, userId) { return rec && (rec.caller_id === userId || rec.callee_id === userId); }

  async function relay(userId, event, msg) {
    const callId = msg && msg.callId;
    const rec = activeCalls.get(callId);
    if (!rec || rec.status !== 'answered' || !participant(rec, userId)) return;
    toUser(otherParty(rec, userId), event, { ...msg, callId, from: userId });
  }

  async function onConnection(socket) {
    const me = socket.data.user;
    socket.join('u:' + me.id);
    if (!userSockets.has(me.id)) userSockets.set(me.id, new Set());
    userSockets.get(me.id).add(socket.id);
    socketUsers.set(socket.id, me);
    if (presence) {
      try { await presence.connect(me.id, socket.id); }
      catch (e) { log.warn && log.warn('[rt] shared presence connect failed:', e.message); }
    }

    // A socket that connects is a device that can receive right now: mark pending 1:1 messages delivered.
    try {
      const r = await pool.query(
        `UPDATE messages SET delivered_at=now() WHERE to_id=$1 AND delivered_at IS NULL AND group_id IS NULL AND deleted_at IS NULL
         RETURNING id, from_id`, [me.id]);
      if (r.rows.length) {
        const bySender = new Map();
        for (const row of r.rows) {
          if (!bySender.has(row.from_id)) bySender.set(row.from_id, []);
          bySender.get(row.from_id).push(row.id);
        }
        for (const [sender, ids] of bySender) toUser(sender, 'message:delivered', { by: me.id, ids, at: new Date().toISOString() });
      }
    } catch (e) { log.warn && log.warn('[rt] deliver sweep failed', e.message); }
    // Late-connecting device rings for a call that is still ringing for this user.
    for (const rec of activeCalls.values()) {
      if (rec.callee_id === me.id && rec.status === 'ringing' && !rec.final) {
        socket.emit('call:invite', { callId: rec.id, kind: rec.kind, from: rec.caller, started_at: rec.started_at });
      }
    }
    socket.emit('ready', { user_id: me.id, at: new Date().toISOString() });

    socket.on('typing', async payload => {
      try {
        const to = parseInt(payload && payload.to, 10);
        if (!Number.isInteger(to) || to <= 0 || to === me.id) return;
        if (await blockedBetween(me.id, to)) return;
        toUser(to, 'typing', { from: me.id, username: me.username });
      } catch (e) {}
    });

    socket.on('call:invite', async (payload, ack) => {
      try { const res = await invite(socket, payload); if (typeof ack === 'function') ack(res); }
      catch (e) { log.warn && log.warn('[calls] invite failed', e.message); if (typeof ack === 'function') ack({ error: 'failed' }); }
    });

    socket.on('call:accept', async (payload, ack) => {
      const rec = activeCalls.get(payload && payload.callId);
      const done = o => { if (typeof ack === 'function') ack(o); };
      if (!rec) return done({ error: 'not_found' });
      if (rec.callee_id !== me.id) return done({ error: 'forbidden' });
      if (rec.status !== 'ringing' || rec.final) return done({ error: 'not_ringing' });
      rec.status = 'answered'; rec.answered_at = new Date();
      clearTimeout(rec.timer);
      await pool.query("UPDATE calls SET status='answered', answered_at=now() WHERE id=$1", [rec.id]);
      toUser(rec.caller_id, 'call:accepted', { callId: rec.id, by: me.id, kind: rec.kind });
      for (const sid of userSockets.get(me.id) || []) {
        if (sid !== socket.id) io.to(sid).emit('call:ended', { callId: rec.id, reason: 'answered_elsewhere', ended_by: me.id, duration_s: 0 });
      }
      done({ ok: true, callId: rec.id });
    });

    socket.on('call:decline', async payload => {
      const rec = activeCalls.get(payload && payload.callId);
      if (!rec || rec.callee_id !== me.id || rec.status !== 'ringing' || rec.final) return;
      rec.final = true;
      clearTimeout(rec.timer);
      activeCalls.delete(rec.id);
      await pool.query("UPDATE calls SET status='declined', ended_at=now(), duration_s=0 WHERE id=$1 AND status='ringing'", [rec.id]);
      toUser(rec.caller_id, 'call:declined', { callId: rec.id, by: me.id });
      toUser(rec.callee_id, 'call:ended', { callId: rec.id, reason: 'declined', ended_by: me.id, duration_s: 0 });
    });

    socket.on('call:end', async payload => {
      const rec = activeCalls.get(payload && payload.callId);
      if (!rec || !participant(rec, me.id) || rec.final) return;
      if (rec.status === 'ringing') {
        if (rec.caller_id === me.id) return endAndNotify(rec, 'canceled', me.id);
        return endAndNotify(rec, 'declined', me.id); // callee ending a ringing call = decline
      }
      await endAndNotify(rec, 'ended', me.id);
    });

    socket.on('rtc:offer', msg => relay(me.id, 'rtc:offer', msg));
    socket.on('rtc:answer', msg => relay(me.id, 'rtc:answer', msg));
    socket.on('rtc:ice', msg => relay(me.id, 'rtc:ice', msg));
    socket.on('call:state', msg => relay(me.id, 'call:state', msg));

    socket.on('disconnect', () => {
      socketUsers.delete(socket.id);
      const set = userSockets.get(me.id);
      if (set) { set.delete(socket.id); if (!set.size) userSockets.delete(me.id); }
      if (presence) { try { Promise.resolve(presence.disconnect(socket.id)).catch(() => {}); } catch (e) {} }
      if (isOnline(me.id)) return;
      // grace period: a quick reconnect (mobile network switch / page reload) must not drop a live call
      for (const rec of activeCalls.values()) {
        if (rec.status !== 'answered' || rec.final || !participant(rec, me.id)) continue;
        if (rec.grace) clearTimeout(rec.grace);
        rec.grace = setTimeout(() => {
          if (rec.final || isOnline(rec.caller_id) && isOnline(rec.callee_id)) return;
          if (!isOnline(me.id)) endAndNotify(rec, 'ended', me.id).catch(() => {});
        }, DISCONNECT_GRACE_MS);
        if (rec.grace.unref) rec.grace.unref();
      }
    });
  }

  function attach(httpServer) {
    const wantsRedis = !!String(env.REDIS_URL || '').trim();
    const redisDeps = wantsRedis ? loadRedisDeps() : null; // throws fast when REDIS_URL is set but packages are missing
    // Transports: optional explicit list (e.g. SOCKET_TRANSPORTS=websocket for websocket-first
    // clients behind a round-robin proxy without sticky sessions). Default unchanged.
    const confTransports = String(env.SOCKET_TRANSPORTS || '').split(',').map(t => t.trim().toLowerCase())
      .filter(t => t === 'websocket' || t === 'polling');
    io = new Server(httpServer, {
      path: '/socket.io',
      serveClient: true,
      pingInterval: 20000,
      pingTimeout: 15000,
      maxHttpBufferSize: 1e6,
      ...(confTransports.length ? { transports: Array.from(new Set(confTransports)) } : {}),
      cors: { origin: (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin)), methods: ['GET', 'POST'] },
    });
    if (wantsRedis) {
      setupRedisAdapter(io, env, log, redisDeps).then(h => {
        redisHandle = h; redisInstalled = true;
        if (log && log.log) log.log('[redis] Socket.IO adapter enabled');
      }).catch(e => {
        if (log && log.error) log.error('[redis] adapter failed to start — realtime is NOT shared across instances:', e && e.message ? e.message : e);
      });
    } else if (String(env.SOCKET_ADAPTER || '').trim().toLowerCase() === 'postgres') {
      try {
        const pgDeps = loadPgAdapterDeps();
        const prefix = String(env.SHARED_STATE_PREFIX || 'socia').trim() || 'socia';
        const tableName = String(env.SOCKET_IO_TABLE || 'socket_io_attachments').replace(/[^A-Za-z0-9_]/g, '') || 'socket_io_attachments';
        io.adapter(pgDeps.createAdapter(pool, {
          channelPrefix: prefix + ':socket.io',
          tableName,
          errorHandler: e => { if (log && log.warn) log.warn('[socket-adapter] postgres error', e && e.message ? e.message : String(e)); },
        }));
        pgAdapterInstalled = true;
        if (log && log.log) log.log('[socket-adapter] PostgreSQL Socket.IO adapter enabled (channel prefix: ' + prefix + ':socket.io)');
      } catch (e) {
        if (log && log.error) log.error('[socket-adapter] PostgreSQL adapter failed to start — realtime is NOT shared across instances:', e && e.message ? e.message : e);
      }
    }
    if (presence) presence.start();
    // Cross-instance logout/password-change kick: other nodes receive this via the Redis adapter.
    io.on('socia:kick', payload => { if (payload && payload.userId) kickLocal(payload.userId, payload.sidHash || null); });
    io.use(async (socket, next) => {
      try {
        const token = (socket.handshake.auth && socket.handshake.auth.token) || '';
        const payload = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
        if (!payload || !payload.id) return next(new Error('unauthorized'));
        const u = (await pool.query('SELECT id, username, display_name, avatar_url, moderation_status, suspended_until, token_version FROM users WHERE id=$1', [payload.id])).rows[0];
        if (!u) return next(new Error('unauthorized'));
        if (Number(payload.tv || 0) !== Number(u.token_version || 0)) return next(new Error('session_expired'));
        // Server-side sessions (A3): a logged-out / revoked session can no longer open a socket.
        if (!payload.sid) return next(new Error('session_revoked'));
        const sidHash = crypto.createHash('sha256').update(String(payload.sid)).digest('hex');
        const sess = (await pool.query('SELECT revoked_at, expires_at FROM user_sessions WHERE id=$1 AND user_id=$2', [sidHash, u.id])).rows[0];
        if (!sess || sess.revoked_at || new Date(sess.expires_at) <= new Date()) return next(new Error('session_revoked'));
        const suspendedExpired = u.moderation_status === 'disabled' && u.suspended_until && new Date(u.suspended_until) <= new Date();
        if (u.moderation_status !== 'active' && !suspendedExpired) return next(new Error('account_inactive'));
        socket.data.sidHash = sidHash;
        socket.data.user = { id: u.id, username: u.username };
        socket.data.display_name = u.display_name || u.username;
        socket.data.avatar_url = u.avatar_url || null;
        next();
      } catch (e) { next(new Error('unauthorized')); }
    });
    io.on('connection', socket => { onConnection(socket).catch(e => log.warn && log.warn('[rt] connection failed', e.message)); });
    return io;
  }

  // Disconnect live sockets of a user on this instance (optionally only sockets bound to one session).
  function kickLocal(userId, sidHash = null) {
    if (!io) return 0;
    let n = 0;
    for (const socket of io.sockets.sockets.values()) {
      const d = socket.data || {};
      if (!d.user || Number(d.user.id) !== Number(userId)) continue;
      if (sidHash && d.sidHash !== sidHash) continue;
      try { socket.disconnect(true); n++; } catch (e) {}
    }
    return n;
  }

  // Disconnect live sockets of a user (optionally only sockets bound to one session, e.g. single-device logout).
  // With the Redis adapter installed, the kick is also broadcast to the other instances.
  function kickSession(userId, sidHash = null) {
    const n = kickLocal(userId, sidHash);
    if (io && (redisInstalled || pgAdapterInstalled)) {
      try { io.serverSideEmit('socia:kick', { userId: Number(userId), sidHash: sidHash || null }); } catch (e) {}
    }
    return n;
  }

  function close() {
    for (const rec of activeCalls.values()) { clearTimeout(rec.timer); clearTimeout(rec.grace); rec.final = true; }
    activeCalls.clear();
    if (io) { try { io.close(); } catch (e) {} io = null; }
    redisInstalled = false;
    pgAdapterInstalled = false;
    if (presence) { try { Promise.resolve(presence.stop()).catch(() => {}); } catch (e) {} }
    const h = redisHandle; redisHandle = null;
    if (h) { h.close().catch(() => {}); }
  }

  return { attach, close, toUser, toUsers, isOnline, isOnlineShared, onlineSharedAmong, kickSession, iceConfig: () => iceConfigFor(env), activeCalls, get io() { return io; } };
}

module.exports = { createRealtime, iceConfigFor, loadRedisDeps, setupRedisAdapter, loadPgAdapterDeps };
