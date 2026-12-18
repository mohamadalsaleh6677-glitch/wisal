'use strict';
// S2 — shared coordination for multi-instance deployments, using only the existing PostgreSQL
// dependency (`pg`). No new packages, no Redis client.
//
// Two capabilities:
//   1. A shared fixed-window rate-limit store (express-rate-limit compatible) so limits apply
//      across instances instead of per process.
//   2. A leader lock (TTL lease) so only one instance runs self-heal ticks and retention jobs.
//
// Configuration:
//   SHARED_STATE_DRIVER=memory|pg   (default: memory → previous behaviour, nothing shared)
//   SHARED_STATE_PREFIX=<text>      (default: socia → key namespace)
//   INSTANCE_ID=<text>              (default: hostname:pid:random)
//
// Safety: if the shared store is missing or fails at runtime, both helpers fall back to local
// behaviour (in-process rate-limit counter, this instance may act as leader) and never throw
// into startup or request handling. That keeps the current single-instance behaviour intact.

const os = require('os');
const crypto = require('crypto');

function createPgAdapter({ pool }) {
  return {
    async incrementRateLimit(key, windowMs) {
      const ms = Math.max(1000, Math.floor(Number(windowMs) || 60000));
      const r = await pool.query(
        `INSERT INTO shared_rate_limits(bucket_key, window_start, hits, reset_at)
         VALUES ($1,
                 to_timestamp(floor(extract(epoch FROM now()) * 1000 / $2) * $2 / 1000),
                 1,
                 to_timestamp((floor(extract(epoch FROM now()) * 1000 / $2) + 1) * $2 / 1000))
         ON CONFLICT (bucket_key, window_start) DO UPDATE SET hits = shared_rate_limits.hits + 1
         RETURNING hits, reset_at`, [key, ms]);
      if (Math.random() < 0.01) {
        pool.query("DELETE FROM shared_rate_limits WHERE reset_at < now() - interval '10 minutes'").catch(() => {});
      }
      return { totalHits: Number(r.rows[0].hits), resetTime: new Date(r.rows[0].reset_at) };
    },
    async decrementRateLimit(key, windowMs) {
      const ms = Math.max(1000, Math.floor(Number(windowMs) || 60000));
      await pool.query(
        `UPDATE shared_rate_limits SET hits = GREATEST(hits - 1, 0)
         WHERE bucket_key=$1 AND window_start = to_timestamp(floor(extract(epoch FROM now()) * 1000 / $2) * $2 / 1000)`, [key, ms]);
    },
    async resetRateLimit(key) {
      await pool.query('DELETE FROM shared_rate_limits WHERE bucket_key=$1', [key]);
    },
    async tryAcquireLeader(name, owner, ttlMs) {
      const ms = Math.max(1000, Math.floor(Number(ttlMs) || 30000));
      const r = await pool.query(
        `INSERT INTO leader_locks(name, owner, expires_at, updated_at)
         VALUES ($1, $2, now() + ($3::double precision * interval '1 millisecond'), now())
         ON CONFLICT (name) DO UPDATE
           SET owner = EXCLUDED.owner, expires_at = EXCLUDED.expires_at, updated_at = now()
         WHERE leader_locks.owner = EXCLUDED.owner OR leader_locks.expires_at <= now()
         RETURNING owner`, [name, owner, ms]);
      return !!(r.rows[0] && r.rows[0].owner === owner);
    },
    async releaseLeader(name, owner) {
      await pool.query('DELETE FROM leader_locks WHERE name=$1 AND owner=$2', [name, owner]);
    },
  };
}

// In-process fixed-window counter used when the shared adapter is disabled or fails.
function createLocalCounter({ now = () => Date.now() } = {}) {
  const buckets = new Map(); // key -> { hits, resetAt }
  let lastSweep = 0;
  function sweep(t) {
    if (t - lastSweep < 60000) return;
    lastSweep = t;
    for (const [k, v] of buckets) if (v.resetAt <= t) buckets.delete(k);
  }
  function bucket(key, windowMs, t) {
    const ms = Math.max(1000, Math.floor(Number(windowMs) || 60000));
    const aligned = Math.floor(t / ms) * ms;
    const cur = buckets.get(key);
    if (cur && cur.resetAt > t && cur.resetAt === aligned + ms) return cur;
    const next = { hits: 0, resetAt: aligned + ms };
    buckets.set(key, next);
    return next;
  }
  return {
    increment(key, windowMs) {
      const t = now(); sweep(t);
      const b = bucket(key, windowMs, t); b.hits++;
      return { totalHits: b.hits, resetTime: new Date(b.resetAt) };
    },
    decrement(key, windowMs) {
      const t = now();
      const b = buckets.get(key);
      if (b && b.resetAt > t) b.hits = Math.max(0, b.hits - 1);
    },
    resetKey(key) { buckets.delete(key); },
    size() { return buckets.size; },
  };
}

