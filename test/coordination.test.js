'use strict';
// S2 unit tests with fake adapters (no external services) + optional PostgreSQL adapter checks
// against the local test DATABASE_URL. No network, no Redis.
const test = require('node:test');
const assert = require('node:assert');
const { Pool } = require('pg');
const {
  createCoordination, createPgAdapter, createRateLimitStore, createLeaderElector, createLocalCounter,
} = require('../src/coordination');

// Minimal in-memory "shared" adapter simulating another process's store.
function fakeShared(clock) {
  const counters = new Map();
  const locks = new Map();
  const now = clock || (() => Date.now());
  return {
    counters, locks,
    async incrementRateLimit(key, windowMs) {
      const t = now();
      const b = Math.floor(t / windowMs) * windowMs;
      const k = key + '|' + b;
      const hits = (counters.get(k) || 0) + 1;
      counters.set(k, hits);
      return { totalHits: hits, resetTime: new Date(b + windowMs) };
    },
    async decrementRateLimit(key, windowMs) {
      const t = now(); const b = Math.floor(t / windowMs) * windowMs; const k = key + '|' + b;
      counters.set(k, Math.max(0, (counters.get(k) || 0) - 1));
    },
    async resetRateLimit(key) { for (const k of counters.keys()) if (k.startsWith(key + '|')) counters.delete(k); },
    async tryAcquireLeader(name, owner, ttlMs) {
      const t = now();
      const cur = locks.get(name);
      if (!cur || cur.owner === owner || cur.expiresAt <= t) {
        locks.set(name, { owner, expiresAt: t + ttlMs });
        return true;
      }
      return false;
    },
    async releaseLeader(name, owner) {
      const cur = locks.get(name);
      if (cur && cur.owner === owner) locks.delete(name);
      return true;
    },
  };
}

test('S2 shared rate-limit store counts across two instances and decrements/resets', async () => {
  const adapter = fakeShared();
  const a = createRateLimitStore({ adapter, name: 'api', windowMs: 60000, log: { warn() {} } });
  const b = createRateLimitStore({ adapter, name: 'api', windowMs: 60000, log: { warn() {} } });
  const other = createRateLimitStore({ adapter, name: 'login', windowMs: 60000, log: { warn() {} } });
  assert.equal((await a.increment('1.2.3.4')).totalHits, 1);
  assert.equal((await b.increment('1.2.3.4')).totalHits, 2, 'second instance sees the shared count');
  assert.equal((await a.increment('1.2.3.4')).totalHits, 3);
  assert.equal((await other.increment('1.2.3.4')).totalHits, 1, 'limiters have separate namespaces');
  await b.decrement('1.2.3.4');
  assert.equal((await a.increment('1.2.3.4')).totalHits, 3);
  await a.resetKey('1.2.3.4');
  assert.equal((await b.increment('1.2.3.4')).totalHits, 1);
});

test('S2 leader election: one winner, renewal by owner, release and expiry handover', async () => {
  let t = 1_000_000;
  const adapter = fakeShared(() => t);
  const e1 = createLeaderElector({ adapter, name: 'selfheal', owner: 'inst-1', ttlMs: 30000, log: { warn() {} } });
  const e2 = createLeaderElector({ adapter, name: 'selfheal', owner: 'inst-2', ttlMs: 30000, log: { warn() {} } });
  assert.equal(await e1.tryAcquire(), true);
  assert.equal(await e2.tryAcquire(), false, 'second instance must not become leader while lease is live');
  assert.equal(e2.isLeader(), false);
  t += 10000;
  assert.equal(await e1.tryAcquire(), true, 'owner renews its own lease');
  t += 25000; // 35s since first acquire, 25s since renewal → still inside 30s TTL
  assert.equal(await e2.tryAcquire(), false);
  t += 10000; // 35s since renewal → lease expired
  assert.equal(await e2.tryAcquire(), true, 'expired lease can be taken over');
  assert.equal(await e1.tryAcquire(), false);
  await e2.release();
  assert.equal(await e1.tryAcquire(), true, 'released lease is immediately available');
  const concurrentFake = fakeShared();
  const f1 = createLeaderElector({ adapter: concurrentFake, name: 'retention', owner: 'a', ttlMs: 60000, log: { warn() {} } });
  const f2 = createLeaderElector({ adapter: concurrentFake, name: 'retention', owner: 'b', ttlMs: 60000, log: { warn() {} } });
  const res = await Promise.all([f1.tryAcquire(), f2.tryAcquire()]);
  assert.equal(res.filter(Boolean).length, 1, 'exactly one leader under race');
});

