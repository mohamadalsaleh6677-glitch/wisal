/* ==========================================================================
   SOCIA — front-end application (vanilla JS, served same-origin, no build).
   Everything here talks to the real /api endpoints; no mock data is created.
   ========================================================================== */
(function () {
'use strict';
// Async Google-Fonts stylesheet: enabled from JS so the CSP needs no inline event handlers.
try { Array.prototype.forEach.call(document.querySelectorAll('link[data-async-css]'), function (l) { l.media = 'all'; }); } catch (e) {}

var $ = function (s, r) { return (r || document).querySelector(s); };
var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}
function cssEsc(s) { return String(s).replace(/["\\]/g, '\\$&'); }
function store(k, v) {
  try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; }
}
function unstore(k) { try { localStorage.removeItem(k); } catch (e) {} }

/* ---------- language ---------- */
var DICT = window.SOCIA_I18N || { ar: {}, en: {} };
var lang = store('socia_lang') === 'en' ? 'en' : 'ar';
function tr(k, v) {
  var s = (DICT[lang] && DICT[lang][k]) || (DICT.ar && DICT.ar[k]) || k;
  if (v) s = String(s).replace(/\{(\w+)\}/g, function (_, n) { return v[n] != null ? v[n] : ''; });
  return s;
}
function fmt(n) {
  n = Number(n) || 0;
  if (lang === 'ar') return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + ' ألف' : String(n);
  if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}
function timeAgo(d) {
  var ms = Date.now() - new Date(d).getTime();
  var m = Math.floor(ms / 60000);
  if (!isFinite(m) || m < 1) return tr('timeNow');
  if (m < 60) return tr('timeMin', { n: m });
  var h = Math.floor(m / 60);
  if (h < 24) return tr('timeHour', { n: h });
  return tr('timeDay', { n: Math.floor(h / 24) });
}

/* ---------- icons (unified 24px line set, stroke = currentColor) ---------- */
var S = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">';
var IC = {
  download: S + '<path d="M12 3v12m0 0 4.2-4.2M12 15l-4.2-4.2M4 20h16"/></svg>',
  phone: S + '<rect x="6.5" y="2.5" width="11" height="19" rx="3"/><path d="M11 18.5h2"/></svg>',
  translate: S + '<path d="M3.5 5.5h9M8 3.2v2.3M10.8 5.5c-.9 3.5-3.2 6.3-6.8 8.1M5.6 5.5c.8 3.3 3 5.9 6.1 7.7"/><path d="m13.4 20.5 3.5-8.6 3.5 8.6M14.7 17.6h4.4"/>' + '</svg>',
  home: S + '<path d="M3 10.6 12 3.2l9 7.4V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
  search: S + '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.9-3.9"/></svg>',
  plus: S + '<path d="M12 5v14M5 12h14"/></svg>',
  reels: S + '<rect x="3" y="3" width="18" height="18" rx="5.5"/><path d="M3 8.6h18M8.2 3l2.9 5.6M14.2 3l2.9 5.6"/><path d="m10.6 12.1 4.8 2.9-4.8 2.9z" fill="currentColor" stroke="none"/></svg>',
  users: S + '<circle cx="9" cy="8" r="3.4"/><path d="M2.8 20c.5-3.4 3-5.2 6.2-5.2s5.7 1.8 6.2 5.2"/><path d="M16 4.9a3.3 3.3 0 0 1 0 6.4M17.6 14.9c2 .6 3.3 2.3 3.6 5.1"/></svg>',
  heart: S + '<path d="M12 20.6C6.2 16.7 3.2 13.4 3.2 9.8 3.2 7.2 5.1 5.3 7.5 5.3c1.8 0 3.3.9 4.5 2.5 1.2-1.6 2.7-2.5 4.5-2.5 2.4 0 4.3 1.9 4.3 4.5 0 3.6-3 6.9-8.8 10.8z"/></svg>',
  msg: S + '<path d="M21 11.6a8.4 8.4 0 0 1-12.2 7.4L3.2 20.8l1.9-5.4A8.4 8.4 0 1 1 21 11.6z"/></svg>',
  comment: S + '<path d="M21 11.6a8.4 8.4 0 0 1-12.2 7.4L3.2 20.8l1.9-5.4A8.4 8.4 0 1 1 21 11.6z"/></svg>',
  share: S + '<path d="M21 3 10.4 13.6M21 3l-6.7 18-3.9-7.4L3 9.7z"/></svg>',
  save: S + '<path d="M6 3.5h12a.8.8 0 0 1 .8.8V21l-6.8-4.6L5.2 21V4.3a.8.8 0 0 1 .8-.8z"/></svg>',
  dots: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
  back: S + '<path d="m9 5 7 7-7 7"/></svg>',
  chev: S + '<path d="m6 9 6 6 6-6"/></svg>',
  menu: S + '<path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  grid: S + '<rect x="3" y="3" width="18" height="18" rx="3.5"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/></svg>',
  edit: S + '<path d="M16.5 3.9 20.1 7.5 8.8 18.8H5.2v-3.6z"/><path d="m14 6.4 3.6 3.6"/></svg>',
  vol: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.4v5.2h3.6L12.8 19V5L7.6 9.4z" fill="currentColor"/><path d="M16.2 8.8a4.6 4.6 0 0 1 0 6.4M18.8 6.2a8.2 8.2 0 0 1 0 11.6"/></svg>',
  mute: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.4v5.2h3.6L12.8 19V5L7.6 9.4z" fill="currentColor"/><path d="m16.2 9.4 4.6 5.2M20.8 9.4l-4.6 5.2"/></svg>',
  music: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 18V6l10-2v11.5"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/></svg>',
  user: S + '<circle cx="12" cy="8" r="3.8"/><path d="M4.5 20.2c.7-3.6 3.7-5.5 7.5-5.5s6.8 1.9 7.5 5.5"/></svg>',
  lock: S + '<rect x="4.5" y="10.5" width="15" height="10" rx="3"/><path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7"/></svg>',
  eye: S + '<path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
  eyeOff: S + '<path d="M4 4l16 16M9.9 5.9A9.6 9.6 0 0 1 12 5.8c6 0 9.5 6.2 9.5 6.2a17 17 0 0 1-3.2 4M6 7.6A16 16 0 0 0 2.5 12S6 18.2 12 18.2c1.3 0 2.5-.3 3.6-.7"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
  alert: S + '<path d="M12 3.6 2.8 19.4h18.4z"/><path d="M12 9.6v4.2M12 16.6v.2"/></svg>',
  globe: S + '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.5 4 5.6 4 9s-1.4 6.5-4 9c-2.6-2.5-4-5.6-4-9s1.4-6.5 4-9z"/></svg>',
  shield: S + '<path d="M12 3 19 5.8v5.6c0 4.4-2.8 7.9-7 9.6-4.2-1.7-7-5.2-7-9.6V5.8z"/><path d="m8.8 12 2.3 2.3 4.1-4.4"/></svg>',
  settings: S + '<circle cx="12" cy="12" r="3.1"/><path d="M19.2 12a7.3 7.3 0 0 0-.1-1.2l2-1.5-2-3.4-2.3.9a7.4 7.4 0 0 0-2-1.2L14.4 3h-4l-.4 2.6a7.4 7.4 0 0 0-2 1.2l-2.3-.9-2 3.4 2 1.5a7.3 7.3 0 0 0 0 2.4l-2 1.5 2 3.4 2.3-.9a7.4 7.4 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7.4 7.4 0 0 0 2-1.2l2.3.9 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/></svg>',
  logout: S + '<path d="M9.5 4H6.2A2.2 2.2 0 0 0 4 6.2v11.6A2.2 2.2 0 0 0 6.2 20h3.3"/><path d="M15.5 8.2 19.3 12l-3.8 3.8M19 12H9.5"/></svg>',
  verified: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2.2 14.6 4l3.2-.3 1.3 2.9 2.8 1.5-.5 3.2 1.9 2.6-1.9 2.6.5 3.2-2.8 1.5-1.3 2.9-3.2-.3L12 21.8 9.4 20l-3.2.3-1.3-2.9-2.8-1.5.5-3.2L.7 11.9l1.9-2.6-.5-3.2 2.8-1.5L6.2 3.7l3.2.3z"/><path d="m8 12.1 2.7 2.7 5.3-5.6" fill="none" stroke="#050405" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: S + '<path d="M6 6l12 12M18 6 6 18"/></svg>',
  send: S + '<path d="M21 3 10.4 13.6M21 3l-6.7 18-3.9-7.4L3 9.7z"/></svg>',
  video: S + '<rect x="3" y="6.5" width="12.5" height="11" rx="3"/><path d="m15.5 10.6 5.5-3.2v9.2l-5.5-3.2z"/></svg>',
  upload: S + '<path d="M12 16V4.5M7.5 8.5 12 4l4.5 4.5"/><path d="M4 15.5v2.3A2.2 2.2 0 0 0 6.2 20h11.6a2.2 2.2 0 0 0 2.2-2.2v-2.3"/></svg>',
  story: S + '<circle cx="12" cy="12" r="8.6" stroke-dasharray="3.2 3.4"/><path d="M12 8.5v7M8.5 12h7"/></svg>',
  external: S + '<path d="M13.5 4.5H19.5V10.5M19.5 4.5 11 13"/><path d="M18 14.5v3.3a2.2 2.2 0 0 1-2.2 2.2H6.2A2.2 2.2 0 0 1 4 17.8V8.2A2.2 2.2 0 0 1 6.2 6H9.5"/></svg>',
  pin: S + '<path d="M12 21s6.4-5.5 6.4-10.6A6.4 6.4 0 0 0 5.6 10.4C5.6 15.5 12 21 12 21z"/><circle cx="12" cy="10.4" r="2.3"/></svg>',
  trash: S + '<path d="M4.5 7h15M9.5 7V4.8h5V7M6.8 7l.8 12.2A1.8 1.8 0 0 0 9.4 21h5.2a1.8 1.8 0 0 0 1.8-1.8L17.2 7"/><path d="M10.2 11v6M13.8 11v6"/></svg>',
  link: S + '<path d="M10.2 13.8a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7l-1.2 1.2"/><path d="M13.8 10.2a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7l1.2-1.2"/></svg>',
  sparkle: S + '<path d="M12 3.2 14 9.8l6.6 2-6.6 2L12 20.4l-2-6.6-6.6-2 6.6-2z"/></svg>',
  check: S + '<path d="m5 12.6 4.6 4.6L19.2 7.4"/></svg>',
  copy: S + '<rect x="8.5" y="8.5" width="11.5" height="11.5" rx="3"/><path d="M15.5 8.5V7a2.5 2.5 0 0 0-2.5-2.5H7A2.5 2.5 0 0 0 4.5 7v6A2.5 2.5 0 0 0 7 15.5h1.5"/></svg>'
};
function hydrateIcons(root) {
  $$('[data-ic]', root || document).forEach(function (el) {
    var n = el.getAttribute('data-ic');
    if (n && IC[n]) el.innerHTML = IC[n];
  });
}

/* ---------- API helpers ---------- */
function token() { return store('socia_token'); }
function api(path, method, body, isForm) {
  var headers = {};
  var tok = token();
  if (tok) headers.Authorization = 'Bearer ' + tok;
  var opts = { method: method || 'GET', headers: headers };
  if (body !== undefined && body !== null) {
    if (isForm) opts.body = body;
    else { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  }
  return fetch(path, opts);
}
function jsonOf(r) { return r.json().catch(function () { return null; }); }

var AVCOLORS = [
  'linear-gradient(135deg,#8E2148,#300A19)', 'linear-gradient(135deg,#B8893E,#5C3A12)',
  'linear-gradient(135deg,#5A1230,#2E0C1B)', 'linear-gradient(135deg,#B4678A,#4A1530)',
  'linear-gradient(135deg,#C9A063,#5A3B14)', 'linear-gradient(135deg,#6E1839,#2A0A18)'
];
function colorFor(u) {
  var s = String(u || ''), h = 0;
  for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return AVCOLORS[h % AVCOLORS.length];
}
function initialOf(u) { var s = String(u || 'S').trim(); return (s[0] || 'S').toUpperCase(); }
function userOf(username) {
  var x = USERS[username];
  return x || { username: username || 'user', display_name: username || '', avatar_url: null, is_founder: false };
}
function rememberUser(u) {
  if (!u || !u.username) return;
  var prev = USERS[u.username] || {};
  USERS[u.username] = {
    id: u.id != null ? u.id : prev.id,
    username: u.username,
    display_name: u.display_name || prev.display_name || u.username,
    avatar_url: u.avatar_url !== undefined ? u.avatar_url : (prev.avatar_url || null),
    is_founder: u.is_founder !== undefined ? !!u.is_founder : !!prev.is_founder
  };
  if (u.id != null) USER_IDS[u.username] = u.id;
}
function avHTML(u) {
  var x = (u && typeof u === 'object') ? u : userOf(u);
  var inner = x.avatar_url ? '<img src="' + esc(x.avatar_url) + '" alt="" loading="lazy" decoding="async">' : esc(initialOf(x.display_name || x.username));
  return '<span class="av" style="background:' + colorFor(x.username) + '">' + inner + '</span>';
}
function tagsHTML(c) {
  return esc(c).replace(/#([\p{L}\p{N}_]+)/gu, '<span class="tags">#$1</span>');
}

/* ---------- state ---------- */
var ME = { id: null, u: '', name: '', founder: false, private: false, avatar: null, bio: '', cover: null, pinned: [] };
var USERS = {}, USER_IDS = {}, POSTS = [], STORIES = [], THREADS = [], NOTIFS = [], DIRECTORY = [];
var state = {
  cur: 'home', exploreFilter: 'all', commTab: 'tags', notifFilter: 'all', ptab: 'posts',
  liked: {}, saved: {}, following: {}, requested: {}, likeBusy: {}, followBusy: {}, comments: {}, muted: true,
  menuPost: null, cmtTarget: null, shareCtx: null, captionTarget: null, curThread: null,
  seenPostIds: {}, booted: false, hasPosts: false, postsError: false, storyPos: 0, reelBuilt: false, activeReel: -1,
  viewed: {}, collections: [], colActive: null, colItems: null, colPickPost: null
};

/* ---------- performance helpers (incremental feed, idle work, debounce) ---------- */
var FEED_CHUNK = 12;
var feedLimit = FEED_CHUNK, feedMoreIO = null;
function schedIdle(fn, ms) {
  if (window.requestIdleCallback) { try { window.requestIdleCallback(fn, { timeout: ms || 2000 }); return; } catch (e) {} }
  setTimeout(fn, Math.min(ms || 400, 800));
}

/* ---------- toast / sheets / overlays ---------- */
var toastT = null;
function toast(msg, kind) {
  var el = $('#toast');
  if (!el) return;
  el.textContent = msg;
  el.className = 'go' + (kind ? ' ' + kind : '');
  clearTimeout(toastT);
  toastT = setTimeout(function () { el.className = ''; }, 2400);
}
function openOv(id) { var el = $('#' + id); if (el) el.classList.add('on'); }
function closeOv(id) { var el = $('#' + id); if (el) el.classList.remove('on'); }
function openSheet(id) { var el = $('#' + id); if (el) el.classList.add('on'); }
function closeSheet(id) { var el = $('#' + id); if (el) el.classList.remove('on'); }

var confirmCb = null;
function confirmDialog(o) {
  var ic = $('#confirmIc');
  ic.innerHTML = IC[o.icon || 'trash'];
  ic.className = 'confirm-ic' + (o.gold ? ' gold' : '');
  $('#confirmTitle').textContent = o.title || '';
  $('#confirmBody').textContent = o.body || '';
  var ok = $('#confirmOk');
  ok.textContent = o.okLabel || tr('deleteBtn');
  ok.className = 'btn ' + (o.danger === false ? 'primary' : 'danger');
  $('#confirmCancel').textContent = o.cancelLabel || tr('cancel');
  confirmCb = o.onOk || null;
  openSheet('confirmDialog');
  setTimeout(function () { try { ok.focus(); } catch (e) {} }, 60);
}
function renderMenu(items) {
  var html = items.map(function (it) {
    if (it.sep) return '<div class="menu-sep"></div>';
    return '<button class="menu-item' + (it.danger ? ' danger' : '') + (it.gold ? ' gold' : '') + '" type="button" data-menu="' + esc(it.key || '') + '">' + (IC[it.ic] || '') + '<span>' + esc(it.label) + '</span></button>';
  }).join('');
  var body = $('#postMenuBody');
  body.innerHTML = html + '<div class="menu-sep"></div><button class="menu-item" type="button" data-menu="__close">' + IC.x + '<span>' + esc(tr('cancel')) + '</span></button>';
  body._items = items;
  openSheet('postMenu');
}
$('#postMenuBody').addEventListener('click', function (e) {
  var b = e.target.closest('[data-menu]');
  if (!b) return;
  var key = b.getAttribute('data-menu');
  closeSheet('postMenu');
  if (key === '__close') return;
  var items = this._items || [];
  for (var i = 0; i < items.length; i++) if (items[i].key === key && items[i].fn) { items[i].fn(); break; }
});
$$('.sheetwrap').forEach(function (sh) {
  sh.addEventListener('click', function (e) { if (e.target === sh) sh.classList.remove('on'); });
});
$('#confirmOk').addEventListener('click', function () {
  var cb = confirmCb; confirmCb = null; closeSheet('confirmDialog'); if (cb) cb();
});
$('#confirmCancel').addEventListener('click', function () { confirmCb = null; closeSheet('confirmDialog'); });

/* ---------- language application ---------- */
function applyLang() {
  var html = document.documentElement;
  html.setAttribute('lang', lang);
  html.setAttribute('dir', lang === 'ar' ? 'rtl' : 'ltr');
  $$('[data-i18n]').forEach(function (el) { el.textContent = tr(el.getAttribute('data-i18n')); });
  $$('[data-i18n-ph]').forEach(function (el) { el.setAttribute('placeholder', tr(el.getAttribute('data-i18n-ph'))); });
  $$('[data-i18n-aria]').forEach(function (el) { el.setAttribute('aria-label', tr(el.getAttribute('data-i18n-aria'))); });
  $$('.lang-lbl').forEach(function (el) { el.textContent = tr('langName'); });
  var st = $('#storyView'); if (st) st.setAttribute('aria-label', lang === 'ar' ? 'القصص' : 'Stories');
  $$('.stories').forEach(function (el) { el.setAttribute('aria-label', lang === 'ar' ? 'القصص' : 'Stories'); });
  $$('.searchbar input').forEach(function (el) { el.setAttribute('aria-label', el.getAttribute('placeholder') || ''); });
  document.title = lang === 'ar' ? 'سوشيا | SOCIA' : 'SOCIA | سوشيا';
}
function rerenderDynamic() {
  syncAuthTexts(); syncAuthError();
  var mute = $('#reelMute');
  if (mute) { mute.innerHTML = state.muted ? IC.mute : IC.vol; mute.setAttribute('aria-label', state.muted ? tr('reelsUnmuteAria') : tr('reelsMuteAria')); }
  renderStories(); renderFeed(); renderRail(); renderExplore(); renderCommunities(); renderProfileHeader(); renderProfGrid();
  if (state.cur === 'reels') buildReels();
  if ($('#ov-notifs').classList.contains('on')) renderNotifs();
  if ($('#ov-msgs').classList.contains('on')) renderThreads($('#msgSearch').value);
  if ($('#ov-newmsg').classList.contains('on')) renderUserPicker($('#userSearch').value);
  if ($('#ov-chat').classList.contains('on')) renderChat();
  if ($('#ov-settings').classList.contains('on')) renderSettings();
  renderCreateState();
  if ($('#ov-closefriends').classList.contains('on')) paintCloseFriends();
  paintAudSelected();
  if ($('#ov-archive').classList.contains('on')) openArchive();
  if ($('#commentsSheet').classList.contains('on')) renderComments();
}
function setLang(next) {
  lang = next === 'en' ? 'en' : 'ar';
  store('socia_lang', lang);
  applyLang();
  rerenderDynamic();
}
function toggleLang() { setLang(lang === 'ar' ? 'en' : 'ar'); }

/* ==========================================================================
   AUTH (welcome · sign-in · sign-up)
   ========================================================================== */
var signup = false, authBusy = false;
function setAuthView(which) {
  $('#view-welcome').classList.toggle('on', which === 'welcome');
  $('#view-auth').classList.toggle('on', which === 'auth');
  $('#authScreen').classList.toggle('auth-mode', which === 'auth');
  if (which !== 'auth') setAuthError('');
}
function setAuthError(msg) {
  var box = $('#authErr'); if (!box) return;
  $('#authErrTxt').textContent = msg || '';
  box.classList.toggle('on', !!msg);
}
function syncAuthError() {}
function syncAuthTexts() {
  var a = $('#authTitle'); if (!a) return;
  a.textContent = tr(signup ? 'authSignupTitle' : 'authLoginTitle');
  $('#authSub').textContent = tr(signup ? 'authSignupSub' : 'authLoginSub');
  $('#liSwitch').textContent = tr(signup ? 'authSwitchToLogin' : 'authSwitchToSignup');
  var lbl = $('#liGo .lbl'); if (lbl) lbl.textContent = authBusy ? tr('authLoading') : tr(signup ? 'authSignupBtn' : 'authLoginBtn');
}
function setAuthMode(isSignup) {
  signup = !!isSignup;
  $('#tabLogin').classList.toggle('on', !signup);
  $('#tabSignup').classList.toggle('on', signup);
  $('#tabLogin').setAttribute('aria-selected', String(!signup));
  $('#tabSignup').setAttribute('aria-selected', String(signup));
  $('#nameField').classList.toggle('hidden', !signup);
  $('#userHint').classList.toggle('hidden', !signup);
  $('#liPass').setAttribute('autocomplete', signup ? 'new-password' : 'current-password');
  syncAuthTexts(); setAuthError('');
}
var passVisible = false;
function syncPassPeek() {
  var b = $('#passPeek'); if (!b) return;
  b.innerHTML = passVisible ? IC.eyeOff : IC.eye;
  b.setAttribute('aria-label', tr(passVisible ? 'authHidePass' : 'authShowPass'));
  $('#liPass').setAttribute('type', passVisible ? 'text' : 'password');
}
function authFail(msg) {
  authBusy = false; $('#liGo').disabled = false; syncAuthTexts(); setAuthError(msg);
}
function finishLogin(d, fallbackUser) {
  var u = (d && d.user) || {};
  var uname = u.username || fallbackUser || '';
  store('socia_token', d.token);
  store('socia_user', uname);
  ME = {
    id: u.id != null ? u.id : null, u: uname, name: u.display_name || uname,
    founder: !!u.is_founder, private: !!u.is_private, avatar: u.avatar_url || null, bio: u.bio || ''
  };
  rememberUser({ id: u.id, username: uname, display_name: ME.name, avatar_url: ME.avatar, is_founder: ME.founder });
  authBusy = false;
  $('#liGo').disabled = false;
  $('#liPass').value = '';
  setAuthError(''); setAuthView('welcome'); setAuthMode(false);
  enterApp();
}
function submitAuth() {
  if (authBusy) return;
  var u = $('#liUser').value.trim();
  var p = $('#liPass').value;
  var name = $('#liName').value.trim();
  if (!u) { setAuthError(tr('errUserRequired')); try { $('#liUser').focus(); } catch (e) {} return; }
  if (!p) { setAuthError(tr('errPassRequired')); try { $('#liPass').focus(); } catch (e) {} return; }
  if (signup && (p.length < 6 || p.length > 72)) { setAuthError(tr('errPassShort')); return; }
  authBusy = true; $('#liGo').disabled = true; syncAuthTexts(); setAuthError('');
  var url = signup ? '/api/auth/register' : '/api/auth/login';
  var body = signup ? { username: u, password: p, display_name: name || u } : { username: u, password: p };
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    .then(function (r) { return jsonOf(r).then(function (d) { return { ok: r.ok, status: r.status, data: d || {} }; }); })
    .then(function (res) {
      if (!res.ok) {
        var code = res.data && res.data.error;
        if (res.status === 429) return authFail(tr('errRateLimited'));
        if (code === 'username taken') return authFail(tr('errUsernameTaken'));
        if (code === 'invalid username') return authFail(tr('errInvalidUsername'));
        if (code === 'account_disabled') return authFail(tr('errAccountDisabled'));
        if (code === 'account_banned') return authFail(tr('errAccountBanned'));
        if (code === 'registration_closed') return authFail(tr('errRegistrationClosed'));
        if (res.status === 401) return authFail(tr('errInvalidLogin'));
        if (/password/.test(String(code || ''))) return authFail(signup ? tr('errPassShort') : tr('errInvalidLogin'));
        return authFail(tr('errGeneric'));
      }
      if (!res.data || !res.data.token) return authFail(tr('errGeneric'));
      finishLogin(res.data, u);
      toast(tr(signup ? 'welcomeSignupToast' : 'welcomeLoginToast'), 'ok');
    })
    .catch(function (err) {
      var m = String((err && err.message) || '');
      authFail(/Failed to fetch|NetworkError|Load failed|fetch/i.test(m) ? tr('errNetwork') : tr('errGeneric'));
    });
}
function enterApp() {
  document.body.classList.add('authed');
  loadTrCfg(); loadFollowState();
  renderProfileHeader(); renderRail();
  go('home');
  loadProfile(); loadPosts();
  schedIdle(function () { loadThreads(); loadDirectory(); loadNotifications(); }, 1500);
}
function clearSession() {
  unstore('socia_token'); unstore('socia_user');
  CF.ids = []; CF.users = []; AUD.ids = []; AUD.users = [];
  POSTS = []; STORIES = []; THREADS = []; NOTIFS = []; DIRECTORY = [];
  USERS = {}; USER_IDS = {};
  TR.items = {}; TR.memo = {};
  state = {
    cur: 'home', exploreFilter: 'all', commTab: 'tags', notifFilter: 'all', ptab: 'posts',
    liked: {}, saved: {}, following: {}, requested: {}, likeBusy: {}, followBusy: {}, comments: {}, muted: true,
    menuPost: null, cmtTarget: null, shareCtx: null, captionTarget: null, curThread: null,
    seenPostIds: {}, booted: true, hasPosts: false, postsError: false, storyPos: 0, reelBuilt: false, activeReel: -1,
    viewed: {}, collections: [], colActive: null, colItems: null, colPickPost: null
  };
  ME = { id: null, u: '', name: '', founder: false, private: false, avatar: null, bio: '', cover: null, pinned: [] };
}
function doLogout() {
  closeOv('ov-chat'); closeOv('ov-newmsg'); closeOv('ov-msgs'); closeOv('ov-notifs'); closeOv('ov-settings'); closeOv('ov-edit'); closeOv('ov-create'); closeOv('ov-caption');
  var t = token();
  if (t) {
    // Revoke the session on the server before dropping the local token (best effort, keeps the page responsive).
    try { fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: '{}', keepalive: true }).catch(function () {}); } catch (e) {}
  }
  clearSession();
  document.body.classList.remove('authed');
  $('#feed').innerHTML = ''; $('#stories').innerHTML = ''; $('#profGrid').innerHTML = '';
  setAuthView('welcome'); setAuthMode(false);
  toast(tr('logoutDone'), 'ok');
}
/* ---------- privacy & account controls: block, blocked list, password, delete account ---------- */
function askBlockUser(username) {
  if (!username || !token()) return;
  confirmDialog({
    icon: 'shield', title: tr('blockConfirmTitle'), body: tr('blockConfirmBody', { u: username }), okLabel: tr('blockUser'), danger: true, onOk: function () {
      api('/api/users/' + encodeURIComponent(username) + '/block', 'POST', {}).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function () {
        delete state.following[username]; delete state.requested[username];
        toast(tr('blockedToast', { u: username }), 'ok');
        loadPosts(); loadStories();
      }).catch(function () { toast(tr('blockFail'), 'err'); });
    }
  });
}
function openBlocked() {
  openOv('ov-blocked');
  var box = $('#blockedList');
  box.innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('blockedLoading')) + '</div>';
  api('/api/me/blocks').then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (rows) {
    if (!rows.length) { box.innerHTML = '<div class="empty"><div>' + esc(tr('setBlockedEmpty')) + '</div></div>'; return; }
    box.innerHTML = rows.map(function (u) {
      return '<div class="review-card"><div class="rc-top"><b dir="ltr">@' + esc(u.username) + '</b>' +
        '<button class="btn ghost sm" type="button" data-unblock="' + esc(u.username) + '">' + esc(tr('unblock')) + '</button></div>' +
        (u.display_name ? '<div class="rc-excerpt">' + esc(u.display_name) + '</div>' : '') + '</div>';
    }).join('');
  }).catch(function () { box.innerHTML = '<div class="empty err"><div>' + esc(tr('errGeneric')) + '</div></div>'; });
}
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-unblock]');
  if (!b) return;
  var uname = b.getAttribute('data-unblock');
  b.disabled = true;
  api('/api/users/' + encodeURIComponent(uname) + '/block', 'DELETE').then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function () {
    toast(tr('unblockDone'), 'ok'); openBlocked();
  }).catch(function () { b.disabled = false; toast(tr('errGeneric'), 'err'); });
});
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-freq]');
  if (!b) return;
  var act = b.getAttribute('data-freq'), uid = b.getAttribute('data-uid');
  b.disabled = true;
  api('/api/users/' + encodeURIComponent(uid) + '/follow/' + (act === 'accept' ? 'accept' : 'reject'), 'POST', {})
    .then(function (r) { return jsonOf(r).then(function (j) { return { ok: r.ok, data: j || {} }; }); })
    .then(function (res) {
      if (!res.ok) throw 0;
      // Accepting X's request means X now follows ME: it changes my follower count only, never my own
      // outgoing follow state (state.following / state.requested describe accounts I follow). Counts are
      // reconciled from the server by loadProfile() right after.
      if (act === 'accept' && ME.stats && typeof ME.stats.followers === 'number') {
        ME.stats.followers += 1;
        var sf = $('#stFollowers'); if (sf) sf.textContent = fmt(ME.stats.followers);
      }
      toast(tr(act === 'accept' ? 'followAccepted' : 'followRejected'), 'ok');
      loadNotifications(); loadPosts(); loadProfile(); loadDirectory();
    }).catch(function () { b.disabled = false; toast(tr('followFail'), 'err'); });
});
function askLogout() {
  confirmDialog({
    icon: 'logout', title: tr('logoutConfirmTitle'), body: tr('logoutConfirmBody'), okLabel: tr('logoutBtn'), onOk: doLogout
  });
}