// express-rate-limit store. `adapter` may be null → pure local counter. On any adapter error we
// fall back to the local counter for that call so requests are still limited and never fail.
function createRateLimitStore({ adapter = null, name, windowMs, prefix = 'socia', log = console, now } = {}) {
  const local = createLocalCounter({ now });
  let effectiveWindowMs = Math.max(1000, Math.floor(Number(windowMs) || 60000));
  const fullKey = key => `${prefix}:${name}:${key}`;
  let warned = false;
  const warnOnce = e => {
    if (warned) return; warned = true;
    try { log && log.warn && log.warn('[coordination] shared rate-limit store unavailable, using local fallback:', e && e.message ? e.message : String(e)); } catch (_) {}
  };
  return {
    // Lets express-rate-limit track per-request double counts per store instance (each limiter has
    // its own store with its own name prefix, so this does not make the counters process-local).
    localKeys: true,
    init(options) {
      if (options && Number(options.windowMs) > 0) effectiveWindowMs = Math.max(1000, Math.floor(Number(options.windowMs)));
    },
    async increment(key) {
      const k = fullKey(key);
      if (adapter) {
        try { return await adapter.incrementRateLimit(k, effectiveWindowMs); } catch (e) { warnOnce(e); }
      }
      return local.increment(k, effectiveWindowMs);
    },
    async decrement(key) {
      const k = fullKey(key);
      local.decrement(k, effectiveWindowMs);
      if (adapter) { try { await adapter.decrementRateLimit(k, effectiveWindowMs); } catch (e) { warnOnce(e); } }
    },
    async resetKey(key) {
      const k = fullKey(key);
      local.resetKey(k);
      if (adapter) { try { await adapter.resetRateLimit(k); } catch (e) { warnOnce(e); } }
    },
  };
}

// Leader election: acquire/renew a TTL lease under `name`. Only the owner of the live lease gets
// true. Without an adapter (memory mode) this instance is always leader, matching single-instance
// behaviour. If the adapter throws, we fall back to local behaviour (true) and remember the last
// error, so a database outage never stops self-heal from observing/alerting.
function createLeaderElector({ adapter = null, name, owner, ttlMs = 30000, log = console } = {}) {
  let leader = !adapter;
  let lastError = null;
  let lastAcquiredAt = null;
  let fallbacks = 0;
  let warned = false;
  return {
    name,
    async tryAcquire() {
      if (!adapter) { leader = true; return true; }
      try {
        const wasLeader = leader;
        leader = await adapter.tryAcquireLeader(name, owner, ttlMs);
        lastError = null;
        if (leader) lastAcquiredAt = new Date().toISOString();
        if (leader !== wasLeader && log && log.log) {
          try { log.log(`[coordination] leader ${leader ? 'acquired' : 'lost'} name=${name} owner=${owner}`); } catch (_) {}
        }
        return leader;
      } catch (e) {
        fallbacks++;
        lastError = e && e.message ? e.message : String(e);
        if (!warned) { warned = true; try { log && log.warn && log.warn('[coordination] leader lock unavailable, falling back to local:', lastError); } catch (_) {} }
        leader = true;
        return true;
      }
    },
    async release() {
      if (!adapter) return true;
      try { await adapter.releaseLeader(name, owner); leader = false; return true; } catch (e) { lastError = e && e.message ? e.message : String(e); return false; }
    },
    isLeader() { return leader; },
    state() { return { name, owner, ttl_ms: ttlMs, is_leader: leader, shared: !!adapter, fallbacks, last_error: lastError, last_acquired_at: lastAcquiredAt }; },
  };
}


// --- Wave1: shared presence store (PostgreSQL, TTL-based) --------------------------------
// One row per live socket per instance. A connection writes its row before the socket is
// announced as ready; a disconnect deletes it; a periodic heartbeat refreshes rows of this
// instance so rows left behind by a crashed process expire after `ttlMs`. Other instances see
// the same rows, so "online" is correct across instances without sticky sessions.
function createPresenceStore({ pool, instanceId, ttlMs = 30000, heartbeatMs = 10000, log = console } = {}) {
  const instance = String(instanceId || 'unknown').slice(0, 120);
  const ttl = Math.max(1000, Math.floor(Number(ttlMs) || 30000));
  const hbMs = Math.max(250, Math.min(Math.floor(Number(heartbeatMs) || 10000), Math.floor(ttl / 2)));
  let timer = null;
  let warned = false;
  const warnOnce = e => {
    if (warned) return; warned = true;
    try { log && log.warn && log.warn('[coordination] shared presence unavailable, falling back to local:', e && e.message ? e.message : String(e)); } catch (_) {}
  };
  async function heartbeat() {
    try { await pool.query('UPDATE shared_presence SET last_seen_at=now() WHERE instance_id=$1', [instance]); }
    catch (e) { warnOnce(e); }
  }
  function start() {
    if (timer) return;
    heartbeat();
    timer = setInterval(heartbeat, hbMs);
    if (timer.unref) timer.unref();
  }
  async function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    try { await pool.query('DELETE FROM shared_presence WHERE instance_id=$1', [instance]); } catch (e) {}
  }
  return {
    instanceId: instance, ttlMs: ttl, heartbeatMs: hbMs, start, stop, heartbeat,
    async connect(userId, socketId) {
      await pool.query(
        `INSERT INTO shared_presence(instance_id, socket_id, user_id, last_seen_at)
         VALUES($1,$2,$3,now())
         ON CONFLICT (instance_id, socket_id) DO UPDATE SET user_id=EXCLUDED.user_id, last_seen_at=now()`,
        [instance, String(socketId).slice(0, 120), Number(userId)]);
    },
    async disconnect(socketId) {
      await pool.query('DELETE FROM shared_presence WHERE instance_id=$1 AND socket_id=$2', [instance, String(socketId).slice(0, 120)]);
    },
    async isOnline(userId) {
      try {
        const r = await pool.query(
          `SELECT 1 FROM shared_presence
           WHERE user_id=$1 AND last_seen_at > now() - ($2::double precision * interval '1 millisecond') LIMIT 1`,
          [Number(userId), ttl]);
        return r.rows.length > 0;
      } catch (e) { warnOnce(e); throw e; }
    },
    // Batch presence check: one round-trip for a whole recipient list (group fan-out). Returns a Set of numeric ids.
    async onlineAmong(userIds) {
      const ids = Array.from(new Set((userIds || []).map(Number).filter(Number.isFinite)));
      if (!ids.length) return new Set();
      try {
        const r = await pool.query(
          `SELECT DISTINCT user_id FROM shared_presence
           WHERE user_id = ANY($1::int[]) AND last_seen_at > now() - ($2::double precision * interval '1 millisecond')`,
          [ids, ttl]);
        return new Set(r.rows.map(x => Number(x.user_id)));
      } catch (e) { warnOnce(e); throw e; }
    },
    async onlineUsers() {
      const r = await pool.query(
        `SELECT count(DISTINCT user_id)::int AS n FROM shared_presence
         WHERE last_seen_at > now() - ($1::double precision * interval '1 millisecond')`, [ttl]);
      return r.rows[0] ? r.rows[0].n : 0;
    },
    async cleanup() {
      await pool.query(
        `DELETE FROM shared_presence WHERE last_seen_at < now() - ($1::double precision * interval '1 millisecond')`, [ttl]);
    },
  };
}

function createCoordination({ pool, env = {}, log = console, adapterOverride = null } = {}) {
  const rawDriver = String(env.SHARED_STATE_DRIVER || 'memory').trim().toLowerCase();
  const driver = rawDriver === 'pg' || rawDriver === 'postgres' ? 'pg' : 'memory';
  const prefix = String(env.SHARED_STATE_PREFIX || 'socia').trim() || 'socia';
  const instanceId = String(env.INSTANCE_ID || '').trim() ||
    `${os.hostname()}:${process.pid}:${crypto.randomBytes(3).toString('hex')}`;
  const adapter = adapterOverride || (driver === 'pg' && pool ? createPgAdapter({ pool }) : null);
  const shared = !!adapter;
  const presence = (shared && pool && !adapterOverride)
    ? createPresenceStore({
        pool, instanceId, log,
        ttlMs: Number(env.PRESENCE_TTL_MS) || 30000,
        heartbeatMs: Number(env.PRESENCE_HEARTBEAT_MS) || 10000,
      })
    : null;
  return {
    driver: shared ? 'pg' : 'memory',
    shared,
    prefix,
    instanceId,
    // Shared presence (pg driver only). null in memory mode -> realtime uses its local map.
    presence,
    // Returns undefined in memory mode so express-rate-limit keeps its built-in MemoryStore
    // (identical behaviour to before S2). With a shared adapter it returns a namespaced store.
    rateLimitStore(name, windowMs) {
      if (!shared) return undefined;
      return createRateLimitStore({ adapter, name, windowMs, prefix, log });
    },
    leader(name, { ttlMs = 30000 } = {}) {
      if (!shared) return null;
      return createLeaderElector({ adapter, name, owner: instanceId, ttlMs, log });
    },
  };
}

module.exports = {
  createCoordination, createPgAdapter, createRateLimitStore, createLeaderElector, createLocalCounter, createPresenceStore,
};
