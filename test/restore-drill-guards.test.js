'use strict';
// S6 guard tests for scripts/restore-drill.sh — pure local logic, no database is touched.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'restore-drill.sh');
const SRC = 'postgres://socia_test:supersecretpw@127.0.0.1:5432/socia_drill_src';
const ADM = 'postgres://socia_test:supersecretpw@127.0.0.1:5432/postgres';
const run = (args, env = {}) => spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });

test('S6 restore drill: bash -n syntax check passes', () => {
  const r = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('S6 restore drill: dry-run validates guards, prints plan, redacts passwords and touches nothing', () => {
  const r = run(['--source-url', SRC, '--admin-url', ADM, '--health-url', 'http://127.0.0.1:3000/health']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DRY-RUN/);
  assert.match(r.stdout, /Nothing was dumped, created, modified or deleted/);
  assert.match(r.stdout, /socia_restore_drill_/);
  assert.ok(!/supersecretpw/.test(r.stdout + r.stderr), 'password must never be printed');
});

test('S6 restore drill: refuses remote, production-looking, same-as-source and non-temporary targets', () => {
  const cases = [
    [['--source-url', 'postgres://u:p@db.neon.tech:5432/socia_drill_src', '--admin-url', ADM], /not local/],
    [['--source-url', SRC, '--admin-url', 'postgres://u:p@10.0.0.5:5432/postgres'], /not local/],
    [['--source-url', 'postgres://u:p@127.0.0.1:5432/socia_prod', '--admin-url', ADM], /production\/staging/],
    [['--source-url', 'postgres://u:p@127.0.0.1:5432/socia_staging_2', '--admin-url', ADM], /production\/staging/],
    [['--source-url', 'postgres://u:p@127.0.0.1:5432/socia_restore_drill_same', '--admin-url', ADM, '--target-db', 'socia_restore_drill_same'], /must differ/],
    [['--source-url', SRC, '--admin-url', ADM, '--target-db', 'socia_test'], /socia_restore_drill_/],
    [['--source-url', SRC, '--admin-url', ADM, '--target-db', 'socia_restore_drill_BAD-NAME'], /lowercase letters/],
    [['--source-url', 'mysql://u:p@127.0.0.1:3306/db', '--admin-url', ADM], /invalid --source-url/],
    [['--source-url', SRC, '--admin-url', ADM, '--health-url', 'https://socia-staging-api.onrender.com/health'], /local http URL/],
    [['--admin-url', ADM], /--source-url is required/],
    [['--source-url', SRC, '--admin-url', ADM, '--bogus'], /unknown argument/],
  ];
  for (const [args, pattern] of cases) {
    const r = run(args);
    assert.equal(r.status, 2, `expected guard refusal for ${args.join(' ')} → ${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /REFUSED/);
    assert.match(r.stderr, pattern, `args=${args.join(' ')} stderr=${r.stderr}`);
    assert.ok(!/supersecretpw/.test(r.stdout + r.stderr), 'password must never be printed on refusal');
  }
});

test('S6 restore drill: --execute against a non-existent local database fails cleanly without dropping anything', () => {
  // Uses a local URL whose password is wrong/port unreachable only if a server isn't present;
  // the target DB name is valid and nothing is created or dropped on failure.
  const r = run(['--source-url', SRC, '--admin-url', ADM, '--execute', '--cleanup'],
    { PGPASSWORD: 'supersecretpw', PGCONNECT_TIMEOUT: '1' });
  // Either pg_dump fails (no such DB) → exit 1 — never a guard refusal, never a drop.
  assert.ok([0, 1].includes(r.status), `unexpected status ${r.status}: ${r.stderr}`);
  assert.ok(!/DROP DATABASE.*socia_drill_src/.test(r.stdout + r.stderr));
  assert.ok(!/supersecretpw/.test(r.stdout + r.stderr));
});