/* ==========================================================================
   NAVIGATION
   ========================================================================== */
function syncNav(name) {
  $$('#bottomnav [data-go]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-go') === name); });
  $$('#side .snav[data-go]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-go') === name); });
}
function go(name, opts) {
  if (name === 'create') { openCreate(); return; }
  if (name === 'notifs') { openNotifs(); return; }
  if (name === 'msgs') { openMsgs(); return; }
  if (name === 'settings') { openSettings(); return; }
  var screens = ['home', 'explore', 'reels', 'communities', 'profile'];
  if (screens.indexOf(name) < 0) name = 'home';
  state.cur = name;
  if (name !== 'home') { $$('#feed video').forEach(function (v) { try { v.pause(); } catch (e) {} }); }
  screens.forEach(function (s) { var el = $('#scr-' + s); if (el) el.classList.toggle('on', s === name); });
  syncNav(name);
  if (name === 'reels') {
    buildReels();
    var wrap = $('#reelswrap');
    var at = (opts && typeof opts.reelAt === 'number') ? opts.reelAt : Math.max(0, state.activeReel);
    requestAnimationFrame(function () {
      if (at > 0 && wrap.clientHeight) wrap.scrollTop = at * wrap.clientHeight;
      setActiveReel(at);
    });
  } else {
    $$('#reelswrap video').forEach(function (v) { try { v.pause(); } catch (e) {} });
    if (name === 'home') observeFeedVideos();
    if (name === 'explore') renderExplore();
    if (name === 'profile') { renderProfGrid(); loadProfile(); }
    if (name === 'communities') renderCommunities();
    window.scrollTo(0, 0);
  }
}

/* ==========================================================================
   SHARED RENDER HELPERS
   ========================================================================== */
function emptyHTML(cls, ic, title, sub, actions) {
  var acts = (actions || []).map(function (a) {
    var attrs = a.open ? ' data-open="' + a.open + '"' : (a.go ? ' data-go="' + a.go + '"' : (a.act ? ' data-empty-act="' + a.act + '"' : ''));
    return '<button class="btn ' + (a.primary ? 'primary' : 'ghost') + ' sm" type="button"' + attrs + '>' + esc(a.label) + '</button>';
  }).join('');
  return '<div class="empty ' + (cls || '') + '"><span class="empty-ic">' + (IC[ic] || '') + '</span><b>' + esc(title) + '</b>' +
    (sub ? '<span>' + esc(sub) + '</span>' : '') + (acts ? '<div class="comm-actions">' + acts + '</div>' : '') + '</div>';
}
function fallbackBrokenMedia(root) {
  $$('img', root).forEach(function (im) {
    if (im.dataset.fb) return;
    im.dataset.fb = '1';
    im.addEventListener('error', function () {
      var host = im.closest('.post-media, .cell, #createPreview');
      if (!host) { im.style.display = 'none'; return; }
      if (host.classList.contains('cell')) { host.classList.add('textcell'); host.innerHTML = '<span>' + esc(tr('errLoadGeneric')) + '</span>'; }
      else { host.innerHTML = '<div class="post-text" style="margin:0;width:100%;height:100%;border-radius:0;border:0">' + IC.alert + '</div>'; host.style.cursor = 'default'; }
    });
  });
}
function fullDate(d) {
  try { return new Date(d).toLocaleString(lang === 'ar' ? 'ar' : 'en', { dateStyle: 'medium', timeStyle: 'short' }); }
  catch (e) { return ''; }
}
function isReel(p) { return p && p.kind === 'reel'; }
function findPost(id) { for (var i = 0; i < POSTS.length; i++) if (POSTS[i].id === id) return POSTS[i]; return null; }
function burst(el) { var b = el.querySelector('.burst'); if (!b) return; b.classList.remove('go'); void b.offsetWidth; b.classList.add('go'); }

/* ==========================================================================
   FEED / POSTS
   ========================================================================== */
function normalizePost(p) {
  rememberUser({ id: p.user_id, username: p.username, display_name: p.display_name, avatar_url: p.avatar_url });
  return {
    id: String(p.id), uid: p.user_id, u: p.username || 'user', name: p.display_name || p.username || 'user',
    kind: p.kind, img: p.kind === 'photo' ? (p.media_url || p.media_path) : null,
    src: p.kind === 'photo' ? null : (p.media_url || p.media_path), cap: p.caption || '',
    created_at: p.created_at, likes: p.likes || 0, comments: p.comments || 0,
    view_count: p.view_count || 0, pinned_at: p.pinned_at || null
  };
}
function loadPosts(silent) {
  if (!token()) return;
  if (!state.hasPosts) feedLimit = FEED_CHUNK;
  if (!state.hasPosts && !silent) renderFeed();
  api('/api/posts?limit=100').then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (rows) {
    rows = Array.isArray(rows) ? rows : [];
    var fresh = rows.filter(function (p) { return !/^(v|ph)\d+$/.test(String(p.id)); });
    var unseen = fresh.filter(function (p) { return !state.seenPostIds[p.id]; });
    if (silent && unseen.length && state.hasPosts && state.cur === 'home') toast(tr('homeNewPosts'));
    fresh.forEach(function (p) {
      state.seenPostIds[p.id] = 1;
      state.liked[p.id] = !!p.liked_by_me;
      state.saved[p.id] = !!p.saved_by_me;
    });
    POSTS = fresh.map(normalizePost);
    state.hasPosts = true; state.postsError = false;
    renderFeed(); renderRail();
    if (state.cur === 'explore') renderExplore();
    if (state.cur === 'reels') { buildReels(); setActiveReel(state.activeReel < 0 ? 0 : state.activeReel); }
    if (state.cur === 'profile') renderProfGrid();
    if (state.cur === 'communities') renderCommunities();
    loadStories(true);
  }).catch(function (err) {
    try { console.warn('[loadPosts]', err && err.stack ? err.stack : err); } catch (e) {}
    if (!state.hasPosts) { state.postsError = true; renderFeed(); }
  });
}
function renderFeedLoading() {
  var feed = $('#feed'); if (!feed) return;
  var card = '<div class="skel-card"><div style="display:flex;gap:11px;align-items:center"><div class="skel-line" style="width:44px;height:44px;border-radius:50%"></div><div style="flex:1"><div class="skel-line" style="width:38%;margin-bottom:8px"></div><div class="skel-line" style="width:22%;height:10px"></div></div></div><div class="skel-media skel-line"></div><div class="skel-line" style="width:70%"></div></div>';
  feed.innerHTML = '<div class="skel" aria-busy="true" aria-label="' + esc(tr('homeLoading')) + '">' + card + card + '</div>';
}
function postHTML(p, i) {
  var liked = !!state.liked[p.id], saved = !!state.saved[p.id];
  var own = p.u === ME.u;
  var pinned = !!(p.pinned_at || (own && (ME.pinned || []).indexOf(p.id) >= 0));
  var founder = userOf(p.u).is_founder;
  var media = '';
  if (p.img) media = '<img src="' + esc(p.img) + '" alt="" loading="' + (i === 0 ? 'eager' : 'lazy') + '" decoding="async"' + (i === 0 ? ' fetchpriority="high"' : '') + '>';
  else if (p.src) media = '<video data-src="' + esc(p.src) + '" preload="none" muted loop playsinline webkit-playsinline x5-playsinline></video>' +
    '<button class="mute" type="button" data-act="mute" aria-label="' + esc(tr('reelsMuteAria')) + '">' + IC.mute + '</button>';
  var body = media
    ? '<div class="post-media" data-act="media"><div class="burst">' + IC.heart + '</div>' + media + '</div>'
    : '<div class="post-text" dir="auto">' + esc(p.cap || '') + '</div>' + trControl('p', p.id, p.cap || '', ' tr-post');
  var nameHTML = esc(p.u) + (founder ? '<span class="vbadge">' + IC.verified + '</span>' : '');
  var head = own
    ? '<button class="ring" type="button" data-act="profile" aria-label="' + esc(tr('navProfile')) + '"><span class="in">' + avHTML(p) + '</span></button><div class="who"><button class="puser" type="button" data-act="profile">' + nameHTML + '</button><span class="ptime">' + esc(timeAgo(p.created_at)) + '</span></div>'
    : '<span class="ring"><span class="in">' + avHTML(p) + '</span></span><div class="who"><span class="puser">' + nameHTML + '</span><span class="ptime">' + esc(timeAgo(p.created_at)) + '</span></div>';
  return '<article class="post" data-pid="' + esc(p.id) + '">' +
    '<div class="post-head">' + head +
      '<span class="pinmark' + (pinned ? '' : ' hidden') + '" data-pinmark title="' + esc(tr('pinnedBadge')) + '" aria-label="' + esc(tr('pinnedBadge')) + '">' + IC.pin + '</span>' +
      '<button class="pdots" type="button" data-act="menu" aria-label="' + esc(tr('postOptionsAria')) + '">' + IC.dots + '</button>' +
    '</div>' +
    body +
    '<div class="post-actions">' +
      '<button class="act like' + (liked ? ' liked' : '') + '" type="button" data-act="like" aria-label="' + esc(tr('postLikeAria')) + '" aria-pressed="' + liked + '">' + IC.heart + '</button>' +
      '<button class="act" type="button" data-act="comment" aria-label="' + esc(tr('postCommentAria')) + '">' + IC.comment + '<span class="cnt">' + fmt(p.comments) + '</span></button>' +
      '<button class="act" type="button" data-act="share" aria-label="' + esc(tr('postShareAria')) + '">' + IC.share + '</button>' +
      '<button class="act save' + (saved ? ' saved' : '') + '" type="button" data-act="save" aria-label="' + esc(tr('postSaveAria')) + '" aria-pressed="' + saved + '">' + IC.save + '</button>' +
    '</div>' +
    '<div class="post-likes" data-likes>' + esc(tr('postLikes', { n: fmt(p.likes) })) + '</div>' +
    (p.kind !== 'text' && p.cap ? '<div class="post-cap"><b>' + esc(p.u) + '</b><span dir="auto">' + tagsHTML(p.cap) + '</span>' + trControl('p', p.id, p.cap) + '</div>' : '') +
    '<button class="post-comments-link" type="button" data-act="comment">' + esc(tr('postViewComments', { n: fmt(p.comments) })) + '</button>' +
    '<div class="post-foot">' + esc(fullDate(p.created_at)) + '<span class="pviews" data-views>' + ((p.view_count > 0 || own) ? ' · ' + esc(tr('postViews', { n: fmt(p.view_count || 0) })) : '') + '</span></div>' +
  '</article>';
}
// View counter: a post rendered in the feed is counted once per browser session (the server
// de-duplicates signed-in viewers and never counts the author's own posts here).
function scheduleViews(rows) {
  rows.forEach(function (p) {
    if (!p || state.viewed[p.id] || /^(v|ph)\d+$/.test(String(p.id))) return;
    if (ME.u && p.u === ME.u) return;
    state.viewed[p.id] = 1;
    setTimeout(function () {
      if (!token()) { delete state.viewed[p.id]; return; }
      api('/api/posts/' + encodeURIComponent(p.id) + '/view', 'POST').then(function (r) { return r.ok ? jsonOf(r) : null; }).then(function (d) {
        if (!d || typeof d.views !== 'number') return;
        p.view_count = d.views;
        $$('.post[data-pid="' + cssEsc(p.id) + '"] [data-views]').forEach(function (el) {
          el.textContent = ' · ' + tr('postViews', { n: fmt(d.views) });
        });
      }).catch(function () { delete state.viewed[p.id]; });
    }, 1200);
  });
}
function renderFeed() {
  var feed = $('#feed'); if (!feed) return;
  if (!token()) { feed.innerHTML = ''; return; }
  if (state.postsError) {
    feed.innerHTML = emptyHTML('err', 'alert', tr('homeError'), '', [{ label: tr('retry'), act: 'retry-feed', primary: true }]);
    return;
  }
  if (!state.hasPosts) { renderFeedLoading(); return; }
  if (!POSTS.length) {
    feed.innerHTML = emptyHTML('gold', 'sparkle', tr('homeEmptyTitle'), tr('homeEmptySub'), [{ label: tr('homeEmptyCta'), open: 'create', primary: true }]);
    return;
  }
  var rows = POSTS.slice(0, feedLimit);
  var more = POSTS.length > rows.length;
  feed.innerHTML = rows.map(postHTML).join('') + (more ? '<div id="feedMore" class="feed-more" aria-hidden="true"></div>' : '');
  scheduleViews(rows);
  fallbackBrokenMedia(feed);
  observeFeedVideos();
  wireFeedMore();
}
function appendFeedChunk() {
  var feed = $('#feed'); if (!feed) return;
  var from = feedLimit; feedLimit += FEED_CHUNK;
  var rows = POSTS.slice(from, feedLimit);
  var sentinel = $('#feedMore');
  if (rows.length) {
    var holder = document.createElement('div');
    holder.innerHTML = rows.map(function (p, i) { return postHTML(p, i + from); }).join('');
    var parent = sentinel && sentinel.parentNode === feed ? sentinel : null;
    while (holder.firstChild) feed.insertBefore(holder.firstChild, parent);
    scheduleViews(rows);
    fallbackBrokenMedia(feed);
    observeFeedVideos();
  }
  if (sentinel && feedLimit >= POSTS.length && sentinel.parentNode) sentinel.parentNode.removeChild(sentinel);
  wireFeedMore();
}
function wireFeedMore() {
  if (feedMoreIO) { try { feedMoreIO.disconnect(); } catch (e) {} feedMoreIO = null; }
  var sentinel = $('#feedMore'); if (!sentinel) return;
  if (!('IntersectionObserver' in window)) { appendFeedChunk(); return; }
  feedMoreIO = new IntersectionObserver(function (entries) {
    for (var k = 0; k < entries.length; k++) if (entries[k].isIntersecting) {
      if (feedMoreIO) { try { feedMoreIO.disconnect(); } catch (e) {} feedMoreIO = null; }
      appendFeedChunk(); break;
    }
  }, { rootMargin: '800px 0px' });
  feedMoreIO.observe(sentinel);
}
var feedIO = null;
function observeFeedVideos() {
  if (feedIO) { try { feedIO.disconnect(); } catch (e) {} feedIO = null; }
  if (!('IntersectionObserver' in window)) {
    $$('#feed video').forEach(function (v) { if (!v.getAttribute('src') && v.dataset.src) v.src = v.dataset.src; });
    return;
  }
  feedIO = new IntersectionObserver(function (entries) {
    entries.forEach(function (en) {
      var v = en.target;
      if (en.isIntersecting && state.cur === 'home') {
        if (!v.getAttribute('src') && v.dataset.src) { v.src = v.dataset.src; v.muted = true; }
        var pr = v.play(); if (pr && pr.catch) pr.catch(function () {});
      } else { try { v.pause(); } catch (e) {} }
    });
  }, { threshold: 0.55 });
  $$('#feed video').forEach(function (v) { feedIO.observe(v); });
}
function syncPostUI(id) {
  var p = findPost(id); if (!p) return;
  $$('.post[data-pid="' + cssEsc(id) + '"]').forEach(function (el) {
    var lb = el.querySelector('[data-act="like"]');
    if (lb) { var l = !!state.liked[id]; lb.classList.toggle('liked', l); lb.setAttribute('aria-pressed', String(l)); }
    var cnt = el.querySelector('[data-likes]'); if (cnt) cnt.textContent = tr('postLikes', { n: fmt(p.likes) });
    var sb = el.querySelector('[data-act="save"]');
    if (sb) { var s = !!state.saved[id]; sb.classList.toggle('saved', s); sb.setAttribute('aria-pressed', String(s)); }
    var cm = el.querySelector('[data-act="comment"] .cnt'); if (cm) cm.textContent = fmt(p.comments);
    var cl = el.querySelector('.post-comments-link'); if (cl) cl.textContent = tr('postViewComments', { n: fmt(p.comments) });
  });
  $$('.reel[data-rid="' + cssEsc(id) + '"]').forEach(function (el) {
    var lb = el.querySelector('[data-ract="like"]');
    if (lb) { lb.classList.toggle('liked', !!state.liked[id]); var sp = lb.querySelector('span'); if (sp) sp.textContent = fmt(p.likes); }
    var sb = el.querySelector('[data-ract="save"]'); if (sb) sb.classList.toggle('saved', !!state.saved[id]);
    var cb = el.querySelector('[data-ract="comment"] span'); if (cb) cb.textContent = fmt(p.comments);
  });
}
function toggleLike(id) {
  var p = findPost(id); if (!p) return;
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  // One like/unlike request per post at a time: a rapid double tap must not race the first request.
  state.likeBusy = state.likeBusy || {};
  if (state.likeBusy[id]) return;
  var now = !state.liked[id];
  state.likeBusy[id] = true;
  state.liked[id] = now; p.likes = Math.max(0, (p.likes || 0) + (now ? 1 : -1));
  syncPostUI(id);
  api('/api/posts/' + encodeURIComponent(id) + '/like', now ? 'POST' : 'DELETE').then(function (r) {
    return jsonOf(r).then(function (j) { return { ok: r.ok, data: j || {} }; });
  }).then(function (res) {
    if (!res.ok) throw 0;
    // Reconcile with the authoritative count from the server (likes by other people may have landed meanwhile).
    if (typeof res.data.likes === 'number') { p.likes = res.data.likes; syncPostUI(id); }
  }).catch(function () {
    state.liked[id] = !now; p.likes = Math.max(0, (p.likes || 0) + (now ? -1 : 1)); syncPostUI(id); toast(tr('likeError'), 'err');
  }).then(function () { delete state.likeBusy[id]; });
}
function toggleSave(id) {
  var p = findPost(id); if (!p) return;
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  var now = !state.saved[id];
  state.saved[id] = now; syncPostUI(id);
  if (state.cur === 'profile' && state.ptab === 'saved') renderProfGrid();
  api('/api/posts/' + encodeURIComponent(id) + '/save', now ? 'POST' : 'DELETE').then(function (r) { if (!r.ok) throw 0; toast(now ? tr('savedToast') : tr('unsavedToast'), 'ok'); }).catch(function () {
    state.saved[id] = !now; syncPostUI(id); toast(tr('saveError'), 'err');
  });
}
function openPostMenu(p) {
  if (!p) return;
  state.menuPost = p;
  var items = [];
  if (p.u === ME.u) {
    var isPinned = !!(p.pinned_at || (ME.pinned || []).indexOf(p.id) >= 0);
    items.push({ key: 'pin', ic: 'pin', label: tr(isPinned ? 'unpinPost' : 'pinPost'), fn: function () { togglePin(p, isPinned); } });
    items.push({ key: 'edit', ic: 'edit', label: tr('postMenuEdit'), fn: function () { openCaptionEdit(p); } });
    items.push({ key: 'delete', ic: 'trash', label: tr('postMenuDelete'), danger: true, fn: function () { askDeletePost(p); } });
    items.push({ sep: true });
  }
  if (token()) items.push({ key: 'collect', ic: 'save', label: tr('menuSaveToCollection'), fn: function () { openCollectionPick(p); } });
  items.push({ key: 'copy', ic: 'link', label: tr('postMenuCopy'), fn: function () { copyPostLink(p); } });
  items.push({ key: 'share', ic: 'share', label: tr('postMenuShare'), fn: function () { openShareForPost(p); } });
  if (!ME || p.u !== ME.u) items.push({ key: 'report', ic: 'shield', label: tr('postMenuReport'), danger: true, fn: function () { askReportPost(p); } });
  if (ME && p.u && p.u !== ME.u) items.push({ key: 'block', ic: 'user', label: tr('blockUser'), danger: true, fn: function () { askBlockUser(p.u); } });
  renderMenu(items);
}
function askReportPost(p) {
  confirmDialog({
    icon: 'shield', title: tr('reportTitle'), body: tr('reportBody'), okLabel: tr('reportSend'), danger: true, onOk: function () {
      api('/api/reports', 'POST', { target_type: 'post', target_id: p.id, reason: 'inappropriate' }).then(function (r) { if (!r.ok) throw 0; return jsonOf(r); })
        .then(function () { toast(tr('reportSent'), 'ok'); })
        .catch(function () { toast(tr('reportFail'), 'err'); });
    }
  });
}

