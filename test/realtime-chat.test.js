'use strict';
// Realtime chat + groups + WebRTC signalling integration tests.
// Spins the real server on a disposable PostgreSQL database with Socket.IO attached and connects
// real socket clients (two/three separate accounts). Media itself (WebRTC) is exercised in the browser E2E.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { io } = require('socket.io-client');

const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) { console.error('Set DATABASE_URL to a disposable test database'); process.exit(1); }
const TEST_PASSWORD = crypto.randomBytes(12).toString('base64url');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const OGG = Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(40, 1)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40, 2)]);

const ENV = {
  DATABASE_URL: DB_URL, JWT_SECRET: crypto.randomBytes(24).toString('hex'), STORAGE_DRIVER: 'db',
  TRUST_PROXY: '0', NODE_ENV: 'test', APP_ORIGINS: 'http://127.0.0.1',
  UPLOAD_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'socia-rt-')),
  RATE_LIMIT_LOGIN: '500', RATE_LIMIT_REGISTER: '500', RATE_LIMIT_API: '100000', RATE_LIMIT_WRITE: '100000',
  CALL_RING_MS: '260',
};
const { createApp } = require('../src/server');
let ctx, srv, base;
const sockets = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function R(method, p, { token, json, form } = {}) {
  const h = {};
  if (token) h.Authorization = 'Bearer ' + token;
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const r = await fetch(base + p, { method, headers: h, body });
  const ct = r.headers.get('content-type') || '';
  let data = null;
  if (ct.includes('json')) data = await r.json();
  else if (!ct.startsWith('image/') && !ct.startsWith('video/') && !ct.startsWith('audio/')) data = await r.text();
  else data = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, data };
}
async function register(name) {
  const r = await R('POST', '/api/auth/register', { json: { username: name, password: TEST_PASSWORD, display_name: name } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data;
}
function connect(token) {
  return new Promise((resolve, reject) => {
    const s = io(base, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
    sockets.push(s);
    const t = setTimeout(() => reject(new Error('socket connect timeout')), 4000);
    s.on('connect', () => { clearTimeout(t); resolve(s); });
    s.on('connect_error', e => { clearTimeout(t); reject(e); });
  });
}
function waitEvent(sock, event, pred = () => true, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { sock.off(event, h); reject(new Error('timeout waiting for ' + event)); }, ms);
    function h(payload) { if (!pred(payload)) return; clearTimeout(t); sock.off(event, h); resolve(payload); }
    sock.on(event, h);
  });
}
function emitAck(sock, event, payload) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('ack timeout ' + event)), 4000);
    sock.emit(event, payload, res => { clearTimeout(t); resolve(res); });
  });
}
function form(fields, file) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
  if (file) f.append('media', new Blob([file.buf], { type: file.type }), file.name);
  return f;
}

before(async () => {
  ctx = await createApp(ENV);
  srv = http.createServer(ctx.app);
  ctx.realtime.attach(srv);
  await new Promise(res => srv.listen(0, '127.0.0.1', res));
  base = `http://127.0.0.1:${srv.address().port}`;
  await ctx.pool.query('TRUNCATE messages, notifications, calls, chat_groups, chat_group_members, conversation_prefs, user_blocks, users RESTART IDENTITY CASCADE');
});
after(async () => {
  for (const s of sockets) { try { s.disconnect(); } catch (e) {} }
  try { ctx.realtime.close(); } catch (e) {}
  await new Promise(res => srv.close(res));
  await ctx.pool.end();
});

