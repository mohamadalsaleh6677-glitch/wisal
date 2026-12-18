'use strict';
// Front-end i18n parity: every key exists in both Arabic and English with a non-empty string, every
// static data-i18n* key in index.html resolves, and every literal tr('key') in app.js resolves too.
// Keys built from a prefix (tr('notif' + type)) are recognised by their common prefix.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const PUBLIC = path.join(__dirname, '..', 'public');
const read = f => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

function loadDict() {
  const ctx = { window: {} };
  vm.runInNewContext(read('i18n.js'), ctx);
  return ctx.window.SOCIA_I18N;
}

test('i18n: Arabic and English dictionaries have identical, non-empty keys', () => {
  const d = loadDict();
  const ar = Object.keys(d.ar), en = Object.keys(d.en);
  assert.ok(ar.length > 600, 'dictionary unexpectedly small: ' + ar.length);
  assert.deepEqual(ar.slice().sort(), en.slice().sort());
  for (const k of ar) {
    assert.equal(typeof d.ar[k], 'string');
    assert.equal(typeof d.en[k], 'string');
    assert.ok(d.ar[k].trim().length > 0, 'empty Arabic value for ' + k);
    assert.ok(d.en[k].trim().length > 0, 'empty English value for ' + k);
  }
});

test('i18n: every data-i18n / -ph / -aria key in index.html exists in both languages', () => {
  const d = loadDict();
  const html = read('index.html');
  const keys = new Set();
  for (const m of html.matchAll(/data-i18n(?:-ph|-aria)?="([^"]+)"/g)) keys.add(m[1]);
  assert.ok(keys.size > 100, 'expected many static keys, found ' + keys.size);
  const missing = [...keys].filter(k => !(k in d.ar) || !(k in d.en));
  assert.deepEqual(missing, []);
});

test('i18n: every literal tr(key) in app.js resolves in both languages', () => {
  const d = loadDict();
  const app = read('app.js');
  const keys = new Set();
  for (const m of app.matchAll(/\btr\('([A-Za-z0-9_]+)'/g)) keys.add(m[1]);
  // Only keys that app.js actually builds by concatenation (tr('notif' + type)) may be a prefix.
  const dynamic = new Set();
  for (const m of app.matchAll(/\btr\('([A-Za-z0-9_]+)'\s*\+/g)) dynamic.add(m[1]);
  assert.ok(dynamic.size >= 3, 'expected the known dynamic prefix keys, found ' + [...dynamic].join(','));
  const missing = [...keys]
    .filter(k => !(k in d.ar) || !(k in d.en))
    .filter(k => ![...dynamic].some(p => k.startsWith(p)));
  assert.deepEqual(missing, []);
});

test('i18n: follow-request buttons and translation controls have real labels in both languages', () => {
  const d = loadDict();
  const keys = ['followAccept', 'followReject', 'translate', 'translateAria', 'trLoading', 'trShow', 'trHide',
    'trResultLabel', 'trSameLang', 'trUnavailable', 'trError', 'trRateLimited', 'trTooLong', 'trExternalNote'];
  for (const k of keys) {
    assert.ok(d.ar[k] && d.en[k], 'missing key ' + k);
    assert.notEqual(d.ar[k], d.en[k], k + ' must be localised separately for Arabic and English');
  }
  // The Accept / Reject buttons on follow-request notifications must use label keys, not raw key names.
  const app = read('app.js');
  assert.match(app, /data-freq="accept"[^>]*>' \+ esc\(tr\('followAccept'\)\)/);
  assert.match(app, /data-freq="reject"[^>]*>' \+ esc\(tr\('followReject'\)\)/);
});
