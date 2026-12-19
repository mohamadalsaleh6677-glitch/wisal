'use strict';
// Staging LibreTranslate protection (local, no network, no database server required):
//   A. render.staging.yaml pins the TRANSLATE_* variables on socia-staging-api and the API-key
//      protection (LT_API_KEYS + key seed) on socia-staging-libretranslate, with no literal secret
//      and no TRANSLATE_CONTACT_EMAIL / MyMemory.
//   B. The bootstrap (deploy/libretranslate-staging/*) really creates the LibreTranslate SQLite
//      api_keys table from LT_API_KEY_SEED, is idempotent, rotates (replaces) keys, fails closed,
//      and never prints the key.
//   C. The translate client sends api_key only when configured, supports the optional fail-closed
//      TRANSLATE_REQUIRE_API_KEY flag, and never leaks the key in errors or logs.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');
const { createTranslator } = require('../src/translate');

const ROOT = path.join(__dirname, '..');
const STAGING_YAML = path.join(ROOT, 'render.staging.yaml');
const PROD_YAML = path.join(ROOT, 'render.yaml');
const DEPLOY_DIR = path.join(ROOT, 'deploy', 'libretranslate-staging');
const PYTHON = process.env.PYTHON || 'python3';

// ---------------------------------------------------------------------------
// A. Minimal YAML reader for the subset used by render.staging.yaml
//    (block mappings/sequences, quoted and plain scalars, comments).
// ---------------------------------------------------------------------------
function stripComment(raw) {
  let out = '';
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === quote && raw[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      break;
    } else {
      out += ch;
    }
  }
  return out.replace(/\s+$/, '');
}

