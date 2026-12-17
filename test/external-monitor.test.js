'use strict';
// Tests for the independent external monitor (runs outside the SOCIA process).
// Uses local fake health/webhook/heartbeat servers only — no network, no real secrets.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createExternalMonitor, sanitize } = require('../scripts/selfheal/external-monitor');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function listen(handler) {
  const srv = http.createServer(handler);
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { srv, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise(r => srv.close(r)) };
}

test('external monitor: healthy probe, then outage detected after threshold, cooldown reminder, recovery alert, auth headers and heartbeat', async () => {
  let mode = 'ok';
  let version = 'v1';
  const health = await listen((req, res) => {
    if (mode === 'ok') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'socia-backend', version, uptime_s: 10 })); }
    else if (mode === 'down') { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false })); }
    else if (mode === 'bad-service') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'something-else' })); }
    else { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('not-json'); }
  });
  const hooks = [], beats = [], auths = [];
  const webhook = await listen((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { auths.push(req.headers.authorization || null); hooks.push(JSON.parse(b)); res.writeHead(204); res.end(); }); });
  const heartbeat = await listen((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { beats.push({ token: req.headers['x-monitor-token'] || null, body: JSON.parse(b) }); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); }); });
  const dir = tmp('socia-ext-');
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const mon = createExternalMonitor({
    targetUrl: health.url + '/health', stateFile: path.join(dir, 'state.json'), logFile: path.join(dir, 'probe.log'),
    webhookUrl: webhook.url + '/hook', webhookToken: 'wh-secret-token', heartbeatUrl: heartbeat.url + '/hb', heartbeatToken: 'hb-secret-token',
    failThreshold: 2, timeoutMs: 1500, cooldownMs: 60000, now: () => clock,
    fetchImpl: (u, o) => fetch(u, o),
  });
  try {
    let r = await mon.checkOnce();
    assert.equal(r.ok, true); assert.equal(r.status, 'ok'); assert.equal(hooks.length, 0);
    assert.equal(beats.length, 1); assert.equal(beats[0].token, 'hb-secret-token'); assert.equal(beats[0].body.ok, true); assert.equal(beats[0].body.version, 'v1');

    // 1st failure: below threshold -> no alert, still not "down"
    mode = 'down'; clock += 60000;
    r = await mon.checkOnce();
    assert.equal(r.ok, false); assert.equal(r.consecutive_failures, 1); assert.equal(r.status, 'ok'); assert.equal(hooks.length, 0);

    // 2nd failure: threshold reached -> critical down alert with bearer auth
    clock += 60000;
    r = await mon.checkOnce();
    assert.equal(r.status, 'down'); assert.equal(r.alert, 'external.down'); assert.equal(hooks.length, 1);
    assert.equal(auths[0], 'Bearer wh-secret-token');
    assert.equal(hooks[0].event, 'external.down'); assert.equal(hooks[0].severity, 'critical'); assert.match(hooks[0].body, /المشكلة/);

    // 3rd failure within cooldown -> no duplicate alert
    clock += 1000;
    r = await mon.checkOnce();
    assert.equal(r.alert, null); assert.equal(hooks.length, 1); assert.equal(r.consecutive_failures, 3);

    // after cooldown -> one reminder
    clock += 61000;
    r = await mon.checkOnce();
    assert.equal(r.alert, 'external.still_down'); assert.equal(hooks.length, 2);

    // timeout/hang detection
    const hang = await listen(() => { /* never respond */ });
    const monHang = createExternalMonitor({ targetUrl: hang.url + '/health', stateFile: path.join(dir, 's2.json'), failThreshold: 1, timeoutMs: 300, now: () => clock });
    try {
      const rh = await monHang.checkOnce();
      assert.equal(rh.ok, false); assert.equal(rh.error, 'timeout_hang'); assert.equal(rh.status, 'down');
    } finally { await hang.close(); }

    // recovery: alert + status ok, failures reset
    mode = 'ok'; version = 'v2'; clock += 60000;
    r = await mon.checkOnce();
    assert.equal(r.ok, true); assert.equal(r.status, 'ok'); assert.equal(r.alert, 'external.recovery'); assert.equal(hooks.length, 3);
    assert.equal(hooks[2].event, 'external.recovery'); assert.equal(hooks[2].version, 'v2');
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(st.status, 'ok'); assert.equal(st.consecutive_failures, 0); assert.equal(st.total_failures, 4); assert.ok(st.total_checks >= 6);
    assert.ok(fs.readFileSync(path.join(dir, 'probe.log'), 'utf8').trim().split('\n').length >= 6);

    // wrong service name / invalid JSON are failures
    mode = 'bad-service'; r = await mon.checkOnce(); assert.equal(r.ok, false); assert.equal(r.error, 'unexpected_health_payload');
    mode = 'bad-json'; r = await mon.checkOnce(); assert.equal(r.ok, false); assert.equal(r.error, 'invalid_json');
  } finally {
    await health.close(); await webhook.close(); await heartbeat.close();
  }
});

