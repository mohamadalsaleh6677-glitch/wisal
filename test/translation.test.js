'use strict';
// On-demand translation (src/translate.js + POST /api/translate).
// A real provider is required: these tests start a local fake LibreTranslate-compatible upstream
// (never a dictionary or canned translation inside the app) and verify the contract end to end:
// auth, validation, direction detection, mixed text, caching, in-flight de-duplication, error
// handling, rate limiting, original content untouched, and "unavailable" when no provider is set.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { createApp } = require('../src/server');
const { createTranslator, cleanupCache, detectLang, normalizeText, cacheKey } = require('../src/translate');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const SECRET = crypto.randomBytes(24).toString('hex');
const PASSWORD = 'Translate-' + crypto.randomBytes(8).toString('hex');
const sfx = crypto.randomBytes(4).toString('hex');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'socia-tr-'));

let ctx, server, base, ctxOff, serverOff, baseOff, ctxTiny, serverTiny, baseTiny, ctxReq, serverReq, baseReq, ctxNoKey, serverNoKey, baseNoKey;
let apiReq, apiNoKey;
const upstream = { calls: [], delayFor: null };

function listen(srv) { return new Promise(r => srv.listen(0, '127.0.0.1', () => r('http://127.0.0.1:' + srv.address().port))); }

// Fake LibreTranslate server: mirrors the real wire contract (POST /translate {q, source, target, format, api_key}).
const fakeLibre = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    if (req.method !== 'POST' || req.url !== '/translate') { res.writeHead(404); return res.end('{}'); }
    let body = {};
    try { body = JSON.parse(raw); } catch (e) {}
    upstream.calls.push({ body });
    const respond = () => {
      if (body.q === 'UPSTREAM_FAIL_' + sfx) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end('{"error":"boom"}'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ translatedText: '[' + body.target + '] ' + body.q }));
    };
    if (upstream.delayFor && body.q === upstream.delayFor) setTimeout(respond, 180); else respond();
  });
});