function yamlScalar(v) {
  const t = v.trim();
  if (/^".*"$/.test(t) || /^'.*'$/.test(t)) return t.slice(1, -1);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function parseYaml(text) {
  const lines = text.split(/\r?\n/).map(stripComment).filter(l => l.trim().length > 0);
  let idx = 0;
  const indentOf = l => l.length - l.trimStart().length;

  function parseMapEntry(obj, lineText, mapIndent) {
    const m = /^([^:]+):(?:\s+(.*))?$/.exec(lineText.trim());
    if (!m) throw new Error('bad YAML mapping line: ' + lineText);
    const key = m[1].trim();
    const val = m[2];
    if (val === undefined || val === '') {
      if (idx < lines.length && indentOf(lines[idx]) > mapIndent) obj[key] = parseBlock(indentOf(lines[idx]));
      else obj[key] = null;
    } else {
      obj[key] = yamlScalar(val);
    }
  }

  function parseMap(indent) {
    const obj = {};
    while (idx < lines.length) {
      const line = lines[idx];
      const i = indentOf(line);
      if (i < indent) break;
      if (i > indent) throw new Error('bad YAML indentation: ' + line);
      const t = line.trimStart();
      if (t.startsWith('- ') || t === '-') break;
      idx++;
      parseMapEntry(obj, t, indent);
    }
    return obj;
  }

  function parseSeq(indent) {
    const arr = [];
    while (idx < lines.length) {
      const line = lines[idx];
      const i = indentOf(line);
      if (i < indent) break;
      if (i > indent) throw new Error('bad YAML indentation: ' + line);
      const t = line.trimStart();
      if (!t.startsWith('-')) break;
      const rest = t.slice(1).trim();
      idx++;
      if (!rest) {
        arr.push(parseBlock(indent + 1));
      } else if (/^[A-Za-z0-9_.-]+:(\s|$)/.test(rest)) {
        const obj = {};
        parseMapEntry(obj, rest, indent + 2);
        if (idx < lines.length && indentOf(lines[idx]) > indent) Object.assign(obj, parseMap(indentOf(lines[idx])));
        arr.push(obj);
      } else {
        arr.push(yamlScalar(rest));
      }
    }
    return arr;
  }

  function parseBlock(indent) {
    const t = lines[idx].trimStart();
    return (t.startsWith('- ') || t === '-') ? parseSeq(indent) : parseMap(indent);
  }

  if (!lines.length) return null;
  const doc = parseBlock(indentOf(lines[0]));
  if (idx !== lines.length) throw new Error('unparsed YAML left at: ' + lines[idx]);
  return doc;
}

function envMap(service) {
  const out = {};
  for (const e of service.envVars || []) out[e.key] = e;
  return out;
}

const stagingText = fs.readFileSync(STAGING_YAML, 'utf8');
const staging = parseYaml(stagingText);
const apiSvc = staging.services.find(s => s.name === 'socia-staging-api');
const ltSvc = staging.services.find(s => s.name === 'socia-staging-libretranslate');

test('Y1: render.staging.yaml parses and keeps the existing API service unchanged where required', () => {
  assert.ok(Array.isArray(staging.services) && staging.services.length >= 2, 'both staging services are defined');
  assert.ok(apiSvc, 'socia-staging-api exists');
  assert.ok(ltSvc, 'socia-staging-libretranslate exists');
  assert.equal(apiSvc.type, 'web');
  assert.equal(apiSvc.plan, 'free');
  assert.equal(apiSvc.branch, 'develop');
  assert.equal(apiSvc.healthCheckPath, '/health');
  assert.equal(apiSvc.dockerCommand, 'node scripts/selfheal/start-supervised.js', 'supervisor start command preserved');
  const api = envMap(apiSvc);
  for (const k of ['NODE_ENV', 'TRUST_PROXY', 'STORAGE_DRIVER', 'ECONOMY_ENABLED', 'MAX_UPLOAD_MB', 'SOCIA_SUPERVISED']) {
    assert.ok(api[k] && 'value' in api[k], 'existing API env preserved: ' + k);
  }
  assert.equal(api.JWT_SECRET.generateValue, true, 'JWT_SECRET still generated by Render');
  for (const k of ['DATABASE_URL', 'ADMIN_OWNER_USERNAME', 'ADMIN_OWNER_PASSWORD', 'ALERT_WEBHOOK_URL', 'ALERT_WEBHOOK_TOKEN', 'ALERT_WEBHOOK_FORMAT', 'EXTERNAL_MONITOR_TOKEN']) {
    assert.equal(api[k].sync, false, k + ' stays sync:false');
    assert.equal('value' in api[k], false, k + ' has no literal value');
  }
});

test('Y2: API service pins all TRANSLATE_* variables with the documented values', () => {
  const api = envMap(apiSvc);
  assert.equal(api.TRANSLATE_PROVIDER.value, 'libretranslate');
  assert.equal(api.TRANSLATE_API_URL.value, 'https://socia-staging-libretranslate.onrender.com');
  assert.equal(api.TRANSLATE_API_URL.value, 'https://' + ltSvc.name + '.onrender.com', 'public URL of the LT service');
  assert.equal(/\/translate\/?$/.test(api.TRANSLATE_API_URL.value), false, 'root URL only, no /translate suffix');
  assert.equal(api.TRANSLATE_API_URL.value.endsWith('/'), false, 'no trailing slash');
  assert.equal(api.TRANSLATE_TIMEOUT_MS.value, '25000');
  assert.equal(api.TRANSLATE_MAX_CHARS.value, '2000');
  assert.equal(api.TRANSLATE_CACHE_DAYS.value, '30');
  assert.equal(api.RATE_LIMIT_TRANSLATE.value, '30');
  assert.equal(api.TRANSLATE_REQUIRE_API_KEY.value, 'true', 'API fails closed when the key is missing');
  assert.equal(api.TRANSLATE_API_KEY.sync, false, 'API key comes from the Render dashboard only');
  assert.equal('value' in api.TRANSLATE_API_KEY, false, 'no literal API key in the blueprint');
  assert.equal('generateValue' in api.TRANSLATE_API_KEY, false, 'key must match LT_API_KEY_SEED, so it is entered, not generated');
});

test('Y3: LibreTranslate service is free, pinned, and protected by an API key', () => {
  const lt = envMap(ltSvc);
  assert.equal(ltSvc.type, 'web');
  assert.equal(ltSvc.plan, 'free', 'no paid private service');
  assert.equal(ltSvc.branch, 'develop');
  assert.equal(ltSvc.region, apiSvc.region, 'same region as the API');
  assert.equal(ltSvc.runtime, 'docker');
  assert.equal(ltSvc.dockerfilePath, 'deploy/libretranslate-staging/Dockerfile');
  assert.equal(ltSvc.healthCheckPath, '/health');
  assert.equal(lt.LT_API_KEYS.value, 'true');
  assert.equal(lt.LT_API_KEYS_DB_PATH.value, '/app/db/api_keys.db');
  // The origin regex must never match, so every keyless request is rejected.
  assert.equal(typeof lt.LT_REQUIRE_API_KEY_ORIGIN.value, 'string');
  assert.ok(lt.LT_REQUIRE_API_KEY_ORIGIN.value.length > 0);
  const originRe = new RegExp(lt.LT_REQUIRE_API_KEY_ORIGIN.value);
  for (const origin of ['', 'null', 'https://socia-staging-api.onrender.com', 'https://evil.example']) {
    assert.equal(originRe.test(origin), false, 'origin regex must reject: ' + origin);
  }
  assert.equal(lt.LT_API_KEY_SEED.sync, false, 'seed key comes from the Render dashboard only');
  assert.equal('value' in lt.LT_API_KEY_SEED, false, 'no literal seed key in the blueprint');
  // Limits are consistent with the API side (2000 chars) and bounded.
  const api = envMap(apiSvc);
  assert.equal(String(lt.LT_CHAR_LIMIT.value), api.TRANSLATE_MAX_CHARS.value);
  assert.equal(String(lt.LT_API_KEY_CHAR_LIMIT.value), api.TRANSLATE_MAX_CHARS.value);
  assert.ok(Number(lt.LT_API_KEY_REQ_LIMIT.value) > 0);
  assert.ok(Number(lt.LT_REQ_LIMIT.value) > 0);
  assert.ok(Number(lt.LT_HOURLY_REQ_LIMIT.value) > 0);
  assert.ok(Number(lt.LT_DAILY_REQ_LIMIT.value) > 0);
  assert.equal(String(lt.LT_BATCH_LIMIT.value), '1');
  // Paths that are not needed by the SOCIA client stay closed.
  assert.equal(lt.LT_DISABLE_FILES_TRANSLATION.value, 'true');
  assert.equal(lt.LT_DISABLE_WEB_UI.value, 'true');
  assert.equal(lt.LT_SUGGESTIONS.value, 'false');
  assert.equal(lt.LT_UPDATE_MODELS.value, 'false');
  assert.equal(lt.LT_LOAD_ONLY.value, 'en,ar');
  assert.equal(lt.LT_THREADS.value, '1');
  assert.equal(lt.LT_HOST.value, '0.0.0.0');
  assert.equal(lt.LT_PORT.value, '10000');
});

test('Y4: no literal secrets, no TRANSLATE_CONTACT_EMAIL, no MyMemory, production render.yaml untouched', () => {
  assert.equal(/TRANSLATE_CONTACT_EMAIL/i.test(stagingText), false, 'TRANSLATE_CONTACT_EMAIL must not be added');
  assert.equal(/TRANSLATE_PROVIDER\s*\n\s*value:\s*mymemory/i.test(stagingText), false, 'MyMemory must not be configured');
  // Keys that carry credentials (not numeric limits or boolean flags such as TRANSLATE_REQUIRE_API_KEY).
  const secretName = /(_SECRET$|_TOKEN$|_PASSWORD$|^TRANSLATE_API_KEY$|^LT_API_KEY_SEED$|^DATABASE_URL$)/;
  for (const svc of staging.services) {
    for (const e of svc.envVars || []) {
      if (!secretName.test(e.key)) continue;
      assert.equal('value' in e, false, `${svc.name}/${e.key} must not contain a literal value`);
      assert.ok(e.sync === false || e.generateValue === true, `${svc.name}/${e.key} must be sync:false or generateValue:true`);
    }
  }
  // No value line in the whole blueprint looks like a real credential.
  for (const line of stagingText.split(/\r?\n/)) {
    if (/^\s*value:/.test(line)) {
      assert.equal(/eyJ[A-Za-z0-9_-]{10,}|sk_[A-Za-z0-9]{10,}|ghp_[A-Za-z0-9]{10,}|postgres(ql)?:\/\/[^\s"']+:[^\s"']+@/.test(line), false, 'credential-looking literal: ' + line.trim());
    }
  }
  const prod = fs.readFileSync(PROD_YAML, 'utf8');
  assert.equal(/libretranslate|TRANSLATE_|LT_API_KEYS/i.test(prod), false, 'production render.yaml is not involved');
});

test('Y5: wrapper image pins LibreTranslate v1.11.0 and installs the bootstrap', () => {
  const dockerfile = fs.readFileSync(path.join(DEPLOY_DIR, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /^FROM docker\.io\/libretranslate\/libretranslate:v1\.11\.0$/m);
  assert.equal(/:latest\b/.test(dockerfile), false, 'tag is pinned, not :latest');
  assert.match(dockerfile, /COPY deploy\/libretranslate-staging\/seed_key\.py \/usr\/local\/bin\/socia-lt-seed-key\.py/);
  assert.match(dockerfile, /COPY deploy\/libretranslate-staging\/entrypoint\.sh \/usr\/local\/bin\/socia-lt-entrypoint\.sh/);
  assert.match(dockerfile, /ENTRYPOINT \["\/usr\/local\/bin\/socia-lt-entrypoint\.sh"\]/);
  const entry = fs.readFileSync(path.join(DEPLOY_DIR, 'entrypoint.sh'), 'utf8');
  assert.match(entry, /LT_API_KEYS:-false/);
  assert.match(entry, /exec "\$LT_ENTRYPOINT"/);
  assert.match(entry, /\/app\/scripts\/entrypoint\.sh/, 'hands off to the official entrypoint');
});

// ---------------------------------------------------------------------------
// B. Bootstrap: run the real entrypoint.sh + seed_key.py against SQLite.
// ---------------------------------------------------------------------------
function sqliteJson(dbPath, sql) {
  const out = execFileSync(PYTHON, ['-c',
    'import sqlite3,sys,json; c=sqlite3.connect(sys.argv[1]); r=c.execute(sys.argv[2]).fetchall(); c.close(); print(json.dumps(r))',
    dbPath, sql], { encoding: 'utf8' });
  return JSON.parse(out);
}

function makeBootstrapSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-lt-boot-'));
  const marker = path.join(dir, 'entrypoint-invoked');
  const stub = path.join(dir, 'stub-lt-entrypoint.sh');
  fs.writeFileSync(stub, '#!/bin/sh\necho "$@" > "' + marker + '"\nexit 0\n', { mode: 0o755 });
  const dbPath = path.join(dir, 'db', 'api_keys.db');
  const baseEnv = {
    PATH: process.env.PATH,
    SOCIA_LT_PYTHON: PYTHON,
    SOCIA_LT_SEED_SCRIPT: path.join(DEPLOY_DIR, 'seed_key.py'),
    SOCIA_LT_ENTRYPOINT: stub,
    LT_API_KEYS_DB_PATH: dbPath,
  };
  const run = (extra = {}) => {
    const env = { ...baseEnv, ...extra };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    return spawnSync('/bin/sh', [path.join(DEPLOY_DIR, 'entrypoint.sh')], { cwd: dir, env, encoding: 'utf8' });
  };
  return { dir, dbPath, marker, run };
}

const FAKE_SEED = 'test-only-fake-seed-0123456789abcdef';
const FAKE_SEED_2 = 'test-only-rotated-seed-fedcba9876543210';

test('B1: entrypoint seeds the LibreTranslate api_keys table from LT_API_KEY_SEED and starts LT', () => {
  const sb = makeBootstrapSandbox();
  const r = sb.run({ LT_API_KEYS: 'true', LT_API_KEY_SEED: FAKE_SEED });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(sb.marker), 'official entrypoint is exec\'d after seeding');
  assert.ok(fs.existsSync(sb.dbPath), 'api_keys.db created');
  const rows = sqliteJson(sb.dbPath, 'SELECT api_key, req_limit, char_limit FROM api_keys');
  assert.deepEqual(rows, [[FAKE_SEED, 60, 2000]], 'default limits for a seeded key');
  // Schema matches LibreTranslate v1.11.0 (libretranslate/api_keys.py): columns and types.
  const cols = sqliteJson(sb.dbPath, 'PRAGMA table_info(api_keys)').map(c => [c[1], c[2], c[3], c[5]]);
  assert.deepEqual(cols, [['api_key', 'TEXT', 1, 1], ['req_limit', 'INTEGER', 1, 0], ['char_limit', 'INTEGER', 0, 0]]);
  // The exact lookup shape used by LibreTranslate's Database.lookup.
  assert.deepEqual(sqliteJson(sb.dbPath, "SELECT req_limit, char_limit FROM api_keys WHERE api_key = '" + FAKE_SEED + "'"), [[60, 2000]]);
  // The key is never printed.
  assert.equal((r.stdout + r.stderr).includes(FAKE_SEED), false, 'seed must not appear in logs');
  assert.match(r.stdout, /stored 1 API key/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(sb.dbPath).mode & 0o777, 0o600, 'database file is private to the service user');
  }
});

test('B2: custom key limits are stored and re-seeding is idempotent and rotates (revokes) the old key', () => {
  const sb = makeBootstrapSandbox();
  let r = sb.run({ LT_API_KEYS: 'true', LT_API_KEY_SEED: FAKE_SEED, LT_API_KEY_REQ_LIMIT: '45', LT_API_KEY_CHAR_LIMIT: '1500' });
  assert.equal(r.status, 0, r.stderr);
  r = sb.run({ LT_API_KEYS: 'true', LT_API_KEY_SEED: FAKE_SEED, LT_API_KEY_REQ_LIMIT: '45', LT_API_KEY_CHAR_LIMIT: '1500' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sqliteJson(sb.dbPath, 'SELECT api_key, req_limit, char_limit FROM api_keys'), [[FAKE_SEED, 45, 1500]]);
  // Rotation: a new seed replaces the previous key entirely.
  r = sb.run({ LT_API_KEYS: 'true', LT_API_KEY_SEED: FAKE_SEED_2 });
  assert.equal(r.status, 0, r.stderr);
  const rows = sqliteJson(sb.dbPath, 'SELECT api_key, req_limit, char_limit FROM api_keys');
  assert.deepEqual(rows, [[FAKE_SEED_2, 60, 2000]]);
  assert.equal((r.stdout + r.stderr).includes(FAKE_SEED_2), false, 'rotated seed must not appear in logs');
});

test('B3: missing, short or malformed seed fails closed (exit != 0, LT entrypoint not started)', () => {
  for (const bad of [
    { LT_API_KEYS: 'true' },
    { LT_API_KEYS: 'true', LT_API_KEY_SEED: '   ' },
    { LT_API_KEYS: 'true', LT_API_KEY_SEED: 'too-short' },
    { LT_API_KEYS: 'true', LT_API_KEY_SEED: 'has whitespace in the seed value' },
    { LT_API_KEYS: 'true', LT_API_KEY_SEED: FAKE_SEED, LT_API_KEY_REQ_LIMIT: 'abc' },
    { LT_API_KEYS: 'true', LT_API_KEY_SEED: FAKE_SEED, LT_API_KEY_CHAR_LIMIT: '0' },
  ]) {
    const sb = makeBootstrapSandbox();
    const r = sb.run(bad);
    assert.notEqual(r.status, 0, 'must fail for ' + JSON.stringify(bad));
    assert.equal(fs.existsSync(sb.marker), false, 'LibreTranslate must not start unseeded');
    const printed = r.stdout + r.stderr;
    if (bad.LT_API_KEY_SEED && bad.LT_API_KEY_SEED.trim().length >= 16) {
      assert.equal(printed.includes(bad.LT_API_KEY_SEED), false, 'error output must not echo the seed');
    }
  }
});

test('B4: with LT_API_KEYS disabled the bootstrap is skipped and the entrypoint still starts LT', () => {
  const sb = makeBootstrapSandbox();
  const r = sb.run({ LT_API_KEYS: 'false' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(sb.marker));
  assert.equal(fs.existsSync(sb.dbPath), false);
  const r2 = sb.run({});
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(fs.existsSync(sb.marker));
});

// ---------------------------------------------------------------------------
// C. Translate client: api_key handling, fail-closed flag, no key leakage.
// ---------------------------------------------------------------------------
const upstream = { calls: [] };
const srv = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch (e) {}
    upstream.calls.push({ url: req.url, body });
    if (body.q === 'FAIL_500') { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":"boom"}'); }
    if (body.q === 'BAD_JSON') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('not json'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ translatedText: '[' + body.target + '] ' + body.q }));
  });
});
let srvUrl;
before(async () => { await new Promise(r => srv.listen(0, '127.0.0.1', r)); srvUrl = 'http://127.0.0.1:' + srv.address().port; });
after(async () => { await new Promise(r => srv.close(r)); });

const okPool = { query: async () => ({ rows: [], rowCount: 0 }) };
const brokenPool = { query: async () => { throw new Error('db unavailable'); } };
function translator(extra, { pool = okPool } = {}) {
  const warnings = [];
  const t = createTranslator({
    pool,
    env: { TRANSLATE_PROVIDER: 'libretranslate', TRANSLATE_API_URL: srvUrl, ...extra },
    log: { warn: (...a) => warnings.push(a.join(' ')) },
  });
  return { t, warnings };
}

test('C1: fail-closed flag defaults to off and only disables the provider when a key is required but absent', async () => {
  // Default (flag unset): unchanged behaviour, provider enabled even without a key.
  assert.equal(translator({}).t.enabled, true);
  assert.equal(translator({ TRANSLATE_REQUIRE_API_KEY: 'false' }).t.enabled, true);
  // Flag on and key missing/blank: unavailable, no provider call is possible.
  for (const extra of [{ TRANSLATE_REQUIRE_API_KEY: 'true' }, { TRANSLATE_REQUIRE_API_KEY: 'TRUE', TRANSLATE_API_KEY: '   ' }]) {
    const { t, warnings } = translator(extra);
    assert.equal(t.enabled, false);
    assert.equal(t.info().enabled, false);
    assert.equal(t.info().provider, 'none');
    await assert.rejects(() => t.translate({ text: 'Hello there', target: 'ar' }), /translation_unavailable/);
    assert.ok(warnings.some(w => w.includes('missing_api_key')), 'reason is logged without any secret');
  }
  // Flag on and key present: enabled again.
  const { t } = translator({ TRANSLATE_REQUIRE_API_KEY: 'true', TRANSLATE_API_KEY: 'test-key-abc' });
  assert.equal(t.enabled, true);
  assert.equal(t.info().provider, 'libretranslate');
});

test('C2: api_key is sent only when configured, trimmed, and omitted otherwise', async () => {
  const key = 'test-key-' + 'x'.repeat(12);
  let r = translator({ TRANSLATE_API_KEY: '  ' + key + '  ' }).t.translate({ text: 'Hello keyed world', target: 'ar' });
  assert.equal((await r).translated, '[ar] Hello keyed world');
  assert.equal(upstream.calls[upstream.calls.length - 1].body.api_key, key, 'trimmed key is sent');

  await translator({}).t.translate({ text: 'Hello keyless world', target: 'ar' });
  const keyless = upstream.calls[upstream.calls.length - 1].body;
  assert.equal(Object.prototype.hasOwnProperty.call(keyless, 'api_key'), false, 'no api_key field without TRANSLATE_API_KEY');

  await translator({ TRANSLATE_API_KEY: '   ' }).t.translate({ text: 'Hello blank key world', target: 'ar' });
  const blank = upstream.calls[upstream.calls.length - 1].body;
  assert.equal(Object.prototype.hasOwnProperty.call(blank, 'api_key'), false, 'blank key is not sent');
});

test('C3: the API key never appears in errors or logs', async () => {
  const key = 'very-fake-secret-key-' + '9'.repeat(10);
  // Upstream HTTP error -> short stable error code, no key.
  await assert.rejects(
    () => translator({ TRANSLATE_API_KEY: key }).t.translate({ text: 'FAIL_500', target: 'ar' }),
    err => {
      assert.equal(err.message, 'upstream_http_500');
      assert.equal(String(err.stack || '').includes(key), false);
      assert.equal(JSON.stringify(err).includes(key), false);
      return true;
    });
  // Malformed upstream response -> no key.
  await assert.rejects(
    () => translator({ TRANSLATE_API_KEY: key }).t.translate({ text: 'BAD_JSON', target: 'ar' }),
    err => err.message === 'upstream_bad_response' && !String(err.message).includes(key));
  // Cache read/write failures are logged as warnings; none may contain the key or the text.
  const { t, warnings } = translator({ TRANSLATE_API_KEY: key }, { pool: brokenPool });
  const out = await t.translate({ text: 'Hello broken cache abc', target: 'ar' });
  assert.equal(out.translated, '[ar] Hello broken cache abc');
  assert.ok(warnings.length >= 1, 'cache failures are reported');
  for (const w of warnings) {
    assert.equal(w.includes(key), false, 'warning must not contain the API key');
    assert.equal(w.includes('Hello broken cache'), false, 'warning must not contain the translated text');
  }
});
