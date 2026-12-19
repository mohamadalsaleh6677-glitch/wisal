'use strict';
// SOCIA — on-demand translation between Arabic and English.
//
// Design rules:
//  • Nothing is translated automatically. A translation is produced only when a signed-in user asks
//    for one specific text through POST /api/translate.
//  • Originals are never modified: this module only returns text and caches it in `translation_cache`
//    keyed by sha256(source|target|normalized text), so the same text is never sent to the provider twice.
//  • A real provider must be configured (TRANSLATE_PROVIDER). With no provider the feature reports
//    itself as unavailable and the UI hides the Translate button — there is no fake or dictionary
//    fallback.
//  • Supported providers:
//      - libretranslate : self-hosted LibreTranslate (free software) at TRANSLATE_API_URL
//                         (+ optional TRANSLATE_API_KEY). Content stays on hardware you control.
//                         TRANSLATE_REQUIRE_API_KEY=true makes that key mandatory: without it the
//                         provider is reported as unavailable (fail-closed) instead of sending
//                         keyless requests. It defaults to off so local dev and tests are unchanged.
//      - mymemory       : MyMemory public API free tier (third-party; content leaves the server).
//    Nothing in this file talks to a paid API.
//  • Text is never logged.
const crypto = require('crypto');

const LANGS = ['ar', 'en'];
const AR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const LATIN_RE = /[A-Za-z\u00C0-\u024F]/g;

function countScript(text) {
  const s = String(text == null ? '' : text);
  return { ar: (s.match(AR_RE) || []).length, en: (s.match(LATIN_RE) || []).length };
}

// 'ar' | 'en' | 'mixed' (both scripts present) | 'unknown' (no letters, e.g. emoji / digits only)
function detectLang(text) {
  const { ar, en } = countScript(text);
  if (!ar && !en) return 'unknown';
  if (ar >= 2 && en >= 2) return 'mixed';
  return ar > en ? 'ar' : 'en';
}