/* ---------- Stage 2.1: pinned posts, collections, devices/sessions, cover, data export ---------- */
function syncPinUI(p) {
  var pinned = !!p.pinned_at;
  ME.pinned = (ME.pinned || []).filter(function (x) { return String(x) !== String(p.id); });
  if (pinned) ME.pinned.unshift(p.id);
  $$('.post[data-pid="' + cssEsc(p.id) + '"]').forEach(function (el) {
    var pm = el.querySelector('[data-pinmark]'); if (pm) pm.classList.toggle('hidden', !pinned);
  });
  if (state.cur === 'profile') renderProfGrid();
}
function togglePin(p, wasPinned) {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  api('/api/posts/' + encodeURIComponent(p.id) + '/pin', wasPinned ? 'DELETE' : 'POST').then(function (r) {
    return jsonOf(r).then(function (d) { return { ok: r.ok, d: d || {} }; });
  }).then(function (res) {
    if (!res.ok) { toast(res.d.error === 'pin_limit' ? tr('pinLimitToast') : tr('pinFail'), 'err'); return; }
    p.pinned_at = res.d.pinned ? new Date().toISOString() : null;
    syncPinUI(p);
  }).catch(function () { toast(tr('pinFail'), 'err'); });
}

function loadCollections() {
  if (!token()) return;
  api('/api/collections').then(function (r) { return r.ok ? r.json() : null; }).then(function (list) {
    state.collections = Array.isArray(list) ? list : [];
    renderColChips();
  }).catch(function () {});
}
function renderColChips() {
  var box = $('#colChips'); if (!box) return;
  if (state.cur !== 'profile' || state.ptab !== 'saved') { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  var html = '<button class="chip' + (state.colActive == null ? ' on' : '') + '" type="button" role="tab" data-col="all">' + esc(tr('colAll')) + '</button>';
  state.collections.forEach(function (c) {
    html += '<button class="chip' + (String(state.colActive) === String(c.id) ? ' on' : '') + '" type="button" role="tab" data-col="' + esc(c.id) + '">' + esc(c.name) + ' (' + fmt(c.items) + ')</button>';
  });
  box.innerHTML = html;
}
function openCollection(cid) {
  if (!token()) return;
  if (cid == null || cid === 'all') { state.colActive = null; state.colItems = null; renderColChips(); renderProfGrid(); return; }
  api('/api/collections/' + encodeURIComponent(cid)).then(function (r) { return r.ok ? r.json() : null; }).then(function (c) {
    if (!c) { toast(tr('colFail'), 'err'); return; }
    state.colActive = c.id;
    state.colItems = (c.items || []).map(function (it) {
      return normalizePost({ id: it.post_id, username: it.username, display_name: it.username, kind: it.kind, caption: it.caption, media_path: it.media_path, media_url: it.media_url, created_at: it.created_at });
    });
    renderColChips(); renderProfGrid();
  }).catch(function () { toast(tr('colFail'), 'err'); });
}
function paintCollectionPick() {
  var box = $('#colPickList'); if (!box) return;
  if (!state.collections.length) { box.innerHTML = '<p class="coming-sub">' + esc(tr('colNoCollections')) + '</p>'; return; }
  box.innerHTML = state.collections.map(function (c) {
    return '<div class="colpick-row"><span class="nm">' + esc(c.name) + ' <small>(' + fmt(c.items) + ')</small></span>' +
      '<button class="btn primary sm" type="button" data-coladd="' + esc(c.id) + '">' + esc(tr('colAdd')) + '</button></div>';
  }).join('');
}
function openCollectionPick(p) {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  state.colPickPost = p;
  state.collections = [];
  $('#colNewName').value = '';
  paintCollectionPick();
  openOv('ov-colpick');
  api('/api/collections').then(function (r) { return r.ok ? r.json() : null; }).then(function (list) {
    state.collections = Array.isArray(list) ? list : [];
    paintCollectionPick();
  }).catch(function () { toast(tr('colFail'), 'err'); });
}
function addToCollection(cid) {
  var p = state.colPickPost; if (!p || !token()) return;
  api('/api/collections/' + encodeURIComponent(cid) + '/items', 'POST', { post_id: p.id }).then(function (r) {
    return jsonOf(r).then(function (d) { return { ok: r.ok, d: d || {} }; });
  }).then(function (res) {
    if (!res.ok) { toast(tr('colFail'), 'err'); return; }
    state.saved[p.id] = true; syncPostUI(p.id);
    closeOv('ov-colpick'); toast(tr('colAdded'), 'ok'); loadCollections();
    if (state.cur === 'profile' && state.ptab === 'saved' && state.colActive != null) openCollection(state.colActive);
  }).catch(function () { toast(tr('colFail'), 'err'); });
}
function createCollection() {
  var name = ($('#colNewName').value || '').trim();
  if (!name || !token()) return;
  api('/api/collections', 'POST', { name: name }).then(function (r) {
    return jsonOf(r).then(function (d) { return { ok: r.ok, d: d || {} }; });
  }).then(function (res) {
    if (!res.ok) { toast(tr('colFail'), 'err'); return; }
    state.collections.push({ id: res.d.id, name: res.d.name, items: 0 });
    $('#colNewName').value = '';
    if (state.colPickPost && $('#ov-colpick').classList.contains('on')) addToCollection(res.d.id);
    else { paintCollectionPick(); renderColChips(); }
  }).catch(function () { toast(tr('colFail'), 'err'); });
}

function deviceLabel(ua) {
  var s = String(ua || '');
  if (/iPhone|iPad|iPod/i.test(s)) return 'iOS';
  if (/Android/i.test(s)) return 'Android';
  if (/Windows/i.test(s)) return 'Windows';
  if (/Mac OS X|Macintosh/i.test(s)) return 'macOS';
  if (/Linux/i.test(s)) return 'Linux';
  return 'Web';
}
function openSessions() {
  closeOv('ov-settings'); openOv('ov-sessions');
  var box = $('#sessList'); if (box) box.innerHTML = '<div class="empty">' + esc(tr('authLoading')) + '</div>';
  loadSessions();
}
function loadSessions() {
  api('/api/me/sessions').then(function (r) { return r.ok ? r.json() : null; }).then(function (list) {
    var box = $('#sessList'); if (!box) return;
    if (!list) { box.innerHTML = '<div class="empty">' + esc(tr('sessionsFail')) + '</div>'; return; }
    if (!list.length) { box.innerHTML = '<div class="empty">' + esc(tr('sessionsEmpty')) + '</div>'; return; }
    box.innerHTML = list.map(function (s) {
      return '<div class="sess-row"><div class="meta"><b>' + esc(deviceLabel(s.user_agent)) +
        (s.current ? ' <span class="sess-cur">' + esc(tr('sessionCurrent')) + '</span>' : '') + '</b>' +
        '<span>' + esc(timeAgo(s.last_seen_at)) + (s.ip_masked ? ' · ' + esc(s.ip_masked) : '') + '</span></div>' +
        (s.current ? '' : '<button class="btn ghost sm" type="button" data-sessrevoke="' + esc(s.id) + '">' + esc(tr('sessionRevoke')) + '</button>') + '</div>';
    }).join('');
  }).catch(function () { toast(tr('sessionsFail'), 'err'); });
}
function revokeSession(id) {
  if (!token()) return;
  api('/api/me/sessions/' + encodeURIComponent(id), 'DELETE').then(function (r) {
    return jsonOf(r).then(function (d) { return { ok: r.ok, d: d || {} }; });
  }).then(function (res) {
    if (!res.ok) { toast(tr('sessionsFail'), 'err'); return; }
    if (res.d.was_current) { clearSession(); location.reload(); return; }
    toast(tr('sessionRevoked'), 'ok'); loadSessions();
  }).catch(function () { toast(tr('sessionsFail'), 'err'); });
}
function revokeOtherSessions() {
  if (!token()) return;
  api('/api/me/sessions/revoke-others', 'POST').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d) { toast(tr('sessionsFail'), 'err'); return; }
    toast(tr('sessionsRevoked'), 'ok'); loadSessions();
  }).catch(function () { toast(tr('sessionsFail'), 'err'); });
}

function downloadMyData() {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  api('/api/me/export').then(function (r) { if (!r.ok) throw 0; return r.blob(); }).then(function (blob) {
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'socia-export.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 5000);
    toast(tr('exportDone'), 'ok');
  }).catch(function () { toast(tr('exportFail'), 'err'); });
}
function pickCover() {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  var inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*';
  inp.onchange = function () {
    var f = inp.files && inp.files[0]; if (!f) return;
    if (String(f.type).indexOf('image/') !== 0) { toast(tr('coverFail'), 'err'); return; }
    var fd = new FormData(); fd.append('media', f);
    api('/api/me/cover', 'POST', fd, true).then(function (r) { return r.ok ? r.json() : null; }).then(function (u) {
      if (!u || !u.cover_url) { toast(tr('coverFail'), 'err'); return; }
      ME.cover = u.cover_url; renderProfileHeader(); toast(tr('coverChanged'), 'ok');
    }).catch(function () { toast(tr('coverFail'), 'err'); });
  };
  inp.click();
}

/* ---------- Stage 2.1 UI: close friends, custom story audience, story archive/reshare ---------- */
var CF = { ids: [], users: [] };
var AUD = { ids: [], users: [] };
function userChipHTML(u, attr) {
  return '<span class="uchip">' + esc(u.username) + '<button type="button" ' + attr + '="' + esc(u.id) + '" aria-label="' + esc(tr('audRemove')) + '">' + IC.x + '</button></span>';
}
function searchUsersFor(q) {
  return api('/api/search?q=' + encodeURIComponent(q)).then(function (r) { return r.ok ? r.json() : []; }).catch(function () { return []; });
}

function openCloseFriends() {
  closeOv('ov-settings'); openOv('ov-closefriends');
  $('#cfSearch').value = ''; $('#cfResults').innerHTML = ''; $('#cfSelected').innerHTML = '';
  CF.ids = []; CF.users = [];
  api('/api/me/close-friends').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d) { toast(tr('cfFail'), 'err'); return; }
    CF.ids = (d.ids || []).slice(); CF.users = (d.users || []).slice();
    paintCloseFriends();
  }).catch(function () { toast(tr('cfFail'), 'err'); });
}
function paintCloseFriends() {
  var box = $('#cfSelected'); if (!box) return;
  box.innerHTML = CF.users.length ? CF.users.map(function (u) { return userChipHTML(u, 'data-cfremove'); }).join('')
    : '<span class="coming-sub">' + esc(tr('cfEmpty')) + '</span>';
}
function saveCloseFriends(doneMsg) {
  api('/api/me/close-friends', 'PUT', { ids: CF.ids }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d) { toast(tr('cfFail'), 'err'); return; }
    if (doneMsg) toast(doneMsg, 'ok');
    return api('/api/me/close-friends').then(function (r) { return r.ok ? r.json() : null; }).then(function (x) {
      if (x) { CF.ids = (x.ids || []).slice(); CF.users = (x.users || []).slice(); paintCloseFriends(); }
    });
  }).catch(function () { toast(tr('cfFail'), 'err'); });
}
function cfAdd(id, username, name) {
  id = Number(id); if (!id || CF.ids.indexOf(id) >= 0) return;
  CF.ids.push(id); CF.users.push({ id: id, username: username, display_name: name || username });
  paintCloseFriends(); $('#cfResults').innerHTML = '';
  saveCloseFriends(tr('cfAdded'));
}
function cfRemove(id) {
  id = Number(id);
  CF.ids = CF.ids.filter(function (x) { return x !== id; });
  CF.users = CF.users.filter(function (u) { return Number(u.id) !== id; });
  paintCloseFriends(); saveCloseFriends(tr('cfRemoved'));
}
function cfSearch() {
  var q = ($('#cfSearch').value || '').trim();
  var box = $('#cfResults'); if (!box) return;
  if (!q) { box.innerHTML = ''; return; }
  searchUsersFor(q).then(function (rows) {
    var list = (rows || []).filter(function (u) { return CF.ids.indexOf(Number(u.id)) < 0 && (!ME.u || u.username !== ME.u); });
    if (!list.length) { box.innerHTML = '<div class="coming-sub">' + esc(tr('cfNoResults')) + '</div>'; return; }
    box.innerHTML = list.map(function (u) {
      return '<div class="cf-row"><span class="nm">' + esc(u.display_name || u.username) + '<small>@' + esc(u.username) + '</small></span>' +
        '<button class="btn primary sm" type="button" data-cfadd="' + esc(u.id) + '" data-username="' + esc(u.username) + '" data-name="' + esc(u.display_name || u.username) + '">' + esc(tr('audAdd')) + '</button></div>';
    }).join('');
  });
}

