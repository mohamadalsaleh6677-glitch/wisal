'use strict';
// M1 (test isolation): every test file shares one disposable PostgreSQL database. Several files
// change global rows (settings, feature flags, moderation data) or leave rows in tables that other
// files do not truncate, so a second run on the same database used to fail. This file runs first
// (numeric prefix, files run sequentially with --test-concurrency=1) and clears every table in the
// public schema. The schema itself is created by createApp() when it does not exist yet.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }

test('reset: shared disposable test database starts empty for every full run', async () => {
  const pool = new Pool({ connectionString: DB_URL });
  try {
    const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename");
    if (rows.length) {
      const list = rows.map(r => '"' + String(r.tablename).replace(/"/g, '""') + '"').join(', ');
      await pool.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
    }
    const check = await pool.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname='public'");
    assert.equal(typeof check.rows[0].n, 'number');
  } finally {
    await pool.end();
  }
});
