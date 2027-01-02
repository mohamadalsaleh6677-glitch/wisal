/* SOCIA ADMIN — client. Talks only to /api/admin/* with a separate admin session token. */
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var esc = function (v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); };
  var fmt = function (n) { return Number(n || 0).toLocaleString(document.documentElement.lang === 'ar' ? 'ar-EG' : 'en-US'); };
  var dt = function (s) { if (!s) return '—'; try { return new Date(s).toLocaleString(document.documentElement.lang === 'ar' ? 'ar' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }); } catch (e) { return String(s); } };

  var I18N = window.SOCIA_ADMIN_I18N || { ar: {}, en: {} };
  var lang = (function () { try { return localStorage.getItem('socia_admin_lang') === 'en' ? 'en' : 'ar'; } catch (e) { return 'ar'; } })();
  var t = function (k) { return (I18N[lang] && I18N[lang][k]) || I18N.ar[k] || k; };

  var token = null, ME = null, ALL_PERMS = [], ROLE_PERMS = {}, ROLES = [];
  var cur = 'dashboard', contentTab = 'posts', pages = { users: 0, content: 0, audit: 0 }, sysTimer = null;
  try { token = sessionStorage.getItem('socia_admin_token'); } catch (e) {}
  var can = function (p) { return ME && (ME.role === 'owner' || (ME.permissions || []).indexOf(p) >= 0); };

  function toast(msg, err) {
    var el = $('#toast'); el.querySelector('span').textContent = msg; el.classList.toggle('err', !!err); el.classList.add('on');
    clearTimeout(toast._t); toast._t = setTimeout(function () { el.classList.remove('on'); }, 2400);
  }
  function api(path, method, body) {
    var headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    var opts = { method: method || 'GET', headers: headers };
    if (body !== undefined && body !== null) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch('/api/admin' + path, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        if (r.status === 401 && path.indexOf('/auth/login') !== 0 && path.indexOf('/auth/2fa') !== 0 && path !== '/auth/2fa') { doLogout(true); }
        if (!r.ok) { var e = new Error((d && d.error) || ('http_' + r.status)); e.status = r.status; e.code = d && d.error; throw e; }
        return d;
      });
    });
  }
  function apiErr(e) {
    var map = { invalid_credentials: t('errLogin'), invalid_code: t('errCode'), account_locked: t('errLocked'), account_disabled: t('errDisabled'), forbidden: t('errForbidden'), username_taken: t('usernameTaken'), weak_password: t('weakPassword'), invalid_username: t('invalidUsername'), protected_account: t('protectedAccount'), cannot_modify_owner: t('adminGuardOwner'), cannot_delete_owner: t('adminGuardOwner') };
    toast(map[e && e.code] || t('errGeneric'), true);
  }

  /* ---------------- language ---------------- */
  function applyLang() {
    var html = document.documentElement; html.lang = lang; html.dir = lang === 'ar' ? 'rtl' : 'ltr';
    $$('[data-i18n]').forEach(function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
    $$('[data-i18n-ph]').forEach(function (el) { el.setAttribute('placeholder', t(el.getAttribute('data-i18n-ph'))); });
    $('#langLbl').textContent = lang === 'ar' ? 'EN' : 'ع';
    $('#loginLang').textContent = lang === 'ar' ? 'English' : 'العربية';
    if (ME) { renderNav(); renderSectionTitle(); load(cur); }
  }
  function toggleLang() { lang = lang === 'ar' ? 'en' : 'ar'; try { localStorage.setItem('socia_admin_lang', lang); } catch (e) {} applyLang(); }
  $('#langBtn').addEventListener('click', toggleLang);
  $('#loginLang').addEventListener('click', toggleLang);
  $('#toSite').addEventListener('click', function () { location.href = '/'; });

  /* ---------------- login ---------------- */
  function loginErr(msg) { var el = $('#loginErr'); el.textContent = msg; el.classList.toggle('hidden', !msg); }
  var challenge = null;
  $('#step1').addEventListener('submit', function (e) {
    e.preventDefault(); loginErr('');
    var btn = $('#adLoginBtn'); btn.disabled = true;
    fetch('/api/admin/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: $('#adUser').value.trim(), password: $('#adPass').value }) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); })
      .then(function (res) {
        btn.disabled = false;
        if (!res.ok) {
          if (res.status === 429 || res.status === 423) return loginErr(t('errLocked'));
          if (res.d.error === 'account_disabled') return loginErr(t('errDisabled'));
          return loginErr(t('errLogin'));
        }
        if (res.d.twofa) { challenge = res.d.challenge; $('#step1').classList.add('hidden'); $('#step2').classList.remove('hidden'); $('#adPass').value = ''; $('#adCode').focus(); return; }
        enter(res.d.token, res.d.admin);
      })
      .catch(function () { btn.disabled = false; loginErr(t('errNetwork')); });
  });
  $('#step2').addEventListener('submit', function (e) {
    e.preventDefault(); loginErr('');
    var btn = $('#ad2faBtn'); btn.disabled = true;
    fetch('/api/admin/auth/2fa', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge: challenge, code: $('#adCode').value.trim() }) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, status: r.status, d: d }; }); })
      .then(function (res) {
        btn.disabled = false;
        if (!res.ok) return loginErr(res.d.error === 'invalid_code' ? t('errCode') : t('errLogin'));
        enter(res.d.token, res.d.admin);
      })
      .catch(function () { btn.disabled = false; loginErr(t('errNetwork')); });
  });
  $('#backBtn').addEventListener('click', function () { challenge = null; $('#step2').classList.add('hidden'); $('#step1').classList.remove('hidden'); loginErr(''); });
  function enter(tok, admin) {
    token = tok; ME = admin; try { sessionStorage.setItem('socia_admin_token', tok); } catch (e) {}
    $('#adCode').value = ''; $('#login').classList.add('hidden'); $('#shell').classList.remove('hidden');
    ALL_PERMS = (ME.permissions || []).slice();
    $('#adName').textContent = ME.display_name || ME.username;
    refreshWho();
    $('#adAv').textContent = (ME.username || 'S').slice(0, 1).toUpperCase();
    renderNav(); go(can('dashboard.view') ? 'dashboard' : firstAllowed());
  }
  function refreshWho() { $('#adRole').textContent = t('role_' + ME.role) + (ME.totp_enabled ? ' · 2FA ✓' : ''); }
  function firstAllowed() { var n = NAV.filter(navAllowed)[0]; return n ? n.id : 'dashboard'; }
  function doLogout(silent) {
    if (token) fetch('/api/admin/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }).catch(function () {});
    token = null; ME = null; try { sessionStorage.removeItem('socia_admin_token'); } catch (e) {}
    $('#shell').classList.add('hidden'); $('#login').classList.remove('hidden'); $('#step1').classList.remove('hidden'); $('#step2').classList.add('hidden');
    if (!silent) loginErr('');
  }
  $('#logoutBtn').addEventListener('click', function () { doLogout(); });

  /* ---------------- navigation ---------------- */
  var ICO = {
    dashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="3" width="7" height="9" rx="2"/><rect x="14" y="3" width="7" height="5" rx="2"/><rect x="14" y="12" width="7" height="9" rx="2"/><rect x="3" y="16" width="7" height="5" rx="2"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.2 2.7-5.5 6-5.5s6 2.3 6 5.5"/><path d="M16 5.2a3 3 0 010 5.6M18 20c0-2.3-.7-4-1.8-5"/></svg>',
    content: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 10h18M8 4v16"/></svg>',
    reports: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M5 21V4h9l-1.2 3H19l-1.5 4L19 15h-9l-1-3H5"/></svg>',
    communities: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3.5 9h17M3.5 15h17M12 3c-3 3-3 15 0 18M12 3c3 3 3 15 0 18"/></svg>',
    admins: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3z"/><circle cx="12" cy="10.5" r="2"/><path d="M8.5 16c.7-1.3 2-2 3.5-2s2.8.7 3.5 2"/></svg>',
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1-1.6 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.6-1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1z"/></svg>',
    audit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M7 3h10a2 2 0 012 2v16l-3-2-3 2-3-2-3 2V5a2 2 0 012-2z"/><path d="M9 8h6M9 12h6M9 16h4"/></svg>',
    economy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="3" y="6" width="18" height="13" rx="3"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1.2" fill="currentColor" stroke="none"/></svg>'
,
    system: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M3 12h4l2-7 4 14 2-7h6"/></svg>'
    ,moderation: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3z"/><path d="M9 11l2 2 4-4"/></svg>'
    ,b2: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18a4 4 0 01-.6-7.95A5.5 5.5 0 0117.2 9 4.5 4.5 0 0117 18H7z"/><path d="M12 12v5M9.8 14.2L12 12l2.2 2.2"/></svg>'
  };
  var NAV = [
    { id: 'dashboard', perm: 'dashboard.view', key: 'navDashboard' }, { id: 'system', perm: 'dashboard.view', key: 'navSystem' }, { id: 'users', perm: 'users.view', key: 'navUsers' },
    { id: 'content', perm: 'content.view', key: 'navContent' }, { id: 'moderation', perm: 'content.view', key: 'navModeration' }, { id: 'reports', perm: 'reports.view', key: 'navReports' },
    { id: 'communities', perm: 'communities.view', key: 'navCommunities' }, { id: 'admins', perm: 'admins.view', key: 'navAdmins' },
    { id: 'settings', perm: 'settings.view', key: 'navSettings' }, { id: 'b2', perm: 'settings.view', key: 'navB2', ownerOnly: true }, { id: 'audit', perm: 'audit.view', key: 'navAudit' },
    { id: 'economy', perm: 'economy.view', key: 'navEconomy', gold: true }
  ];
  function navAllowed(n) { return !!n && can(n.perm) && (!n.ownerOnly || (ME && ME.role === 'owner')); }
  function renderNav() {
    $('#nav').innerHTML = NAV.filter(navAllowed).map(function (n) {
      return '<button class="navbtn' + (cur === n.id ? ' on' : '') + '" type="button" data-sec="' + n.id + '">' + ICO[n.id] + '<span' + (n.gold ? ' class="gold"' : '') + '>' + esc(t(n.key)) + '</span></button>';
    }).join('');
  }
  function renderSectionTitle() { var n = NAV.filter(function (x) { return x.id === cur; })[0]; $('#secTitle').textContent = n ? t(n.key) : 'SOCIA ADMIN'; }
  function go(sec) {
    var def = NAV.filter(function (x) { return x.id === sec; })[0];
    if (!def || !navAllowed(def)) sec = firstAllowed();
    cur = sec; renderNav(); renderSectionTitle();
    if (sec !== 'system' && sysTimer) { clearInterval(sysTimer); sysTimer = null; }
    $$('.sec').forEach(function (s) { s.classList.toggle('on', s.id === 'sec-' + sec); });
    closeSide(); load(sec);
  }
  $('#nav').addEventListener('click', function (e) { var b = e.target.closest('[data-sec]'); if (b) go(b.getAttribute('data-sec')); });
  function closeSide() { $('#side').classList.remove('open'); $('#scrim').classList.remove('on'); }
  $('#menuBtn').addEventListener('click', function () { $('#side').classList.add('open'); $('#scrim').classList.add('on'); });
  $('#scrim').addEventListener('click', closeSide);

  /* ---------------- confirm modal ---------------- */
  var confirmCb = null;
  function askConfirm(opts) {
    return new Promise(function (resolve) {
      $('#confirmTitle').textContent = opts.title || t('confirmTitleDefault');
      $('#confirmText').textContent = opts.text || '';
      $('#confirmOk').textContent = opts.ok || t('confirm'); $('#confirmOk').className = 'btn ' + (opts.danger === false ? 'primary' : 'danger');
      $('#confirmReasonWrap').classList.toggle('hidden', !opts.reason);
      $('#confirmReason').value = '';
      $('#confirmModal').classList.add('on');
      confirmCb = function (ok) { $('#confirmModal').classList.remove('on'); confirmCb = null; resolve(ok ? { reason: $('#confirmReason').value.trim() } : null); };
    });
  }
  $('#confirmOk').addEventListener('click', function () { if (confirmCb) confirmCb(true); });
  $('#confirmCancel').addEventListener('click', function () { if (confirmCb) confirmCb(false); });
  $('#confirmModal').addEventListener('click', function (e) { if (e.target === this && confirmCb) confirmCb(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { if (confirmCb) confirmCb(false); $$('.modal.on').forEach(function (m) { m.classList.remove('on'); }); closeSide(); }
  });

  /* ---------------- loaders ---------------- */
  function load(sec) {
    if (sec === 'dashboard') loadDashboard();
    else if (sec === 'system') loadSystem();
    else if (sec === 'users') loadUsers(true);
    else if (sec === 'content') loadContent(true);
    else if (sec === 'moderation') loadModeration();
    else if (sec === 'reports') loadReports();
    else if (sec === 'communities') loadCommunities();
    else if (sec === 'admins') loadAdmins();
    else if (sec === 'settings') loadSettings();
    else if (sec === 'b2') loadB2();
    else if (sec === 'audit') loadAudit(true);
    else if (sec === 'economy') loadEconomy();
  }
  function loading(el) { el.innerHTML = '<div class="loading">' + esc(t('loading')) + '</div>'; }
  function empty(el) { el.innerHTML = '<div class="empty">' + esc(t('empty')) + '</div>'; }
  function statusPill(s) { return '<span class="pill ' + (s === 'active' ? 'ok' : s === 'banned' ? 'err' : 'warn') + '">' + esc(t(s === 'active' ? 'stActive' : s === 'banned' ? 'stBanned' : 'stDisabled')) + '</span>'; }

  function loadDashboard() {
    if (can('dashboard.view')) api('/stats').then(function (d) {
      var cards = [
        ['statUsers', d.users.total, 'vio'], ['statActive', d.users.active, ''], ['statNew', d.users.new_7d, 'gold'],
        ['statPosts', d.posts.total, ''], ['statReels', d.posts.reels, 'vio'], ['statStories', d.stories.active24, 'gold'],
        ['statComments', d.comments, ''], ['statMessages', d.messages, ''], ['statLikes', d.likes, ''], ['statReports', d.reports_open, d.reports_open ? 'gold' : ''],
        ['statModPending', (d.moderation && d.moderation.pending) || 0, d.moderation && d.moderation.pending ? 'gold' : ''], ['statModAppeals', (d.moderation && d.moderation.appeals_open) || 0, d.moderation && d.moderation.appeals_open ? 'gold' : '']
      ];
      $('#statCards').innerHTML = cards.map(function (c) {
        return '<div class="stat ' + c[2] + '"><div class="k">' + esc(t(c[0])) + '</div><div class="v">' + fmt(c[1]) + '</div></div>';
      }).join('');
      var maxU = Math.max.apply(null, d.signups.map(function (x) { return Math.max(x.users, x.posts); }).concat([1]));
      $('#signupChart').innerHTML = d.signups.map(function (x) {
        var day = String(x.day).slice(5);
        return '<div class="b"><i style="height:' + Math.max(3, Math.round(x.users / maxU * 100)) + '%;min-height:3px"></i><i style="height:' + Math.max(3, Math.round(x.posts / maxU * 100)) + '%;min-height:3px;background:linear-gradient(180deg,#F3D9A4,#8a6428)"></i><em>' + esc(day) + '</em></div>';
      }).join('');
      $('#dashEconomy').innerHTML =
        '<div class="kv"><span>' + esc(t('navEconomy')) + '</span><b>' + (d.economy.master ? '<span class="pill warn">ON</span>' : '<span class="pill err">' + esc(t('notEffective')) + '</span>') + '</b></div>' +
        '<div class="kv"><span>' + esc(t('flagsTitle')) + '</span><b>' + fmt(d.economy.enabled_flags) + ' / ' + fmt(d.economy.total_flags) + '</b></div>' +
        '<div class="small muted" style="margin-top:8px">' + esc(t('lockedBanner')) + '</div>';
      $('#topPosts').innerHTML = d.top_posts.length ? d.top_posts.map(function (p) {
        return '<div class="item"><div class="grow"><div class="t">' + esc(p.username) + ' <span class="pill">' + esc(p.kind) + '</span></div><div class="m">' + esc(p.caption || '—') + '</div></div><div class="acts"><span class="pill vio">♥ ' + fmt(p.likes) + '</span><span class="pill">💬 ' + fmt(p.comments) + '</span></div></div>';
      }).join('') : '<div class="empty">' + esc(t('empty')) + '</div>';
      $('#recentUsers').innerHTML = d.recent_users.map(function (u) {
        return '<div class="kv"><span><b>' + esc(u.username) + '</b> · ' + esc(u.display_name || '') + '</span><b class="small muted">' + esc(dt(u.created_at)) + '</b></div>';
      }).join('');
    }).catch(function (e) { apiErr(e); });
  }

  function loadUsers(reset) {
    var list = $('#userList'); if (reset) { pages.users = 0; loading(list); }
    var q = $('#userQ').value.trim(), st = $('#userStatus').value;
    api('/users?limit=25&offset=' + (pages.users * 25) + '&q=' + encodeURIComponent(q) + '&status=' + encodeURIComponent(st)).then(function (d) {
      if (reset) list.innerHTML = '';
      if (!d.rows.length && reset) return empty(list);
      list.insertAdjacentHTML('beforeend', d.rows.map(function (u) {
        var acts = [];
        if (u.is_founder) acts.push('<span class="pill gold">' + esc(t('protectedAccount')) + '</span>');
        if (can('users.manage') && !u.is_founder) {
          if (u.moderation_status === 'active') acts.push('<button class="btn sm danger" data-act="status" data-status="disabled" data-id="' + u.id + '">' + esc(t('disable')) + '</button>');
          else acts.push('<button class="btn sm" data-act="status" data-status="active" data-id="' + u.id + '">' + esc(t('reactivate')) + '</button>');
          if (u.moderation_status !== 'banned') acts.push('<button class="btn sm danger" data-act="status" data-status="banned" data-id="' + u.id + '">' + esc(t('ban')) + '</button>');
        }
        if (can('users.delete') && !u.is_founder) acts.push('<button class="btn sm danger" data-act="del" data-id="' + u.id + '">' + esc(t('del')) + '</button>');
        return '<div class="item' + (u.moderation_status !== 'active' ? ' dim' : '') + '" data-uid="' + u.id + '"><div class="avatar">' + esc((u.username || 'U').slice(0, 1).toUpperCase()) + '</div>' +
          '<div class="grow"><div class="t"><span dir="ltr">@' + esc(u.username) + '</span>' + esc(u.display_name || '') + statusPill(u.moderation_status) + (u.is_private ? '<span class="pill">🔒</span>' : '') + (u.is_founder ? '<span class="pill gold">founder</span>' : '') + '</div>' +
          '<div class="m">' + fmt(u.posts) + ' ' + esc(t('postsN')) + ' · ' + fmt(u.followers) + ' ' + esc(t('followersN')) + ' · ' + fmt(u.following) + ' ' + esc(t('followingN')) + ' · ' + esc(t('joined')) + ' ' + esc(dt(u.created_at)) + '</div>' +
          (u.moderation_reason ? '<div class="m">' + esc(t('reasonLabel')) + ': ' + esc(u.moderation_reason) + '</div>' : '') + '</div>' +
          (acts.length ? '<div class="acts">' + acts.join('') + '</div>' : '') + '</div>';
      }).join(''));
      pages.users++;
      $('#userMore').classList.toggle('hidden', list.querySelectorAll('.item').length >= d.total);
    }).catch(function (e) { apiErr(e); if (reset) empty(list); });
  }
  $('#userSearchBtn').addEventListener('click', function () { loadUsers(true); });
  $('#userQ').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadUsers(true); });
  $('#userStatus').addEventListener('change', function () { loadUsers(true); });
  $('#userMore').addEventListener('click', function () { loadUsers(false); });
  $('#userList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-act]'); if (!b) return;
    var id = b.getAttribute('data-id'), act = b.getAttribute('data-act');
    if (act === 'status') {
      var st = b.getAttribute('data-status');
      var msg = st === 'disabled' ? t('confirmDisable') : st === 'banned' ? t('confirmBan') : t('reactivate') + '?';
      askConfirm({ title: t(st === 'active' ? 'reactivate' : st === 'banned' ? 'ban' : 'disable'), text: msg, reason: st !== 'active', danger: st !== 'active' }).then(function (r) {
        if (!r) return;
        api('/users/' + id + '/status', 'POST', { status: st, reason: r.reason }).then(function () { toast(t('updated')); loadUsers(true); }).catch(apiErr);
      });
    } else if (act === 'del') {
      askConfirm({ title: t('del'), text: t('confirmDeleteUser'), reason: true }).then(function (r) {
        if (!r) return;
        api('/users/' + id, 'DELETE', { reason: r.reason }).then(function () { toast(t('removed')); loadUsers(true); }).catch(apiErr);
      });
    }
  });

  function loadContent(reset) {
    var list = $('#contentList'); if (reset) { pages.content = 0; loading(list); }
    var q = $('#contentQ').value.trim(), tab = contentTab;
    var path = tab === 'posts' ? '/posts?limit=25&offset=' + (pages.content * 25) + '&q=' + encodeURIComponent(q)
      : tab === 'reels' ? '/posts?kind=reel&limit=25&offset=' + (pages.content * 25) + '&q=' + encodeURIComponent(q)
      : tab === 'stories' ? '/stories?limit=25&offset=' + (pages.content * 25)
      : '/comments?limit=25&offset=' + (pages.content * 25) + '&q=' + encodeURIComponent(q);
    api(path).then(function (d) {
      if (reset) list.innerHTML = '';
      var rows = d.rows || [];
      if (!rows.length && reset) return empty(list);
      var delBtn = function (kind, id) { return can('content.moderate') ? '<button class="btn sm danger" data-del="' + kind + '" data-id="' + esc(id) + '">' + esc(t('del')) + '</button>' : ''; };
      list.insertAdjacentHTML('beforeend', rows.map(function (r) {
        if (tab === 'stories') {
          var img = r.content_type && r.content_type.indexOf('video') === 0 ? '🎬' : '🖼️';
          return '<div class="item"><div class="grow"><div class="t">' + img + ' <span dir="ltr">@' + esc(r.username) + '</span><span class="pill ' + (r.active ? 'ok' : '') + '">' + esc(t(r.active ? 'activeStory' : 'expiredStory')) + '</span></div><div class="m">' + esc(dt(r.created_at)) + ' · ' + fmt(r.views) + ' ' + esc(t('viewsN')) + '</div></div><div class="acts">' + delBtn('story', r.id) + '</div></div>';
        }
        if (tab === 'comments') {
          return '<div class="item"><div class="grow"><div class="t"><span dir="ltr">@' + esc(r.username) + '</span><span class="pill">' + esc(t('onPost')) + ': <span dir="ltr">' + esc(r.post_id) + '</span></span></div><div class="m">' + esc(r.body) + '</div><div class="m">' + esc(dt(r.created_at)) + '</div></div><div class="acts">' + delBtn('comment', r.id) + '</div></div>';
        }
        return '<div class="item"><div class="grow"><div class="t"><span dir="ltr">@' + esc(r.username) + '</span><span class="pill vio">' + esc(r.kind) + '</span>' + (r.media_path ? '<span class="pill">' + (r.kind === 'reel' || r.kind === 'video' ? '🎬' : '🖼️') + '</span>' : '') + '</div><div class="m">' + esc(r.caption || '—') + '</div><div class="m">' + esc(dt(r.created_at)) + ' · ♥ ' + fmt(r.likes) + ' · 💬 ' + fmt(r.comments) + '</div></div><div class="acts">' + delBtn('post', r.id) + '</div></div>';
      }).join(''));
      pages.content++;
      $('#contentMore').classList.toggle('hidden', list.querySelectorAll('.item').length >= d.total);
    }).catch(function (e) { apiErr(e); if (reset) empty(list); });
  }
  $('#contentTabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-ctab]'); if (!b) return;
    contentTab = b.getAttribute('data-ctab');
    $$('#contentTabs .tab').forEach(function (x) { x.classList.toggle('on', x === b); });
    $('#contentMore').classList.add('hidden');
    loadContent(true);
  });
  $('#contentSearchBtn').addEventListener('click', function () { loadContent(true); });
  $('#contentQ').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadContent(true); });
  $('#contentMore').addEventListener('click', function () { loadContent(false); });
  $('#contentList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-del]'); if (!b) return;
    var kind = b.getAttribute('data-del'), id = b.getAttribute('data-id');
    askConfirm({ title: t('del'), text: t('confirmDeleteContent') }).then(function (r) {
      if (!r) return;
      api('/' + kind + 's/' + encodeURIComponent(id), 'DELETE', {}).then(function () { toast(t('removed')); loadContent(true); }).catch(apiErr);
    });
  });

  function rpPill(s) { return '<span class="pill ' + (s === 'open' ? 'warn' : s === 'reviewing' ? 'vio' : s === 'resolved' ? 'ok' : '') + '">' + esc(t('rp' + s.charAt(0).toUpperCase() + s.slice(1))) + '</span>'; }
  function loadReports() {
    var list = $('#reportList'); loading(list);
    api('/reports?limit=50&status=' + encodeURIComponent($('#reportStatus').value)).then(function (d) {
      if (!d.rows.length) return empty(list);
      list.innerHTML = d.rows.map(function (r) {
        var acts = '';
        if (can('reports.manage')) {
          var st = r.status;
          acts = (st !== 'reviewing' && st !== 'resolved' && st !== 'dismissed' ? '<button class="btn sm" data-rp="reviewing" data-id="' + r.id + '">' + esc(t('markReview')) + '</button>' : '') +
            (st !== 'resolved' ? '<button class="btn sm primary" data-rp="resolved" data-id="' + r.id + '">' + esc(t('markResolved')) + '</button>' : '') +
            (st !== 'dismissed' ? '<button class="btn sm danger" data-rp="dismissed" data-id="' + r.id + '">' + esc(t('markDismissed')) + '</button>' : '') +
            (st === 'resolved' || st === 'dismissed' ? '<button class="btn sm ghost" data-rp="open" data-id="' + r.id + '">' + esc(t('reopen')) + '</button>' : '');
        }
        return '<div class="item"><div class="grow"><div class="t">' + rpPill(r.status) + '<span class="pill">' + esc(t('reportTarget')) + ': ' + esc(r.target_type) + ' <span dir="ltr">' + esc(r.target_id) + '</span></span></div>' +
          '<div class="m">' + esc(t('reportReason')) + ': ' + esc(r.reason) + (r.details ? ' — ' + esc(r.details) : '') + '</div>' +
          '<div class="m">' + esc(t('reportBy')) + ': <span dir="ltr">@' + esc(r.reporter_username || '—') + '</span> · ' + esc(dt(r.created_at)) + (r.resolved_by_username ? ' · ' + esc(r.resolved_by_username) : '') + '</div>' +
          (r.resolution_note ? '<div class="m">' + esc(r.resolution_note) + '</div>' : '') +
          '</div>' + (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
      }).join('');
    }).catch(function (e) { apiErr(e); empty(list); });
  }
  $('#reportRefresh').addEventListener('click', loadReports);
  $('#reportStatus').addEventListener('change', loadReports);
  $('#reportList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-rp]'); if (!b) return;
    var st = b.getAttribute('data-rp'), id = b.getAttribute('data-id');
    var titles = { open: t('reopen'), reviewing: t('markReview'), resolved: t('markResolved'), dismissed: t('markDismissed') };
    askConfirm({ title: t('confirmTitleDefault'), text: titles[st] + ' — ' + t('reportNotePh'), reason: true, danger: st === 'dismissed' }).then(function (r) {
      if (!r) return;
      api('/reports/' + id, 'PATCH', { status: st, resolution_note: r.reason }).then(function () { toast(t('updated')); loadReports(); }).catch(apiErr);
    });
  });

  /* ---------------- content moderation (queue, appeals, sanctions) ---------------- */
  var modTab = 'queue', modStatus = 'review';
  var MOD_STATUS_KEY = { review: 'modStReview', rejected: 'modStRejected', needs_edit: 'modStNeedsEdit', approved: 'modStApproved', removed: 'modStRemoved' };
  function modStatusPill(s) {
    var cls = s === 'approved' ? 'ok' : (s === 'rejected' || s === 'removed') ? 'err' : 'warn';
    return '<span class="pill ' + cls + '">' + esc(t(MOD_STATUS_KEY[s] || s)) + '</span>';
  }
  function sevPill(s) {
    var cls = s === 'critical' || s === 'high' ? 'err' : (s === 'medium' || s === 'low' ? 'warn' : '');
    return '<span class="pill ' + cls + '">' + esc(t('modSev_' + (s || 'none'))) + '</span>';
  }
  function loadModeration() {
    $('#modQueuePane').classList.toggle('hidden', modTab !== 'queue');
    $('#modAppealsPane').classList.toggle('hidden', modTab !== 'appeals');
    $('#modSanctionsPane').classList.toggle('hidden', modTab !== 'sanctions');
    if (modTab === 'queue') loadModQueue();
    else if (modTab === 'appeals') loadModAppeals();
    else loadModSanctions();
  }
  function loadModQueue() {
    var list = $('#modList'); loading(list);
    var q = $('#modQ').value.trim(), sev = $('#modSeverity').value, type = $('#modType').value;
    api('/moderation/items?limit=100&status=' + encodeURIComponent(modStatus) + '&severity=' + encodeURIComponent(sev) + '&content_type=' + encodeURIComponent(type) + '&q=' + encodeURIComponent(q)).then(function (d) {
      var c = d.counts || {};
      $('#modCounts').innerHTML = ['review', 'rejected', 'needs_edit', 'approved', 'removed'].map(function (x) {
        return '<span class="pill' + (x === 'review' ? ' warn' : (x === 'rejected' || x === 'removed') ? ' err' : x === 'approved' ? ' ok' : '') + '">' + esc(t(MOD_STATUS_KEY[x])) + ': ' + fmt(c[x] || 0) + '</span>';
      }).join(' ') + ' <span class="pill vio">' + esc(t('modTabAppeals')) + ': ' + fmt(d.appeals_open || 0) + '</span>';
      if (!d.rows.length) return empty(list);
      var canMod = can('content.moderate');
      list.innerHTML = d.rows.map(function (it) {
        var reasons = (it.reasons_detail || []).map(function (x) { return lang === 'ar' ? (x.ar || '') : (x.en || ''); }).filter(Boolean);
        var acts = '';
        if (canMod) {
          var a = [];
          if (it.status !== 'approved') a.push(['approve', t('modApprove'), 'primary']);
          if (it.status !== 'rejected') a.push(['reject', t('modReject'), 'danger']);
          if (it.status !== 'needs_edit') a.push(['needs_edit', t('modNeedsEdit'), '']);
          if (it.status !== 'removed') a.push(['remove', t('modRemove'), 'danger']);
          if (it.status === 'approved') a.push(['review', t('modReviewAgain'), 'ghost']);
          acts += a.map(function (x) { return '<button class="btn sm ' + x[2] + '" type="button" data-mact="' + x[0] + '" data-id="' + it.id + '">' + esc(x[1]) + '</button>'; }).join('');
          if (it.user_id) {
            var sa = 'data-uid="' + it.user_id + '" data-id="' + it.id + '" data-uname="' + esc(it.username || '') + '"';
            acts += '<button class="btn sm" type="button" data-msanc="warning" ' + sa + '>' + esc(t('modWarn')) + '</button>';
            acts += '<button class="btn sm" type="button" data-msanc="feature_restriction" ' + sa + '>' + esc(t('modRestrict')) + '</button>';
            acts += '<button class="btn sm danger" type="button" data-msanc="suspension" ' + sa + '>' + esc(t('modSuspend')) + '</button>';
            if (can('users.manage')) acts += '<button class="btn sm danger" type="button" data-msanc="ban" ' + sa + '>' + esc(t('modBan')) + '</button>';
          }
        }
        var text = String(it.text_snapshot || '').slice(0, 240) || (it.payload && it.payload.body ? it.payload.body : '—');
        var media = it.media_type ? '<div class="m">' + esc(t('modMedia')) + ': ' + esc(it.media_type) + ' — ' + esc(it.media_scanned ? t('modScanned') : t('modNotScanned')) + (it.media_notes ? ' (' + esc(it.media_notes) + ')' : '') + '</div>' : '';
        return '<div class="item"><div class="grow"><div class="t">' + modStatusPill(it.status) + sevPill(it.severity) +
          '<span class="pill vio">' + esc(t('modType_' + it.content_type)) + '</span><span dir="ltr">@' + esc(it.username || '—') + '</span><span class="pill">#' + it.id + '</span>' +
          (it.source === 'report' ? '<span class="pill warn">' + esc(t('modFromReport')) + '</span>' : '') + '</div>' +
          '<div class="m">' + esc(text) + '</div>' +
          (reasons.length ? '<div class="m">' + esc(t('modReasons')) + ': ' + esc(reasons.join(' · ')) + '</div>' : '') + media +
          (it.payload && it.payload.report_id ? '<div class="m">' + esc(t('modReportInfo')) + ': ' + esc(it.payload.reason || '') + (it.payload.details ? ' — ' + esc(it.payload.details) : '') + '</div>' : '') +
          '<div class="m">' + esc(dt(it.created_at)) + (it.review_note ? ' · ' + esc(it.review_note) : '') + '</div></div>' +
          (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
      }).join('');
    }).catch(function (e) { apiErr(e); empty(list); });
  }
  $('#modTabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-mtab]'); if (!b) return;
    modTab = b.getAttribute('data-mtab');
    $$('#modTabs .tab').forEach(function (x) { x.classList.toggle('on', x === b); });
    loadModeration();
  });
  $('#modStatusTabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-mst]'); if (!b) return;
    modStatus = b.getAttribute('data-mst');
    $$('#modStatusTabs .tab').forEach(function (x) { x.classList.toggle('on', x === b); });
    loadModQueue();
  });
  $('#modSearchBtn').addEventListener('click', loadModQueue);
  $('#modQ').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadModQueue(); });
  $('#modSeverity').addEventListener('change', loadModQueue);
  $('#modType').addEventListener('change', loadModQueue);
  $('#modList').addEventListener('click', function (e) {
    var db = e.target.closest('[data-mact]');
    if (db) {
      var act = db.getAttribute('data-mact'), id = db.getAttribute('data-id');
      askConfirm({ title: t('confirmTitleDefault'), text: t('modConfirmDecision'), reason: true, danger: act === 'reject' || act === 'remove' }).then(function (r) {
        if (!r) return;
        api('/moderation/items/' + id + '/decision', 'POST', { action: act, note: r.reason || t('modReasonDefault') })
          .then(function () { toast(t('modDecisionDone')); loadModQueue(); }).catch(apiErr);
      });
      return;
    }
    var sb = e.target.closest('[data-msanc]');
    if (sb) {
      var type = sb.getAttribute('data-msanc'), uid = sb.getAttribute('data-uid'), itemId = sb.getAttribute('data-id');
      var uname = sb.getAttribute('data-uname');
      askConfirm({ title: t('modBan') + ' / ' + t('modTabSanctions'), text: t('modSanctionText') + ' @' + uname, reason: true, danger: true }).then(function (r) {
        if (!r) return;
        var body = { user_id: Number(uid), type: type, reason: r.reason || t('modReasonDefault'), item_id: Number(itemId) };
        if (type === 'feature_restriction' || type === 'suspension') body.hours = 24;
        api('/moderation/sanctions', 'POST', body).then(function () { toast(t('modSanctionDone')); loadModQueue(); }).catch(apiErr);
      });
    }
  });

  function loadModAppeals() {
    var list = $('#modAppealList'); loading(list);
    api('/moderation/appeals?limit=100&status=' + encodeURIComponent($('#modAppealStatus').value)).then(function (d) {
      if (!d.rows.length) return empty(list);
      var canMod = can('content.moderate');
      list.innerHTML = d.rows.map(function (a) {
        var reasons = (a.reasons_detail || []).map(function (x) { return lang === 'ar' ? (x.ar || '') : (x.en || ''); }).filter(Boolean);
        var acts = '';
        if (canMod && a.status === 'open') {
          acts = '<button class="btn sm primary" type="button" data-map="accepted" data-id="' + a.id + '">' + esc(t('modAcceptAppeal')) + '</button>' +
            '<button class="btn sm danger" type="button" data-map="rejected" data-id="' + a.id + '">' + esc(t('modRejectAppeal')) + '</button>';
        }
        var stCls = a.status === 'accepted' ? 'ok' : a.status === 'rejected' ? 'err' : 'warn';
        var stKey = a.status === 'accepted' ? 'modAppealAccepted' : a.status === 'rejected' ? 'modAppealRejected' : 'modAppealOpen';
        return '<div class="item"><div class="grow"><div class="t"><span class="pill ' + stCls + '">' + esc(t(stKey)) + '</span>' + modStatusPill(a.item_status) +
          '<span class="pill vio">' + esc(t('modType_' + a.content_type)) + '</span><span dir="ltr">@' + esc(a.username || '—') + '</span><span class="pill">#' + a.id + '</span></div>' +
          '<div class="m">' + esc(t('modContentLabel') || t('modReasons')) + ': ' + esc(String(a.text_snapshot || '—').slice(0, 220)) + '</div>' +
          (reasons.length ? '<div class="m">' + esc(t('modReasons')) + ': ' + esc(reasons.join(' · ')) + '</div>' : '') +
          '<div class="m">' + esc(t('modUserMessage')) + ': ' + esc(a.message || '—') + '</div>' +
          '<div class="m">' + esc(dt(a.created_at)) + (a.resolved_by_username ? ' · ' + esc(a.resolved_by_username) : '') + (a.resolution_note ? ' · ' + esc(a.resolution_note) : '') + '</div></div>' +
          (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
      }).join('');
    }).catch(function (e) { apiErr(e); empty(list); });
  }
  $('#modAppealStatus').addEventListener('change', loadModAppeals);
  $('#modAppealRefresh').addEventListener('click', loadModAppeals);
  $('#modAppealList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-map]'); if (!b) return;
    var dec = b.getAttribute('data-map'), id = b.getAttribute('data-id');
    askConfirm({ title: dec === 'accepted' ? t('modAcceptAppeal') : t('modRejectAppeal'), text: t('modAppealGuard'), reason: true, danger: dec === 'rejected' }).then(function (r) {
      if (!r) return;
      api('/moderation/appeals/' + id + '/resolve', 'POST', { decision: dec, note: r.reason || '' })
        .then(function () { toast(t('modAppealResolved')); loadModAppeals(); }).catch(apiErr);
    });
  });

  function loadModSanctions() {
    var list = $('#modSanctionList'); loading(list);
    api('/moderation/sanctions?limit=100&active=' + encodeURIComponent($('#modSanctionActive').value)).then(function (d) {
      if (!d.rows.length) return empty(list);
      var canMod = can('content.moderate');
      list.innerHTML = d.rows.map(function (s) {
        var isActive = s.is_active && !s.lifted_at && (!s.expires_at || new Date(s.expires_at) > new Date());
        var stCls = isActive ? 'err' : '';
        var stLabel = s.lifted_at ? t('sanction_lifted') : isActive ? t('sanction_active') : t('sanction_expired');
        var acts = '';
        if (canMod && isActive) acts = '<button class="btn sm primary" type="button" data-mlift="' + s.id + '">' + esc(t('modLift')) + '</button>';
        return '<div class="item' + (isActive ? '' : ' dim') + '"><div class="grow"><div class="t"><span class="pill ' + stCls + '">' + esc(t('sanction_' + s.type) || s.type) + '</span>' +
          '<span class="pill ' + (isActive ? 'warn' : '') + '">' + esc(stLabel) + '</span><span class="pill">' + esc(t('sanction_' + (s.source === 'human' ? 'human' : 'auto'))) + '</span>' +
          '<span dir="ltr">@' + esc(s.username || '—') + '</span><span class="pill">#' + s.id + '</span></div>' +
          '<div class="m">' + esc(s.reason || '—') + '</div>' +
          '<div class="m">' + esc(dt(s.created_at)) + (s.expires_at ? ' → ' + esc(dt(s.expires_at)) : '') + (s.issued_by_username ? ' · ' + esc(s.issued_by_username) : '') + '</div></div>' +
          (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
      }).join('');
    }).catch(function (e) { apiErr(e); empty(list); });
  }
  $('#modSanctionActive').addEventListener('change', loadModSanctions);
  $('#modSanctionRefresh').addEventListener('click', loadModSanctions);
  $('#modSanctionList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-mlift]'); if (!b) return;
    var id = b.getAttribute('data-mlift');
    askConfirm({ title: t('modLiftReason'), text: t('modLifted'), reason: true, danger: false }).then(function (r) {
      if (!r) return;
      api('/moderation/sanctions/' + id + '/lift', 'POST', { note: r.reason || '' })
        .then(function () { toast(t('modLifted')); loadModSanctions(); }).catch(apiErr);
    });
  });

  function loadCommunities() {
    var list = $('#commList'); loading(list);
    $('#commFormCard').classList.toggle('hidden', !can('communities.manage'));
    api('/communities').then(function (d) {
      if (!d.rows.length) return empty(list);
      list.innerHTML = d.rows.map(function (c) {
        var acts = can('communities.manage') ? '<button class="btn sm" data-cact="toggle" data-on="' + (c.is_active ? '0' : '1') + '" data-id="' + c.id + '">' + esc(t(c.is_active ? 'hide' : 'enable')) + '</button><button class="btn sm danger" data-cact="del" data-id="' + c.id + '">' + esc(t('del')) + '</button>' : '';
        return '<div class="item' + (c.is_active ? '' : ' dim') + '"><div class="grow"><div class="t"><b>' + esc(c.name) + '</b><span class="pill vio" dir="ltr">#' + esc(c.slug) + '</span><span class="pill">' + esc(t(c.kind === 'tag' ? 'kindTag' : 'kindGroup')) + '</span><span class="pill">' + esc(t(c.visibility === 'private' ? 'visPrivate' : 'visPublic')) + '</span><span class="pill ' + (c.is_active ? 'ok' : '') + '">' + esc(t(c.is_active ? 'communityActive' : 'communityHidden')) + '</span></div>' +
          '<div class="m">' + esc(c.description || '—') + '</div><div class="m">' + fmt(c.members) + ' ' + esc(t('membersN')) + ' · ' + esc(dt(c.created_at)) + '</div></div>' + (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
      }).join('');
    }).catch(function (e) { apiErr(e); empty(list); });
  }
  $('#commAddBtn').addEventListener('click', function () {
    var slug = $('#commSlug').value.trim().toLowerCase();
    api('/communities', 'POST', { slug: slug, name: $('#commName').value.trim(), description: $('#commDesc').value.trim(), kind: $('#commKind').value, visibility: $('#commVis').value })
      .then(function () { toast(t('added')); $('#commSlug').value = ''; $('#commName').value = ''; $('#commDesc').value = ''; loadCommunities(); })
      .catch(function (e) { toast(e.code === 'slug_taken' ? t('errGeneric') : t('errGeneric'), true); });
  });
  $('#commList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-cact]'); if (!b) return;
    var id = b.getAttribute('data-id'), act = b.getAttribute('data-cact');
    if (act === 'toggle') return api('/communities/' + id, 'PATCH', { is_active: b.getAttribute('data-on') === '1' }).then(function () { toast(t('updated')); loadCommunities(); }).catch(apiErr);
    askConfirm({ title: t('del'), text: t('confirmDeleteContent') }).then(function (r) {
      if (!r) return;
      api('/communities/' + id, 'DELETE').then(function () { toast(t('removed')); loadCommunities(); }).catch(apiErr);
    });
  });

  function loadAdmins() {
    var list = $('#adminList'); loading(list);
    $('#adminFormCard').classList.toggle('hidden', !can('admins.manage'));
    api('/admins').then(function (d) {
      ALL_PERMS = d.all_permissions; ROLE_PERMS = d.role_perms; ROLES = d.roles;
      var sel = $('#newAdmRole'); var prev = sel.value;
      sel.innerHTML = ROLES.map(function (r) { return '<option value="' + r + '">' + esc(t('role_' + r)) + '</option>'; }).join('');
      sel.value = prev && ROLES.indexOf(prev) >= 0 ? prev : 'moderator';
      $('#adminPerms').innerHTML = ALL_PERMS.map(function (p) {
        return '<label class="check"><input type="checkbox" value="' + p + '"><span dir="ltr">' + esc(p) + '</span></label>';
      }).join('');
      syncRoleChecks();
      list.innerHTML = d.rows.map(function (a) {
        var acts = '', isSelf = ME && a.id === ME.id;
        if (can('admins.manage') && (a.role !== 'owner' || isSelf)) {
          acts += '<button class="btn sm" data-aact="edit" data-id="' + a.id + '">' + esc(t('edit')) + '</button>';
          if (!isSelf) acts += '<button class="btn sm" data-aact="revoke" data-id="' + a.id + '">' + esc(t('revokeSessions')) + '</button>';
        }
        if (can('admins.manage') && a.role !== 'owner' && !isSelf) acts += '<button class="btn sm danger" data-aact="del" data-id="' + a.id + '">' + esc(t('del')) + '</button>';
        return '<div class="item' + (a.is_active ? '' : ' dim') + '"><div class="avatar">' + esc((a.username || 'A').slice(0, 1).toUpperCase()) + '</div><div class="grow">' +
          '<div class="t"><span dir="ltr">@' + esc(a.username) + '</span>' + esc(a.display_name || '') + '<span class="pill ' + (a.role === 'owner' ? 'gold' : 'vio') + '">' + esc(t('role_' + a.role)) + '</span>' +
          '<span class="pill ' + (a.is_active ? 'ok' : 'warn') + '">' + esc(t(a.is_active ? 'stActive' : 'stDisabled')) + '</span><span class="pill ' + (a.totp_enabled ? 'ok' : '') + '">' + esc(t(a.totp_enabled ? 'twofaOn' : 'twofaOff')) + '</span></div>' +
          '<div class="m" dir="ltr" style="text-align:start">' + (a.role === 'owner' ? 'ALL PERMISSIONS' : esc((a.permissions || []).join(', ') || '—')) + '</div>' +
          '<div class="m">' + esc(dt(a.last_login_at)) + '</div></div>' + (acts ? '<div class="acts">' + acts + '</div>' : '') + '</div>';
      }).join('');
    }).catch(function (e) { apiErr(e); empty(list); });
  }
  function syncRoleChecks() {
    var role = $('#newAdmRole').value; var perms = ROLE_PERMS[role] || [];
    $$('#adminPerms input').forEach(function (c) { c.checked = perms.indexOf(c.value) >= 0; c.disabled = role === 'owner'; });
  }
  $('#newAdmRole').addEventListener('change', syncRoleChecks);
  $('#adminAddBtn').addEventListener('click', function () {
    var perms = $$('#adminPerms input:checked').map(function (c) { return c.value; });
    api('/admins', 'POST', { username: $('#newAdmUser').value.trim(), display_name: $('#newAdmName').value.trim(), password: $('#newAdmPass').value, role: $('#newAdmRole').value, permissions: perms })
      .then(function () { toast(t('added')); $('#newAdmUser').value = ''; $('#newAdmName').value = ''; $('#newAdmPass').value = ''; loadAdmins(); })
      .catch(apiErr);
  });
  function openAdminEdit(a) {
    var roleSel = '<select class="inp" id="edAdmRole">' + ROLES.filter(function (r) { return r !== 'owner' || a.role === 'owner'; }).map(function (r) { return '<option value="' + r + '"' + (r === a.role ? ' selected' : '') + '>' + esc(t('role_' + r)) + '</option>'; }).join('') + '</select>';
    var checks = ALL_PERMS.map(function (p) {
      var on = a.role === 'owner' || (a.permissions || []).indexOf(p) >= 0;
      return '<label class="check"><input type="checkbox" value="' + p + '"' + (on ? ' checked' : '') + (a.role === 'owner' ? ' disabled' : '') + '><span dir="ltr">' + esc(p) + '</span></label>';
    }).join('');
    $('#adminModalBody').innerHTML = '<h3>' + esc(t('edit')) + ' <span dir="ltr">@' + esc(a.username) + '</span></h3>' +
      '<div class="field"><label>' + esc(t('displayName')) + '</label><input class="inp" id="edAdmName" value="' + esc(a.display_name || '') + '"></div>' +
      '<div class="field"><label>' + esc(t('role_owner')) + '</label>' + roleSel + '</div>' +
      '<div class="field"><label>' + esc(t('permissions')) + '</label><div class="checks">' + checks + '</div></div>' +
      '<div class="row" style="justify-content:flex-end"><button class="btn ghost" id="edAdmCancel" type="button">' + esc(t('cancel')) + '</button><button class="btn primary" id="edAdmSave" type="button">' + esc(t('saveChanges')) + '</button></div>';
    $('#adminModal').classList.add('on');
    $('#edAdmCancel').addEventListener('click', function () { $('#adminModal').classList.remove('on'); });
    $('#edAdmSave').addEventListener('click', function () {
      var perms = $$('#adminModalBody .check input:checked').map(function (c) { return c.value; });
      api('/admins/' + a.id, 'PATCH', { display_name: $('#edAdmName').value.trim(), role: $('#edAdmRole').value, permissions: perms })
        .then(function () { $('#adminModal').classList.remove('on'); toast(t('updated')); loadAdmins(); }).catch(apiErr);
    });
  }
  $('#adminList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-aact]'); if (!b) return;
    var id = b.getAttribute('data-id'), act = b.getAttribute('data-aact');
    if (act === 'del') return askConfirm({ title: t('del'), text: t('confirmDeleteUser') }).then(function (r) {
      if (!r) return; api('/admins/' + id, 'DELETE').then(function () { toast(t('removed')); loadAdmins(); }).catch(apiErr);
    });
    if (act === 'revoke') return api('/admins/' + id + '/revoke-sessions', 'POST').then(function () { toast(t('done')); }).catch(apiErr);
    if (act === 'edit') api('/admins').then(function (d) { var a = d.rows.filter(function (x) { return String(x.id) === String(id); })[0]; if (a) openAdminEdit(a); }).catch(apiErr);
  });

  var SETTING_META = [
    ['registration_open', 'switch'], ['default_language', 'select'], ['default_is_private', 'switch'],
    ['notifications_enabled', 'switch'], ['notifications_likes', 'switch'], ['notifications_comments', 'switch'], ['notifications_follows', 'switch'], ['notifications_messages', 'switch'],
    ['privacy_who_can_message', 'select']
  ];
  var settingsCache = null;
  function loadSettings() {
    var box = $('#settingsForm'); loading(box);
    api('/settings').then(function (d) {
      settingsCache = d.settings;
      box.innerHTML = SETTING_META.map(function (m) {
        var k = m[0], v = settingsCache[k];
        if (m[1] === 'switch') return '<div class="row between"><span>' + esc(t('set_' + k)) + '</span><button class="switch' + (v ? ' on' : '') + '" type="button" role="switch" aria-checked="' + (v ? 'true' : 'false') + '" data-set="' + k + '"></button></div>';
        if (k === 'default_language') return '<div class="row between"><span>' + esc(t('set_' + k)) + '</span><select class="inp" data-set="' + k + '" style="max-width:170px"><option value="ar"' + (v === 'ar' ? ' selected' : '') + '>' + esc(t('langAr')) + '</option><option value="en"' + (v === 'en' ? ' selected' : '') + '>' + esc(t('langEn')) + '</option></select></div>';
        return '<div class="row between"><span>' + esc(t('set_' + k)) + '</span><select class="inp" data-set="' + k + '" style="max-width:170px"><option value="everyone"' + (v === 'everyone' ? ' selected' : '') + '>' + esc(t('whoEveryone')) + '</option><option value="followers"' + (v === 'followers' ? ' selected' : '') + '>' + esc(t('whoFollowers')) + '</option></select></div>';
      }).join('');
      var ro = !can('settings.manage');
      $$('#settingsForm [data-set]').forEach(function (el) { el.disabled = ro; });
      $('#saveSettings').classList.toggle('hidden', ro);
    }).catch(function (e) { apiErr(e); empty(box); });
  }
  $('#settingsForm').addEventListener('click', function (e) {
    var sw = e.target.closest('.switch'); if (!sw || sw.disabled) return;
    var k = sw.getAttribute('data-set'); settingsCache[k] = !settingsCache[k]; sw.classList.toggle('on', settingsCache[k]); sw.setAttribute('aria-checked', settingsCache[k] ? 'true' : 'false');
  });
  $('#settingsForm').addEventListener('change', function (e) {
    var sel = e.target.closest('select[data-set]'); if (!sel) return; settingsCache[sel.getAttribute('data-set')] = sel.value;
  });
  $('#saveSettings').addEventListener('click', function () {
    api('/settings', 'PUT', settingsCache).then(function (d) { settingsCache = d.settings; toast(t('saved')); }).catch(apiErr);
  });

  function loadAudit(reset) {
    var list = $('#auditList'); if (reset) { pages.audit = 0; loading(list); }
    api('/audit?limit=50&offset=' + (pages.audit * 50) + '&action=' + encodeURIComponent($('#auditAction').value.trim())).then(function (d) {
      if (reset) list.innerHTML = '';
      if (!d.rows.length && reset) return empty(list);
      list.insertAdjacentHTML('beforeend', d.rows.map(function (a) {
        var det = a.details && Object.keys(a.details).length ? JSON.stringify(a.details) : '';
        return '<div class="item"><div class="grow"><div class="t"><span class="pill vio" dir="ltr">' + esc(a.action) + '</span>' + (a.target_type ? '<span class="pill">' + esc(a.target_type) + (a.target_id ? ' <span dir="ltr">' + esc(a.target_id) + '</span>' : '') + '</span>' : '') + '</div>' +
          '<div class="m">' + esc(t('auditBy')) + ': <span dir="ltr">@' + esc(a.actor_username || 'system') + '</span> · ' + esc(dt(a.created_at)) + (a.ip ? ' · <span dir="ltr">' + esc(a.ip) + '</span>' : '') + '</div>' +
          (det ? '<div class="m" dir="ltr" style="text-align:start;font-size:11.5px;color:var(--dim);word-break:break-all">' + esc(det.slice(0, 320)) + '</div>' : '') + '</div></div>';
      }).join(''));
      pages.audit++;
      $('#auditMore').classList.toggle('hidden', list.querySelectorAll('.item').length >= d.total);
    }).catch(function (e) { apiErr(e); if (reset) empty(list); });
  }
  $('#auditRefresh').addEventListener('click', function () { loadAudit(true); });
  $('#auditAction').addEventListener('keydown', function (e) { if (e.key === 'Enter') loadAudit(true); });
  $('#auditMore').addEventListener('click', function () { loadAudit(false); });

  function loadEconomy() {
    loading($('#economyFlags'));
    api('/economy/overview').then(function (d) {
      $('#economyBanner').textContent = d.locked ? t('lockedBanner') : t('openBanner');
      $('#economyBanner').className = 'banner' + (d.locked ? '' : ' err');
      var manage = can('economy.manage');
      $('#economyFlags').innerHTML = d.flags.map(function (f) {
        return '<div class="item"><div class="grow"><div class="t"><span dir="ltr">' + esc(f.key) + '</span><span class="pill">' + esc(f.category) + '</span><span class="pill ' + (f.effective ? 'ok' : 'err') + '">' + esc(t(f.effective ? 'effective' : 'notEffective')) + '</span></div>' +
          '<div class="m">' + esc(f.label || '') + ' — ' + esc(f.description || '') + '</div></div>' +
          '<div class="acts"><button class="switch' + (f.effective ? ' on' : '') + '" type="button" role="switch" aria-checked="' + (f.effective ? 'true' : 'false') + '" data-flag="' + esc(f.key) + '"' + (d.locked || !manage ? ' disabled' : '') + '></button></div></div>';
      }).join('');
      $('#economyPlans').innerHTML = d.plans.map(function (p) {
        return '<div class="item"><div class="grow"><div class="t"><b>' + esc(p.name) + '</b><span class="pill gold">' + esc(t('comingSoon')) + '</span><span class="pill">' + esc(p.tier) + '</span></div>' +
          '<div class="m" dir="ltr" style="text-align:start">' + esc((p.features || []).join(' · ')) + '</div></div></div>';
      }).join('');
      $('#economyCounts').innerHTML =
        '<div class="kv"><span>' + esc(t('subN')) + '</span><b>' + fmt(d.counts.subscriptions) + '</b></div>' +
        '<div class="kv"><span>' + esc(t('walletsN')) + '</span><b>' + fmt(d.counts.wallets) + '</b></div>' +
        '<div class="kv"><span>' + esc(t('txN')) + '</span><b>' + fmt(d.counts.wallet_transactions) + '</b></div>' +
        '<div class="kv"><span>' + esc(t('promosN')) + '</span><b>' + fmt(d.counts.promotions) + '</b></div>' +
        '<div class="kv"><span>' + esc(t('revenueN')) + '</span><b>' + fmt(d.revenue_total_cents) + '</b></div>' +
        '<div class="small muted" style="margin-top:8px">' + esc(d.notice) + '</div>';
    }).catch(function (e) { apiErr(e); empty($('#economyFlags')); });
  }
  $('#economyFlags').addEventListener('click', function (e) {
    var sw = e.target.closest('[data-flag]'); if (!sw || sw.disabled) return;
    var key = sw.getAttribute('data-flag');
    askConfirm({ title: t('flagsTitle'), text: key + ' — ' + t('lockedBanner') }).then(function (r) {
      if (!r) return;
      api('/economy/flags/' + encodeURIComponent(key), 'PUT', { enabled: !sw.classList.contains('on'), confirm: 'ENABLE ECONOMY' })
        .then(function () { toast(t('updated')); loadEconomy(); }).catch(apiErr);
    });
  });

  /* ---------------- security modal (2FA + password) ---------------- */
  function openSecurity() {
    var b = $('#securityBody');
    var html = '<h3>' + esc(t('sec2fa')) + '</h3><p>' + esc(t('twofaEnabledText')) + '</p>';
    if (ME.totp_enabled) {
      html += '<div class="okbox">✓ ' + esc(t('twofaOn')) + '</div>' +
        '<div class="field"><label>' + esc(t('password')) + '</label><input class="inp" id="disPass" type="password" autocomplete="current-password"></div>' +
        '<div class="field"><label>' + esc(t('twofaCode')) + '</label><input class="inp" id="disCode" inputmode="text" autocomplete="one-time-code"></div>' +
        '<button class="btn danger block" id="dis2fa" type="button">' + esc(t('disable2fa')) + '</button>';
    } else {
      html += '<p>' + esc(t('twofaSetupText')) + '</p><button class="btn primary block" id="start2fa" type="button">' + esc(t('start2fa')) + '</button><div id="setupBox" style="margin-top:12px"></div>';
    }
    html += '<hr style="border:none;border-top:1px solid var(--line);margin:16px 0">' +
      '<h3>' + esc(t('changePassword')) + '</h3>' +
      '<div class="field"><label>' + esc(t('currentPass')) + '</label><input class="inp" id="curPass" type="password" autocomplete="current-password"></div>' +
      '<div class="field"><label>' + esc(t('newPass')) + '</label><input class="inp" id="newPass" type="password" autocomplete="new-password"></div>' +
      '<div class="row" style="justify-content:flex-end"><button class="btn ghost" id="secClose" type="button">' + esc(t('close')) + '</button><button class="btn primary" id="chgPass" type="button">' + esc(t('saveChanges')) + '</button></div>';
    b.innerHTML = html;
    $('#securityModal').classList.add('on');
    $('#secClose').addEventListener('click', function () { $('#securityModal').classList.remove('on'); });
    var start = $('#start2fa');
    if (start) start.addEventListener('click', function () {
      api('/auth/2fa/setup', 'POST').then(function (d) {
        $('#setupBox').innerHTML = '<div class="small muted">' + esc(t('secretLabel')) + '</div><code class="code" id="totpSecret">' + esc(d.secret) + '</code>' +
          '<div class="small muted" style="margin-top:8px">' + esc(t('otpauthLabel')) + '</div><code class="code">' + esc(d.otpauth) + '</code>' +
          '<div class="field" style="margin-top:10px"><label>' + esc(t('twofaCode')) + '</label><input class="inp" id="enCode" inputmode="text" autocomplete="one-time-code"></div>' +
          '<button class="btn gold block" id="en2fa" type="button">' + esc(t('confirm2fa')) + '</button><div id="enOut" style="margin-top:10px"></div>';
        $('#en2fa').addEventListener('click', function () {
          api('/auth/2fa/enable', 'POST', { code: $('#enCode').value.trim() }).then(function (r) {
            ME.totp_enabled = true;
            $('#enOut').innerHTML = '<div class="okbox">' + esc(t('backupCodes')) + '</div><code class="code" dir="ltr">' + r.backup_codes.map(esc).join('<br>') + '</code>';
            toast(t('saved')); setTimeout(function () { openSecurity(); }, 1800);
          }).catch(function () { toast(t('errCode'), true); });
        });
      }).catch(apiErr);
    });
    var dis = $('#dis2fa');
    if (dis) dis.addEventListener('click', function () {
      api('/auth/2fa/disable', 'POST', { password: $('#disPass').value, code: $('#disCode').value.trim() }).then(function () {
        ME.totp_enabled = false; toast(t('done')); $('#securityModal').classList.remove('on'); refreshWho();
      }).catch(function () { toast(t('errCode'), true); });
    });
    $('#chgPass').addEventListener('click', function () {
      api('/auth/password', 'POST', { current_password: $('#curPass').value, new_password: $('#newPass').value }).then(function () {
        toast(t('passwordChanged')); $('#securityModal').classList.remove('on');
      }).catch(apiErr);
    });
  }
  $('#btn2fa').addEventListener('click', openSecurity);
  $('#securityModal').addEventListener('click', function (e) { if (e.target === this) this.classList.remove('on'); });
  $('#adminModal').addEventListener('click', function (e) { if (e.target === this) this.classList.remove('on'); });

  /* ---------------- System Health (self-healing & monitoring) ---------------- */
  function sysPill(ok, label) { return '<span class="pill ' + (ok ? 'ok' : 'err') + '">' + esc(label || (ok ? t('sysOk') : t('sysBad'))) + '</span>'; }
  function sysKV(k, v) { return '<div class="kv"><span>' + esc(t(k)) + '</span><b>' + v + '</b></div>'; }
  function sysStateText(ok, onK, offK) { return '<span class="pill ' + (ok ? 'warn' : 'ok') + '">' + esc(t(ok ? onK : offK)) + '</span>'; }
  function startSystemTimer() { if (!sysTimer) sysTimer = setInterval(function () { if (cur === 'system' && !document.hidden) api('/system-health').then(renderSystem).catch(function () {}); }, 10000); }
  function loadSystem() {
    api('/system-health').then(renderSystem).catch(apiErr);
    startSystemTimer();
  }
  function renderSystem(d) {
    var c = d.counts || {}, lm = d.last_metrics || {};
    var up = $('#sysUpdated'); if (up) up.textContent = t('sysUpdated') + ' ' + dt(d.generated_at);
    var mp = $('#sysMonitorPill');
    if (mp) { mp.className = 'pill ' + (d.monitoring && d.monitoring.running ? 'ok' : 'warn'); mp.textContent = d.monitoring && d.monitoring.running ? t('sysMonitorOn') : t('sysMonitorOff'); }
    var cards = [
      [t('sysIncidentsOpen'), c.incidents_open, c.incidents_open ? 'err' : 'ok'],
      [t('sysRepairsOk'), c.repairs_success, 'ok'], [t('sysRepairsFailed'), c.repairs_failed, c.repairs_failed ? 'err' : ''],
      [t('sysAlertsPending'), c.alerts_pending, c.alerts_pending ? 'warn' : ''], [t('sysApprovalsPending'), c.approvals_pending, c.approvals_pending ? 'warn' : ''],
      [t('sysCPU'), (lm.cpu_pct == null ? '—' : lm.cpu_pct + '%'), ''], [t('sysRAM'), (lm.mem_pct == null ? '—' : lm.mem_pct + '%'), '']
    ];
    $('#sysCards').innerHTML = cards.map(function (x) { return '<div class="stat ' + x[2] + '"><div class="k">' + esc(x[0]) + '</div><div class="v">' + esc(String(x[1] == null ? '—' : x[1])) + '</div></div>'; }).join('');
    var svc = d.services || [];
    $('#sysServices').innerHTML = svc.length ? svc.map(function (s) {
      var badge = (s.name === 'external_monitor' && s.state === 'not_configured') ? '<span class="pill">' + esc(t('sysExtNotCfg')) + '</span>' : sysPill(!!s.ok);
      return '<div class="item"><div class="grow"><div class="t">' + esc(s.name) + '</div><div class="m">' + esc(s.detail || '') + '</div></div>' + badge + '</div>';
    }).join('') : '<div class="empty">' + esc(t('empty')) + '</div>';
    var ext = d.external_monitor || {};
    var extState = ext.state || (ext.configured ? 'no_heartbeat' : 'not_configured');
    var extMap = { ok: ['sysExtOk', 'ok'], down: ['sysExtDown', 'err'], stale: ['sysExtStale', 'warn'], no_heartbeat: ['sysExtNoHb', 'warn'], error: ['sysExtErr', 'warn'], not_configured: ['sysExtNotCfg', ''] };
    var extInfo = extMap[extState] || extMap.not_configured;
    var extPill = '<span class="pill ' + extInfo[1] + '">' + esc(t(extInfo[0])) + '</span>' + (ext.last_heartbeat_at ? ' · ' + esc(String(ext.age_s == null ? '—' : ext.age_s) + 's') : '');
    $('#sysResources').innerHTML =
      sysKV('sysDB', (lm.db_ok === false ? sysPill(false, t('sysBad')) : sysPill(!!lm.db_ok, t('sysOk'))) + ' · ' + esc(lm.db_latency_ms == null ? '—' : lm.db_latency_ms + ' ms')) +
      sysKV('sysDBConns', fmt(lm.db_connections)) + sysKV('sysDBSize', esc((lm.db_size_mb == null ? '—' : lm.db_size_mb) + ' MB')) +
      sysKV('sysMem', esc((lm.mem_pct == null ? '—' : lm.mem_pct + '%') + ' · RSS ' + (lm.rss_mb == null ? '—' : lm.rss_mb) + ' MB')) +
      sysKV('sysCPU', esc(lm.cpu_pct == null ? '—' : lm.cpu_pct + '%')) + sysKV('sysDisk', esc(lm.disk_pct == null ? '—' : lm.disk_pct + '%')) +
      sysKV('sysLoopLag', esc(lm.loop_lag_ms == null ? '—' : lm.loop_lag_ms + ' ms')) +
      sysKV('sysHTTP', esc((lm.req_total || 0) + ' req · ' + (lm.p95_ms || 0) + ' ms p95 · ' + Math.round((lm.error_rate || 0) * 100) + '% err')) +
      sysKV('sysShedding', sysStateText(!!(d.shedding && d.shedding.active), 'sysSheddingOn', 'sysSheddingOff')) +
      sysKV('sysSocket', esc((d.realtime && d.realtime.healthy ? t('sysOk') : t('sysBad')) + ' · ' + ((d.realtime && d.realtime.online) || 0))) +
      sysKV('sysLastCheck', esc(d.monitoring && d.monitoring.last_tick_at ? dt(d.monitoring.last_tick_at) : '—')) +
      sysKV('sysLastIncident', d.last_incident ? esc(d.last_incident.title) + ' · ' + esc(dt(d.last_incident.last_seen)) : esc(t('sysNone'))) +
      sysKV('sysLastRepair', d.last_repair ? esc(d.last_repair.action) + ' · ' + esc(d.last_repair.status) + ' · ' + esc(dt(d.last_repair.started_at)) : esc(t('sysNone'))) +
      sysKV('sysExternal', extPill) + (ext.last_heartbeat_at ? sysKV('sysExtLast', esc(dt(ext.last_heartbeat_at)) + ' · ' + esc((ext.latency_ms == null ? '—' : ext.latency_ms + ' ms'))) : '') +
      (d.supervisor_state ? sysKV('sysSupervisor', esc(d.supervisor_state.status + ' · restarts ' + (d.supervisor_state.within_window || 0) + '/' + d.supervisor_state.max_restarts)) : '');
    var rel = d.releases || {}, bk = d.backup || {};
    $('#sysReleases').innerHTML =
      sysKV('sysCurrentVer', esc(d.version || '—')) + sysKV('sysPrevVer', esc(d.previous_version || rel.previous || '—')) +
      sysKV('sysReleaseTracked', esc(rel.current || '—')) + sysKV('sysBackupLatest', esc(bk.lastBackupAt || '—')) +
      sysKV('sysBackupAge', bk.ageHours == null ? '—' : esc(bk.ageHours + ' h')) +
      sysKV('sysBackupCount', fmt(bk.count)) + sysKV('sysBackupState', (bk.stale || !bk.exists) ? sysPill(false, t('sysBackupStale')) : sysPill(true, t('sysBackupFresh'))) +
      (bk.hasChecksums ? '' : sysKV('sysBackupChecks', sysPill(false, t('sysNo'))));
    var al = d.alerts || {}, list = d.alerts_list || [];
    $('#sysAlerts').innerHTML =
      sysKV('sysAlertChannel', esc(al.webhook_configured ? 'webhook + log' : 'local log')) +
      sysKV('sysAlertsDelivered', fmt(al.delivered)) + sysKV('sysAlertsFailed', fmt(al.failed)) +
      sysKV('sysAlertsLast', esc(al.lastAt || '—')) + (al.lastError ? sysKV('sysAlertsLastErr', esc(al.lastError)) : '') +
      list.slice(0, 8).map(function (a) {
        return '<div class="item"><div class="grow"><div class="t">' + esc(a.title) + '</div><div class="m">' + esc(a.event) + ' · ' + esc(dt(a.created_at)) + '</div></div><span class="pill ' + (a.status === 'delivered' ? 'ok' : a.status === 'failed' ? 'err' : 'warn') + '">' + esc(a.status) + '</span></div>';
      }).join('');
    var inc = d.incidents || [];
    $('#sysIncidents').innerHTML = inc.length ? inc.map(function (x) {
      var st = x.status === 'resolved' ? 'ok' : x.needs_human ? 'err' : 'warn';
      return '<div class="item"><div class="grow"><div class="t">' + esc(x.title) + ' <span class="pill ' + st + '">' + esc(x.needs_human ? 'needs_human' : x.status) + '</span> <span class="pill">' + esc(x.severity) + '</span></div>' +
        '<div class="m">' + esc(x.kind) + ' · ' + esc(dt(x.last_seen)) + ' · ×' + esc(x.occurrences) + ' · ' + esc(t('sysAttempts')) + ' ' + esc(x.repair_attempts) + (x.detail ? ' · ' + esc(String(x.detail).slice(0, 120)) : '') + '</div></div></div>';
    }).join('') : '<div class="empty">' + esc(t('sysNone')) + '</div>';
    var reps = d.repairs || [];
    $('#sysRepairs').innerHTML = reps.length ? reps.map(function (r) {
      var pc = r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'err' : 'warn';
      var extra = r.detail && (r.detail.error || r.detail.reason) ? ' · ' + String(r.detail.error || r.detail.reason).slice(0, 140) : '';
      return '<div class="item"><div class="grow"><div class="t">' + esc(r.action) + ' <span class="pill ' + pc + '">' + esc(r.status) + '</span></div>' +
        '<div class="m">' + esc(r.actor) + ' · ' + esc(dt(r.started_at)) + esc(extra) + '</div></div></div>';
    }).join('') : '<div class="empty">' + esc(t('sysNone')) + '</div>';
    var canAct = can('settings.manage') || (ME && ME.role === 'owner');
    var acts = [['db.reconnect', 'sysActDB'], ['realtime.recover', 'sysActRT'], ['notifications.retry', 'sysActNotif'], ['memory.shed_load', 'sysActShed'], ['release.rollback', 'sysActRollback']];
    $('#sysActions').innerHTML = canAct ? acts.map(function (a) { return '<button class="btn sm ghost" type="button" data-sysact="' + a[0] + '">' + esc(t(a[1])) + '</button>'; }).join('') : '<span class="small muted">' + esc(t('sysNoPerm')) + '</span>';
    var states = d.repair_state || [], pendingAp = (d.approvals || []).filter(function (a) { return a.status === 'pending'; });
    $('#sysCircuits').innerHTML = (states.length ? states.map(function (sx) {
      var open = sx.circuit_open_until && new Date(sx.circuit_open_until) > new Date();
      return '<div class="kv"><span>' + esc(sx.action) + '</span><b>' + (open ? sysPill(false, t('sysCircuitOpen')) : sysPill(true, t('sysCircuitClosed'))) + ' · ' + esc(t('sysFails')) + ' ' + esc(sx.consecutive_failures) + (open && canAct ? ' <button class="btn sm ghost" type="button" data-resetcircuit="' + esc(sx.action) + '">' + esc(t('sysResetCircuit')) + '</button>' : '') + '</b></div>';
    }).join('') : '') + pendingAp.map(function (a) {
      return '<div class="kv"><span>' + esc(t('sysApproval')) + ' #' + esc(a.id) + ' · ' + esc(a.action) + '</span><b>' + (canAct ? '<button class="btn sm primary" type="button" data-approve="' + esc(a.id) + '" data-decision="approved">' + esc(t('sysApprove')) + '</button> <button class="btn sm ghost" type="button" data-approve="' + esc(a.id) + '" data-decision="rejected">' + esc(t('sysReject')) + '</button>' : esc(a.status)) + '</b></div>';
    }).join('');
    var errs = d.error_groups || [];
    $('#sysErrors').innerHTML = errs.length ? errs.map(function (g) {
      var dg = g.diagnosis || {};
      return '<div class="item"><div class="grow"><div class="t">' + esc(dg.summary || g.signature) + ' <span class="pill">×' + esc(g.count) + '</span> <span class="pill ' + (dg.category === 'bug' ? 'err' : dg.category === 'transient' ? 'warn' : '') + '">' + esc(dg.category || 'unknown') + '</span></div>' +
        '<div class="m" dir="ltr" style="text-align:start">' + esc(String(g.sample || '').slice(0, 160)) + '</div>' +
        '<div class="m">' + esc((dg.suggestions || []).join(' • ')) + '</div></div></div>';
    }).join('') : '<div class="empty">' + esc(t('sysNone')) + '</div>';
    if (d.db_error) toast(d.db_error, true);
  }
  function sysAct(action) {
    var label = { 'db.reconnect': t('sysActDB'), 'realtime.recover': t('sysActRT'), 'notifications.retry': t('sysActNotif'), 'memory.shed_load': t('sysActShed'), 'release.rollback': t('sysActRollback') }[action] || action;
    askConfirm({ title: t('sysConfirmTitle'), text: t('sysConfirmText') + ' ' + label, ok: t('sysRun'), danger: action === 'release.rollback' }).then(function (r) {
      if (!r) return;
      api('/system-health/actions/' + encodeURIComponent(action), 'POST', { confirm: 'RUN' }).then(function (out) {
        toast((out && out.ok ? t('sysActionOk') : t('sysActionFail')) + ' · ' + action, !(out && out.ok)); loadSystem();
      }).catch(apiErr);
    });
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-sysact]');
    if (b) return sysAct(b.getAttribute('data-sysact'));
    var ap = e.target.closest('[data-approve]');
    if (ap) { api('/system-health/approvals/' + encodeURIComponent(ap.getAttribute('data-approve')), 'POST', { decision: ap.getAttribute('data-decision') }).then(function () { toast(t('saved')); loadSystem(); }).catch(apiErr); return; }
    var rc = e.target.closest('[data-resetcircuit]');
    if (rc) { api('/system-health/reset-circuit', 'POST', { action: rc.getAttribute('data-resetcircuit') }).then(function () { toast(t('saved')); loadSystem(); }).catch(apiErr); }
  });
  var sysRefreshBtn = $('#sysRefresh'); if (sysRefreshBtn) sysRefreshBtn.addEventListener('click', function () { api('/system-health/monitor', 'POST', {}).catch(function () {}).then(loadSystem); });

  /* ---------------- Backblaze B2 (owner only) ---------------- */
  function b2Api(path, method, body) {
    var headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    var opts = { method: method || 'GET', headers: headers, cache: 'no-store' };
    if (body !== undefined && body !== null) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    return fetch('/api/b2' + path, opts).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (d) {
        if (r.status === 401) doLogout(true);
        if (!r.ok) { var e = new Error((d && d.error) || ('http_' + r.status)); e.status = r.status; e.code = d && d.error; e.data = d; throw e; }
        return d;
      });
    });
  }
  function b2Shape(s) {
    if (!s) return '—';
    var p = ['len=' + s.length];
    if (s.kind) p.push('kind=' + s.kind);
    p.push('pattern_ok=' + (s.pattern_ok ? 'true' : 'false'));
    if (typeof s.lowercase_only === 'boolean') p.push('lowercase_only=' + (s.lowercase_only ? 'true' : 'false'));
    p.push('charset_ok=' + (s.charset_ok ? 'true' : 'false'));
    if (s.other_chars) p.push('other_chars=' + s.other_chars);
    if (s.other_details && s.other_details.length) p.push('other_details=' + JSON.stringify(s.other_details));
    return p.join(' · ');
  }
  function b2Row(label, value, cls) {
    return '<div class="item"><div class="grow"><div class="t"><span class="pill ' + (cls || '') + '">' + esc(label) + '</span></div>' +
      '<div class="m" dir="ltr" style="text-align:start;word-break:break-word">' + esc(value == null || value === '' ? '—' : value) + '</div></div></div>';
  }
  function renderB2(d) {
    var box = $('#b2Result'); if (!box) return;
    if (!d) { empty(box); return; }
    var h = [];
    h.push('<div class="item"><div class="grow"><div class="t">' +
      (d.configured ? '<span class="pill ok">' + esc(t('b2Configured')) + '</span>' : '<span class="pill err">' + esc(t('b2NotConfigured')) + '</span>') +
      (d.credentials && d.credentials.source ? ' <span class="pill vio">' + esc(t('b2Source')) + ': ' + esc(d.credentials.source === 'db' ? t('b2SourceDb') : t('b2SourceEnv')) + '</span>' : '') +
      '</div></div></div>');
    if (d.service) {
      var svc = [d.service.render_service_name || '—', d.service.render_service_id || '', d.service.git_commit || ''].filter(Boolean).join(' · ');
      h.push(b2Row(t('b2Service'), svc));
    }
    if (d.configured && d.credentials) {
      var c = d.credentials, p = d.probe || {}, n = d.native_probe || {}, rp = n.repair || {};
      h.push(b2Row(t('b2S3Probe'), (p.ok ? 'OK' : 'FAIL') + ' · HTTP ' + (p.http_status != null ? p.http_status : '—') + ' · ' + (p.code || '—') +
        (d.bucket ? ' · bucket=' + d.bucket : '') + (d.region ? ' · ' + d.region : ''), p.ok ? 'ok' : 'err'));
      h.push(b2Row(t('b2NativeProbe'), (n.ok ? 'OK' : 'FAIL') + ' · HTTP ' + (n.http_status != null ? n.http_status : '—') + ' · ' + (n.code || '—') +
        (n.bucket_matches !== null && n.bucket_matches !== undefined ? ' · ' + t('b2BucketMatch') + '=' + (n.bucket_matches ? 'true' : 'false') : ''), n.ok ? 'ok' : 'err'));
      h.push(b2Row(t('b2Repair'), (c.repaired || rp.applied ? t('b2RepairYes') : t('b2RepairNo')) + (rp.applied_kind ? ' · kind=' + rp.applied_kind : ''), (c.repaired || rp.applied) ? 'warn' : ''));
      h.push(b2Row(t('b2KeyIdShape'), b2Shape(c.key_id), c.key_id && c.key_id.pattern_ok ? 'ok' : 'warn'));
      h.push(b2Row(t('b2AppKeyShape'), b2Shape(c.app_key), c.app_key && c.app_key.pattern_ok ? 'ok' : 'warn'));
      if (c.key_id_equals_app_key) h.push('<div class="banner err">' + esc(t('b2EqualWarn')) + '</div>');
    }
    box.innerHTML = h.join('');
  }
  function renderB2Error(err) {
    var box = $('#b2Result'); if (!box) return;
    var d = (err && err.data) || {};
    var isRejected = d.error === 'b2_rejected';
    var h = ['<div class="banner err">' + esc(isRejected ? t('b2Rejected') : t('errGeneric')) + ' · <span dir="ltr">' +
      esc(String(d.code || d.error || (err && err.code) || 'error')) + '</span>' + (d.http_status ? ' · HTTP ' + esc(String(d.http_status)) : '') + '</div>'];
    if (d.key_id) h.push(b2Row(t('b2KeyIdShape'), b2Shape(d.key_id), 'warn'));
    if (d.app_key) h.push(b2Row(t('b2AppKeyShape'), b2Shape(d.app_key), 'warn'));
    if (d.candidate_kinds_tried && d.candidate_kinds_tried.length) h.push(b2Row(t('b2Candidates'), JSON.stringify(d.candidate_kinds_tried)));
    box.innerHTML = h.join('');
  }
  function loadB2() {
    if (!ME || ME.role !== 'owner') return;
    var box = $('#b2Result'); if (!box) return;
    loading(box);
    b2Api('/credentials').then(function (d) { renderB2(d); }).catch(function (e) {
      if (e && e.status === 401) return;
      box.innerHTML = '<div class="banner err">' + esc(t('b2LoadFail')) + (e && (e.code || e.status) ? ' · <span dir="ltr">' + esc(String(e.code || e.status)) + '</span>' : '') + '</div>';
    });
  }
  var b2Form = $('#b2Form');
  if (b2Form) b2Form.addEventListener('submit', function (e) {
    e.preventDefault();
    var keyId = $('#b2KeyId').value.trim(), appKey = $('#b2AppKey').value.trim();
    if (!keyId || !appKey) { toast(t('b2EmptyFields'), true); return; }
    var btn = $('#b2Activate'); btn.disabled = true;
    b2Api('/credentials', 'POST', { key_id: keyId, app_key: appKey }).then(function () {
      $('#b2KeyId').value = ''; $('#b2AppKey').value = '';
      toast(t('b2Activated')); loadB2();
    }).catch(function (err) {
      $('#b2AppKey').value = '';
      if (err && err.status === 401) return;
      renderB2Error(err); toast(t('b2Rejected'), true);
    }).then(function () { btn.disabled = false; });
  });
  var b2RefreshBtn = $('#b2Refresh'); if (b2RefreshBtn) b2RefreshBtn.addEventListener('click', loadB2);
  var b2ClearBtn = $('#b2Clear');
  if (b2ClearBtn) b2ClearBtn.addEventListener('click', function () {
    askConfirm({ title: t('b2ClearTitle'), text: t('b2ClearText'), ok: t('b2ClearOk') }).then(function (r) {
      if (!r) return;
      b2Api('/credentials', 'DELETE').then(function () {
        $('#b2KeyId').value = ''; $('#b2AppKey').value = '';
        toast(t('b2Cleared')); loadB2();
      }).catch(function (e) { if (!e || e.status !== 401) toast(t('errGeneric'), true); });
    });
  });

  /* ---------------- boot ---------------- */
  applyLang();
  if (token) {
    api('/auth/me').then(function (d) {
      ME = d.admin; ALL_PERMS = d.all_permissions || []; ROLES = d.roles || [];
      $('#login').classList.add('hidden'); $('#shell').classList.remove('hidden');
      $('#adName').textContent = ME.display_name || ME.username; refreshWho();
      $('#adAv').textContent = (ME.username || 'S').slice(0, 1).toUpperCase();
      renderNav(); go(can('dashboard.view') ? 'dashboard' : firstAllowed());
    }).catch(function () { token = null; try { sessionStorage.removeItem('socia_admin_token'); } catch (e) {} });
  }
})();
