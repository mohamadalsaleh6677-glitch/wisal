'use strict';
// Wave3 local root-cause harness (free, local, synthetic data only).
// Starts ONE real app instance in-process against a disposable local database, wraps pg's
// Client.query to count every SQL statement the app issues, and measures per operation:
//   statements by fingerprint, rows inserted into notifications/shared_rate_limits, WAL
//   records/bytes (pg_stat_wal), xact_commit delta, and wall time of the HTTP request.
//
//   DATABASE_URL=... JWT_SECRET=... node scripts/load/rootcause.js \
//     --users-file /tmp/socia-wave1/load-users.json --out /tmp/socia-wave1/rc/before.json
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
const USERS_FILE = arg('users-file', '/tmp/socia-wave1/load-users.json');
const OUT = arg('out', '/tmp/socia-wave1/rc/rootcause.json');
const LABEL = arg('label', 'run');
const RUN_DIR = process.env.RUN_DIR || '/tmp/socia-wave1';

if (!process.env.DATABASE_URL || !process.env.JWT_SECRET) { console.error('DATABASE_URL and JWT_SECRET are required'); process.exit(2); }
if (!/wave1|bench|load|test|local/i.test(process.env.DATABASE_URL)) { console.error('refusing non-disposable database'); process.exit(2); }

Object.assign(process.env, {
  NODE_ENV: 'development', PORT: '0',
  INSTANCE_ID: 'wave1-rc', DB_APP_NAME: 'socia-rc',
  DB_POOL_MAX: '20', DB_POOL_MIN: '2', DB_STATEMENT_TIMEOUT_MS: '5000',
  SHARED_STATE_DRIVER: 'pg', SHARED_STATE_PREFIX: process.env.SHARED_STATE_PREFIX || 'socia_wave1',
  SOCKET_ADAPTER: 'postgres', SOCKET_TRANSPORTS: 'websocket',
  PRESENCE_TTL_MS: '30000', PRESENCE_HEARTBEAT_MS: '10000',
  SELFHEAL_INTERVAL_MS: '600000', SELFHEAL_LEADER_TTL_MS: '600000', RETENTION_ENABLED: 'false',
  TRUST_PROXY: '1', APP_ORIGINS: 'http://127.0.0.1:3100',
  STORAGE_DRIVER: 'db', UPLOAD_DIR: path.join(RUN_DIR, 'rc', 'uploads'), BACKUP_DIR: path.join(RUN_DIR, 'rc', 'backups'),
});

const pg = require('pg');
const { createApp } = require('../../src/server');