/* custom story audience picker (create → story) */
function storyAudChanged() {
  var sel = $('#storyAud'), fp = $('#storyAudPick');
  if (sel && fp) fp.classList.toggle('hidden', sel.value !== 'custom');
}
function paintAudSelected() {
  var box = $('#audSelected'); if (!box) return;
  box.innerHTML = AUD.users.length ? AUD.users.map(function (u) { return userChipHTML(u, 'data-audremove'); }).join('') : '';
}
function audAdd(id, username, name) {
  id = Number(id); if (!id || AUD.ids.indexOf(id) >= 0) return;
  AUD.ids.push(id); AUD.users.push({ id: id, username: username, display_name: name || username });
  paintAudSelected(); $('#audResults').innerHTML = '';
}
function audRemove(id) {
  id = Number(id);
  AUD.ids = AUD.ids.filter(function (x) { return x !== id; });
  AUD.users = AUD.users.filter(function (u) { return Number(u.id) !== id; });
  paintAudSelected();
}
function audSearch() {
  var q = ($('#audSearch').value || '').trim();
  var box = $('#audResults'); if (!box) return;
  if (!q) { box.innerHTML = ''; return; }
  searchUsersFor(q).then(function (rows) {
    var list = (rows || []).filter(function (u) { return AUD.ids.indexOf(Number(u.id)) < 0 && (!ME.u || u.username !== ME.u); });
    if (!list.length) { box.innerHTML = '<div class="coming-sub">' + esc(tr('cfNoResults')) + '</div>'; return; }
    box.innerHTML = list.map(function (u) {
      return '<div class="aud-row"><span class="nm">' + esc(u.display_name || u.username) + '<small>@' + esc(u.username) + '</small></span>' +
        '<button class="btn primary sm" type="button" data-audadd="' + esc(u.id) + '" data-username="' + esc(u.username) + '" data-name="' + esc(u.display_name || u.username) + '">' + esc(tr('audAdd')) + '</button></div>';
    }).join('');
  });
}
function resetStoryAudience() {
  AUD.ids = []; AUD.users = [];
  var sel = $('#storyAud'); if (sel) sel.value = 'public';
  var s = $('#audSearch'), r = $('#audResults'); if (s) s.value = ''; if (r) r.innerHTML = '';
  paintAudSelected(); storyAudChanged();
}

/* story archive + reshare */
function openArchive() {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  openOv('ov-archive');
  var box = $('#archiveList'); if (box) box.innerHTML = '<div class="empty">' + esc(tr('authLoading')) + '</div>';
  api('/api/me/stories/archive').then(function (r) { return r.ok ? r.json() : null; }).then(function (list) {
    var box2 = $('#archiveList'); if (!box2) return;
    if (!list) { box2.innerHTML = '<div class="empty">' + esc(tr('archiveFail')) + '</div>'; return; }
    if (!list.length) { box2.innerHTML = '<div class="empty">' + esc(tr('archiveEmpty')) + '</div>'; return; }
    box2.innerHTML = list.map(function (s) {
      var hasMedia = !!s.media_path;
      var src = s.media_url || s.media_path || '';
      var vid = String(s.content_type || '').indexOf('video/') === 0;
      var thumb = !hasMedia ? '<span class="arch-empty">' + IC.story + '</span>'
        : (vid ? '<video src="' + esc(src) + '" muted playsinline preload="metadata"></video>' : '<img src="' + esc(src) + '" alt="">');
      return '<div class="arch-row"><div class="thumb">' + thumb + '</div><div class="meta">' +
        '<b>' + esc(timeAgo(s.created_at)) + '</b>' +
        '<small>' + esc(tr('archiveViews', { n: fmt(s.views || 0) })) + ' · ' + esc(tr(String(s.audience || 'public') === 'close_friends' ? 'audCloseFriends' : (s.audience === 'followers' ? 'audFollowers' : (s.audience === 'custom' ? 'audCustom' : 'audPublic')))) + '</small>' +
        (hasMedia ? '<div class="actions"><button class="btn ghost sm" type="button" data-reshare="' + esc(s.id) + '">' + IC.external + esc(tr('archiveReshare')) + '</button></div>' : '') +
        '</div></div>';
    }).join('');
  }).catch(function () { var b = $('#archiveList'); if (b) b.innerHTML = '<div class="empty">' + esc(tr('archiveFail')) + '</div>'; });
}
function reshareStory(id, btn) {
  if (!token() || !id) return;
  if (btn) btn.disabled = true;
  api('/api/stories/' + encodeURIComponent(id) + '/reshare', 'POST', { audience: 'public' }).then(function (r) { return r.ok; }).then(function (ok) {
    if (btn) btn.disabled = false;
    if (!ok) { toast(tr('archiveFail'), 'err'); return; }
    toast(tr('archiveReshared'), 'ok'); loadStories(true);
  }).catch(function () { if (btn) btn.disabled = false; toast(tr('archiveFail'), 'err'); });
}

/* ---------- PWA install guide + upcoming features (coming soon, no payments) ---------- */
var installEvt = null;
function isStandalone() {
  return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
}
function isIosDevice() {
  var ua = navigator.userAgent || '';
  return /iphone|ipad|ipod/i.test(ua) || (/mac/i.test(ua) && navigator.maxTouchPoints > 1);
}
function syncInstall() {
  var standalone = isStandalone();
  var canInstall = !!installEvt && !standalone;
  // Visible install buttons inside the app (sidebar + mobile top bar) appear only when the browser offers installation.
  document.body.classList.toggle('can-install', canInstall);
  var btn = $('#installNow'); if (btn) btn.classList.toggle('hidden', !installEvt || standalone);
  var wi = $('#wInstall'); if (wi) wi.classList.toggle('hidden', standalone);
  var si = $('#setInstall'); if (si) si.classList.toggle('hidden', standalone);
  orderInstallGroups();
  var st = $('#installStatus'); if (!st) return;
  if (standalone) { st.textContent = tr('installAlready'); return; }
  if (installEvt) { st.textContent = tr('installReady'); return; }
  var ua = navigator.userAgent || '';
  if (isIosDevice()) st.textContent = tr('installIosHint');
  else if (/SamsungBrowser/i.test(ua)) st.textContent = tr('installSamsungHint');
  else if (/Android|Mobile/i.test(ua)) st.textContent = tr('installAndroidHint');
  else st.textContent = tr('installDesktopHint');
}
/* Show the steps for the visitor's own browser first (Safari on iOS, Chrome or Samsung Internet on Android). */
function orderInstallGroups() {
  var body = $('#ov-install .ovbody'); if (!body) return;
  var ua = navigator.userAgent || '';
  var isMobile = /Android|Mobile/i.test(ua) && !isIosDevice();
  var first = isIosDevice() ? 'ios' : (/SamsungBrowser/i.test(ua) ? 'samsung' : (/Android|Mobile/i.test(ua) ? 'google' : 'desktop'));
  ['ios', 'desktop', 'google', 'samsung'].forEach(function (k) {
    if (k === first) return;
    var g = body.querySelector('.set-group[data-pgroup="' + k + '"]');
    if (g) body.appendChild(g);
  });
  var notes = body.querySelectorAll('.install-note');
  notes.forEach(function (n) { body.appendChild(n); });
}
function openInstall() { openOv('ov-install'); syncInstall(); }
function openComing() {
  openOv('ov-coming');
  var box = $('#comingList');
  function row(label) { return '<div class="coming-item"><b>' + esc(label) + '</b><span class="coming-pill">' + esc(tr('comingSoon')) + '</span></div>'; }
  var staticKeys = ['comingFeaturePromote', 'comingFeatureGifts', 'comingFeaturePaidComm', 'comingFeatureWallet'];
  function paint(plans) {
    var head = (plans && plans.length ? plans.map(function (p) { return row(p.name); }) : [row(tr('comingFeatureVip')), row(tr('comingFeaturePro')), row(tr('comingFeatureBusiness'))]);
    box.innerHTML = head.concat(staticKeys.map(function (k) { return row(tr(k)); })).join('');
  }
  paint(null);
  api('/api/features').then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (d) {
    if (d && Array.isArray(d.plans) && d.plans.length) paint(d.plans);
  }).catch(function () {});
}
function wireExtras() {
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installEvt = e; syncInstall(); });
  window.addEventListener('appinstalled', function () { installEvt = null; syncInstall(); try { toast(tr('installDone'), 'ok'); } catch (e) {} });
  try {
    var mq = window.matchMedia('(display-mode: standalone)');
    if (mq.addEventListener) mq.addEventListener('change', syncInstall);
    else if (mq.addListener) mq.addListener(syncInstall);
  } catch (e) {}
  var wi = $('#wInstall'); if (wi) wi.addEventListener('click', openInstall);
  var si = $('#setInstall'); if (si) si.addEventListener('click', function () { closeOv('ov-settings'); openInstall(); });
  var bpw = $('#bubPicks'); if (bpw) bpw.addEventListener('click', function (e) { var b = e.target.closest ? e.target.closest('[data-bub-pick]') : null; if (b) setBubblePalette(b.getAttribute('data-bub-pick')); });
  $$('[data-install-open]').forEach(function (b) { b.addEventListener('click', openInstall); });
  var sc = $('#setComing'); if (sc) sc.addEventListener('click', function () { closeOv('ov-settings'); openComing(); });
  var sr = $('#setReview'); if (sr) sr.addEventListener('click', function () { closeOv('ov-settings'); openReviewLog(); });
  var inw = $('#installNow'); if (inw) inw.addEventListener('click', function () {
    if (!installEvt) return;
    var evt = installEvt;
    try {
      evt.prompt();
      evt.userChoice.then(function (ch) { installEvt = null; syncInstall(); if (ch && ch.outcome === 'accepted') openInstall(); }).catch(function () { installEvt = null; syncInstall(); });
    } catch (e) { installEvt = null; syncInstall(); }
  });
  syncInstall();
}
function postUrl(p) { return location.origin + '/?post=' + encodeURIComponent(p.id); }
function copyPostLink(p) {
  var url = postUrl(p);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(function () { toast(tr('copySuccess'), 'ok'); }, function () { toast(tr('copyFail'), 'err'); });
  } else toast(tr('copyFail'), 'err');
}
function askDeletePost(p) {
  confirmDialog({
    icon: 'trash', title: tr('confirmDeleteTitle'), body: tr('confirmDeleteBody'), okLabel: tr('deleteBtn'), onOk: function () {
      api('/api/posts/' + encodeURIComponent(p.id), 'DELETE').then(function (r) { if (!r.ok) throw 0; return jsonOf(r); }).then(function () {
        POSTS = POSTS.filter(function (x) { return x.id !== p.id; });
        delete state.liked[p.id]; delete state.saved[p.id];
        renderFeed(); renderRail();
        if (state.cur === 'profile') renderProfGrid();
        if (state.cur === 'reels') { buildReels(); setActiveReel(Math.max(0, state.activeReel)); }
        if (state.cur === 'explore') renderExplore();
        if (state.cur === 'communities') renderCommunities();
        toast(tr('deletedToast'), 'ok');
      }).catch(function () { toast(tr('errGeneric'), 'err'); });
    }
  });
}
function openCaptionEdit(p) {
  state.captionTarget = p;
  $('#captionEditIn').value = p.cap || '';
  openOv('ov-caption');
  setTimeout(function () { try { $('#captionEditIn').focus(); } catch (e) {} }, 120);
}
function saveCaption() {
  var p = state.captionTarget; if (!p) return;
  var cap = $('#captionEditIn').value.trim();
  var btn = $('#captionSave'); if (btn.disabled) return;
  btn.disabled = true;
  api('/api/posts/' + encodeURIComponent(p.id), 'PATCH', { caption: cap }).then(function (r) { return jsonOf(r).then(function (d) { return { ok: r.ok, data: d || {} }; }); }).then(function (res) {
    if (!res.ok) {
      var d = res.data || {};
      if (d.error && d.error.indexOf('moderation_') === 0) { showModeration(d, function () { try { $('#captionEditIn').focus(); } catch (e) {} }); return; }
      if (d.error === 'feature_restricted') { toast(tr('errFeatureRestricted'), 'err'); return; }
      throw 0;
    }
    p.cap = cap; state.captionTarget = null; closeOv('ov-caption');
    renderFeed(); if (state.cur === 'profile') renderProfGrid(); if (state.cur === 'explore') renderExplore(); if (state.cur === 'communities') renderCommunities();
    toast(tr('updatedToast'), 'ok');
  }).catch(function () { toast(tr('errGeneric'), 'err'); }).then(function () { btn.disabled = false; });
}

/* ---------- on-demand translation (ar <-> en) ---------- */
// Real translations only. /api/features tells the client whether the server has a provider configured;
// with the default (no provider) the controls never render. Nothing is translated automatically, the
// original text always stays on screen, and the same text is never requested twice from this page.
var TR = { cfg: { enabled: false, provider: 'none', max_chars: 2000 }, items: {}, memo: {} };
var trCfgReq = null;
function loadTrCfg() {
  if (trCfgReq) return trCfgReq;
  trCfgReq = fetch('/api/features').then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    var c = d && d.translation;
    if (!c) { trCfgReq = null; return; }
    var was = TR.cfg.enabled;
    TR.cfg = { enabled: !!c.enabled, provider: c.provider || 'none', external: !!c.external, max_chars: Number(c.max_chars) || 2000 };
    if (TR.cfg.enabled && !was && token() && document.body.classList.contains('authed')) rerenderDynamic();
  }).catch(function () { trCfgReq = null; });
  return trCfgReq;
}
// Count the letters of the language the reader would need translated: Latin letters for an Arabic UI,
// Arabic letters for an English UI. Two or more letters means there is something to translate.
function trCountLetters(text, target) {
  var s = String(text || ''), n = 0, i, c;
  for (i = 0; i < s.length; i++) {
    c = s.charCodeAt(i);
    if (target === 'ar') { if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) n++; }
    else if (target === 'en') { if (c >= 0x0621 && c <= 0x064A) n++; }
  }
  return n;
}
function trNeeds(text, target) { return trCountLetters(text, target) >= 2; }
// Builds the control for one piece of text (a comment, a post caption or a reel description). The wrapper
// is always emitted for eligible text so paintTr() can update every copy (feed + reels) in place.
function trControl(kind, id, text, extraCls) {
  if (!TR.cfg.enabled || !token() || !text || id == null) return '';
  var target = lang;
  if (target !== 'ar' && target !== 'en') return '';
  if (!trNeeds(text, target)) return '';
  if (String(text).length > TR.cfg.max_chars) return '';
  var key = kind + '|' + id;
  var item = TR.items[key];
  if (!item || item.target !== target || item.text !== text) {
    var memo = TR.memo[target + '\u0000' + text];
    item = { key: key, target: target, text: text, status: memo ? 'done' : 'idle', translated: memo ? memo.translated : '', same: !!(memo && memo.same), open: true };
    TR.items[key] = item;
  }
  return '<span class="tr-wrap' + (extraCls || '') + '" data-tr-wrap="' + esc(key) + '">' + trInner(item) + '</span>';
}
function trInner(item) {
  var label = tr('translate'), busy = false;
  if (item.status === 'loading') { label = tr('trLoading'); busy = true; }
  else if (item.status === 'done' && item.open) label = tr('trHide');
  else if (item.status === 'done') label = tr('trShow');
  var done = item.status === 'done';
  var aria = item.status === 'idle' ? tr('translateAria') : label; // Translate text / Translating… / Hide translation / Show translation
  var html = '<button class="tr-btn" type="button" data-tr="' + esc(item.key) + '"' + (busy ? ' disabled aria-busy="true"' : '') + (done ? ' aria-expanded="' + (item.open ? 'true' : 'false') + '"' : '') + ' aria-label="' + esc(aria) + '">' + IC.translate + '<span>' + esc(label) + '</span></button>';
  if (done && item.open) {
    html += item.same
      ? '<span class="tr-note">' + esc(tr('trSameLang')) + '</span>'
      : '<div class="tr-box"><span class="tr-label">' + IC.translate + esc(tr('trResultLabel')) + '</span><div class="tr-text" dir="auto">' + esc(item.translated) + '</div>'
        + (TR.cfg.external ? '<span class="tr-note">' + esc(tr('trExternalNote')) + '</span>' : '') + '</div>';
  }
  return html;
}
function paintTr(key) {
  var item = TR.items[key]; if (!item) return;
  $$('[data-tr-wrap="' + cssEsc(key) + '"]').forEach(function (el) { el.innerHTML = trInner(item); });
}
function onTrClick(key) {
  var item = TR.items[key]; if (!item) return;
  if (item.status === 'loading') return;
  if (item.status === 'done') { item.open = !item.open; paintTr(key); return; }
  item.status = 'loading'; paintTr(key);
  api('/api/translate', 'POST', { text: item.text, target: item.target }).then(function (r) {
    return jsonOf(r).then(function (j) { return { ok: r.ok, status: r.status, data: j || {} }; });
  }).then(function (res) {
    if (res.ok && res.data && typeof res.data.translated === 'string') {
      item.status = 'done'; item.translated = res.data.translated; item.same = !!res.data.same_language; item.open = true;
      TR.memo[item.target + '\u0000' + item.text] = { translated: item.translated, same: item.same };
      paintTr(key);
      return;
    }
    item.status = 'idle';
    if (res.status === 503) {
      // No provider on the server (or it was switched off): remove every control, never show a fake result.
      TR.cfg.enabled = false;
      $$('[data-tr-wrap]').forEach(function (el) { el.innerHTML = ''; });
      toast(tr('trUnavailable'), 'err');
      return;
    }
    paintTr(key);
    if (res.status === 401) toast(tr('loginFirst'), 'err');
    else if (res.status === 429) toast(tr('trRateLimited'), 'err');
    else if (res.status === 413) toast(tr('trTooLong'), 'err');
    else toast(tr('trError'), 'err');
  }).catch(function () { item.status = 'idle'; paintTr(key); toast(tr('errNetwork'), 'err'); });
}

/* ---------- comments ---------- */
function openComments(id) {
  state.cmtTarget = id;
  renderComments();
  openSheet('commentsSheet');
  setTimeout(function () { try { $('#cmtIn').focus(); } catch (e) {} }, 120);
  api('/api/posts/' + encodeURIComponent(id) + '/comments').then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
    if (state.cmtTarget !== id) return;
    state.comments[id] = (Array.isArray(rows) ? rows : []).map(function (c) {
      rememberUser({ id: c.user_id, username: c.username, display_name: c.display_name, avatar_url: c.avatar_url });
      return { id: c.id, uid: c.user_id, u: c.username, t: c.body, time: timeAgo(c.created_at) };
    });
    renderComments();
  }).catch(function () {});
}
function renderComments() {
  var list = $('#cmtList'); if (!list) return;
  var all = state.comments[state.cmtTarget];
  var av = $('#cmtAv'); if (av) av.outerHTML = avHTML(ME) .replace('class="av"', 'class="av" id="cmtAv"');
  if (!all) { list.innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('commentsLoading')) + '</div>'; return; }
  var post = findPost(state.cmtTarget);
  list.innerHTML = all.length ? all.map(function (c) {
    var canDel = c.id && (c.uid === ME.id || (post && post.uid && post.uid === ME.id));
    return '<div class="cmt">' + avHTML(c.u) + '<div class="ct"><div class="cmt-head"><b>' + esc(c.u) + '</b>' +
      (canDel ? '<button class="cmt-del" type="button" data-cdel="' + esc(c.id) + '" aria-label="' + esc(tr('commentDelete')) + '">' + esc(tr('commentDelete')) + '</button>' : '') +
      '</div><span class="cmt-text" dir="auto">' + esc(c.t) + '</span>' + trControl('c', c.id, c.t) + '<div class="cm">' + esc(c.time) + '</div></div></div>';
  }).join('') : '<div class="empty" style="padding:26px 12px"><span class="empty-ic">' + IC.comment + '</span><span>' + esc(tr('commentsEmpty')) + '</span></div>';
}
function sendComment() {
  var inp = $('#cmtIn'), txt = inp.value.trim(), id = state.cmtTarget;
  if (!txt || !id) return;
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  var btn = $('#cmtSend'); if (btn.disabled) return;
  btn.disabled = true;
  api('/api/posts/' + encodeURIComponent(id) + '/comments', 'POST', { body: txt }).then(function (r) { return jsonOf(r).then(function (d) { return { ok: r.ok, data: d || {} }; }); }).then(function (res) {
    if (!res.ok) {
      var d = res.data || {};
      if (d.error === 'feature_restricted') { toast(tr('errFeatureRestricted'), 'err'); return; }
      if (d.error && d.error.indexOf('moderation_') === 0) { showModeration(d, function () { try { inp.focus(); } catch (e) {} }); return; }
      toast(tr('commentsSendError'), 'err'); return;
    }
    inp.value = '';
    if (res.data && res.data.pending_review) { toast(tr('modPendingToast'), 'ok'); return; }
    var c = res.data;
    var rows = state.comments[id] = state.comments[id] || [];
    rows.push({ id: c && c.id, uid: ME.id, u: ME.u, t: (c && c.body) || txt, time: tr('timeNow') });
    var p = findPost(id); if (p) p.comments = (p.comments || 0) + 1;
    renderComments(); syncPostUI(id);
  }).catch(function () { toast(tr('commentsSendError'), 'err'); }).then(function () { btn.disabled = false; });
}

/* ==========================================================================
   EXPLORE + TAG CIRCLES
   ========================================================================== */
function directoryList() {
  var seen = {}, out = [];
  DIRECTORY.forEach(function (u) { if (u && u.username && !seen[u.username]) { seen[u.username] = 1; out.push(USERS[u.username] || u); } });
  Object.keys(USERS).forEach(function (k) { if (!seen[k]) { seen[k] = 1; out.push(USERS[k]); } });
  return out;
}
function loadDirectory() {
  fetch('/api/search?q=').then(function (r) { return r.ok ? r.json() : []; }).then(function (us) {
    us = Array.isArray(us) ? us : [];
    us.forEach(function (u) { rememberUser(u); DIRECTORY.push(u); });
    DIRECTORY = us;
    renderRail();
    if (state.cur === 'explore') renderExplore();
  }).catch(function () {});
}
function collectTags() {
  var map = {};
  POSTS.forEach(function (p) {
    var found = String(p.cap || '').match(/#([\p{L}\p{N}_]{2,40})/gu) || [];
    var seen = {};
    found.forEach(function (raw) {
      var tag = raw.slice(1), key = tag.toLowerCase();
      if (seen[key]) return; seen[key] = 1;
      if (!map[key]) map[key] = { tag: tag, posts: 0, users: {} };
      map[key].posts++; map[key].users[p.u] = 1;
    });
  });
  return Object.keys(map).map(function (k) {
    var x = map[k]; return { tag: x.tag, posts: x.posts, users: Object.keys(x.users).length };
  }).sort(function (a, b) { return b.posts - a.posts || a.tag.localeCompare(b.tag); });
}
function acctHTML(u, showFollow) {
  if (!u || !u.username) return '';
  rememberUser(u);
  var x = USERS[u.username];
  var isMe = x.username === ME.u;
  var fol = !!state.following[x.username], req = !fol && !!state.requested[x.username];
  return '<div class="acct">' +
    '<button class="acct-link" type="button" data-chat-user="' + esc(x.username) + '" aria-label="' + esc(tr('menuMessage') + ' ' + x.username) + '">' + avHTML(x) +
      '<span class="meta"><span class="nm">' + esc(x.username) + (x.is_founder ? '<span class="vbadge">' + IC.verified + '</span>' : '') + '</span><span class="sb">' + esc(x.display_name || '') + '</span></span>' +
    '</button>' +
    (showFollow && !isMe ? '<button class="followbtn' + (fol ? ' ing' : (req ? ' req' : '')) + '" type="button" data-follow="' + esc(x.username) + '" data-uid="' + esc(x.id || '') + '">' + esc(tr(fol ? 'following' : (req ? 'followRequested' : 'follow'))) + '</button>' : '') +
  '</div>';
}
function cellHTML(p) {
  return cellHTMLPin(p, false);
}
function cellHTMLPin(p, pin) {
  var media;
  if (p.img) media = '<img src="' + esc(p.img) + '" alt="" loading="lazy" decoding="async">';
  else if (p.src) media = '<video src="' + esc(p.src) + '" muted playsinline preload="metadata"></video><span class="kindtag">' + IC.reels + '</span>';
  else media = '<span class="post-text" style="margin:0;border:0;border-radius:0;width:100%;height:100%;min-height:0;font-size:12px;padding:10px">' + esc(p.cap || '') + '</span>';
  return '<button class="cell" type="button" data-post="' + esc(p.id) + '" aria-label="' + esc(tr('profilePosts')) + '">' + media +
    (pin ? '<span class="pinb" title="' + esc(tr('pinnedBadge')) + '">' + IC.pin + '</span>' : '') +
    '<span class="views">' + IC.heart + ' ' + fmt(p.likes) + '</span></button>';
}
function syncExploreChips() { $$('#exploreChips [data-f]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-f') === state.exploreFilter); }); }
var exploreSeq = 0;
function renderExplore() {
  var root = $('#scr-explore'); if (!root) return;
  syncExploreChips();
  var q = ($('#searchIn').value || '').trim();
  var lq = q.toLowerCase(), nq = lq.replace(/^#/, '');
  var f = state.exploreFilter;
  var tagsEl = $('#exploreTags'), accEl = $('#searchAccts'), grid = $('#exploreGrid');
  if (!q && (f === 'all' || f === 'posts')) {
    var tags = collectTags();
    tagsEl.innerHTML = tags.length
      ? '<div class="secttl"><b>' + esc(tr('exploreTags')) + '</b></div><div class="tag-cloud">' + tags.slice(0, 14).map(function (x) {
          return '<button class="tag-pill" type="button" data-tag="' + esc(x.tag) + '"><b>#' + esc(x.tag) + '</b><i>' + fmt(x.posts) + '</i></button>';
        }).join('') + '</div>'
      : '';
  } else tagsEl.innerHTML = '';
  if (f !== 'accounts') {
    var pool = f === 'reels' ? POSTS.filter(isReel) : POSTS;
    var list = pool.filter(function (p) {
      if (!nq) return true;
      return (p.cap || '').toLowerCase().indexOf(nq) > -1 || (p.u || '').toLowerCase().indexOf(nq) > -1 || (p.name || '').toLowerCase().indexOf(nq) > -1;
    });
    if (list.length) { grid.innerHTML = list.map(cellHTML).join(''); fallbackBrokenMedia(grid); }
    else if (!state.hasPosts && token()) {
      grid.innerHTML = '<div class="grid-empty"><div class="rows-loading"><span class="spin"></span>' + esc(tr('homeLoading')) + '</div></div>';
    } else {
      var emptyIcon = f === 'reels' ? 'reels' : (q ? 'search' : 'sparkle');
      var emptyTitle = f === 'reels' && !q ? tr('reelsEmptyTitle') : tr('exploreEmptyTitle');
      var emptySub = f === 'reels' && !q ? tr('reelsEmptySub') : tr('exploreEmptySub');
      var acts = q ? [] : [{ label: tr('homeEmptyCta'), open: 'create', primary: true }];
      grid.innerHTML = '<div class="grid-empty">' + emptyHTML('', emptyIcon, emptyTitle, emptySub, acts) + '</div>';
    }
  } else grid.innerHTML = '';
  var mySeq = ++exploreSeq;
  if (f === 'accounts' || f === 'all') {
    if (!q) {
      var people = directoryList().filter(function (u) { return u.username !== ME.u; });
      people = people.slice(0, f === 'accounts' ? 40 : 5);
      accEl.innerHTML = people.length
        ? '<div class="secttl"><b>' + esc(f === 'accounts' ? tr('exploreAccounts') : tr('railPeople')) + '</b>' + (f === 'all' && people.length ? '<button class="link" type="button" data-go="explore" data-f-all-accounts>' + esc(tr('railMore')) + '</button>' : '') + '</div>' + people.map(function (u) { return acctHTML(u, true); }).join('')
        : (f === 'accounts' ? '<div class="rows-loading">' + esc(tr('exploreNoAccounts')) + '</div>' : '');
    } else {
      accEl.innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('exploreSearching')) + '</div>';
      fetch('/api/search?q=' + encodeURIComponent(q)).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (us) {
        if (mySeq !== exploreSeq) return;
        us = Array.isArray(us) ? us : [];
        us.forEach(rememberUser);
        accEl.innerHTML = us.length
          ? '<div class="secttl"><b>' + esc(tr('exploreAccounts')) + '</b></div>' + us.map(function (u) { return acctHTML(u, true); }).join('')
          : '<div class="rows-loading">' + esc(tr('exploreNoAccounts')) + '</div>';
      }).catch(function () { if (mySeq === exploreSeq) accEl.innerHTML = '<div class="rows-loading">' + esc(tr('errLoadGeneric')) + '</div>'; });
    }
  } else accEl.innerHTML = '';
}
function openTag(tag) {
  state.exploreFilter = 'posts';
  var inp = $('#searchIn'); if (inp) inp.value = '#' + tag;
  if (state.cur !== 'explore') go('explore'); else renderExplore();
}
function openFeedPost(id) {
  go('home');
  requestAnimationFrame(function () {
    var el = document.querySelector('#feed .post[data-pid="' + cssEsc(id) + '"]');
    if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  });
}
function loadFollowState() {
  // After a reload the Follow buttons must reflect real relationships: accepted follows and outgoing
  // requests still pending on private accounts.
  if (!token() || !ME.u) return;
  api('/api/me/following').then(function (r) { return r.ok ? r.json() : null; }).then(function (rows) {
    if (!Array.isArray(rows)) return;
    rows.forEach(function (x) {
      if (!x || !x.username) return;
      if (x.status === 'accepted') { state.following[x.username] = true; state.requested[x.username] = false; }
      else if (x.status === 'pending') { state.following[x.username] = false; state.requested[x.username] = true; }
      rememberUser(x);
    });
    $$('[data-follow]').forEach(function (b) { syncFollowUI(b.getAttribute('data-follow')); });
    renderRail();
  }).catch(function () {});
}
function toggleFollow(username, uid) {
  if (!username) return;
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  if (!uid) uid = (USERS[username] && USERS[username].id) || USER_IDS[username];
  if (!uid) { toast(tr('followError'), 'err'); return; }
  state.followBusy = state.followBusy || {};
  if (state.followBusy[username]) return; // one in-flight request per account
  if (state.requested[username]) { toast(tr('followRequested'), 'ok'); return; }
  var next = !state.following[username];
  state.followBusy[username] = true;
  // Remember whether the server already counted this account as a follower, so my "Following" counter moves once.
  var wasFollowing = !!state.following[username];
  state.following[username] = next; syncFollowUI(username);
  api('/api/users/' + encodeURIComponent(uid) + '/follow', next ? 'POST' : 'DELETE').then(function (r) {
    return jsonOf(r).then(function (j) { return { ok: r.ok, status: r.status, data: j || {} }; });
  }).then(function (res) {
    if (!res.ok) throw res;
    if (next && res.data.requested) {
      // Private account: the follow is pending until the owner accepts it (not counted as following yet).
      state.following[username] = false; state.requested[username] = true; syncFollowUI(username);
      toast(tr('followRequested'), 'ok'); renderRail(); return;
    }
    state.requested[username] = false;
    if (ME.stats && typeof ME.stats.following === 'number') {
      // next !== wasFollowing here: +1 on follow, -1 on unfollow, never below zero.
      ME.stats.following = Math.max(0, ME.stats.following + (next ? 1 : -1));
      var sg = $('#stFollowing'); if (sg) sg.textContent = fmt(ME.stats.following);
    }
    toast(next ? tr('followToast', { u: username }) : tr('unfollowToast', { u: username }), 'ok');
    renderRail();
  }).catch(function (e) {
    state.following[username] = wasFollowing; syncFollowUI(username); renderRail();
    toast(e && e.status === 403 && e.data && e.data.error === 'blocked' ? tr('errBlocked') : tr('followError'), 'err');
  }).then(function () { delete state.followBusy[username]; });
}
function syncFollowUI(username) {
  $$('[data-follow]').forEach(function (b) {
    if (b.getAttribute('data-follow') !== username) return;
    var fol = !!state.following[username], req = !fol && !!state.requested[username];
    b.classList.toggle('ing', fol);
    b.classList.toggle('req', req);
    b.textContent = tr(fol ? 'following' : (req ? 'followRequested' : 'follow'));
  });
}

/* ==========================================================================
   REELS
   ========================================================================== */
function buildReels() {
  var wrap = $('#reelswrap'); if (!wrap) return;
  var list = POSTS.filter(isReel);
  if (state.cur !== 'reels') { wrap.innerHTML = ''; return; }
  if (!list.length) {
    state.reelBuilt = true; state.activeReel = -1;
    wrap.innerHTML = '<div class="reels-empty"><span class="empty-ic">' + IC.reels + '</span><b style="font-size:17px">' + esc(tr('reelsEmptyTitle')) + '</b>' +
      '<span style="font-size:13px;color:var(--mut);max-width:280px;line-height:1.7">' + esc(tr('reelsEmptySub')) + '</span>' +
      (state.hasPosts ? '<button class="btn primary sm" type="button" data-open="create">' + esc(tr('homeEmptyCta')) + '</button>' : '') + '</div>';
    return;
  }
  state.reelBuilt = true;
  wrap.innerHTML = list.map(function (p, i) {
    var fol = !!state.following[p.u], own = p.u === ME.u;
    return '<div class="reel" data-i="' + i + '" data-rid="' + esc(p.id) + '">' +
      '<video data-src="' + esc(p.src || '') + '" loop playsinline preload="none"></video>' +
      '<div class="shade"></div><div class="burst">' + IC.heart + '</div>' +
      '<div class="rrail">' +
        '<button type="button" data-ract="like" class="' + (state.liked[p.id] ? 'liked' : '') + '" aria-label="' + esc(tr('postLikeAria')) + '">' + IC.heart + '<span>' + fmt(p.likes) + '</span></button>' +
        '<button type="button" data-ract="comment" aria-label="' + esc(tr('postCommentAria')) + '">' + IC.comment + '<span>' + fmt(p.comments) + '</span></button>' +
        '<button type="button" data-ract="share" aria-label="' + esc(tr('postShareAria')) + '">' + IC.share + '<span>' + esc(tr('postMenuShare')) + '</span></button>' +
        '<button type="button" data-ract="save" class="' + (state.saved[p.id] ? 'saved' : '') + '" aria-label="' + esc(tr('postSaveAria')) + '">' + IC.save + '<span>' + esc(tr('profileTabSaved')) + '</span></button>' +
      '</div>' +
      '<div class="rmeta">' +
        '<div class="ruser">' + avHTML(p) + '<span>' + esc(p.u) + '</span>' +
          (own ? '' : '<button class="followbtn' + (fol ? ' ing' : '') + '" type="button" data-follow="' + esc(p.u) + '" data-uid="' + esc(p.uid || '') + '">' + esc(tr(fol ? 'following' : 'follow')) + '</button>') +
        '</div>' +
        (p.cap ? '<div class="rcap" dir="auto">' + tagsHTML(p.cap) + '</div>' + trControl('p', p.id, p.cap) : '') +
        '<div class="rmusic">' + IC.music + '<span>' + esc(tr('reelsOriginalAudio', { u: p.u })) + '</span></div>' +
      '</div>' +
    '</div>';
  }).join('');
  state.activeReel = Math.min(Math.max(state.activeReel, 0), list.length - 1);
}
function setActiveReel(i) {
  var slides = $$('#reelswrap .reel');
  if (!slides.length) { state.activeReel = -1; return; }
  i = Math.max(0, Math.min(slides.length - 1, i));
  state.activeReel = i;
  slides.forEach(function (el) {
    var k = +el.getAttribute('data-i'), v = el.querySelector('video'); if (!v) return;
    if (Math.abs(k - i) <= 1) {
      if (!v.getAttribute('src') && v.dataset.src) { v.src = v.dataset.src; try { v.load(); } catch (e) {} }
    } else if (v.getAttribute('src')) { try { v.pause(); } catch (e) {} v.removeAttribute('src'); try { v.load(); } catch (e) {} }
    if (k === i && state.cur === 'reels') {
      v.muted = state.muted;
      var pr = v.play();
      if (pr && pr.catch) pr.catch(function () {
        if (!state.muted) { v.muted = true; state.muted = true; syncMuteBtn(); var p2 = v.play(); if (p2 && p2.catch) p2.catch(function () {}); }
      });
    } else { try { v.pause(); } catch (e) {} }
  });
}
function syncMuteBtn() {
  var b = $('#reelMute'); if (!b) return;
  b.innerHTML = state.muted ? IC.mute : IC.vol;
  b.setAttribute('aria-label', state.muted ? tr('reelsUnmuteAria') : tr('reelsMuteAria'));
}
function toggleReelMute() {
  state.muted = !state.muted; syncMuteBtn();
  var slide = $$('#reelswrap .reel')[state.activeReel];
  var v = slide && slide.querySelector('video');
  if (v) { v.muted = state.muted; if (!state.muted) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); } }
  toast(state.muted ? tr('mutedToast') : tr('unmutedToast'));
}

/* ==========================================================================
   STORIES
   ========================================================================== */
function storySrc(st) { return st.media_url || st.media_path; }
function isVidStory(st) {
  return st.content_type ? String(st.content_type).indexOf('video') === 0 : /\.(mp4|mov|webm|m4v)$/i.test(st.media_path || '');
}
function loadStories(silent) {
  api('/api/stories').then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
    STORIES = (Array.isArray(rows) ? rows : []).filter(function (x) { return Date.now() - new Date(x.created_at).getTime() < 86400000; });
    STORIES.sort(function (a, b) {
      if (!!a.viewed_by_me !== !!b.viewed_by_me) return a.viewed_by_me ? 1 : -1;
      return new Date(b.created_at) - new Date(a.created_at);
    });
    STORIES.forEach(function (st) { rememberUser({ id: st.user_id, username: st.username, display_name: st.display_name, avatar_url: st.avatar_url }); });
    renderStories();
  }).catch(function () { if (!silent) renderStories(); });
}
function renderStories() {
  var wrap = $('#stories'); if (!wrap) return;
  var html = '<button class="story add" type="button" data-story-add><span class="ring"><span class="in">' + IC.plus + '</span></span><span class="name">' + esc(tr('storyYour')) + '</span></button>';
  html += STORIES.map(function (st, i) {
    var inner = isVidStory(st)
      ? avHTML({ username: st.username, display_name: st.display_name, avatar_url: st.avatar_url })
      : '<img src="' + esc(storySrc(st)) + '" alt="" loading="lazy">';
    return '<button class="story" type="button" data-story="' + i + '"><span class="ring' + (st.viewed_by_me ? ' seen' : '') + '"><span class="in">' + inner + '</span></span><span class="name">' + esc(st.username) + '</span></button>';
  }).join('');
  wrap.innerHTML = html;
  fallbackBrokenMedia(wrap);
}
var storyInt = null, storyTimer = null, storyStart = 0;
function openStory(pos) { state.storyPos = pos; openOv('storyView'); showStory(); }
function showStory() {
  var st = STORIES[state.storyPos];
  if (!st) { closeStory(); return; }
  if (token()) api('/api/stories/' + encodeURIComponent(st.id) + '/view', 'POST').then(function (r) { if (r.ok) st.viewed_by_me = true; }).catch(function () {});
  var v = $('#storyMedia'), im = $('#storyImg');
  clearInterval(storyInt); clearTimeout(storyTimer);
  v.onended = null;
  if (isVidStory(st)) {
    im.style.display = 'none'; im.removeAttribute('src');
    v.style.display = 'block'; v.src = storySrc(st);
    try { v.currentTime = 0; } catch (e) {}
    var pr = v.play(); if (pr && pr.catch) pr.catch(function () {});
    v.onended = function () { nextStory(1); };
  } else {
    try { v.pause(); } catch (e) {}
    v.style.display = 'none'; v.removeAttribute('src');
    im.src = storySrc(st); im.style.display = 'block';
    storyStart = Date.now();
    storyTimer = setTimeout(function () { nextStory(1); }, 6000);
  }
  var u = userOf(st.username);
  var av = $('#sAv');
  av.style.background = colorFor(st.username);
  av.innerHTML = u.avatar_url ? '<img src="' + esc(u.avatar_url) + '" alt="">' : esc(initialOf(st.display_name || st.username));
  $('#sName').textContent = st.username;
  $('#sTime').textContent = timeAgo(st.created_at);
  var ph = tr('storyReplyPh', { u: st.username });
  $('#sReplyIn').placeholder = ph; $('#sReplyIn').setAttribute('aria-label', ph);
  $('#sProg').innerHTML = STORIES.map(function (_, k) { return '<i><b style="width:' + (k < state.storyPos ? 100 : 0) + '%"></b></i>'; }).join('');
  startStoryProgress(isVidStory(st) ? v : null);
}
function startStoryProgress(video) {
  clearInterval(storyInt);
  storyInt = setInterval(function () {
    var bars = $$('#sProg b'); var bar = bars[state.storyPos]; if (!bar) return;
    var pct;
    if (video && video.duration && isFinite(video.duration)) pct = (video.currentTime / video.duration) * 100;
    else if (video) pct = (Date.now() - storyStart) / 15000 * 100;
    else pct = (Date.now() - storyStart) / 6000 * 100;
    bar.style.width = Math.min(100, Math.max(0, pct)) + '%';
  }, 80);
}
function nextStory(d) {
  var n = state.storyPos + d;
  if (n < 0) { showStory(); return; }
  if (n >= STORIES.length) { closeStory(); return; }
  state.storyPos = n; showStory();
}
function closeStory() {
  clearInterval(storyInt); clearTimeout(storyTimer);
  var v = $('#storyMedia');
  v.onended = null;
  try { v.pause(); } catch (e) {}
  v.removeAttribute('src');
  try { v.load(); } catch (e) {}
  var im = $('#storyImg'); im.removeAttribute('src');
  closeOv('storyView'); renderStories();
}
function sendStoryReply() {
  var inp = $('#sReplyIn'), txt = inp.value.trim();
  if (!txt) return;
  var st = STORIES[state.storyPos]; if (!st) return;
  var uid = USER_IDS[st.username] || st.user_id;
  if (!uid || !token()) { toast(tr('storyReplyError'), 'err'); return; }
  api('/api/messages', 'POST', { to_id: uid, body: tr('storyReplyPrefix') + txt }).then(function (r) {
    if (!r.ok) throw 0;
    inp.value = ''; toast(tr('storyReplySent'), 'ok'); loadThreads(); nextStory(1);
  }).catch(function () { toast(tr('storyReplyError'), 'err'); });
}

/* ==========================================================================
   PROFILE
   ========================================================================== */
