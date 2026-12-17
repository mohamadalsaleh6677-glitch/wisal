'use strict';
// M5 regression tests (front-end XSS):
//  1. The admin panel's self-repair renderer (#sysRepairs) must escape r.detail.error / r.detail.reason.
//     The audit flagged admin.js:811 ("extra"); the source currently wraps it in esc(extra) — these tests
//     pin that behaviour by evaluating the *actual* expression extracted from public/admin/admin.js.
//  2. The shared esc() helper in the admin script and the app script must neutralise HTML/attribute injection.
//  3. Static guard: no innerHTML / insertAdjacentHTML sink in public JS may interpolate a raw server error
//     field (detail.error / detail.reason) without esc().
//  4. The admin bundle stays syntactically valid and is still served (no regression from the fix).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const PUBLIC = path.join(__dirname, '..', 'public');
const ADMIN_JS = path.join(PUBLIC, 'admin', 'admin.js');
const APP_JS = path.join(PUBLIC, 'app.js');
const ADMIN_HTML = path.join(PUBLIC, 'admin', 'index.html');
const read = p => fs.readFileSync(p, 'utf8');

function loadAdminEsc() {
  const src = read(ADMIN_JS);
  const m = /var esc = function \(v\) \{[\s\S]*?\};/.exec(src);
  assert.ok(m, 'esc helper definition must exist in admin.js');
  const ctx = {};
  vm.runInNewContext(m[0] + '; this.esc = esc;', ctx);
  return ctx.esc;
}

function loadAppEsc() {
  const src = read(APP_JS);
  const m = /function esc\(s\) \{[\s\S]*?\n\}/.exec(src);
  assert.ok(m, 'esc helper definition must exist in app.js');
  const ctx = {};
  vm.runInNewContext(m[0] + '; this.esc = esc;', ctx);
  return ctx.esc;
}

const PAYLOADS = [
  '<img src=x onerror=alert(1)>',
  '"><script>alert(document.cookie)</script>',
  "' onmouseover='alert(1)",
  '</div><svg/onload=alert(1)>',
  '&lt;b&gt; & "quoted"',
];

test('admin esc() neutralises every HTML/attribute breakout payload', () => {
  const esc = loadAdminEsc();
  for (const p of PAYLOADS) {
    const out = String(esc(p));
    assert.ok(!/[<>]/.test(out), 'angle brackets must be encoded: ' + out);
    assert.ok(!/"/.test(out) && !/'/.test(out), 'quotes must be encoded: ' + out);
    if (p.includes('&')) assert.ok(out.includes('&amp;'), 'ampersand must be encoded');
  }
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(42), '42');
});

test('app esc() neutralises every HTML/attribute breakout payload', () => {
  const esc = loadAppEsc();
  for (const p of PAYLOADS) {
    const out = String(esc(p));
    assert.ok(!/[<>]/.test(out), 'angle brackets must be encoded: ' + out);
    assert.ok(!/"/.test(out) && !/'/.test(out), 'quotes must be encoded: ' + out);
  }
});

test('admin self-repair renderer escapes hostile repair detail (real expression from admin.js)', () => {
  const src = read(ADMIN_JS);
  // The exact statements that build #sysRepairs' "extra" text and insert it into the row.
  const extraDef = /var extra = (r\.detail && \(r\.detail\.error \|\| r\.detail\.reason\) \? [^;]+);/.exec(src);
  assert.ok(extraDef, 'the #sysRepairs "extra" expression must exist in admin.js');
  assert.match(src, /esc\(extra\)/, 'admin.js must wrap extra with esc() when building the #sysRepairs row');
  assert.ok(!/\+\s*extra\s*\+\s*'|'\s*\+\s*extra\s*\+\s*'/.test(src), 'raw + extra + concatenation must not exist');
  const esc = loadAdminEsc();
  const build = vm.runInNewContext('(function (r, esc) { var extra = ' + extraDef[1] + '; return esc(extra); })');
  for (const payload of PAYLOADS) {
    for (const r of [{ detail: { error: payload } }, { detail: { reason: payload } }]) {
      const out = String(build(r, esc));
      assert.ok(!/[<>]/.test(out), 'repair detail must be escaped in the DOM, got: ' + out);
      assert.ok(!/"/.test(out) && !/'/.test(out), 'quotes must be escaped in repair detail: ' + out);
    }
  }
  // Long values are truncated before escaping (keeps the row compact) and still escaped.
  const long = String(build({ detail: { error: 'x'.repeat(500) + '<script>' } }, esc));
  assert.ok(long.length <= 143, 'extra must be the separator plus at most 140 chars, got ' + long.length);
  // Benign detail still renders visibly (the panel is not broken by the escaping).
  assert.equal(String(build({ detail: { error: 'circuit open (3 failures)' } }, esc)), ' · circuit open (3 failures)');
  assert.equal(String(build({ detail: {} }, esc)), '');
});

test('no innerHTML sink in public JS interpolates raw server error fields without esc()', () => {
  const files = [APP_JS, path.join(PUBLIC, 'chat-v2.js'), path.join(PUBLIC, 'chat-icon.js'), ADMIN_JS];
  for (const f of files) {
    const src = read(f);
    const re = /(detail\.(?:error|reason)|\.last_error|\.lastError)\b/g;
    let m;
    while ((m = re.exec(src))) {
      // Skip the guarded expression itself (`r.detail.error || r.detail.reason`) and non-DOM uses.
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      const lineEnd = src.indexOf('\n', m.index);
      const line = src.slice(lineStart, lineEnd < 0 ? src.length : lineEnd);
      if (/^\s*(\/\/|\*)/.test(line)) continue; // comment
      const usesSink = /innerHTML|insertAdjacentHTML|outerHTML|\+\s*'/.test(line) || /return\s+'/.test(line);
      if (!usesSink) continue;
      if (/esc\([^)]*detail\.(?:error|reason)/.test(line) || /esc\(extra\)/.test(line)) continue;
      // The only allowed raw occurrence is as the input of esc(extra) on the next line.
      const rest = src.slice(m.index, m.index + 260);
      if (/esc\(extra\)/.test(rest)) continue;
      assert.fail(`${path.relative(PUBLIC, f)}: raw server error field reaches HTML near: ${line.trim().slice(0, 160)}`);
    }
  }
});

test('front-end bundles stay syntactically valid and the admin shell still loads them', () => {
  for (const f of [ADMIN_JS, APP_JS, path.join(PUBLIC, 'chat-v2.js'), path.join(PUBLIC, 'chat-icon.js')]) {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  }
  const html = read(ADMIN_HTML);
  assert.match(html, /<script src="\/admin\/admin\.js\?v=__ASSET_V__" defer><\/script>/);
  assert.match(html, /id="sysRepairs"/);
  const admin = read(ADMIN_JS);
  assert.match(admin, /id="sysRepairs"|'#sysRepairs'/);
  assert.match(admin, /function esc|var esc = function/);
});
