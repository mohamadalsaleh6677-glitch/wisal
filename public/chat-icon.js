/* ==========================================================================
   SOCIA — per-user conversation icon picker (self-contained; loaded after app.js).
   Each side of a conversation picks its OWN icon for that conversation. The choice is stored
   per account and per peer, so the other participant never sees it and is never affected.
   Talks only to /api/messages/icon (+ /all) and reuses the existing toast + sheet styles.
   ========================================================================== */
(function () {
  'use strict';

  var PRESETS = ['coffee', 'book', 'plane', 'briefcase', 'ball', 'food', 'gift', 'paw', 'study', 'game', 'moon', 'chat'];
  var MAX_BYTES = 2 * 1024 * 1024;
  function svg(inner) {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">' + inner + '</svg>';
  }
  var GLYPH = {
    coffee: svg('<path d="M4 9h12v5.5A4.5 4.5 0 0 1 11.5 19h-3A4.5 4.5 0 0 1 4 14.5V9Z"/><path d="M16 10.5h1.25a2.25 2.25 0 0 1 0 4.5H16"/><path d="M8 3.5v2.5M12 3.5v2.5"/>'),
    book: svg('<path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H20v16H7.5A2.5 2.5 0 0 0 5 20.5v-16Z"/><path d="M5 20.5A2.5 2.5 0 0 1 7.5 18H20v4H7.5A2.5 2.5 0 0 1 5 19.5"/><path d="M9 6.5h7M9 10h5"/>'),
    plane: svg('<path d="M21 3 3 10.5l7 2.8L13 20l8-17Z"/><path d="m10 13.3 4.2-4.2"/>'),
    briefcase: svg('<rect x="3" y="7" width="18" height="12.5" rx="2.5"/><path d="M9 7V5.5A2 2 0 0 1 11 3.5h2a2 2 0 0 1 2 2V7"/><path d="M3 12.5h18"/>'),
    ball: svg('<circle cx="12" cy="12" r="9"/><path d="m12 7.6 4 2.9-1.5 4.7h-5L8 10.5l4-2.9Z"/><path d="M12 3v4.6M4 9.5l4 1M20 9.5l-4 1M7.3 19.8l2.2-4.6M16.7 19.8l-2.2-4.6"/>'),
    food: svg('<path d="M3.5 12h17a8.5 8.5 0 0 1-17 0Z"/><path d="M8 8.5c0-1.7 1.4-1.9 1.4-3.5M12.3 8.5c0-1.7 1.4-1.9 1.4-3.5M16.6 8.5c0-1.7 1.4-1.9 1.4-3.5"/>'),
    gift: svg('<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M5 12v7.5A1.5 1.5 0 0 0 6.5 21h11a1.5 1.5 0 0 0 1.5-1.5V12M12 8v13"/><path d="M12 8C10 8 7 7.6 7 5.5A2.5 2.5 0 0 1 12 8Zm0 0c2 0 5-.4 5-2.5A2.5 2.5 0 0 0 12 8Z"/>'),
    paw: svg('<circle cx="6.3" cy="10" r="1.9"/><circle cx="10" cy="6.4" r="1.9"/><circle cx="14" cy="6.4" r="1.9"/><circle cx="17.7" cy="10" r="1.9"/><path d="M7.7 15.4c0-2.3 1.9-3.6 4.3-3.6s4.3 1.3 4.3 3.6c0 2.4-1.9 3.6-4.3 3.6s-4.3-1.2-4.3-3.6Z"/>'),
    study: svg('<path d="m2.5 9 9.5-4.8L21.5 9 12 13.8 2.5 9Z"/><path d="M6.5 11.2V16c1.5 1.4 3.5 2 5.5 2s4-.6 5.5-2v-4.8M21.5 9v5.5"/>'),
    game: svg('<rect x="2.5" y="7.5" width="19" height="9.5" rx="4.75"/><path d="M7 10.4v3.7M5.15 12.25h3.7M15.6 11.2h.01M18 13.3h.01"/>'),
    moon: svg('<path d="M20.5 14.6A8.6 8.6 0 0 1 9.4 3.5a8.6 8.6 0 1 0 11.1 11.1Z"/>'),
    chat: svg('<path d="M21 11.6a8 8 0 0 1-11.7 7.1L4 20.2l1.5-4.6A8 8 0 1 1 21 11.6Z"/><path d="M8.5 11.5h.01M12 11.5h.01M15.5 11.5h.01"/>')
  };
  var EDIT_GLYPH = svg('<path d="M4 20h4.2L19.4 8.8a2.1 2.1 0 0 0-3-3L5.2 17 4 20Z"/><path d="m14.6 7.6 1.8 1.8"/>');
  var LOCK_GLYPH = svg('<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7"/>');
  var IMG_GLYPH = svg('<rect x="3" y="4.5" width="18" height="15" rx="3"/><circle cx="8.6" cy="9.6" r="1.6"/><path d="m4 17 4.6-4.3a1.6 1.6 0 0 1 2.2 0L20 20"/>');

  /* ---------- tiny helpers (app.js keeps its helpers private) ---------- */
  function $(s, r) { return (r || document).querySelector(s); }
  function $$(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function ls(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lang() { return ls('socia_lang') === 'en' ? 'en' : 'ar'; }
  function tok() { return ls('socia_token'); }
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
    clearTimeout(toastT); toastT = setTimeout(function () { el.className = ''; }, 2400);
  }
  function api(path, method, body, isForm) {
    var h = { Authorization: 'Bearer ' + tok() };
    var o = { method: method || 'GET', headers: h };
    if (body !== undefined && body !== null) {
      if (isForm) o.body = body;
      else { h['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    }
    return fetch(path, o);
  }
  function jsonOf(r) { return r.json().catch(function () { return null; }); }

  /* ---------- state ---------- */
  var icons = {};          // peerId (string) -> { key, url } — MY choices only
  var iconsToken = null;   // which signed-in account the map belongs to
  var loading = null;      // in-flight promise of the map load
  var sheetPeer = null;    // { id, name, username } while the picker is open
  var sel = null;          // pending picker choice: null (default) | { key } | { url } | { file, url }
  var savedSel = null;     // what is stored right now for sheetPeer
  var busy = false;
  var pendingUrl = null;   // object URL of a not-yet-saved photo (always revoked)

  function entryOf(peer) {
    var e = icons[String(peer)];
    return e && (e.key || e.url) ? e : null;
  }
  function iconHTML(e) {
    if (!e) return '';
    if (e.url) return '<span class="ci-in ci-photo"><img src="' + esc(e.url) + '" alt=""></span>';
    if (e.key && GLYPH[e.key]) return '<span class="ci-in ci-glyph">' + GLYPH[e.key] + '</span>';
    return '';
  }

  /* ---------- painting avatars (thread rows + open chat header) ---------- */
  function paint(av, e) {
    if (!av) return;
    var inner = iconHTML(e);
    if (av._ciDef == null) av._ciDef = av.innerHTML;           // remember the app's default avatar
    var cur = av.querySelector('.ci-in');
    if (!inner) {
      if (cur) av.innerHTML = av._ciDef;
      av.classList.remove('ci-on');
      av.removeAttribute('data-ci');
      return;
    }
    if (!cur || av.getAttribute('data-ci') !== inner) {
      av.innerHTML = inner;
      av.setAttribute('data-ci', inner);
    }
    av.classList.add('ci-on');
  }
  function applyList() {
    $$('#msgList .msgrow[data-uid]').forEach(function (row) {
      paint(row.querySelector('.av'), entryOf(row.getAttribute('data-uid')));
    });
  }
  function applyChat() {
    var ov = $('#ov-chat'); if (!ov || !ov.classList.contains('on')) return;
    var nameEl = $('#chatName'); if (!nameEl) return;
    var peer = nameEl.getAttribute('data-uid');
    if (!peer) return;
    paint($('#chatAv'), entryOf(peer));
    var btn = $('#ciEditBtn');
    if (btn) btn.setAttribute('aria-label', T('ciEditAria'));
  }
  var tick = null;
  function decorate() {
    if (tick) return;
    tick = setTimeout(function () { tick = null; applyList(); applyChat(); }, 20);
  }

  /* ---------- loading MY icons ---------- */
  function refresh() {
    var t = tok();
    iconsToken = t; icons = {};
    if (!t) { decorate(); return Promise.resolve(); }
    loading = api('/api/messages/icon/all').then(jsonOf).then(function (d) {
      if (tok() !== t) return;
      var next = {}, src = (d && d.icons) || {};
      Object.keys(src).forEach(function (pid) {
        var e = src[pid];
        if (e && (e.key || e.url)) next[pid] = { key: e.key || null, url: e.url || null };
      });
      icons = next; decorate();
    }).catch(function () {}).then(function () { loading = null; });
    return loading;
  }
  function ensureLoaded() {
    var t = tok();
    if (!t) { if (iconsToken !== '') { iconsToken = ''; icons = {}; decorate(); } return Promise.resolve(); }
    if (iconsToken === t && !loading) return Promise.resolve();
    if (iconsToken === t && loading) return loading;
    return refresh();
  }

  /* ---------- edit button in the chat header ---------- */
  function ensureEditBtn() {
    var head = $('.chat-head'); if (!head) return;
    if ($('#ciEditBtn', head)) return;
    var b = document.createElement('button');
    b.type = 'button'; b.id = 'ciEditBtn'; b.className = 'ci-edit-btn';
    b.innerHTML = EDIT_GLYPH;
    b.setAttribute('aria-label', T('ciEditAria'));
    head.appendChild(b);
    b.addEventListener('click', openFromChat);
  }
  function peerFromChat() {
    var nameEl = $('#chatName'), subEl = $('#chatSub');
    var name = (nameEl && nameEl.textContent) || '';
    var username = String((subEl && subEl.textContent) || '').replace(/^@/, '');
    var id = nameEl && nameEl.getAttribute('data-uid');
    if (id) return Promise.resolve({ id: String(id), name: name, username: username });
    if (!username) return Promise.resolve(null);
    // Fallback if the header carries no id yet: resolve the exact username through the public search.
    return api('/api/search?q=' + encodeURIComponent(username)).then(jsonOf).then(function (us) {
      var hit = (us || []).filter(function (u) { return String(u.username).toLowerCase() === username.toLowerCase(); })[0];
      return hit ? { id: String(hit.id), name: name, username: username } : null;
    }).catch(function () { return null; });
  }
  function openFromChat() {
    if (!tok()) { toast(T('loginFirst'), 'err'); return; }
    ensureLoaded().then(peerFromChat).then(function (peer) {
      if (!peer || !peer.id) { toast(T('ciErr'), 'err'); return; }
      openPicker(peer);
    });
  }

  /* ---------- picker sheet ---------- */
  var sheetBuilt = false;
  function buildSheet() {
    if (sheetBuilt || $('#ciSheet')) { sheetBuilt = true; return; }
    var d = document.createElement('div');
    d.className = 'sheetwrap'; d.id = 'ciSheet'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
    d.setAttribute('aria-labelledby', 'ciTitle');
    d.innerHTML =
      '<div class="sheet ci-sheet">' +
        '<div class="sheet-head">' +
          '<h3 id="ciTitle"></h3>' +
          '<button class="sheet-close" type="button" id="ciClose" aria-label="">' + svg('<path d="M6 6l12 12M18 6 6 18"/>') + '</button>' +
        '</div>' +
        '<div class="sheet-body ci-body">' +
          '<p class="ci-note" id="ciNote"></p>' +
          '<div class="ci-prev-wrap">' +
            '<span class="av ci-prev" id="ciPrev"></span>' +
            '<span class="ci-prev-meta"><b id="ciPrevLabel"></b><span id="ciPrevName"></span><span id="ciPrevSub"></span></span>' +
          '</div>' +
          '<div class="ci-grid" id="ciGrid" role="group"></div>' +
          '<div class="ci-actions">' +
            '<button class="btn ghost ci-photo-btn" type="button" id="ciPhotoBtn"></button>' +
            '<input type="file" id="ciFile" accept="image/*" hidden>' +
            '<div class="ci-row">' +
              '<button class="btn ghost" type="button" id="ciReset"></button>' +
              '<button class="btn primary" type="button" id="ciSave"></button>' +
            '</div>' +
          '</div>' +
          '<p class="ci-hint" id="ciHint"></p>' +
        '</div>' +
      '</div>';
    document.body.appendChild(d);
    $('#ciFile').addEventListener('change', onFilePicked);
    $('#ciPhotoBtn').addEventListener('click', function () { $('#ciFile').click(); });
    $('#ciSave').addEventListener('click', save);
    $('#ciReset').addEventListener('click', resetToDefault);
    $('#ciClose').addEventListener('click', closePicker);
    d.addEventListener('click', function (e) { if (e.target === d) closePicker(); });
    $('#ciGrid').addEventListener('click', function (e) {
      var b = e.target.closest('[data-ci-key]'); if (!b) return;
      dropPending();
      sel = { key: b.getAttribute('data-ci-key') };
      renderSheet();
    });
    sheetBuilt = true;
  }
  function dropPending() {
    if (pendingUrl) { try { URL.revokeObjectURL(pendingUrl); } catch (e) {} pendingUrl = null; }
  }
  function openPicker(peer) {
    buildSheet();
    sheetPeer = peer;
    var cur = entryOf(peer.id);
    savedSel = cur ? { key: cur.key || null, url: cur.url || null } : null;
    sel = savedSel ? { key: savedSel.key, url: savedSel.url } : null;
    dropPending();
    renderSheet();
    $('#ciSheet').classList.add('on');
    setTimeout(function () {
      var f = $('#ciGrid .ci-cell.on') || $('#ciClose');
      if (f) { try { f.focus(); } catch (e) {} }
    }, 60);
  }
  function closePicker() {
    var s = $('#ciSheet'); if (s) s.classList.remove('on');
    dropPending();
    sheetPeer = null; sel = null; savedSel = null;
  }
  function isDirty() {
    if (!sel) return !!savedSel;
    if (sel.file) return true;
    if (sel.key) return !(savedSel && savedSel.key === sel.key && !savedSel.url);
    if (sel.url) return !(savedSel && savedSel.url === sel.url);
    return false;
  }
  function previewCircle() {
    if (!sel) return esc(String((sheetPeer && sheetPeer.name) || '?').trim().charAt(0) || '?');
    if (sel.key && GLYPH[sel.key]) return '<span class="ci-in ci-glyph">' + GLYPH[sel.key] + '</span>';
    if (sel.url) return '<span class="ci-in ci-photo"><img src="' + esc(sel.url) + '" alt=""></span>';
    return '';
  }
  function renderSheet() {
    if (!sheetPeer) return;
    var name = sheetPeer.name || sheetPeer.username || '';
    $('#ciTitle').textContent = T('ciTitle');
    $('#ciClose').setAttribute('aria-label', T('cancel'));
    $('#ciNote').textContent = T('ciNote', { u: name });
    var prev = $('#ciPrev');
    prev.innerHTML = previewCircle();
    prev.className = 'av ci-prev' + (sel ? ' ci-on' : ' ci-def');
    var label, sub;
    if (!sel) { label = T('ciDefaultLabel'); sub = T('ciPrevDefault'); }
    else if (sel.key) { label = T('ciKey_' + sel.key); sub = T('ciPreviewPreset'); }
    else if (sel.file) { label = T('ciPhoto'); sub = T('ciPreviewUnsaved'); }
    else { label = T('ciPhoto'); sub = T('ciPreviewPhoto'); }
    $('#ciPrevLabel').textContent = T('ciPreviewLabel') + ' · ' + label;
    $('#ciPrevName').textContent = name;
    $('#ciPrevSub').textContent = sub;
    $('#ciGrid').setAttribute('aria-label', T('ciChoosePreset'));
    $('#ciGrid').innerHTML = PRESETS.map(function (k) {
      var on = !!(sel && sel.key === k);
      return '<button class="ci-cell' + (on ? ' on' : '') + '" type="button" data-ci-key="' + k + '" aria-pressed="' + (on ? 'true' : 'false') +
        '" title="' + esc(T('ciKey_' + k)) + '" aria-label="' + esc(T('ciKey_' + k)) + '">' + GLYPH[k] + '</button>';
    }).join('');
    $('#ciPhotoBtn').innerHTML = IMG_GLYPH + '<span>' + esc(T('ciPhoto')) + '</span>';
    $('#ciReset').textContent = T('ciReset');
    var dirty = isDirty();
    var saveBtn = $('#ciSave');
    saveBtn.textContent = busy ? T('ciUploading') : T('ciSave');
    saveBtn.disabled = busy || !dirty;
    $('#ciReset').disabled = busy || !savedSel;
    $('#ciPhotoBtn').disabled = busy;
    $('#ciHint').innerHTML = LOCK_GLYPH + '<span>' + esc(T('ciPhotoHint')) + '</span>';
  }
  function onFilePicked(e) {
    var f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    var type = String(f.type || '').toLowerCase();
    if (!/^image\//.test(type) && !/\.(png|jpe?g|webp|gif|avif|heic|heif|bmp)$/i.test(f.name || '')) { toast(T('ciErrType'), 'err'); return; }
    if (f.size > MAX_BYTES) { toast(T('ciErrSize'), 'err'); return; }
    dropPending();
    pendingUrl = URL.createObjectURL(f);
    sel = { file: f, url: pendingUrl };
    renderSheet();
  }
  function applySaved(entry) {
    if (!sheetPeer) return;
    if (entry) icons[sheetPeer.id] = { key: entry.key || null, url: entry.url || null };
    else delete icons[sheetPeer.id];
    decorate();
    if ($('#ov-chat').classList.contains('on')) setTimeout(applyChat, 30);
  }
  function save() {
    if (busy || !sheetPeer) return;
    if (!isDirty()) { closePicker(); return; }
    if (!sel) { resetToDefault(); return; }
    var peerId = sheetPeer.id, t = tok();
    busy = true; renderSheet();
    var p;
    if (sel.key) {
      p = api('/api/messages/icon', 'PUT', { with: Number(peerId), icon_key: sel.key }).then(function (r) {
        return jsonOf(r).then(function (d) { return { ok: r.ok, status: r.status, data: d }; });
      });
    } else if (sel.file) {
      var fd = new FormData();
      fd.append('with', peerId);
      fd.append('media', sel.file, sel.file.name || 'icon.png');
      p = api('/api/messages/icon', 'POST', fd, true).then(function (r) {
        return jsonOf(r).then(function (d) { return { ok: r.ok, status: r.status, data: d }; });
      });
    } else { busy = false; renderSheet(); return; }
    p.then(function (res) {
      busy = false;
      if (tok() !== t) { closePicker(); return; }
      if (!res.ok || !res.data) {
        if (res.status === 413) toast(T('ciErrSize'), 'err');
        else if (res.status === 415) toast(T('ciErrType'), 'err');
        else toast(T('ciErr'), 'err');
        renderSheet(); return;
      }
      applySaved({ key: res.data.icon_key || null, url: res.data.icon_url || null });
      toast(T('ciSaved'), 'ok');
      closePicker();
    }).catch(function () { busy = false; toast(T('ciErr'), 'err'); renderSheet(); });
  }
  function resetToDefault() {
    if (busy || !sheetPeer) return;
    var peerId = sheetPeer.id, t = tok();
    busy = true; renderSheet();
    api('/api/messages/icon?with=' + encodeURIComponent(peerId), 'DELETE').then(jsonOf).then(function (d) {
      busy = false;
      if (tok() !== t) { closePicker(); return; }
      applySaved(null);
      toast(T('ciResetDone'), 'ok');
      closePicker();
    }).catch(function () { busy = false; toast(T('ciErr'), 'err'); renderSheet(); });
  }

  /* ---------- observers + boot ---------- */
  function observe(el, opts) { if (el) new MutationObserver(decorate).observe(el, opts); }
  function boot() {
    buildSheet();
    ensureEditBtn();
    observe($('#msgList'), { childList: true, subtree: true });
    observe($('#ov-msgs'), { attributes: true, attributeFilter: ['class'] });
    observe($('#ov-chat'), { attributes: true, attributeFilter: ['class'] });
    observe($('#chatName'), { attributes: true, attributeFilter: ['data-uid'] });
    observe($('#chatAv'), { childList: true });
    // language switches re-render the chat header: refresh the edit button label
    document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('.lang-btn, [data-act="lang"], #langBtn')) setTimeout(decorate, 40);
    }, true);
    ensureLoaded();
    decorate();
    // login / logout / token change (app.js keeps its auth state private): cheap poll of one string
    setInterval(function () { ensureLoaded(); }, 2000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) ensureLoaded(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  // Small public surface for verification scripts (not used by the app itself).
  window.__sociaChatIcon = { refresh: refresh, decorate: decorate, icons: function () { return icons; } };
})();
