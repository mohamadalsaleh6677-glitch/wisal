'use strict';
// SOCIA performance harness — measures cold load, warm (service worker) load, feed scroll frame
// times, long tasks, heap/DOM size, transfer bytes and interaction latency on a throttled phone.
// Usage: node scripts/perf/measure.js <label> [baseUrl]
const { chromium } = require('/opt/freecode-tools/node_modules/playwright');
const fs = require('fs');
const path = require('path');

const LABEL = process.argv[2] || 'run';
const BASE = process.argv[3] || 'http://127.0.0.1:3210';
const OUT_DIR = path.join(__dirname, '..', '..', 'artifacts', 'perf');
const STATE = JSON.parse(fs.readFileSync('/tmp/perf-state.json', 'utf8'));

async function login() {
  const r = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: STATE.username, password: STATE.password }) });
  const d = await r.json();
  if (!d.token) throw new Error('login failed: ' + JSON.stringify(d));
  return d;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function run() {
  const auth = await login();
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-headless-shell', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  });
  await context.addInitScript(([tok, uname]) => {
    try {
      localStorage.setItem('socia_token', tok); localStorage.setItem('socia_user', uname); localStorage.setItem('socia_lang', 'ar');
      window.__lt = { longtasks: [] };
      try {
        new PerformanceObserver(list => { for (const e of list.getEntries()) window.__lt.longtasks.push(Math.round(e.duration)); }).observe({ entryTypes: ['longtask'] });
      } catch (e) {}
    } catch (e) {}
  }, [auth.token, auth.user.username]);

  const page = await context.newPage();
  const client = await context.newCDPSession(page);
  await client.send('Performance.enable');
  await client.send('Network.enable');
  await client.send('Emulation.setCPUThrottlingRate', { rate: 4 }); // emulate a mid/low-end phone CPU

  let net = { requests: 0, bytes: 0, js: 0, css: 0, img: 0, media: 0, doc: 0, api: 0, other: 0 };
  const byReq = new Map();
  client.on('Network.requestWillBeSent', e => { net.requests++; byReq.set(e.requestId, { url: e.request.url, type: e.type || 'Other' }); });
  client.on('Network.loadingFinished', e => {
    const b = e.encodedDataLength || 0; net.bytes += b;
    const info = byReq.get(e.requestId) || {}; const u = info.url || ''; const t = info.type || '';
    if (u.includes('/api/')) net.api += b;
    else if (t === 'Script' || /\.js(\?|$)/.test(u)) net.js += b;
    else if (t === 'Stylesheet' || /\.css(\?|$)/.test(u)) net.css += b;
    else if (t === 'Image') net.img += b;
    else if (t === 'Media') net.media += b;
    else if (t === 'Document') net.doc += b;
    else net.other += b;
  });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message || e)));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  const metrics = async () => {
    const { metrics: list } = await client.send('Performance.getMetrics');
    const m = {}; for (const x of list) m[x.name] = x.value;
    return { heapMB: +(m.JSHeapUsedSize / 1048576).toFixed(2), nodes: Math.round(m.Nodes || 0), listeners: Math.round(m.JSEventListeners || 0), layouts: Math.round(m.LayoutCount || 0), recalc: Math.round(m.RecalcStyleCount || 0) };
  };

  // ---------- 1) COLD LOAD (fresh browser profile, empty HTTP cache) ----------
  net = { requests: 0, bytes: 0, js: 0, css: 0, img: 0, media: 0, doc: 0, api: 0, other: 0 }; byReq.clear();
  const t0 = Date.now();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  const dclAt = Date.now() - t0;
  await page.waitForSelector('#feed .post', { timeout: 60000 });
  const feedAt = Date.now() - t0;
  await sleep(1200);
  const coldNet = { ...net };
  const cold = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0] || {};
    const paints = {}; for (const p of performance.getEntriesByType('paint')) paints[p.name] = Math.round(p.startTime);
    const lt = (window.__lt && window.__lt.longtasks) || [];
    return {
      ttfb: Math.round(n.responseStart || 0), dcl: Math.round(n.domContentLoadedEventEnd || 0), load: Math.round(n.loadEventEnd || 0),
      fcp: paints['first-contentful-paint'] || null, longtasks: lt.length, longtaskMs: lt.reduce((a, b) => a + b, 0), maxLongtask: lt.length ? Math.max(...lt) : 0,
      postsInDom: document.querySelectorAll('#feed .post').length, imgsInDom: document.querySelectorAll('#feed img').length,
      res: performance.getEntriesByType('resource').length,
    };
  });
  const coldRes = await metrics();
  const coldApi = await page.evaluate(async () => {
    const out = {};
    for (const p of ['/api/me', '/api/posts?limit=100', '/api/stories', '/api/notifications']) {
      const a = performance.now(); const r = await fetch(p, { headers: { Authorization: 'Bearer ' + localStorage.getItem('socia_token') } }); await r.text();
      out[p] = Math.round(performance.now() - a);
    }
    return out;
  });

  // ---------- 2) FEED SCROLL SMOOTHNESS (2.4s scripted scroll, sample rAF) ----------
  const scroll = await page.evaluate(async () => {
    const frames = []; let last = performance.now(); let stop = false;
    function loop(t) { frames.push(t - last); last = t; if (!stop) requestAnimationFrame(loop); }
    requestAnimationFrame(t => { last = t; requestAnimationFrame(loop); });
    const max = document.documentElement.scrollHeight - window.innerHeight;
    const steps = 48; const dur = 2400; const st = performance.now();
    await new Promise(res => {
      function step() {
        const k = Math.min(1, (performance.now() - st) / dur);
        window.scrollTo(0, Math.round(max * k));
        if (k < 1) requestAnimationFrame(step); else setTimeout(res, 300);
      }
      requestAnimationFrame(step);
    });
    stop = true; await new Promise(r => setTimeout(r, 80));
    const f = frames.slice(2).sort((a, b) => a - b);
    const avg = f.reduce((a, b) => a + b, 0) / Math.max(1, f.length);
    const p = q => f[Math.min(f.length - 1, Math.floor(f.length * q))] || 0;
    return { frames: f.length, avgMs: +avg.toFixed(1), fps: +(1000 / avg).toFixed(1), p50: +p(0.5).toFixed(1), p95: +p(0.95).toFixed(1), jankFrames: f.filter(x => x > 50).length, longtasks: ((window.__lt && window.__lt.longtasks) || []).length, domPosts: document.querySelectorAll('#feed .post').length };
  });

  // ---------- 3) INTERACTION (tap like → visual state) ----------
  const like = await page.evaluate(() => {
    const b = document.querySelector('#feed .post [data-act="like"]'); if (!b) return null;
    const t = performance.now(); b.click(); const sync = performance.now() - t;
    return { syncMs: +sync.toFixed(1), liked: b.classList.contains('liked') };
  });
  await sleep(300);

  // ---------- 4) TAB SWITCH: reels ----------
  const tReels = Date.now();
  await page.click('.bn-item[data-go="reels"]');
  await page.waitForSelector('#reelswrap .reel', { timeout: 30000 });
  const reelsAt = Date.now() - tReels;
  await sleep(700);
  const reelsState = await page.evaluate(() => ({ reels: document.querySelectorAll('#reelswrap .reel').length, videosWithSrc: document.querySelectorAll('#reelswrap video[src]').length, imgsLoading: document.querySelectorAll('img[loading="lazy"]').length }));
  await page.click('.bn-item[data-go="home"]');
  await sleep(400);

  // ---------- 5) WARM RELOAD (same profile: service worker + HTTP cache active) ----------
  await page.evaluate(() => { if (window.__lt) window.__lt.longtasks = []; });
  net = { requests: 0, bytes: 0, js: 0, css: 0, img: 0, media: 0, doc: 0, api: 0, other: 0 }; byReq.clear();
  const t1 = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#feed .post', { timeout: 60000 });
  const warmFeedAt = Date.now() - t1;
  await sleep(900);
  const warmNet = { ...net };
  const warm = await page.evaluate(() => {
    const n = performance.getEntriesByType('navigation')[0] || {};
    const paints = {}; for (const p of performance.getEntriesByType('paint')) paints[p.name] = Math.round(p.startTime);
    return { ttfb: Math.round(n.responseStart || 0), dcl: Math.round(n.domContentLoadedEventEnd || 0), load: Math.round(n.loadEventEnd || 0), fcp: paints['first-contentful-paint'] || null, sw: !!navigator.serviceWorker.controller, postsInDom: document.querySelectorAll('#feed .post').length, res: performance.getEntriesByType('resource').length };
  });
  const warmRes = await metrics();

  await browser.close();
  const result = {
    label: LABEL, at: new Date().toISOString(), base: BASE,
    cold: { ...cold, feedVisibleMs: feedAt, dclWallMs: dclAt, net: coldNet, mem: coldRes, api: coldApi },
    scroll, like, reels: { visibleMs: reelsAt, ...reelsState }, warm: { ...warm, feedVisibleMs: warmFeedAt, net: warmNet, mem: warmRes }, errors,
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, LABEL + '.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 1));
}
run().catch(e => { console.error('MEASURE FAIL', e); process.exit(1); });