// Cache identity: whitespace differences (CRLF, trailing spaces, repeated blank lines) must not
// trigger a second provider call. The text sent to the provider is kept as typed.
function normalizeText(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cacheKey(sourceLabel, target, normalized) {
  return crypto.createHash('sha256').update(sourceLabel + '|' + target + '|' + normalized).digest('hex');
}

function clampInt(v, dflt, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(Math.max(Math.floor(n), min), max);
}

async function callLibreTranslate(env, text, source, target, timeoutMs) {
  const base = String(env.TRANSLATE_API_URL || '').trim().replace(/\/+$/, '');
  if (!base) throw Object.assign(new Error('missing_upstream_url'), { code: 'config' });
  const body = { q: text, source, target, format: 'text' };
  // Send the key only when it is actually configured; a blank value must not add "api_key": "".
  const apiKey = String(env.TRANSLATE_API_KEY || '').trim();
  if (apiKey) body.api_key = apiKey;
  const r = await fetch(base + '/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error('upstream_http_' + r.status);
  const d = await r.json().catch(() => null);
  if (!d || typeof d.translatedText !== 'string' || !d.translatedText.trim()) throw new Error('upstream_bad_response');
  return d.translatedText;
}

async function callMyMemory(env, text, source, target, timeoutMs) {
  const u = new URL('https://api.mymemory.translated.net/get');
  u.searchParams.set('q', text);
  u.searchParams.set('langpair', source + '|' + target);
  // MyMemory's free tier allows a larger daily quota when a contact e-mail is provided.
  if (env.TRANSLATE_CONTACT_EMAIL) u.searchParams.set('de', String(env.TRANSLATE_CONTACT_EMAIL));
  const r = await fetch(u, { method: 'GET', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error('upstream_http_' + r.status);
  const d = await r.json().catch(() => null);
  const status = d && d.responseStatus != null ? Number(d.responseStatus) : NaN;
  const out = d && d.responseData && typeof d.responseData.translatedText === 'string' ? d.responseData.translatedText : '';
  if (status !== 200 || !out.trim()) throw new Error('upstream_bad_response');
  // The free tier answers quota warnings with HTTP 200 and a warning string inside translatedText.
  if (/MYMEMORY WARNING|QUOTA/i.test(out)) throw new Error('upstream_quota');
  return out;
}

function createTranslator({ pool, env = {}, log = console } = {}) {
  const requested = String(env.TRANSLATE_PROVIDER || 'none').trim().toLowerCase();
  const configuredMaxChars = clampInt(env.TRANSLATE_MAX_CHARS, 2000, 100, 10000);
  const cacheDays = clampInt(env.TRANSLATE_CACHE_DAYS, 30, 1, 365);
  const timeoutMs = clampInt(env.TRANSLATE_TIMEOUT_MS, 8000, 1000, 30000);

  let provider = 'none';
  let disabledReason = null;
  if (requested === 'libretranslate') {
    const requireKey = String(env.TRANSLATE_REQUIRE_API_KEY || '').trim().toLowerCase() === 'true';
    const hasKey = !!String(env.TRANSLATE_API_KEY || '').trim();
    if (!String(env.TRANSLATE_API_URL || '').trim()) disabledReason = 'missing_upstream_url';
    else if (requireKey && !hasKey) disabledReason = 'missing_api_key';
    else provider = 'libretranslate';
  } else if (requested === 'mymemory') {
    provider = 'mymemory';
  } else if (requested !== 'none') {
    disabledReason = 'unknown_provider';
  }
  if (disabledReason && log && log.warn) log.warn('[translate] disabled:', disabledReason, '(provider=' + requested + ')');

  // MyMemory's public endpoint rejects long queries (roughly 500 bytes), so its effective limit is
  // capped; the client reads max_chars from /api/features and hides the button for longer texts.
  const maxChars = provider === 'mymemory' ? Math.min(configuredMaxChars, 500) : configuredMaxChars;
  const enabled = provider !== 'none';
  const external = provider === 'mymemory';
  const inflight = new Map();

  function info() {
    return { enabled, provider, external, target_langs: LANGS.slice(), max_chars: maxChars };
  }

  async function readCache(key) {
    try {
      const r = await pool.query(
        'UPDATE translation_cache SET hits = hits + 1, last_used_at = now() WHERE cache_key=$1 RETURNING translated_text, source_lang, provider', [key]);
      return r.rows[0] || null;
    } catch (e) {
      if (log && log.warn) log.warn('[translate] cache read failed:', String(e && e.message || e).slice(0, 80));
      return null;
    }
  }

  async function writeCache(key, sourceLabel, target, translated, usedProvider) {
    try {
      await pool.query(
        `INSERT INTO translation_cache(cache_key, source_lang, target_lang, provider, translated_text)
         VALUES($1,$2,$3,$4,$5)
         ON CONFLICT (cache_key) DO UPDATE SET translated_text=EXCLUDED.translated_text, provider=EXCLUDED.provider,
           source_lang=EXCLUDED.source_lang, last_used_at=now()`,
        [key, sourceLabel, target, usedProvider, translated]);
    } catch (e) {
      if (log && log.warn) log.warn('[translate] cache write failed:', String(e && e.message || e).slice(0, 80));
    }
  }

  async function callProvider(text, sourceLabel, target) {
    // LibreTranslate understands "auto" for mixed text; MyMemory needs an explicit source language
    // (the language of the words that are not already in the target language).
    if (provider === 'libretranslate') {
      return callLibreTranslate(env, text, sourceLabel === 'mixed' ? 'auto' : sourceLabel, target, timeoutMs);
    }
    return callMyMemory(env, text, sourceLabel === 'mixed' ? (target === 'ar' ? 'en' : 'ar') : sourceLabel, target, timeoutMs);
  }

  // translate({ text, target }) -> { translated, source_lang, target_lang, provider, cached, same_language? }
  // Throws on provider failure (the route maps that to 502 and nothing is cached).
  async function translate({ text, target }) {
    if (!enabled) throw Object.assign(new Error('translation_unavailable'), { code: 'unavailable' });
    if (!LANGS.includes(target)) throw Object.assign(new Error('invalid_target'), { code: 'invalid' });
    const typed = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
    const detected = detectLang(typed);
    const c = countScript(typed);

    // Decide the source language. If the text contains no words of the other language it is already
    // in the target language: return it unchanged without calling the provider or writing the cache.
    let sourceLabel;
    if (detected === 'ar' || detected === 'en' || detected === 'mixed') sourceLabel = detected;
    else sourceLabel = (target === 'ar' ? c.en : c.ar) > 0 ? (target === 'ar' ? 'en' : 'ar') : target;

    if (sourceLabel === target) {
      return { translated: typed, source_lang: target, target_lang: target, provider, cached: false, same_language: true };
    }

    const key = cacheKey(sourceLabel, target, normalizeText(typed));
    const hit = await readCache(key);
    // Report the provider that produced the cached row, not whatever is configured now.
    if (hit) return { translated: hit.translated_text, source_lang: hit.source_lang, target_lang: target, provider: hit.provider || provider, cached: true };

    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
      const out = await callProvider(typed, sourceLabel, target);
      const translated = String(out).trim();
      await writeCache(key, sourceLabel, target, translated, provider);
      return { translated, source_lang: sourceLabel, target_lang: target, provider, cached: false };
    })();
    inflight.set(key, job);
    try { return await job; } finally { inflight.delete(key); }
  }

  return { enabled, provider, external, maxChars, cacheDays, info, translate };
}

// Retention hook: drop cache rows that have not been reused within `cacheDays`.
async function cleanupCache(pool, cacheDays) {
  const days = clampInt(cacheDays, 30, 1, 365);
  const r = await pool.query(
    `DELETE FROM translation_cache WHERE id IN (
       SELECT id FROM translation_cache WHERE last_used_at < now() - ($1::int * interval '1 day') LIMIT 2000)`, [days]);
  return r.rowCount;
}

module.exports = { createTranslator, cleanupCache, detectLang, countScript, normalizeText, cacheKey, LANGS };