function renderProfileHeader() {
  var u = ME;
  var display = u.name || u.u || '';
  $$('#profAv, #edAv, #sideAv').forEach(function (el) {
    el.style.background = colorFor(u.u);
    el.innerHTML = u.avatar ? '<img src="' + esc(u.avatar) + '" alt="">' : esc(initialOf(display || u.u));
  });
  var pn = $('#profName'); if (pn) pn.textContent = display;
  var pu = $('#profUname'); if (pu) pu.textContent = u.u ? '@' + u.u : '';
  var pb = $('#profBadge'); if (pb) pb.classList.toggle('hidden', !u.founder);
  var bio = $('#profBio');
  if (bio) bio.textContent = u.bio || tr(u.u === 'wasal01' ? 'profileDefaultBioFounder' : 'profileDefaultBioNew');
  var pv = $('#profPrivate'); if (pv) pv.classList.toggle('hidden', !u.private);
  var pc = $('#profCover');
  if (pc) {
    pc.classList.toggle('hidden', !u.cover);
    pc.style.backgroundImage = u.cover ? 'url("' + String(u.cover).replace(/["\\]/g, '') + '")' : '';
    pc.setAttribute('aria-label', u.cover ? tr('setCover') : '');
  }
  var sn = $('#sideName'); if (sn) sn.textContent = display;
  var su = $('#sideUname'); if (su) su.textContent = u.u ? '@' + u.u : '';
  var setU = $('#setUsername'); if (setU) setU.textContent = u.u ? '@' + u.u : '';
}
function loadProfile() {
  if (!token() || !ME.u) return;
  api('/api/users/' + encodeURIComponent(ME.u)).then(function (r) { return r.ok ? r.json() : null; }).then(function (p) {
    if (!p) return;
    ME.u = p.username; ME.name = p.display_name || p.username; ME.founder = !!p.is_founder;
    try { loadBubblePalette(); } catch (e) {}
    ME.private = !!p.is_private; ME.avatar = p.avatar_url || null; ME.bio = p.bio || '';
    ME.cover = p.cover_url || null; ME.pinned = Array.isArray(p.pinned) ? p.pinned.map(String) : [];
    ME.stats = { posts: p.posts || 0, followers: p.followers || 0, following: p.following || 0 };
    rememberUser(p);
    var sp = $('#stPosts'); if (sp) sp.textContent = fmt(ME.stats.posts);
    var sf = $('#stFollowers'); if (sf) sf.textContent = fmt(ME.stats.followers);
    var sg = $('#stFollowing'); if (sg) sg.textContent = fmt(ME.stats.following);
    renderProfileHeader(); renderRail();
  }).catch(function () {});
}
function renderProfGrid() {
  var g = $('#profGrid'), emp = $('#profEmpty'); if (!g || !emp) return;
  var list = [];
  if (state.ptab === 'posts') list = POSTS.filter(function (p) { return p.u === ME.u; });
  else if (state.ptab === 'reels') list = POSTS.filter(function (p) { return p.u === ME.u && isReel(p); });
  else if (state.colActive != null && state.colItems) list = state.colItems;
  else list = POSTS.filter(function (p) { return !!state.saved[p.id]; });
  renderColChips();
  if (!list.length) {
    g.innerHTML = ''; emp.classList.remove('hidden');
    var ic = state.ptab === 'reels' ? 'reels' : (state.ptab === 'saved' ? 'save' : 'sparkle');
    var colEmpty = state.ptab === 'saved' && state.colActive != null;
    var t = tr(colEmpty ? 'colTitle' : (state.ptab === 'reels' ? 'profileEmptyReelsTitle' : (state.ptab === 'saved' ? 'profileEmptySavedTitle' : 'profileEmptyPostsTitle')));
    var s = tr(colEmpty ? 'colEmpty' : (state.ptab === 'reels' ? 'profileEmptyReelsSub' : (state.ptab === 'saved' ? 'profileEmptySavedSub' : 'profileEmptyPostsSub')));
    emp.innerHTML = emptyHTML('', ic, t, s, state.ptab === 'saved' ? [] : [{ label: tr('homeEmptyCta'), open: 'create', primary: true }]);
    return;
  }
  emp.classList.add('hidden');
  var showPin = state.ptab !== 'saved' && state.colActive == null;
  g.innerHTML = list.map(function (p) { return cellHTMLPin(p, showPin && (ME.pinned || []).indexOf(String(p.id)) >= 0); }).join('');
  fallbackBrokenMedia(g);
}
function pickAvatar() {
  var inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*';
  inp.onchange = function () {
    var f = inp.files && inp.files[0]; if (!f) return;
    if (String(f.type).indexOf('image/') !== 0) { toast(tr('avatarError'), 'err'); return; }
    var fd = new FormData(); fd.append('media', f);
    api('/api/me/avatar', 'POST', fd, true).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (u) {
      ME.avatar = u && u.avatar_url; renderProfileHeader(); loadProfile(); toast(tr('avatarChanged'), 'ok');
    }).catch(function () { toast(tr('avatarError'), 'err'); });
  };
  inp.click();
}
function openEditProfile() {
  closeOv('ov-settings');
  $('#edName').value = ME.name || ME.u || '';
  $('#edBio').value = ME.bio || '';
  renderProfileHeader();
  openOv('ov-edit');
}
function saveProfile() {
  var name = $('#edName').value.trim(), bio = $('#edBio').value;
  if (!name) { toast(tr('errUserRequired'), 'err'); return; }
  var btn = $('#saveProf'); if (btn.disabled) return;
  btn.disabled = true;
  api('/api/me', 'PATCH', { display_name: name, bio: bio }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (u) {
    ME.name = (u && u.display_name) || name; ME.bio = (u && u.bio) || bio;
    rememberUser(u || { username: ME.u, display_name: ME.name, avatar_url: ME.avatar });
    renderProfileHeader(); renderFeed(); renderRail(); closeOv('ov-edit'); toast(tr('editSaved'), 'ok');
  }).catch(function () { toast(tr('editSaveError'), 'err'); }).then(function () { btn.disabled = false; });
}

/* ==========================================================================
   COMMUNITIES (tag circles from real posts + explicit status for groups)
   ========================================================================== */
function renderCommunities() {
  var tabs = $('#commTabs'), body = $('#commBody'); if (!body) return;
  $$('[data-ctab]', tabs).forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-ctab') === state.commTab); });
  if (state.commTab === 'groups') {
    body.innerHTML = '<div class="comm-card comm-note" style="flex-direction:column;align-items:center;display:flex">' +
      '<span class="empty-ic">' + IC.users + '</span>' +
      '<b style="font-size:16px;font-weight:800">' + esc(tr('commGroupsTitle')) + '</b>' +
      '<p style="font-size:13px;color:var(--mut);line-height:1.75;max-width:360px;margin:6px 0 2px">' + esc(tr('commGroupsSub')) + '</p>' +
      '<div class="comm-actions"><button class="btn primary sm" type="button" data-open="msgs">' + esc(tr('commGroupsGoMsgs')) + '</button>' +
      '<button class="btn ghost sm" type="button" data-ctab-go="tags">' + esc(tr('commGroupsGoTags')) + '</button></div></div>';
    return;
  }
  var tags = collectTags();
  if (!tags.length) {
    body.innerHTML = '<div class="comm-card comm-note" style="display:block">' + emptyHTML('gold', 'sparkle', tr('commEmptyTagsTitle'), tr('commEmptyTagsSub'), [{ label: tr('homeEmptyCta'), open: 'create', primary: true }]) + '</div>';
    return;
  }
  body.innerHTML = tags.map(function (x) {
    return '<button class="comm-card" type="button" data-tag="' + esc(x.tag) + '" style="width:100%;text-align:start">' +
      '<span class="comm-ic hash">#</span>' +
      '<span class="comm-meta"><b>#' + esc(x.tag) + '</b><span>' + esc(tr('commTagPosts', { n: fmt(x.posts) })) + ' · ' + esc(tr('commTagContributors', { n: fmt(x.users) })) + '</span></span>' +
      '<span class="comm-go">' + IC.back + '</span></button>';
  }).join('');
}

/* ==========================================================================
   NOTIFICATIONS
   ========================================================================== */
function loadNotifications() {
  if (!token()) return;
  api('/api/notifications').then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (rows) {
    NOTIFS = Array.isArray(rows) ? rows : [];
    var has = NOTIFS.some(function (n) { return !n.is_read; });
    ['#topNotifDot', '#sideNotifDot'].forEach(function (s) { var d = $(s); if (d) d.classList.toggle('hidden', !has); });
    if ($('#ov-notifs').classList.contains('on')) renderNotifs();
  }).catch(function () { if ($('#ov-notifs').classList.contains('on')) renderNotifs(true); });
}
var notifError = false;
function openNotifs() { notifError = false; renderNotifs(); openOv('ov-notifs'); loadNotifications(); }
function setNotifDots() {
  var has = NOTIFS.some(function (n) { return !n.is_read; });
  ['#topNotifDot', '#sideNotifDot'].forEach(function (s) { var d = $(s); if (d) d.classList.toggle('hidden', !has); });
}
function markNotifsRead(id) {
  if (!token()) return;
  var body = id ? { id: id } : {};
  api('/api/notifications/read', 'POST', body).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function () {
    NOTIFS.forEach(function (n) { if (!id || String(n.id) === String(id)) n.is_read = true; });
    setNotifDots(); if ($('#ov-notifs').classList.contains('on')) renderNotifs();
    if (!id) toast(tr('notifsMarkedToast'), 'ok');
  }).catch(function () { if (!id) toast(tr('errGeneric'), 'err'); });
}
document.addEventListener('click', function (e) {
  if (e.target.closest('#notifReadAll')) { markNotifsRead(null); return; }
  var n = e.target.closest('#notifList .notif');
  if (n && n.getAttribute('data-nid')) {
    var row = NOTIFS.filter(function (x) { return String(x.id) === String(n.getAttribute('data-nid')); })[0];
    if (row && !row.is_read) markNotifsRead(row.id);
  }
});
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-follows]');
  if (!b) return;
  openFollows(b.getAttribute('data-follows'));
});
function openFollows(kind) {
  if (!token() || !ME.u) return;
  var k = kind === 'following' ? 'following' : 'followers';
  $('#followsTitle').textContent = tr(k === 'following' ? 'followsFollowingTitle' : 'followsFollowersTitle');
  var box = $('#followsList');
  box.innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('notifsLoading')) + '</div>';
  openOv('ov-follows');
  api('/api/users/' + encodeURIComponent(ME.u) + '/' + k).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (rows) {
    rows = Array.isArray(rows) ? rows : [];
    box.innerHTML = rows.length ? rows.map(function (u) { return acctHTML(u, false); }).join('') : '<div class="empty"><div>' + esc(tr('followsEmpty')) + '</div></div>';
  }).catch(function () { box.innerHTML = '<div class="empty err"><div>' + esc(tr('errGeneric')) + '</div></div>'; });
}
function renderNotifs(err) {
  var el = $('#notifList'); if (!el) return;
  if (err === true) notifError = true;
  $$('#notifFilters [data-nf]').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-nf') === state.notifFilter); });
  if (notifError) { el.innerHTML = emptyHTML('err', 'alert', tr('notifsError'), '', [{ label: tr('retry'), act: 'retry-notifs', primary: true }]); return; }
  if (!NOTIFS.length && !el.dataset.loaded) { el.innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('notifsLoading')) + '</div>'; return; }
  var f = state.notifFilter;
  var list = NOTIFS.filter(function (n) { return f === 'all' || n.type === f || (f === 'message' && (n.type === 'group_message' || n.type === 'missed_call')); });
  if (!list.length) { el.innerHTML = emptyHTML('', 'heart', tr('notifsEmptyTitle'), tr('notifsEmptySub')); return; }
  el.innerHTML = list.map(function (n) {
    var u = { username: n.actor_username || '', display_name: n.actor_name || n.actor_username || '', avatar_url: n.avatar_url };
    var label = tr('notif' + ({ like: 'Like', comment: 'Comment', follow: 'Follow', message: 'Message', follow_request: 'FollowRequest', follow_accept: 'FollowAccept', missed_call: 'MissedCall', group_message: 'GroupMessage' }[n.type] || 'Message'));
    var type = n.type === 'follow_request' || n.type === 'follow_accept' || n.type === 'follow' ? 'follow' : (['like', 'comment', 'message'].indexOf(n.type) > -1 ? n.type : 'message');
    var ic = n.type === 'missed_call' ? 'phone' : { like: 'heart', comment: 'comment', follow: 'user', message: 'msg' }[type];
    var acts = n.type === 'follow_request' && n.actor_id
      ? '<div class="nactions"><button class="btn primary sm" type="button" data-freq="accept" data-uid="' + esc(n.actor_id) + '">' + esc(tr('followAccept')) + '</button>' +
        '<button class="btn ghost sm" type="button" data-freq="reject" data-uid="' + esc(n.actor_id) + '">' + esc(tr('followReject')) + '</button></div>'
      : '';
    return '<div class="notif' + (n.is_read ? '' : ' unread') + '" data-nid="' + esc(n.id) + '">' + avHTML(u) +
      '<div class="nt"><b>' + esc(n.actor_username || tr('notifsSomeone')) + '</b> ' + esc(label) + '<time>' + esc(timeAgo(n.created_at)) + '</time>' + acts + '</div>' +
      '<span class="nbadge ' + type + '">' + IC[ic] + '</span></div>';
  }).join('');
}

document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-cdel]');
  if (!b) return;
  var id = state.cmtTarget, cid = b.getAttribute('data-cdel');
  if (!id || !cid) return;
  b.disabled = true;
  api('/api/posts/' + encodeURIComponent(id) + '/comments/' + encodeURIComponent(cid), 'DELETE').then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function () {
    var rows = state.comments[id] || [];
    state.comments[id] = rows.filter(function (c) { return String(c.id) !== String(cid); });
    var p = findPost(id); if (p && p.comments > 0) p.comments = p.comments - 1;
    renderComments(); syncPostUI(id); toast(tr('commentDeletedToast'), 'ok');
  }).catch(function () { b.disabled = false; toast(tr('commentDeleteFail'), 'err'); });
});

/* ==========================================================================
   MESSAGES
   ========================================================================== */