// ---- SQL statement counter (wraps every Client.query, which covers pool.query too) ----
let counting = false;
const counts = new Map();
const origQuery = pg.Client.prototype.query;
pg.Client.prototype.query = function patched(...a) {
  if (counting) {
    const first = a[0];
    const text = typeof first === 'string' ? first : (first && (first.text || '')) || '';
    const fp = String(text).replace(/\s+/g, ' ').trim().slice(0, 120);
    if (fp) counts.set(fp, (counts.get(fp) || 0) + 1);
  }
  return origQuery.apply(this, a);
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')).users;

async function main() {
  const ctx = await createApp(process.env);
  const server = http.createServer(ctx.app);
  ctx.realtime.attach(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  // Monitor connection on its own client; counting is off while its queries run.
  const mon = new pg.Client({ connectionString: process.env.DATABASE_URL, options: '-c application_name=wave1-rc-mon' });
  await mon.connect();
  const q1 = async (sql, params) => (await mon.query(sql, params)).rows;

  const snap = async () => {
    const w = (await q1('SELECT wal_records::bigint AS wr, wal_bytes::bigint AS wb, wal_fpi::bigint AS wf FROM pg_stat_wal'))[0];
    const d = (await q1("SELECT xact_commit::bigint AS xc, xact_rollback::bigint AS xr, blks_hit::bigint AS bh, blks_read::bigint AS br FROM pg_stat_database WHERE datname=current_database()"))[0];
    const t = (await q1(`SELECT relname, n_tup_ins::bigint AS ins, n_tup_upd::bigint AS upd, n_tup_hot_upd::bigint AS hot, n_tup_del::bigint AS del
                           FROM pg_stat_user_tables WHERE relname IN ('notifications','shared_rate_limits','shared_presence','messages','socket_io_attachments','user_sessions','chat_group_members','leader_locks')`));
    return { wr: Number(w.wr), wb: Number(w.wb), wf: Number(w.wf), xc: Number(d.xc), xr: Number(d.xr), bh: Number(d.bh), br: Number(d.br), tables: Object.fromEntries(t.map(r => [r.relname, { ins: Number(r.ins), upd: Number(r.upd), hot: Number(r.hot), del: Number(r.del) }])) };
  };

  async function call(method, p, user, body) {
    const t0 = process.hrtime.bigint();
    const res = await fetch(base + p, {
      method, headers: { Authorization: 'Bearer ' + user.token, 'X-Forwarded-For': user.ip, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    return { status: res.status, ms: Math.round(ms * 100) / 100, bytes: text.length, body: text.slice(0, 160) };
  }

  const u = users[0];
  const gid = u.groupId;
  const scenarios = [
    { name: 'feed', method: 'GET', path: '/api/posts?limit=20', user: u },
    { name: 'profile', method: 'GET', path: '/api/users/' + users[1].username, user: u },
    { name: 'messages_read', method: 'GET', path: '/api/messages?with=' + u.peerId, user: u },
    { name: 'threads', method: 'GET', path: '/api/messages/threads', user: u },
    { name: 'notifications_list', method: 'GET', path: '/api/notifications', user: u },
    { name: 'groups_read', method: 'GET', path: '/api/groups/' + gid + '/messages', user: u },
    { name: 'dm_send', method: 'POST', path: '/api/messages', user: u, body: () => ({ to_id: u.peerId, body: 'rc dm ' + Date.now() + ' ' + Math.random().toString(36).slice(2, 8) }) },
    { name: 'group_send', method: 'POST', path: '/api/groups/' + gid + '/messages', user: u, body: () => ({ body: 'rc gm ' + Date.now() + ' ' + Math.random().toString(36).slice(2, 8) }) },
    { name: 'login', method: 'POST', path: '/api/auth/login', user: { token: '', ip: '10.250.0.1' }, body: () => ({ username: users[5].username, password: 'loadtest-pass-123' }) },
  ];

  const out = { label: LABEL, started_at: new Date().toISOString(), node: process.version, pg: (await q1('SHOW server_version'))[0].server_version, db: process.env.DATABASE_URL.replace(/:[^:@/]+@/, ':***@'), group_id: gid, scenarios: {} };
  const members = (await q1("SELECT count(*)::int AS n FROM chat_group_members WHERE group_id=$1", [gid]))[0].n;
  out.group_members = members;
  out.group_indexes = (await q1("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE tablename IN ('notifications','shared_rate_limits','shared_presence','messages','socket_io_attachments','chat_group_members') ORDER BY tablename, indexname")).rows;

  for (const sc of scenarios) {
    const warm = await call(sc.method, sc.path, sc.user, sc.body ? sc.body() : undefined);
    await sleep(1300);
    const before = await snap();
    counts.clear(); counting = true;
    const res = await call(sc.method, sc.path, sc.user, sc.body ? sc.body() : undefined);
    // fire-and-forget emits (pg_notify through the shared pool) may still be draining when the
    // HTTP response arrives; let them finish so every statement is attributed to this operation.
    await sleep(400);
    counting = false;
    await sleep(1300);
    const after = await snap();
    const stmts = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([sql, n]) => ({ n, sql }));
    const tdelta = {};
    for (const k of Object.keys(after.tables)) {
      const a = after.tables[k], b = before.tables[k];
      const d = { ins: a.ins - b.ins, upd: a.upd - b.upd, hot: a.hot - b.hot, del: a.del - b.del };
      if (Object.values(d).some(v => v !== 0)) tdelta[k] = d;
    }
    out.scenarios[sc.name] = {
      warm_status: warm.status, status: res.status, ms: res.ms, warm_ms: warm.ms, response_bytes: res.bytes,
      statements_total: stmts.reduce((s, x) => s + x.n, 0), statements: stmts,
      wal: { records: after.wr - before.wr, bytes: after.wb - before.wb, fpi: after.wf - before.wf },
      xact_commit: after.xc - before.xc, xact_rollback: after.xr - before.xr,
      block_access: { hit: after.bh - before.bh, read: after.br - before.br },
      table_deltas: tdelta, body_preview: res.status >= 400 ? res.body : undefined,
    };
    const o = out.scenarios[sc.name];
    console.log(`${sc.name.padEnd(18)} status=${res.status} ${String(res.ms).padStart(8)}ms stmts=${String(o.statements_total).padStart(3)} wal_rec=${String(o.wal.records).padStart(4)} wal_bytes=${String(o.wal.bytes).padStart(7)} xact=${o.xact_commit}`);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log('ROOTCAUSE_DONE ' + OUT);
  await mon.end().catch(() => {});
  try { ctx.realtime.close(); } catch (e) {}
  try { ctx.coordination.presence && ctx.coordination.presence.stop && await ctx.coordination.presence.stop(); } catch (e) {}
  try { await ctx.pool.end(); } catch (e) {}
  server.close();
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });
