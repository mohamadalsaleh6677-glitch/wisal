'use strict';
// Front-end translation controls. The actual functions are extracted from public/app.js and executed
// in a vm with small DOM/API stand-ins, so these tests exercise the shipping code (not a copy):
//   - which texts get a Translate button (other-language letters only, length limit, signed-in, provider on)
//   - on-demand only: nothing is requested until the button is clicked
//   - the result is rendered escaped, with dir="auto" so Arabic / English / mixed text reads correctly
//   - show / hide toggles reuse the stored translation (no repeated provider calls)
//   - in-flight guard, 503 (provider off) hides all controls, other errors allow retry
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = f => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
const APP = read('app.js');

const START = '/* ---------- on-demand translation (ar <-> en) ---------- */';
const END = '/* ---------- comments ---------- */';
const SECTION = (() => {
  const a = APP.indexOf(START), b = APP.indexOf(END, a);
  assert.ok(a > 0 && b > a, 'translation section must exist in app.js');
  return APP.slice(a, b);
})();

function loadDict() {
  const ctx = { window: {} };
  vm.runInNewContext(read('i18n.js'), ctx);
  return ctx.window.SOCIA_I18N;
}
const DICT = loadDict();

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function makeCtx(over) {
  const c = {
    lang: 'ar', signedIn: true, calls: [], toasts: [], apiImpl: null, cleared: 0, fetches: [], paint: [], rerenders: 0,
    IC: { translate: '<svg class="ic-tr"></svg>' },
    token: () => (c.signedIn ? 'tok' : null),
    tr: (k, v) => { let s = (DICT[c.lang] && DICT[c.lang][k]) || DICT.ar[k] || k; if (v) s = s.replace(/\{(\w+)\}/g, (_, n) => (v[n] != null ? v[n] : '')); return s; },
    esc, cssEsc: s => String(s).replace(/["\\]/g, '\\$&'),
    $$: () => [],
    toast: (m, k) => { c.toasts.push([m, k]); },
    document: { body: { classList: { contains: () => true } } },
    rerenderDynamic: () => { c.rerenders += 1; },
    fetch: (u) => { c.fetches.push(u); return Promise.resolve({ ok: true, json: () => Promise.resolve({ translation: { enabled: true, provider: 'libretranslate', external: false, max_chars: 2000 } }) }); },
    api: (p, m, body) => { c.calls.push({ p, m, body }); return c.apiImpl(p, m, body); },
    jsonOf: r => r.json().catch(() => null),
    ...over,
  };
  vm.createContext(c);
  vm.runInContext(SECTION + '\nthis.TR = TR; this.trNeeds = trNeeds; this.trControl = trControl; this.trInner = trInner; this.paintTr = paintTr; this.onTrClick = onTrClick; this.loadTrCfg = loadTrCfg;', c);
  return c;
}
const okApi = (translated, extra) => () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ translated, source_lang: 'en', target_lang: 'ar', cached: false, ...(extra || {}) }) });
const flush = () => new Promise(r => setTimeout(r, 15));

test('UI-T1: language check decides which text gets a Translate control', () => {
  const c = makeCtx();
  assert.equal(c.trNeeds('Hello world', 'ar'), true, 'English text in an Arabic UI is translatable');
  assert.equal(c.trNeeds('مرحبا بالعالم', 'ar'), false, 'Arabic text in an Arabic UI is not');
  assert.equal(c.trNeeds('مرحبا بالعالم', 'en'), true, 'Arabic text in an English UI is translatable');
  assert.equal(c.trNeeds('Hello world', 'en'), false);
  assert.equal(c.trNeeds('Hello مرحبا', 'ar'), true, 'mixed text still offers translation for its English part');
  assert.equal(c.trNeeds('Hello مرحبا', 'en'), true, 'mixed text still offers translation for its Arabic part');
  assert.equal(c.trNeeds('12345 😀 !!!', 'ar'), false, 'no letters, nothing to translate');
  assert.equal(c.trNeeds('a1', 'ar'), false, 'a single letter is not treated as a sentence');
  assert.equal(c.trNeeds('', 'ar'), false);
  assert.equal(c.trNeeds(null, 'en'), false);
});

test('UI-T2: no control at all when the provider is off, the user is signed out, or the text is already in the UI language', () => {
  let c = makeCtx();
  assert.equal(c.TR.cfg.enabled, false, 'disabled by default until /api/features says otherwise');
  assert.equal(c.trControl('p', '1', 'Hello world'), '', 'no provider -> no button');

  c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  assert.match(c.trControl('p', '1', 'Hello world'), /data-tr="p\|1"/);
  assert.equal(c.trControl('p', '2', 'مرحبا يا عالم'), '', 'same-language text gets no button');
  assert.equal(c.trControl('p', '3', 'x'.repeat(2001), ''), '', 'text above max_chars gets no button (server would answer 413)');
  c.signedIn = false;
  assert.equal(c.trControl('p', '1', 'Hello world'), '', 'signed-out visitors get no button');
});

test('UI-T3: labels follow the interface language (Arabic RTL UI / English LTR UI)', () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  const ar = c.trControl('c', '7', 'Nice photo');
  assert.match(ar, /class="tr-wrap" data-tr-wrap="c\|7"/);
  assert.match(ar, /class="tr-btn"[^>]*data-tr="c\|7"/);
  assert.match(ar, /<span>ترجمة<\/span>/);
  assert.match(ar, /aria-label="ترجمة النص"/);
  c.lang = 'en';
  const en = c.trControl('c', '8', 'صورة جميلة');
  assert.match(en, /<span>Translate<\/span>/);
  assert.match(en, /aria-label="Translate text"/);
  assert.match(c.trControl('p', '9', 'صورة جميلة', ' tr-post'), /class="tr-wrap tr-post"/);
});

test('UI-T4: clicking Translate calls POST /api/translate once, renders escaped text with dir="auto", and toggles hide/show without new calls', async () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  const original = 'Hello <b>world</b>';
  c.trControl('p', '42', original, ' tr-post');
  assert.equal(c.calls.length, 0, 'rendering a control never calls the provider (on-demand only)');
  c.apiImpl = okApi('مرحبا <img src=x onerror=alert(1)>');
  c.onTrClick('p|42');
  const item = c.TR.items['p|42'];
  assert.equal(item.status, 'loading');
  assert.match(c.trInner(item), /disabled aria-busy="true"/);
  assert.match(c.trInner(item), /جارٍ الترجمة/);
  await flush();
  assert.equal(c.calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(c.calls[0])), { p: '/api/translate', m: 'POST', body: { text: original, target: 'ar' } });
  assert.equal(item.status, 'done');
  const html = c.trInner(item);
  assert.match(html, /<div class="tr-text" dir="auto">/, 'translated text must carry dir="auto"');
  assert.ok(!/<img/.test(html) && html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'provider output is HTML-escaped');
  assert.match(html, /<span>إخفاء الترجمة<\/span>/);
  assert.equal(c.TR.memo['ar\u0000' + original].translated, 'مرحبا <img src=x onerror=alert(1)>', 'result memoised per target+text');

  // Collapse: the translation is hidden, the button offers to show it again, and no provider call is made.
  c.onTrClick('p|42');
  assert.equal(item.open, false);
  assert.equal(c.calls.length, 1);
  const closed = c.trInner(item);
  assert.ok(!closed.includes('tr-text') && closed.includes('عرض الترجمة'));
  // Expand again: still no new call.
  c.onTrClick('p|42');
  assert.equal(item.open, true);
  assert.equal(c.calls.length, 1);
  assert.match(c.trInner(item), /class="tr-text" dir="auto"/);
});

test('UI-T5: same text in a second place reuses the memo (no second request) and switching UI language targets the other language', async () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  c.apiImpl = okApi('[ar] Hello there');
  c.trControl('p', '1', 'Hello there');
  c.onTrClick('p|1');
  await flush();
  assert.equal(c.calls.length, 1);
  // Same text on another post: the control comes back already translated from the memo.
  const second = c.trControl('p', '2', 'Hello there');
  assert.match(second, /dir="auto">\[ar\] Hello there</);
  assert.equal(c.calls.length, 1, 'memo hit must not call the API again');
  // Switching the UI to English makes the item target English; text is now "already in English" -> no button.
  c.lang = 'en';
  assert.equal(c.trControl('p', '1', 'Hello there'), '');
  // And a memoised English translation is not shown for an Arabic target request.
  c.lang = 'ar';
  assert.match(c.trControl('p', '1', 'Hello there'), /\[ar\] Hello there/);
});

test('UI-T6: a click while the request is in flight is ignored (single request)', async () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  let release;
  c.apiImpl = () => new Promise(r => { release = () => r({ ok: true, status: 200, json: () => Promise.resolve({ translated: 'مرحبا' }) }); });
  c.trControl('c', '5', 'Hello');
  c.onTrClick('c|5');
  c.onTrClick('c|5');
  c.onTrClick('c|5');
  assert.equal(c.calls.length, 1);
  release();
  await flush();
  assert.equal(c.TR.items['c|5'].status, 'done');
  assert.equal(c.TR.items['c|5'].translated, 'مرحبا');
});

test('UI-T7: 503 (provider not configured) removes every control and shows an honest message — no fake translation', async () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  let cleared = 0;
  c.$$ = () => [{ set innerHTML(v) { if (v === '') cleared += 1; } }];
  c.apiImpl = () => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: 'translation_unavailable' }) });
  c.trControl('p', '9', 'Some English');
  c.onTrClick('p|9');
  await flush();
  assert.equal(c.TR.cfg.enabled, false, 'controls are switched off for the rest of the session');
  assert.equal(cleared, 1, 'existing wrappers are emptied');
  assert.equal(c.trControl('p', '10', 'More English'), '');
  assert.equal(c.toasts[c.toasts.length - 1][0], DICT.ar.trUnavailable);
  assert.equal(c.TR.items['p|9'].status, 'idle');
  assert.equal(c.TR.items['p|9'].translated, '', 'nothing is cached or displayed as a translation');
});