function loadThreads() {
  if (!token()) return;
  api('/api/messages/threads').then(function (r) { return r.ok ? r.json() : []; }).then(function (rows) {
    THREADS = (Array.isArray(rows) ? rows : []).map(function (t) {
      rememberUser({ id: t.id, username: t.username, display_name: t.display_name, avatar_url: t.avatar_url });
      return { uid: t.id, u: t.username, name: t.display_name || t.username, msgs: [], last: { me: !!t.last_from_me, t: t.last_body || '' }, created_at: t.last_at };
    });
    if ($('#ov-msgs').classList.contains('on')) renderThreads($('#msgSearch').value);
  }).catch(function () { THREADS = []; });
}
function openMsgs() { renderThreads($('#msgSearch').value); openOv('ov-msgs'); loadThreads(); loadDirectory(); }
function renderThreads(q) {
  if (window.__cv2 && window.__cv2.ownsChat()) { window.__cv2.renderThreads(q); return; }
  var el = $('#msgList'); if (!el) return;
  q = String(q || '').trim().toLowerCase();
  var list = THREADS.filter(function (th) {
    return !q || th.u.toLowerCase().indexOf(q) > -1 || String(th.name || '').toLowerCase().indexOf(q) > -1;
  });
  if (!THREADS.length) { el.innerHTML = emptyHTML('', 'msg', tr('msgsEmptyTitle'), tr('msgsEmptySub'), [{ label: tr('msgsNew'), act: 'new-msg', primary: true }]); return; }
  if (!list.length) { el.innerHTML = emptyHTML('', 'search', tr('exploreEmptyTitle'), tr('exploreEmptySub')); return; }
  el.innerHTML = list.map(function (th, i) {
    var idx = THREADS.indexOf(th);
    return '<button class="msgrow" type="button" data-thread="' + idx + '" data-uid="' + esc(th.uid) + '">' + avHTML(th.u) +
      '<span class="meta"><span class="mn">' + esc(th.name) + '</span><span class="mp">' + esc((th.last.me ? tr('msgsYouPrefix') : '') + (th.last.t || '')) + '</span></span>' +
      '<span class="mt">' + esc(timeAgo(th.created_at)) + '</span></button>';
  }).join('');
}
function openUserPicker() {
  renderUserPicker('');
  $('#userSearch').value = '';
  openOv('ov-newmsg');
  loadDirectory(); setTimeout(function () { try { $('#userSearch').focus(); } catch (e) {} }, 120);
}
function renderUserPicker(q) {
  var el = $('#userList'); if (!el) return;
  q = String(q || '').trim().toLowerCase();
  var list = directoryList().filter(function (u) { return u.username !== ME.u; }).filter(function (u) {
    return !q || u.username.toLowerCase().indexOf(q) > -1 || String(u.display_name || '').toLowerCase().indexOf(q) > -1;
  });
  if (!list.length) { el.innerHTML = emptyHTML('', 'search', tr('msgsNoUsers'), ''); return; }
  el.innerHTML = list.slice(0, 40).map(function (u) {
    var x = USERS[u.username] || u;
    return '<button class="userpick" type="button" data-chat-user="' + esc(x.username) + '" data-uid="' + esc(x.id || '') + '">' + avHTML(x) +
      '<span class="meta"><span class="mn">' + esc(x.display_name || x.username) + '</span><span class="mp">@' + esc(x.username) + '</span></span>' +
      '<span class="comm-go">' + IC.back + '</span></button>';
  }).join('');
}
function openChatWith(username, uid) {
  if (window.__cv2 && window.__cv2.ownsChat()) { window.__cv2.openDm(username, uid); return; }
  if (!username || !token()) { if (!token()) toast(tr('loginFirst'), 'err'); return; }
  var x = USERS[username] || { username: username, display_name: username };
  uid = uid || x.id || USER_IDS[username];
  if (!uid) {
    fetch('/api/search?q=' + encodeURIComponent(username)).then(function (r) { return r.json(); }).then(function (us) {
      var hit = (us || []).filter(function (u) { return u.username === username; })[0];
      if (hit) { rememberUser(hit); openChatWith(username, hit.id); }
    }).catch(function () {});
    return;
  }
  closeOv('ov-newmsg'); closeOv('ov-msgs');
  state.curThread = { uid: uid, u: username, name: x.display_name || username, msgs: null, last: { me: false, t: '' }, created_at: new Date().toISOString() };
  renderChat();
  openOv('ov-chat');
  var th = state.curThread;
  api('/api/messages?with=' + encodeURIComponent(uid)).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (rows) {
    if (state.curThread !== th) return;
    th.msgs = (Array.isArray(rows) ? rows : []).map(function (m) { return { me: m.from_id === ME.id, t: m.body }; });
    renderChat();
  }).catch(function () { if (state.curThread === th) { th.msgs = []; th.error = true; renderChat(); } });
}
function renderChat() {
  if (window.__cv2 && window.__cv2.ownsChat()) { window.__cv2.render(); return; }
  var th = state.curThread, log = $('#chatLog'); if (!log) return;
  if (!th) { log.innerHTML = ''; return; }
  var x = userOf(th.u);
  var av = $('#chatAv'); av.style.background = colorFor(th.u);
  av.innerHTML = x.avatar_url ? '<img src="' + esc(x.avatar_url) + '" alt="">' : esc(initialOf(x.display_name || th.u));
  $('#chatName').textContent = th.name || th.u;
  $('#chatName').setAttribute('data-uid', th.uid);
  $('#chatSub').textContent = '@' + th.u;
  if (th.msgs === null) { log.innerHTML = '<div class="bub notice">' + esc(tr('chatLoading')) + '</div>'; return; }
  if (th.error) { log.innerHTML = '<div class="bub notice">' + esc(tr('chatError')) + '</div>'; return; }
  if (!th.msgs.length) { log.innerHTML = '<div class="bub notice">' + esc(tr('chatEmpty')) + '</div>'; return; }
  log.innerHTML = th.msgs.map(function (m) { return '<div class="bub ' + (m.me ? 'me' : 'them') + '">' + esc(m.t) + '</div>'; }).join('');
  log.scrollTop = log.scrollHeight;
}
function sendChat() {
  if (window.__cv2 && window.__cv2.ownsChat()) { window.__cv2.send(); return; }
  var inp = $('#chatIn'), txt = inp.value.trim(), th = state.curThread;
  if (!txt || !th) return;
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  var btn = $('#chatSend'); if (btn.disabled) return;
  btn.disabled = true;
  api('/api/messages', 'POST', { to_id: th.uid, body: txt }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function () {
    if (th.msgs === null || th.error) th.msgs = [];
    th.error = false; th.msgs.push({ me: true, t: txt }); th.last = { me: true, t: txt }; th.created_at = new Date().toISOString();
    inp.value = ''; renderChat(); loadThreads();
  }).catch(function () { toast(tr('chatSendError'), 'err'); }).then(function () { btn.disabled = false; });
}
var camStream = null;
function openCam() {
  openOv('ov-cam');
  var v = $('#callVid');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast(tr('chatCameraDenied'), 'err'); return; }
  navigator.mediaDevices.getUserMedia({ video: true, audio: true }).then(function (st) {
    camStream = st; v.srcObject = st;
    var pr = v.play(); if (pr && pr.catch) pr.catch(function () {});
  }).catch(function () { toast(tr('chatCameraDenied'), 'err'); });
}
function closeCam() {
  if (camStream) { try { camStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {} camStream = null; }
  var v = $('#callVid'); if (v) { try { v.pause(); } catch (e) {} v.srcObject = null; }
  closeOv('ov-cam');
}

/* ==========================================================================
   CREATE (post / story)
   ========================================================================== */
var pending = null, pubKind = 'post', createBusy = false, vidKind = 'reel';
function openCreate(asStory) {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  pubKind = asStory ? 'story' : 'post';
  vidKind = 'reel';
  resetStoryAudience();
  renderCreateState();
  openOv('ov-create');
}
function setPubKind(k) { pubKind = k === 'story' ? 'story' : 'post'; renderCreateState(); }
function clearPending() {
  if (pending && pending.url) { try { URL.revokeObjectURL(pending.url); } catch (e) {} }
  pending = null;
  var fi = $('#fileIn'); if (fi) fi.value = '';
  renderCreateState();
}
function capLimit() { return (pubKind === 'post' && !pending) ? 300 : 2000; }
function updateCapCount() {
  var ta = $('#capIn'), c = $('#capCount'); if (!ta) return;
  var lim = capLimit(); ta.setAttribute('maxlength', String(lim));
  if (!c) return;
  var textOnly = pubKind === 'post' && !pending;
  c.textContent = textOnly ? (ta.value.length + ' / ' + lim) : '';
  c.classList.toggle('over', ta.value.length > lim);
}
function renderCreateState() {
  var kp = $('#kindPost'), ks = $('#kindStory'); if (!kp || !ks) return;
  kp.classList.toggle('on', pubKind === 'post'); ks.classList.toggle('on', pubKind === 'story');
  $('#createNote').textContent = tr(pubKind === 'story' ? 'createStoryNote' : 'createPostNote');
  var drop = $('#dropBtn');
  drop.classList.toggle('has-file', !!pending);
  drop.querySelector('b').textContent = tr(pending ? 'createChangeFile' : 'createDropTitle');
  drop.querySelector('span:last-child').textContent = pending ? ((pending.isImg ? 'Photo' : tr('createVideoBadge'))) : tr('createDropSub');
  var pv = $('#createPreview');
  if (pending) {
    pv.classList.add('on');
    pv.innerHTML = pending.isImg ? '<img src="' + esc(pending.url) + '" alt="">' : '<video src="' + esc(pending.url) + '" controls playsinline loop muted autoplay></video>';
  } else { pv.classList.remove('on'); pv.innerHTML = ''; }
  $('#createTools').classList.toggle('hidden', !pending);
  var af = $('#storyAudField'); if (af) af.classList.toggle('hidden', pubKind !== 'story');
  storyAudChanged();
  var vkf = $('#vidKindField');
  var showVk = pubKind === 'post' && !!pending && !pending.isImg;
  if (vkf) vkf.classList.toggle('hidden', !showVk);
  if (showVk) {
    var vr = $('#vidReel'), vn = $('#vidNormal'), vnote = $('#vidKindNote');
    if (vr) vr.classList.toggle('on', vidKind === 'reel');
    if (vn) vn.classList.toggle('on', vidKind === 'video');
    if (vnote) {
      var dur = pending.duration;
      var durTxt = (dur && isFinite(dur)) ? (' · ' + fmtClock(dur)) : '';
      vnote.textContent = tr(vidKind === 'reel' ? 'vidKindReelNote' : 'vidKindVideoNote') + durTxt;
    }
  }
  updateCapCount();
  var btn = $('#publishBtn'); if (!btn) return;
  btn.disabled = createBusy;
  btn.querySelector('.lbl').textContent = tr(createBusy ? 'createPublishing' : (pubKind === 'story' ? 'createPublishStory' : 'createPublish'));
}
function fmtClock(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  var m = Math.floor(sec / 60), s = sec % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}
function setVidKind(k) { vidKind = k === 'video' ? 'video' : 'reel'; renderCreateState(); }
function handleCreateFile(file) {
  if (!file) return;
  var isImg = String(file.type || '').indexOf('image/') === 0;
  var isVid = String(file.type || '').indexOf('video/') === 0;
  if (!isImg && !isVid) { toast(tr('errUnsupportedFile'), 'err'); return; }
  if (pending && pending.url) { try { URL.revokeObjectURL(pending.url); } catch (e) {} }
  pending = { file: file, url: URL.createObjectURL(file), isImg: isImg, duration: null };
  vidKind = 'reel';
  if (isVid) {
    // Read the real duration before uploading: Reels are 7s–3min; longer clips become regular videos (≤15min).
    try {
      var probe = document.createElement('video');
      probe.preload = 'metadata'; probe.muted = true;
      probe.onloadedmetadata = function () {
        if (pending && pending.file === file) {
          var d = probe.duration;
          if (d && isFinite(d)) { pending.duration = d; vidKind = (d >= 7 && d <= 180) ? 'reel' : 'video'; renderCreateState(); }
        }
        try { probe.removeAttribute('src'); } catch (e) {}
      };
      probe.src = pending.url;
    } catch (e) {}
  }
  renderCreateState();
}
/* ==========================================================================
   CONTENT MODERATION (reasons + appeal + review history)
   ========================================================================== */
function showModeration(d, onEdit) {
  d = d || {};
  var titleKey = d.decision === 'rejected' ? 'modTitleRejected' : (d.decision === 'needs_edit' ? 'modTitleEdit' : 'modTitleReview');
  $('#modTitle').textContent = tr(titleKey);
  $('#modSummary').textContent = tr('modSummary');
  var details = Array.isArray(d.reasons_detail) ? d.reasons_detail : [];
  var list = details.map(function (x) {
    if (!x) return '';
    var text = lang === 'en' ? (x.en || x.ar) : (x.ar || x.en);
    var adv = lang === 'en' ? (x.advice_en || x.advice_ar) : (x.advice_ar || x.advice_en);
    if (!text) return '';
    return '<li><b>' + esc(text) + '</b>' + (adv ? '<span>' + esc(tr('modAdviceLabel') + ' ' + adv) + '</span>' : '') + '</li>';
  }).join('');
  $('#modReasons').innerHTML = list || '<li><b>' + esc(tr('modSummary')) + '</b></li>';
  $('#modAdvice').textContent = '';
  var btn = $('#modAppealBtn');
  var canAppeal = !!(d.appealable && d.item_id);
  btn.style.display = canAppeal ? '' : 'none';
  btn.disabled = false;
  btn.onclick = function () {
    if (!d.item_id || btn.disabled) return;
    btn.disabled = true;
    api('/api/moderation/appeals', 'POST', { item_id: d.item_id, message: tr('modAppealMessage') })
      .then(function (r) { return jsonOf(r).then(function (j) { return { ok: r.ok, status: r.status, data: j || {} }; }); })
      .then(function (res) {
        if (res.ok) { btn.style.display = 'none'; $('#modNote').textContent = tr('modAppealSent'); toast(tr('modAppealSent'), 'ok'); }
        else if (res.status === 409) { btn.style.display = 'none'; $('#modNote').textContent = tr('modAppealPending'); toast(tr('modAppealPending'), 'ok'); }
        else { btn.disabled = false; toast(tr('modAppealFailed'), 'err'); }
      }).catch(function () { btn.disabled = false; toast(tr('modAppealFailed'), 'err'); });
  };
  $('#modNote').textContent = tr('modAppealNote');
  $('#modEditBtn').onclick = function () { if (typeof onEdit === 'function') setTimeout(onEdit, 80); };
  openOv('ov-mod');
}
function renderReviewLog(d) {
  var box = $('#reviewList'), sbox = $('#reviewSanctions');
  var items = (d && d.items) || [];
  if (!items.length) box.innerHTML = '<div class="empty"><div>' + esc(tr('modReviewEmpty')) + '</div></div>';
  else box.innerHTML = items.map(function (it) {
    var reasons = (it.reasons_detail || []).map(function (x) { return lang === 'en' ? (x.en || '') : (x.ar || ''); }).filter(Boolean);
    var html = '<div class="review-card" data-item="' + esc(it.id) + '">' +
      '<div class="rc-top"><span class="rc-badge s-' + esc(it.status) + '">' + esc(tr('modStatus_' + it.status)) + '</span>' +
      '<span class="rc-date">' + esc(String(it.created_at || '').slice(0, 10)) + '</span></div>' +
      (it.excerpt ? '<div class="rc-excerpt">' + esc(it.excerpt) + '</div>' : '') +
      (reasons.length ? '<ul>' + reasons.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('') + '</ul>' : '');
    if (it.review_note) html += '<div class="rc-appeal"><b>' + esc(tr('modReviewNoteLabel')) + '</b>' + esc(it.review_note) + '</div>';
    if (it.appeal) {
      html += '<div class="rc-appeal"><b>' + esc(tr('modAppealStatus_' + it.appeal.status)) + '</b>' +
        (it.appeal.resolution_note ? ' — ' + esc(it.appeal.resolution_note) : '') + '</div>';
    }
    if (it.can_appeal) html += '<button class="btn ghost" type="button" data-appeal-item="' + esc(it.id) + '">' + esc(tr('modAppealAction')) + '</button>';
    return html + '</div>';
  }).join('');
  var sanc = (d && d.sanctions) || [];
  if (!sanc.length) { sbox.innerHTML = ''; return; }
  sbox.innerHTML = '<h3>' + esc(tr('modSanctionsTitle')) + '</h3>' + sanc.map(function (s) {
    var state = s.lifted_at ? tr('sanction_lifted') : (s.expires_at && new Date(s.expires_at) <= new Date() ? tr('sanction_expired') : (s.is_active ? tr('sanction_active') : tr('sanction_expired')));
    return '<div class="review-card"><div class="rc-top"><span class="rc-badge">' + esc(tr('sanction_' + s.type)) + '</span>' +
      '<span class="rc-date">' + esc(state) + '</span></div>' +
      (s.reason ? '<div class="rc-excerpt">' + esc(s.reason) + '</div>' : '') +
      (s.expires_at ? '<div class="rc-appeal">' + esc(String(s.expires_at).slice(0, 16).replace('T', ' ')) + '</div>' : '') + '</div>';
  }).join('');
}
function openReviewLog() {
  openOv('ov-review');
  var box = $('#reviewList');
  box.innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('modReviewLoading')) + '</div>';
  $('#reviewSanctions').innerHTML = '';
  if (!token()) { box.innerHTML = '<div class="empty"><div>' + esc(tr('loginFirst')) + '</div></div>'; return; }
  api('/api/moderation/me').then(function (r) { return jsonOf(r).then(function (j) { return { ok: r.ok, data: j || {} }; }); })
    .then(function (res) { if (!res.ok) throw 0; renderReviewLog(res.data); })
    .catch(function () { box.innerHTML = '<div class="empty err"><div>' + esc(tr('errGeneric')) + '</div></div>'; });
}
document.addEventListener('click', function (e) {
  var b = e.target.closest('[data-appeal-item]');
  if (!b) return;
  var id = parseInt(b.getAttribute('data-appeal-item'), 10);
  if (!id) return;
  b.disabled = true;
  api('/api/moderation/appeals', 'POST', { item_id: id, message: tr('modAppealMessage') })
    .then(function (r) { return jsonOf(r).then(function (j) { return { ok: r.ok, status: r.status }; }); })
    .then(function (res) {
      if (res.ok) toast(tr('modAppealSent'), 'ok');
      else if (res.status === 409) toast(tr('modAppealPending'), 'ok');
      else toast(tr('modAppealFailed'), 'err');
      openReviewLog();
    }).catch(function () { b.disabled = false; toast(tr('modAppealFailed'), 'err'); });
});
function publishCreate() {
  if (createBusy || !token()) return;
  var cap = $('#capIn').value.trim();
  if (pubKind === 'story' && !pending) { toast(tr('createNeed'), 'err'); return; }
  if (pubKind === 'story' && $('#storyAud') && $('#storyAud').value === 'custom' && !AUD.ids.length) { toast(tr('audNeedOne'), 'err'); return; }
  if (!pending && !cap) { toast(tr('createNeed'), 'err'); return; }
  if (pubKind === 'post' && !pending && cap.length > 300) { toast(tr('textTooLong', { n: 300 }), 'err'); return; }
  if (pubKind === 'post' && pending && !pending.isImg) {
    var vd = pending.duration;
    if (vd && isFinite(vd)) {
      if (vidKind === 'reel' && (vd < 7 || vd > 180)) { toast(tr('reelDurInvalid'), 'err'); return; }
      if (vidKind === 'video' && vd > 900) { toast(tr('vidTooLong'), 'err'); return; }
    }
  }
  createBusy = true; renderCreateState();
  var req;
  if (pending) {
    var fd = new FormData();
    fd.append('media', pending.file);
    if (pubKind === 'post') { fd.append('caption', cap); fd.append('kind', pending.isImg ? 'photo' : vidKind); }
    else {
      var audSel = $('#storyAud');
      var audVal = audSel && audSel.value ? audSel.value : 'public';
      fd.append('audience', audVal);
      if (audVal === 'custom') fd.append('audience_ids', JSON.stringify(AUD.ids));
    }
    req = api(pubKind === 'story' ? '/api/stories' : '/api/posts', 'POST', fd, true);
  } else {
    req = api('/api/posts', 'POST', { caption: cap });
  }
  req.then(function (r) { return jsonOf(r).then(function (d) { return { ok: r.ok, data: d || {} }; }); }).then(function (res) {
    if (!res.ok) {
      createBusy = false; renderCreateState();
      var d = res.data || {};
      if (d.error === 'feature_restricted') { toast(tr('errFeatureRestricted'), 'err'); return; }
      if (d.error === 'text_too_long') { toast(tr('textTooLong', { n: 300 }), 'err'); return; }
      if (d.error === 'reel_duration_invalid') { toast(tr('reelDurInvalid'), 'err'); return; }
      if (d.error === 'video_too_long') { toast(tr('vidTooLong'), 'err'); return; }
      if (d.error && d.error.indexOf('moderation_') === 0) {
        showModeration(d, function () { try { $('#capIn').focus(); } catch (e) {} });
        return;
      }
      toast(tr('createError'), 'err'); return;
    }
    var wasStory = pubKind === 'story';
    createBusy = false;
    clearPending();
    $('#capIn').value = '';
    updateCapCount();
    if (wasStory) resetStoryAudience();
    closeOv('ov-create');
    if (res.data && res.data.pending_review) {
      if (wasStory) loadStories(); else loadProfile();
      toast(tr('modPendingToast'), 'ok');
      return;
    }
    if (wasStory) { loadStories(); toast(tr('createStorySuccess'), 'ok'); }
    else { loadPosts(); loadProfile(); go('home'); toast(tr('createSuccess'), 'ok'); }
  }).catch(function () {
    createBusy = false; renderCreateState(); toast(tr('createError'), 'err');
  });
}

/* ==========================================================================
   SHARE
   ========================================================================== */
function shareText() {
  var ctx = state.shareCtx || {};
  if (ctx.kind === 'post' && ctx.post) return tr('shareText') + ' ' + postUrl(ctx.post);
  if (ctx.kind === 'profile') return tr('shareText') + ' ' + (ME.u ? location.origin + '/?u=' + encodeURIComponent(ME.u) : location.origin);
  return tr('shareText') + ' ' + location.origin;
}
function openShare(ctx) {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  state.shareCtx = ctx || {};
  openSheet('shareSheet');
  $('#shList').innerHTML = '<div class="rows-loading"><span class="spin"></span>' + esc(tr('shareLoading')) + '</div>';
  loadDirectory();
  api('/api/search?q=').then(function (r) { return r.ok ? r.json() : []; }).then(function (us) {
    us = Array.isArray(us) ? us : [];
    us.forEach(function (u) { rememberUser(u); if (!USERS[u.username]) DIRECTORY.push(u); });
    var list = us.filter(function (u) { return u.username !== ME.u; });
    var el = $('#shList');
    if (!list.length) { el.innerHTML = '<div class="rows-loading">' + esc(tr('shareNoUsers')) + '</div>'; return; }
    el.innerHTML = list.slice(0, 30).map(function (u) {
      var x = USERS[u.username] || u;
      return '<button class="userpick" type="button" data-share-to="' + esc(x.id) + '" data-share-name="' + esc(x.username) + '" aria-label="' + esc(tr('shareSendTo', { u: x.username })) + '">' + avHTML(x) +
        '<span class="meta"><span class="mn">' + esc(x.display_name || x.username) + '</span><span class="mp">@' + esc(x.username) + '</span></span>' +
        '<span class="comm-go">' + IC.back + '</span></button>';
    }).join('');
  }).catch(function () { $('#shList').innerHTML = '<div class="rows-loading">' + esc(tr('errLoadGeneric')) + '</div>'; });
}
function openShareForPost(p) { openShare({ kind: 'post', post: p }); }
function openShareProfile() { openShare({ kind: 'profile' }); }
function shareExternal() {
  var url = location.origin + (state.shareCtx && state.shareCtx.kind === 'post' && state.shareCtx.post ? '/?post=' + encodeURIComponent(state.shareCtx.post.id) : '');
  if (navigator.share) { navigator.share({ title: 'SOCIA', text: shareText(), url: url }).catch(function () {}); return; }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(function () { toast(tr('shareCopied'), 'ok'); }, function () { toast(tr('copyFail'), 'err'); });
  } else toast(tr('copyFail'), 'err');
}
function sendShare(toId, name) {
  if (!toId) return;
  api('/api/messages', 'POST', { to_id: Number(toId), body: shareText() }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function () {
    closeSheet('shareSheet'); toast(tr('shareSent', { u: name || '' }), 'ok'); loadThreads();
  }).catch(function () { toast(tr('shareSendFail'), 'err'); });
}

/* ==========================================================================
   SETTINGS
   ========================================================================== */
