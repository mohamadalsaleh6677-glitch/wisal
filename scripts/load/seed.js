'use strict';
// Wave1 local load generator — synthetic data seeder.
// Creates a fresh schema in a DISPOSABLE local database, then seeds synthetic users, valid
// server-side sessions (JWT + user_sessions rows signed with JWT_SECRET), posts, follows,
// DM messages, groups and group messages. No real accounts and no external services.
//
//   DATABASE_URL=... JWT_SECRET=... node scripts/load/seed.js --users 5200 --out /tmp/socia-wave1/load-users.json
//
// Users are synthetic: the password hash is a single bcrypt hash of a random throwaway string and
// is never used by the load generator (sessions are pre-issued, like a user who already logged in).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const args = process.argv.slice(2);
const arg = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt; };
const DB_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
if (!DB_URL || !JWT_SECRET) { console.error('DATABASE_URL and JWT_SECRET are required'); process.exit(2); }
if (!/wave1|bench|load|test|local/i.test(DB_URL)) {
  console.error('Refusing to reset a database whose name does not look disposable (wave1/bench/load/test/local).');
  process.exit(2);
}
const N_USERS = Math.max(10, Number(arg('users', 5200)));
const N_POSTS = Math.max(0, Number(arg('posts', 6000)));
const N_GROUPS = Math.max(1, Number(arg('groups', 40)));
const GROUP_SIZE = Math.min(50, Math.max(2, Number(arg('group-size', 25))));
const OUT = arg('out', '/tmp/socia-wave1/load-users.json');
const SCHEMA = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'schema.sql'), 'utf8');
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = n => crypto.randomInt(0, n);