test('UI-T8: provider failure (502) keeps the original, reports an error, and allows a retry', async () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', max_chars: 2000 };
  let n = 0;
  c.apiImpl = () => {
    n += 1;
    return n === 1
      ? Promise.resolve({ ok: false, status: 502, json: () => Promise.resolve({ error: 'translation_failed' }) })
      : okApi('النسخة الثانية')();
  };
  c.trControl('p', '11', 'Try me');
  c.onTrClick('p|11');
  await flush();
  assert.equal(c.TR.items['p|11'].status, 'idle');
  assert.equal(c.TR.items['p|11'].translated, '');
  assert.equal(c.TR.cfg.enabled, true, 'a provider error does not disable the feature');
  assert.equal(c.toasts[c.toasts.length - 1][0], DICT.ar.trError);
  c.onTrClick('p|11');
  await flush();
  assert.equal(c.TR.items['p|11'].status, 'done');
  assert.equal(c.TR.items['p|11'].translated, 'النسخة الثانية');
  assert.equal(c.calls.length, 2);
});

test('UI-T9: loadTrCfg reads /api/features and only re-renders when the feature turns on', async () => {
  let c = makeCtx();
  await c.loadTrCfg();
  assert.equal(c.TR.cfg.enabled, true);
  assert.equal(c.TR.cfg.provider, 'libretranslate');
  assert.equal(c.TR.cfg.max_chars, 2000);
  assert.equal(c.fetches[0], '/api/features');
  assert.equal(c.rerenders, 1);
  await c.loadTrCfg();
  assert.equal(c.fetches.length, 1, 'the configuration is fetched once');

  c = makeCtx({ fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ translation: { enabled: false, provider: 'none', external: false, max_chars: 2000 } }) }) });
  await c.loadTrCfg();
  assert.equal(c.TR.cfg.enabled, false);
  assert.equal(c.TR.cfg.provider, 'none');
  assert.equal(c.rerenders, 0);
});

test('UI-T10: wiring — posts, captions, reel descriptions and comments all render trControl, and the click handler routes [data-tr]', () => {
  assert.match(APP, /esc\(p\.cap \|\| ''\) \+ '<\/div>' \+ trControl\('p', p\.id, p\.cap \|\| '', ' tr-post'\)/);
  assert.match(APP, /<b>' \+ esc\(p\.u\) \+ '<\/b><span dir="auto">' \+ tagsHTML\(p\.cap\) \+ '<\/span>' \+ trControl\('p', p\.id, p\.cap\)/);
  assert.match(APP, /'<div class="rcap" dir="auto">' \+ tagsHTML\(p\.cap\) \+ '<\/div>' \+ trControl\('p', p\.id, p\.cap\)/);
  assert.match(APP, /esc\(c\.t\) \+ '<\/span>' \+ trControl\('c', c\.id, c\.t\)/);
  assert.match(APP, /var trBtn = t\.closest\('\[data-tr\]'\);\s*\n\s*if \(trBtn\) \{ onTrClick\(trBtn\.getAttribute\('data-tr'\)\); return; \}/);
  assert.match(APP, /function enterApp\(\) \{\s*\n\s*document\.body\.classList\.add\('authed'\);\s*\n\s*loadTrCfg\(\);/);
  const css = read('styles.css');
  assert.match(css, /\.tr-text\{[^}]*unicode-bidi:plaintext/);
  assert.match(css, /\.tr-text\{[^}]*white-space:pre-wrap/);
  assert.match(css, /\.tr-box\{[^}]*border-inline-start:/, 'the accent border follows the reading direction');
  assert.match(css, /\.tr-wrap:empty\{display:none\}/);
});

test('UI-T11: aria state follows the control, external providers are disclosed, and a missing id gets no control', () => {
  const c = makeCtx();
  c.TR.cfg = { enabled: true, provider: 'libretranslate', external: false, max_chars: 2000 };
  assert.equal(c.trControl('c', null, 'Nice photo'), '', 'a missing id must not create a shared key');
  c.TR.memo['ar\u0000Nice photo'] = { translated: 'صورة جميلة', same: false };
  const done = c.trControl('c', '7', 'Nice photo');
  assert.match(done, /aria-expanded="true"/);
  assert.match(done, /aria-label="إخفاء الترجمة"/, 'the label describes the action, not always "Translate text"');
  assert.match(done, /<span>إخفاء الترجمة<\/span>/);
  assert.doesNotMatch(done, /trExternalNote|خدمة خارجية/, 'no external note for a self-hosted provider');
  c.TR.items['c|7'].open = false;
  const closed = c.trInner(c.TR.items['c|7']);
  assert.match(closed, /aria-expanded="false"/);
  assert.match(closed, /aria-label="عرض الترجمة"/);
  c.TR.items['c|7'].open = true;
  c.TR.cfg.external = true;
  const ext = c.trControl('c', '7', 'Nice photo');
  assert.match(ext, /class="tr-note">الترجمة تأتي من خدمة خارجية/, 'users are told when the text is sent to an external service');
});
