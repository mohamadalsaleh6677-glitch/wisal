/* ==========================================================================
   SOCIA — realtime chat v2 (self-contained; loaded after app.js, Socket.IO and chat-icon.js).
   Adds on top of the existing chat (never removes it):
     • instant messages over Socket.IO + delivered/read receipts + typing indicator
     • attachments (image, video, audio recording, generic file) + reply + delete for everyone
     • chat groups (create, members, leave/remove, group messages, unread)
     • real 1:1 WebRTC audio / video calls (incoming, active, mute, camera, end, decline, missed)
     • call history + notifications
   app.js keeps ownership of the rest of the app; it delegates chat rendering/sending to
   window.__cv2 only when this script is present.
   ========================================================================== */
(function () {
  'use strict';

  /* ---------- tiny helpers (app.js keeps its helpers private) ---------- */
  function $(s, r) { try { return (r || document).querySelector(s); } catch (e) { return null; } }
  function $$(s, r) { try { return Array.prototype.slice.call((r || document).querySelectorAll(s)); } catch (e) { return []; } }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function ls(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function tok() { return ls('socia_token'); }
  function lang() { return ls('socia_lang') === 'en' ? 'en' : 'ar'; }
  function T(k, v) {
    var d = window.SOCIA_I18N || {};
    var s = (d[lang()] && d[lang()][k]) || (d.ar && d.ar[k]) || k;
    if (v) s = String(s).replace(/\{(\w+)\}/g, function (_, n) { return v[n] != null ? v[n] : ''; });
    return s;
  }
  var toastT = null;
  function toast(msg, kind) {
    var el = $('#toast'); if (!el) return;
    el.textContent = msg; el.className = 'go' + (kind ? ' ' + kind : '');
    clearTimeout(toastT); toastT = setTimeout(function () { el.className = ''; }, 2600);
  }
  function api(path, method, body, isForm) {
    var h = {}; var t = tok(); if (t) h.Authorization = 'Bearer ' + t;
    var o = { method: method || 'GET', headers: h };
    if (body !== undefined && body !== null) {
      if (isForm) o.body = body;
      else { h['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    }
    return fetch(path, o);
  }
  function jsonOf(r) { return r.json().catch(function () { return null; }); }
  function callApi(method, path, body, isForm) {
    return api(path, method, body, isForm).then(function (r) {
      return jsonOf(r).then(function (d) { return { ok: r.ok, status: r.status, data: d || {} }; });
    });
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function hhmm(d) { var x = new Date(d); return isNaN(x.getTime()) ? '' : pad2(x.getHours()) + ':' + pad2(x.getMinutes()); }
  function fmtDur(s) { s = Math.max(0, Math.round(Number(s) || 0)); var m = Math.floor(s / 60); return pad2(m) + ':' + pad2(s % 60); }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1).replace(/\.0$/, '') + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  }
  function timeAgo(d) {
    var ms = Date.now() - new Date(d).getTime();
    var m = Math.floor(ms / 60000);
    if (!isFinite(m) || m < 1) return T('timeNow');
    if (m < 60) return T('timeMin', { n: m });
    var h = Math.floor(m / 60);
    if (h < 24) return T('timeHour', { n: h });
    return T('timeDay', { n: Math.floor(h / 24) });
  }
  function svg(inner) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + inner + '</svg>';
  }
  var G = {
    phone: svg('<path d="M5.2 3.6h3.1l1.5 4-2 1.4a12.4 12.4 0 0 0 5.6 5.6l1.4-2 4 1.5v3.1a2 2 0 0 1-2.2 2A16.4 16.4 0 0 1 3.2 5.8a2 2 0 0 1 2-2.2Z"/>'),
    hangup: svg('<path d="M3.2 14.6c4.6-4.4 12.9-4.4 17.6 0l-1.2 2.6a1.6 1.6 0 0 1-2.1.8l-2.3-1a1.6 1.6 0 0 1-1-1.6v-1a11.8 11.8 0 0 0-4.4 0v1a1.6 1.6 0 0 1-1 1.6l-2.3 1a1.6 1.6 0 0 1-2.1-.8Z"/>'),
    video: svg('<rect x="3" y="6.5" width="12.5" height="11" rx="3"/><path d="m15.5 10.6 5.5-3.2v9.2l-5.5-3.2z"/>'),
    videoOff: svg('<path d="M3.5 3.5l17 17"/><path d="M10.6 6.5h2a3 3 0 0 1 3 3v1.1l5.4-3.2v9.2l-3.3-2"/><path d="M15.5 15.2v.8a1.5 1.5 0 0 1-1.5 1.5H6a3 3 0 0 1-3-3v-5a3 3 0 0 1 2.2-2.9"/>'),
    mic: svg('<rect x="9" y="2.8" width="6" height="11.4" rx="3"/><path d="M5.4 11.2a6.6 6.6 0 0 0 13.2 0M12 17.8v3.4M8.6 21.2h6.8"/>'),
    micOff: svg('<path d="M3.5 3.5l17 17"/><path d="M9 5.2a3 3 0 0 1 6 1.2v5.2M15 14.6a3 3 0 0 1-5.6-1.9V9"/><path d="M5.4 11.2a6.6 6.6 0 0 0 10.2 5.6M18.6 11.2a6.5 6.5 0 0 1-.6 2.7M12 17.8v3.4M8.6 21.2h6.8"/>'),
    clip: svg('<path d="M20.2 11.3l-8.1 8.1a5.2 5.2 0 0 1-7.4-7.4l8.4-8.4a3.5 3.5 0 0 1 5 5l-8.3 8.3a1.8 1.8 0 0 1-2.6-2.6l7.5-7.5"/>'),
    image: svg('<rect x="3" y="4.5" width="18" height="15" rx="3"/><circle cx="8.6" cy="9.6" r="1.6"/><path d="m4 17 4.6-4.3a1.6 1.6 0 0 1 2.2 0L20 20"/>'),
    file: svg('<path d="M14 3H7.5A2.5 2.5 0 0 0 5 5.5v13A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V8z"/><path d="M14 3v5h5"/>'),
    users: svg('<circle cx="9" cy="8" r="3.4"/><path d="M2.8 20c.5-3.4 3-5.2 6.2-5.2s5.7 1.8 6.2 5.2"/><path d="M16 4.9a3.3 3.3 0 0 1 0 6.4M17.6 14.9c2 .6 3.3 2.3 3.6 5.1"/>'),
    check: svg('<path d="m5 12.6 4.6 4.6L19.2 7.4"/>'),
    checks: svg('<path d="m2.6 12.6 4 4L14.4 8.8"/><path d="m9.8 12.8 3.9 3.8 7.7-7.8"/>'),
    x: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
    clock: svg('<circle cx="12" cy="12" r="8.6"/><path d="M12 7.4V12l3 1.8"/>'),
    phoneIn: svg('<path d="M5.2 3.6h3.1l1.5 4-2 1.4a12.4 12.4 0 0 0 5.6 5.6l1.4-2 4 1.5v3.1a2 2 0 0 1-2.2 2A16.4 16.4 0 0 1 3.2 5.8a2 2 0 0 1 2-2.2Z"/><path d="M15 3.5h5.5M18 3.5v5.5"/>'),
    phoneOut: svg('<path d="M5.2 3.6h3.1l1.5 4-2 1.4a12.4 12.4 0 0 0 5.6 5.6l1.4-2 4 1.5v3.1a2 2 0 0 1-2.2 2A16.4 16.4 0 0 1 3.2 5.8a2 2 0 0 1 2-2.2Z"/><path d="M15 5.5 20.5 3.5 18.5 9"/>'),
    play: svg('<path d="M7 4.6 19 12 7 19.4z" fill="currentColor" stroke="none"/>'),
    reply: svg('<path d="M9.5 7 4 12l5.5 5"/><path d="M4.4 12h9.4a5.6 5.6 0 0 1 5.6 5.6V19"/>'),
    trash: svg('<path d="M4.5 7h15M9.5 7V4.8h5V7M6.8 7l.8 12.2A1.8 1.8 0 0 0 9.4 21h5.2a1.8 1.8 0 0 0 1.8-1.8L17.2 7"/>'),
    back: svg('<path d="m9 5 7 7-7 7"/>'),
    gear: svg('<circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l1.9-1.4-1.9-3.3-2.2.9a7 7 0 0 0-1.9-1.1L14.4 3.5h-3.8l-.4 2.4a7 7 0 0 0-1.9 1.1l-2.2-.9-1.9 3.3 1.9 1.4a7 7 0 0 0 0 2.4l-1.9 1.4 1.9 3.3 2.2-.9a7 7 0 0 0 1.9 1.1l.4 2.4h3.8l.4-2.4a7 7 0 0 0 1.9-1.1l2.2.9 1.9-3.3-1.9-1.4c.06-.4.1-.8.1-1.2Z"/>'),
    plus: svg('<path d="M12 5v14M5 12h14"/>')
  };

  /* ---------- state ---------- */
  var S = {
    booted: false, token: '', me: null, mePromise: null,
    socket: null, connected: false,
    threads: [], groups: [], users: {}, q: '',
    cur: null, replyTo: null, typing: null, typingT: null,
    rec: null, uploading: false,
    call: null, incoming: null, callCfg: null, ringT: null, lastTypingEmit: 0
  };
  var COLORS = ['linear-gradient(135deg,#8E2148,#300A19)', 'linear-gradient(135deg,#B8893E,#5C3A12)', 'linear-gradient(135deg,#5A1230,#2E0C1B)', 'linear-gradient(135deg,#B4678A,#4A1530)', 'linear-gradient(135deg,#C9A063,#5A3B14)', 'linear-gradient(135deg,#6E1839,#2A0A18)'];
  function colorFor(u) { var s = String(u || ''), h = 0; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return COLORS[h % COLORS.length]; }
  function initialOf(u) { var s = String(u || 'S').trim(); return (s[0] || 'S').toUpperCase(); }
  function byId(id) { return S.users[String(id)] || null; }
  function rememberUser(u) {
    if (!u || !u.username) return;
    var k = String(u.id || ''), ex = S.users[k] || {};
    S.users[k] = { id: u.id != null ? u.id : ex.id, username: u.username, display_name: u.display_name || ex.display_name || u.username, avatar_url: u.avatar_url != null ? u.avatar_url : (ex.avatar_url || null) };
  }
  function avInner(x) {
    x = x || {};
    return x.avatar_url ? '<img src="' + esc(x.avatar_url) + '" alt="">' : esc(initialOf(x.display_name || x.username));
  }
  function avStyle(x) { return 'background:' + colorFor((x && x.username) || ''); }

  /* ==========================================================================
     SOCKET.IO
     ========================================================================== */
  function connectSocket() {
    if (S.socket || !window.io || !tok()) return;
    var t = tok();
    var s = window.io({ path: '/socket.io', auth: { token: t }, transports: ['websocket', 'polling'], reconnection: true, reconnectionDelay: 800, reconnectionDelayMax: 5000 });
    S.socket = s;
    s.on('connect', function () { if (S.socket === s) { S.connected = true; } });
    s.on('disconnect', function () { if (S.socket === s) S.connected = false; });
    s.on('connect_error', function (e) { if (S.socket === s) S.connected = false; if (e && /session_expired|unauthorized|account_inactive/.test(String(e.message))) { try { s.disconnect(); } catch (x) {} if (S.socket === s) S.socket = null; } });
    s.on('message:new', onMessageNew);
    s.on('message:delivered', function (p) { onReceipt(p, false); });
    s.on('message:read', function (p) { onReceipt(p, true); });
    s.on('message:deleted', onMessageDeleted);
    s.on('typing', onTyping);
    s.on('notify', onNotify);
    s.on('group:new', onGroupNew); s.on('group:updated', onGroupUpdated); s.on('group:removed', onGroupRemoved); s.on('group:message', onGroupMessage);
    s.on('call:invite', onCallInvite); s.on('call:accepted', onCallAccepted); s.on('call:declined', onCallDeclined); s.on('call:ended', onCallEnded); s.on('call:state', onCallPeerState);
    s.on('rtc:offer', onRtcOffer); s.on('rtc:answer', onRtcAnswer); s.on('rtc:ice', onRtcIce);
  }
  function disconnectSocket() {
    if (S.socket) { try { S.socket.removeAllListeners(); S.socket.disconnect(); } catch (e) {} }
    S.socket = null; S.connected = false;
  }

  /* ==========================================================================
     MESSAGES LIST (#msgList) — groups + direct threads, unread, previews
     ========================================================================== */
  function kindShort(k) {
    return { image: T('cvKindImage'), video: T('cvKindVideo'), audio: T('cvKindAudio'), file: T('cvKindFile'), deleted: T('cvDeletedShort') }[k] || '';
  }
  function previewOf(kind, body, groupRow) {
    var pre = '';
    if (groupRow) {
      if (groupRow.last_from_id === S.me.id) pre = T('msgsYouPrefix');
      else if (groupRow.last_username) pre = '@' + groupRow.last_username + ': ';
    } else if (groupRow === false || groupRow == null) {
      // caller adds "You:" prefix for DMs itself
    }
    var text = kind === 'text' || !kind ? (body || '') : (kindShort(kind) + (body ? ' · ' + body : ''));
    return pre + text;
  }
  function loadThreads() {
    if (!tok()) return Promise.resolve();
    return api('/api/messages/threads').then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
      S.threads = Array.isArray(rows) ? rows : [];
      S.threads.forEach(function (t) { rememberUser({ id: t.id, username: t.username, display_name: t.display_name, avatar_url: t.avatar_url }); });
      renderList(); updateBadges();
    }).catch(function () {});
  }
  function loadGroups() {
    if (!tok()) return Promise.resolve();
    return api('/api/groups').then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
      S.groups = Array.isArray(rows) ? rows : [];
      renderList(); updateBadges();
    }).catch(function () {});
  }
  function loadLists() { return Promise.all([loadThreads(), loadGroups()]); }
  function renderThreads(q) { S.q = String(q || '').trim().toLowerCase(); renderList(); }
  function renderList() {
    var el = $('#msgList'); if (!el) return;
    var q = S.q;
    var gs = S.groups.slice().sort(function (a, b) { return new Date(b.last_at || b.created_at) - new Date(a.last_at || a.created_at); });
    var ts = S.threads.slice().sort(function (a, b) { return new Date(b.last_at) - new Date(a.last_at); });
    var gMatch = gs.filter(function (g) { return !q || String(g.name).toLowerCase().indexOf(q) > -1; });
    var tMatch = ts.filter(function (t) { return !q || String(t.username).toLowerCase().indexOf(q) > -1 || String(t.display_name || '').toLowerCase().indexOf(q) > -1; });
    if (!S.threads.length && !S.groups.length) {
      el.innerHTML = '<div class="empty"><span class="empty-ic">' + G.reply + '</span><b>' + esc(T('msgsEmptyTitle')) + '</b><span>' + esc(T('msgsEmptySub')) + '</span>' +
        '<div class="comm-actions"><button class="btn primary sm" type="button" data-empty-act="new-msg">' + esc(T('msgsNew')) + '</button></div></div>';
      return;
    }
    if (!gMatch.length && !tMatch.length) {
      el.innerHTML = '<div class="empty"><span class="empty-ic">' + G.clock + '</span><b>' + esc(T('exploreEmptyTitle')) + '</b><span>' + esc(T('exploreEmptySub')) + '</span></div>';
      return;
    }
    var html = '';
    if (gMatch.length) {
      html += '<div class="cv-sec"><span>' + esc(T('cvGroups')) + '</span></div>' + gMatch.map(function (g) {
        var prev = previewOf(g.last_kind || 'text', g.last_body || '', g);
        return '<button class="msgrow cv-thread' + (g.unread ? ' unread' : '') + '" type="button" data-cv-group="' + esc(g.id) + '">' +
          '<span class="av grp cv-av">' + G.users + '</span>' +
          '<span class="meta"><span class="mn">' + esc(g.name) + '</span><span class="mp">' + esc(prev || (T('cvMembersCount', { n: g.member_count }) + '')) + '</span></span>' +
          (g.unread ? '<span class="cv-unread">' + esc(g.unread > 99 ? '99+' : g.unread) + '</span>' : '') +
          '<span class="mt">' + esc(timeAgo(g.last_at || g.created_at)) + '</span></button>';
      }).join('');
    }
    if (tMatch.length) {
      if (gMatch.length) html += '<div class="cv-sec"><span>' + esc(T('cvDirect')) + '</span></div>';
      html += tMatch.map(function (t) {
        var prev = (t.last_from_me ? T('msgsYouPrefix') : '') + previewOf(t.last_kind || 'text', t.last_body || '', null);
        return '<button class="msgrow cv-thread' + (t.unread ? ' unread' : '') + '" type="button" data-cv-dm="' + esc(t.id) + '" data-uid="' + esc(t.id) + '">' +
          '<span class="av" style="' + avStyle(t) + '">' + avInner(t) + '</span>' +
          '<span class="meta"><span class="mn">' + esc(t.display_name || t.username) + '</span><span class="mp">' + esc(prev) + '</span></span>' +
          (t.unread ? '<span class="cv-unread">' + esc(t.unread > 99 ? '99+' : t.unread) + '</span>' : '') +
          '<span class="mt">' + esc(timeAgo(t.last_at)) + '</span></button>';
      }).join('');
    }
    el.innerHTML = html;
  }
  function updateBadges() {
    var total = 0;
    S.threads.forEach(function (t) { total += (t.unread || 0); });
    S.groups.forEach(function (g) { total += (g.unread || 0); });
    ['#topMsgDot', '#sideMsgDot'].forEach(function (s) { var d = $(s); if (d) d.classList.toggle('hidden', total <= 0); });
    var b = $('#cvCallsDot');
    if (b) { b.textContent = S.unseenMissed > 99 ? '99+' : String(S.unseenMissed || ''); b.classList.toggle('hidden', !S.unseenMissed); }
  }
  function threadOf(uid) { for (var i = 0; i < S.threads.length; i++) if (Number(S.threads[i].id) === Number(uid)) return S.threads[i]; return null; }
  function groupOf(gid) { for (var i = 0; i < S.groups.length; i++) if (S.groups[i].id === gid) return S.groups[i]; return null; }

  /* ==========================================================================
     MESSAGE RENDERING (#chatLog)
     ========================================================================== */
  function findMsg(cur, id) { if (!cur || !id) return null; for (var i = 0; i < cur.msgs.length; i++) if (cur.msgs[i].id === id) return cur.msgs[i]; return null; }
  function upsertMsg(cur, m) {
    if (!cur || !m || !m.id) return false;
    for (var i = 0; i < cur.msgs.length; i++) if (cur.msgs[i].id === m.id) { cur.msgs[i] = Object.assign({}, cur.msgs[i], m); return false; }
    cur.msgs.push(m);
    cur.msgs.sort(function (a, b) { return new Date(a.created_at) - new Date(b.created_at); });
    return true;
  }
  function replyQuote(m, cur) {
    if (!m.reply_to) return '';
    var r = findMsg(cur, m.reply_to);
    var who = r ? (r.from_id === S.me.id ? T('cvYou') : (r.display_name || r.username || '')) : '';
    var snip = r ? (r.deleted_at ? T('cvDeletedShort') : (r.body || kindShort(r.kind))) : T('cvReplyGone');
    return '<div class="cv-reply"><b>' + esc(who || T('cvReply')) + '</b><span>' + esc(String(snip).slice(0, 140)) + '</span></div>';
  }
  function mediaHTML(m) {
    if (!m.media_path) return '';
    if (m.kind === 'image') return '<img class="cv-img" src="' + esc(m.media_path) + '" alt="' + esc(m.media_name || T('cvKindImage')) + '" loading="lazy" data-cv-zoom="' + esc(m.media_path) + '">';
    if (m.kind === 'video') return '<video class="cv-vid" src="' + esc(m.media_path) + '" controls preload="metadata" playsinline></video>';
    if (m.kind === 'audio') return '<audio class="cv-audio" src="' + esc(m.media_path) + '" controls preload="metadata"></audio>';
    return '<a class="cv-file" href="' + esc(m.media_path) + '" download="' + esc(m.media_name || 'file') + '" target="_blank" rel="noopener">' +
      '<span class="cv-fic">' + G.file + '</span><span class="cv-fmeta"><b>' + esc(m.media_name || T('cvKindFile')) + '</b><span>' + esc(fmtSize(m.media_size)) + ' · ' + esc(T('cvDownload')) + '</span></span></a>';
  }
  function ticksHTML(m) {
    if (m.read_at) return '<span class="cv-ticks read" title="' + esc(T('cvRead')) + '">' + G.checks + '</span>';
    if (m.delivered_at) return '<span class="cv-ticks delivered" title="' + esc(T('cvDelivered')) + '">' + G.checks + '</span>';
    return '<span class="cv-ticks" title="' + esc(T('cvSent')) + '">' + G.check + '</span>';
  }
  function msgHTML(m, cur) {
    var me = m.from_id === S.me.id;
    var side = me ? 'me' : 'them';
    var del = !!m.deleted_at || m.kind === 'deleted';
    var isMedia = !del && ['image', 'video', 'audio', 'file'].indexOf(m.kind) > -1 && m.media_path;
    var mid = esc(m.id);
    var out = '<div class="cv-row ' + side + '" data-mid="' + mid + '">';
    if (cur.kind === 'group' && !me && !del) out += '<span class="cv-from">' + esc(m.display_name || m.username || '') + '</span>';
    if (del) {
      out += '<div class="bub ' + side + ' cv-deleted">' + esc(T('cvDeleted')) + '</div>';
    } else {
      out += '<div class="bub ' + side + (isMedia ? ' cv-media-bub' : '') + '">' + replyQuote(m, cur);
      if (isMedia) out += mediaHTML(m);
      if (m.body) out += '<div class="' + (isMedia ? 'cv-cap' : 'cv-body') + '">' + esc(m.body) + '</div>';
      out += '</div>';
    }
    out += '<div class="cv-meta"><span>' + esc(hhmm(m.created_at)) + '</span>' + (cur.kind === 'dm' && me ? ticksHTML(m) : '') + '</div>';
    if (!del) {
      out += '<div class="cv-act"><button type="button" data-cv-reply="' + mid + '">' + esc(T('cvReply')) + '</button>' +
        (me ? '<button type="button" data-cv-del="' + mid + '">' + esc(T('cvDelete')) + '</button>' : '') + '</div>';
    }
    return out + '</div>';
  }
  function typingVisible() { return !!(S.typing && S.typing.until > Date.now() && S.cur && S.cur.kind === 'dm' && S.cur.uid === S.typing.uid); }
  function render() {
    var cur = S.cur, log = $('#chatLog'); if (!log || !cur) return;
    if (!cur.loaded) { log.innerHTML = '<div class="bub notice">' + esc(T('chatLoading')) + '</div>'; return; }
    if (cur.error) { log.innerHTML = '<div class="bub notice">' + esc(cur.error === 'blocked' ? T('cvBlockedChat') : T('chatError')) + '</div>'; return; }
    if (!cur.msgs.length) log.innerHTML = '<div class="bub notice">' + esc(T('chatEmpty')) + '</div>';
    else log.innerHTML = cur.msgs.map(function (m) { return msgHTML(m, cur); }).join('');
    if (typingVisible()) log.insertAdjacentHTML('beforeend', '<div class="cv-typing" id="cvTyping"><i></i><i></i><i></i><span>' + esc(T('cvTyping')) + '</span></div>');
    log.scrollTop = log.scrollHeight;
    renderReplyBar();
    syncComposer();
  }
  function renderReplyBar() {
    var bar = $('#cvReplyBar'); if (!bar) return;
    var m = S.replyTo;
    if (!m || !S.cur) { bar.classList.add('cv-hide'); bar.innerHTML = ''; return; }
    var who = m.from_id === S.me.id ? T('cvYou') : (m.display_name || m.username || '');
    var snip = m.deleted_at ? T('cvDeletedShort') : (m.body || kindShort(m.kind));
    bar.innerHTML = '<div class="cv-rb-meta"><b>' + esc(T('cvReplyingTo', { name: who })) + '</b><span>' + esc(String(snip).slice(0, 140)) + '</span></div>' +
      '<button type="button" id="cvReplyCancel" aria-label="' + esc(T('cancel')) + '">' + G.x + '</button>';
    bar.classList.remove('cv-hide');
  }
  function syncComposer() {
    var cur = S.cur;
    var group = !!(cur && cur.kind === 'group');
    ['#cvCallAudio', '#callBtn'].forEach(function (s) { var el = $(s); if (el) el.classList.toggle('cv-hide', group); });
    var ce = $('#ciEditBtn'); if (ce) ce.style.display = group ? 'none' : '';
    var gi = $('#cvGroupInfoBtn'); if (gi) gi.classList.toggle('cv-hide', !group);
  }
  function setChatHeader() {
    var cur = S.cur; if (!cur) return;
    var av = $('#chatAv'), name = $('#chatName'), sub = $('#chatSub');
    if (cur.kind === 'group') {
      var g = groupOf(cur.gid) || {};
      if (av) { av.className = 'av grp cv-av'; av.removeAttribute('style'); av.innerHTML = G.users; }
      if (name) { name.textContent = cur.name || g.name || ''; name.removeAttribute('data-uid'); }
      if (sub) sub.textContent = T('cvMembersCount', { n: (cur.members && cur.members.length) || g.member_count || 0 });
    } else {
      var u = byId(cur.uid) || { username: cur.username, display_name: cur.name, avatar_url: cur.avatar_url };
      if (av) { av.className = 'av'; av.style.background = colorFor(u.username); av.innerHTML = avInner(u); }
      if (name) { name.textContent = cur.name || u.display_name || u.username; name.setAttribute('data-uid', String(cur.uid)); }
      if (sub) sub.textContent = '@' + (cur.username || u.username || '');
    }
    syncComposer();
  }

  /* ==========================================================================
     READ RECEIPTS
     ========================================================================== */
  function chatVisible() { var ov = $('#ov-chat'); return !!(ov && ov.classList.contains('on')) && !document.hidden; }
  function markRead() {
    var cur = S.cur; if (!cur || !cur.loaded || !chatVisible() || !tok()) return;
    if (cur.kind === 'dm') {
      var now = new Date().toISOString(), changed = false;
      cur.msgs.forEach(function (m) { if (m.from_id !== S.me.id && !m.deleted_at && !m.read_at) { m.read_at = now; m.delivered_at = m.delivered_at || now; changed = true; } });
      var t = threadOf(cur.uid); if (t) t.unread = 0;
      api('/api/messages/read', 'POST', { with: cur.uid }).catch(function () {});
      if (changed) { renderList(); updateBadges(); }
    } else {
      var g = groupOf(cur.gid); if (g) g.unread = 0;
      api('/api/groups/' + encodeURIComponent(cur.gid) + '/read', 'POST', {}).catch(function () {});
      renderList(); updateBadges();
    }
  }

  /* ==========================================================================
     OPEN CHAT (DM / group)
     ========================================================================== */
  function openDm(username, uid) {
    if (!username || !tok()) { if (!tok()) toast(T('loginFirst'), 'err'); return; }
    var num = Number(uid);
    if (!uid || !num) {
      fetch('/api/search?q=' + encodeURIComponent(username)).then(jsonOf).then(function (us) {
        var hit = (us || []).filter(function (u) { return u.username === username; })[0];
        if (hit) { rememberUser(hit); openDm(username, hit.id); }
      }).catch(function () {});
      return;
    }
    if (!byId(num)) rememberUser({ id: num, username: username, display_name: username });
    $('#ov-newmsg').classList.remove('on'); $('#ov-msgs').classList.remove('on');
    openDmById(num);
  }
  function openDmById(uid) {
    var u = byId(uid) || { username: String(uid), display_name: String(uid) };
    var cur = { kind: 'dm', uid: Number(uid), username: u.username, name: u.display_name || u.username, msgs: [], loaded: false, error: false };
    S.cur = cur; S.replyTo = null; S.typing = null; stopRecording(true);
    setChatHeader(); render();
    $('#ov-chat').classList.add('on');
    api('/api/messages?with=' + encodeURIComponent(uid)).then(function (r) {
      if (r.status === 403) { var e = new Error('blocked'); e.blocked = true; throw e; }
      if (!r.ok) throw new Error('http');
      return r.json();
    }).then(function (rows) {
      if (S.cur !== cur) return;
      cur.msgs = Array.isArray(rows) ? rows : []; cur.loaded = true; render(); markRead();
    }).catch(function (e) {
      if (S.cur !== cur) return;
      cur.msgs = []; cur.loaded = true; cur.error = e && e.blocked ? 'blocked' : true; render();
    });
  }
  function openGroup(gid) {
    if (!tok()) { toast(T('loginFirst'), 'err'); return; }
    var g = groupOf(gid) || {};
    var cur = { kind: 'group', gid: gid, name: g.name || '', msgs: [], loaded: false, error: false, members: [], role: null };
    S.cur = cur; S.replyTo = null; S.typing = null; stopRecording(true);
    $('#ov-msgs').classList.remove('on');
    setChatHeader(); render();
    $('#ov-chat').classList.add('on');
    api('/api/groups/' + encodeURIComponent(gid)).then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); }).then(function (info) {
      if (S.cur !== cur) return;
      cur.name = info.name || cur.name; cur.members = info.members || []; cur.role = info.role; cur.owner_id = info.owner_id; setChatHeader();
    }).catch(function () { if (S.cur === cur) { cur.error = true; render(); } });
    api('/api/groups/' + encodeURIComponent(gid) + '/messages').then(function (r) {
      if (r.status === 404) { var e = new Error('gone'); e.gone = true; throw e; }
      if (!r.ok) throw new Error('http'); return r.json();
    }).then(function (rows) {
      if (S.cur !== cur) return;
      cur.msgs = Array.isArray(rows) ? rows : []; cur.loaded = true; render(); markRead();
    }).catch(function (e) {
      if (S.cur !== cur) return;
      cur.msgs = []; cur.loaded = true; cur.error = e && e.gone ? 'gone' : true; render();
    });
  }
  function closeChat() { stopRecording(true); S.cur = null; S.replyTo = null; var ov = $('#ov-chat'); if (ov) ov.classList.remove('on'); }

  /* ==========================================================================
     SENDING — text, attachments, voice recording, reply, delete, typing
     ========================================================================== */
  function send() {
    var inp = $('#chatIn'), cur = S.cur;
    if (!cur || !inp) return;
    if (!tok()) { toast(T('loginFirst'), 'err'); return; }
    var txt = inp.value.trim();
    if (!txt) return;
    var btn = $('#chatSend'); if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    var p = cur.kind === 'group'
      ? postForm('/api/groups/' + encodeURIComponent(cur.gid) + '/messages', { body: txt, reply_to: (S.replyTo && S.replyTo.id) || '' })
      : postForm('/api/messages', { to_id: cur.uid, body: txt, reply_to: (S.replyTo && S.replyTo.id) || '' });
    p.then(function (res) {
      if (!res.ok || !res.data || !res.data.id) { toast(sendError(res.status), 'err'); return; }
      if (S.cur !== cur) return;
      upsertMsg(cur, res.data); inp.value = ''; S.replyTo = null; render(); bumpThread(cur, res.data); renderList(); updateBadges();
      sendTypingStop();
    }).catch(function () { toast(T('chatSendError'), 'err'); }).then(function () { if (btn) btn.disabled = false; });
  }
  function sendError(status) {
    if (status === 403) return T('cvBlockedChat');
    if (status === 413) return T('cvErrTooBig');
    if (415) return T('cvErrType');
    return T('chatSendError');
  }
  function postForm(path, fields, file) {
    var fd = new FormData();
    Object.keys(fields || {}).forEach(function (k) { if (fields[k] !== undefined && fields[k] !== null && fields[k] !== '') fd.append(k, String(fields[k])); });
    if (file) fd.append('media', file, file.name || 'file');
    return callApi('POST', path, fd, true);
  }
  function bumpThread(cur, m) {
    if (cur.kind === 'dm') {
      var t = threadOf(cur.uid);
      var fromMe = m.from_id === S.me.id;
      if (t) { t.last_body = m.body || ''; t.last_kind = m.kind || 'text'; t.last_at = m.created_at || new Date().toISOString(); t.last_from_me = fromMe; if (!fromMe && !chatVisible()) t.unread = (t.unread || 0) + 1; }
      else loadThreads();
    } else {
      var g = groupOf(cur.gid);
      if (g) { g.last_body = m.body || ''; g.last_kind = m.kind || 'text'; g.last_at = m.created_at || new Date().toISOString(); g.last_from_id = m.from_id; g.last_username = m.username; }
      else loadGroups();
    }
  }
  function sendAttachment(file, kind) {
    var cur = S.cur; if (!cur || !file) return;
    var limits = { image: 10 * 1024 * 1024, video: 50 * 1024 * 1024, audio: 15 * 1024 * 1024, file: 25 * 1024 * 1024 };
    if (file.size > (limits[kind] || limits.file)) { toast(T('cvErrTooBig'), 'err'); return; }
    if (S.uploading) { toast(T('cvUploading'), 'err'); return; }
    S.uploading = true; toast(T('cvUploading'), 'ok');
    var fields = cur.kind === 'group' ? { body: '', reply_to: (S.replyTo && S.replyTo.id) || '', kind_hint: kind, filename: file.name } : { to_id: cur.uid, body: '', reply_to: (S.replyTo && S.replyTo.id) || '', kind_hint: kind, filename: file.name };
    var path = cur.kind === 'group' ? '/api/groups/' + encodeURIComponent(cur.gid) + '/messages' : '/api/messages';
    postForm(path, fields, file).then(function (res) {
      S.uploading = false;
      if (!res.ok || !res.data || !res.data.id) { toast(sendError(res.status), 'err'); return; }
      if (S.cur !== cur) return;
      upsertMsg(cur, res.data); S.replyTo = null; render(); bumpThread(cur, res.data); renderList(); updateBadges();
    }).catch(function () { S.uploading = false; toast(T('chatSendError'), 'err'); });
  }
  function deleteMsg(id) {
    var cur = S.cur; if (!cur) return;
    if (cur.kind === 'group') { toast(T('cvDeleteGroupUnsupported'), 'err'); return; }
    api('/api/messages/' + encodeURIComponent(id), 'DELETE').then(function (r) {
      if (!r.ok) { toast(T('cvErrDelete'), 'err'); return; }
      var m = findMsg(cur, id); if (m) { m.deleted_at = new Date().toISOString(); m.body = ''; m.media_path = null; m.kind = 'deleted'; }
      render();
    }).catch(function () { toast(T('cvErrDelete'), 'err'); });
  }
  function startReply(id) {
    var m = findMsg(S.cur, id); if (!m) return;
    S.replyTo = m; renderReplyBar();
    var inp = $('#chatIn'); if (inp) { try { inp.focus(); } catch (e) {} }
  }
  function sendTypingStop() { if (S.socket && S.connected && S.cur && S.cur.kind === 'dm') S.socket.emit('typing', { to: S.cur.uid, typing: false }); }
  function onComposerInput() {
    if (!S.socket || !S.connected || !S.cur || S.cur.kind !== 'dm') return;
    var v = $('#chatIn') ? $('#chatIn').value : '';
    if (!v.trim()) return;
    var now = Date.now(); if (now - S.lastTypingEmit < 1800) return;
    S.lastTypingEmit = now; S.socket.emit('typing', { to: S.cur.uid });
  }

  /* ==========================================================================
     VOICE RECORDING (MediaRecorder → attachment kind_hint=audio)
     ========================================================================== */
  function pickAudioMime() {
    if (!window.MediaRecorder || !MediaRecorder.isTypeSupported) return '';
    var c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
    for (var i = 0; i < c.length; i++) if (MediaRecorder.isTypeSupported(c[i])) return c[i];
    return '';
  }
  function toggleRecording() { if (S.rec) stopRecording(false); else startRecording(); }
  function startRecording() {
    var cur = S.cur; if (!cur) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) { toast(T('cvMicUnsupported'), 'err'); return; }
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var mime = pickAudioMime();
      var mr; try { mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); } catch (e) { stream.getTracks().forEach(function (t) { t.stop(); }); toast(T('cvMicUnsupported'), 'err'); return; }
      var rec = { mr: mr, stream: stream, chunks: [], started: Date.now(), cur: cur, canceled: false, timer: null, mime: mr.mimeType || mime || 'audio/webm' };
      S.rec = rec;
      mr.ondataavailable = function (e) { if (e.data && e.data.size) rec.chunks.push(e.data); };
      mr.onstop = function () {
        clearInterval(rec.timer);
        try { stream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
        if (S.rec === rec) S.rec = null;
        setRecUI();
        if (rec.canceled) return;
        var dur = Math.max(1, Math.round((Date.now() - rec.started) / 1000));
        var ext = /ogg/.test(rec.mime) ? 'ogg' : (/mp4/.test(rec.mime) ? 'm4a' : 'webm');
        var blob = new Blob(rec.chunks, { type: rec.mime.split(';')[0] });
        if (!blob.size) { toast(T('cvRecEmpty'), 'err'); return; }
        var file = new File([blob], 'voice-' + Date.now() + '.' + ext, { type: blob.type || 'audio/webm' });
        if (S.cur !== rec.cur) { toast(T('cvRecReady'), 'ok'); return; }
        sendVoice(rec, file, dur);
      };
      mr.start();
      rec.timer = setInterval(function () { var t = $('#cvRecTime'); if (t) t.textContent = fmtDur((Date.now() - rec.started) / 1000); }, 250);
      setRecUI();
    }).catch(function () { toast(T('chatCameraDenied'), 'err'); });
  }
  function sendVoice(rec, file, dur) {
    var cur = rec.cur;
    S.uploading = true;
    var fields = cur.kind === 'group'
      ? { body: '', reply_to: (S.replyTo && S.replyTo.id) || '', kind_hint: 'audio', duration: dur }
      : { to_id: cur.uid, body: '', reply_to: (S.replyTo && S.replyTo.id) || '', kind_hint: 'audio', duration: dur };
    var path = cur.kind === 'group' ? '/api/groups/' + encodeURIComponent(cur.gid) + '/messages' : '/api/messages';
    postForm(path, fields, file).then(function (res) {
      S.uploading = false;
      if (!res.ok || !res.data || !res.data.id) { toast(sendError(res.status), 'err'); return; }
      if (S.cur !== cur) return;
      upsertMsg(cur, res.data); S.replyTo = null; render(); bumpThread(cur, res.data); renderList(); updateBadges();
    }).catch(function () { S.uploading = false; toast(T('chatSendError'), 'err'); });
  }
  function stopRecording(cancel) {
    var rec = S.rec; if (!rec) return;
    rec.canceled = !!cancel;
    try { if (rec.mr.state !== 'inactive') rec.mr.stop(); } catch (e) {}
  }
  function setRecUI() {
    var bar = $('#cvRecBar'), mic = $('#cvMic'), cb = $('.chatbar');
    var on = !!S.rec;
    if (bar) { bar.classList.toggle('cv-hide', !on); if (on) { var t = $('#cvRecTime'); if (t) t.textContent = '00:00'; } }
    if (cb) cb.classList.toggle('cv-rec', on);
    if (mic) { mic.classList.toggle('cv-rec-on', on); mic.setAttribute('aria-label', on ? T('cvRecStop') : T('cvRecStart')); }
  }
  /* ==========================================================================
     SOCKET HANDLERS — messages, receipts, typing, notifications
     ========================================================================== */
  function activeDm(peerId) { return !!(S.cur && S.cur.kind === 'dm' && Number(S.cur.uid) === Number(peerId)); }
  function onMessageNew(m) {
    if (!m || m.group_id || !S.me) return;
    var other = Number(m.from_id) === Number(S.me.id) ? Number(m.to_id) : Number(m.from_id);
    var mine = Number(m.from_id) === Number(S.me.id);
    if (!S.users[String(other)] && m.username) rememberUser({ id: other, username: m.username, display_name: m.display_name, avatar_url: m.avatar_url });
    var cur = S.cur;
    if (activeDm(other) && cur.loaded) {
      var fresh = upsertMsg(cur, m);
      if (fresh) {
        if (!mine) { S.typing = null; clearTimeout(S.typingT); }
        render();
        if (!mine && chatVisible()) markRead();
        else if (!mine && !chatVisible()) { var t0 = threadOf(other); if (t0) { t0.unread = (t0.unread || 0) + 1; } }
      }
    }
    bumpThread({ kind: 'dm', uid: other }, m);
    if (!mine && !(activeDm(other) && chatVisible())) notifyIncoming(m.display_name || m.username || '', 'msg');
    renderList(); updateBadges();
  }
  function onReceipt(p, isRead) {
    if (!p || !Array.isArray(p.ids) || !S.cur || S.cur.kind !== 'dm') return;
    if (Number(p.by) !== Number(S.cur.uid)) return;
    var cur = S.cur, changed = false;
    cur.msgs.forEach(function (m) {
      if (p.ids.indexOf(m.id) === -1) return;
      if (isRead) { if (!m.read_at) { m.read_at = p.at || new Date().toISOString(); m.delivered_at = m.delivered_at || m.read_at; changed = true; } }
      else if (!m.delivered_at) { m.delivered_at = p.at || new Date().toISOString(); changed = true; }
    });
    if (changed && chatVisible()) render();
  }
  function onMessageDeleted(p) {
    if (!p || !p.id || !S.cur) return;
    if (S.cur.kind === 'dm' && p.with != null && Number(p.with) !== Number(S.cur.uid) && Number(p.by) !== Number(S.cur.uid)) return;
    var m = findMsg(S.cur, p.id);
    if (!m) return;
    m.deleted_at = p.at || new Date().toISOString(); m.body = ''; m.media_path = null; m.kind = 'deleted';
    if (S.replyTo && S.replyTo.id === p.id) S.replyTo = null;
    render();
  }
  function onTyping(p) {
    if (!p || !p.from || !S.cur || S.cur.kind !== 'dm' || Number(p.from) !== Number(S.cur.uid)) return;
    if (!chatVisible()) return;
    S.typing = { uid: Number(p.from), until: Date.now() + 3600 };
    render();
    clearTimeout(S.typingT);
    S.typingT = setTimeout(function () { if (S.typing && S.typing.until <= Date.now()) { S.typing = null; if (S.cur && S.cur.kind === 'dm') render(); } }, 3800);
  }
  function onNotify(p) {
    if (!p) return;
    ['#topNotifDot', '#sideNotifDot'].forEach(function (s) { var d = $(s); if (d) d.classList.remove('hidden'); });
    refreshNotifs();
    if (p.type === 'missed_call') { S.unseenMissed = (S.unseenMissed || 0) + 1; updateBadges(); toast(T('cvMissedCallToast'), 'err'); refreshHistoryBadge(); }
  }
  function refreshNotifs() {
    var ov = $('#ov-notifs');
    if (ov && ov.classList.contains('on')) { var b = $('[data-open="notifs"]'); if (b) { try { b.click(); } catch (e) {} } }
  }
  function notifyIncoming(name, kind) {
    if (S.cur && chatVisible() && $('#ov-chat').classList.contains('on')) return;
    if (kind === 'msg') toast(T('cvNewMessageToast', { name: name || T('notifsSomeone') }), 'ok');
  }

  /* ==========================================================================
     GROUPS — realtime events + create / info / members
     ========================================================================== */
  function onGroupNew(g) {
    loadGroups().then(function () {
      if (g && g.added_by && g.name) toast(T('cvAddedToGroup', { name: g.name }), 'ok');
    });
  }
  function onGroupUpdated(p) {
    loadGroups();
    if (p && S.cur && S.cur.kind === 'group' && S.cur.gid === p.id) refreshGroupInfo();
  }
  function onGroupRemoved(p) {
    if (!p) return;
    if (S.cur && S.cur.kind === 'group' && S.cur.gid === p.id) {
      closeChat();
      toast(p.deleted ? T('cvGroupDeleted') : T('cvRemovedFromGroup', { name: p.name || '' }), 'err');
    }
    S.groups = S.groups.filter(function (g) { return g.id !== p.id; });
    var gi = $('#cvGroup'); if (gi && gi.getAttribute('data-gid') === p.id) gi.classList.remove('on');
    renderList(); updateBadges(); loadGroups();
  }
  function onGroupMessage(p) {
    if (!p || !p.group_id || !p.message) return;
    var m = p.message, mine = S.me && Number(m.from_id) === Number(S.me.id);
    if (S.cur && S.cur.kind === 'group' && S.cur.gid === p.group_id && S.cur.loaded) {
      if (upsertMsg(S.cur, m)) {
        render();
        if (!mine && chatVisible()) markRead();
      }
    } else if (!mine) {
      var g = groupOf(p.group_id);
      if (g) g.unread = (g.unread || 0) + 1;
      toast(T('cvGroupNewMessage', { name: p.group_name || '' }), 'ok');
    }
    loadGroups();
  }
  function refreshGroupInfo() {
    var cur = S.cur; if (!cur || cur.kind !== 'group') return;
    var gid = cur.gid;
    api('/api/groups/' + encodeURIComponent(gid)).then(function (r) { return r.ok ? r.json() : null; }).then(function (info) {
      if (!info || S.cur !== cur) return;
      cur.name = info.name; cur.members = info.members || []; cur.role = info.role; cur.owner_id = info.owner_id;
      setChatHeader();
      var gi = $('#cvGroup');
      if (gi && gi.classList.contains('on') && gi.getAttribute('data-gid') === gid) renderGroupInfo(info);
    }).catch(function () {});
  }
  function openGroupNew() {
    var ov = $('#cvGroupNew'); if (!ov) return;
    $('#cvGroupName').value = '';
    $('#cvGroupErr').textContent = '';
    S.newGroupSel = {};
    renderGroupPicker('');
    loadDirectoryForGroups('');
    ov.classList.add('on');
    setTimeout(function () { try { $('#cvGroupName').focus(); } catch (e) {} }, 120);
  }
  function loadDirectoryForGroups(q) {
    return fetch('/api/search?q=' + encodeURIComponent(q || '')).then(jsonOf).then(function (us) {
      (Array.isArray(us) ? us : []).forEach(rememberUser);
      renderGroupPicker(q);
    }).catch(function () {});
  }
  function renderGroupPicker(q) {
    var el = $('#cvGroupPick'); if (!el || !S.me) return;
    q = String(q || '').trim().toLowerCase();
    var seen = {}, list = [];
    Object.keys(S.users).forEach(function (k) { var u = S.users[k]; if (!u || !u.username || seen[u.username] || Number(u.id) === Number(S.me.id)) return; seen[u.username] = 1; list.push(u); });
    list = list.filter(function (u) { return !q || u.username.toLowerCase().indexOf(q) > -1 || String(u.display_name || '').toLowerCase().indexOf(q) > -1; });
    if (!list.length) { el.innerHTML = '<div class="rows-loading">' + esc(T('msgsNoUsers')) + '</div>'; return; }
    el.innerHTML = list.slice(0, 40).map(function (u) {
      var on = !!(S.newGroupSel && S.newGroupSel[u.id]);
      return '<button class="cv-pick' + (on ? ' on' : '') + '" type="button" data-cv-pickuser="' + esc(u.id) + '">' +
        '<span class="av" style="' + avStyle(u) + '">' + avInner(u) + '</span>' +
        '<span class="meta"><b>' + esc(u.display_name || u.username) + '</b><span>@' + esc(u.username) + '</span></span>' +
        '<span class="cv-check">' + G.check + '</span></button>';
    }).join('');
  }
  function createGroup() {
    var name = ($('#cvGroupName').value || '').trim();
    var err = $('#cvGroupErr');
    if (!name) { if (err) err.textContent = T('cvGroupNameRequired'); return; }
    var ids = Object.keys(S.newGroupSel || {}).filter(function (k) { return S.newGroupSel[k]; }).map(Number);
    var btn = $('#cvGroupCreate'); if (btn && btn.disabled) return;
    if (btn) btn.disabled = true;
    callApi('POST', '/api/groups', { name: name, member_ids: ids }).then(function (res) {
      if (btn) btn.disabled = false;
      if (!res.ok || !res.data || !res.data.id) { if (err) err.textContent = res.status === 404 ? T('cvGroupMemberMissing') : T('cvGroupCreateError'); return; }
      $('#cvGroupNew').classList.remove('on');
      S.groups.push({ id: res.data.id, name: res.data.name, owner_id: res.data.owner_id, member_count: res.data.member_count, created_at: res.data.created_at, unread: 0, last_kind: null, last_body: '' });
      S.newGroupSel = {};
      toast(T('cvGroupCreated'), 'ok');
      openGroup(res.data.id);
      loadGroups();
    }).catch(function () { if (btn) btn.disabled = false; if (err) err.textContent = T('cvGroupCreateError'); });
  }
  function openGroupInfo() {
    var cur = S.cur; if (!cur || cur.kind !== 'group') return;
    var ov = $('#cvGroup'); if (!ov) return;
    ov.setAttribute('data-gid', cur.gid);
    openGroupInfoLoad(cur.gid);
    ov.classList.add('on');
  }
  function openGroupInfoLoad(gid) {
    api('/api/groups/' + encodeURIComponent(gid)).then(function (r) { return r.ok ? r.json() : null; }).then(function (info) {
      if (!info) return;
      if (S.cur && S.cur.kind === 'group' && S.cur.gid === gid) { S.cur.members = info.members || []; S.cur.role = info.role; S.cur.name = info.name; S.cur.owner_id = info.owner_id; setChatHeader(); }
      renderGroupInfo(info);
    }).catch(function () {});
  }
  function renderGroupInfo(info) {
    var ov = $('#cvGroup'); if (!ov || !info) return;
    var me = S.me.id, canManage = info.role === 'owner' || info.role === 'admin';
    $('#cvGroupTitle').textContent = info.name;
    $('#cvGroupRename').value = info.name;
    $('#cvGroupRenameRow').classList.toggle('cv-hide', !canManage);
    var mem = info.members || [];
    $('#cvGroupMembers').innerHTML = mem.map(function (m) {
      var role = m.role === 'owner' ? T('cvRoleOwner') : m.role === 'admin' ? T('cvRoleAdmin') : '';
      var kick = '';
      if (canManage && Number(m.id) !== Number(me) && !(info.role === 'admin' && (m.role === 'owner' || m.role === 'admin'))) kick = '<button class="cv-x" type="button" data-cv-kick="' + esc(m.id) + '" aria-label="' + esc(T('cvRemoveMember')) + '">' + G.x + '</button>';
      return '<div class="cv-mem"><span class="av" style="' + avStyle(m) + '">' + avInner(m) + '</span>' +
        '<span class="meta"><b>' + esc(m.display_name || m.username) + '</b><span>@' + esc(m.username) + '</span></span>' + (role ? '<span class="cv-role">' + esc(role) + '</span>' : '') + kick + '</div>';
    }).join('');
    $('#cvGroupMembersCount').textContent = T('cvMembersCount', { n: mem.length });
    var inIds = {}; mem.forEach(function (m) { inIds[String(m.id)] = 1; });
    var cand = Object.keys(S.users).map(function (k) { return S.users[k]; }).filter(function (u) { return u && u.username && !inIds[String(u.id)] && Number(u.id) !== Number(me); });
    var addWrap = $('#cvGroupAddWrap');
    addWrap.classList.toggle('cv-hide', !canManage);
    if (canManage) {
      $('#cvGroupAddList').innerHTML = cand.length ? cand.slice(0, 30).map(function (u) {
        return '<div class="cv-pick"><span class="av" style="' + avStyle(u) + '">' + avInner(u) + '</span>' +
          '<span class="meta"><b>' + esc(u.display_name || u.username) + '</b><span>@' + esc(u.username) + '</span></span>' +
          '<button class="btn ghost sm" type="button" data-cv-addmember="' + esc(u.id) + '">' + esc(T('cvAddMember')) + '</button></div>';
      }).join('') : '<div class="rows-loading">' + esc(T('msgsNoUsers')) + '</div>';
    }
    $('#cvGroupRenameRow').querySelector('button').disabled = info.role !== 'owner' && info.role !== 'admin';
  }
  function groupAction(promise, okMsg) {
    promise.then(function (res) {
      if (!res.ok) { toast(T('cvGroupActionError'), 'err'); return; }
      if (okMsg) toast(okMsg, 'ok');
      loadGroups();
      var ov = $('#cvGroup');
      if (S.cur && S.cur.kind === 'group') { if (ov && ov.classList.contains('on')) openGroupInfoLoad(S.cur.gid); refreshGroupInfo(); }
    }).catch(function () { toast(T('cvGroupActionError'), 'err'); });
  }
  function groupRename() {
    var cur = S.cur; if (!cur || cur.kind !== 'group') return;
    var name = ($('#cvGroupRename').value || '').trim();
    if (!name) return;
    groupAction(callApi('PATCH', '/api/groups/' + encodeURIComponent(cur.gid), { name: name }), T('cvGroupRenamed'));
  }
  function groupAddMember(uid) {
    var cur = S.cur; if (!cur || cur.kind !== 'group') return;
    groupAction(callApi('POST', '/api/groups/' + encodeURIComponent(cur.gid) + '/members', { user_ids: [Number(uid)] }), T('cvMemberAdded'));
  }
  function groupKick(uid) {
    var cur = S.cur; if (!cur || cur.kind !== 'group') return;
    groupAction(callApi('DELETE', '/api/groups/' + encodeURIComponent(cur.gid) + '/members/' + encodeURIComponent(uid), null), T('cvMemberRemoved'));
  }
  function groupLeave() {
    var cur = S.cur; if (!cur || cur.kind !== 'group') return;
    var gid = cur.gid;
    callApi('DELETE', '/api/groups/' + encodeURIComponent(gid) + '/members/' + encodeURIComponent(S.me.id), null).then(function (res) {
      if (!res.ok) { toast(T('cvGroupActionError'), 'err'); return; }
      $('#cvGroup').classList.remove('on');
      toast(T('cvLeftGroup'), 'ok');
      closeChat(); S.groups = S.groups.filter(function (g) { return g.id !== gid; }); renderList(); updateBadges(); loadGroups();
    }).catch(function () { toast(T('cvGroupActionError'), 'err'); });
  }
  /* ==========================================================================
     CALLS — real 1:1 WebRTC audio / video (signalling over Socket.IO, media P2P)
     ========================================================================== */
  function callErrorText(code) {
    return { busy: T('cvCallBusy'), in_call: T('cvCallInCall'), blocked: T('cvBlockedChat'), not_found: T('cvCallNotFound'), invalid_to: T('cvCallNotFound'), offline: T('cvCallOffline'), timeout: T('cvCallOffline'), failed: T('cvCallFailedErr') }[code] || T('cvCallFailedErr');
  }
  function ensureCfg() {
    if (S.callCfg) return Promise.resolve(S.callCfg);
    return api('/api/calls/config').then(jsonOf).then(function (d) {
      var ice = (d && Array.isArray(d.iceServers) && d.iceServers.length) ? d.iceServers : [{ urls: ['stun:stun.l.google.com:19302'] }];
      S.callCfg = { iceServers: ice, turn_configured: !!(d && d.turn_configured) };
      return S.callCfg;
    }).catch(function () { S.callCfg = { iceServers: [{ urls: ['stun:stun.l.google.com:19302'] }] }; return S.callCfg; });
  }
  function emitAck(event, payload) {
    return new Promise(function (resolve) {
      if (!S.socket || !S.socket.connected) { resolve({ error: 'offline' }); return; }
      var done = false;
      var t = setTimeout(function () { if (!done) { done = true; resolve({ error: 'timeout' }); } }, 6000);
      S.socket.emit(event, payload, function (r) { if (done) return; done = true; clearTimeout(t); resolve(r || { error: 'failed' }); });
    });
  }
  function callStatusText(c) {
    if (c.status === 'inviting' || (c.status === 'ringing' && c.role === 'caller')) return T('cvCalling');
    if (c.status === 'ringing') return c.kind === 'video' ? T('cvIncomingVideo') : T('cvIncomingAudio');
    if (c.status === 'connecting') return T('cvConnecting');
    if (c.status === 'live') return T('cvCallActive');
    return c.note || '';
  }
  function setCallUI() {
    var c = S.call, ov = $('#cvCall'); if (!ov) return;
    if (!c) { ov.classList.remove('on', 'video', 'audio', 'live', 'ring'); return; }
    var peer = c.peer || {};
    ov.classList.add('on');
    ov.classList.toggle('video', c.kind === 'video');
    ov.classList.toggle('audio', c.kind !== 'video');
    ov.classList.toggle('live', c.status === 'live');
    ov.classList.toggle('ring', c.status === 'ringing' || c.status === 'inviting');
    var nm = $('#cvCallName'); if (nm) nm.textContent = peer.display_name || peer.username || '';
    var av = $('#cvCallAv'); if (av) { av.style.background = colorFor(peer.username); av.innerHTML = avInner(peer); }
    var st = $('#cvCallStatus'); if (st) st.textContent = callStatusText(c);
    var nt = $('#cvCallNote'); if (nt) nt.textContent = c.note || T('cvCallPrivacy');
    var ringing = c.status === 'ringing' && c.role === 'callee';
    var showCtrls = c.status === 'live' || c.status === 'connecting';
    var acc = $('#cvAccept'); if (acc) acc.classList.toggle('cv-hide', !ringing);
    var dec = $('#cvDecline'); if (dec) dec.classList.toggle('cv-hide', !ringing);
    var hg = $('#cvHangup'); if (hg) hg.classList.toggle('cv-hide', ringing);
    var mu = $('#cvMute'); if (mu) { mu.classList.toggle('cv-hide', !showCtrls); mu.classList.toggle('cv-off', !!c.muted); mu.innerHTML = c.muted ? G.micOff : G.mic; }
    var cm = $('#cvCam'); if (cm) { cm.classList.toggle('cv-hide', c.kind !== 'video' || !showCtrls); cm.classList.toggle('cv-off', !!c.camOff); cm.innerHTML = c.camOff ? G.videoOff : G.video; }
    var tm = $('#cvCallTime'); if (tm) tm.textContent = (c.status === 'live' && c.startedAt) ? fmtDur((Date.now() - c.startedAt) / 1000) : '';
  }
  function startCallTimer(c) {
    clearInterval(c.timer);
    c.timer = setInterval(function () {
      if (S.call !== c) { clearInterval(c.timer); return; }
      var t = $('#cvCallTime'); if (t) t.textContent = fmtDur((Date.now() - c.startedAt) / 1000);
    }, 500);
  }
  function cleanupCall() {
    var c = S.call; if (!c) return;
    S.call = null;
    clearInterval(c.timer);
    if (c.pc) {
      try { c.pc.onicecandidate = null; c.pc.ontrack = null; c.pc.onconnectionstatechange = null; c.pc.oniceconnectionstatechange = null; c.pc.close(); } catch (e) {}
    }
    if (c.local) { try { c.local.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} }
    ['#cvRemoteVid', '#cvLocalVid'].forEach(function (s) { var v = $(s); if (v) { try { v.pause(); } catch (e) {} v.srcObject = null; } });
    setCallUI();
  }
  function getMedia(kind) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.reject(new Error('unsupported'));
    return navigator.mediaDevices.getUserMedia(kind === 'video' ? { audio: true, video: true } : { audio: true, video: false });
  }
  function attachLocal(c) {
    if (!c.local || c.kind !== 'video') return;
    var lv = $('#cvLocalVid');
    if (lv) { lv.srcObject = c.local; lv.muted = true; var pr = lv.play(); if (pr && pr.catch) pr.catch(function () {}); }
  }
  function setupPeer(call) {
    return ensureCfg().then(function (cfg) {
      if (S.call !== call) return null;
      var pc = new RTCPeerConnection({ iceServers: cfg.iceServers || [] });
      call.pc = pc;
      call.local.getTracks().forEach(function (t) { pc.addTrack(t, call.local); });
      pc.onicecandidate = function (e) { if (e.candidate && S.call === call && call.id) S.socket.emit('rtc:ice', { callId: call.id, candidate: e.candidate }); };
      pc.ontrack = function (e) {
        if (S.call !== call) return;
        var stream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
        call.remote = stream;
        var rv = $('#cvRemoteVid');
        if (rv) { rv.srcObject = stream; var pr = rv.play(); if (pr && pr.catch) pr.catch(function () {}); }
      };
      pc.onconnectionstatechange = function () {
        if (S.call !== call) return;
        var st = pc.connectionState;
        if (st === 'connected') {
          if (call.status !== 'live') {
            call.status = 'live'; call.startedAt = Date.now(); call.note = ''; setCallUI(); startCallTimer(call);
            var rv2 = $('#cvRemoteVid'); if (rv2 && rv2.srcObject) { var pr2 = rv2.play(); if (pr2 && pr2.catch) pr2.catch(function () {}); }
          }
        } else if (st === 'failed') { call.note = T('cvCallConnFailed'); setCallUI(); failCall(call); }
      };
      return pc;
    });
  }
  function failCall(call) {
    if (S.call !== call) return;
    if (call.id && S.socket) S.socket.emit('call:end', { callId: call.id });
    setTimeout(function () { if (S.call === call) { cleanupCall(); toast(T('cvCallConnFailed'), 'err'); refreshHistoryBadge(); } }, 900);
  }
  function startCall(kind, peer) {
    if (!tok()) { toast(T('loginFirst'), 'err'); return; }
    if (!S.socket || !S.socket.connected) { toast(T('cvCallOffline'), 'err'); return; }
    if (S.call) { toast(T('cvCallInCall'), 'err'); return; }
    var cur = S.cur;
    if (!peer) { if (!cur || cur.kind !== 'dm') return; peer = byId(cur.uid); }
    if (!peer || !peer.id) return;
    kind = kind === 'video' ? 'video' : 'audio';
    var call = {
      id: null, kind: kind, role: 'caller',
      peer: { id: peer.id, username: peer.username || String(peer.id), display_name: peer.display_name || peer.username || '', avatar_url: peer.avatar_url || null },
      status: 'inviting', pc: null, local: null, remote: null, iceQ: [], muted: false, camOff: false, startedAt: 0, timer: null, note: ''
    };
    S.call = call; setCallUI();
    emitAck('call:invite', { to: Number(peer.id), kind: kind }).then(function (res) {
      if (S.call !== call) { if (res && res.callId && S.socket) S.socket.emit('call:end', { callId: res.callId }); return; }
      if (!res || res.error) { cleanupCall(); toast(callErrorText(res && res.error), 'err'); refreshHistoryBadge(); return; }
      call.id = res.callId; call.status = 'ringing'; setCallUI();
      if (res.callee_online === false) { call.note = T('cvPeerOfflineNote'); setCallUI(); }
      refreshHistoryBadge();
    });
  }
  function acceptCall() {
    var c = S.call; if (!c || c.role !== 'callee' || c.status !== 'ringing') return;
    var btn = $('#cvAccept'); if (btn && btn.disabled) return; if (btn) btn.disabled = true;
    c.status = 'connecting'; setCallUI();
    getMedia(c.kind).then(function (stream) {
      if (S.call !== c) { stream.getTracks().forEach(function (t) { t.stop(); }); return null; }
      c.local = stream; attachLocal(c);
      return setupPeer(c).then(function () { return emitAck('call:accept', { callId: c.id }); });
    }).then(function (res) {
      if (btn) btn.disabled = false;
      if (S.call !== c || res === null) return;
      if (!res || res.error) { cleanupCall(); toast(callErrorText(res && res.error), 'err'); return; }
    }).catch(function (err) {
      if (btn) btn.disabled = false;
      if (S.call !== c) return;
      toast(/Permission|NotAllowed|NotFound|Devices/i.test(String((err && err.name) || '')) ? T('cvMediaDenied') : T('cvMediaUnavailable'), 'err');
      if (c.id && S.socket && S.socket.connected) S.socket.emit('call:decline', { callId: c.id });
      cleanupCall();
    });
  }
  function hangup() {
    var c = S.call; if (!c) return;
    if (c.id && S.socket && S.socket.connected) S.socket.emit('call:end', { callId: c.id });
    cleanupCall(); refreshHistoryBadge();
  }
  function declineCall() {
    var c = S.call; if (!c) return;
    if (c.id && S.socket && S.socket.connected) S.socket.emit('call:decline', { callId: c.id });
    cleanupCall(); refreshHistoryBadge();
  }
  function toggleMute() {
    var c = S.call; if (!c || !c.local) return;
    c.muted = !c.muted;
    c.local.getAudioTracks().forEach(function (t) { t.enabled = !c.muted; });
    if (c.id && S.socket) S.socket.emit('call:state', { callId: c.id, muted: c.muted });
    setCallUI();
  }
  function toggleCam() {
    var c = S.call; if (!c || !c.local) return;
    c.camOff = !c.camOff;
    c.local.getVideoTracks().forEach(function (t) { t.enabled = !c.camOff; });
    if (c.id && S.socket) S.socket.emit('call:state', { callId: c.id, video: !c.camOff });
    setCallUI();
  }
  function onCallInvite(p) {
    if (!p || !p.from) return;
    if (S.call) { if (S.socket && S.socket.connected) S.socket.emit('call:decline', { callId: p.callId }); return; }
    rememberUser(p.from);
    S.call = {
      id: p.callId, kind: p.kind === 'video' ? 'video' : 'audio', role: 'callee',
      peer: { id: p.from.id, username: p.from.username, display_name: p.from.display_name || p.from.username, avatar_url: p.from.avatar_url || null },
      status: 'ringing', pc: null, local: null, remote: null, iceQ: [], muted: false, camOff: false, startedAt: 0, timer: null, note: ''
    };
    setCallUI();
  }
  function onCallAccepted(p) {
    var c = S.call; if (!c || c.id !== p.callId || c.role !== 'caller' || c.status !== 'ringing') return;
    c.status = 'connecting'; setCallUI();
    getMedia(c.kind).then(function (stream) {
      if (S.call !== c) { stream.getTracks().forEach(function (t) { t.stop(); }); return null; }
      c.local = stream; attachLocal(c);
      return setupPeer(c);
    }).then(function (pc) {
      if (!pc || S.call !== c) return;
      return pc.createOffer().then(function (off) { return pc.setLocalDescription(off); }).then(function () {
        if (S.call !== c) return;
        S.socket.emit('rtc:offer', { callId: c.id, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
      });
    }).catch(function (err) {
      if (S.call !== c) return;
      toast(/Permission|NotAllowed|NotFound|Devices/i.test(String((err && err.name) || '')) ? T('cvMediaDenied') : T('cvMediaUnavailable'), 'err');
      if (S.socket && S.socket.connected) S.socket.emit('call:end', { callId: c.id });
      cleanupCall();
    });
  }
  function onRtcOffer(p) {
    var c = S.call; if (!c || c.id !== p.callId || !c.pc || !p.sdp) return;
    var pc = c.pc;
    pc.setRemoteDescription(p.sdp).then(function () { flushIce(c); return pc.createAnswer(); }).then(function (ans) { return pc.setLocalDescription(ans); }).then(function () {
      if (S.call !== c) return;
      S.socket.emit('rtc:answer', { callId: c.id, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
    }).catch(function () {});
  }
  function onRtcAnswer(p) {
    var c = S.call; if (!c || c.id !== p.callId || !c.pc || !p.sdp) return;
    c.pc.setRemoteDescription(p.sdp).then(function () { flushIce(c); }).catch(function () {});
  }
  function onRtcIce(p) {
    var c = S.call; if (!c || c.id !== p.callId || !p.candidate) return;
    if (c.pc && c.pc.remoteDescription && c.pc.remoteDescription.type) c.pc.addIceCandidate(p.candidate).catch(function () {});
    else (c.iceQ = c.iceQ || []).push(p.candidate);
  }
  function flushIce(c) {
    var q = c.iceQ || []; c.iceQ = [];
    q.forEach(function (cand) { try { c.pc.addIceCandidate(cand).catch(function () {}); } catch (e) {} });
  }
  function onCallDeclined(p) {
    var c = S.call; if (!c || c.id !== p.callId) return;
    toast(T('cvCallDeclined'), 'err');
    cleanupCall(); refreshHistoryBadge();
  }
  function onCallEnded(p) {
    var c = S.call; if (!c || c.id !== p.callId) return;
    var map = { ended: 'cvCallEnded', declined: 'cvCallDeclined', canceled: 'cvCallCanceled', missed: 'cvCallMissed', answered_elsewhere: 'cvCallElsewhere' };
    var wasRingingCallee = c.role === 'callee' && c.status === 'ringing';
    toast(T(map[p.reason] || 'cvCallEnded'), p.reason === 'ended' ? 'ok' : 'err');
    cleanupCall(); refreshHistoryBadge();
    if (wasRingingCallee && p.reason === 'missed') { /* the missed-call log entry + notification are handled server-side */ }
  }
  function onCallPeerState(p) {
    var c = S.call; if (!c || c.id !== p.callId) return;
    if (p.muted === true) c.note = T('cvPeerMuted');
    else if (p.video === false) c.note = T('cvPeerCamOff');
    else c.note = '';
    setCallUI();
  }

  /* ---------- call history ---------- */
  function refreshHistoryBadge() {
    if (!tok()) return;
    api('/api/calls/history').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      S.unseenMissed = d.unseen_missed || 0; S.history = d.calls || [];
      var ov = $('#cvCalls');
      if (ov && ov.classList.contains('on')) { renderCalls(); markCallsSeen(); }
      else updateBadges();
    }).catch(function () {});
  }
  function markCallsSeen() {
    if (!tok() || !(S.unseenMissed > 0)) { updateBadges(); return; }
    api('/api/calls/history/seen', 'POST').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      S.unseenMissed = d.unseen_missed || 0; updateBadges();
    }).catch(function () {});
  }
  function openCalls() { var ov = $('#cvCalls'); if (!ov) return; ov.classList.add('on'); renderCalls(); updateBadges(); refreshHistoryBadge(); markCallsSeen(); }
  function renderCalls() {
    var el = $('#cvCallsList'); if (!el) return;
    var rows = S.history || [];
    if (!rows.length) { el.innerHTML = '<div class="empty"><span class="empty-ic">' + G.phone + '</span><b>' + esc(T('cvNoCallsTitle')) + '</b><span>' + esc(T('cvNoCallsSub')) + '</span></div>'; return; }
    el.innerHTML = rows.map(function (c) {
      var u = { id: c.other_id, username: c.username, display_name: c.display_name || c.username, avatar_url: c.avatar_url };
      rememberUser(u);
      var out = c.direction === 'out';
      var what = c.kind === 'video' ? T('cvKindVideoCall') : T('cvKindAudioCall');
      var st;
      if (c.status === 'ended' || c.status === 'answered') st = (out ? T('cvOutgoing') : T('cvIncoming')) + ' · ' + fmtDur(c.duration_s);
      else if (c.status === 'missed') st = out ? T('cvNoAnswerOut') : T('cvMissedCall');
      else if (c.status === 'declined') st = out ? T('cvCallDeclined') : T('cvYouDeclined');
      else if (c.status === 'canceled') st = out ? T('cvCallCanceledOut') : T('cvMissedCall');
      else if (c.status === 'busy') st = T('cvCallBusyShort');
      else st = c.status;
      var badge = (c.status === 'missed' && !out) ? ' missed' : '';
      return '<div class="cv-callrow' + badge + '" data-call-id="' + esc(c.id) + '"><span class="av" style="' + avStyle(u) + '">' + avInner(u) + '</span>' +
        '<span class="cv-cmeta"><b>' + esc(u.display_name || u.username) + '</b><span>' + esc(what) + ' · ' + esc(st) + ' · ' + esc(timeAgo(c.started_at)) + '</span></span>' +
        '<span class="cv-kic" title="' + esc(out ? T('cvOutgoing') : T('cvIncoming')) + '">' + (out ? G.phoneOut : G.phoneIn) + '</span>' +
        '<button class="cv-callbtn" type="button" data-cv-callback="' + esc(c.other_id) + '" data-cv-kind="' + esc(c.kind) + '" aria-label="' + esc(T('cvCallBack')) + '">' + (c.kind === 'video' ? G.video : G.phone) + '</button></div>';
    }).join('');
  }
  /* ==========================================================================
     UI — injected overlays / buttons (everything new is created here)
     ========================================================================== */
  function elFrom(html) { var d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }
  function buildUi() {
    if (!document.body || document.body.getAttribute('data-cv-ui')) return;
    document.body.setAttribute('data-cv-ui', '1');
    var head = $('#ov-msgs .ovhead');
    if (head && !$('#cvCallsBtn')) {
      var callsBtn = elFrom('<button class="cv-hbtn" id="cvCallsBtn" type="button" aria-label="' + esc(T('cvCallsTitle')) + '" title="' + esc(T('cvCallsTitle')) + '">' + G.phone + '<span class="cv-dot hidden" id="cvCallsDot"></span></button>');
      var grpBtn = elFrom('<button class="cv-hbtn" id="cvNewGroup" type="button" aria-label="' + esc(T('cvNewGroup')) + '" title="' + esc(T('cvNewGroup')) + '">' + G.plus + G.users + '</button>');
      grpBtn.innerHTML = G.users + '<span style="position:absolute;bottom:5px;inset-inline-end:5px;width:14px;height:14px;border-radius:50%;background:var(--grad-violet);display:grid;place-items:center;font-size:11px;line-height:1;color:#fff">+</span>';
      var anchor = $('#newMsg');
      if (anchor) { head.insertBefore(callsBtn, anchor); head.insertBefore(grpBtn, anchor); } else { head.appendChild(callsBtn); head.appendChild(grpBtn); }
    }
    var chatHead = $('#ov-chat .chat-head');
    if (chatHead && !$('#cvGroupInfoBtn')) {
      var gb = elFrom('<button class="cv-hbtn cv-hide" id="cvGroupInfoBtn" type="button" aria-label="' + esc(T('cvGroupInfo')) + '" title="' + esc(T('cvGroupInfo')) + '">' + G.gear + '</button>');
      chatHead.appendChild(gb);
    }
    var bar = $('#ov-chat .chatbar');
    if (bar && !$('#cvAttach')) {
      var oldVideo = $('#callBtn');
      if (oldVideo) { var vb = oldVideo.cloneNode(true); oldVideo.parentNode.replaceChild(vb, oldVideo); }
      var vb2 = $('#callBtn');
      if (vb2) { vb2.className = 'cv-tool'; vb2.innerHTML = G.video; vb2.setAttribute('aria-label', T('cvVideoCall')); vb2.setAttribute('title', T('cvVideoCall')); }
      var ab = elFrom('<button class="cv-tool cv-hide" id="cvCallAudio" type="button" aria-label="' + esc(T('cvAudioCall')) + '" title="' + esc(T('cvAudioCall')) + '">' + G.phone + '</button>');
      if (vb2 && vb2.parentNode === bar) bar.insertBefore(ab, vb2); else bar.insertBefore(ab, bar.firstChild);
      var inp = $('#chatIn'); if (inp) inp.classList.add('cv-text');
      var sendBtn = $('#chatSend');
      var attach = elFrom('<button class="cv-tool" id="cvAttach" type="button" aria-label="' + esc(T('cvAttach')) + '" title="' + esc(T('cvAttach')) + '">' + G.clip + '</button>');
      var mic = elFrom('<button class="cv-tool" id="cvMic" type="button" aria-label="' + esc(T('cvRecStart')) + '" title="' + esc(T('cvRecStart')) + '">' + G.mic + '</button>');
      var recWrap = elFrom('<div class="cv-recbar cv-hide" id="cvRecBar"><span class="cv-dot"></span><span>' + esc(T('cvRecording')) + '</span><span class="cv-time" id="cvRecTime">00:00</span>' +
        '<button type="button" id="cvRecCancel">' + esc(T('cancel')) + '</button><button type="button" id="cvRecStop">' + esc(T('cvRecStop')) + '</button></div>');
      var wrap = elFrom('<span id="cvComposeWrap" style="display:contents"></span>');
      attach.id = 'cvAttach'; mic.id = 'cvMic';
      if (recWrap) recWrap.removeAttribute('style');
      [recWrap, attach, mic].forEach(function (n) { if (n && sendBtn && sendBtn.parentNode === bar) bar.insertBefore(n, sendBtn); else if (n) bar.appendChild(n); });
      bar.insertAdjacentHTML('beforeend',
        '<input type="file" id="cvFileImg" accept="image/*" class="cv-hide" tabindex="-1" aria-hidden="true">' +
        '<input type="file" id="cvFileVid" accept="video/*" class="cv-hide" tabindex="-1" aria-hidden="true">' +
        '<input type="file" id="cvFileAny" class="cv-hide" tabindex="-1" aria-hidden="true">');
      var rb = elFrom('<div class="cv-replybar cv-hide" id="cvReplyBar"></div>');
      if (bar.parentNode) bar.parentNode.insertBefore(rb, bar);
    }
    if (!$('#cvCall')) {
      document.body.appendChild(elFrom(
        '<div id="cvCall" role="dialog" aria-modal="true" aria-label="' + esc(T('cvCallsTitle')) + '">' +
          '<div class="cv-call-stage">' +
            '<video id="cvRemoteVid" autoplay playsinline></video>' +
            '<video id="cvLocalVid" autoplay playsinline muted></video>' +
            '<div class="cv-call-info">' +
              '<div class="cv-call-av" id="cvCallAv"></div>' +
              '<div class="cv-call-name" id="cvCallName"></div>' +
              '<div class="cv-call-status" id="cvCallStatus"></div>' +
              '<div class="cv-call-time" id="cvCallTime"></div>' +
              '<div class="cv-call-note" id="cvCallNote"></div>' +
            '</div>' +
          '</div>' +
          '<div class="cv-call-ctrls">' +
            '<button class="cv-cbtn cv-off cv-hide" id="cvCam" type="button" aria-label="' + esc(T('cvCamToggle')) + '">' + G.video + '</button>' +
            '<button class="cv-cbtn cv-off cv-hide" id="cvMute" type="button" aria-label="' + esc(T('cvMuteToggle')) + '">' + G.mic + '</button>' +
            '<button class="cv-cbtn cv-acc cv-hide" id="cvAccept" type="button" aria-label="' + esc(T('cvAccept')) + '" title="' + esc(T('cvAccept')) + '">' + G.phone + '</button>' +
            '<button class="cv-cbtn cv-dec cv-hide" id="cvDecline" type="button" aria-label="' + esc(T('cvDecline')) + '" title="' + esc(T('cvDecline')) + '">' + G.hangup + '</button>' +
            '<button class="cv-cbtn cv-end cv-hide" id="cvHangup" type="button" aria-label="' + esc(T('cvHangup')) + '" title="' + esc(T('cvHangup')) + '">' + G.hangup + '</button>' +
          '</div>' +
        '</div>'));
    }
    if (!$('#cvView')) document.body.appendChild(elFrom('<div id="cvView" role="dialog" aria-modal="true"><button type="button" id="cvViewClose" aria-label="' + esc(T('cvClose')) + '">' + G.x + '</button><div id="cvViewBody"></div></div>'));
    if (!$('#cvAttachSheet')) {
      var sh = elFrom('<div class="sheetwrap" id="cvAttachSheet" role="dialog" aria-modal="true" aria-labelledby="cvAttachTitle"><div class="sheet cv-sheet"><div class="grab"></div>' +
        '<div class="sheet-head"><h3 id="cvAttachTitle">' + G.clip + '<span>' + esc(T('cvAttachTitle')) + '</span></h3><button class="sheet-close" type="button" id="cvAttachClose" aria-label="' + esc(T('cancel')) + '">' + G.x + '</button></div>' +
        '<div class="sheet-body cv-body">' +
          '<button class="cv-rowbtn" type="button" data-cv-pick="image"><span class="cv-ric">' + G.image + '</span><span class="cv-rmeta"><b>' + esc(T('cvPickImage')) + '</b><span>' + esc(T('cvPickImageHint')) + '</span></span></button>' +
          '<button class="cv-rowbtn" type="button" data-cv-pick="video"><span class="cv-ric">' + G.video + '</span><span class="cv-rmeta"><b>' + esc(T('cvPickVideo')) + '</b><span>' + esc(T('cvPickVideoHint')) + '</span></span></button>' +
          '<button class="cv-rowbtn" type="button" data-cv-pick="file"><span class="cv-ric">' + G.file + '</span><span class="cv-rmeta"><b>' + esc(T('cvPickFile')) + '</b><span>' + esc(T('cvPickFileHint')) + '</span></span></button>' +
        '</div></div></div>');
      document.body.appendChild(sh);
      sh.addEventListener('click', function (e) { if (e.target === sh) sh.classList.remove('on'); });
    }
    if (!$('#cvCalls')) {
      document.body.appendChild(elFrom(
        '<div class="overlay" id="cvCalls" role="dialog" aria-modal="true" aria-labelledby="cvCallsTitle"><div class="ovinner">' +
          '<div class="ovhead"><button class="ovback" type="button" data-cv-close="cvCalls" aria-label="' + esc(T('cvBack')) + '">' + G.back + '</button><h2 id="cvCallsTitle">' + esc(T('cvCallsTitle')) + '</h2></div>' +
          '<div class="ovbody" style="padding-top:10px"><div id="cvCallsList"></div></div>' +
        '</div></div>'));
    }
    if (!$('#cvGroupNew')) {
      document.body.appendChild(elFrom(
        '<div class="overlay" id="cvGroupNew" role="dialog" aria-modal="true" aria-labelledby="cvGroupNewTitle"><div class="ovinner">' +
          '<div class="ovhead"><button class="ovback" type="button" data-cv-close="cvGroupNew" aria-label="' + esc(T('cvBack')) + '">' + G.back + '</button><h2 id="cvGroupNewTitle">' + esc(T('cvNewGroup')) + '</h2></div>' +
          '<div class="ovbody">' +
            '<div class="field" style="margin-bottom:10px"><label for="cvGroupName">' + esc(T('cvGroupNameLabel')) + '</label><input class="input" id="cvGroupName" type="text" maxlength="60" autocomplete="off" placeholder="' + esc(T('cvGroupNamePh')) + '"></div>' +
            '<div id="cvGroupErr" style="color:#FDA4AF;font-size:12.5px;font-weight:700;min-height:18px;margin:0 4px 6px"></div>' +
            '<div class="field" style="margin-bottom:6px"><label>' + esc(T('cvGroupMembersLabel')) + '</label></div>' +
            '<div class="searchbar" style="margin:0 0 8px"><span class="ic">' + G.users + '</span><input id="cvGroupSearch" type="search" autocomplete="off" placeholder="' + esc(T('msgsNewSearchPh')) + '" style="padding-inline-start:43px"></div>' +
            '<div id="cvGroupPick"></div>' +
            '<button class="btn primary block" type="button" id="cvGroupCreate" style="margin-top:12px">' + esc(T('cvGroupCreate')) + '</button>' +
          '</div>' +
        '</div></div>'));
    }
    if (!$('#cvGroup')) {
      document.body.appendChild(elFrom(
        '<div class="overlay" id="cvGroup" role="dialog" aria-modal="true" aria-labelledby="cvGroupTitle"><div class="ovinner">' +
          '<div class="ovhead"><button class="ovback" type="button" data-cv-close="cvGroup" aria-label="' + esc(T('cvBack')) + '">' + G.back + '</button><h2 id="cvGroupTitle"></h2></div>' +
          '<div class="ovbody">' +
            '<div id="cvGroupRenameRow" style="display:flex;gap:8px;align-items:center;margin-bottom:10px"><input class="input" id="cvGroupRename" type="text" maxlength="60" autocomplete="off" style="flex:1"><button class="btn ghost sm" type="button" id="cvGroupRenameBtn">' + esc(T('cvGroupRenameBtn')) + '</button></div>' +
            '<div class="cv-sec" style="margin:8px 4px 4px"><span id="cvGroupMembersCount"></span></div>' +
            '<div id="cvGroupMembers"></div>' +
            '<div id="cvGroupAddWrap">' +
              '<div class="cv-sec" style="margin:14px 4px 4px"><span>' + esc(T('cvGroupAddTitle')) + '</span></div>' +
              '<div id="cvGroupAddList"></div>' +
            '</div>' +
            '<button class="btn danger block" type="button" id="cvGroupLeave" style="margin-top:16px">' + esc(T('cvGroupLeave')) + '</button>' +
          '</div>' +
        '</div></div>'));
    }
  }
  function openView(url, type) {
    var v = $('#cvView'); if (!v) return;
    var body = $('#cvViewBody');
    body.innerHTML = type === 'video' ? '<video src="' + esc(url) + '" controls autoplay playsinline></video>' : '<img src="' + esc(url) + '" alt="">';
    v.classList.add('on');
  }
  function closeView() { var v = $('#cvView'); if (!v) return; v.classList.remove('on'); $('#cvViewBody').innerHTML = ''; }
  function pickFile(kind) {
    var sh = $('#cvAttachSheet'); if (sh) sh.classList.remove('on');
    var id = kind === 'image' ? '#cvFileImg' : kind === 'video' ? '#cvFileVid' : '#cvFileAny';
    var inp = $(id); if (inp) { inp.value = ''; inp.click(); }
  }

  /* ==========================================================================
     EVENT WIRING
     ========================================================================== */
  function onClick(e) {
    var t = e.target; if (!(t && t.closest)) return;
    var el;
    if ((el = t.closest('[data-cv-close]'))) { var o = $('#' + el.getAttribute('data-cv-close')); if (o) o.classList.remove('on'); return; }
    if ((el = t.closest('[data-cv-dm]'))) { openDmById(Number(el.getAttribute('data-cv-dm'))); return; }
    if ((el = t.closest('[data-cv-group]'))) { openGroup(el.getAttribute('data-cv-group')); return; }
    if ((el = t.closest('[data-cv-reply]'))) { startReply(el.getAttribute('data-cv-reply')); return; }
    if ((el = t.closest('[data-cv-del]'))) { deleteMsg(el.getAttribute('data-cv-del')); return; }
    if ((el = t.closest('[data-cv-zoom]'))) { openView(el.getAttribute('data-cv-zoom'), 'image'); return; }
    if ((el = t.closest('[data-cv-pick]'))) { pickFile(el.getAttribute('data-cv-pick')); return; }
    if ((el = t.closest('[data-cv-pickuser]'))) {
      var uid = el.getAttribute('data-cv-pickuser');
      if (!S.newGroupSel) S.newGroupSel = {};
      S.newGroupSel[uid] = !S.newGroupSel[uid];
      renderGroupPicker($('#cvGroupSearch') ? $('#cvGroupSearch').value : '');
      return;
    }
    if ((el = t.closest('[data-cv-callback]'))) {
      var u = byId(el.getAttribute('data-cv-callback'));
      var k = el.getAttribute('data-cv-kind');
      if (u) { var co = $('#cvCalls'); if (co) co.classList.remove('on'); startCall(k, u); }
      return;
    }
    if ((el = t.closest('[data-cv-kick]'))) { groupKick(el.getAttribute('data-cv-kick')); return; }
    if ((el = t.closest('[data-cv-addmember]'))) { groupAddMember(el.getAttribute('data-cv-addmember')); return; }
    if (t.closest('#cvReplyCancel')) { S.replyTo = null; renderReplyBar(); return; }
    if (t.closest('#cvAttachClose')) { var s0 = $('#cvAttachSheet'); if (s0) s0.classList.remove('on'); return; }
    if (t.closest('#cvAttach')) { var s1 = $('#cvAttachSheet'); if (s1) s1.classList.add('on'); return; }
    if (t.closest('#cvMic')) { toggleRecording(); return; }
    if (t.closest('#cvRecCancel')) { stopRecording(true); return; }
    if (t.closest('#cvRecStop')) { stopRecording(false); return; }
    if (t.closest('#cvCallAudio')) { startCall('audio'); return; }
    if (t.closest('#callBtn')) { startCall('video'); return; }
    if (t.closest('#cvAccept')) { acceptCall(); return; }
    if (t.closest('#cvDecline')) { declineCall(); return; }
    if (t.closest('#cvHangup')) { hangup(); return; }
    if (t.closest('#cvMute')) { toggleMute(); return; }
    if (t.closest('#cvCam')) { toggleCam(); return; }
    if (t.closest('#cvCallsBtn')) { openCalls(); return; }
    if (t.closest('#cvNewGroup')) { openGroupNew(); return; }
    if (t.closest('#cvGroupInfoBtn')) { openGroupInfo(); return; }
    if (t.closest('#cvGroupCreate')) { createGroup(); return; }
    if (t.closest('#cvGroupRenameBtn')) { groupRename(); return; }
    if (t.closest('#cvGroupLeave')) { groupLeave(); return; }
    if (t.closest('#cvViewClose') || t.id === 'cvView') { closeView(); return; }
  }
  function wire() {
    document.addEventListener('click', onClick);
    var ci = $('#chatIn');
    if (ci) ci.addEventListener('input', onComposerInput);
    var gs = $('#cvGroupSearch');
    if (gs) gs.addEventListener('input', function () { loadDirectoryForGroups(this.value); });
    ['#cvFileImg', '#cvFileVid', '#cvFileAny'].forEach(function (s) {
      var inp = $(s); if (!inp) return;
      inp.addEventListener('change', function () {
        var f = inp.files && inp.files[0]; if (!f) return;
        var k = s === '#cvFileImg' ? 'image' : s === '#cvFileVid' ? 'video' : (/^image\//.test(f.type) ? 'image' : /^video\//.test(f.type) ? 'video' : /^audio\//.test(f.type) ? 'audio' : 'file');
        sendAttachment(f, k);
      });
    });
    var ovChat = $('#ov-chat');
    if (ovChat) new MutationObserver(function () {
      if (ovChat.classList.contains('on')) { markRead(); syncComposer(); }
      else { stopRecording(true); syncComposer(); }
    }).observe(ovChat, { attributes: true, attributeFilter: ['class'] });
    var ovMsgs = $('#ov-msgs');
    if (ovMsgs) new MutationObserver(function () {
      if (ovMsgs.classList.contains('on')) { S.q = $('#msgSearch') ? String($('#msgSearch').value || '').trim().toLowerCase() : ''; loadLists(); refreshHistoryBadge(); }
    }).observe(ovMsgs, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { markRead(); if (S.me && !S.socket) watchAuth(); } });
    window.addEventListener('online', function () { if (S.me && !S.socket) connectSocket(); });
    window.addEventListener('pagehide', function () { if (S.call) { try { if (S.socket && S.call.id) S.socket.emit('call:end', { callId: S.call.id }); } catch (e) {} } if (S.rec) stopRecording(true); });
  }

  /* ==========================================================================
     SESSION WATCH (login / logout / account switch)
     ========================================================================== */
  function teardownSession() {
    if (S.call) { try { if (S.socket && S.call.id) S.socket.emit('call:end', { callId: S.call.id }); } catch (e) {} cleanupCall(); }
    if (S.rec) stopRecording(true);
    S.me = null; S.cur = null; S.threads = []; S.groups = []; S.users = {}; S.replyTo = null; S.unseenMissed = 0; S.history = []; S.newGroupSel = {};
    disconnectSocket();
    ['#ov-chat', '#cvCalls', '#cvGroupNew', '#cvGroup', '#cvAttachSheet', '#cvView'].forEach(function (s) { var o = $(s); if (o) o.classList.remove('on'); });
    var cv = $('#cvCall'); if (cv) cv.classList.remove('on');
    renderList(); updateBadges();
  }
  function startSession() {
    var t = tok(); if (!t) return;
    api('/api/me').then(function (r) { return r.ok ? r.json() : null; }).then(function (me) {
      if (tok() !== t) return;
      if (!me || !me.id) { teardownSession(); return; }
      S.me = me; rememberUser(me); S.mePromise = null;
      connectSocket();
      loadLists(); refreshHistoryBadge();
    }).catch(function () { S.mePromise = null; });
  }
  function watchAuth() {
    var t = tok();
    if (t === S.token) { if (t && S.me && !S.socket) connectSocket(); return; }
    var had = S.token; S.token = t;
    if (!t) { if (had || S.me) teardownSession(); return; }
    if (had) teardownSession();
    startSession();
  }

  /* ==========================================================================
     BOOT + verification surface
     ========================================================================== */
  function snapshot() {
    var c = S.call, cur = S.cur;
    var out = {
      connected: S.connected, me: S.me && S.me.id,
      cur: cur ? { kind: cur.kind, id: cur.kind === 'dm' ? cur.uid : cur.gid, loaded: cur.loaded, count: cur.msgs.length } : null,
      threads: S.threads.length, groups: S.groups.length, unreadMissed: S.unseenMissed || 0, call: null
    };
    if (c) {
      var pc = c.pc;
      out.call = {
        id: c.id, kind: c.kind, role: c.role, status: c.status, peer: c.peer && c.peer.id,
        pcState: pc ? pc.connectionState : null, iceState: pc ? pc.iceConnectionState : null, signalingState: pc ? pc.signalingState : null,
        localAudio: c.local ? c.local.getAudioTracks().length : 0, localVideo: c.local ? c.local.getVideoTracks().length : 0,
        remoteAudio: c.remote ? c.remote.getAudioTracks().length : 0, remoteVideo: c.remote ? c.remote.getVideoTracks().length : 0,
        remoteActive: c.remote ? c.remote.getTracks().filter(function (t) { return t.readyState === 'live'; }).length : 0,
        muted: !!c.muted, camOff: !!c.camOff, live: c.status === 'live',
        duration: c.startedAt ? Math.round((Date.now() - c.startedAt) / 1000) : 0,
        rt: { audio: !!(c.local && c.local.getAudioTracks().length), video: !!(c.local && c.local.getVideoTracks().length) }
      };
    }
    return out;
  }
  function callStats() {
    var c = S.call; if (!c || !c.pc) return Promise.resolve(null);
    var out = { inbound: {}, outbound: {}, pair: null, transport: null };
    return c.pc.getStats().then(function (report) {
      report.forEach(function (r) {
        if (r.type === 'inbound-rtp') { var k = r.kind || r.mediaType; if (!k) return; out.inbound[k] = { packets: r.packetsReceived || 0, bytes: r.bytesReceived || 0, audioLevel: r.audioLevel }; }
        if (r.type === 'outbound-rtp') { var k2 = r.kind || r.mediaType; if (!k2) return; out.outbound[k2] = { packets: r.packetsSent || 0, bytes: r.bytesSent || 0 }; }
        if (r.type === 'transport') out.transport = { dtls: r.dtlsState, ice: r.iceState, selectedPair: r.selectedCandidatePairId || null };
        if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') out.pair = { state: r.state, protocol: r.protocol, local: r.localCandidateId, remote: r.remoteCandidateId };
      });
      return out;
    }).catch(function (e) { return { error: String((e && e.message) || e) }; });
  }
  function boot() {
    if (S.booted) return;
    if (!document.body) return;
    S.booted = true;
    buildUi(); wire(); watchAuth(); refreshHistoryBadge();
    setInterval(watchAuth, 1200);
  }

  window.__cv2 = {
    ownsChat: function () { return true; },
    openDm: openDm, openGroup: openGroup, render: render, send: send, renderThreads: renderThreads,
    startCall: startCall, acceptCall: acceptCall, declineCall: declineCall, hangup: hangup,
    refreshLists: loadLists, refreshHistory: refreshHistoryBadge, state: snapshot, stats: callStats,
    refreshCalls: renderCalls
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