function makeApi(b) {
  return async function api(method, p, { token, json } = {}) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(b + p, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
  };
}
let api, apiOff, apiTiny;
async function register(a, name) {
  const r = await a('POST', '/api/auth/register', { json: { username: name + sfx, password: PASSWORD, display_name: name } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
const baseEnv = extra => ({
  DATABASE_URL: DB_URL, JWT_SECRET: SECRET, NODE_ENV: 'test', STORAGE_DRIVER: 'db', TRUST_PROXY: '0',
  APP_ORIGINS: 'http://127.0.0.1', REDIS_URL: '', SELFHEAL_INTERVAL_MS: '600000', RETENTION_ENABLED: 'false',
  RATE_LIMIT_API: '100000', RATE_LIMIT_PUBLIC: '100000', RATE_LIMIT_WRITE: '100000', RATE_LIMIT_LOGIN: '100000',
  RATE_LIMIT_REGISTER: '100000', RATE_LIMIT_TRANSLATE: '100000', DB_POOL_MAX: '4',
  UPLOAD_DIR: path.join(tmp, 'u-' + crypto.randomBytes(3).toString('hex')), BACKUP_DIR: path.join(tmp, 'b'),
  ...extra,
});
async function boot(extra) {
  const c = await createApp(baseEnv(extra));
  const s = http.createServer(c.app);
  const b = await listen(s);
  return { c, s, b };
}

before(async () => {
  const upUrl = await listen(fakeLibre);
  ({ c: ctx, s: server, b: base } = await boot({
    TRANSLATE_PROVIDER: 'libretranslate', TRANSLATE_API_URL: upUrl, TRANSLATE_API_KEY: 'test-key-' + sfx,
  }));
  ({ c: ctxOff, s: serverOff, b: baseOff } = await boot({ TRANSLATE_PROVIDER: 'none' }));
  ({ c: ctxTiny, s: serverTiny, b: baseTiny } = await boot({
    TRANSLATE_PROVIDER: 'libretranslate', TRANSLATE_API_URL: upUrl, RATE_LIMIT_TRANSLATE: '2',
  }));
  // Fail-closed instance: the key is required but not configured, so the provider must stay off.
  ({ c: ctxReq, s: serverReq, b: baseReq } = await boot({
    TRANSLATE_PROVIDER: 'libretranslate', TRANSLATE_API_URL: upUrl, TRANSLATE_REQUIRE_API_KEY: 'true',
  }));
  // Key optional (default) and not configured: requests go out without an api_key field.
  ({ c: ctxNoKey, s: serverNoKey, b: baseNoKey } = await boot({
    TRANSLATE_PROVIDER: 'libretranslate', TRANSLATE_API_URL: upUrl,
  }));
  api = makeApi(base); apiOff = makeApi(baseOff); apiTiny = makeApi(baseTiny);
  apiReq = makeApi(baseReq); apiNoKey = makeApi(baseNoKey);
});
after(async () => {
  for (const [c, s] of [[ctx, server], [ctxOff, serverOff], [ctxTiny, serverTiny], [ctxReq, serverReq], [ctxNoKey, serverNoKey]]) {
    await new Promise(r => s.close(r));
    await c.pool.end();
  }
  await new Promise(r => fakeLibre.close(r));
});

test('T0: language detection and cache-key normalisation', () => {
  assert.equal(detectLang('Hello world'), 'en');
  assert.equal(detectLang('مرحبا بالعالم'), 'ar');
  assert.equal(detectLang('Hello مرحبا'), 'mixed');
  assert.equal(detectLang('12345 😀 !!!'), 'unknown');
  assert.equal(normalizeText('  a  b\r\n\r\n\r\nc  '), 'a b\n\nc');
  assert.equal(cacheKey('en', 'ar', 'x'), cacheKey('en', 'ar', 'x'));
  assert.notEqual(cacheKey('en', 'ar', 'x'), cacheKey('ar', 'en', 'x'));
  assert.equal(cacheKey('en', 'ar', 'x').length, 64);
});

test('T1: without a provider the feature is unavailable (no fake translation, no button data)', async () => {
  const f = await apiOff('GET', '/api/features');
  assert.equal(f.status, 200);
  assert.equal(f.data.translation.enabled, false);
  assert.equal(f.data.translation.provider, 'none');
  const u = await register(apiOff, 'off');
  const r = await apiOff('POST', '/api/translate', { token: u.token, json: { text: 'Hello ' + sfx, target: 'ar' } });
  assert.equal(r.status, 503);
  assert.equal(r.data.error, 'translation_unavailable');

  const t = createTranslator({ pool: ctxOff.pool, env: { TRANSLATE_PROVIDER: 'libretranslate' }, log: { warn() {} } }); // missing URL
  assert.equal(t.enabled, false);
  await assert.rejects(() => t.translate({ text: 'x', target: 'ar' }), /translation_unavailable/);
});

test('T2: features exposes the configured provider; the endpoint requires a signed-in user', async () => {
  const f = await api('GET', '/api/features');
  assert.equal(f.data.translation.enabled, true);
  assert.equal(f.data.translation.provider, 'libretranslate');
  assert.equal(f.data.translation.external, false);
  assert.equal(f.data.translation.max_chars, 2000);
  const before = upstream.calls.length;
  const anon = await api('POST', '/api/translate', { json: { text: 'Hello ' + sfx, target: 'ar' } });
  assert.equal(anon.status, 401);
  assert.equal(upstream.calls.length, before, 'unauthenticated requests never reach the provider');
});

test('T3: English -> Arabic and Arabic -> English, cached by normalised text, provider called once', async () => {
  const u = await register(api, 'tr');
  const en = 'Hello from ' + sfx;
  const r1 = await api('POST', '/api/translate', { token: u.token, json: { text: en, target: 'ar' } });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.translated, '[ar] ' + en);
  assert.equal(r1.data.source_lang, 'en');
  assert.equal(r1.data.target_lang, 'ar');
  assert.equal(r1.data.cached, false);
  assert.equal(r1.data.same_language, undefined);
  const call = upstream.calls[upstream.calls.length - 1];
  assert.equal(call.body.q, en);
  assert.equal(call.body.source, 'en');
  assert.equal(call.body.target, 'ar');
  assert.equal(call.body.format, 'text');
  assert.equal(call.body.api_key, 'test-key-' + sfx);

  const callsAfterFirst = upstream.calls.length;
  // Whitespace-only differences must reuse the cached translation and never call the provider again.
  const r2 = await api('POST', '/api/translate', { token: u.token, json: { text: '  ' + en + '  \r\n', target: 'ar' } });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.cached, true);
  assert.equal(r2.data.translated, '[ar] ' + en);
  assert.equal(upstream.calls.length, callsAfterFirst, 'second request served from translation_cache');

  const ar = 'مرحبا من ' + 'ابتثجحخد'.slice(0, 3) + sfx.replace(/[0-9a-f]/g, d => '٠١٢٣٤٥٦٧٨٩'[parseInt(d, 16) % 10]);
  const r3 = await api('POST', '/api/translate', { token: u.token, json: { text: ar, target: 'en' } });
  assert.equal(r3.status, 200, JSON.stringify(r3.data));
  assert.equal(r3.data.source_lang, 'ar');
  assert.equal(r3.data.translated, '[en] ' + ar);
  assert.equal(r3.data.cached, false);

  const row = (await ctx.pool.query(
    'SELECT source_lang, target_lang, provider, hits, translated_text FROM translation_cache WHERE cache_key=$1',
    [cacheKey('en', 'ar', normalizeText(en))])).rows[0];
  assert.ok(row, 'translation row must be cached');
  assert.equal(row.source_lang, 'en');
  assert.equal(row.target_lang, 'ar');
  assert.equal(row.provider, 'libretranslate');
  assert.equal(row.hits, 1); // second request was a cache hit
  assert.equal(row.translated_text, '[ar] ' + en);
});

test('T4: text already in the target language is returned untouched without calling the provider', async () => {
  const u = await register(api, 'same');
  const before = upstream.calls.length;
  // Pure Arabic (no Latin letters): the previous fixed suffix would have made this mixed text.
  const ar = 'هذا تعليق عربي ' + 'ابتثجحخد'.slice(0, 3) + sfx.replace(/[0-9a-f]/g, d => '٠١٢٣٤٥٦٧٨٩'[parseInt(d, 16) % 10]);
  const r = await api('POST', '/api/translate', { token: u.token, json: { text: ar, target: 'ar' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.same_language, true);
  assert.equal(r.data.translated, ar);
  assert.equal(r.data.cached, false);
  assert.equal(upstream.calls.length, before, 'no provider call for same-language text');
  const noLetters = await api('POST', '/api/translate', { token: u.token, json: { text: '😀 123 👍', target: 'en' } });
  assert.equal(noLetters.status, 200);
  assert.equal(noLetters.data.same_language, true);
  assert.equal(noLetters.data.translated, '😀 123 👍');
  assert.equal(upstream.calls.length, before);
});

test('T5: mixed Arabic/English text is sent with source=auto and keeps both scripts in the result', async () => {
  const u = await register(api, 'mix');
  const mixed = 'Hello مرحبا ' + sfx;
  const r = await api('POST', '/api/translate', { token: u.token, json: { text: mixed, target: 'ar' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.source_lang, 'mixed');
  assert.equal(r.data.translated, '[ar] ' + mixed);
  const call = upstream.calls.find(c => c.body.q === mixed);
  assert.ok(call, 'provider must be called for mixed text');
  assert.equal(call.body.source, 'auto');
  assert.equal(call.body.target, 'ar');
});

test('T6: input validation (target, text, length)', async () => {
  const u = await register(api, 'val');
  const fr = await api('POST', '/api/translate', { token: u.token, json: { text: 'Bonjour ' + sfx, target: 'fr' } });
  assert.equal(fr.status, 400); assert.equal(fr.data.error, 'invalid_target');
  const empty = await api('POST', '/api/translate', { token: u.token, json: { text: '   ', target: 'en' } });
  assert.equal(empty.status, 400); assert.equal(empty.data.error, 'invalid_text');
  const none = await api('POST', '/api/translate', { token: u.token, json: { target: 'en' } });
  assert.equal(none.status, 400); assert.equal(none.data.error, 'invalid_text');
  const long = await api('POST', '/api/translate', { token: u.token, json: { text: 'a'.repeat(2001), target: 'ar' } });
  assert.equal(long.status, 413); assert.equal(long.data.error, 'text_too_long'); assert.equal(long.data.max, 2000);
});

test('T7: provider failure returns 502 and nothing is cached', async () => {
  const u = await register(api, 'fail');
  const text = 'UPSTREAM_FAIL_' + sfx;
  const before = upstream.calls.length;
  const r = await api('POST', '/api/translate', { token: u.token, json: { text, target: 'ar' } });
  assert.equal(r.status, 502);
  assert.equal(r.data.error, 'translation_failed');
  assert.ok(upstream.calls.length > before);
  const row = await ctx.pool.query('SELECT 1 FROM translation_cache WHERE cache_key=$1', [cacheKey('en', 'ar', normalizeText(text))]);
  assert.equal(row.rowCount, 0, 'failed translations must not be cached');
});

test('T8: simultaneous identical requests hit the provider once (in-flight de-duplication)', async () => {
  const u = await register(api, 'conc');
  const text = 'Concurrent sentence ' + sfx;
  upstream.delayFor = text;
  const before = upstream.calls.length;
  try {
    const [a, b] = await Promise.all([
      api('POST', '/api/translate', { token: u.token, json: { text, target: 'ar' } }),
      api('POST', '/api/translate', { token: u.token, json: { text, target: 'ar' } }),
    ]);
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    assert.equal(a.data.translated, '[ar] ' + text); assert.equal(b.data.translated, '[ar] ' + text);
    assert.equal(upstream.calls.length - before, 1, 'one provider call for two identical concurrent requests');
  } finally { upstream.delayFor = null; }
});

test('T9: translation never modifies the original post caption or comment body', async () => {
  const author = await register(api, 'pa');
  const reader = await register(api, 'pr');
  const cap = 'Original caption ' + sfx;
  const p = await api('POST', '/api/posts', { token: author.token, json: { kind: 'text', caption: cap } });
  assert.equal(p.status, 201, JSON.stringify(p.data));
  const comment = 'Original comment ' + sfx;
  const c = await api('POST', `/api/posts/${p.data.id}/comments`, { token: reader.token, json: { body: comment } });
  assert.equal(c.status, 201, JSON.stringify(c.data));

  const t1 = await api('POST', '/api/translate', { token: reader.token, json: { text: comment, target: 'ar' } });
  const t2 = await api('POST', '/api/translate', { token: reader.token, json: { text: cap, target: 'ar' } });
  assert.equal(t1.status, 200); assert.equal(t2.status, 200);

  const pRow = (await ctx.pool.query('SELECT caption FROM posts WHERE id=$1', [p.data.id])).rows[0];
  assert.equal(pRow.caption, cap);
  const cRow = (await ctx.pool.query('SELECT body FROM comments WHERE id=$1', [c.data.id])).rows[0];
  assert.equal(cRow.body, comment);
  const list = await api('GET', `/api/posts/${p.data.id}/comments`, { token: reader.token });
  assert.equal(list.data.find(x => x.id === c.data.id).body, comment);
});

test('T10: per-request translation budget (RATE_LIMIT_TRANSLATE) returns 429', async () => {
  const u = await register(apiTiny, 'lim');
  const one = await apiTiny('POST', '/api/translate', { token: u.token, json: { text: 'Limit one ' + sfx, target: 'ar' } });
  const two = await apiTiny('POST', '/api/translate', { token: u.token, json: { text: 'Limit two ' + sfx, target: 'ar' } });
  assert.equal(one.status, 200); assert.equal(two.status, 200);
  const three = await apiTiny('POST', '/api/translate', { token: u.token, json: { text: 'Limit three ' + sfx, target: 'ar' } });
  assert.equal(three.status, 429);
  assert.equal(three.data.error, 'too_many_requests');
});

test('T11: retention removes only stale cache rows', async () => {
  const k1 = cacheKey('en', 'ar', 'stale ' + sfx), k2 = cacheKey('en', 'ar', 'fresh ' + sfx);
  await ctx.pool.query(
    "INSERT INTO translation_cache(cache_key,source_lang,target_lang,provider,translated_text,last_used_at) VALUES($1,'en','ar','libretranslate','قديم', now() - interval '40 days'), ($2,'en','ar','libretranslate','جديد', now())",
    [k1, k2]);
  await cleanupCache(ctx.pool, 30);
  const left = (await ctx.pool.query('SELECT cache_key FROM translation_cache WHERE cache_key = ANY($1::text[])', [[k1, k2]])).rows.map(r => r.cache_key);
  assert.ok(!left.includes(k1), 'stale translation row removed');
  assert.ok(left.includes(k2), 'fresh translation row kept');
});

test('T12: MyMemory is flagged external with a lower length cap; validation is case-insensitive and strict', async () => {
  const t = createTranslator({ pool: ctx.pool, env: { TRANSLATE_PROVIDER: 'mymemory', TRANSLATE_MAX_CHARS: '2000' }, log: { warn() {} } });
  assert.equal(t.enabled, true);
  assert.equal(t.external, true);
  assert.equal(t.info().external, true, 'clients must be able to disclose that content leaves the server');
  assert.ok(t.maxChars <= 500, 'MyMemory queries are capped at 500 characters, got ' + t.maxChars);

  const u = await register(api, 'val2');
  const up = await api('POST', '/api/translate', { token: u.token, json: { text: 'Case target ' + sfx, target: 'AR' } });
  assert.equal(up.status, 200, 'target is case-insensitive: ' + JSON.stringify(up.data));
  const num = await api('POST', '/api/translate', { token: u.token, json: { text: 12345, target: 'ar' } });
  assert.equal(num.status, 400); assert.equal(num.data.error, 'invalid_text');
  const exact = 'x'.repeat(1999) + 'y';
  const edge = await api('POST', '/api/translate', { token: u.token, json: { text: exact, target: 'ar' } });
  assert.equal(edge.status, 200, 'a text of exactly 2000 characters is accepted');
});

test('T13: a cache hit reports the provider stored with the row, and never calls the configured provider', async () => {
  const text = 'Stored provider sentence ' + sfx;
  const key = cacheKey('en', 'ar', normalizeText(text));
  await ctx.pool.query(
    "INSERT INTO translation_cache(cache_key,source_lang,target_lang,provider,translated_text) VALUES($1,'en','ar','libretranslate','نص من المخزن') ON CONFLICT (cache_key) DO UPDATE SET provider='libretranslate', translated_text='نص من المخزن'",
    [key]);
  // A different (external) provider is configured, but the row is already cached: no network call is made.
  const my = createTranslator({ pool: ctx.pool, env: { TRANSLATE_PROVIDER: 'mymemory' }, log: { warn() {} } });
  const out = await my.translate({ text, target: 'ar' });
  assert.equal(out.cached, true);
  assert.equal(out.translated, 'نص من المخزن');
  assert.equal(out.provider, 'libretranslate', 'the cached row keeps its original provider label');
  await ctx.pool.query('DELETE FROM translation_cache WHERE cache_key=$1', [key]);
});

test('T14: TRANSLATE_REQUIRE_API_KEY=true without a key keeps the feature disabled (fail-closed)', async () => {
  const f = await apiReq('GET', '/api/features');
  assert.equal(f.status, 200);
  assert.equal(f.data.translation.enabled, false);
  assert.equal(f.data.translation.provider, 'none');
  const u = await register(apiReq, 'req');
  const beforeCalls = upstream.calls.length;
  const r = await apiReq('POST', '/api/translate', { token: u.token, json: { text: 'Require key ' + sfx, target: 'ar' } });
  assert.equal(r.status, 503);
  assert.equal(r.data.error, 'translation_unavailable');
  assert.equal(upstream.calls.length, beforeCalls, 'no keyless request reaches the provider when the key is required');
});

test('T15: without TRANSLATE_API_KEY the provider request carries no api_key field', async () => {
  const u = await register(apiNoKey, 'nokey');
  const text = 'Optional key sentence ' + sfx;
  const r = await apiNoKey('POST', '/api/translate', { token: u.token, json: { text, target: 'ar' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const call = upstream.calls[upstream.calls.length - 1];
  assert.equal(call.body.q, text);
  assert.equal(Object.prototype.hasOwnProperty.call(call.body, 'api_key'), false, 'api_key must be omitted, not blank');
});
