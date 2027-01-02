#!/usr/bin/env node
'use strict';
// One-shot B2 key activation for Staging without editing Render env vars by hand.
// - Logs in to SOCIA ADMIN (password + TOTP if enabled) on the target URL.
// - Reads the Key ID and Application Key straight from the clipboard (or hidden prompt fallback)
//   after you click the Copy button in the Backblaze B2 console.
// - Sends them once to POST /api/b2/credentials, which verifies the pair live with B2
//   (b2_authorize_account) and stores it encrypted in the DB only if B2 accepts it.
// - Never prints the key values, the admin password/token or the TOTP code.
//
// Usage: node scripts/b2/activate-key.js --url https://socia-staging-api.onrender.com
//        optional: --username <admin username>
const { spawnSync } = require('node:child_process');
const readline = require('node:readline');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
}
const base = (arg('url') || '').replace(/\/+$/, '');
if (!base) { console.error('Usage: node scripts/b2/activate-key.js --url <https://staging-url> [--username <admin>]'); process.exit(2); }
if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) {
  console.error('Refusing non-HTTPS URL (only localhost may use http).'); process.exit(2);
}

function promptLine(text) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(text, a => { rl.close(); resolve(a); });
  });
}
function promptHidden(text) {
  if (!process.stdin.isTTY) return promptLine(text);
  return new Promise(resolve => {
    const stdin = process.stdin;
    process.stdout.write(text);
    stdin.resume(); stdin.setRawMode(true); stdin.setEncoding('utf8');
    let val = '';
    const cleanup = () => { stdin.removeListener('data', onData); stdin.setRawMode(false); stdin.pause(); };
    const onData = ch => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') { cleanup(); process.stdout.write('\n'); return resolve(val); }
        if (c === '\u0003') { cleanup(); process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') { if (val) { val = val.slice(0, -1); process.stdout.write('\b \b'); } continue; }
        val += c; process.stdout.write('*');
      }
    };
    stdin.on('data', onData);
  });
}
function readClipboard() {
  let cmd, args;
  if (process.platform === 'win32') {
    cmd = 'powershell.exe';
    args = ['-NoProfile', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw'];
  } else if (process.platform === 'darwin') { cmd = 'pbpaste'; args = []; }
  else if (process.env.WAYLAND_DISPLAY) { cmd = 'wl-paste'; args = ['--no-newline']; }
  else { cmd = 'xclip'; args = ['-selection', 'clipboard', '-o']; }
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 5000 });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return null;
  return r.stdout;
}
async function getValue(label, fallback) {
  console.log('\n' + label);
  console.log('اضغط زر النسخ (Copy) في لوحة Backblaze B2 ثم اضغط Enter هنا (لن تُطبع القيمة).');
  if (process.stdin.isTTY) {
    const k = process.stdin.isTTY ? await promptLine('Enter بعد النسخ... ') : '';
    if (k === undefined) return '';
  }
  const clip = readClipboard();
  if (clip && clip.trim()) return clip;
  console.log('تعذّر قراءة الحافظة تلقائيًا؛ الصق القيمة هنا (لن تظهر):');
  return promptHidden('> ');
}

async function api(path, { method = 'GET', token, json } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  return { status: r.status, data };
}

(async () => {
  const username = (arg('username') || await promptLine('اسم مستخدم مالك SOCIA ADMIN: ')).trim();
  const password = await promptHidden('كلمة مرور مالك SOCIA ADMIN (لن تظهر): ');
  let login = await api('/api/admin/auth/login', { method: 'POST', json: { username, password } });
  if (login.status === 200 && login.data && login.data.twofa) {
    const code = (await promptHidden('رمز المصادقة الثنائية (TOTP) (لن يظهر): ')).replace(/\s+/g, '');
    login = await api('/api/admin/auth/2fa', { method: 'POST', json: { challenge: login.data.challenge, code } });
  }
  if (login.status !== 200 || !login.data || !login.data.token) {
    console.error('فشل تسجيل دخول الإدارة: HTTP ' + login.status + ' ' + ((login.data && login.data.error) || ''));
    process.exit(1);
  }
  const adminToken = login.data.token;

  const keyId = (await getValue('1) Key ID (25 حرفًا)', 'key_id')).replace(/[\r\n]+/g, '').trim();
  const appKey = (await getValue('2) Application Key (31 حرفًا)', 'app_key')).replace(/[\r\n]+/g, '').trim();
  if (!keyId || !appKey) { console.error('لم يتم الحصول على القيمتين.'); process.exit(1); }

  const res = await api('/api/b2/credentials', { method: 'POST', token: adminToken, json: { key_id: keyId, app_key: appKey } });
  if (res.status === 200 && res.data && res.data.ok) {
    const c = res.data.credentials || {};
    console.log('\nتم التفعيل بنجاح ✅');
    console.log('المصدر: ' + c.source + ' | key_id pattern_ok=' + c.key_id.pattern_ok + ' | app_key pattern_ok=' + c.app_key.pattern_ok);
    if (res.data.applied_candidate) console.log('تم اعتماد مرشّح مُصلَح: ' + res.data.applied_candidate);
    console.log('B2 native: HTTP ' + res.data.native.http_status + ' ' + res.data.native.code + ' | bucket_matches=' + res.data.native.bucket_matches);
    console.log('اختبر الآن GET /api/b2/diag ثم رفعًا حقيقيًا. لا حاجة لإعادة نشر.');
  } else {
    console.log('\nلم يُعتمد الزوج ❌ HTTP ' + res.status + ' ' + ((res.data && res.data.error) || ''));
    if (res.data && res.data.code) console.log('B2 code: ' + res.data.code);
    const showShape = (name, s) => {
      if (!s) return;
      console.log(name + ': length=' + s.length + ' charset_ok=' + s.charset_ok + ' other_chars=' + s.other_chars +
        ' other_details=' + JSON.stringify(s.other_details) + ' kind=' + s.kind + ' pattern_ok=' + s.pattern_ok);
    };
    if (res.data) { showShape('key_id', res.data.key_id); showShape('app_key', res.data.app_key); }
    if (res.data && res.data.candidate_kinds_tried) console.log('مرشّحات جُرّبت: ' + JSON.stringify(res.data.candidate_kinds_tried));
    console.log('أعد نسخ القيم من صف المفتاح نفسه في لوحة B2 (زر Copy) وشغّل السكربت مرة أخرى. لم يتغير شيء في الخادم.');
    process.exitCode = 1;
  }
})().catch(e => { console.error('خطأ: ' + ((e && e.message) || e)); process.exit(1); });
