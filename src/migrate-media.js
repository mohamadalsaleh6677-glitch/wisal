'use strict';
// Moves any media files found in the local uploads folder into the durable storage
// backend (Postgres media_files or S3/R2), and reports how many posts/stories reference
// media that is missing from storage. Safe to run repeatedly; never deletes anything.
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { createStorage } = require('./storage');
const { migrateLocalUploads } = require('./server');

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  await pool.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
  const uploadDir = path.resolve(process.env.UPLOAD_DIR || 'uploads');
  const storage = createStorage({ pool, uploadDir, env: process.env });
  console.log('storage driver:', storage.driver);
  const moved = await migrateLocalUploads({ storage, uploadDir });

  const refs = await pool.query(
    `SELECT media_path FROM posts WHERE media_path IS NOT NULL
     UNION SELECT media_path FROM stories WHERE media_path IS NOT NULL`);
  let present = 0, missing = 0;
  for (const r of refs.rows) {
    const name = String(r.media_path).replace(/^\/media\//, '');
    if (await storage.stat(name)) present++; else missing++;
  }
  console.log(`local files migrated: ${moved}`);
  console.log(`media references: ${refs.rows.length} | present in durable storage: ${present} | missing: ${missing}`);
  await pool.end();
}
main().catch(e => { console.error('migrate-media failed:', e.message); process.exit(1); });
