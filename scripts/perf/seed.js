'use strict';
// Seeds a DISPOSABLE performance database (never socia_demo, never production).
// Usage: DATABASE_URL=postgres://ubuntu@127.0.0.1:55432/socia_perf node scripts/perf/seed.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { createApp } = require('../../src/server');

const DB = process.env.DATABASE_URL || '';
if (!/\/socia_perf(\?|$)/.test(DB)) { console.error('Refusing: DATABASE_URL must point to the disposable socia_perf database'); process.exit(1); }
const MEDIA_DIR = process.env.PERF_MEDIA_DIR || '/tmp/perf-media';
const TEST_PASSWORD = process.env.PERF_USER_PASSWORD || crypto.randomBytes(12).toString('base64url');
const USERNAME = 'perf.tester';

(async () => {
  const ctx = await createApp({ DATABASE_URL: DB, JWT_SECRET: crypto.randomBytes(24).toString('hex'), STORAGE_DRIVER: 'db', TRUST_PROXY: '0', NODE_ENV: 'development' });
  const pool = ctx.pool;
  // clean ONLY this disposable performance database
  await pool.query(`TRUNCATE users, posts, likes, comments, follows, saves, notifications, stories, story_views, messages, media_files, admin_sessions, admin_audit_log, admin_users, reports, communities, community_members, app_settings, moderation_items, moderation_decisions, moderation_appeals, user_sanctions RESTART IDENTITY CASCADE`);

  const hash = await bcrypt.hash(TEST_PASSWORD, 10);
  const tester = (await pool.query("INSERT INTO users(username,display_name,password_hash,bio) VALUES($1,'Perf Tester',$2,'حساب قياس الأداء') RETURNING id", [USERNAME, hash])).rows[0];
  const userIds = [tester.id];
  for (let i = 1; i <= 39; i++) {
    const u = (await pool.query('INSERT INTO users(username,display_name,password_hash,bio,avatar_url) VALUES($1,$2,$3,$4,$5) RETURNING id',
      ['perf.user' + i, 'مستخدم ' + i, hash, 'نبذة قصيرة للمستخدم ' + i, null])).rows[0];
    userIds.push(u.id);
  }
  // media
  const media = [];
  const put = async (file, ct) => {
    const name = crypto.randomBytes(16).toString('hex');
    const buf = fs.readFileSync(path.join(MEDIA_DIR, file));
    await pool.query('INSERT INTO media_files(name,user_id,content_type,size,data) VALUES($1,$2,$3,$4,$5)', [name, tester.id, ct, buf.length, buf]);
    return { name, path: '/media/' + name, ct, size: buf.length };
  };
  for (let i = 1; i <= 8; i++) media.push(await put('img' + i + '.jpg', 'image/jpeg'));
  for (let i = 1; i <= 2; i++) media.push(await put('vid' + i + '.mp4', 'video/mp4'));
  const imgs = media.filter(m => m.ct.startsWith('image/'));
  const vids = media.filter(m => m.ct.startsWith('video/'));

  const caps = [
    'مساء الخير من الحسكة 🇸🇾 #الحسكة #سوريا', 'جولة اليوم في السوق القديم — أجواء رائعة #تصوير', 'نصيحة سريعة: نظّم وقتك بين العمل والراحة.',
    'ما رأيكم بهذه الصورة؟ شاركوني آراءكم', 'تقرير مصوّر عن ورشة العمل التطوعية هذا الأسبوع', 'لحظات لا تُنسى مع الأصدقاء ✨', 'وصفة سريعة وسهلة للعشاء',
    'قارئ جديد أنهيته اليوم — أنصح به', 'الطبيعة في جوادي — سبحان الله', 'مقطع قصير من رحلتنا الأخيرة',
  ];
  const now = Date.now();
  const postIds = [];
  for (let i = 0; i < 220; i++) {
    const uid = userIds[i % userIds.length];
    const roll = i % 7;
    const kind = roll === 5 ? 'video' : roll >= 3 ? 'photo' : 'text';
    const m = kind === 'video' ? vids[i % vids.length] : kind === 'photo' ? imgs[i % imgs.length] : null;
    const id = 'perf' + String(i + 1).padStart(4, '0');
    const created = new Date(now - i * 7 * 60 * 1000 - 60000).toISOString();
    await pool.query('INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, uid, kind, caps[i % caps.length], m ? m.path : null, m ? 'perf.' + m.ct.split('/')[1] : null, created]);
    postIds.push({ id, uid });
  }
  // likes / comments on recent 60 posts
  for (let i = 0; i < 60; i++) {
    for (let k = 1; k <= 4; k++) {
      const uid = userIds[(i + k * 3) % userIds.length];
      await pool.query('INSERT INTO likes(user_id,post_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [uid, postIds[i].id]);
      await pool.query('INSERT INTO comments(user_id,post_id,body,created_at) VALUES($1,$2,$3,$4)', [uid, postIds[i].id, 'تعليق تجريبي رقم ' + k + ' على المنشور', new Date(now - i * 60000 - k * 1000).toISOString()]);
    }
  }
  // follows: tester follows 12 users
  for (let i = 1; i <= 12; i++) await pool.query('INSERT INTO follows(follower_id,following_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [tester.id, userIds[i]]);
  // notifications for tester
  for (let i = 0; i < 45; i++) await pool.query('INSERT INTO notifications(user_id,actor_id,type,post_id,created_at) VALUES($1,$2,$3,$4,$5)', [tester.id, userIds[(i % 39) + 1], i % 3 === 0 ? 'like' : i % 3 === 1 ? 'comment' : 'follow', i % 3 === 2 ? null : postIds[i % 20].id, new Date(now - i * 120000).toISOString()]);
  // messages: 30 threads, 4 messages each
  for (let t = 1; t <= 30; t++) {
    const other = userIds[t];
    for (let k = 0; k < 4; k++) {
      const fromMe = k % 2 === 0;
      await pool.query('INSERT INTO messages(id,from_id,to_id,body,created_at) VALUES($1,$2,$3,$4,$5)',
        ['pm' + t + '_' + k + '_' + crypto.randomBytes(3).toString('hex'), fromMe ? tester.id : other, fromMe ? other : tester.id, 'رسالة تجريبية رقم ' + k + ' في المحادثة', new Date(now - (t * 4 + (3 - k)) * 60000).toISOString()]);
    }
  }
  // stories
  for (let i = 0; i < 6; i++) {
    await pool.query('INSERT INTO stories(id,user_id,media_path,content_type) VALUES($1,$2,$3,$4)', ['ps' + i, userIds[i + 1], imgs[i].path, imgs[i].ct]);
  }
  // pre-compute a login token for the measurement browser
  const jwt = require('jsonwebtoken');
  const secret = process.env.PERF_JWT_SECRET;
  fs.writeFileSync('/tmp/perf-state.json', JSON.stringify({ username: USERNAME, password: TEST_PASSWORD, userId: tester.id, posts: postIds.length, secret: secret || null }, null, 2), { mode: 0o600 });
  console.log('seeded socia_perf: users=40 posts=220 comments=240 messages=120 notifications=45 stories=6 media=' + media.length);
  await ctx.pool.end();
})().catch(e => { console.error('SEED FAIL', e); process.exit(1); });
