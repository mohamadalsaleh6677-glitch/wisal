'use strict';
// One-off DB wait/activity sampler for bottleneck diagnosis (local, free).
//   DATABASE_URL=... node scripts/load/diag-db.js --seconds 30 --out /tmp/socia-wave1/diag.json
// Samples pg_stat_activity every 500ms and records:
//   - counts by (state, wait_event_type, wait_event)
//   - top query fingerprints (first 70 chars) among active backends
const fs = require('node:fs');
const { Pool } = require('pg');
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : d; };
const SECONDS = Number(arg('seconds', 30));
const OUT = arg('out', '/tmp/socia-wave1/diag.json');
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, options: '-c application_name=wave1-diag' });
const snap = async () => {
  const a = await pool.query(
    `SELECT state, wait_event_type, wait_event, count(*)::int AS n
       FROM pg_stat_activity WHERE datname=current_database() AND application_name <> 'wave1-diag'
      GROUP BY 1,2,3 ORDER BY n DESC`);
  const q = await pool.query(
    `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 70) AS q, count(*)::int AS n,
            round(avg(extract(epoch FROM now()-query_start))*1000)::int AS avg_ms,
            round(max(extract(epoch FROM now()-query_start))*1000)::int AS max_ms
       FROM pg_stat_activity
      WHERE datname=current_database() AND application_name <> 'wave1-diag' AND state = 'active'
      GROUP BY 1 ORDER BY n DESC LIMIT 12`);
  const wq = await pool.query(
    `SELECT left(regexp_replace(query, '\\s+', ' ', 'g'), 70) AS q, wait_event_type, wait_event, count(*)::int AS n,
            round(max(extract(epoch FROM now()-query_start))*1000)::int AS max_ms
       FROM pg_stat_activity
      WHERE datname=current_database() AND application_name <> 'wave1-diag'
        AND state = 'active' AND wait_event_type IS NOT NULL
      GROUP BY 1,2,3 ORDER BY n DESC LIMIT 8`);
  return { ts: new Date().toISOString(), wait: a.rows, queries: q.rows, waiting_queries: wq.rows };
};
(async () => {
  const out = [];
  const end = Date.now() + SECONDS * 1000;
  while (Date.now() < end) {
    try { out.push(await snap()); } catch (e) { out.push({ error: String(e.message || e) }); }
    await new Promise(r => setTimeout(r, 500));
  }
  fs.writeFileSync(OUT, JSON.stringify({ seconds: SECONDS, samples: out }, null, 1));
  console.log('DIAG_DONE ' + OUT + ' samples=' + out.length);
  await pool.end();
})();