test('realtime: instant delivery, delivered + read receipts, typing, offline queue and persistence', async () => {
  const A = await register('rt_ahmad'), B = await register('rt_bayan');
  const sa = await connect(A.token), sb = await connect(B.token);
  await sleep(60);

  // B is online → message stored AND delivered at once; B's socket gets it instantly
  const gotNew = waitEvent(sb, 'message:new', m => m.from_id === A.user.id);
  const gotDelivered = waitEvent(sa, 'message:delivered', p => p.by === B.user.id);
  const sent = await R('POST', '/api/messages', { token: A.token, json: { to_id: B.user.id, body: 'سلام فوري' } });
  assert.equal(sent.status, 201);
  const live = await gotNew;
  assert.equal(live.body, 'سلام فوري'); assert.equal(live.id, sent.data.id); assert.ok(live.delivered_at, 'delivered_at set when recipient is online');
  const dl = await gotDelivered;
  assert.deepEqual(dl.ids, [sent.data.id]);

  // typing indicator is relayed to the peer
  const typing = waitEvent(sb, 'typing', p => p.from === A.user.id);
  sa.emit('typing', { to: B.user.id });
  assert.equal((await typing).username, 'rt_ahmad');

  // B reads the conversation → A gets read receipt; DB row carries read_at
  const readEv = waitEvent(sa, 'message:read', p => p.by === B.user.id && p.ids.includes(sent.data.id));
  const rd = await R('POST', '/api/messages/read', { token: B.token, json: { with: A.user.id } });
  assert.equal(rd.status, 200); assert.equal(rd.data.count, 1);
  const rv = await readEv; assert.equal(rv.ids.length, 1);
  const conv = await R('GET', `/api/messages?with=${A.user.id}`, { token: B.token });
  assert.equal(conv.data.length, 1); assert.ok(conv.data[0].read_at); assert.ok(conv.data[0].delivered_at);

  // B disconnects → new message stays undelivered, creates a DB notification, then is delivered on reconnect
  sb.disconnect(); await sleep(120);
  const off = await R('POST', '/api/messages', { token: A.token, json: { to_id: B.user.id, body: 'وانت غير متصل' } });
  assert.equal(off.status, 201); assert.equal(off.data.delivered_at, null);
  let un = await R('GET', '/api/messages/unread', { token: B.token });
  assert.equal(un.data.total, 1); assert.equal(un.data.by_peer[A.user.id], 1);
  const n = await R('GET', '/api/notifications', { token: B.token });
  assert.ok(n.data.some(x => x.type === 'message' && x.actor_username === 'rt_ahmad'));
  const deliveredOnConnect = waitEvent(sa, 'message:delivered', p => p.by === B.user.id && p.ids.includes(off.data.id));
  const sb2 = await connect(B.token);
  await deliveredOnConnect;
  const conv2 = await R('GET', `/api/messages?with=${A.user.id}`, { token: B.token });
  assert.equal(conv2.data.length, 2); assert.ok(conv2.data[1].delivered_at); assert.equal(conv2.data[1].read_at, null);

  // threads list: last message + unread count; after read the unread count returns to 0
  const threads = await R('GET', '/api/messages/threads', { token: B.token });
  const th = threads.data.find(t => t.id === A.user.id);
  assert.equal(th.last_body, 'وانت غير متصل'); assert.equal(th.unread, 1);
  await R('POST', '/api/messages/read', { token: B.token, json: { with: A.user.id } });
  const threads2 = await R('GET', '/api/messages/threads', { token: B.token });
  assert.equal(threads2.data.find(t => t.id === A.user.id).unread, 0);

  // re-login with a fresh token + fresh socket still sees the whole history
  const again = await R('POST', '/api/auth/login', { json: { username: 'rt_bayan', password: TEST_PASSWORD } });
  assert.equal(again.status, 200);
  const conv3 = await R('GET', `/api/messages?with=${A.user.id}`, { token: again.data.token });
  assert.deepEqual(conv3.data.map(m => m.body), ['سلام فوري', 'وانت غير متصل']);
  await connect(again.data.token);

  // a fresh socket with a bogus token is rejected
  await assert.rejects(connect('not-a-token'));
});

