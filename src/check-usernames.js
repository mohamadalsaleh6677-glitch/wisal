'use strict';
// READ-ONLY audit of the usernames table. It runs SELECT queries only and never
// changes names, passwords or any data. Exits with code 1 when conflicts are found.
require('dotenv').config();
const { Pool } = require('pg');
const { auditUsernames } = require('./usernames');

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required');
    process.exit(2);
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const { rows } = await pool.query('SELECT id, username FROM users ORDER BY id');
    const report = auditUsernames(rows);
    console.log(`checked ${rows.length} account(s) — read-only, no changes made`);
    if (report.duplicates.length) {
      console.log('case-insensitive duplicate groups (not renamed; resolve manually):');
      for (const g of report.duplicates) console.log(JSON.stringify(g));
    }
    if (report.invalid.length) {
      console.log('usernames invalid under the new registration rules (kept as-is, login still works):');
      for (const u of report.invalid) console.log(JSON.stringify(u));
    }
    if (!report.duplicates.length && !report.invalid.length) console.log('no conflicts found');
    process.exitCode = report.duplicates.length || report.invalid.length ? 1 : 0;
  } finally {
    await pool.end();
  }
}
if (require.main === module) main().catch(e => { console.error('audit failed:', e.message); process.exit(2); });
module.exports = { auditUsernames };