async function main() {
  const t0 = Date.now();
  const pool = new Pool({ connectionString: DB_URL, max: 4 });
  try {
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await pool.query(SCHEMA);
    // One known synthetic password shared by all load accounts (cost 4 keeps the login scenario fast).
    const SYNTH_PASSWORD = 'loadtest-pass-123';
    const hash = bcrypt.hashSync(SYNTH_PASSWORD, 4);

    // ---- users ----
    const users = [];
    for (let i = 0; i < N_USERS; i++) users.push({ idx: i, username: 'ltu' + String(i + 1).padStart(5, '0') });
    for (let start = 0; start < users.length; start += 500) {
      const chunk = users.slice(start, start + 500);
      const vals = [], params = [];
      chunk.forEach((u, j) => {
        vals.push(`($${j * 3 + 1},$${j * 3 + 2},$${j * 3 + 3})`);
        params.push(u.username, 'Load ' + u.username, hash);
      });
      const r = await pool.query(
        `INSERT INTO users(username, display_name, password_hash) VALUES ${vals.join(',')} RETURNING id, username`, params);
      const byName = new Map(r.rows.map(x => [x.username, x.id]));
      chunk.forEach(u => { u.id = byName.get(u.username); });
    }

    // ---- server-side sessions + JWTs (one per synthetic user) ----
    const expiresAt = new Date(Date.now() + 7 * 24 * 3600 * 1000);
    for (let start = 0; start < users.length; start += 500) {
      const chunk = users.slice(start, start + 500);
      const vals = [], params = [];
      chunk.forEach((u, j) => {
        const sid = crypto.randomBytes(24).toString('hex');
        u.sid = sid;
        vals.push(`($${j * 3 + 1},$${j * 3 + 2},$${j * 3 + 3})`);
        params.push(sha256(sid), u.id, expiresAt.toISOString());
      });
      await pool.query(`INSERT INTO user_sessions(id, user_id, expires_at) VALUES ${vals.join(',')}`, params);
    }
    for (const u of users) {
      const sid = u.sid; delete u.sid;
      u.token = jwt.sign({ id: u.id, username: u.username, tv: 0, sid }, JWT_SECRET, { algorithm: 'HS256', expiresIn: '7d' });
      // synthetic client IP: one distinct 10.x.y.z per virtual user so per-IP rate limits behave
      // like distinct clients instead of collapsing every virtual user into 127.0.0.1.
      u.ip = `10.${(u.idx >> 16) & 255}.${(u.idx >> 8) & 255}.${u.idx & 255}`;
      u.peerId = users[(u.idx + 1) % users.length].id;
      u.groupId = 'lg' + String((u.idx % N_GROUPS) + 1).padStart(4, '0');
    }

    // ---- posts ----
    if (N_POSTS > 0) {
      const authors = Math.min(users.length, Math.max(1, Math.floor(N_USERS * 0.2)));
      for (let start = 0; start < N_POSTS; start += 500) {
        const count = Math.min(500, N_POSTS - start);
        const vals = [], params = [];
        for (let j = 0; j < count; j++) {
          const i = start + j;
          const author = users[rand(authors)];
          const ageH = rand(30 * 24);
          vals.push(`($${params.length + 1},$${params.length + 2},'text',$${params.length + 3},now() - ($${params.length + 4}::text || ' hours')::interval,'approved')`);
          params.push('lp' + String(i).padStart(7, '0'), author.id, 'synthetic load post ' + i + ' #load', String(ageH));
        }
        await pool.query(`INSERT INTO posts(id,user_id,kind,caption,created_at,moderation_status) VALUES ${vals.join(',')}`, params);
      }
    }

    // ---- follows (8 per user, accepted, public accounts) ----
    for (let start = 0; start < users.length; start += 200) {
      const chunk = users.slice(start, start + 200);
      const pairs = [];
      for (const u of chunk) for (let k = 0; k < 8; k++) { let f = users[rand(users.length)].id; if (f === u.id) f = users[(rand(users.length)) % users.length].id; if (f !== u.id) pairs.push([u.id, f]); }
      const flat = [];
      const vals = pairs.map((p, j) => { flat.push(p[0], p[1]); return `($${j * 2 + 1},$${j * 2 + 2},'accepted')`; });
      await pool.query(`INSERT INTO follows(follower_id,following_id,status) VALUES ${vals.join(',')} ON CONFLICT DO NOTHING`, flat);
    }

    // ---- DM messages (3 per user to its peer) ----
    for (let start = 0; start < users.length; start += 200) {
      const chunk = users.slice(start, start + 200);
      const vals = [], params = [];
      for (const u of chunk) {
        for (let k = 0; k < 3; k++) {
          const id = 'lm' + u.idx + '_' + k;
          const ageMin = rand(14 * 24 * 60);
          vals.push(`($${params.length + 1}::text,$${params.length + 2}::int,$${params.length + 3}::int,$${params.length + 4}::text,now() - ($${params.length + 5}::text || ' minutes')::interval)`);
          params.push(id, u.id, u.peerId, 'seed dm ' + k + ' #load', String(ageMin));
        }
      }
      await pool.query(`INSERT INTO messages(id,from_id,to_id,body,created_at) VALUES ${vals.join(',')}`, params);
    }

    // ---- groups + memberships + messages ----
    for (let g = 1; g <= N_GROUPS; g++) {
      const gid = 'lg' + String(g).padStart(4, '0');
      const owner = users[(g - 1) % users.length].id;
      await pool.query('INSERT INTO chat_groups(id,name,owner_id) VALUES($1,$2,$3)', [gid, 'Load group ' + g, owner]);
      // every user assigned to a group is a member (stage sizes above GROUP_SIZE must still be able to read/post)
      const members = users.filter(u => u.groupId === gid);
      if (!members.some(u => u.id === owner)) members[0] = users[(g - 1) % users.length];
      for (const m of members) {
        await pool.query('INSERT INTO chat_group_members(group_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [gid, m.id, m.id === owner ? 'owner' : 'member']);
      }
      const vals = [], params = [];
      for (let k = 0; k < 120; k++) {
        const from = members[rand(members.length)].id;
        vals.push(`($${params.length + 1}::text,$${params.length + 2}::int,NULL::int,$${params.length + 3}::text,$${params.length + 4}::text,now() - ($${params.length + 5}::text || ' minutes')::interval)`);
        params.push('lgm' + g + '_' + k, from, gid, 'seed group ' + g + ' #' + k, String(rand(10 * 24 * 60)));
      }
      await pool.query(`INSERT INTO messages(id,from_id,to_id,group_id,body,created_at) VALUES ${vals.join(',')}`, params);
    }

    await pool.query('ANALYZE');
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    const payload = { generated_at: new Date().toISOString(), db: DB_URL.replace(/:[^:@/]+@/, ':***@'), count: users.length, synthetic_password: SYNTH_PASSWORD, users };
    fs.writeFileSync(OUT, JSON.stringify(payload));
    try { fs.chmodSync(OUT, 0o600); } catch (_) {}
    console.log(JSON.stringify({ event: 'seed_done', users: N_USERS, posts: N_POSTS, groups: N_GROUPS, out: OUT, seconds: Math.round((Date.now() - t0) / 100) / 10 }));
  } finally { await pool.end().catch(() => {}); }
}
main().catch(e => { console.error(e); process.exit(1); });