test('S2 local fallback when shared store fails: rate limit still counts, leader defaults to local', async () => {
  const broken = {
    async incrementRateLimit() { throw new Error('db down'); },
    async decrementRateLimit() { throw new Error('db down'); },
    async resetRateLimit() { throw new Error('db down'); },
    async tryAcquireLeader() { throw new Error('db down'); },
    async releaseLeader() { throw new Error('db down'); },
  };
  const warns = [];
  const log = { warn: (...a) => warns.push(a.join(' ')) };
  const s1 = createRateLimitStore({ adapter: broken, name: 'api', windowMs: 60000, log });
  const r1 = await s1.increment('9.9.9.9');
  const r2 = await s1.increment('9.9.9.9');
  assert.equal(r1.totalHits, 1); assert.equal(r2.totalHits, 2);
  assert.ok(r2.resetTime instanceof Date && r2.resetTime.getTime() > Date.now() - 1000);
  assert.equal(warns.length, 1, 'fallback warning logged once');
  const leader = createLeaderElector({ adapter: broken, name: 'selfheal', owner: 'x', ttlMs: 30000, log });
  assert.equal(await leader.tryAcquire(), true, 'falls back to local leadership instead of throwing');
  assert.ok(leader.state().fallbacks >= 1);
  assert.equal(leader.state().is_leader, true);
});

test('S2 disabled by default: memory mode returns no shared store and no leader (previous behaviour)', () => {
  const c = createCoordination({ pool: null, env: {}, log: { warn() {} } });
  assert.equal(c.driver, 'memory');
  assert.equal(c.shared, false);
  assert.equal(c.rateLimitStore('api', 60000), undefined);
  assert.equal(c.leader('selfheal'), null);
  const local = createLocalCounter({ now: () => 120000 });
  assert.equal(local.increment('k', 60000).totalHits, 1);
  assert.equal(local.increment('k', 60000).totalHits, 2);
  local.decrement('k', 60000);
  assert.equal(local.increment('k', 60000).totalHits, 2);
});

test('S2 express-rate-limit uses the shared store end-to-end (limit enforced across instances)', async () => {
  const express = require('express');
  const { rateLimit } = require('express-rate-limit');
  const http = require('http');
  const adapter = fakeShared();
  const mk = (name) => express().use('/x', rateLimit({
    windowMs: 60000, limit: 3, standardHeaders: 'draft-7', legacyHeaders: false,
    store: createRateLimitStore({ adapter, name, windowMs: 60000, log: { warn() {} } }),
    handler: (_req, res) => res.status(429).json({ error: 'too_many_requests' }),
  })).use('/x', (_req, res) => res.json({ ok: true }));
  const a = mk('api').listen(0, '127.0.0.1'); const b = mk('api').listen(0, '127.0.0.1');
  await Promise.all([new Promise(r => a.once('listening', r)), new Promise(r => b.once('listening', r))]);
  const hit = port => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/x' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
  try {
    const codes = [];
    codes.push(await hit(a.address().port));
    codes.push(await hit(b.address().port));
    codes.push(await hit(a.address().port));
    codes.push(await hit(b.address().port)); // 4th across both instances → 429
    assert.deepEqual(codes, [200, 200, 200, 429]);
  } finally { a.close(); b.close(); }
});

test('S2 self-heal tick only runs on the leader instance', async () => {
  const { createSelfHeal } = require('../src/selfheal');
  const mkPool = () => ({ query: async () => ({ rows: [{ n: 0, conns: 0, size_mb: 0, outbox: 0 }] }) });
  let allow = false;
  const leader = { tryAcquire: async () => allow, release: async () => true };
  const sh = createSelfHeal({ pool: mkPool(), env: { SELFHEAL_INTERVAL_MS: '60000' }, log: { warn() {}, log() {} }, leader });
  sh.state.lastMetrics = null;
  const skipped = await sh.monitorOnce();
  assert.equal(skipped, null);
  assert.equal(sh.state.skippedTicks, 1);
  assert.equal(sh.state.ticks, 0);
  allow = true;
  const ran = await sh.monitorOnce();
  assert.ok(ran && ran.db_ok === true);
  assert.equal(sh.state.ticks, 1);
  assert.equal(sh.state.isLeader, true);
  sh.stop();
});

test('S2 PostgreSQL adapter: shared counter + single leader under concurrent acquire (local DB)', async t => {
  if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL not set');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    await pool.query(require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'schema.sql'), 'utf8'));
    await pool.query('DELETE FROM leader_locks WHERE name=$1', ['test:s2-leader']);
    const adapter = createPgAdapter({ pool });
    const a = createRateLimitStore({ adapter, name: 'test_rl_' + process.pid, windowMs: 60000, log: { warn() {} } });
    const b = createRateLimitStore({ adapter, name: 'test_rl_' + process.pid, windowMs: 60000, log: { warn() {} } });
    assert.equal((await a.increment('ip-1')).totalHits, 1);
    assert.equal((await b.increment('ip-1')).totalHits, 2);
    await a.resetKey('ip-1');
    await pool.query('DELETE FROM leader_locks WHERE name=$1', ['test:s2-leader']);
    const electors = ['o1', 'o2', 'o3', 'o4'].map(owner => createLeaderElector({ adapter, name: 'test:s2-leader', owner, ttlMs: 1000, log: { warn() {} } }));
    const got = await Promise.all(electors.map(e => e.tryAcquire()));
    assert.equal(got.filter(Boolean).length, 1, 'exactly one concurrent PostgreSQL leader');
    const winner = electors[got.indexOf(true)];
    assert.equal(await winner.tryAcquire(), true, 'winner renews its lease');
    const loser = electors[got.indexOf(false)];
    assert.equal(await loser.tryAcquire(), false);
    await new Promise(r => setTimeout(r, 1150));
    assert.equal(await loser.tryAcquire(), true, 'lease expires and can be taken over');
    assert.equal(await winner.tryAcquire(), false);
    await loser.release();
    assert.equal(await winner.tryAcquire(), true, 'released lease is reusable');
    await winner.release();
  } finally {
    await pool.query('DELETE FROM leader_locks WHERE name=$1', ['test:s2-leader']).catch(() => {});
    await pool.end();
  }
});

test('S2 two app instances with SHARED_STATE_DRIVER=pg enforce one shared rate limit and boot cleanly (local DB)', async t => {
  if (!process.env.DATABASE_URL) return t.skip('DATABASE_URL not set');
  const fs = require('fs'); const os = require('os'); const path = require('path'); const http = require('http');
  const { createApp } = require('../src/server');
  const env = {
    DATABASE_URL: process.env.DATABASE_URL, JWT_SECRET: 's2-test-secret-' + Date.now(), STORAGE_DRIVER: 'db',
    TRUST_PROXY: '0', NODE_ENV: 'test', SHARED_STATE_DRIVER: 'pg', SHARED_STATE_PREFIX: 's2test' + process.pid,
    RATE_LIMIT_PUBLIC: '2', RATE_LIMIT_PUBLIC_WINDOW_MS: '60000', RATE_LIMIT_API: '100000',
    SELFHEAL_INTERVAL_MS: '60000', RETENTION_ENABLED: 'false',
    UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-s2-')),
  };
  const c1 = await createApp({ ...env, INSTANCE_ID: 'inst-A' });
  const c2 = await createApp({ ...env, INSTANCE_ID: 'inst-B' });
  assert.equal(c1.coordination.shared, true); assert.equal(c2.coordination.shared, true);
  const s1 = await new Promise(r => { const s = c1.app.listen(0, '127.0.0.1', () => r(s)); });
  const s2 = await new Promise(r => { const s = c2.app.listen(0, '127.0.0.1', () => r(s)); });
  const get = port => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/users/s2_nonexistent_' + Date.now() }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
  try {
    const codes = [await get(s1.address().port), await get(s2.address().port), await get(s1.address().port)];
    assert.deepEqual(codes, [404, 404, 429], 'third request across instances is limited by the shared counter');
    const row = (await c1.pool.query("SELECT hits FROM shared_rate_limits WHERE bucket_key LIKE $1 ORDER BY window_start DESC LIMIT 1", ['s2test' + process.pid + ':public:%'])).rows[0];
    assert.ok(row && row.hits >= 3, 'shared counter persisted in PostgreSQL');
  } finally {
    await new Promise(r => s1.close(r)); await new Promise(r => s2.close(r));
    await c1.pool.query('DELETE FROM shared_rate_limits WHERE bucket_key LIKE $1', ['s2test' + process.pid + ':%']).catch(() => {});
    await c1.pool.query('DELETE FROM leader_locks WHERE owner IN ($1,$2)', ['inst-A', 'inst-B']).catch(() => {});
    await c1.pool.end(); await c2.pool.end();
  }
});