test('attachments: images, video, audio recordings and generic files with strict validation', async () => {
  const A = await register('att_ahmad'), B = await register('att_bayan');
  const sb = await connect(B.token); await sleep(50);

  // image
  const imgEv = waitEvent(sb, 'message:new', m => m.from_id === A.user.id && m.kind === 'image');
  let r = await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '', reply_to: '' }, { buf: PNG, type: 'image/png', name: 'photo.png' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.kind, 'image'); assert.match(r.data.media_path, /^\/media\/[a-f0-9]+$/); assert.equal(r.data.media_name, 'photo.png');
  assert.match(r.data.media_url, /^\/media\/[a-f0-9]+\?e=\d+&s=[a-f0-9]{64}$/, 'chat attachments must be returned with a signed URL');
  const imgEvt = await imgEv;
  assert.equal(imgEvt.media_path, r.data.media_path);
  assert.equal(imgEvt.media_url, r.data.media_url);
  // Chat attachments are private: the bare path is not public, only the signed URL (or an authorized session) works.
  let media = await fetch(base + r.data.media_path);
  assert.equal(media.status, 404);
  media = await fetch(base + r.data.media_url);
  assert.equal(media.status, 200); assert.equal(media.headers.get('content-type'), 'image/png'); assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
  const imgMsgId = r.data.id;

  // audio recording (MediaRecorder Ogg/WebM are recognised by magic bytes / declared type)
  r = await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '', kind_hint: 'audio', duration: '7' }, { buf: OGG, type: 'audio/ogg', name: 'voice.ogg' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.kind, 'audio'); assert.equal(r.data.media_mime, 'audio/ogg'); assert.equal(r.data.duration_seconds, 7);
  r = await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '', kind_hint: 'audio', duration: '3.4' }, { buf: WEBM, type: 'audio/webm', name: 'voice.webm' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.kind, 'audio'); assert.equal(r.data.media_mime, 'audio/webm'); assert.equal(r.data.duration_seconds, 3);

  // video (mp4 magic bytes "ftypisom")
  const MP4 = Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(64, 3)]);
  r = await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: 'مقطع' }, { buf: MP4, type: 'video/mp4', name: 'clip.mp4' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.kind, 'video'); assert.equal(r.data.media_mime, 'video/mp4');

  // generic file: always stored/served as octet-stream, original name kept as metadata
  r = await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '' }, { buf: Buffer.from('hello file contents'), type: 'text/plain', name: 'notes.txt' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.kind, 'file'); assert.equal(r.data.media_mime, 'application/octet-stream'); assert.equal(r.data.media_name, 'notes.txt');
  media = await fetch(base + r.data.media_url);
  assert.equal(media.status, 200); assert.equal(media.headers.get('content-type'), 'application/octet-stream'); assert.equal(media.headers.get('x-content-type-options'), 'nosniff');

  // reply target is kept only when it belongs to this conversation
  const conv = await R('GET', `/api/messages?with=${A.user.id}`, { token: B.token });
  r = await R('POST', '/api/messages', { token: B.token, form: form({ to_id: A.user.id, body: 'رد على الصورة', reply_to: imgMsgId }) });
  assert.equal(r.status, 201); assert.equal(r.data.reply_to, imgMsgId);
  r = await R('POST', '/api/messages', { token: B.token, json: { to_id: A.user.id, body: 'رد', reply_to: 'not-a-message' } });
  assert.equal(r.status, 201); assert.equal(r.data.reply_to, null);
  assert.equal(conv.data.length, 5);

  // validation: empty message, fake image, oversized image, video without media
  assert.equal((await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '' }) })).status, 400);
  assert.equal((await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '', kind_hint: 'image' }, { buf: Buffer.from('plain text pretending'), type: 'text/plain', name: 'fake.png' }) })).status, 415);
  const big = Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024 + 10)]);
  assert.equal((await R('POST', '/api/messages', { token: A.token, form: form({ to_id: B.user.id, body: '' }, { buf: big, type: 'image/png', name: 'huge.png' }) })).status, 413);

  // delete my own message for everyone; the peer is notified and sees it masked; I cannot delete theirs
  const delEv = waitEvent(sb, 'message:deleted', p => p.id === imgMsgId);
  r = await R('DELETE', `/api/messages/${imgMsgId}`, { token: A.token });
  assert.equal(r.status, 200); await delEv;
  assert.equal((await R('DELETE', `/api/messages/${imgMsgId}`, { token: B.token })).status, 404);
  const afterDel = await R('GET', `/api/messages?with=${A.user.id}`, { token: B.token });
  const masked = afterDel.data.find(m => m.id === imgMsgId);
  assert.ok(masked.deleted_at); assert.equal(masked.body, ''); assert.equal(masked.media_path, null); assert.equal(masked.kind, 'deleted');
});