test('external monitor: secrets are never written to state/log or alert payload; sanitize strips tokens and DB URLs', async () => {
  const health = await listen((req, res) => { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('down'); });
  const dir = tmp('socia-ext-sec-');
  const mon = createExternalMonitor({
    targetUrl: health.url + '/health?token=super-secret-url-token', stateFile: path.join(dir, 'state.json'), logFile: path.join(dir, 'probe.log'),
    webhookUrl: '', heartbeatUrl: '', failThreshold: 1, timeoutMs: 1000, fetchImpl: fetch,
  });
  try {
    const r = await mon.checkOnce();
    assert.equal(r.status, 'down');
    const all = fs.readFileSync(path.join(dir, 'state.json'), 'utf8') + fs.readFileSync(path.join(dir, 'probe.log'), 'utf8');
    assert.ok(!all.includes('super-secret-url-token'), 'target URL query must not be logged');
    assert.ok(!all.includes('hb-secret-token') && !all.includes('wh-secret-token'));
    assert.ok(!JSON.stringify(r.payload || {}).includes('super-secret-url-token'));
    assert.equal(sanitize('Bearer abc.def.ghi token=xyz postgres://u:p@host/db'), 'Bearer [redacted] token=[redacted] postgres://[redacted]');
  } finally { await health.close(); }
});

test('external monitor: CLI mode probes a local server and exits 0 with a one-line JSON summary', async () => {
  const health = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'socia-backend', version: 'cli-v' })); });
  const dir = tmp('socia-ext-cli-');
  const { execFile } = require('child_process');
  try {
    // async spawn so the in-process fake server can answer while the CLI runs
    const out = await new Promise((resolve, reject) => {
      execFile(process.execPath, [path.join(__dirname, '..', 'scripts', 'selfheal', 'external-monitor.js')], {
        env: { ...process.env, MONITOR_TARGET_URL: health.url + '/health', MONITOR_STATE_FILE: path.join(dir, 's.json'), MONITOR_HEARTBEAT_URL: '', MONITOR_WEBHOOK_URL: '' }, timeout: 10000, encoding: 'utf8',
      }, (err, stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve(stdout));
    });
    const j = JSON.parse(out.trim().split('\n').pop());
    assert.equal(j.ok, true); assert.equal(j.version, 'cli-v'); assert.equal(j.status, 'ok');
  } finally { await health.close(); }
});


test('webhook payload formats: discord {content}, slack {text}, generic JSON unchanged; supervised wrapper builds staging options', async () => {
  const { formatPayload } = require('../scripts/selfheal/webhook-format');
  const raw = { event: 'e', severity: 'critical', title: 'T', body: 'B' };
  assert.deepEqual(formatPayload(raw, ''), raw);
  assert.deepEqual(formatPayload(raw, 'json'), raw);
  assert.match(formatPayload(raw, 'discord').content, /CRITICAL.*T/);
  assert.ok(!('body' in formatPayload(raw, 'discord')));
  assert.match(formatPayload(raw, 'slack').text, /T/);
  assert.ok(!('event' in formatPayload(raw, 'slack')));

  // external monitor with discord format sends { content } to the webhook
  const hooks = [];
  const hook = await listen((req, res) => { let b = ''; req.on('data', c => b += c); req.on('end', () => { hooks.push(JSON.parse(b)); res.writeHead(204); res.end(); }); });
  const dir = tmp('socia-ext-fmt-');
  const mon = createExternalMonitor({ targetUrl: 'http://127.0.0.1:1/health', stateFile: path.join(dir, 's.json'), webhookUrl: hook.url, webhookFormat: 'discord', failThreshold: 1, timeoutMs: 700 });
  try {
    const r = await mon.checkOnce();
    assert.equal(r.alert, 'external.down'); assert.equal(hooks.length, 1);
    assert.ok(typeof hooks[0].content === 'string' && hooks[0].content.includes('external') === false && hooks[0].content.length > 10);
    assert.ok(!('source' in hooks[0]), 'discord payload must only contain content');
  } finally { await hook.close(); }

  // start-supervised options (staging-only entrypoint; Dockerfile and production untouched)
  const { makeOptions } = require('../scripts/selfheal/start-supervised');
  const o = makeOptions({ PORT: '10000', ALERT_WEBHOOK_URL: 'https://example.invalid/h', ALERT_WEBHOOK_FORMAT: 'slack', SOCIA_SUPERVISED: '1' });
  assert.equal(o.healthUrl, 'http://127.0.0.1:10000/health');
  assert.equal(o.webhookFormat, 'slack');
  assert.equal(o.env.SOCIA_SUPERVISED, '1');
  assert.ok(o.args[o.args.length - 1].endsWith(path.join('src', 'server.js')));
});
