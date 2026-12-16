// Seeds the founder account and links original reels to fixed ids r1..r29.
// Put the original video files in uploads/ with the same names before running.
// The founder password is only set when the account does not exist yet; an existing
// account's password_hash is never modified by this script.
require('dotenv').config();
const bcrypt = require('bcryptjs'), { Pool } = require('pg'), fs = require('fs'), path = require('path');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
(async () => {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
  const existing = await pool.query("SELECT id FROM users WHERE username='wasal01'");
  let uid;
  if (existing.rows[0]) {
    uid = existing.rows[0].id;
    await pool.query('UPDATE users SET is_founder=true WHERE id=$1', [uid]);
    console.log('founder already exists: password left unchanged');
  } else {
    if (!process.env.FOUNDER_PASSWORD || process.env.FOUNDER_PASSWORD.length < 6) {
      console.error('FOUNDER_PASSWORD is required (min 6 chars) to create the founder account the first time.');
      process.exit(1);
    }
    const hash = await bcrypt.hash(process.env.FOUNDER_PASSWORD, 12);
    const r = await pool.query(
      `INSERT INTO users(username,display_name,password_hash,is_founder,bio)
       VALUES('wasal01','ابو تيم',$1,true,'مؤسس سوشيا') RETURNING id`, [hash]);
    uid = r.rows[0].id;
    console.log('founder account created');
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'reels-manifest.json'), 'utf8'));
  for (const r of manifest) {
    await pool.query(
      `INSERT INTO posts(id,user_id,kind,caption,media_path,original_filename,duration_seconds)
       VALUES($1,$2,'reel',$3,$4,$5,$6) ON CONFLICT(id) DO NOTHING`,
      [r.id, uid, r.caption, '/media/' + r.original_filename, r.original_filename, r.duration_seconds || null]);
  }
  console.log('seed done:', manifest.length, 'reels');
  await pool.end();
})().catch(e => { console.error('seed failed:', e.message); process.exit(1); });