test('groups: create, realtime fan-out, unread/read, attachments, membership rules, leaving', async () => {
  const A = await register('grp_ahmad'), B = await register('grp_bayan'), C = await register('grp_sara');
  const sa = await connect(A.token), sb = await connect(B.token), sc = await connect(C.token); await sleep(60);

  // A creates a group with B; B is notified in real time
  const newEv = waitEvent(sb, 'group:new', g => g.name === 'أصدقاء الجامعة');
  let r = await R('POST', '/api/groups', { token: A.token, json: { name: 'أصدقاء الجامعة', member_ids: [B.user.id] } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const gid = r.data.id; assert.equal(r.data.member_count, 2); assert.equal(r.data.members.find(m => m.id === A.user.id).role, 'owner');
  await newEv;
  assert.equal((await R('POST', '/api/groups', { token: A.token, json: { name: '  ', member_ids: [] } })).status, 400);
  assert.equal((await R('POST', '/api/groups', { token: A.token, json: { name: 'x', member_ids: [999999] } })).status, 404);

  // A sends a text message → B receives it on the socket, unread increments until B reads
  const gmEv = waitEvent(sb, 'group:message', p => p.group_id === gid && p.message.body === 'أول رسالة في المجموعة');
  const selfEv = waitEvent(sa, 'group:message', p => p.group_id === gid && p.message.body === 'أول رسالة في المجموعة');
  r = await R('POST', `/api/groups/${gid}/messages`, { token: A.token, json: { body: 'أول رسالة في المجموعة' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const gm = await gmEv; await selfEv;
  assert.equal(gm.message.username, 'grp_ahmad'); assert.equal(gm.group_name, 'أصدقاء الجامعة');
  let gl = await R('GET', '/api/groups', { token: B.token });
  assert.equal(gl.data.find(g => g.id === gid).unread, 1);
  assert.equal((await R('POST', `/api/groups/${gid}/read`, { token: B.token })).status, 200);
  gl = await R('GET', '/api/groups', { token: B.token });
  assert.equal(gl.data.find(g => g.id === gid).unread, 0);

  // B replies with a photo attachment; A and B see the same conversation history
  const imgEv = waitEvent(sa, 'group:message', p => p.group_id === gid && p.message.kind === 'image');
  r = await R('POST', `/api/groups/${gid}/messages`, { token: B.token, form: form({ body: 'صورتنا' }, { buf: PNG, type: 'image/png', name: 'group.png' }) });
  assert.equal(r.status, 201, JSON.stringify(r.data)); assert.equal(r.data.kind, 'image'); await imgEv;
  const hist = await R('GET', `/api/groups/${gid}/messages`, { token: A.token });
  assert.deepEqual(hist.data.map(m => m.body), ['أول رسالة في المجموعة', 'صورتنا']);

  // outsider C cannot read or post; plain member B cannot rename or add people
  assert.equal((await R('GET', `/api/groups/${gid}`, { token: C.token })).status, 404);
  assert.equal((await R('GET', `/api/groups/${gid}/messages`, { token: C.token })).status, 404);
  assert.equal((await R('POST', `/api/groups/${gid}/messages`, { token: C.token, json: { body: 'دخيل' } })).status, 404);
  assert.equal((await R('PATCH', `/api/groups/${gid}`, { token: B.token, json: { name: 'اسم جديد' } })).status, 403);
  assert.equal((await R('POST', `/api/groups/${gid}/members`, { token: B.token, json: { user_ids: [C.user.id] } })).status, 403);

  // owner renames and adds C → both B and C are notified, C sees the group and can post
  const upEv = waitEvent(sb, 'group:updated', p => p.id === gid);
  const cNew = waitEvent(sc, 'group:new', g => g.id === gid);
  assert.equal((await R('PATCH', `/api/groups/${gid}`, { token: A.token, json: { name: 'أصدقاء الجامعة 2026' } })).status, 200);
  await upEv;
  r = await R('POST', `/api/groups/${gid}/members`, { token: A.token, json: { user_ids: [C.user.id, C.user.id, 999999] } });
  assert.equal(r.status, 200); assert.deepEqual(r.data.added, [C.user.id]); await cNew;
  const cList = await R('GET', '/api/groups', { token: C.token });
  assert.ok(cList.data.find(g => g.id === gid));
  const cMsg = waitEvent(sa, 'group:message', p => p.group_id === gid && p.message.from_id === C.user.id);
  r = await R('POST', `/api/groups/${gid}/messages`, { token: C.token, json: { body: 'مرحبا جميعًا' } });
  assert.equal(r.status, 201); await cMsg;

  // B is removed by the owner: B gets a removed event and immediately loses access
  const remEv = waitEvent(sb, 'group:removed', p => p.id === gid);
  r = await R('DELETE', `/api/groups/${gid}/members/${B.user.id}`, { token: A.token });
  assert.equal(r.status, 200); await remEv;
  assert.equal((await R('GET', `/api/groups/${gid}/messages`, { token: B.token })).status, 404);
  r = await R('DELETE', `/api/groups/${gid}/members/${A.user.id}`, { token: A.token });
  assert.equal(r.status, 200);
  const g2 = await R('GET', `/api/groups/${gid}`, { token: C.token });
  assert.equal(g2.status, 200); assert.equal(g2.data.owner_id, C.user.id); assert.equal(g2.data.role, 'owner');
  // last member leaves → group + its messages are removed
  r = await R('DELETE', `/api/groups/${gid}/members/${C.user.id}`, { token: C.token });
  assert.equal(r.status, 200); assert.equal(r.data.deleted, true);
  assert.equal((await R('GET', `/api/groups/${gid}`, { token: C.token })).status, 404);
  const leftover = await ctx.pool.query('SELECT count(*)::int n FROM messages WHERE group_id=$1', [gid]);
  assert.equal(leftover.rows[0].n, 0);
});

test('calls: real signalling flow (invite → accept → SDP/ICE relay → end), decline, missed, busy, block', async () => {
  const A = await register('call_ahmad'), B = await register('call_bayan'), C = await register('call_sara');
  const sa = await connect(A.token), sb = await connect(B.token), sc = await connect(C.token); await sleep(60);

  const cfg = await R('GET', '/api/calls/config', { token: A.token });
  assert.equal(cfg.status, 200); assert.ok(Array.isArray(cfg.data.iceServers) && cfg.data.iceServers[0].urls.length); assert.equal(cfg.data.turn_configured, false);

  // A calls B (audio): B's socket receives the incoming call with caller info
  const ring = waitEvent(sb, 'call:invite', p => p.kind === 'audio' && p.from.id === A.user.id);
  const inv = await emitAck(sa, 'call:invite', { to: B.user.id, kind: 'audio' });
  assert.equal(inv.ok, true); assert.equal(inv.callee_online, true);
  const ringP = await ring; assert.equal(ringP.callId, inv.callId); assert.equal(ringP.from.username, 'call_ahmad');
  // ringing row exists in the log
  let row = (await ctx.pool.query('SELECT * FROM calls WHERE id=$1', [inv.callId])).rows[0];
  assert.equal(row.status, 'ringing'); assert.equal(row.kind, 'audio');

  // one active call per person: A cannot start another, C cannot reach busy B
  assert.equal((await emitAck(sa, 'call:invite', { to: C.user.id, kind: 'audio' })).error, 'in_call');
  assert.equal((await emitAck(sc, 'call:invite', { to: B.user.id, kind: 'video' })).error, 'busy');

  // B accepts → A gets call:accepted + DB answered_at; then SDP offer/answer and ICE flow both ways
  const acc = waitEvent(sa, 'call:accepted', p => p.callId === inv.callId && p.by === B.user.id);
  const accAck = await emitAck(sb, 'call:accept', { callId: inv.callId });
  assert.equal(accAck.ok, true); await acc;
  row = (await ctx.pool.query('SELECT * FROM calls WHERE id=$1', [inv.callId])).rows[0];
  assert.equal(row.status, 'answered'); assert.ok(row.answered_at);

  const offerP = waitEvent(sb, 'rtc:offer', p => p.callId === inv.callId);
  sa.emit('rtc:offer', { callId: inv.callId, sdp: { type: 'offer', sdp: 'v=0\r\no=- test-offer' } });
  const offer = await offerP; assert.equal(offer.sdp.sdp, 'v=0\r\no=- test-offer'); assert.equal(offer.from, A.user.id);
  const answerP = waitEvent(sa, 'rtc:answer', p => p.callId === inv.callId);
  sb.emit('rtc:answer', { callId: inv.callId, sdp: { type: 'answer', sdp: 'v=0\r\no=- test-answer' } });
  assert.equal((await answerP).sdp.sdp, 'v=0\r\no=- test-answer');
  const iceP = waitEvent(sa, 'rtc:ice', p => p.callId === inv.callId);
  sb.emit('rtc:ice', { callId: inv.callId, candidate: { candidate: 'candidate:1 1 udp 2122260223 192.0.2.1 54400 typ host', sdpMid: '0', sdpMLineIndex: 0 } });
  assert.equal((await iceP).candidate.sdpMLineIndex, 0);
  const stateP = waitEvent(sb, 'call:state', p => p.callId === inv.callId);
  sa.emit('call:state', { callId: inv.callId, muted: true });
  assert.equal((await stateP).muted, true);

  // a third account cannot inject signalling into someone else's call
  let leaked = false; const spy = p => { if (p.callId === inv.callId) leaked = true; };
  sb.on('rtc:offer', spy);
  sc.emit('rtc:offer', { callId: inv.callId, sdp: { type: 'offer', sdp: 'evil' } });
  await sleep(120); sb.off('rtc:offer', spy);
  assert.equal(leaked, false);

  // A ends the call → both sides notified, row closed with duration, history shows it for both
  const endA = waitEvent(sa, 'call:ended', p => p.callId === inv.callId);
  const endB = waitEvent(sb, 'call:ended', p => p.callId === inv.callId);
  sa.emit('call:end', { callId: inv.callId });
  const [e1, e2] = await Promise.all([endA, endB]);
  assert.equal(e1.reason, 'ended'); assert.equal(e2.ended_by, A.user.id);
  row = (await ctx.pool.query('SELECT * FROM calls WHERE id=$1', [inv.callId])).rows[0];
  assert.equal(row.status, 'ended'); assert.ok(row.ended_at); assert.ok(row.duration_s >= 0);
  const histB = await R('GET', '/api/calls/history', { token: B.token });
  const h1 = histB.data.calls.find(c => c.id === inv.callId);
  assert.equal(h1.direction, 'in'); assert.equal(h1.status, 'ended'); assert.equal(h1.other_id, A.user.id); assert.equal(h1.kind, 'audio');

  // B declines a video call → A is told; row = declined
  const ring2 = waitEvent(sb, 'call:invite', p => p.kind === 'video');
  const inv2 = await emitAck(sa, 'call:invite', { to: B.user.id, kind: 'video' });
  assert.equal(inv2.ok, true); await ring2;
  const decP = waitEvent(sa, 'call:declined', p => p.callId === inv2.callId);
  sb.emit('call:decline', { callId: inv2.callId });
  await decP;
  row = (await ctx.pool.query('SELECT * FROM calls WHERE id=$1', [inv2.callId])).rows[0];
  assert.equal(row.status, 'declined');

  // caller cancels while ringing → canceled; nobody answered
  const ring3 = waitEvent(sb, 'call:invite', p => p.callId !== inv.callId && p.from.id === A.user.id && p.kind === 'audio');
  const inv3 = await emitAck(sa, 'call:invite', { to: B.user.id, kind: 'audio' });
  await ring3;
  const cancelP = waitEvent(sb, 'call:ended', p => p.callId === inv3.callId);
  sa.emit('call:end', { callId: inv3.callId });
  assert.equal((await cancelP).reason, 'canceled');

  // unanswered call rings out → missed for both, callee gets a notification and an unseen counter once
  const ring4 = waitEvent(sb, 'call:invite', p => p.kind === 'video' && p.from.id === A.user.id);
  const inv4 = await emitAck(sa, 'call:invite', { to: B.user.id, kind: 'video' });
  await ring4;
  const [missedA, missedB] = await Promise.all([
    waitEvent(sa, 'call:ended', p => p.callId === inv4.callId, 3000),
    waitEvent(sb, 'call:ended', p => p.callId === inv4.callId, 3000),
  ]);
  assert.equal(missedA.reason, 'missed'); assert.equal(missedB.reason, 'missed');
  row = (await ctx.pool.query('SELECT * FROM calls WHERE id=$1', [inv4.callId])).rows[0];
  assert.equal(row.status, 'missed');
  const notes = await R('GET', '/api/notifications', { token: B.token });
  assert.ok(notes.data.some(x => x.type === 'missed_call' && x.actor_username === 'call_ahmad'));
  const hb = await R('GET', '/api/calls/history', { token: B.token });
  assert.equal(hb.data.unseen_missed, 1); assert.equal(hb.data.calls[0].status, 'missed'); assert.equal(hb.data.calls[0].kind, 'video');
  // reading the history is idempotent: only the explicit "seen" acknowledgement consumes the badge
  const hb2 = await R('GET', '/api/calls/history', { token: B.token });
  assert.equal(hb2.data.unseen_missed, 1);
  const seen = await R('POST', '/api/calls/history/seen', { token: B.token });
  assert.equal(seen.status, 200); assert.equal(seen.data.unseen_missed, 0); assert.equal(seen.data.marked, 1);
  const hb3 = await R('GET', '/api/calls/history', { token: B.token });
  assert.equal(hb3.data.unseen_missed, 0);

  // calls to a non-existent account fail; after a block neither side can call the other
  assert.equal((await emitAck(sa, 'call:invite', { to: 999999, kind: 'audio' })).error, 'not_found');
  const blk = await R('POST', `/api/users/${encodeURIComponent('call_ahmad')}/block`, { token: B.token });
  assert.ok([200, 201].includes(blk.status), JSON.stringify(blk));
  assert.equal((await emitAck(sa, 'call:invite', { to: B.user.id, kind: 'audio' })).error, 'blocked');
  assert.equal((await emitAck(sb, 'call:invite', { to: A.user.id, kind: 'audio' })).error, 'blocked');
  // blocked call history is hidden from both
  const hAfter = await R('GET', '/api/calls/history', { token: B.token });
  assert.ok(!hAfter.data.calls.some(c => c.other_id === A.user.id));
});