function openSettings() { renderSettings(); openOv('ov-settings'); if (token()) loadProfile(); }
/* ---------- personal chat bubble palette (per account on this device; never affects the other side) ---------- */
var BUB_PALETTES = ['midnight', 'wine', 'ocean', 'graphite', 'rose'];
function bubStorageKey() { return 'socia_bub' + (ME && ME.u ? ':' + ME.u : ''); }
function currentBubblePalette() { try { return localStorage.getItem(bubStorageKey()) || 'wine'; } catch (e) { return 'wine'; } }
function applyBubblePalette(v) {
  if (!v || BUB_PALETTES.indexOf(v) < 0) document.documentElement.removeAttribute('data-bub');
  else document.documentElement.setAttribute('data-bub', v);
}
function loadBubblePalette() { applyBubblePalette(currentBubblePalette()); }
function setBubblePalette(v) {
  try { localStorage.setItem(bubStorageKey(), v); } catch (e) {}
  applyBubblePalette(v); renderSettings(); try { toast(tr('bubSaved'), 'ok'); } catch (e) {}
}
function renderSettings() {
  var bubNow = currentBubblePalette();
  applyBubblePalette(bubNow);
  $$('#bubPicks [data-bub-pick]').forEach(function (b) { var on = b.getAttribute('data-bub-pick') === bubNow; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
  var u = $('#setUsername'); if (u) u.textContent = ME.u ? '@' + ME.u : '';
  var sw = $('#swPrivate');
  if (sw) { sw.classList.toggle('on', !!ME.private); sw.setAttribute('aria-checked', String(!!ME.private)); }
  var la = $('#langAr'), le = $('#langEn');
  if (la) la.classList.toggle('on', lang === 'ar');
  if (le) le.classList.toggle('on', lang === 'en');
}
function togglePrivate() {
  if (!token()) { toast(tr('loginFirst'), 'err'); return; }
  var next = !ME.private;
  var sw = $('#swPrivate');
  ME.private = next; renderSettings();
  api('/api/me/settings', 'PATCH', { is_private: next }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (u) {
    if (u) ME.private = !!u.is_private;
    renderSettings(); renderProfileHeader(); toast(tr('setPrivacySaved'), 'ok');
  }).catch(function () {
    ME.private = !next; renderSettings(); toast(tr('setPrivacyError'), 'err');
  });
}

/* ==========================================================================
   RIGHT RAIL (desktop)
   ========================================================================== */
function renderRail() {
  var rp = $('#railProfile'), rs = $('#railSuggested'), rt = $('#railTags');
  if (!rp) return;
  if (!token()) { rp.innerHTML = ''; rs.innerHTML = ''; rt.innerHTML = ''; return; }
  rp.innerHTML =
    '<div class="rail-user">' + avHTML({ username: ME.u, display_name: ME.name, avatar_url: ME.avatar }) +
      '<span class="meta"><span class="nm">' + esc(ME.name || ME.u) + (ME.founder ? '<span class="vbadge" style="width:13px;height:13px">' + IC.verified + '</span>' : '') + '</span>' +
      '<span class="sb">@' + esc(ME.u) + (ME.stats ? ' · ' + fmt(ME.stats.followers) + ' ' + tr('profileFollowers') : '') + '</span></span>' +
      '<button class="btn icon" type="button" data-open="create" aria-label="' + esc(tr('navCreate')) + '">' + IC.plus + '</button></div>';
  var people = directoryList().filter(function (u) { return u.username !== ME.u && !state.following[u.username] && !state.requested[u.username]; }).slice(0, 4);
  rs.innerHTML = people.length
    ? '<div class="rail-title"><span>' + IC.sparkle + tr('railPeople') + '</span></div>' + people.map(function (u) {
        var x = USERS[u.username] || u;
        var xf = !!state.following[x.username], xr = !xf && !!state.requested[x.username];
        return '<div class="rail-user">' + avHTML(x) + '<span class="meta"><span class="nm">' + esc(x.username) + '</span><span class="sb">' + esc(x.display_name || '') + '</span></span>' +
          '<button class="followbtn' + (xf ? ' ing' : (xr ? ' req' : '')) + '" type="button" data-follow="' + esc(x.username) + '" data-uid="' + esc(x.id || '') + '">' + esc(tr(xf ? 'following' : (xr ? 'followRequested' : 'follow'))) + '</button></div>';
      }).join('')
    : '';
  var tags = collectTags().slice(0, 7);
  rt.innerHTML = tags.length
    ? '<div class="rail-title"><span>' + IC.heart + tr('railTopics') + '</span></div><div class="rail-tags">' + tags.map(function (x) {
        return '<button class="rail-tag" type="button" data-tag="' + esc(x.tag) + '"><i>#</i>' + esc(x.tag) + '</button>';
      }).join('') + '</div>'
    : '';
}

/* ==========================================================================
   GLOBAL EVENT WIRING
   ========================================================================== */
function wireAuth() {
  $('#wStart').addEventListener('click', function () { setAuthView('auth'); setAuthMode(true); setTimeout(function () { try { $('#liUser').focus(); } catch (e) {} }, 150); });
  $('#wLogin').addEventListener('click', function () { setAuthView('auth'); setAuthMode(false); setTimeout(function () { try { $('#liUser').focus(); } catch (e) {} }, 150); });
  $('#authBack').addEventListener('click', function () { setAuthView('welcome'); });
  $('#tabLogin').addEventListener('click', function () { setAuthMode(false); });
  $('#tabSignup').addEventListener('click', function () { setAuthMode(true); });
  $('#liSwitch').addEventListener('click', function () { setAuthMode(!signup); });
  $('#authForm').addEventListener('submit', function (e) { e.preventDefault(); submitAuth(); });
  $('#passPeek').addEventListener('click', function () { passVisible = !passVisible; syncPassPeek(); });
  // language toggles are handled once by the delegated document click handler (data-lang-toggle)
}
function wireApp() {
  hydrateIcons();
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!(t && t.closest)) return;
    var trBtn = t.closest('[data-tr]');
    if (trBtn) { onTrClick(trBtn.getAttribute('data-tr')); return; }
    var langT = t.closest('[data-lang-toggle]'); if (langT) { toggleLang(); return; }
    var open = t.closest('[data-open]');
    if (open) {
      var name = open.getAttribute('data-open');
      if (name === 'create') openCreate(false);
      else if (name === 'notifs') openNotifs();
      else if (name === 'msgs') openMsgs();
      else if (name === 'settings') openSettings();
      return;
    }
    var closeBtn = t.closest('[data-close]');
    if (closeBtn) {
      var ov = closeBtn.closest('.overlay');
      if (ov) {
        if (ov.id === 'storyView') closeStory();
        else if (ov.id === 'ov-cam') closeCam();
        else ov.classList.remove('on');
      }
      return;
    }
    var sheetClose = t.closest('[data-sheet-close]');
    if (sheetClose) { var sw = sheetClose.closest('.sheetwrap'); if (sw) sw.classList.remove('on'); return; }
    var allAcc = t.closest('[data-f-all-accounts]');
    if (allAcc) { state.exploreFilter = 'accounts'; $('#searchIn').value = ''; go('explore'); return; }
    var fchip = t.closest('#exploreChips [data-f]');
    if (fchip) { state.exploreFilter = fchip.getAttribute('data-f'); if (state.cur !== 'explore') go('explore'); else renderExplore(); return; }
    var nf = t.closest('#notifFilters [data-nf]');
    if (nf) { state.notifFilter = nf.getAttribute('data-nf'); renderNotifs(); return; }
    var ctab = t.closest('[data-ctab]');
    if (ctab) { state.commTab = ctab.getAttribute('data-ctab'); renderCommunities(); return; }
    var ctabGo = t.closest('[data-ctab-go]');
    if (ctabGo) { state.commTab = ctabGo.getAttribute('data-ctab-go'); renderCommunities(); return; }
    var tagEl = t.closest('[data-tag]');
    if (tagEl) { openTag(tagEl.getAttribute('data-tag')); return; }
    var follow = t.closest('[data-follow]');
    if (follow) { e.preventDefault(); toggleFollow(follow.getAttribute('data-follow'), follow.getAttribute('data-uid')); return; }
    var chatUser = t.closest('[data-chat-user]');
    if (chatUser) { openChatWith(chatUser.getAttribute('data-chat-user'), chatUser.getAttribute('data-uid')); return; }
    var shareTo = t.closest('[data-share-to]');
    if (shareTo) { sendShare(shareTo.getAttribute('data-share-to'), shareTo.getAttribute('data-share-name')); return; }
    var emptyAct = t.closest('[data-empty-act]');
    if (emptyAct) {
      var act = emptyAct.getAttribute('data-empty-act');
      if (act === 'retry-feed') { state.postsError = false; state.hasPosts = false; renderFeed(); loadPosts(); }
      else if (act === 'retry-notifs') { notifError = false; var nl = $('#notifList'); if (nl) nl.dataset.loaded = ''; renderNotifs(); loadNotifications(); }
      else if (act === 'new-msg') openUserPicker();
      return;
    }
    var goEl = t.closest('[data-go]');
    if (goEl) { go(goEl.getAttribute('data-go')); return; }
    var storyAdd = t.closest('[data-story-add]');
    if (storyAdd) { openCreate(true); return; }
    var storyEl = t.closest('[data-story]');
    if (storyEl) { openStory(+storyEl.getAttribute('data-story')); return; }
    var threadEl = t.closest('[data-thread]');
    if (threadEl) {
      var th = THREADS[+threadEl.getAttribute('data-thread')];
      if (th) openChatWith(th.u, th.uid);
      return;
    }
    var postEl = t.closest('.post[data-pid]');
    if (postEl) {
      var pid = postEl.getAttribute('data-pid');
      var ab = t.closest('[data-act]');
      if (!ab) return;
      var actName = ab.getAttribute('data-act');
      var p = findPost(pid);
      if (actName === 'like') { toggleLike(pid); }
      else if (actName === 'save') { toggleSave(pid); }
      else if (actName === 'comment') { openComments(pid); }
      else if (actName === 'share') { if (p) openShareForPost(p); }
      else if (actName === 'menu') { openPostMenu(p); }
      else if (actName === 'profile') { $('.ptabs [data-ptab="posts"]').click(); }
      else if (actName === 'mute') {
        var v0 = postEl.querySelector('video');
        if (v0) { v0.muted = !v0.muted; ab.innerHTML = v0.muted ? IC.mute : IC.vol; }
      } else if (actName === 'media') {
        var v = postEl.querySelector('video');
        if (v) {
          var now = Date.now();
          if (now - (postEl._tap || 0) < 320) {
            if (!state.liked[pid]) toggleLike(pid);
            burst(postEl);
          } else { v.muted = !v.muted; var mb = postEl.querySelector('[data-act="mute"]'); if (mb) mb.innerHTML = v.muted ? IC.mute : IC.vol; if (v.paused) { var pr = v.play(); if (pr && pr.catch) pr.catch(function () {}); } else { try { v.pause(); } catch (er) {} } }
          postEl._tap = now;
        }
      }
      return;
    }
    var reelEl = t.closest('.reel[data-rid]');
    if (reelEl) {
      var rid = reelEl.getAttribute('data-rid');
      var rp = findPost(rid);
      var rb = t.closest('[data-ract]');
      if (rb) {
        var ra = rb.getAttribute('data-ract');
        if (ra === 'like') toggleLike(rid);
        else if (ra === 'comment') openComments(rid);
        else if (ra === 'share') { if (rp) openShareForPost(rp); }
        else if (ra === 'save') toggleSave(rid);
        return;
      }
      if (t.closest('[data-follow]') || t.closest('.ruser .followbtn')) return;
      var rv = reelEl.querySelector('video');
      var rnow = Date.now();
      if (rnow - (reelEl._tap || 0) < 320) {
        if (!state.liked[rid]) toggleLike(rid);
        burst(reelEl);
      } else if (rv) { if (rv.paused) { var rpr = rv.play(); if (rpr && rpr.catch) rpr.catch(function () {}); } else { try { rv.pause(); } catch (er2) {} } }
      reelEl._tap = rnow;
      return;
    }
    var cell = t.closest('.cell[data-post]');
    if (cell) { openFeedPost(cell.getAttribute('data-post')); return; }
  });

  // forms / direct controls
  var searchT = null;
  $('#searchIn').addEventListener('input', function () {
    if (state.exploreFilter === 'accounts' && this.value.trim()) state.exploreFilter = 'all';
    if (state.exploreFilter === 'posts' && this.value.trim() && !/^#/.test(this.value.trim())) { /* keep posts */ }
    clearTimeout(searchT); searchT = setTimeout(function () { renderExplore(); }, 110);
  });
  $('#msgSearch').addEventListener('input', function () { renderThreads(this.value); });
  $('#userSearch').addEventListener('input', function () { renderUserPicker(this.value); });
  $('#newMsg').addEventListener('click', openUserPicker);
  $('#chatSend').addEventListener('click', sendChat);
  $('#chatIn').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sendChat(); } });
  $('#callBtn').addEventListener('click', openCam);
  $('#callEnd').addEventListener('click', closeCam);
  $('#reelMute').addEventListener('click', toggleReelMute);
  var reelTick = false;
  $('#reelswrap').addEventListener('scroll', function () {
    if (reelTick) return; reelTick = true;
    var wrap = this;
    requestAnimationFrame(function () {
      reelTick = false;
      if (!wrap.clientHeight) return;
      var i = Math.round(wrap.scrollTop / wrap.clientHeight);
      if (i !== state.activeReel) setActiveReel(i);
    });
  }, { passive: true });

  // profile
  $$('.ptabs [data-ptab]').forEach(function (b) {
    b.addEventListener('click', function () {
      state.ptab = b.getAttribute('data-ptab');
      $$('.ptabs [data-ptab]').forEach(function (x) { x.classList.toggle('on', x === b); });
      state.colActive = null; state.colItems = null;
      if (state.ptab === 'saved') loadCollections();
      renderProfGrid();
    });
  });
  $('#editProf').addEventListener('click', openEditProfile);
  $('#shareProf').addEventListener('click', openShareProfile);
  $('#profAv').addEventListener('click', pickAvatar);
  $('#profMenu').addEventListener('click', function () {
    renderMenu([
      { key: 'settings', ic: 'settings', label: tr('profileMenuSettings'), fn: openSettings },
      { key: 'edit', ic: 'edit', label: tr('profileEdit'), fn: openEditProfile },
      { key: 'avatar', ic: 'user', label: tr('profileMenuAvatar'), fn: pickAvatar },
      { key: 'share', ic: 'share', label: tr('menuShareProfile'), fn: openShareProfile },
      { key: 'archive', ic: 'story', label: tr('archiveTitle'), fn: openArchive },
      { sep: true },
      { key: 'logout', ic: 'logout', label: tr('profileMenuLogout'), danger: true, fn: askLogout }
    ]);
  });
  $('#saveProf').addEventListener('click', saveProfile);
  $('#edPhoto').addEventListener('click', pickAvatar);
  $('#edName').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); $('#edBio').focus(); } });

  // settings
  $('#setEditProfile').addEventListener('click', openEditProfile);
  $('#setChangePhoto').addEventListener('click', pickAvatar);
  var cs = $('#setCover'); if (cs) cs.addEventListener('click', pickCover);
  var ss = $('#setSessions'); if (ss) ss.addEventListener('click', openSessions);
  var se = $('#setExport'); if (se) se.addEventListener('click', downloadMyData);
  var sl = $('#sessList'); if (sl) sl.addEventListener('click', function (e) { var b = e.target.closest('[data-sessrevoke]'); if (b) revokeSession(b.getAttribute('data-sessrevoke')); });
  var so = $('#sessRevokeOthers'); if (so) so.addEventListener('click', revokeOtherSessions);
  var cc = $('#colChips'); if (cc) cc.addEventListener('click', function (e) { var b = e.target.closest('[data-col]'); if (b) openCollection(b.getAttribute('data-col')); });
  var cp = $('#colPickList'); if (cp) cp.addEventListener('click', function (e) { var b = e.target.closest('[data-coladd]'); if (b) addToCollection(b.getAttribute('data-coladd')); });
  var cb = $('#colCreateBtn'); if (cb) cb.addEventListener('click', createCollection);
  var scf = $('#setCloseFriends'); if (scf) scf.addEventListener('click', openCloseFriends);
  var cfi = $('#cfSearch'); if (cfi) cfi.addEventListener('input', cfSearch);
  var cfs = $('#cfSelected'); if (cfs) cfs.addEventListener('click', function (e) { var b = e.target.closest('[data-cfremove]'); if (b) cfRemove(b.getAttribute('data-cfremove')); });
  var cfr = $('#cfResults'); if (cfr) cfr.addEventListener('click', function (e) {
    var b = e.target.closest('[data-cfadd]');
    if (b) cfAdd(b.getAttribute('data-cfadd'), b.getAttribute('data-username'), b.getAttribute('data-name'));
  });
  var sau = $('#storyAud'); if (sau) sau.addEventListener('change', storyAudChanged);
  var aui = $('#audSearch'); if (aui) aui.addEventListener('input', audSearch);
  var aus = $('#audSelected'); if (aus) aus.addEventListener('click', function (e) { var b = e.target.closest('[data-audremove]'); if (b) audRemove(b.getAttribute('data-audremove')); });
  var aur = $('#audResults'); if (aur) aur.addEventListener('click', function (e) {
    var b = e.target.closest('[data-audadd]');
    if (b) audAdd(b.getAttribute('data-audadd'), b.getAttribute('data-username'), b.getAttribute('data-name'));
  });
  var arl = $('#archiveList'); if (arl) arl.addEventListener('click', function (e) {
    var b = e.target.closest('[data-reshare]'); if (b) reshareStory(b.getAttribute('data-reshare'), b);
  });
  $('#swPrivate').addEventListener('click', togglePrivate);
  $('#setLogout').addEventListener('click', askLogout);
  var sb = $('#setBlocked'); if (sb) sb.addEventListener('click', function () { closeOv('ov-settings'); openBlocked(); });
  var sp = $('#setPassword'); if (sp) sp.addEventListener('click', function () {
    closeOv('ov-settings'); $('#passCur').value = ''; $('#passNew').value = ''; openOv('ov-pass');
  });
  var pb = $('#passSave');
  if (pb) pb.addEventListener('click', function () {
    var cur = $('#passCur').value, nw = $('#passNew').value;
    if (nw.length < 8) { toast(tr('passShort'), 'err'); return; }
    if (!cur || pb.disabled) return;
    pb.disabled = true;
    api('/api/me/password', 'PATCH', { current_password: cur, new_password: nw })
      .then(function (r) { return jsonOf(r).then(function (j) { return { ok: r.ok, status: r.status, data: j || {} }; }); })
      .then(function (res) {
        if (!res.ok) { toast(res.data.error === 'invalid_password' ? tr('passWrong') : (res.data.error === 'invalid password' ? tr('passShort') : tr('passError')), 'err'); return; }
        if (res.data.token) store('socia_token', res.data.token);
        closeOv('ov-pass'); toast(tr('passSaved'), 'ok');
      }).catch(function () { toast(tr('passError'), 'err'); }).then(function () { pb.disabled = false; });
  });
  var sd = $('#setDelete'); if (sd) sd.addEventListener('click', function () {
    closeOv('ov-settings'); $('#delPass').value = ''; openOv('ov-delete');
  });
  var dd = $('#delDo');
  if (dd) dd.addEventListener('click', function () {
    var pw = $('#delPass').value; if (!pw || dd.disabled) return;
    dd.disabled = true;
    api('/api/me', 'DELETE', { password: pw })
      .then(function (r) { return jsonOf(r).then(function (j) { return { ok: r.ok, status: r.status, data: j || {} }; }); })
      .then(function (res) {
        if (!res.ok) { toast(res.data.error === 'invalid_password' ? tr('deleteAccountWrong') : tr('deleteAccountError'), 'err'); return; }
        toast(tr('deleteAccountDone'), 'ok');
        closeOv('ov-delete');
        unstore('socia_token'); unstore('socia_user'); ME = null;
        setTimeout(function () { location.reload(); }, 600);
      }).catch(function () { toast(tr('deleteAccountError'), 'err'); }).then(function () { dd.disabled = false; });
  });
  $('#langAr').addEventListener('click', function () { setLang('ar'); });
  $('#langEn').addEventListener('click', function () { setLang('en'); });

  // comments
  $('#cmtSend').addEventListener('click', sendComment);
  $('#cmtIn').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sendComment(); } });

  // caption edit
  $('#captionSave').addEventListener('click', saveCaption);

  // share
  $('#shOut').addEventListener('click', shareExternal);

  // story viewer
  $('#sClose').addEventListener('click', closeStory);
  $('#sNext').addEventListener('click', function () { nextStory(1); });
  $('#sPrev').addEventListener('click', function () { nextStory(-1); });
  $('#sSend').addEventListener('click', sendStoryReply);
  $('#sReplyIn').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); sendStoryReply(); } });
  $('#sReplyIn').addEventListener('focus', function () { clearInterval(storyInt); clearTimeout(storyTimer); });
  $('#sReplyIn').addEventListener('blur', function () {
    if ($('#storyView').classList.contains('on')) {
      var st = STORIES[state.storyPos]; if (!st) return;
      storyStart = Date.now();
      var v = isVidStory(st) ? $('#storyMedia') : null;
      var pr = v ? v.play() : null; if (pr && pr.catch) pr.catch(function () {});
      startStoryProgress(v);
    }
  });

  // create
  $('#dropBtn').addEventListener('click', function () { $('#fileIn').click(); });
  $('#changeFile').addEventListener('click', function () { $('#fileIn').click(); });
  $('#removeFile').addEventListener('click', clearPending);
  $('#fileIn').addEventListener('change', function () { handleCreateFile(this.files && this.files[0]); });
  $('#kindPost').addEventListener('click', function () { setPubKind('post'); });
  $('#kindStory').addEventListener('click', function () { setPubKind('story'); });
  $('#publishBtn').addEventListener('click', publishCreate);
  var capInEl = $('#capIn'); if (capInEl) capInEl.addEventListener('input', updateCapCount);
  var vrEl = $('#vidReel'), vnEl = $('#vidNormal');
  if (vrEl) vrEl.addEventListener('click', function () { setVidKind('reel'); });
  if (vnEl) vnEl.addEventListener('click', function () { setVidKind('video'); });

  // keyboard: Escape closes topmost layer
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var openSheets = $$('.sheetwrap.on');
    if (openSheets.length) { openSheets[openSheets.length - 1].classList.remove('on'); return; }
    if ($('#storyView').classList.contains('on')) { closeStory(); return; }
    if ($('#ov-cam').classList.contains('on')) { closeCam(); return; }
    var ovs = $$('.overlay.on');
    if (ovs.length) ovs[ovs.length - 1].classList.remove('on');
  });

  // topbar scrolled state (home) — rAF-throttled, element cached
  var topbarEl = null, topbarTick = false;
  window.addEventListener('scroll', function () {
    if (topbarTick) return; topbarTick = true;
    requestAnimationFrame(function () {
      topbarTick = false;
      if (!topbarEl) topbarEl = $('#scr-home .topbar');
      if (topbarEl) topbarEl.classList.toggle('scrolled', window.scrollY > 6);
    });
  }, { passive: true });
  // pause media when the app is backgrounded (battery / CPU) and resume the visible surface on return
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { $$('#feed video, #reelswrap video').forEach(function (v) { try { v.pause(); } catch (e) {} }); }
    else if (state.cur === 'reels') setActiveReel(state.activeReel);
    else if (state.cur === 'home') observeFeedVideos();
  });
}

/* ==========================================================================
   BOOT
   ========================================================================== */
function hideSplash() { var sp = $('#splash'); if (sp) sp.classList.add('done'); }
function boot() {
  // one-time migration from legacy WISAL storage keys (keeps existing sessions signed in)
  try {
    var wt = store('wisal_token'), wu = store('wisal_user');
    if (wt && !store('socia_token')) { store('socia_token', wt); unstore('wisal_token'); }
    if (wu && !store('socia_user')) { store('socia_user', wu); unstore('wisal_user'); }
  } catch (e) {}

  hydrateIcons();
  applyLang();
  wireAuth();
  wireApp();
  setAuthMode(false);
  syncPassPeek();
  renderProfileHeader();
  // Translation controls only matter for a signed-in user: enterApp() calls loadTrCfg() after login.

  schedIdle(function () {
    fetch('/api/search?q=').then(function (r) { return r.ok ? r.json() : []; }).then(function (us) {
      (Array.isArray(us) ? us : []).forEach(function (u) { rememberUser(u); DIRECTORY.push(u); renderRail(); });
    }).catch(function () {});
  }, 1800);

  wireExtras();
  registerServiceWorker();
  var tok = token(), uname = store('socia_user');
  if (!tok || !uname) { hideSplash(); return; }
  fetch('/api/me', { headers: { Authorization: 'Bearer ' + tok } })
    .then(function (r) { if (!r.ok) throw 0; return r.json(); })
    .then(function (me) {
      ME = { id: me.id, u: me.username, name: me.display_name || me.username, founder: !!me.is_founder, private: !!me.is_private, avatar: me.avatar_url || null, bio: me.bio || '' };
      rememberUser(me); store('socia_user', me.username);
      hideSplash();
      enterApp();
      loadPosts();
      loadStories();
      var qp = new URLSearchParams(location.search).get('post');
      if (qp) setTimeout(function () { openFeedPost(qp); }, 400);
    })
    .catch(function () { unstore('socia_token'); unstore('socia_user'); hideSplash(); });

  setTimeout(hideSplash, 2600);
}
/* Register the service worker for every visitor (signed in or not) so SOCIA is installable from the welcome
   screen too. When a new deployment activates an updated worker, controlled pages reload once to pick it up. */
function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!(location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) return;
  var hadController = !!navigator.serviceWorker.controller, reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (hadController && !reloaded) { reloaded = true; location.reload(); }
  });
  window.addEventListener('load', function () {
    navigator.serviceWorker.register('/sw.js').then(function (reg) {
      try { reg.update(); } catch (e) {}
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) { try { reg.update(); } catch (e) {} }
      });
    }).catch(function () {});
  });
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

})();
