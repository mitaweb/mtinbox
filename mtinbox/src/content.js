/*
 * mtinbox - content script
 *
 * A quick-send assistant for the Facebook / Meta Business Suite inbox.
 * It NEVER calls Facebook APIs, reads cookies, or modifies request headers.
 * It fills the visible chat composer and clicks the page's own Send button once per
 * customer, through the normal page UI. The user starts everything explicitly:
 *   - "Điền & gửi": one customer, one Send click.
 *   - "Tự động gửi": a user-confirmed batch that opens each pending customer in turn,
 *     fills + sends once, waits for confirmation, pauses, then moves on. It stops at
 *     the first sign of trouble (wrong thread name, dirty composer, missing/unfinished
 *     images, unconfirmed send) and never clicks Send twice for the same message.
 */
(function () {
  'use strict';

  var Core = globalThis.MtInboxCore;
  if (!Core) return;
  if (window.top !== window) return;

  var HOST_ID = 'mtinbox-host';
  if (document.getElementById(HOST_ID)) return;

  var STORAGE_KEY = 'mtinbox_state_v1';
  var ATTACHMENTS_KEY = 'mtinbox_attachments_v1';
  // Batch progress lives in sessionStorage so a run survives the page navigation
  // to the next customer's thread URL (same tab only, cleared when the tab closes).
  var BATCH_SESSION_KEY = 'mtinbox_batch_v1';
  var BATCH_MIN_DELAY_SEC = 3;
  var BATCH_MAX_DELAY_SEC = 300;
  var BATCH_DEFAULT_DELAY_SEC = 6;
  var BATCH_DEFAULT_MAX = 30;
  var BATCH_MAX_LIMIT = 5000;
  var BATCH_SEND_CONFIRM_MS = 9000;
  var BATCH_OPEN_TIMEOUT_MS = 14000;
  var STATUS = Core.STATUS;
  var MAX_ATTACHMENTS = 5;
  var MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
  var MAX_BACKUP_FILE_BYTES = 60 * 1024 * 1024;
  var ATTACHMENT_TYPES = { 'image/png': true, 'image/jpeg': true, 'image/webp': true, 'image/gif': true };

  var STATUS_META = {
    pending: { label: 'Chờ gửi', short: '•', cls: 'pending' },
    sent: { label: 'Đã gửi', short: '✓', cls: 'sent' },
    error: { label: 'Lỗi', short: '!', cls: 'error' },
    skipped: { label: 'Bỏ qua', short: '→', cls: 'skipped' }
  };

  var TOKEN_KEY = 'mtinbox_token_v1';
  var TOKEN_BATCH_KEY = 'mtinbox_token_batch_v1';
  var GRAPH_BASE_KEY = 'mtinbox_graph_base_v1';

  var SVG = {
    minus: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>',
    open: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 17 17 7"/><path d="M9 7h8v8"/></svg>',
    edit: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L18.5 9.5a2.12 2.12 0 0 0-3-3L5 17v3Z"/><path d="m13.5 6.5 3 3"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="m6 7 1 13h10l1-13"/></svg>'
  };

  var state = {
    customers: [],
    template: '',
    attachments: [],
    activeId: null,
    autoNext: true,
    batchDelaySec: BATCH_DEFAULT_DELAY_SEC,
    batchMax: BATCH_DEFAULT_MAX,
    // Saved in-progress batch (which customers of the planned run are still
    // waiting) so "Tiếp tục gửi" can pick up after Stop, an error, a reload or
    // closing/reopening the tab. Never auto-starts on its own.
    batchCheckpoint: null,
    panelOpen: false,
    userToggledPanel: false
  };

  var ui = {
    tab: 'compose',
    liveName: '',
    liveNameEdited: false,
    lastUrl: location.href,
    lastEvent: null,
    busy: false,
    addDraft: '',
    scanSummary: '',
    ioStatus: ''
  };

  var scan = {
    active: false,
    cancel: false,
    found: 0,
    added: 0,
    dupes: 0,
    rounds: 0,
    container: null
  };

  var pendingSend = null;
  var batchRun = null;
  var sendWatchTimer = null;
  var navTimer = null;
  var toastTimer = null;
  var saveTimer = null;
  var pendingPanelToggle = false;

  var host = null;
  var shadow = null;
  var panelEl = null;
  var tabsEl = null;
  var viewEl = null;
  var liveLineEl = null;
  var toastEl = null;

  var liveInputEl = null;
  var templateEl = null;
  var previewEl = null;
  var targetBoxEl = null;
  var eventEl = null;

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    var r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    var cs;
    try { cs = getComputedStyle(el); } catch (e) { return false; }
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' && parseFloat(cs.opacity || '1') > 0.01;
  }

  function isInboxUrl() {
    return /(\/latest\/inbox|\/inbox(\/|\?|$)|messenger|messages|messaging)/i.test(location.pathname + location.search);
  }

  function findCustomer(id) {
    for (var i = 0; i < state.customers.length; i++) {
      if (state.customers[i].id === id) return state.customers[i];
    }
    return null;
  }

  function getActive() {
    return state.activeId ? findCustomer(state.activeId) : null;
  }

  function countStatuses() {
    var counts = { pending: 0, sent: 0, error: 0, skipped: 0, total: state.customers.length };
    state.customers.forEach(function (c) {
      if (counts[c.status] != null) counts[c.status] += 1;
      else counts.pending += 1;
    });
    return counts;
  }

  function statusMeta(status) {
    return STATUS_META[status] || STATUS_META.pending;
  }

  function customerDisplayName(c, index) {
    if (c && c.name) return c.name;
    return index != null ? 'Khách #' + (index + 1) : 'Khách';
  }

  function sanitizeAvatarUrl(raw) {
    var u = String(raw || '').trim();
    if (!u || u.length > 120000) return '';
    if (/^data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(u)) return u;
    if (!/^https?:\/\//i.test(u) || u.length > 2000) return '';
    return u;
  }

  function sanitizeAttachment(a) {
    var c = Core.cleanAttachment(a);
    if (!c || !ATTACHMENT_TYPES[c.type]) return null;
    return c;
  }

  // Turn a stored image (data URL) back into a File the page's own uploader
  // can take, exactly as if the user had picked/pasted that image.
  function attachmentToFile(att) {
    var parts = String(att && att.dataUrl || '').split(',');
    if (parts.length < 2) return null;
    var mime = (parts[0].match(/^data:([^;]+);base64/i) || [])[1] || att.type || 'image/png';
    try {
      var bin = atob(parts[1].replace(/\s+/g, ''));
      var arr = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return new File([arr], att.name || 'image', { type: mime });
    } catch (e) {
      return null;
    }
  }

  function readFileAsDataUrl(file) {
    return new Promise(function (resolve) {
      try {
        var fr = new FileReader();
        fr.onload = function () { resolve(String(fr.result || '')); };
        fr.onerror = function () { resolve(''); };
        fr.readAsDataURL(file);
      } catch (e) { resolve(''); }
    });
  }

  function imageFilesFrom(fileList) {
    var out = [];
    if (!fileList) return out;
    for (var i = 0; i < fileList.length; i++) {
      var f = fileList[i];
      if (f && /^image\//i.test(f.type || '')) out.push(f);
    }
    return out;
  }

  function imageFilesFromDataTransfer(dt) {
    if (!dt) return [];
    var out = imageFilesFrom(dt.files);
    if (!out.length && dt.items) {
      for (var i = 0; i < dt.items.length; i++) {
        var it = dt.items[i];
        if (!it || it.kind !== 'file' || !/^image\//i.test(it.type || '')) continue;
        var f = null;
        try { f = it.getAsFile(); } catch (e) {}
        if (f) out.push(f);
      }
    }
    return out;
  }

  function dataTransferHasFiles(dt) {
    if (!dt) return false;
    if (dt.files && dt.files.length) return true;
    var types = dt.types || [];
    for (var i = 0; i < types.length; i++) {
      if (String(types[i]).toLowerCase() === 'files') return true;
    }
    return false;
  }

  function formatBytes(n) {
    var b = Number(n) || 0;
    if (b >= 1024 * 1024) return (Math.round((b / (1024 * 1024)) * 10) / 10) + ' MB';
    return Math.max(1, Math.round(b / 1024)) + ' KB';
  }

  function customerInitial(c, index) {
    var name = Core.normalizeSpace(customerDisplayName(c, index));
    if (!name) return '?';
    var parts = name.split(' ');
    return parts[parts.length - 1].slice(0, 1).toUpperCase();
  }

  function customerAvatarHtml(c, index, small) {
    var initial = customerInitial(c, index);
    var src = sanitizeAvatarUrl(c && c.avatar);
    return '<span class="mt-avatar' + (small ? ' is-sm' : '') + '" aria-hidden="true">' +
      '<span class="mt-avatar-letter">' + esc(initial) + '</span>' +
      (src ? '<img class="mt-avatar-img" src="' + esc(src) + '" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">' : '') +
    '</span>';
  }

  /* ------------------------------------------------------------------ */
  /* Storage                                                             */
  /* ------------------------------------------------------------------ */

  function loadState() {
    return new Promise(function (resolve) {
      var settled = false;
      function finish(res) {
        if (settled) return;
        settled = true;
        if (res) {
          if (res[STORAGE_KEY]) applyLoaded(res[STORAGE_KEY]);
          if (Array.isArray(res[ATTACHMENTS_KEY])) {
            state.attachments = res[ATTACHMENTS_KEY].map(sanitizeAttachment).filter(Boolean).slice(0, MAX_ATTACHMENTS);
          }
        }
        resolve();
      }
      try {
        var maybe = chrome.storage.local.get([STORAGE_KEY, ATTACHMENTS_KEY], finish);
        if (maybe && typeof maybe.then === 'function') maybe.then(finish, function () { finish(null); });
      } catch (e) {
        finish(null);
      }
    });
  }

  function applyLoaded(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (Array.isArray(saved.customers)) {
      state.customers = saved.customers.map(function (c) {
        if (!c || !c.id) return null;
        var clean = Core.cleanCustomer(c);
        if (!clean) return null;
        clean.avatar = sanitizeAvatarUrl(clean.avatar);
        clean.locator = clean.locator && clean.locator.key ? clean.locator : null;
        clean.status = STATUS_META[clean.status] ? clean.status : STATUS.PENDING;
        return clean;
      }).filter(Boolean);
    }
    if (typeof saved.template === 'string') state.template = saved.template;
    if (typeof saved.autoNext === 'boolean') state.autoNext = saved.autoNext;
    if (typeof saved.batchDelaySec === 'number' && isFinite(saved.batchDelaySec)) state.batchDelaySec = saved.batchDelaySec;
    if (typeof saved.batchMax === 'number' && isFinite(saved.batchMax)) state.batchMax = saved.batchMax;
    var savedBatch = normalizeBatchCheckpoint(saved.batchCheckpoint);
    state.batchCheckpoint = savedBatch && batchPendingEligibleIds(savedBatch.pendingIds).length ? savedBatch : null;
    if (typeof saved.panelOpen === 'boolean') state.panelOpen = saved.panelOpen;
    if (typeof saved.userToggledPanel === 'boolean') state.userToggledPanel = saved.userToggledPanel;
    if (saved.activeId && state.customers.some(function (c) { return c.id === saved.activeId; })) {
      state.activeId = saved.activeId;
    } else {
      state.activeId = null;
    }
  }

  function persistNow() {
    clearTimeout(saveTimer);
    saveTimer = null;
    try {
      var payload = {};
      payload[STORAGE_KEY] = {
        customers: state.customers,
        template: state.template,
        activeId: state.activeId,
        autoNext: state.autoNext,
        batchDelaySec: state.batchDelaySec,
        batchMax: state.batchMax,
        batchCheckpoint: state.batchCheckpoint,
        panelOpen: state.panelOpen,
        userToggledPanel: state.userToggledPanel
      };
      chrome.storage.local.set(payload);
    } catch (e) { /* extension reloaded while the page is open */ }
  }

  function saveState() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(persistNow, 100);
  }

  // Attachments are kept under their own storage key so saving the template on
  // every keystroke never has to rewrite the image data.
  function saveAttachments() {
    try {
      var payload = {};
      payload[ATTACHMENTS_KEY] = state.attachments;
      var ret = chrome.storage.local.set(payload, function () {
        try {
          if (chrome.runtime && chrome.runtime.lastError) console.warn('[mtinbox] attachments save', chrome.runtime.lastError.message);
        } catch (e) {}
      });
      if (ret && typeof ret.catch === 'function') {
        ret.catch(function (e) { console.warn('[mtinbox] attachments save failed', e); });
      }
    } catch (e) { /* extension reloaded while the page is open */ }
  }

  /* ------------------------------------------------------------------ */
  /* Shell                                                               */
  /* ------------------------------------------------------------------ */

  function buildShell(cssText) {
    host = document.createElement('div');
    host.id = HOST_ID;
    shadow = host.attachShadow({ mode: 'open' });

    var style = document.createElement('style');
    style.textContent = cssText || '';
    shadow.appendChild(style);

    var wrap = document.createElement('div');
    wrap.className = 'mt-root';
    wrap.innerHTML = [
      '<aside class="mt-panel" hidden aria-label="mtinbox">',
        '<header class="mt-head">',
          '<div class="mt-brand">',
            '<span class="mt-logo">mt</span>',
            '<div class="mt-brand-text">',
              '<div class="mt-name">mtinbox' + (function () {
                try { return ' <span class="mt-ver" title="Phiên bản extension đang chạy">v' + esc(chrome.runtime.getManifest().version) + '</span>'; } catch (e) { return ''; }
              })() + '</div>',
              '<div class="mt-live" id="mt-live-line">Đang mở: —</div>',
            '</div>',
          '</div>',
          '<button type="button" class="mt-iconbtn" data-action="collapse" title="Thu nhỏ">' + SVG.minus + '</button>',
        '</header>',
        '<nav class="mt-tabs" id="mt-tabs"></nav>',
        '<main class="mt-view" id="mt-view"></main>',
        '<div class="mt-toast" id="mt-toast" hidden></div>',
      '</aside>'
    ].join('');
    shadow.appendChild(wrap);

    (document.body || document.documentElement).appendChild(host);

    panelEl = shadow.querySelector('.mt-panel');
    tabsEl = shadow.getElementById('mt-tabs');
    viewEl = shadow.getElementById('mt-view');
    liveLineEl = shadow.getElementById('mt-live-line');
    toastEl = shadow.getElementById('mt-toast');

    shadow.addEventListener('click', onClick);
    shadow.addEventListener('input', onInput);
    shadow.addEventListener('change', onChange);
    shadow.addEventListener('error', function (e) {
      var t = e.target;
      if (t && t.classList && t.classList.contains('mt-avatar-img') && t.parentNode) {
        t.style.display = 'none';
        t.parentNode.classList.add('is-broken');
      }
    }, true);
    shadow.addEventListener('paste', onPaste);
    shadow.addEventListener('dragover', function (e) {
      if (dataTransferHasFiles(e.dataTransfer) && imageFilesFromDataTransfer(e.dataTransfer).length) {
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'copy'; } catch (err) {}
      } else if (dataTransferHasFiles(e.dataTransfer) && ui.tab === 'compose') {
        // During dragover Chrome may hide the file entries; still allow dropping on the compose tab.
        e.preventDefault();
      }
    });
    shadow.addEventListener('drop', function (e) {
      if (batchActive()) {
        e.preventDefault();
        toast('Đang tự động gửi — bấm “Dừng tự động” nếu anh muốn thêm ảnh.', 'warn');
        return;
      }
      var files = imageFilesFromDataTransfer(e.dataTransfer);
      if (!files.length) {
        if (dataTransferHasFiles(e.dataTransfer) && ui.tab === 'compose') {
          e.preventDefault();
          toast('Chỉ chèn được file ảnh (PNG/JPG/WEBP/GIF).', 'warn');
        }
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      addImageFiles(files);
    });
  }

  function togglePanelFromAction() {
    if (!panelEl) {
      pendingPanelToggle = !pendingPanelToggle;
      return;
    }
    state.panelOpen = !state.panelOpen;
    state.userToggledPanel = true;
    persistNow();
    applyPanelVisibility();
    if (state.panelOpen) {
      ui.liveName = ui.liveNameEdited ? ui.liveName : detectConversationName();
      renderView();
    }
  }

  function applyPanelVisibility() {
    if (!panelEl) return;
    panelEl.hidden = !state.panelOpen;
  }

  function toast(text, type) {
    if (!toastEl) return;
    clearTimeout(toastTimer);
    toastEl.textContent = text;
    toastEl.className = 'mt-toast is-' + (type || 'info');
    toastEl.hidden = false;
    toastTimer = setTimeout(function () { toastEl.hidden = true; }, 4200);
  }

  function setEvent(type, text) {
    ui.lastEvent = { type: type || 'info', text: text, ts: Date.now() };
    renderEvent();
  }

  function renderEvent() {
    if (!eventEl) return;
    var ev = ui.lastEvent;
    if (!ev) {
      eventEl.className = 'mt-event';
      eventEl.textContent = 'Sẵn sàng. Anh mở hội thoại rồi bấm “Điền & gửi” cho một khách — hoặc bấm “Tự động gửi … khách” để em tự mở, điền và gửi lần lượt từng khách.';
      return;
    }
    eventEl.className = 'mt-event is-' + ev.type;
    eventEl.textContent = ev.text;
  }

  function renderLiveLine() {
    if (!liveLineEl) return;
    liveLineEl.textContent = 'Đang mở: ' + (ui.liveName || 'chưa nhận diện được');
    liveLineEl.title = ui.liveName || '';
  }

  /* ------------------------------------------------------------------ */
  /* Events                                                              */
  /* ------------------------------------------------------------------ */

  function onClick(e) {
    var path = (typeof e.composedPath === 'function') ? e.composedPath() : [];
    var el = null;
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (node && node.dataset && node.dataset.action) { el = node; break; }
    }
    if (!el) return;
    var action = el.dataset.action;
    var id = el.dataset.id || '';

    if (tokenBatchActive() && action !== 'token-batch-stop' && action !== 'tab' && action !== 'collapse') {
      toast('Đang gửi bằng token — bấm “Dừng gửi token” nếu anh muốn thao tác khác.', 'warn');
      return;
    }

    // While a batch is running the queue, template, images and statuses are
    // locked so nothing can change under the loop between opening a thread and
    // clicking Send. Only viewing tabs, collapsing the panel and Stop are allowed.
    if (batchActive() && action !== 'batch-stop' && action !== 'tab' && action !== 'collapse') {
      toast('Đang tự động gửi — bấm “Dừng tự động” nếu anh muốn thao tác khác.', 'warn');
      return;
    }

    switch (action) {
      case 'token-toggle': {
        var ti = shadow && shadow.getElementById('mt-token-input');
        if (ti) {
          var show = ti.type === 'password';
          ti.type = show ? 'text' : 'password';
          el.textContent = show ? 'Ẩn' : 'Hiện';
        }
        break;
      }
      case 'token-save': handleTokenSave(); break;
      case 'token-check': handleTokenCheck(); break;
      case 'token-pages': handleTokenPages(); break;
      case 'token-clear': handleTokenClear(); break;
      case 'token-batch-start':
        handleTokenBatchStart().catch(function (e) {
          setEvent('warn', 'Lỗi gửi bằng token: ' + String((e && e.message) || e));
          ui.busy = false;
          tokenBatchRun = null;
          renderView();
        });
        break;
      case 'token-batch-stop': handleTokenBatchStop(); break;
      case 'token-batch-new': handleTokenBatchNew(); break;
      case 'batch-start':
        handleBatchStart(false);
        break;
      case 'batch-new':
        handleBatchStart(true);
        break;
      case 'batch-stop':
        handleBatchStop();
        break;
      case 'collapse':
        state.panelOpen = false;
        state.userToggledPanel = true;
        saveState();
        applyPanelVisibility();
        break;
      case 'tab':
        ui.tab = el.dataset.tab || 'compose';
        renderView();
        break;
      case 'fill':
        handleFill(false);
        break;
      case 'fill-send':
        handleFill(true);
        break;
      case 'skip':
        handleSkip();
        break;
      case 'next':
        handleNext();
        break;
      case 'add-bulk':
        handleAddBulk();
        break;
      case 'add-current':
        handleAddCurrent();
        break;
      case 'scan-threads':
        handleScanThreads();
        break;
      case 'stop-scan':
        if (scan.active) {
          scan.cancel = true;
          updateScanProgress();
        }
        break;
      case 'select':
        if (id) { state.activeId = id; saveState(); renderView(); }
        break;
      case 'open':
        openCustomer(id);
        break;
      case 'rename':
        renameCustomer(id);
        break;
      case 'delete':
        deleteCustomer(id);
        break;
      case 'cycle-status':
        cycleStatus(id);
        break;
      case 'clear-active':
        state.activeId = null;
        saveState();
        renderView();
        break;
      case 'copy-sent':
        copySentList();
        break;
      case 'export-csv':
        exportCsv();
        break;
      case 'export-file':
        exportBackup();
        break;
      case 'import-file':
        triggerImportFile();
        break;
      case 'pick-image':
        pickImageFiles();
        break;
      case 'remove-image':
        removeImage(id);
        break;
      case 'clear-images':
        clearImages();
        break;
      case 'reset-sent':
        resetSent();
        break;
      case 'clear-all':
        clearAll();
        break;
      default:
        break;
    }
  }

  function onInput(e) {
    var t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'mt-token-input' || t.id === 'mt-page-id-input') {
      if (batchActive() || tokenBatchActive()) return;
      if (t.id === 'mt-token-input') {
        var tv = String(t.value || '').trim();
        tokenCreds.token = tv;
        tokenCreds.baseToken = tv;
        tokenCreds.pageId = '';
        tokenCreds.pageName = '';
        tokenUi.pages = [];
        tokenUi.pagesBase = '';
        var pi = shadow && shadow.getElementById('mt-page-id-input');
        if (pi) pi.value = '';
      } else {
        var pv = String(t.value || '').replace(/[^0-9]/g, '');
        tokenCreds.pageId = pv;
        tokenCreds.pageName = '';
      }
      clearTimeout(tokenSaveTimer);
      tokenSaveTimer = setTimeout(function () { writeTokenCreds(); }, 400);
      return;
    }
    if (batchActive()) return;
    if (t.id === 'mt-live-name') {
      ui.liveName = t.value;
      ui.liveNameEdited = true;
      renderLiveLine();
      if (ui.tab === 'compose') {
        updateTargetBox();
        updateComposePreview();
      }
    } else if (t.id === 'mt-template') {
      state.template = t.value;
      saveState();
      updateComposePreview();
    } else if (t.id === 'mt-bulk-input') {
      ui.addDraft = t.value;
    } else if (t.id === 'mt-batch-delay' || t.id === 'mt-batch-max') {
      var n = Number(t.value);
      if (isFinite(n)) {
        if (t.id === 'mt-batch-delay') state.batchDelaySec = n;
        else state.batchMax = n;
        saveState();
      }
      refreshBatchLabels();
    }
  }

  function onPaste(e) {
    if (batchActive()) return;
    var files = imageFilesFromDataTransfer(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    addImageFiles(files);
  }

  function onChange(e) {
    var t = e.target;
    if (!t || !t.id) return;
    if (t.id === 'mt-page-select') {
      if (batchActive() || tokenBatchActive()) return;
      handleTokenPageSelect(t.value);
      return;
    }
    if (batchActive()) return;
    if (t.id === 'mt-auto-next') {
      state.autoNext = !!t.checked;
      saveState();
    } else if (t.id === 'mt-batch-delay') {
      state.batchDelaySec = batchDelayMs() / 1000;
      saveState();
      if (t.value !== String(state.batchDelaySec)) t.value = String(state.batchDelaySec);
      refreshBatchLabels();
    } else if (t.id === 'mt-batch-max') {
      state.batchMax = batchMaxCount();
      saveState();
      if (t.value !== String(state.batchMax)) t.value = String(state.batchMax);
      refreshBatchLabels();
    } else if (t.id === 'mt-import-file') {
      var file = t.files && t.files[0];
      try { t.value = ''; } catch (err) {}
      if (file) importBackupFile(file);
    } else if (t.id === 'mt-image-input') {
      var files = [];
      for (var i = 0; i < (t.files ? t.files.length : 0); i++) files.push(t.files[i]);
      try { t.value = ''; } catch (err) {}
      if (files.length) addImageFiles(files);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Rendering                                                           */
  /* ------------------------------------------------------------------ */

  function renderTabs() {
    var counts = countStatuses();
    var tabs = [
      { id: 'compose', label: 'Soạn tin', badge: '' },
      { id: 'customers', label: 'Khách', badge: counts.total ? String(counts.total) : '' },
      { id: 'results', label: 'Kết quả', badge: counts.sent ? String(counts.sent) : '' }
    ];
    tabsEl.innerHTML = tabs.map(function (t) {
      return '<button type="button" class="mt-tab' + (ui.tab === t.id ? ' is-active' : '') + '" data-action="tab" data-tab="' + t.id + '">' +
        '<span>' + t.label + '</span>' +
        (t.badge !== '' ? '<span class="mt-badge">' + esc(t.badge) + '</span>' : '') +
      '</button>';
    }).join('');
  }

  function renderView() {
    if (!viewEl) return;
    renderTabs();
    renderLiveLine();
    if (ui.tab === 'compose') renderCompose();
    else if (ui.tab === 'customers') renderCustomers();
    else renderResults();
  }

  function renderCompose() {
    var active = getActive();
    liveInputEl = null;
    templateEl = null;
    previewEl = null;
    targetBoxEl = null;
    eventEl = null;

    viewEl.innerHTML = [
      '<section class="mt-section">',
        '<label class="mt-label" for="mt-live-name">Tên khách đang mở <span class="mt-hint">{full_name} lấy tên này</span></label>',
        '<input id="mt-live-name" class="mt-input" type="text" autocomplete="off" spellcheck="false" placeholder="Chưa nhận diện được — anh nhập tên khách" value="' + esc(ui.liveName) + '">',
        '<div id="mt-target-box"></div>',
      '</section>',
      '<section class="mt-section">',
        '<label class="mt-label" for="mt-template">Nội dung tin nhắn</label>',
        '<textarea id="mt-template" class="mt-textarea" rows="5" placeholder="Chào {full_name}, ...">' + esc(state.template) + '</textarea>',
      '</section>',
      '<section class="mt-section">',
        '<div class="mt-label">Chèn hình ảnh <span class="mt-hint">tối đa ' + MAX_ATTACHMENTS + ' ảnh · ' + Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024)) + ' MB/ảnh</span></div>',
        '<div class="mt-attach-box" id="mt-attach-box">' + attachBoxHtml() + '</div>',
      '</section>',
      '<section class="mt-section">',
        '<div class="mt-label">Xem trước</div>',
        '<div class="mt-preview" id="mt-preview"></div>',
      '</section>',
      // Có ảnh hay không cũng có 2 lựa chọn: "Điền & gửi" (tự bấm Gửi một lần,
      // chỉ khi ảnh đã đủ + tải xong) hoặc "Chỉ điền vào ô chat" để tự kiểm tra.
      '<div class="mt-actions">' +
        '<button type="button" class="mt-btn mt-btn-primary" data-action="fill-send">Điền &amp; gửi</button>' +
        '<button type="button" class="mt-btn" data-action="fill">Chỉ điền vào ô chat</button>' +
      '</div>',
      '<div class="mt-actions mt-actions-sub">',
        '<button type="button" class="mt-btn mt-btn-ghost" data-action="skip">Bỏ qua khách</button>',
        '<button type="button" class="mt-btn mt-btn-ghost" data-action="next">' + (active ? 'Khách tiếp theo →' : 'Mở khách đầu tiên →') + '</button>',
      '</div>',
      '<label class="mt-check"><input type="checkbox" id="mt-auto-next"' + (state.autoNext ? ' checked' : '') + '><span>Tự mở hội thoại của khách kế tiếp sau khi gửi xong</span></label>',
      batchBoxHtml(),
      tokenBoxHtml(),
      '<div class="mt-event" id="mt-event"></div>'
    ].join('');

    liveInputEl = shadow.getElementById('mt-live-name');
    templateEl = shadow.getElementById('mt-template');
    previewEl = shadow.getElementById('mt-preview');
    targetBoxEl = shadow.getElementById('mt-target-box');
    eventEl = shadow.getElementById('mt-event');

    updateTargetBox();
    updateComposePreview();
    renderEvent();
    setBusy(ui.busy);
  }

  function attachBoxHtml() {
    var has = state.attachments.length > 0;
    var thumbs = has
      ? '<div class="mt-attach-grid">' + state.attachments.map(function (a) {
          return '<div class="mt-attach-item" title="' + esc(a.name) + '">' +
            '<img class="mt-attach-thumb" src="' + esc(a.dataUrl) + '" alt="">' +
            '<button type="button" class="mt-attach-x" data-action="remove-image" data-id="' + esc(a.id) + '" title="Bỏ ảnh này" aria-label="Bỏ ảnh ' + esc(a.name) + '">×</button>' +
            '<div class="mt-attach-name">' + esc(a.name) + '</div>' +
          '</div>';
        }).join('') + '</div>'
      : '<div class="mt-attach-empty">Chưa chèn ảnh nào.<br>Bấm <b>“+ Chèn ảnh”</b> để chọn từ máy hoặc dán ảnh (<b>Ctrl+V</b>) ngay tại đây.</div>';
    return thumbs +
      '<div class="mt-actions">' +
        '<button type="button" class="mt-btn' + (has ? '' : ' mt-btn-attach') + '" data-action="pick-image" id="mt-pick-image">+ Chèn ảnh</button>' +
        (has ? '<button type="button" class="mt-btn mt-btn-ghost" data-action="clear-images">Bỏ hết ảnh</button>' : '') +
      '</div>' +
      '<input type="file" id="mt-image-input" class="mt-hidden-file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden tabindex="-1" aria-hidden="true">' +
      '<div class="mt-note">' + (has
        ? '<b>Có ảnh:</b> bấm <b>“Điền &amp; gửi”</b> — em đính ảnh, chờ ảnh tải xong và đủ số ảnh rồi mới điền chữ và bấm Gửi một lần. Thiếu ảnh hoặc ảnh chưa xong em không gửi. Muốn tự kiểm tra thì bấm <b>“Chỉ điền vào ô chat”</b>. Ảnh giữ nguyên cho tới khi anh bỏ.'
        : 'Ảnh được đính kèm vào ô chat cùng tin nhắn; khi bấm “Điền &amp; gửi”, em chờ ảnh tải xong và đủ số ảnh mới bấm Gửi.') + '</div>';
  }

  /* ------------------------------------------------------------------ */
  /* Batch auto-send: UI helpers                                         */
  /* ------------------------------------------------------------------ */

  function batchActive() {
    return !!(batchRun && !batchRun.cancel);
  }

  function batchDelayMs() {
    var s = Number(state.batchDelaySec);
    if (!isFinite(s)) s = BATCH_DEFAULT_DELAY_SEC;
    s = Math.max(BATCH_MIN_DELAY_SEC, Math.min(BATCH_MAX_DELAY_SEC, Math.round(s)));
    return s * 1000;
  }

  function batchMaxCount() {
    var n = Number(state.batchMax);
    if (!isFinite(n)) n = BATCH_DEFAULT_MAX;
    n = Math.floor(n);
    if (n < 0) n = 0;
    if (n > BATCH_MAX_LIMIT) n = BATCH_MAX_LIMIT;
    return n;
  }

  // A batch target needs a real, comparable name: the live thread header is
  // compared with it right before attaching, filling and clicking Send, so
  // placeholder names ("Messenger User", "Người dùng Facebook") are skipped.
  function isBatchNameUsable(name) {
    var n = Core.normalizeSpace(String(name || ''));
    if (n.length < 2) return false;
    if (isPlaceholderRowName(n)) return false;
    if (/^(khách|khach|khách hàng|khach hang|facebook user|nguoi dung facebook|unknown|n\/a)$/i.test(n)) return false;
    return true;
  }

  function batchOpenable(c) {
    return !!(c && (c.url || (c.locator && c.locator.key)));
  }

  function batchEligible() {
    return state.customers.filter(function (c) {
      return c && c.status === STATUS.PENDING && isBatchNameUsable(c.name) && batchOpenable(c);
    });
  }

  function normalizeBatchCheckpoint(cp) {
    if (!cp || typeof cp !== 'object') return null;
    var ids = [];
    var seen = {};
    (Array.isArray(cp.pendingIds) ? cp.pendingIds : []).forEach(function (id) {
      if (typeof id === 'string' && id && !seen[id]) { seen[id] = true; ids.push(id); }
    });
    if (!ids.length) return null;
    var planned = Number(cp.planned);
    if (!isFinite(planned) || planned < 0) planned = ids.length;
    var sent = Number(cp.sent);
    if (!isFinite(sent) || sent < 0) sent = 0;
    var delaySec = Number(cp.delaySec);
    if (!isFinite(delaySec)) delaySec = BATCH_DEFAULT_DELAY_SEC;
    return {
      id: String(cp.id || ''),
      startedAt: Number(cp.startedAt) || Date.now(),
      planned: Math.max(planned, sent + ids.length),
      sent: sent,
      delaySec: delaySec,
      pendingIds: ids
    };
  }

  function batchPendingEligibleIds(ids) {
    var out = [];
    (ids || []).forEach(function (id) {
      var c = findCustomer(id);
      if (c && c.status === STATUS.PENDING && isBatchNameUsable(c.name) && batchOpenable(c)) out.push(id);
    });
    return out;
  }

  // The saved checkpoint, trimmed to customers that are still pending and
  // openable. Returns null when there is nothing left to continue.
  function savedBatch() {
    var cp = normalizeBatchCheckpoint(state.batchCheckpoint);
    if (!cp) return null;
    var ids = batchPendingEligibleIds(cp.pendingIds);
    if (!ids.length) return null;
    return {
      id: cp.id,
      startedAt: cp.startedAt,
      planned: cp.sent + ids.length,
      sent: cp.sent,
      delaySec: cp.delaySec,
      pendingIds: ids
    };
  }

  function batchStartLabel() {
    var saved = savedBatch();
    if (saved) return 'Tiếp tục gửi ' + saved.pendingIds.length + ' khách';
    var eligible = batchEligible().length;
    if (!eligible) return 'Chưa có khách chờ gửi';
    var max = batchMaxCount();
    var planned = max > 0 ? Math.min(eligible, max) : eligible;
    return 'Tự động gửi ' + planned + ' khách';
  }

  function batchStatusText() {
    if (batchActive()) {
      return 'Đang tự động gửi: đã gửi ' + batchRun.sent + '/' + batchRun.planned + ' khách trong lượt này. Tiến độ được lưu sau từng khách; bấm “Dừng tự động” để dừng sau bước hiện tại.';
    }
    var saved = savedBatch();
    if (saved) {
      return 'Lượt trước đã gửi ' + saved.sent + '/' + saved.planned + ' khách, còn ' + saved.pendingIds.length + ' khách trong lượt. Bấm “Tiếp tục gửi” để gửi tiếp — tiến độ được lưu kể cả khi tải lại trang hay đóng tab.';
    }
    var eligible = batchEligible().length;
    if (!eligible) return 'Chưa có khách chờ gửi có thể mở tự động (cần khách đã quét có vị trí dòng, hoặc có link hội thoại, và tên khách rõ ràng).';
    var max = batchMaxCount();
    var txt = 'Còn ' + eligible + ' khách chờ gửi có thể mở tự động.';
    if (max > 0 && eligible > max) txt += ' Lượt này gửi tối đa ' + max + ' khách.';
    else txt += ' Lượt này gửi ' + eligible + ' khách.';
    return txt;
  }

  function batchBoxHtml() {
    var active = batchActive();
    var lock = active || ui.busy;
    var delaySec = Math.round(batchDelayMs() / 1000);
    var maxCount = batchMaxCount();
    var eligible = batchEligible().length;
    var saved = active ? null : savedBatch();
    var startLabel = batchStartLabel();
    var startDisabled = ui.busy || (!saved && !eligible);
    return '<section class="mt-section mt-batch" id="mt-batch-box">' +
      '<div class="mt-label">Tự động gửi lần lượt <span class="mt-hint">một lần bấm · tự mở &amp; gửi từng khách</span></div>' +
      '<div class="mt-batch-grid">' +
        '<label class="mt-field" for="mt-batch-delay"><span>Nghỉ giữa mỗi tin (giây)</span>' +
          '<input id="mt-batch-delay" class="mt-input" type="number" inputmode="numeric" min="' + BATCH_MIN_DELAY_SEC + '" max="' + BATCH_MAX_DELAY_SEC + '" step="1" value="' + delaySec + '"' + (lock ? ' disabled' : '') + '>' +
        '</label>' +
        '<label class="mt-field" for="mt-batch-max"><span>Tối đa mỗi lượt (0 = tất cả)</span>' +
          '<input id="mt-batch-max" class="mt-input" type="number" inputmode="numeric" min="0" max="' + BATCH_MAX_LIMIT + '" step="1" value="' + maxCount + '"' + (lock ? ' disabled' : '') + '>' +
        '</label>' +
      '</div>' +
      '<div class="mt-actions">' +
        (active
          ? '<button type="button" class="mt-btn mt-btn-stop" data-action="batch-stop" id="mt-batch-stop">Dừng tự động</button>'
          : '<button type="button" class="mt-btn mt-btn-primary" data-action="batch-start" id="mt-batch-start"' + (startDisabled ? ' disabled' : '') + '>' + esc(startLabel) + '</button>') +
      '</div>' +
      (saved
        ? '<div class="mt-actions mt-actions-sub">' +
            '<button type="button" class="mt-btn mt-btn-ghost" data-action="batch-new" id="mt-batch-new"' + (ui.busy ? ' disabled' : '') + ' title="Bỏ tiến độ lượt đã lưu và bắt đầu lượt mới theo cài đặt tối đa hiện tại">Bắt đầu lượt mới</button>' +
          '</div>'
        : '') +
      '<div class="mt-note' + (active ? ' is-scanning' : '') + '" id="mt-batch-status">' + esc(batchStatusText()) + '</div>' +
      '<div class="mt-note">' + (saved
        ? '“Tiếp tục gửi” làm nốt các khách còn lại của lượt đã lưu (dùng mẫu tin &amp; ảnh hiện tại). “Bắt đầu lượt mới” bỏ tiến độ cũ và áp dụng “Tối đa mỗi lượt”.'
        : 'Bấm một lần: em tự mở từng khách chờ gửi, đính ảnh (nếu có), điền tin và bấm Gửi đúng một lần cho mỗi khách rồi nghỉ giữa các tin. Em tự dừng nếu không xác nhận được đúng tên khách, ô chat có sẵn nội dung, ảnh chưa sẵn sàng hoặc tin chưa xác nhận đã gửi — không bấm Gửi lần hai. Nên thử 1–2 khách trước; đừng đặt thời gian nghỉ quá ngắn.') + '</div>' +
    '</section>';
  }

  function refreshBatchLabels() {
    if (!viewEl || batchActive()) return;
    var btn = viewEl.querySelector('#mt-batch-start');
    if (btn) {
      btn.textContent = batchStartLabel();
      btn.disabled = ui.busy || (!savedBatch() && !batchEligible().length);
    }
    var st = viewEl.querySelector('#mt-batch-status');
    if (st) st.textContent = batchStatusText();
  }

  /* ------------------------------------------------------------------ */
  /* Token (Graph API)                                                   */
  /* ------------------------------------------------------------------ */

  var tokenCreds = { token: '', pageId: '', pageName: '', baseToken: '' };
  var tokenCheckpoint = null;
  var tokenUi = { status: '', pages: [], pagesBase: '' };
  var tokenBatchRun = null;
  var tokenSaveTimer = null;

  function tokenBatchActive() {
    return !!tokenBatchRun;
  }

  function tokenEligible() {
    return state.customers.filter(function (c) {
      return c && c.status === STATUS.PENDING && !!Core.cleanPsid(c.psid);
    });
  }

  function normalizeTokenCheckpoint(cp) {
    if (!cp || typeof cp !== 'object') return null;
    var ids = Array.isArray(cp.pendingIds) ? cp.pendingIds : [];
    var pending = [];
    for (var i = 0; i < ids.length; i++) {
      var c = findCustomer(String(ids[i]));
      if (c && c.status === STATUS.PENDING && Core.cleanPsid(c.psid)) pending.push(c.id);
    }
    if (!pending.length) return null;
    var planned = Number(cp.planned) || ids.length;
    var sent = Number(cp.sent) || 0;
    return { pendingIds: pending, planned: planned, sent: sent, startedAt: cp.startedAt || null };
  }

  function loadTokenCreds(silent) {
    return new Promise(function (resolve) {
      function finish(data) {
        var creds = (data && data[TOKEN_KEY]) || {};
        var tok = String(creds.token || '').trim();
        tokenCreds = {
          token: tok,
          pageId: String(creds.pageId || '').replace(/[^0-9]/g, ''),
          pageName: String(creds.pageName || ''),
          baseToken: String(creds.baseToken || tok || '').trim()
        };
        tokenUi.pages = [];
        tokenUi.pagesBase = '';
        tokenCheckpoint = normalizeTokenCheckpoint(data && data[TOKEN_BATCH_KEY]);
        if (!silent && tokenCreds.token) tokenUi.status = tokenSavedStatus();
        resolve();
      }
      try {
        var maybe = chrome.storage.local.get([TOKEN_KEY, TOKEN_BATCH_KEY], finish);
        if (maybe && typeof maybe.then === 'function') maybe.then(finish, function () { finish(null); });
      } catch (e) { finish(null); }
    });
  }

  function writeTokenCreds() {
    try {
      if (tokenCreds.token) {
        chrome.storage.local.set({ mtinbox_token_v1: {
          token: tokenCreds.token,
          pageId: tokenCreds.pageId,
          pageName: tokenCreds.pageName || '',
          baseToken: tokenCreds.baseToken || tokenCreds.token,
          savedAt: Date.now()
        } });
      } else {
        chrome.storage.local.remove(TOKEN_KEY);
      }
    } catch (e) {}
  }

  function saveTokenCheckpoint(cp) {
    if (cp && (!cp.pendingIds || !cp.pendingIds.length)) cp = null;
    tokenCheckpoint = cp;
    try {
      if (cp) chrome.storage.local.set({ mtinbox_token_batch_v1: cp });
      else chrome.storage.local.remove(TOKEN_BATCH_KEY);
    } catch (e) {}
  }

  function tokenCredsCheckpointNext(changes) {
    if (changes[TOKEN_BATCH_KEY]) return normalizeTokenCheckpoint(changes[TOKEN_BATCH_KEY].newValue);
    return tokenCheckpoint;
  }

  function removeTokenCheckpointId(id) {
    if (!tokenCheckpoint) return;
    var next = tokenCheckpoint.pendingIds.filter(function (x) { return x !== id; });
    saveTokenCheckpoint(next.length ? { pendingIds: next, planned: tokenCheckpoint.planned, sent: tokenCheckpoint.sent, startedAt: tokenCheckpoint.startedAt } : null);
  }

  function tokenBatchStatusText() {
    if (!tokenBatchRun) return '';
    var done = tokenBatchRun.sent;
    var total = tokenBatchRun.planned;
    if (tokenBatchRun.pauseText) return 'Đã gửi ' + done + '/' + total + ' (' + tokenBatchRun.pauseText + ')';
    return 'Đang gửi bằng token: ' + done + '/' + total;
  }

  function tokenBoxHtml() {
    var has = !!tokenCreds.token;
    var active = tokenBatchActive();
    var lock = ui.busy || active || batchActive();
    var elig = tokenEligible();
    var saved = tokenCheckpoint;
    var attCount = state.attachments.length;
    var imgBlock = attCount > 1;
    var extra = '';
    if (imgBlock) extra = '<div class="mt-note">Gửi bằng token chỉ hỗ trợ tối đa 1 ảnh mỗi tin (đang có ' + attCount + ' ảnh) — bỏ bớt ảnh hoặc dùng “Tự động gửi lần lượt” qua trang.</div>';
    else if (!elig.length && !saved) extra = '<div class="mt-note">Không có khách nào có PSID. Nhập backup JSON có trường "psid" (ID số của khách) để gửi bằng token.</div>';
    var pages = tokenUi.pages || [];
    var hasSelectedPage = false;
    for (var pi = 0; pi < pages.length; pi++) if (String(pages[pi].id) === String(tokenCreds.pageId)) { hasSelectedPage = true; break; }
    var needPick = pages.length > 1 && !tokenCreds.pageId;
    var canStart = !lock && has && !imgBlock && !needPick && (saved ? saved.pendingIds.length > 0 : elig.length > 0);
    var label = saved ? ('Tiếp tục gửi token ' + saved.pendingIds.length + ' khách') : ('Gửi bằng token ' + elig.length + ' khách');
    var status = tokenUi.status || (has ? tokenSavedStatus() : 'Chưa lưu token.');
    var pageSelect = '';
    if (pages.length) {
      pageSelect = '<label class="mt-field" for="mt-page-select"><span>Chọn Page có thể gửi (' + pages.length + ' Page)</span>' +
        '<select id="mt-page-select" class="mt-input"' + (lock ? ' disabled' : '') + '>' +
          (hasSelectedPage ? '' : '<option value="">— Chọn Page —</option>') +
          pages.map(function (p) {
            return '<option value="' + esc(p.id) + '"' + (String(p.id) === String(tokenCreds.pageId) ? ' selected' : '') + '>' +
              esc((p.name || '(không tên)') + ' — ' + p.id) + '</option>';
          }).join('') +
        '</select></label>';
    }
    return '<section class="mt-section mt-token" id="mt-token-box">' +
      '<div class="mt-label">Gửi bằng token Facebook (Graph API) <span class="mt-hint">không cần tạo Meta app</span></div>' +
      '<label class="mt-field" for="mt-token-input"><span>Token Facebook (Page access token EAAB...)</span>' +
        '<input id="mt-token-input" class="mt-input" type="password" autocomplete="off" spellcheck="false" placeholder="Dán token vào đây" value="' + esc(tokenCreds.token) + '"' + (lock ? ' disabled' : '') + '>' +
      '</label>' +
      '<div class="mt-actions mt-actions-sub">' +
        '<button type="button" class="mt-btn mt-btn-ghost" data-action="token-toggle" id="mt-token-toggle"' + (lock ? ' disabled' : '') + '>Hiện</button>' +
        '<button type="button" class="mt-btn" data-action="token-pages" id="mt-token-pages"' + (lock ? ' disabled' : '') + '>Lấy danh sách Page</button>' +
      '</div>' +
      pageSelect +
      '<label class="mt-field" for="mt-page-id-input"><span>Page ID (tuỳ chọn — trống = lấy từ token)</span>' +
        '<input id="mt-page-id-input" class="mt-input" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" placeholder="Page ID (tuỳ chọn — trống = lấy từ token)" value="' + esc(tokenCreds.pageId) + '"' + (lock ? ' disabled' : '') + '>' +
      '</label>' +
      '<div class="mt-actions">' +
        '<button type="button" class="mt-btn" data-action="token-save" id="mt-token-save"' + (lock ? ' disabled' : '') + '>Lưu token</button>' +
        '<button type="button" class="mt-btn" data-action="token-check" id="mt-token-check"' + (lock ? ' disabled' : '') + '>Kiểm tra token</button>' +
        '<button type="button" class="mt-btn mt-btn-ghost" data-action="token-clear" id="mt-token-clear"' + (lock ? ' disabled' : '') + '>Xoá token</button>' +
      '</div>' +
      '<div class="mt-note" id="mt-token-status">' + esc(status) + '</div>' +
      '<div class="mt-actions">' +
        (active
          ? '<button type="button" class="mt-btn mt-btn-stop" data-action="token-batch-stop" id="mt-token-batch-stop">Dừng gửi token</button>'
          : '<button type="button" class="mt-btn mt-btn-primary" data-action="token-batch-start" id="mt-token-batch-start"' + (canStart ? '' : ' disabled') + '>' + esc(label) + '</button>') +
      '</div>' +
      (saved && !active ? '<div class="mt-actions mt-actions-sub"><button type="button" class="mt-btn mt-btn-ghost" data-action="token-batch-new" id="mt-token-batch-new"' + (lock ? ' disabled' : '') + '>Bắt đầu lượt mới</button></div>' : '') +
      '<div class="mt-note' + (active ? ' is-scanning' : '') + '" id="mt-token-batch-status">' + esc(tokenBatchStatusText()) + '</div>' +
      '<div class="mt-note">Token gửi trực tiếp tới Graph API từ máy này, chỉ lưu trong trình duyệt (không vào backup/log). Mỗi khách cần PSID; tối đa 1 ảnh mỗi tin. Bấm “Kiểm tra token” trước khi gửi.</div>' +
      extra +
    '</section>';
  }

  function readTokenInputs() {
    var ti = shadow && shadow.getElementById('mt-token-input');
    var pi = shadow && shadow.getElementById('mt-page-id-input');
    // Prefer what is typed in the panel, but never let a stale/empty input
    // (e.g. panel rendered before storage.onChanged arrived) wipe stored creds.
    // Clearing the field goes through onInput, which already sets creds to ''.
    var tv = ti ? String(ti.value || '').trim() : '';
    var pv = pi ? String(pi.value || '').replace(/[^0-9]/g, '') : '';
    if (tv) tokenCreds.token = tv;
    if (pv) tokenCreds.pageId = pv;
    return tokenCreds;
  }

  function tokenSavedStatus() {
    if (!tokenCreds.token) return 'Chưa lưu token.';
    var s = 'Đã lưu token (' + Core.tokenMask(tokenCreds.token) + ')';
    if (tokenCreds.pageId) s += ' cho Page ' + (tokenCreds.pageName || tokenCreds.pageId);
    return s + '.';
  }

  function handleTokenSave() {
    readTokenInputs();
    writeTokenCreds();
    tokenUi.status = tokenSavedStatus();
    renderView();
    toast(tokenCreds.token ? 'Đã lưu token trên máy này.' : 'Chưa có token.', tokenCreds.token ? 'info' : 'warn');
  }

  function applyTokenPageList(baseToken, pages, validName) {
    tokenUi.pages = pages;
    tokenUi.pagesBase = baseToken;
    var cur = null;
    for (var i = 0; i < pages.length; i++) if (String(pages[i].id) === String(tokenCreds.pageId)) { cur = pages[i]; break; }
    if (pages.length === 1) {
      cur = pages[0];
    } else if (!cur) {
      cur = null;
    }
    if (cur) {
      tokenCreds.pageId = String(cur.id).replace(/[^0-9]/g, '');
      tokenCreds.pageName = String(cur.name || '');
      tokenCreds.token = String(cur.token || baseToken || tokenCreds.token);
      tokenCreds.baseToken = baseToken || tokenCreds.baseToken || tokenCreds.token;
      writeTokenCreds();
      tokenUi.status = (validName ? 'Token hợp lệ: ' + validName + '. ' : '') +
        'Đã chọn Page ' + (cur.name || cur.id) + ' (ID ' + cur.id + ') để gửi.';
    } else {
      tokenCreds.pageId = '';
      tokenCreds.pageName = '';
      tokenCreds.baseToken = baseToken || tokenCreds.token;
      writeTokenCreds();
      tokenUi.status = (validName ? 'Token hợp lệ: ' + validName + '. ' : '') +
        'Tìm thấy ' + pages.length + ' Page có thể gửi — chọn Page bên dưới rồi bấm “Lưu token”.';
    }
    renderView();
  }

  function fetchTokenPages(baseToken, validName) {
    chrome.runtime.sendMessage({ type: 'MTINBOX_TOKEN_PAGES', token: baseToken }, function (res) {
      var err = chrome.runtime.lastError;
      if (err) {
        tokenUi.status = (validName ? 'Token hợp lệ: ' + validName + '. ' : '') + 'Không lấy được danh sách Page: ' + err.message;
        renderView();
        return;
      }
      if (!res || !res.ok) {
        tokenUi.status = (validName ? 'Token hợp lệ: ' + validName + '. ' : '') + Core.tokenErrorInfo((res && res.error) || {}).text;
        renderView();
        return;
      }
      var pages = Array.isArray(res.pages) ? res.pages : [];
      if (!pages.length) {
        tokenUi.pages = [];
        tokenUi.status = (validName ? 'Token hợp lệ: ' + validName + '. ' : '') + 'Không có Page nào để gửi bằng token này.';
        renderView();
        return;
      }
      applyTokenPageList(baseToken, pages, validName);
    });
  }

  function handleTokenPages() {
    readTokenInputs();
    if (!tokenCreds.token) { tokenUi.status = 'Anh dán token Facebook trước nhé.'; renderView(); return; }
    var askToken = tokenCreds.baseToken || tokenCreds.token;
    tokenUi.status = 'Đang lấy danh sách Page có thể gửi...';
    renderView();
    fetchTokenPages(askToken, '');
  }

  function handleTokenPageSelect(pageId) {
    var pages = tokenUi.pages || [];
    var p = null;
    for (var i = 0; i < pages.length; i++) if (String(pages[i].id) === String(pageId)) { p = pages[i]; break; }
    if (!p) {
      tokenCreds.pageId = '';
      tokenCreds.pageName = '';
      tokenUi.status = 'Chưa chọn Page.';
      renderView();
      return;
    }
    tokenCreds.pageId = String(p.id).replace(/[^0-9]/g, '');
    tokenCreds.pageName = String(p.name || '');
    tokenCreds.token = String(p.token || tokenUi.pagesBase || tokenCreds.token);
    if (tokenUi.pagesBase) tokenCreds.baseToken = tokenUi.pagesBase;
    writeTokenCreds();
    tokenUi.status = 'Đã chọn Page: ' + (p.name || p.id) + ' (ID ' + p.id + ').';
    renderView();
    toast('Đã chọn Page ' + (p.name || p.id) + '.', 'info');
  }

  function handleTokenCheck() {
    readTokenInputs();
    if (!tokenCreds.token) { tokenUi.status = 'Anh dán token Facebook trước nhé.'; renderView(); return; }
    writeTokenCreds();
    tokenUi.status = 'Đang kiểm tra token...';
    renderView();
    chrome.runtime.sendMessage({ type: 'MTINBOX_TOKEN_CHECK', token: tokenCreds.token, pageId: tokenCreds.pageId }, function (res) {
      var err = chrome.runtime.lastError;
      if (err) { tokenUi.status = 'Không kiểm tra được token: ' + err.message; renderView(); return; }
      if (res && res.ok) {
        tokenUi.status = 'Token hợp lệ: ' + (res.name || '(không tên)') + '. Đang lấy danh sách Page...';
        renderView();
        var baseToken = tokenCreds.baseToken || tokenCreds.token;
        fetchTokenPages(baseToken, res.name || '(không tên)');
      } else {
        tokenUi.status = Core.tokenErrorInfo((res && res.error) || {}).text;
        renderView();
      }
    });
  }

  function handleTokenClear() {
    tokenCreds = { token: '', pageId: '', pageName: '', baseToken: '' };
    tokenUi.pages = [];
    tokenUi.pagesBase = '';
    try { chrome.storage.local.remove([TOKEN_KEY, TOKEN_BATCH_KEY]); } catch (e) {}
    saveTokenCheckpoint(null);
    tokenUi.status = 'Chưa lưu token.';
    renderView();
  }

  function handleTokenBatchNew() {
    if (tokenBatchActive() || ui.busy) return;
    saveTokenCheckpoint(null);
    tokenUi.status = tokenSavedStatus();
    renderView();
  }

  function handleTokenBatchStop() {
    if (!tokenBatchRun) return;
    tokenBatchRun.cancelled = true;
    tokenBatchRun.pauseText = '';
    tokenUi.status = 'Đang dừng sau khách hiện tại...';
    var st = shadow && shadow.getElementById('mt-token-batch-status');
    if (st) st.textContent = tokenBatchStatusText();
  }

  function sendTokenMessage(payload) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(Object.assign({ type: 'MTINBOX_TOKEN_SEND' }, payload), function (res) {
          var err = chrome.runtime.lastError;
          if (err) { resolve({ ok: false, stage: 'send', error: { code: 0, message: err.message || String(err) } }); return; }
          resolve(res || { ok: false, stage: 'send', error: { code: 0, message: 'Không có phản hồi.' } });
        });
      } catch (e) {
        resolve({ ok: false, stage: 'send', error: { code: 0, message: String((e && e.message) || e) } });
      }
    });
  }

  function requestTokenPages(baseToken) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage({ type: 'MTINBOX_TOKEN_PAGES', token: baseToken }, function (res) {
          var err = chrome.runtime.lastError;
          if (err) { resolve({ ok: false, error: { code: 0, message: err.message || String(err) } }); return; }
          resolve(res || { ok: false, error: { code: 0, message: 'Không có phản hồi.' } });
        });
      } catch (e) {
        resolve({ ok: false, error: { code: 0, message: String((e && e.message) || e) } });
      }
    });
  }

  // When the runner (.exe/CLI) supplies a user token + Page ID, or the user
  // picked a Page from the list, make sure we send with that Page's access
  // token when one is returned by /me/accounts. Already-resolved page tokens
  // (baseToken differs from token) skip the extra call.
  async function resolveTokenPage() {
    if (!tokenCreds.pageId) return { ok: true };
    if (tokenCreds.baseToken && tokenCreds.token && tokenCreds.baseToken !== tokenCreds.token) return { ok: true };
    var baseToken = tokenCreds.baseToken || tokenCreds.token;
    var res = await requestTokenPages(baseToken);
    if (!res || !res.ok) {
      return { ok: false, message: Core.tokenErrorInfo((res && res.error) || {}).text };
    }
    var pages = Array.isArray(res.pages) ? res.pages : [];
    var found = null;
    for (var i = 0; i < pages.length; i++) {
      if (String(pages[i].id) === String(tokenCreds.pageId)) { found = pages[i]; break; }
    }
    if (!found) {
      return { ok: false, message: 'Không tìm thấy Page ID ' + tokenCreds.pageId + ' trong danh sách Page của token. Bấm “Lấy danh sách Page” để chọn lại.' };
    }
    tokenCreds.baseToken = baseToken;
    tokenCreds.pageId = String(found.id).replace(/[^0-9]/g, '');
    tokenCreds.pageName = String(found.name || tokenCreds.pageName || '');
    if (found.token) tokenCreds.token = String(found.token);
    writeTokenCreds();
    return { ok: true, page: found };
  }

  async function handleTokenBatchStart() {
    if (tokenBatchActive() || ui.busy || batchActive()) return;
    readTokenInputs();
    if (!tokenCreds.token) {
      tokenUi.status = 'Anh dán token Facebook rồi bấm “Lưu token” trước nhé.';
      renderView();
      toast('Chưa có token Facebook.', 'warn');
      return;
    }
    tokenUi.status = 'Đang kiểm tra Page gửi...';
    renderView();
    var pageRes = await resolveTokenPage();
    if (!pageRes.ok) {
      tokenUi.status = pageRes.message;
      renderView();
      toast(pageRes.message, 'warn');
      return;
    }
    tokenUi.status = tokenSavedStatus();
    writeTokenCreds();
    if (state.attachments.length > 1) {
      toast('Mỗi tin token chỉ gửi được tối đa 1 ảnh. Anh bỏ bớt ảnh đi nhé.', 'warn');
      return;
    }
    var delaySec = Math.round(batchDelayMs() / 1000);
    if (state.batchDelaySec !== delaySec) { state.batchDelaySec = delaySec; saveState(); }
    var maxCount = batchMaxCount();
    var plannedIds, planned, prevSent;
    if (tokenCheckpoint && tokenCheckpoint.pendingIds.length) {
      plannedIds = tokenCheckpoint.pendingIds.slice();
      planned = Math.max(tokenCheckpoint.planned, plannedIds.length);
      prevSent = tokenCheckpoint.sent;
    } else {
      var elig = tokenEligible();
      if (!elig.length) { toast('Không có khách nào đủ điều kiện gửi (cần PSID).', 'warn'); return; }
      var picked = maxCount > 0 ? elig.slice(0, maxCount) : elig.slice();
      plannedIds = picked.map(function (cus) { return typeof cus === 'string' ? cus : cus.id; });
      planned = plannedIds.length;
      prevSent = 0;
    }
    for (var j = 0; j < plannedIds.length; j++) {
      var c0 = findCustomer(plannedIds[j]);
      var idx0 = c0 ? state.customers.indexOf(c0) : -1;
      var hasText = c0 && Core.renderTemplate(state.template || '', { fullName: customerDisplayName(c0, idx0) }).trim();
      var hasImage = state.attachments.length === 1;
      if (!c0 || (!hasText && !hasImage)) {
        toast('Khách hàng có id ' + plannedIds[j] + ' thiếu nội dung tin (template trống và chưa chọn ảnh).', 'error');
        return;
      }
    }
    if (!window.confirm('Gửi bằng token cho ' + plannedIds.length + ' khách?\n- Nghỉ giữa mỗi tin: ' + delaySec + ' giây\n- Tối đa mỗi lượt: ' + (maxCount === 0 ? 'tất cả' : maxCount) + '\n- Gửi trực tiếp qua Graph API bằng token đã lưu; không mở hội thoại.')) return;
    tokenBatchRun = { cancelled: false, planned: planned, sent: prevSent, plannedIds: plannedIds.slice(), pauseText: '' };
    ui.busy = true;
    saveTokenCheckpoint({ pendingIds: plannedIds.slice(), planned: planned, sent: prevSent, startedAt: (tokenCheckpoint && tokenCheckpoint.startedAt) || Date.now() });
    setEvent('info', 'Đang gửi bằng token ' + plannedIds.length + ' khách...');
    renderView();
    try {
      var stoppedByError = false;
      for (var k = 0; k < plannedIds.length; k++) {
        if (tokenBatchRun.cancelled) break;
        var cust = findCustomer(plannedIds[k]);
        if (!cust || cust.status !== STATUS.PENDING || !Core.cleanPsid(cust.psid)) { removeTokenCheckpointId(plannedIds[k]); continue; }
        var idx = state.customers.indexOf(cust);
        var name = customerDisplayName(cust, idx);
        var text = Core.renderTemplate(state.template || '', { fullName: name });
        var image = state.attachments.length === 1 ? { dataUrl: state.attachments[0].dataUrl, name: state.attachments[0].name, type: state.attachments[0].type } : null;
        var res = await sendTokenMessage({ token: tokenCreds.token, pageId: tokenCreds.pageId, psid: Core.cleanPsid(cust.psid), text: text, image: image });
        if (res && res.ok && res.messageId) {
          cust.status = STATUS.SENT;
          cust.sentAt = Date.now();
          if (tokenCheckpoint) {
            var nextCp = { pendingIds: tokenCheckpoint.pendingIds.filter(function (id) { return id !== plannedIds[k]; }), planned: tokenCheckpoint.planned, sent: tokenCheckpoint.sent + 1, startedAt: tokenCheckpoint.startedAt };
            saveTokenCheckpoint(nextCp);
          }
          tokenBatchRun.sent += 1;
          persistNow();
          saveState();
          setEvent('sent', 'Đã gửi bằng token cho ' + name + ' lúc ' + Core.formatClock(Date.now()) + '.');
          renderView();
          if (tokenBatchRun.cancelled) break;
          if (k < plannedIds.length - 1) {
            var waitMs = batchDelayMs();
            while (waitMs > 0 && !tokenBatchRun.cancelled) {
              var step = Math.min(250, waitMs);
              await sleep(step);
              waitMs -= step;
              if (tokenBatchRun.cancelled) break;
              tokenBatchRun.pauseText = 'nghỉ ' + Math.ceil(waitMs / 1000) + ' giây';
              var stEl = shadow && shadow.getElementById('mt-token-batch-status');
              if (stEl) stEl.textContent = tokenBatchStatusText();
            }
            tokenBatchRun.pauseText = '';
          }
        } else {
          var info = Core.tokenErrorInfo((res && res.error) || {});
          stoppedByError = true;
          if (!info.stop) {
            cust.status = STATUS.ERROR;
            cust.updatedAt = Date.now();
            removeTokenCheckpointId(cust.id);
            persistNow();
            saveState();
            setEvent('warn', 'Đã dừng tự động gửi (token): ' + info.text + ' Khách "' + name + '" được đánh dấu Lỗi, không tự gửi lại.');
          } else {
            setEvent('warn', 'Đã dừng tự động gửi (token): ' + info.text);
          }
          renderView();
          break;
        }
      }
      if (!stoppedByError && tokenBatchRun.cancelled) {
        var remain = tokenCheckpoint ? tokenCheckpoint.pendingIds.length : 0;
        setEvent('info', 'Đã dừng tự động gửi (token): đã gửi ' + tokenBatchRun.sent + '/' + tokenBatchRun.planned + ' khách, còn ' + remain + ' khách — bấm “Tiếp tục gửi token” để làm tiếp.');
      } else if (!stoppedByError && !tokenBatchRun.cancelled) {
        if (!tokenCheckpoint) {
          setEvent('sent', 'Đã gửi tự động xong ' + tokenBatchRun.sent + '/' + tokenBatchRun.planned + ' khách bằng token.');
        } else {
          setEvent('info', 'Đã gửi bằng token ' + tokenBatchRun.sent + '/' + tokenBatchRun.planned + ' khách, còn ' + tokenCheckpoint.pendingIds.length + ' khách — bấm “Tiếp tục gửi token” để làm tiếp.');
        }
      }
    } catch (e) {
      setEvent('warn', 'Đã dừng tự động gửi (token): ' + String((e && e.message) || e));
    } finally {
      ui.busy = false;
      tokenBatchRun = null;
      renderView();
    }
  }

  function pickImageFiles() {
    var input = shadow && shadow.getElementById('mt-image-input');
    if (!input) return;
    if (state.attachments.length >= MAX_ATTACHMENTS) {
      toast('Đã đủ ' + MAX_ATTACHMENTS + ' ảnh. Anh bỏ bớt ảnh trước khi chèn thêm nhé.', 'info');
      return;
    }
    try { input.click(); } catch (e) {}
  }

  function addImageFiles(list) {
    var files = [];
    for (var i = 0; i < (list ? list.length : 0); i++) if (list[i]) files.push(list[i]);
    if (!files.length) return Promise.resolve(0);
    var maxMb = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));
    var slots = MAX_ATTACHMENTS - state.attachments.length;
    var accepted = [];
    var problems = [];
    for (var j = 0; j < files.length; j++) {
      var f = files[j];
      var type = String(f.type || '').toLowerCase();
      if (!ATTACHMENT_TYPES[type]) { problems.push((f.name || 'ảnh') + ' không phải PNG/JPG/WEBP/GIF'); continue; }
      if (f.size > MAX_ATTACHMENT_BYTES) { problems.push((f.name || 'ảnh') + ' lớn hơn ' + maxMb + ' MB'); continue; }
      if (accepted.length >= slots) { problems.push('chỉ chèn tối đa ' + MAX_ATTACHMENTS + ' ảnh'); continue; }
      accepted.push(f);
    }
    if (!accepted.length) {
      toast('Không chèn được ảnh: ' + (problems[0] || 'file không hợp lệ') + '.', 'warn');
      return Promise.resolve(0);
    }
    return Promise.all(accepted.map(readFileAsDataUrl)).then(function (urls) {
      var added = 0;
      for (var k = 0; k < accepted.length; k++) {
        if (!urls[k]) continue;
        var att = sanitizeAttachment({
          id: 'img' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          name: accepted[k].name || 'image',
          type: accepted[k].type,
          size: accepted[k].size,
          dataUrl: urls[k]
        });
        if (att && state.attachments.length < MAX_ATTACHMENTS) {
          state.attachments.push(att);
          added += 1;
        }
      }
      if (added) {
        saveAttachments();
        if (ui.tab === 'compose') renderCompose();
        toast('Đã chèn ' + added + ' ảnh. Bấm “Điền & gửi” để đính kèm và gửi, hoặc “Chỉ điền vào ô chat” để tự kiểm tra.', 'success');
      } else {
        toast('Không đọc được ảnh. Anh thử ảnh PNG/JPG/WEBP/GIF nhỏ hơn ' + maxMb + ' MB nhé.', 'warn');
      }
      if (problems.length) {
        try { console.info('[mtinbox] ảnh bị bỏ qua:', problems.join('; ')); } catch (e) {}
      }
      return added;
    });
  }

  function removeImage(id) {
    var before = state.attachments.length;
    state.attachments = state.attachments.filter(function (a) { return a.id !== id; });
    if (state.attachments.length === before) return;
    saveAttachments();
    if (ui.tab === 'compose') renderCompose();
    toast('Đã bỏ ảnh khỏi tin nhắn.', 'info');
  }

  function clearImages() {
    if (!state.attachments.length) return;
    state.attachments = [];
    saveAttachments();
    if (ui.tab === 'compose') renderCompose();
    toast('Đã bỏ hết ảnh đính kèm.', 'info');
  }

  function updateTargetBox() {
    if (!targetBoxEl) return;
    var active = getActive();
    var live = (ui.liveName || '').trim();
    if (!active) {
      targetBoxEl.innerHTML = '<div class="mt-note">Chưa chọn khách trong hàng đợi — tin sẽ gửi cho hội thoại đang mở.</div>';
      return;
    }
    var mismatch = !!live && !!active.name && !Core.sameName(live, active.name);
    var activeLabel = active.name || 'Khách chưa đặt tên';
    targetBoxEl.innerHTML = '<div class="mt-target' + (mismatch ? ' is-warn' : '') + '">' +
        '<span class="mt-dot is-' + statusMeta(active.status).cls + '"></span>' +
        '<span class="mt-target-text">' + (mismatch ? 'Khách trong hàng đợi: <b>' : 'Khách đang chọn: <b>') + esc(activeLabel) + '</b></span>' +
        '<button type="button" class="mt-linkbtn" data-action="clear-active">Bỏ chọn</button>' +
      '</div>' +
      (mismatch ? '<div class="mt-note mt-note-warn">Tên trên trang khác tên khách đang chọn. Tin sẽ dùng tên đang mở và không tự đánh dấu khách trong hàng đợi là đã gửi.</div>' : '');
  }

  function getEffectiveName() {
    var live = (ui.liveName || '').trim();
    if (live) return live;
    var active = getActive();
    return active && active.name ? active.name : '';
  }

  function updateComposePreview() {
    if (!previewEl) return;
    var tpl = state.template || '';
    if (!tpl.trim()) {
      previewEl.innerHTML = '<span class="mt-muted">Nhập nội dung tin nhắn ở trên…</span>';
      return;
    }
    previewEl.textContent = Core.renderTemplate(tpl, { fullName: getEffectiveName() });
  }

  function renderCustomers() {
    var listHtml = state.customers.length
      ? state.customers.map(customerRowHtml).join('')
      : '<div class="mt-empty">Chưa có khách nào.<br>Bấm “Quét hội thoại” để lấy danh sách bên trái, dán danh sách ở ô trên, hoặc mở một hội thoại rồi bấm “Lấy khách đang mở”.</div>';

    viewEl.innerHTML = [
      '<section class="mt-section">',
        '<div class="mt-label">Quét từ trang inbox <span class="mt-hint">tự cuộn danh sách bên trái</span></div>',
        '<div class="mt-actions">',
          '<button type="button" class="mt-btn mt-btn-primary" id="mt-scan-btn" data-action="scan-threads"' + (scan.active ? ' disabled' : '') + '>' + (scan.active ? 'Đang quét…' : 'Quét hội thoại') + '</button>',
          (scan.active ? '<button type="button" class="mt-btn mt-btn-stop" id="mt-scan-stop" data-action="stop-scan">Dừng quét</button>' : ''),
        '</div>',
        '<div class="mt-note' + (scan.active ? ' is-scanning' : '') + '" id="mt-scan-status">' + esc(scanStatusText()) + '</div>',
        '<div class="mt-note">Chỉ lấy được hội thoại đã có trong inbox (không gồm khách chưa từng nhắn tin cho page).</div>',
      '</section>',
      '<section class="mt-section">',
        '<div class="mt-label">Xuất / nhập file danh sách <span class="mt-hint">.json · giữ ảnh &amp; trạng thái</span></div>',
        '<div class="mt-actions">',
          '<button type="button" class="mt-btn mt-btn-primary" data-action="export-file">Xuất file (.json)</button>',
          '<button type="button" class="mt-btn" data-action="import-file">Nhập file (.json)</button>',
        '</div>',
        '<input type="file" id="mt-import-file" class="mt-hidden-file" accept=".json,application/json" hidden tabindex="-1" aria-hidden="true">',
        (ui.ioStatus ? '<div class="mt-note" id="mt-io-status">' + esc(ui.ioStatus) + '</div>' : ''),
        '<div class="mt-note">File xuất ra giữ nguyên tên, ảnh đại diện, vị trí dòng đã quét (để bấm mở đúng hội thoại), trạng thái đã gửi và ảnh đính kèm. Nhập lại vào danh sách đang có sẽ thêm khách mới, không nhân đôi.</div>',
      '</section>',
      '<section class="mt-section">',
        '<label class="mt-label" for="mt-bulk-input">Thêm khách thủ công <span class="mt-hint">mỗi dòng: Tên | Link hội thoại | Ghi chú</span></label>',
        '<textarea id="mt-bulk-input" class="mt-textarea" rows="3" spellcheck="false" placeholder="Nguyễn Văn A | https://business.facebook.com/latest/inbox/... | khách quen">' + esc(ui.addDraft) + '</textarea>',
        '<div class="mt-actions">',
          '<button type="button" class="mt-btn" data-action="add-bulk">Thêm danh sách</button>',
          '<button type="button" class="mt-btn" data-action="add-current">Lấy khách đang mở</button>',
        '</div>',
      '</section>',
      '<section class="mt-section">',
        '<div class="mt-label">Danh sách khách <span class="mt-hint">bấm vào khách để chọn</span></div>',
        '<div class="mt-list">' + listHtml + '</div>',
        (state.customers.length ? '<div class="mt-list-foot"><button type="button" class="mt-linkbtn mt-linkbtn-danger" data-action="clear-all">Xóa toàn bộ danh sách</button></div>' : ''),
      '</section>'
    ].join('');
  }

  function customerRowHtml(c, index) {
    var sm = statusMeta(c.status);
    var bits = [];
    if (c.status === STATUS.SENT && c.sentAt) bits.push('Đã gửi ' + Core.formatClock(c.sentAt));
    if (c.note) bits.push(c.note);
    if (c.url) bits.push(c.url.replace(/^https?:\/\//i, ''));
    else if (c.locator && c.locator.key) bits.push('Hội thoại đã quét — bấm để mở');
    else bits.push('Chưa có link hội thoại');
    var meta = bits.join(' · ');
    var isActive = state.activeId === c.id;
    return '<div class="mt-cust is-' + sm.cls + (isActive ? ' is-active' : '') + '" data-action="select" data-id="' + esc(c.id) + '">' +
      '<button type="button" class="mt-statusdot is-' + sm.cls + '" data-action="cycle-status" data-id="' + esc(c.id) + '" title="' + esc(sm.label + ' — bấm để đổi trạng thái') + '">' + sm.short + '</button>' +
      customerAvatarHtml(c, index, false) +
      '<div class="mt-cust-main">' +
        '<div class="mt-cust-name"><span class="mt-cust-idx">#' + (index + 1) + '</span> ' + esc(customerDisplayName(c, index)) + '</div>' +
        '<div class="mt-cust-meta" title="' + esc(c.url || '') + '">' + esc(meta) + '</div>' +
      '</div>' +
      '<div class="mt-cust-actions">' +
        '<button type="button" class="mt-mini" data-action="open" data-id="' + esc(c.id) + '" title="Mở hội thoại">' + SVG.open + '</button>' +
        '<button type="button" class="mt-mini" data-action="rename" data-id="' + esc(c.id) + '" title="Sửa tên">' + SVG.edit + '</button>' +
        '<button type="button" class="mt-mini" data-action="delete" data-id="' + esc(c.id) + '" title="Xóa khỏi danh sách">' + SVG.trash + '</button>' +
      '</div>' +
    '</div>';
  }

  function renderResults() {
    var counts = countStatuses();
    var total = counts.total;
    var pct = total ? Math.round((counts.sent / total) * 100) : 0;

    var rows = state.customers.map(function (c, i) { return { c: c, idx: i }; }).sort(function (a, b) {
      return (b.c.sentAt || 0) - (a.c.sentAt || 0) || a.idx - b.idx;
    });
    var listHtml = rows.length ? rows.map(function (r) {
      var sm = statusMeta(r.c.status);
      var meta = [Core.STATUS_LABEL[r.c.status] || r.c.status, r.c.sentAt ? Core.formatDateTime(r.c.sentAt) : '', r.c.note || ''].filter(Boolean).join(' · ');
      return '<div class="mt-result">' +
        '<span class="mt-statusdot mt-statusdot-static is-' + sm.cls + '">' + sm.short + '</span>' +
        customerAvatarHtml(r.c, r.idx, true) +
        '<div class="mt-result-main">' +
          '<div class="mt-result-name">' + esc(customerDisplayName(r.c, r.idx)) + '</div>' +
          '<div class="mt-result-meta">' + esc(meta) + '</div>' +
        '</div>' +
      '</div>';
    }).join('') : '<div class="mt-empty">Chưa có khách nào trong danh sách.</div>';

    viewEl.innerHTML = [
      '<div class="mt-stats">',
        '<div class="mt-stat"><b class="is-sent">' + counts.sent + '</b><span>Đã gửi</span></div>',
        '<div class="mt-stat"><b>' + counts.pending + '</b><span>Còn lại</span></div>',
        '<div class="mt-stat"><b class="is-error">' + counts.error + '</b><span>Lỗi</span></div>',
        '<div class="mt-stat"><b class="is-skipped">' + counts.skipped + '</b><span>Bỏ qua</span></div>',
      '</div>',
      '<div class="mt-progress"><div class="mt-progress-bar" style="width:' + pct + '%"></div></div>',
      '<div class="mt-actions">',
        '<button type="button" class="mt-btn" data-action="copy-sent">Sao chép đã gửi</button>',
        '<button type="button" class="mt-btn" data-action="export-csv">Xuất CSV</button>',
      '</div>',
      '<div class="mt-actions mt-actions-sub">',
        '<button type="button" class="mt-btn mt-btn-ghost" data-action="export-file">Xuất file (.json)</button>',
        '<button type="button" class="mt-btn mt-btn-ghost" data-action="reset-sent">Đưa khách đã gửi về chờ</button>',
      '</div>',
      '<div class="mt-note">“Xuất CSV” để mở bằng Excel. Muốn sao lưu / nhập lại đầy đủ (vị trí dòng đã quét, ảnh đính kèm, trạng thái), dùng “Xuất file (.json)” — file này cũng nhập lại được ở tab Khách.</div>',
      '<section class="mt-section">',
        '<div class="mt-label">Chi tiết <span class="mt-hint">bấm biểu tượng trạng thái để sửa</span></div>',
        '<div class="mt-list">' + listHtml + '</div>',
      '</section>'
    ].join('');
  }

  /* ------------------------------------------------------------------ */
  /* Customer list actions                                               */
  /* ------------------------------------------------------------------ */

  function mergeScannedInto(c, item) {
    var touched = false;
    if (!c || !item) return false;
    if (item.avatar && !c.avatar) {
      var av = sanitizeAvatarUrl(item.avatar);
      if (av) { c.avatar = av; touched = true; }
    }
    if (!c.url && item.url) { c.url = item.url; touched = true; }
    if (!c.url && !c.locator && item.locator) { c.locator = item.locator; touched = true; }
    else if (!c.url && c.locator && item.locator) {
      if (!c.locator.contactId && item.locator.contactId) { c.locator.contactId = item.locator.contactId; touched = true; }
      if ((!c.locator.y || c.locator.y <= 0) && item.locator.y > 0) { c.locator.y = item.locator.y; touched = true; }
    }
    return touched;
  }

  function addCustomers(incoming) {
    var keys = {};
    var byKey = {};
    // Customers added manually or by URL are also matchable by name, so a
    // scanned row (which usually has no URL) does not duplicate them.
    var byName = {};
    state.customers.forEach(function (c) {
      var k = Core.customerKey(c);
      if (k) { keys[k] = true; byKey[k] = c; }
      if (c.url || !c.locator) {
        var n = Core.normalizeName(c.name);
        if (n && !byName[n]) byName[n] = c;
      }
    });
    var added = [];
    var changed = false;
    (incoming || []).forEach(function (item) {
      var key = Core.customerKey(item);
      if (!key) return;
      if (keys[key]) {
        if (item.scanned && mergeScannedInto(byKey[key], item)) changed = true;
        return;
      }
      var normName = Core.normalizeName(item.name);
      if (item.scanned && normName && byName[normName]) {
        if (mergeScannedInto(byName[normName], item)) changed = true;
        keys[key] = true;
        return;
      }
      keys[key] = true;
      var created = {
        id: Core.newId(),
        name: item.name || '',
        url: item.url || '',
        note: item.note || '',
        avatar: sanitizeAvatarUrl(item.avatar),
        locator: item.locator || null,
        status: STATUS.PENDING,
        sentAt: null,
        updatedAt: Date.now()
      };
      added.push(created);
      byKey[key] = created;
      if (item.scanned && normName && (created.url || !created.locator) && !byName[normName]) {
        byName[normName] = created;
      }
    });
    if (added.length) {
      Array.prototype.push.apply(state.customers, added);
      if (!state.activeId) state.activeId = added[0].id;
    }
    if (added.length || changed) saveState();
    return added;
  }

  // Merge one customer from an imported backup file into an existing entry.
  // Missing info is filled in; status only moves "forward" (a pending entry can
  // pick up "đã gửi"/"bỏ qua" from the file, never the other way round), so
  // importing an older backup can't erase newer progress.
  function mergeImportedInto(c, item) {
    var changed = false;
    var curPlaceholder = isPlaceholderRowName(c.name);
    var incPlaceholder = isPlaceholderRowName(item.name);
    if (item.name && !incPlaceholder && (!c.name || curPlaceholder) && c.name !== item.name) {
      c.name = item.name;
      changed = true;
    }
    if (!c.avatar && item.avatar) { c.avatar = item.avatar; changed = true; }
    if (!c.url && item.url) { c.url = item.url; changed = true; }
    if (!c.note && item.note) { c.note = item.note; changed = true; }
    if (!c.psid && item.psid) { var pid = Core.cleanPsid(item.psid); if (pid) { c.psid = pid; changed = true; } }
    if (item.locator) {
      if (!c.locator) {
        c.locator = item.locator;
        changed = true;
      } else {
        if (item.locator.contactId && !c.locator.contactId) { c.locator.contactId = item.locator.contactId; changed = true; }
        if (item.locator.y > 0 && c.locator.y !== item.locator.y) { c.locator.y = item.locator.y; changed = true; }
        if (item.locator.name && !c.locator.name) { c.locator.name = item.locator.name; changed = true; }
      }
    }
    if (c.status === STATUS.PENDING && item.status && item.status !== STATUS.PENDING) {
      c.status = item.status;
      c.sentAt = item.sentAt || null;
      changed = true;
    } else if (c.status === item.status && item.sentAt && !c.sentAt) {
      c.sentAt = item.sentAt;
      changed = true;
    }
    if (changed) c.updatedAt = Date.now();
    return changed;
  }

  function importCustomers(incoming) {
    var byKey = {};
    var byContact = {};
    var byName = {};
    var usedIds = {};
    function addIndex(c) {
      if (!c) return;
      usedIds[c.id] = true;
      var k = Core.customerKey(c);
      if (k) byKey[k] = c;
      if (c.locator && c.locator.contactId) byContact[c.locator.contactId] = c;
      if (!c.url && !c.locator) {
        var n = Core.normalizeName(c.name);
        if (n && !byName[n]) byName[n] = c;
      }
    }
    state.customers.forEach(addIndex);
    var added = [];
    var matched = 0;
    var updated = 0;
    (incoming || []).forEach(function (item) {
      if (!item) return;
      var key = Core.customerKey(item);
      var cid = item.locator && item.locator.contactId ? item.locator.contactId : '';
      var norm = Core.normalizeName(item.name);
      var existing = (key && byKey[key]) || (cid && byContact[cid]) || null;
      if (!existing && norm && byName[norm]) existing = byName[norm];
      if (existing) {
        matched += 1;
        if (mergeImportedInto(existing, item)) updated += 1;
        addIndex(existing);
        return;
      }
      var id = item.id && !usedIds[item.id] && !findCustomer(item.id) ? item.id : Core.newId();
      var created = {
        id: id,
        name: item.name || '',
        url: item.url || '',
        note: item.note || '',
        avatar: sanitizeAvatarUrl(item.avatar),
        locator: item.locator || null,
        psid: Core.cleanPsid(item.psid) || null,
        status: STATUS_META[item.status] ? item.status : STATUS.PENDING,
        sentAt: item.sentAt || null,
        updatedAt: item.updatedAt || Date.now()
      };
      state.customers.push(created);
      added.push(created);
      addIndex(created);
    });
    if (added.length && !state.activeId) {
      var nextPending = Core.nextPending(state.customers, null);
      state.activeId = nextPending ? nextPending.id : added[0].id;
    }
    return { added: added.length, matched: matched, updated: updated, unchanged: matched - updated, total: (incoming || []).length };
  }

  function handleAddBulk() {
    var incoming = Core.parseCustomerList(ui.addDraft);
    if (!incoming.length) {
      toast('Chưa đọc được dòng khách nào. Mỗi dòng cần ít nhất tên hoặc link hội thoại.', 'warn');
      return;
    }
    var added = addCustomers(incoming);
    ui.addDraft = '';
    renderView();
    if (added.length) toast('Đã thêm ' + added.length + ' khách vào danh sách.', 'success');
    else toast('Những khách này đã có trong danh sách rồi.', 'info');
  }

  function handleAddCurrent() {
    var name = (ui.liveName || '').trim();
    if (!name) {
      var active = getActive();
      if (active && active.name) name = active.name;
    }
    if (!name) {
      toast('Chưa có tên khách. Anh nhập tên ở ô “Tên khách đang mở” trong tab Soạn tin trước nhé.', 'warn');
      return;
    }
    var added = addCustomers([{ name: name, url: location.href, note: '' }]);
    renderView();
    if (added.length) toast('Đã thêm “' + name + '” vào danh sách.', 'success');
    else toast('Khách này đã có trong danh sách.', 'info');
  }

  /* ------------------------------------------------------------------ */
  /* DOM scanner: collect conversations from the visible inbox list      */
  /* ------------------------------------------------------------------ */

  // Accepts the raw href attribute (not the resolved .href property). Hash
  // links ("#", "#foo") are in-page actions: resolved against the inbox URL
  // they would otherwise look like the currently open conversation — real
  // Business Suite rows put them on their "Tiếp nhận"/star action buttons.
  // Likewise the folder URL itself (/latest/inbox/all/?selected_item_id=…)
  // is the page you are standing on, never one specific row, so only a real
  // thread query (thread= / thread_id= / conversation_id=) counts there.
  function isThreadLinkHref(href) {
    if (!href) return false;
    var raw = String(href).trim();
    if (!raw || raw.charAt(0) === '#') return false;
    try {
      var u = new URL(raw, location.href);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (u.origin !== location.origin && !/(^|\.)facebook\.com$/i.test(u.hostname)) return false;
      var path = u.pathname.toLowerCase();
      var query = u.search.toLowerCase();
      if (/\/messages\/t\//.test(path)) return true;
      if (/\/messages\/[^/]+/.test(path) && !/\/messages\/?$/.test(path)) return true;
      if (/\/latest\/inbox\/[^/]+\/[^/]+/.test(path)) return true;
      if (/\/latest\/inbox(\/|$)/.test(path) && /(thread_id|conversation_id|thread=)/.test(query)) return true;
      if (/\/inbox(\/|$)/.test(path) && /(thread=|conversation_id=)/.test(query)) return true;
      return false;
    } catch (e) {
      return false;
    }
  }

  function looksLikeDateText(text) {
    var t = Core.normalizeSpace(text).toLowerCase();
    if (!t) return false;
    if (/^\d{1,2}:\d{2}(\s*(am|pm|sa|ch))?$/.test(t)) return true;
    if (/^\d+\s*(giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y)$/.test(t)) return true;
    if (/^(vài giây|vài phút|vài giờ|vài ngày|vừa xong|just now|hôm nay|hôm qua|today|yesterday)$/.test(t)) return true;
    if (/^\d{1,2}\/\d{1,2}(\/\d{2,4})?$/.test(t)) return true;
    if (/^\d{1,2}\s+(tháng|thg)\s*\d{1,2}(,?\s*\d{4})?$/.test(t)) return true;
    if (/^(thứ\s*[2-7]|thứ\s*(hai|ba|tư|năm|sáu|bảy)|chủ\s*nhật|cn)(,?\s*\d{1,2}\/\d{1,2})?$/.test(t)) return true;
    if (/^t[2-7](\s+\d{1,2}:\d{2})?$/.test(t)) return true;
    if (/^\d{1,2}\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/.test(t)) return true;
    if (/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\s+\d{1,2}\b/.test(t)) return true;
    return false;
  }

  function looksLikeThreadName(text) {
    if (!text || text.length < 2 || text.length > 80) return false;
    if (/^\d{1,4}$/.test(text)) return false;
    if (looksLikeDateText(text)) return false;
    if (/^(bạn|you)\b/i.test(text)) return false;
    if (/^(ưu tiên|priority|mới|new|chưa đọc|unread)$/i.test(text)) return false;
    if (/^\d+\s*(new|mới|unread|tin mới)$/i.test(text)) return false;
    if (/^(kết nối|liên kết|connect|link)\b.*\binstagram\b/i.test(text)) return false;
    if (isGenericTitle(text)) return false;
    return true;
  }

  function cleanThreadName(text) {
    var n = Core.normalizeSpace(text);
    n = n.replace(/\s*[·•]\s*\d+\s*(giây|phút|giờ|ngày|tuần|tháng|năm|s|m|h|d|w|y)\s*$/i, '');
    n = n.replace(/^[\s·•]+|[\s·•]+$/g, '');
    return n.slice(0, 80);
  }

  // Compare two numeric rank arrays lexicographically (smaller wins).
  function compareRank(a, b) {
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    return 0;
  }

  // Read visible leaf text nodes inside a row and pick the most name-like one.
  // Real Meta Business Suite rows look like:
  //   [avatar] Name (14px, first line)             date (right)
  //            Preview text (12px, second line)
  //            ad_id....  Tiếp nhận
  // Font weight is NOT reliable (real rows use normal weight) and a preview
  // without the "Bạn:" prefix ("Dạ", "Ok shop") must never beat the name just
  // because it is longer. The name is the topmost, largest text leaf on the
  // first line; date-like leaves are excluded before ranking.
  function analyzeRow(el, minLeaves) {
    var rootRect;
    try { rootRect = el.getBoundingClientRect(); } catch (e) { return null; }
    if (rootRect.height < 24) return null;
    var leaves = [];
    var nodes = el.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var tag = n.tagName;
      if (tag === 'SVG' || tag === 'PATH' || tag === 'IMG' || tag === 'IMAGE' || tag === 'SCRIPT' || tag === 'STYLE') continue;
      var text = Core.normalizeSpace(n.textContent);
      if (!text || text.length > 200) continue;
      if (!isVisible(n)) continue;
      var textChildren = 0;
      for (var c = 0; c < n.children.length; c++) {
        if (Core.normalizeSpace(n.children[c].textContent)) textChildren++;
      }
      if (textChildren > 0) continue;
      var r;
      try { r = n.getBoundingClientRect(); } catch (e) { continue; }
      var cs;
      try { cs = getComputedStyle(n); } catch (e) { continue; }
      var font = parseFloat(cs.fontSize) || 12;
      var fw = parseInt(cs.fontWeight, 10) || 400;
      var bold = fw >= 600 || tag === 'STRONG' || tag === 'B' || /^H[1-6]$/.test(tag) || n.getAttribute('role') === 'heading';
      leaves.push({ text: text, top: r.top, left: r.left, font: font, bold: bold });
    }
    if (leaves.length < (minLeaves || 2)) return null;
    var best = null;
    var bestRank = null;
    var topBand = Math.max(26, rootRect.height * 0.32);
    for (var j = 0; j < leaves.length; j++) {
      var lf = leaves[j];
      if (lf.text.length > 80) continue;
      if (!looksLikeThreadName(lf.text)) continue;
      var relTop = Math.max(0, lf.top - rootRect.top);
      // First-line band, position on that line, font size, bold, left
      // position, then shorter text.
      var rank = [
        relTop <= topBand ? 0 : 1,
        Math.round(relTop / 6),
        -Math.round(lf.font * 2),
        lf.bold ? 0 : 1,
        Math.round(lf.left - rootRect.left),
        lf.text.length
      ];
      if (!best || compareRank(rank, bestRank) < 0) { best = lf; bestRank = rank; }
    }
    if (!best) return null;
    var name = cleanThreadName(best.text);
    if (!name) return null;
    var date = '';
    var dateCount = 0;
    var dateTexts = [];
    var preview = '';
    for (var k = 0; k < leaves.length; k++) {
      var lf2 = leaves[k];
      if (lf2 === best || lf2.text === best.text) continue;
      if (looksLikeDateText(lf2.text)) {
        // Real rows render the date twice (hidden span + visible <abbr>); the
        // hidden copy is not visible, but count unique strings to be safe.
        if (dateTexts.indexOf(lf2.text) < 0) { dateTexts.push(lf2.text); dateCount += 1; }
        if (!date) date = lf2.text;
        continue;
      }
      if (lf2.top < best.top + 2) continue;          // preview sits below the name line
      if (lf2.left < rootRect.left + 20) continue;   // skip avatar initials / left badges
      if (lf2.text.length > 160) continue;
      if (lf2.text.length > preview.length) preview = lf2.text;
    }
    return { name: name, date: date, preview: preview, dateCount: dateCount };
  }

  function sanitizeBgUrl(raw) {
    var s = String(raw || '').trim().replace(/^url\((['"]?)(.*)\1\)$/i, '$2');
    return sanitizeAvatarUrl(s);
  }

  // Grab the avatar already rendered on the page for this conversation row.
  function extractRowAvatar(el, rootRect) {
    if (!el || !rootRect) return '';
    var bestUrl = '';
    var bestScore = -Infinity;
    var centerY = rootRect.top + rootRect.height / 2;

    function consider(node, src) {
      var url = sanitizeAvatarUrl(src);
      if (!url) return;
      if (!isVisible(node)) return;
      var r;
      try { r = node.getBoundingClientRect(); } catch (e) { return; }
      if (r.width < 20 || r.height < 20 || r.width > 112 || r.height > 112) return;
      var ratio = r.width / r.height;
      if (ratio < 0.68 || ratio > 1.45) return;
      if (r.left < rootRect.left - 8) return;
      if (r.left > rootRect.left + Math.min(150, rootRect.width * 0.45)) return;
      if (r.bottom < rootRect.top - 2 || r.top > rootRect.bottom + 2) return;
      var size = (r.width + r.height) / 2;
      var score = 1000
        - (r.left - rootRect.left) * 4
        - Math.abs((r.top + r.height / 2) - centerY) * 2
        - Math.abs(size - 36) * 2
        - Math.abs(ratio - 1) * 30;
      if (score > bestScore) { bestScore = score; bestUrl = url; }
    }

    var imgs = el.querySelectorAll('img, image');
    for (var i = 0; i < imgs.length; i++) {
      var im = imgs[i];
      var src = '';
      if (im.tagName === 'IMG') src = im.currentSrc || im.getAttribute('src') || im.src || '';
      else src = im.getAttribute('href') || im.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
      consider(im, src);
    }

    var all = el.querySelectorAll('*');
    for (var j = 0; j < all.length; j++) {
      var n = all[j];
      if (n === el) continue;
      var r2;
      try { r2 = n.getBoundingClientRect(); } catch (e) { continue; }
      if (r2.width < 20 || r2.height < 20 || r2.width > 112 || r2.height > 112) continue;
      var cs;
      try { cs = getComputedStyle(n); } catch (e) { continue; }
      if (!cs.backgroundImage || cs.backgroundImage === 'none' || cs.backgroundImage.indexOf('url(') < 0) continue;
      consider(n, sanitizeBgUrl(cs.backgroundImage));
    }
    return bestUrl;
  }

  /* ------------------------ Row candidate heuristics ------------------ */

  // Host-page promo/upsell cards (ads, "connect Instagram") live in the same
  // left column as the conversation list; they must never become customers.
  function looksLikePromoRow(text) {
    var t = Core.normalizeSpace(text).toLowerCase();
    if (!t) return true;
    if (/(kết nối|liên kết|connect)[^.]{0,40}instagram/.test(t) && /(tìm hiểu thêm|lúc khác|kết nối ngay|có thể kết nối)/.test(t)) return true;
    if (/giảm\s+\d+\s*%\s+chi phí/.test(t)) return true;
    if (/quảng cáo dùng nhiều đích/.test(t)) return true;
    return false;
  }

  function isAriaRowElement(el) {
    var role = (el.getAttribute('role') || '').toLowerCase();
    return /^(row|listitem|option|gridcell|treeitem)$/.test(role);
  }

  function isSemanticRowElement(el) {
    if (!el || !el.getAttribute) return false;
    var roleEl = (el.getAttribute('role') || '').toLowerCase();
    if (/^(row|listitem|option|gridcell|treeitem|presentation)$/.test(roleEl)) return true;
    return el.tagName === 'LI' || el.tagName === 'ARTICLE';
  }

  function parseRadiusPx(cs, refWidth) {
    var br = String(cs.borderTopLeftRadius || cs.borderRadius || '0').split(/[ \/]/)[0] || '0';
    if (/%$/.test(br)) return (parseFloat(br) / 100) * refWidth;
    return parseFloat(br) || 0;
  }

  // Avatar rendered as a round coloured disc with 1-3 initials, OR a round
  // grey placeholder (deleted / anonymous users have no <img> at all, just a
  // 48px round div with an opaque background and no text). Still counts as an
  // avatar visual so those threads are not dropped.
  function isRoundAvatarFallback(node, cs, r, rootRect) {
    if (r.width < 28 || r.height < 28 || r.width > 72 || r.height > 72) return false;
    var ratio = r.width / r.height;
    if (ratio < 0.78 || ratio > 1.28) return false;
    var radius = parseRadiusPx(cs, r.width);
    if (radius < Math.min(r.width, r.height) * 0.42) return false;
    var bgc = String(cs.backgroundColor || '');
    if (!bgc || bgc === 'transparent' || /^rgba\([^)]*,\s*0(?:\.0+)?\)$/.test(bgc)) return false;
    var txt = Core.normalizeSpace(node.textContent);
    if (txt.length > 3) return false;
    var cx = r.left + r.width / 2;
    return cx >= rootRect.left + 2 && cx <= rootRect.left + Math.min(96, rootRect.width * 0.3);
  }

  function isRowAvatarVisual(node, rootRect) {
    var tag = node.tagName;
    if (tag === 'svg' || tag === 'SVG') return false;
    var isImg = tag === 'IMG' || tag === 'IMAGE';
    var role = (node.getAttribute('role') || '').toLowerCase();
    var cs;
    try { cs = getComputedStyle(node); } catch (e) { return false; }
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    var r;
    try { r = node.getBoundingClientRect(); } catch (e) { return false; }
    if (r.width < 28 || r.height < 28 || r.width > 96 || r.height > 96) return false;
    var ratio = r.width / r.height;
    if (ratio < 0.7 || ratio > 1.43) return false;
    var cx = r.left + r.width / 2;
    if (cx < rootRect.left + 2 || cx > rootRect.left + Math.min(132, rootRect.width * 0.4)) return false;
    var cy = r.top + r.height / 2;
    if (cy < rootRect.top + 2 || cy > rootRect.top + rootRect.height * 0.68) return false;
    if (isImg) return true;
    var bg = cs.backgroundImage || '';
    if (bg && bg !== 'none' && bg.indexOf('url(') >= 0) return true;
    if (role === 'img') return true;
    return isRoundAvatarFallback(node, cs, r, rootRect);
  }

  // Count avatar-like visuals on the left side of a row, ignoring visuals
  // nested inside another counted visual (e.g. <img> inside a round <div>).
  function countRowAvatarVisuals(el, rootRect) {
    var found = [];
    var nodes = el.querySelectorAll('img, image, [role="img"], div, span, i, figure');
    for (var i = 0; i < nodes.length; i++) {
      if (isRowAvatarVisual(nodes[i], rootRect)) found.push(nodes[i]);
    }
    var count = 0;
    for (var a = 0; a < found.length; a++) {
      var nested = false;
      for (var b = 0; b < found.length; b++) {
        if (a !== b && found[b].contains(found[a])) { nested = true; break; }
      }
      if (!nested) count++;
    }
    return count;
  }

  function countRowControls(el) {
    var n = 0;
    var nodes = el.querySelectorAll('button, a[href], input, select, textarea, [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="combobox"], [contenteditable="true"]');
    for (var i = 0; i < nodes.length; i++) {
      if (isVisible(nodes[i])) n++;
    }
    return n;
  }

  // The element to call .click() on so the host page opens this conversation.
  // Business Suite wraps each row in a non-clickable positioning div whose
  // child (full row size, cursor:pointer) carries the click handler, so a
  // click on the outer wrapper would never reach the child. Pick the largest
  // pointer/interactive element that covers most of the row; on equal area
  // the deepest one wins (clicks bubble back up to every ancestor handler).
  function findRowClickTarget(el, rowRect) {
    if (!el) return el;
    if (el.tagName === 'A' && el.hasAttribute('href')) return el;
    var best = el;
    var bestArea = rowRect.width * rowRect.height;
    var bestDepth = 0;
    var nodes = el.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      var tag = n.tagName;
      if (tag === 'IMG' || tag === 'svg' || tag === 'SVG') continue;
      var role = (n.getAttribute('role') || '').toLowerCase();
      var cs;
      try { cs = getComputedStyle(n); } catch (e) { continue; }
      var interactive = cs.cursor === 'pointer'
        || tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY'
        || /^(button|link|menuitem|option)$/.test(role)
        || (n.hasAttribute('tabindex') && n.getAttribute('tabindex') !== '-1');
      if (!interactive) continue;
      var r;
      try { r = n.getBoundingClientRect(); } catch (e) { continue; }
      if (r.width < rowRect.width * 0.5 || r.height < rowRect.height * 0.5) continue;
      if (r.left < rowRect.left - 6 || r.top < rowRect.top - 6 || r.right > rowRect.right + 6 || r.bottom > rowRect.bottom + 6) continue;
      var area = r.width * r.height;
      var depth = 0;
      var p = n;
      while (p && p !== el) { depth += 1; p = p.parentElement; }
      if (area > bestArea + 1 || (Math.abs(area - bestArea) <= 1 && depth > bestDepth)) {
        best = n; bestArea = area; bestDepth = depth;
      }
    }
    return best;
  }

  // Meta Business Suite tags each conversation row with the Facebook contact
  // id. It is already in the page DOM (not an API call) and gives same-name
  // threads a stable key across rescans. Empty when the host page doesn't
  // expose it.
  function readContactId(el) {
    if (!el || !el.closest) return '';
    var holder = (el.getAttribute && el.getAttribute('data-maiba-contact-id')) ? el : el.closest('[data-maiba-contact-id]');
    if (!holder) return '';
    var id = String(holder.getAttribute('data-maiba-contact-id') || '').replace(/[^a-zA-Z0-9_]/g, '');
    if (id.length < 4 || id.length > 48) return '';
    return id;
  }

  // Validate one candidate row element. Returns metadata or null.
  //   requireAvatar: true -> the element must show exactly one avatar-like
  //                  visual on its left (keeps ad cards, headers and multi-row
  //                  wrappers out). Thread links (<a href=/messages/...>) may
  //                  skip this.
  //   minLeaves: minimum text leaves (1 for thread links, 2 otherwise)
  //   maxControls: more interactive controls than this means it's a promo
  //                card / panel, not a conversation row.
  function inspectRowElement(el, opts) {
    if (!el || !el.isConnected) return null;
    if (el.closest && el.closest('#mtinbox-host')) return null;
    if (!isVisible(el)) return null;
    var r;
    try { r = el.getBoundingClientRect(); } catch (e) { return null; }
    if (r.width < 150 || r.height < 40 || r.height > 230) return null;
    var vw = window.innerWidth || 0;
    if (vw && r.left > vw * 0.62) return null;
    if (r.left < -12) return null;
    if (vw && r.width > Math.min(vw * 0.8, 920)) return null;
    var text = Core.normalizeSpace(el.textContent);
    if (text.length < 2 || text.length > 900) return null;
    if (looksLikePromoRow(text)) return null;

    var url = '';
    if (el.tagName === 'A') {
      if (!isThreadLinkHref(el.getAttribute('href') || '')) return null;
      url = Core.normalizeUrl(el.href);
      if (!url) return null;
    } else {
      var innerLinks = el.querySelectorAll('a[href]');
      for (var k = 0; k < innerLinks.length; k++) {
        if (innerLinks[k].closest && innerLinks[k].closest('#mtinbox-host')) continue;
        if (!isThreadLinkHref(innerLinks[k].getAttribute('href') || '')) continue;
        var u = Core.normalizeUrl(innerLinks[k].href);
        if (u) { url = u; break; }
      }
    }

    var visuals = countRowAvatarVisuals(el, r);
    if (opts.requireAvatar) {
      if (visuals !== 1) return null;
    } else if (visuals > 3) {
      return null;
    }
    if (countRowControls(el) > (opts.maxControls || 3)) return null;

    var info = analyzeRow(el, opts.minLeaves || 2);
    if (!info) return null;
    if (info.dateCount > 2) return null;

    return {
      el: el,
      clickEl: findRowClickTarget(el, r),
      rect: r,
      tier: opts.tier || 0,
      name: info.name,
      date: info.date || '',
      preview: info.preview || '',
      avatar: extractRowAvatar(el, r),
      url: url,
      contactId: readContactId(el)
    };
  }

  // Pick the final, non-overlapping rows out of validated candidates.
  // Lower tier wins (semantic row > clickable row > plain wrapper); on a tie
  // the outer element wins because it carries avatar, date and click target.
  function chooseRowCandidates(cands) {
    var sorted = cands.slice().sort(function (a, b) {
      if (a.tier !== b.tier) return a.tier - b.tier;
      var areaA = a.rect.width * a.rect.height;
      var areaB = b.rect.width * b.rect.height;
      if (areaA !== areaB) return areaB - areaA;
      return 0;
    });
    var chosen = [];
    for (var i = 0; i < sorted.length; i++) {
      var c = sorted[i];
      var skip = false;
      for (var j = 0; j < chosen.length; j++) {
        var p = chosen[j];
        if (p.el === c.el || p.el.contains(c.el) || c.el.contains(p.el)) { skip = true; break; }
      }
      if (!skip) chosen.push(c);
    }
    chosen.sort(function (a, b) { return (a.rect.top - b.rect.top) || (a.rect.left - b.rect.left); });
    return chosen;
  }

  // Row position inside the scroller's content (independent of scrollTop).
  // Used by the scan loop to recognise a row it has already seen.
  function rowContentY(rect, container, rootRect) {
    if (container) {
      var base = rootRect || container.getBoundingClientRect();
      return Math.round(rect.top - base.top + container.scrollTop);
    }
    return Math.round(rect.top + (window.scrollY || 0));
  }

  // Snapshot items keep raw name/date/y; stable keys and locators are assigned
  // by assignLocatorKeys once the rows of this snapshot/list are known.
  function buildRowItems(container, chosen) {
    var items = [];
    if (!chosen || !chosen.length) return items;
    var cRect = null;
    if (container) {
      try { cRect = container.getBoundingClientRect(); } catch (e) { cRect = null; }
    }
    for (var i = 0; i < chosen.length; i++) {
      var c = chosen[i];
      items.push({
        el: c.clickEl || c.el,
        name: c.name,
        url: c.url || '',
        avatar: c.avatar || '',
        date: c.date || '',
        preview: c.preview || '',
        y: rowContentY(c.rect, container, cRect),
        tier: c.tier,
        contactId: c.contactId || '',
        key: '',
        locator: null
      });
    }
    return items;
  }

  // Final key assignment for locator (no URL) rows. A name that appears only
  // once gets the stable "just the name" key, so rescans (even after the date
  // text changes) do not duplicate it. Names appearing more than once are
  // split by the host page's contact id (when present, most stable) or by
  // date, plus #2, #3... when both collide. Tags the current DOM element with
  // data-mtinbox-key so row opening can find it again quickly.
  function assignLocatorKeys(rows) {
    var counts = {};
    var i;
    for (i = 0; i < rows.length; i++) {
      if (rows[i].url) continue;
      var n = Core.normalizeName(rows[i].name);
      counts[n] = (counts[n] || 0) + 1;
    }
    var seenByBase = {};
    var seenByName = {};
    for (i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row.url) {
        row.locator = null;
        row.key = Core.customerKey({ url: row.url });
        if (row.el && row.el.setAttribute) {
          try { row.el.setAttribute('data-mtinbox-key', row.key); } catch (e) {}
        }
        continue;
      }
      var norm = Core.normalizeName(row.name);
      if (!norm) { row.locator = null; row.key = ''; continue; }
      seenByName[norm] = (seenByName[norm] || 0) + 1;
      var occurrence = seenByName[norm];
      var dateNorm = Core.normalizeName(row.date || '');
      var contact = String(row.contactId || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
      var base;
      if (counts[norm] === 1) base = norm;
      else if (contact) base = norm + '|c' + contact;
      else base = norm + '|' + dateNorm;
      seenByBase[base] = (seenByBase[base] || 0) + 1;
      var occ = seenByBase[base];
      var rawKey = base + (occ > 1 ? '#' + occ : '');
      row.locator = {
        key: rawKey,
        name: row.name,
        date: row.date || '',
        occurrence: occurrence,
        y: typeof row.y === 'number' ? row.y : 0,
        contactId: contact
      };
      row.key = Core.customerKey(row);
      if (row.el && row.el.setAttribute) {
        try { row.el.setAttribute('data-mtinbox-key', row.key); } catch (e) {}
      }
    }
    return rows;
  }

  // Business Suite paints recycled virtualized rows with a temporary generic
  // name ("Người dùng Facebook" / "Messenger User") for a few seconds while a
  // lazy batch is still hydrating. Those are placeholders, not names (a few
  // truly anonymous threads keep them, so they are not rejected outright) —
  // a later real name must replace them.
  function isPlaceholderRowName(name) {
    var n = Core.normalizeSpace(name || '').toLowerCase();
    return n === 'người dùng facebook' || n === 'messenger user';
  }

  // Merge a row seen in this scan round into the scan-wide list.
  // Business Suite puts a stable data-maiba-contact-id on every row, so that
  // id is the primary identity: a recycled row may show a placeholder name for
  // a moment, and the later settled name must update the same entry instead of
  // creating a second customer.
  // For lists without contact ids (other inbox UIs / mocks) rows are matched
  // by normalized name + content position (y); allowDateFallback is used only
  // for page-scroll lists where a layout shift can move y between rounds.
  // verifyPass marks the settled end-to-end pass run after every lazy batch
  // has loaded; its non-placeholder names are authoritative.
  function mergeScannedRow(rows, item, round, allowDateFallback, verifyPass) {
    var i;
    var url = item.url || '';
    if (url) {
      for (i = 0; i < rows.length; i++) {
        if (rows[i].url !== url) continue;
        if (!rows[i].avatar && item.avatar) rows[i].avatar = item.avatar;
        if (item.date) rows[i].date = item.date;
        if (item.el) rows[i].el = item.el;
        if (item.contactId && !rows[i].contactId) rows[i].contactId = item.contactId;
        rows[i].lastRound = round;
        return false;
      }
      rows.push({
        name: item.name, url: url, avatar: item.avatar || '', date: item.date || '',
        preview: item.preview || '', y: item.y || 0, contactId: item.contactId || '',
        el: item.el || null, lastRound: round
      });
      return true;
    }
    var newName = item.name || '';
    var norm = Core.normalizeName(newName);
    if (!norm) return false;
    var date = item.date || '';
    var y = typeof item.y === 'number' ? item.y : 0;
    var contactId = String(item.contactId || '').replace(/[^a-zA-Z0-9_]/g, '');
    var match = null;
    if (contactId) {
      for (i = 0; i < rows.length; i++) {
        if (!rows[i].url && rows[i].contactId === contactId) { match = rows[i]; break; }
      }
    }
    if (!match) {
      for (i = 0; i < rows.length; i++) {
        var r = rows[i];
        if (r.url || Core.normalizeName(r.name) !== norm) continue;
        if (contactId && r.contactId && r.contactId !== contactId) continue;
        var samePos = Math.abs((r.y || 0) - y) <= 24;
        var sameDateLater = !!allowDateFallback && r.lastRound < round && !!date && r.date === date;
        if (!samePos && !sameDateLater) continue;
        match = r;
        break;
      }
    }
    if (match) {
      var oldName = match.name || '';
      var oldIsPlaceholder = isPlaceholderRowName(oldName);
      var newIsPlaceholder = isPlaceholderRowName(newName);
      var sameName = Core.normalizeName(oldName) === norm;
      var replaceName = false;
      if (!sameName) {
        if (oldIsPlaceholder) {
          // Stale placeholder -> settled name (real name, or the right generic label).
          replaceName = true;
        } else if (!newIsPlaceholder && verifyPass) {
          // Settled verification pass wins over a first-pass transient name.
          replaceName = true;
        }
      }
      if (replaceName) {
        match.name = newName;
        if (date) match.date = date;
        if (item.preview) match.preview = item.preview;
        match.nameRound = round;
      } else {
        if (date && !match.date) match.date = date;
        if (item.preview && !match.preview) match.preview = item.preview;
      }
      if (!match.avatar && item.avatar) match.avatar = item.avatar;
      if (item.el) match.el = item.el;
      if (contactId && !match.contactId) match.contactId = contactId;
      if (y) match.y = y;
      match.lastRound = round;
      return false;
    }
    rows.push({
      name: newName, url: '', avatar: item.avatar || '', date: date,
      preview: item.preview || '', y: y, contactId: contactId,
      el: item.el || null, lastRound: round
    });
    return true;
  }

  // Scan one list container for conversation rows: semantic rows first
  // ([role=listitem|row|option|presentation], li, article, thread links), then
  // clickable / plain div rows validated by geometry + avatar + text shape.
  function collectThreadRowsInContainer(container) {
    var raw = [];
    if (!container || !container.isConnected) return [];
    var inspected = [];

    function consider(el, tier, requireAvatar, minLeaves, maxControls) {
      if (!el || el === container || !el.isConnected) return;
      if (inspected.indexOf(el) >= 0) return;
      inspected.push(el);
      var cand = inspectRowElement(el, { tier: tier, requireAvatar: requireAvatar, minLeaves: minLeaves, maxControls: maxControls });
      if (cand) raw.push(cand);
    }

    var semantic = container.querySelectorAll('a[href], [role="row"], [role="listitem"], [role="option"], [role="gridcell"], [role="treeitem"], [role="presentation"], [role="button"], [role="link"], [tabindex], li, article');
    for (var i = 0; i < semantic.length; i++) {
      var s = semantic[i];
      var isAnchor = s.tagName === 'A' && s.hasAttribute('href');
      var threadLink = isAnchor && isThreadLinkHref(s.getAttribute('href') || '');
      var semanticRow = isSemanticRowElement(s);
      var tier = (semanticRow || threadLink) ? 0 : 1;
      consider(s, tier, !threadLink, threadLink ? 1 : 2, 6);
    }

    var loose = container.querySelectorAll('div, li, a, article, section');
    for (var d = 0; d < loose.length; d++) {
      var dv = loose[d];
      if (inspected.indexOf(dv) >= 0) continue;
      var dr;
      try { dr = dv.getBoundingClientRect(); } catch (e) { continue; }
      if (dr.width < 150 || dr.height < 40 || dr.height > 230) continue;
      var cs;
      try { cs = getComputedStyle(dv); } catch (e) { continue; }
      consider(dv, cs.cursor === 'pointer' ? 1 : 2, true, 2, 4);
    }

    return assignLocatorKeys(buildRowItems(container, chooseRowCandidates(raw)));
  }

  // Nearest ancestor that really scrolls (overflow auto/scroll/overlay, or
  // hidden which still supports programmatic scrollTop). Ancestors whose
  // scrollHeight equals clientHeight (the page shell) are skipped.
  function findScrollContainerFor(el) {
    var cur = el ? el.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      var cs;
      try { cs = getComputedStyle(cur); } catch (e) { break; }
      if (/(auto|scroll|overlay|hidden)/.test(cs.overflowY)) {
        var sh = cur.scrollHeight;
        var ch = cur.clientHeight;
        if (ch >= 36 && sh > ch + 8) {
          var r = cur.getBoundingClientRect();
          if (r.width >= 140 && r.height >= 36) return cur;
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  // Container-agnostic discovery. Business Suite's conversation list is a
  // virtualized scroller that may be narrow, short, or squeezed by ad /
  // Instagram promo cards, and its rows are plain divs with role=presentation
  // and no link. So instead of guessing containers from CSS we look for
  // row-like blocks anywhere in the left column, group them by their nearest
  // scrollable ancestor and keep the group that looks like the left-hand list.
  function harvestConversationRows() {
    var vw = window.innerWidth || 0;
    var diag = { candidates: 0, groups: 0, harvestRows: 0 };
    if (!vw) return { items: [], container: null, diagnostics: diag };
    var rightLimit = Math.max(540, vw * 0.62);
    var raw = [];
    var nodes = document.querySelectorAll('div, li, a, article, section');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.closest && el.closest('#mtinbox-host')) continue;
      var r;
      try { r = el.getBoundingClientRect(); } catch (e) { continue; }
      if (r.width < 150 || r.height < 40 || r.height > 230) continue;
      if (r.left < -12 || r.left > vw * 0.48) continue;
      if (r.width > Math.min(vw * 0.8, 920)) continue;
      if (r.left + r.width > rightLimit) continue;
      var isAnchor = el.tagName === 'A' && el.hasAttribute('href');
      var threadLink = isAnchor && isThreadLinkHref(el.getAttribute('href') || '');
      var tier = 2;
      if (threadLink) {
        tier = 0;
      } else if (isAriaRowElement(el) || isSemanticRowElement(el)) {
        tier = 0;
      } else {
        var cs;
        try { cs = getComputedStyle(el); } catch (e) { continue; }
        if (cs.cursor === 'pointer') tier = 1;
      }
      var cand = inspectRowElement(el, { tier: tier, requireAvatar: !threadLink, minLeaves: threadLink ? 1 : 2, maxControls: 3 });
      if (cand) raw.push(cand);
    }
    diag.candidates = raw.length;

    var groups = [];
    for (var g = 0; g < raw.length; g++) {
      var c = raw[g];
      var sc = null;
      try { sc = findScrollContainerFor(c.el); } catch (e) { sc = null; }
      var grp = null;
      for (var gi = 0; gi < groups.length; gi++) {
        if (groups[gi].container === sc) { grp = groups[gi]; break; }
      }
      if (!grp) { grp = { container: sc, cands: [] }; groups.push(grp); }
      grp.cands.push(c);
    }
    diag.groups = groups.length;

    var best = null;
    for (var gj = 0; gj < groups.length; gj++) {
      var grp2 = groups[gj];
      var chosen = chooseRowCandidates(grp2.cands);
      if (!chosen.length) continue;
      var leftMost = Infinity;
      var tier0 = 0;
      for (var cl = 0; cl < chosen.length; cl++) {
        if (chosen[cl].rect.left < leftMost) leftMost = chosen[cl].rect.left;
        if (chosen[cl].tier === 0) tier0 += 1;
      }
      var score = chosen.length * 100 + tier0 * 5;
      // The conversation list always hugs the left edge of the window; this
      // keeps message bubbles in the right-hand thread pane out.
      if (leftMost <= vw * 0.25 + 8) score += 50000;
      if (grp2.container) score += 10;
      if (!best || score > best.score) best = { score: score, container: grp2.container, chosen: chosen };
    }
    diag.harvestRows = best ? best.chosen.length : 0;
    if (!best || !best.chosen.length) return { items: [], container: null, diagnostics: diag };

    if (best.container && best.container.isConnected) {
      var scoped = collectThreadRowsInContainer(best.container);
      if (scoped.length) {
        try { best.container.setAttribute('data-mtinbox-list', '1'); } catch (e) {}
        return { items: scoped, container: best.container, diagnostics: diag };
      }
    }
    return { items: buildRowItems(best.container, best.chosen), container: best.container || null, diagnostics: diag };
  }

  // Anchor-based rows (Messenger web and any inbox that renders threads as <a href>).
  function collectThreadItems() {
    var vw = window.innerWidth || 0;
    var items = [];
    var seen = {};
    var anchors = document.querySelectorAll('a[href]');
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (a.closest && a.closest('#mtinbox-host')) continue;
      if (!isThreadLinkHref(a.getAttribute('href') || '')) continue;
      if (!isVisible(a)) continue;
      var r;
      try { r = a.getBoundingClientRect(); } catch (e) { continue; }
      if (r.left > vw * 0.6) continue;
      if (r.width < 150 || r.width > vw * 0.7 || r.height < 42 || r.height > 190) continue;
      var info = analyzeRow(a, 2);
      if (!info) continue;
      var url = Core.normalizeUrl(a.href);
      if (!url) continue;
      var key = Core.customerKey({ url: url });
      if (!key || seen[key]) continue;
      seen[key] = true;
      items.push({
        el: a, name: info.name, url: url, avatar: extractRowAvatar(a, r),
        date: info.date || '', preview: info.preview || '', y: 0,
        locator: null, key: key
      });
    }
    return items;
  }

  // Last-resort structured container discovery (used only when no row-like
  // block and no thread link was found at all).
  function findConversationContainers() {
    var vw = window.innerWidth || 0;
    var list = [];
    var all = document.querySelectorAll('div, section, ul, main, aside');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el === document.body || el === document.documentElement) continue;
      if (el.closest && el.closest('#mtinbox-host')) continue;
      if (!isVisible(el)) continue;
      var cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      var scrollable = /(auto|scroll|overlay|hidden)/.test(cs.overflowY);
      var role = (el.getAttribute('role') || '').toLowerCase();
      var label = (el.getAttribute('aria-label') || '');
      var listy = /^(list|grid|feed|treegrid)$/.test(role) || /conversation|thread|message|inbox|chat|hộp thư|hội thoại|tin nhắn|trò chuyện/i.test(label);
      if (!scrollable && !listy) continue;
      var r;
      try { r = el.getBoundingClientRect(); } catch (e) { continue; }
      if (r.left > vw * 0.6 || r.left < -4) continue;
      if (r.width < 180 || r.width > Math.min(vw * 0.8, 960)) continue;
      if (r.left + r.width > vw * 0.88) continue;
      if (r.height < 40) continue;
      if (el.scrollHeight < 24) continue;
      var scrollRange = Math.max(0, el.scrollHeight - el.clientHeight);
      if (scrollRange < 9 && !listy) continue;
      var score = (scrollRange > 8 ? 60000 + Math.min(scrollRange, 50000) : 0) + Math.min(el.scrollHeight, 50000) * 0.15;
      list.push({ el: el, score: score });
    }
    list.sort(function (a, b) { return b.score - a.score; });
    var out = [];
    for (var k = 0; k < list.length && k < 8; k++) out.push(list[k].el);
    return out;
  }

  // Collect currently rendered conversations. When a container is known it is
  // scanned directly (fast, virtualized rows included); otherwise harvest the
  // page, then try thread links, then structured containers.
  function collectConversationSnapshot(preferredContainer) {
    if (preferredContainer && preferredContainer.isConnected) {
      var prefItems = collectThreadRowsInContainer(preferredContainer);
      if (prefItems.length || preferredContainer.getAttribute('data-mtinbox-list') === '1') {
        return { items: prefItems, container: preferredContainer, diagnostics: null };
      }
    }
    var harvest = harvestConversationRows();
    if (harvest.items.length) return harvest;

    var anchors = collectThreadItems();
    if (anchors.length) {
      return { items: anchors, container: findScrollContainerFor(anchors[0].el), diagnostics: harvest.diagnostics || null };
    }
    var containers = findConversationContainers();
    for (var i = 0; i < containers.length; i++) {
      var items = collectThreadRowsInContainer(containers[i]);
      if (items.length) {
        try { containers[i].setAttribute('data-mtinbox-list', '1'); } catch (e) {}
        return { items: items, container: containers[i], diagnostics: harvest.diagnostics || null };
      }
    }
    return { items: [], container: null, diagnostics: harvest.diagnostics || null };
  }

  /* --------------------------- Row navigation ----------------------- */

  var rowNavBusy = false;

  function matchLocatorInItems(items, loc) {
    if (!loc) return null;
    var i;
    for (i = 0; i < items.length; i++) {
      if (!items[i].locator) continue;
      if (loc.contactId && items[i].locator.contactId && items[i].locator.contactId !== loc.contactId) continue;
      if (items[i].locator.key === loc.key) return items[i];
    }
    // Same-name rows: the contact id disambiguates even when the visible
    // subset gives the key a different suffix than the full-list scan.
    if (loc.contactId) {
      for (i = 0; i < items.length; i++) {
        if (items[i].locator && items[i].locator.contactId === loc.contactId) return items[i];
      }
    }
    var matches = [];
    for (i = 0; i < items.length; i++) {
      if (!items[i].locator && !items[i].url) continue;
      if (Core.sameName(items[i].name, loc.name || '')) matches.push(items[i]);
    }
    if (matches.length) {
      var idx = Math.min(Math.max((loc.occurrence || 1) - 1, 0), matches.length - 1);
      return matches[idx];
    }
    return null;
  }

  function findTaggedRow(loc) {
    var targetKey = Core.customerKey({ locator: loc });
    var tagged = document.querySelectorAll('[data-mtinbox-key]');
    for (var i = 0; i < tagged.length; i++) {
      if (tagged[i].getAttribute('data-mtinbox-key') !== targetKey || !isVisible(tagged[i])) continue;
      // Virtualized lists recycle row elements, so a tag can outlive the row
      // it was written on. Trust it only while the element still belongs to
      // the same contact.
      if (loc && loc.contactId) {
        var liveCid = readContactId(tagged[i]);
        if (liveCid !== loc.contactId) continue;
      }
      return tagged[i];
    }
    return null;
  }

  async function findRowElementForLocator(loc) {
    var el = findTaggedRow(loc);
    if (el) return el;
    var snap = collectConversationSnapshot();
    var hit = matchLocatorInItems(snap.items, loc);
    if (hit) return hit.el;
    var container = snap.container;
    if (!container) return null;
    var startTop = container.scrollTop;
    try {
      // The scan stored the row's content position: jump straight there first
      // instead of walking hundreds of rows from the top.
      if (loc.y > 0) {
        var jumpTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, loc.y - Math.floor(container.clientHeight / 2) + 40));
        container.scrollTop = jumpTop;
        try { container.dispatchEvent(new Event('scroll', { bubbles: false })); } catch (e) {}
        await sleep(450);
        snap = collectConversationSnapshot(container);
        hit = matchLocatorInItems(snap.items, loc);
        if (hit) return hit.el;
        await sleep(340);
        snap = collectConversationSnapshot(container);
        hit = matchLocatorInItems(snap.items, loc);
        if (hit) return hit.el;
      }
      if (container.scrollTop > 0) {
        container.scrollTop = 0;
        try { container.dispatchEvent(new Event('scroll', { bubbles: false })); } catch (e) {}
        await sleep(300);
        snap = collectConversationSnapshot(container);
        hit = matchLocatorInItems(snap.items, loc);
        if (hit) return hit.el;
      }
      for (var round = 0; round < 140; round++) {
        snap = collectConversationSnapshot(container);
        hit = matchLocatorInItems(snap.items, loc);
        if (hit) return hit.el;
        if (container.scrollTop + container.clientHeight >= container.scrollHeight - 8) break;
        container.scrollTop = Math.min(container.scrollTop + Math.max(220, Math.floor(container.clientHeight * 0.75)), container.scrollHeight);
        try { container.dispatchEvent(new Event('scroll', { bubbles: false })); } catch (e) {}
        await sleep(380);
      }
      try { container.scrollTop = startTop; } catch (e) {}
      return null;
    } catch (e) {
      try { container.scrollTop = startTop; } catch (e2) {}
      return null;
    }
  }

  async function openRowCustomer(c) {
    if (!c || !c.locator || !c.locator.key) return false;
    if (rowNavBusy) return false;
    rowNavBusy = true;
    try {
      var el = await findRowElementForLocator(c.locator);
      if (!el) {
        toast('Chưa thấy hội thoại “' + (c.name || 'khách') + '” trong danh sách bên trái. Anh cuộn tới hội thoại đó rồi mở tay giúp em nhé.', 'warn');
        return false;
      }
      try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
      await sleep(200);
      try { el.click(); } catch (e) {}
      toast('Đang mở hội thoại của ' + (c.name || 'khách') + '…', 'info');
      await sleep(520);
      ui.liveNameEdited = false;
      syncLiveName(true);
      return true;
    } finally {
      rowNavBusy = false;
    }
  }

  /* --------------------------- Scan UI / loop ----------------------- */

  function scanStatusText() {
    if (scan.active) {
      var msg = 'Đang quét… đã thấy ' + scan.found + ' hội thoại';
      if (scan.added) msg += ', thêm mới ' + scan.added;
      if (scan.dupes) msg += ', bỏ qua ' + scan.dupes + ' khách đã có';
      return msg + '. Anh giữ nguyên trang, em tự cuộn danh sách bên trái.';
    }
    if (ui.scanSummary) return ui.scanSummary;
    return 'Bấm “Quét hội thoại” để lấy toàn bộ hội thoại đang có trong cột bên trái. Chọn thư mục “Tất cả tin nhắn” trước khi quét.';
  }

  function updateScanProgress() {
    if (tabsEl) renderTabs();
    if (!viewEl || ui.tab !== 'customers') return;
    var st = shadow.getElementById('mt-scan-status');
    if (st) {
      st.textContent = scanStatusText();
      st.className = 'mt-note' + (scan.active ? ' is-scanning' : '');
    }
    var btn = shadow.getElementById('mt-scan-btn');
    if (btn) {
      btn.disabled = scan.active;
      btn.textContent = scan.active ? 'Đang quét…' : 'Quét hội thoại';
    }
    var stop = shadow.getElementById('mt-scan-stop');
    if (stop) stop.hidden = !scan.active;
  }

  function describeScanContainer(container) {
    if (!container) return null;
    var r;
    try { r = container.getBoundingClientRect(); } catch (e) { return { tag: container.tagName }; }
    return {
      tag: container.tagName,
      id: container.id || '',
      cls: String(container.className || '').slice(0, 80),
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
      clientHeight: container.clientHeight,
      scrollHeight: container.scrollHeight,
      scrollTop: Math.round(container.scrollTop)
    };
  }

  // Scan every conversation in the left-hand list, however many there are and
  // however the host page lazy-loads / virtualizes them. Scan-only: nothing is
  // ever opened or sent from here. The list is scrolled step by step to the end
  // (plus small bottom "wiggles" that trigger Business Suite's next lazy
  // batch), rows are deduped by content position + contact id, keys are
  // assigned once the full list is known, then all new customers are merged in
  // and the list scroll position is restored.
  async function handleScanThreads() {
    if (scan.active) return;
    scan = {
      active: true,
      cancel: false,
      found: 0,
      added: 0,
      dupes: 0,
      rounds: 0,
      container: null
    };
    ui.scanSummary = '';
    renderView();
    toast('Bắt đầu quét hội thoại. Giữ nguyên trang, em tự cuộn danh sách bên trái…', 'info');

    var container = null;
    var rows = [];
    var firstDiag = null;
    var startScrollTop = null;
    var stoppedByUser = false;
    var timedOut = false;
    var maxRounds = 600;
    var maxMs = 9 * 60 * 1000;
    var startedAt = Date.now();
    var lastHeight = 0;
    var initialHeight = 0;
    var finalHeight = 0;
    var calm = 0;
    var wiggles = 0;
    var wiggleCount = 0;
    var pendingReturn = false;
    var returnTop = null;
    var verifyRounds = 0;
    var round;

    function absorb(items, roundNo, verifyPass) {
      var fresh = 0;
      // Position-based dedupe is reliable inside a scroll container; the date
      // fallback is only for page-scroll lists where a layout shift may move y.
      var allowDateFallback = !container;
      for (var i = 0; i < items.length; i++) {
        if (mergeScannedRow(rows, items[i], roundNo, allowDateFallback, !!verifyPass)) fresh += 1;
      }
      if (fresh) {
        scan.found = rows.length;
        updateScanProgress();
      }
      return fresh;
    }

    function scrollEvent(el) {
      try { el.dispatchEvent(new Event('scroll', { bubbles: false })); } catch (e) {}
    }

    try {
      // ---- Initial discovery: find the list and its first rows ----------
      for (var boot = 0; boot < 3 && !scan.cancel; boot++) {
        var first = collectConversationSnapshot(container);
        if (!firstDiag && first.diagnostics) firstDiag = first.diagnostics;
        if (!container && first.container) {
          container = first.container;
          startScrollTop = container.scrollTop;
          scan.container = container;
        }
        if (first.items.length) absorb(first.items, 0);
        if (container || first.items.length) break;
        await sleep(450);
      }

      // Always scan from the top, even if the user had scrolled the list down
      // before pressing "Quét hội thoại"; restore afterwards.
      if (container) {
        if (startScrollTop == null) startScrollTop = container.scrollTop;
        if (startScrollTop > 4) {
          try { container.scrollTop = 0; } catch (e) {}
          scrollEvent(container);
          await sleep(450);
          absorb(collectConversationSnapshot(container).items, 0);
        }
        lastHeight = container.scrollHeight;
        initialHeight = lastHeight;
      }

      // ---- Main loop -----------------------------------------------------
      for (round = 1; round <= maxRounds; round++) {
        if (scan.cancel) { stoppedByUser = true; break; }
        if (Date.now() - startedAt > maxMs) { timedOut = true; break; }
        if (container && !container.isConnected) { container = null; scan.container = null; }

        if (!container) {
          // No scrollable list found: collect what the window shows and scroll
          // the page slowly to the bottom.
          var winSnap = collectConversationSnapshot(null);
          if (!firstDiag && winSnap.diagnostics) firstDiag = winSnap.diagnostics;
          absorb(winSnap.items, round);
          scan.rounds = round;
          var docEl = document.scrollingElement || document.documentElement;
          var winY = window.scrollY || 0;
          var winBottom = winY + (window.innerHeight || 0) >= (docEl.scrollHeight || 0) - 4;
          if (winBottom) {
            if (winSnap.items.length) calm = 0; else calm += 1;
            if (calm >= 3) break;
          } else {
            calm = 0;
            window.scrollBy(0, Math.max(200, Math.round((window.innerHeight || 600) * 0.75)));
          }
          await sleep(550);
          continue;
        }

        var sh = container.scrollHeight;
        var ch = container.clientHeight;
        var st = container.scrollTop;
        if (sh !== lastHeight) { lastHeight = sh; calm = 0; wiggles = 0; }
        var atBottom = st + ch >= sh - 6;

        if (pendingReturn) {
          // Back to the bottom we wiggled away from. Do NOT jump to the new
          // scrollHeight: Business Suite lazy-loads by appending rows BELOW the
          // old bottom, so after growth we are no longer at the bottom and the
          // main loop walks down through the fresh batch step by step (jumping
          // straight to the new bottom would skip most of that batch).
          pendingReturn = false;
          container.scrollTop = returnTop == null ? Math.max(0, sh - ch) : returnTop;
          scrollEvent(container);
          await sleep(520);
          var shRet = container.scrollHeight;
          if (shRet !== lastHeight) { lastHeight = shRet; calm = 0; wiggles = 0; }
          absorb(collectConversationSnapshot(container).items, round);
          scan.rounds = round;
          continue;
        }

        absorb(collectConversationSnapshot(container).items, round);
        scan.rounds = round;

        if (!atBottom) {
          calm = 0;
          container.scrollTop = Math.min(st + Math.max(200, Math.floor(ch * 0.85)), sh);
          scrollEvent(container);
          await sleep(420);
          continue;
        }

        // At the bottom: make sure the bottom edge is reached, then give the
        // host page time to lazy-load the next batch.
        container.scrollTop = sh;
        scrollEvent(container);
        await sleep(480);
        var sh2 = container.scrollHeight;
        var fresh2 = absorb(collectConversationSnapshot(container).items, round);
        if (sh2 !== lastHeight) { lastHeight = sh2; calm = 0; wiggles = 0; continue; }
        if (fresh2 > 0) { calm = 0; continue; }
        calm += 1;
        if (calm < 2) continue;
        // Calm at the true bottom. Real Business Suite only loads the next
        // batch after fresh scroll activity near the bottom, so wiggle up one
        // step and return (handled by pendingReturn on the next round).
        if (wiggles >= 3) break;
        wiggles += 1;
        wiggleCount += 1;
        calm = 0;
        returnTop = Math.max(0, sh - ch);
        container.scrollTop = Math.max(0, returnTop - Math.max(220, Math.floor(ch * 0.85)));
        scrollEvent(container);
        pendingReturn = true;
        await sleep(320);
      }
      if (round > maxRounds) timedOut = true;

      // ---- Verification pass ---------------------------------------------
      // Virtualized rows are sometimes recycled with a placeholder name
      // ("Người dùng Facebook" / "Messenger User") for a few seconds while a
      // lazy batch hydrates. Now that every batch is loaded, walk the list one
      // more time so settled names replace placeholders (and any row that was
      // not rendered during the lazy pass still gets picked up). This pass is
      // fast because no new rows need to be fetched.
      if (container && container.isConnected && rows.length && !stoppedByUser && !timedOut) {
        var vRound = round + 1;
        try { container.scrollTop = 0; } catch (e) {}
        scrollEvent(container);
        await sleep(450);
        absorb(collectConversationSnapshot(container).items, vRound, true);
        for (var v = 0; v < maxRounds; v++) {
          if (scan.cancel) { stoppedByUser = true; break; }
          if (Date.now() - startedAt > maxMs) { timedOut = true; break; }
          if (!container.isConnected) break;
          var vSh = container.scrollHeight;
          var vCh = container.clientHeight;
          var vSt = container.scrollTop;
          if (vSt + vCh >= vSh - 4) break;
          var vStep = Math.max(180, Math.floor(vCh * 0.72));
          container.scrollTop = Math.min(vSt + vStep, vSh);
          scrollEvent(container);
          await sleep(320);
          vRound += 1;
          verifyRounds += 1;
          absorb(collectConversationSnapshot(container).items, vRound, true);
        }
        // One last read at the bottom so the final rows are settled too.
        await sleep(320);
        absorb(collectConversationSnapshot(container).items, vRound + 1, true);
        scan.rounds = vRound;
      }
      if (container) finalHeight = container.scrollHeight;
    } finally {
      if (container && startScrollTop != null) {
        try { container.scrollTop = startScrollTop; } catch (e) {}
        scrollEvent(container);
      }

      // Assign stable keys to the full list (so same-name threads get their
      // contact-id/date suffix) and merge everyone into the customer list.
      assignLocatorKeys(rows);
      var incoming = [];
      for (var r = 0; r < rows.length; r++) {
        if (!rows[r].key) continue;
        incoming.push({
          name: rows[r].name,
          url: rows[r].url || '',
          note: '',
          avatar: rows[r].avatar || '',
          scanned: true,
          locator: rows[r].locator || null
        });
      }
      var beforeCount = state.customers.length;
      if (incoming.length) addCustomers(incoming);
      var addedTotal = state.customers.length - beforeCount;
      scan.added = addedTotal;
      scan.dupes = incoming.length - addedTotal;
      scan.found = rows.length;
      scan.active = false;
      scan.cancel = false;
      scan.container = null;

      var elapsedMs = Date.now() - startedAt;
      if (scan.found === 0) {
        ui.scanSummary = 'Không thấy hội thoại nào trong cột danh sách bên trái. Anh mở thư mục “Tất cả tin nhắn” (All messages), nhớ để lộ cột hội thoại bên trái (nếu có thẻ quảng cáo / kết nối Instagram che mất danh sách thì bấm “Lúc khác” để hiện lại) rồi bấm “Quét hội thoại” lại.';
      } else if (stoppedByUser) {
        ui.scanSummary = 'Đã dừng quét: thấy ' + scan.found + ' hội thoại, thêm mới ' + scan.added + ', bỏ qua ' + scan.dupes + ' khách đã có.';
      } else {
        if (scan.added === 0) {
          ui.scanSummary = 'Đã quét xong: thấy ' + scan.found + ' hội thoại, tất cả đã có trong danh sách (' + scan.dupes + ' khách).';
        } else {
          ui.scanSummary = 'Đã quét xong: thấy ' + scan.found + ' hội thoại, thêm mới ' + scan.added + ' khách' + (scan.dupes ? ', bỏ qua ' + scan.dupes + ' khách đã có' : '') + '.';
        }
        if (timedOut) {
          ui.scanSummary += ' Danh sách rất dài nên em dừng ở giới hạn thời gian — bấm “Quét hội thoại” lần nữa để quét tiếp (khách cũ không bị trùng).';
        }
      }

      // Lightweight diagnostics for support: DevTools console shows one line
      // per scan; zero-result scans keep the details visible in the summary.
      var diagInfo = {
        found: scan.found,
        added: scan.added,
        dupes: scan.dupes,
        rounds: scan.rounds,
        verifyRounds: verifyRounds,
        wiggles: wiggleCount,
        elapsedMs: elapsedMs,
        stoppedByUser: stoppedByUser,
        timedOut: timedOut,
        container: describeScanContainer(container),
        initialHeight: initialHeight,
        finalHeight: finalHeight || (container ? container.scrollHeight : 0),
        discovery: firstDiag
      };
      try { console.info('[mtinbox] scan', diagInfo); } catch (e) {}
      if (scan.found === 0 && firstDiag) {
        ui.scanSummary += ' (Chẩn đoán: ' + firstDiag.candidates + ' dòng ứng viên, ' + firstDiag.groups + ' nhóm danh sách, ' + firstDiag.harvestRows + ' dòng hợp lệ, ' + scan.rounds + ' vòng quét.)';
      }

      persistNow();
      renderView();
      toast(ui.scanSummary, scan.found === 0 ? 'warn' : 'success');
    }
  }

  function openCustomer(id) {
    var c = findCustomer(id);
    if (!c) return;
    state.activeId = id;
    persistNow();
    if (c.url) {
      if (c.url === location.href) { renderView(); toast('Đang ở hội thoại của khách này.', 'info'); return; }
      location.href = c.url;
    } else if (c.locator && c.locator.key) {
      renderView();
      openRowCustomer(c);
    } else {
      renderView();
      toast('Khách này chưa có link hội thoại. Anh mở hội thoại trong Facebook rồi bấm Điền tin nhé.', 'info');
    }
  }

  function renameCustomer(id) {
    var c = findCustomer(id);
    if (!c) return;
    var next = window.prompt('Tên khách', c.name || '');
    if (next == null) return;
    c.name = Core.normalizeSpace(next);
    c.updatedAt = Date.now();
    saveState();
    renderView();
  }

  function deleteCustomer(id) {
    var c = findCustomer(id);
    if (!c) return;
    state.customers = state.customers.filter(function (x) { return x.id !== id; });
    if (state.activeId === id) {
      var next = Core.nextPending(state.customers, null);
      state.activeId = next ? next.id : null;
    }
    saveState();
    renderView();
    toast('Đã xóa khách khỏi danh sách.', 'info');
  }

  function cycleStatus(id) {
    var c = findCustomer(id);
    if (!c) return;
    c.status = Core.nextStatus(c.status);
    c.sentAt = c.status === STATUS.SENT ? Date.now() : null;
    c.updatedAt = Date.now();
    saveState();
    renderView();
    toast(customerDisplayName(c) + ': ' + (Core.STATUS_LABEL[c.status] || c.status), 'info');
  }

  function resetSent() {
    var n = 0;
    state.customers.forEach(function (c) {
      if (c.status === STATUS.SENT) {
        c.status = STATUS.PENDING;
        c.sentAt = null;
        c.updatedAt = Date.now();
        n += 1;
      }
    });
    if (!n) { toast('Không có khách nào ở trạng thái Đã gửi.', 'info'); return; }
    state.batchCheckpoint = null;
    saveState();
    renderView();
    toast('Đã đưa ' + n + ' khách về trạng thái Chờ gửi.', 'success');
  }

  function clearAll() {
    if (!state.customers.length) return;
    if (!window.confirm('Xóa toàn bộ ' + state.customers.length + ' khách khỏi danh sách?')) return;
    state.customers = [];
    state.activeId = null;
    state.batchCheckpoint = null;
    saveState();
    renderView();
    toast('Đã xóa toàn bộ danh sách khách.', 'info');
  }

  function copySentList() {
    var sent = state.customers.filter(function (c) { return c.status === STATUS.SENT; }).sort(function (a, b) {
      return (a.sentAt || 0) - (b.sentAt || 0);
    });
    if (!sent.length) { toast('Chưa có khách nào được đánh dấu Đã gửi.', 'info'); return; }
    var text = sent.map(function (c, i) {
      return customerDisplayName(c, i) + '|' + (c.url || '') + '|' + (c.sentAt ? Core.formatDateTime(c.sentAt) : '');
    }).join('\n');
    copyText(text).then(function (ok) {
      toast(ok ? 'Đã sao chép ' + sent.length + ' khách đã gửi.' : 'Không sao chép được — anh thử xuất CSV nhé.', ok ? 'success' : 'warn');
    });
  }

  function downloadBlob(blob, filename) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); if (a.parentNode) a.parentNode.removeChild(a); }, 4000);
  }

  function exportCsv() {
    if (!state.customers.length) { toast('Danh sách khách đang trống.', 'info'); return; }
    try {
      var csv = '\ufeff' + Core.buildCsv(state.customers);
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'mtinbox-ket-qua-' + new Date().toISOString().slice(0, 10) + '.csv');
      toast('Đã xuất file CSV.', 'success');
    } catch (e) {
      toast('Không xuất được CSV: ' + (e && e.message ? e.message : e), 'warn');
    }
  }

  function exportBackup() {
    try {
      if (!state.customers.length && !state.attachments.length) {
        toast('Danh sách đang trống — anh quét hội thoại trước khi xuất file nhé.', 'info');
        return;
      }
      var backup = Core.buildBackup({
        customers: state.customers,
        template: state.template,
        autoNext: state.autoNext,
        attachments: state.attachments
      });
      var text = JSON.stringify(backup, null, 2);
      var filename = Core.backupFilename();
      downloadBlob(new Blob([text], { type: 'application/json;charset=utf-8' }), filename);
      var bits = [backup.customers.length + ' khách'];
      if (backup.attachments.length) bits.push(backup.attachments.length + ' ảnh đính kèm');
      ui.ioStatus = 'Đã xuất ' + filename + ' (' + bits.join(', ') + '). File nằm trong thư mục Tải xuống của trình duyệt.';
      toast('Đã xuất file ' + filename + ' (' + backup.customers.length + ' khách).', 'success');
      if (ui.tab === 'customers') renderView();
    } catch (e) {
      toast('Không xuất được file: ' + (e && e.message ? e.message : e), 'warn');
    }
  }

  function triggerImportFile() {
    var input = shadow && shadow.getElementById('mt-import-file');
    if (!input) return;
    try { input.click(); } catch (e) {}
  }

  function readFileText(file) {
    return new Promise(function (resolve) {
      try {
        if (file && typeof file.text === 'function') {
          file.text().then(function (t) { resolve(String(t || '')); }, function () { resolve(''); });
          return;
        }
      } catch (e) {}
      try {
        var fr = new FileReader();
        fr.onload = function () { resolve(String(fr.result || '')); };
        fr.onerror = function () { resolve(''); };
        fr.readAsText(file);
      } catch (e) { resolve(''); }
    });
  }

  async function importBackupFile(file) {
    if (!file) return;
    if (file.size > MAX_BACKUP_FILE_BYTES) {
      ui.ioStatus = 'Không nhập được: file lớn hơn ' + Math.round(MAX_BACKUP_FILE_BYTES / (1024 * 1024)) + ' MB.';
      toast(ui.ioStatus, 'warn');
      if (ui.tab === 'customers') renderView();
      return;
    }
    var text = await readFileText(file);
    applyBackupText(text, file.name || '');
  }

  function applyBackupText(text, fileName) {
    var parsed = Core.parseBackup(text);
    if (!parsed.ok) {
      ui.ioStatus = 'Không nhập được: ' + parsed.error;
      toast(ui.ioStatus, 'warn');
      if (ui.tab === 'customers') renderView();
      return false;
    }
    var data = parsed.data;
    var res = importCustomers(data.customers);
    var extra = [];
    var stateChanged = false;
    if (data.template && !String(state.template || '').trim()) {
      state.template = data.template;
      stateChanged = true;
      extra.push('mẫu tin');
    }
    if (!state.attachments.length && data.attachments.length) {
      state.attachments = data.attachments.slice(0, MAX_ATTACHMENTS).map(sanitizeAttachment).filter(Boolean);
      if (state.attachments.length) {
        saveAttachments();
        extra.push(state.attachments.length + ' ảnh đính kèm');
      }
    }
    if (res.added || res.updated) saveState();
    else if (stateChanged) saveState();
    else persistNow();

    var label = fileName ? '“' + fileName + '”' : 'file';
    var bits = ['thêm mới ' + res.added + ' khách', 'cập nhật ' + res.updated + ' khách'];
    if (res.unchanged) bits.push('giữ nguyên ' + res.unchanged + ' khách đã có');
    if (extra.length) bits.push('khôi phục ' + extra.join(', '));
    if (data.skipped) bits.push('bỏ qua ' + data.skipped + ' dòng lỗi');
    ui.ioStatus = 'Đã nhập ' + label + ': ' + bits.join(', ') + '.';
    toast('Đã nhập file: thêm mới ' + res.added + ' khách, cập nhật ' + res.updated + ' khách.', 'success');
    renderView();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* Queue navigation                                                    */
  /* ------------------------------------------------------------------ */

  function handleSkip() {
    var active = getActive();
    if (!active) { toast('Chưa chọn khách nào trong hàng đợi.', 'warn'); return; }
    active.status = STATUS.SKIPPED;
    active.sentAt = null;
    active.updatedAt = Date.now();
    var next = Core.nextPending(state.customers, active.id);
    state.activeId = next ? next.id : null;
    persistNow();
    if (next && (next.url || (next.locator && next.locator.key))) {
      renderView();
      toast('Đã bỏ qua ' + customerDisplayName(active) + '. Đang mở khách tiếp theo…', 'info');
      clearTimeout(navTimer);
      navTimer = setTimeout(function () {
        if (next.url) location.href = next.url;
        else openRowCustomer(next);
      }, 500);
    } else {
      renderView();
      toast(next ? 'Đã bỏ qua. Khách kế chưa có link hội thoại.' : 'Đã bỏ qua. Không còn khách chờ gửi.', 'info');
    }
  }

  function handleNext() {
    var active = getActive();
    var next = Core.nextPending(state.customers, active ? active.id : null);
    if (!next) {
      toast(state.customers.length ? 'Không còn khách nào ở trạng thái Chờ gửi.' : 'Danh sách khách đang trống. Anh thêm khách ở tab “Khách” nhé.', 'info');
      return;
    }
    state.activeId = next.id;
    persistNow();
    if (next.url) {
      if (next.url === location.href) {
        renderView();
        toast('Đang ở hội thoại của khách này.', 'info');
        return;
      }
      location.href = next.url;
    } else if (next.locator && next.locator.key) {
      renderView();
      openRowCustomer(next);
    } else {
      renderView();
      toast('Đã chọn ' + customerDisplayName(next) + ' — chưa có link hội thoại. Anh mở hội thoại trong Facebook rồi bấm Điền tin nhé.', 'info');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Compose target & filling                                            */
  /* ------------------------------------------------------------------ */

  function resolveTarget() {
    var active = getActive();
    var live = (ui.liveName || '').trim();
    var name = live || (active && active.name ? active.name : '');
    var customer = null;
    if (active) {
      if (!active.name || !live || Core.sameName(live, active.name)) customer = active;
    }
    return { customer: customer, active: active, name: name };
  }

  function setBusy(b) {
    ui.busy = !!b;
    if (!viewEl) return;
    var lock = ui.busy || batchActive();
    var btns = viewEl.querySelectorAll('[data-action="fill"],[data-action="fill-send"],[data-action="batch-start"],[data-action="skip"],[data-action="next"],[data-action="pick-image"],[data-action="clear-images"],[data-action="remove-image"],[data-action="token-save"],[data-action="token-check"],[data-action="token-pages"],[data-action="token-clear"],[data-action="token-batch-start"],[data-action="token-batch-new"]');
    for (var i = 0; i < btns.length; i++) btns[i].disabled = lock;
    var ids = ['mt-template', 'mt-live-name', 'mt-batch-delay', 'mt-batch-max', 'mt-auto-next', 'mt-token-input', 'mt-page-id-input', 'mt-page-select'];
    for (var j = 0; j < ids.length; j++) {
      var el = viewEl.querySelector('#' + ids[j]);
      if (el) el.disabled = lock;
    }
  }

  function handleFill(autoSend) {
    if (ui.busy) return Promise.resolve();
    var tpl = state.template || '';
    var attachments = state.attachments.slice();
    if (!tpl.trim() && !attachments.length) {
      toast('Anh nhập nội dung tin nhắn (hoặc chèn ảnh) trước nhé.', 'warn');
      return Promise.resolve();
    }
    var target = resolveTarget();
    var message = '';
    if (tpl.trim()) {
      if (Core.hasNameToken(tpl) && !target.name) {
        toast('Chưa có tên khách. Anh nhập tên ở ô “Tên khách đang mở” giúp em.', 'warn');
        return Promise.resolve();
      }
      message = Core.renderTemplate(tpl, { fullName: target.name });
      if (!message.trim()) {
        toast('Nội dung tin nhắn đang trống.', 'warn');
        return Promise.resolve();
      }
    }

    setBusy(true);
    return (async function () {
      try {
        var copied = message ? await copyText(message) : false;
        var composer = findComposer();
        if (!composer) {
          setEvent('warn', copied
            ? 'Chưa thấy ô chat. Em đã sao chép tin nhắn — anh mở một hội thoại rồi dán (Ctrl+V) nhé.'
            : 'Chưa thấy ô chat nhập tin. Anh mở một hội thoại trong Messenger trước nhé.');
          toast(copied ? 'Đã sao chép tin nhắn. Mở hội thoại rồi dán Ctrl+V.' : 'Chưa thấy ô chat.', 'warn');
          return;
        }

        // Images first (while the composer is still empty), then the text on top.
        var attachRes = { ok: true, attached: 0, expected: 0, items: [], before: 0, settled: true, matches: true };
        if (attachments.length) {
          setEvent('info', 'Đang đính kèm ' + attachments.length + ' ảnh vào ô chat…');
          attachRes = await attachImagesToComposer(composer, attachments);
          if (!attachRes.ok) {
            // Nothing was attached: fill the text (if any) but never send and
            // never pretend the images went through.
            var filledNoAttach = message ? await fillComposer(composer, message) : false;
            setEvent('warn', 'Chưa đính kèm được ảnh tự động vào ô chat' + (filledNoAttach ? ' (chữ đã điền sẵn)' : '') + '. Anh bấm nút kẹp giấy / “Đính kèm file” trong Facebook để chọn ' + attachments.length + ' ảnh rồi gửi giúp em nhé. Em không tự gửi khi thiếu ảnh.');
            toast('Chưa đính kèm được ảnh — anh chọn ảnh bằng nút kẹp giấy trong Facebook rồi gửi nhé.', 'warn');
            return;
          }
        }
        var imgNote = attachRes.attached ? ' và ' + attachRes.attached + ' ảnh' : '';
        var hasImages = attachments.length > 0;

        var filled = true;
        if (message) filled = await fillComposer(composer, message);
        if (message && !filled) {
          if (isComposerEmpty(composer)) {
            // User likely sent/cleared during verification; watch for confirmation.
            beginSentWatch(target, composer);
            setEvent('info', 'Đã điền tin' + imgNote + ' cho ' + (target.name || 'khách đang mở') + '. Nếu anh đã gửi, em sẽ tự đánh dấu khi ô chat trống.');
            return;
          }
          setEvent('warn', copied
            ? 'Không điền tự động được. Em đã sao chép tin nhắn — anh xóa ô chat rồi dán (Ctrl+V) nhé.'
            : 'Không điền tự động được vào ô chat.');
          toast(copied ? 'Đã sao chép tin nhắn — anh dán Ctrl+V vào ô chat.' : 'Không điền được vào ô chat.', 'warn');
          return;
        }

        // Theo dõi để tự đánh dấu “Đã gửi” khi tin thật sự đi: ô chat trống đi
        // (có chữ), hoặc dãy ảnh đính kèm biến mất (tin chỉ có ảnh — lúc đó ô
        // chat vốn đã trống nên không thể dựa vào chữ).
        if (hasImages) {
          beginSentWatch(target, composer, { trackChips: !message, baseline: attachRes.before });
        } else if (message) {
          beginSentWatch(target, composer);
        }

        // Ảnh phải ĐỦ số lượng + tải xong + nút Gửi của trang bật thì mới gửi.
        // Thiếu ảnh hoặc ảnh chưa xong: điền chữ (nếu có) rồi dừng, KHÔNG gửi.
        if (hasImages && (!attachRes.matches || attachRes.settled === false)) {
          var imgProb = !attachRes.matches
            ? 'Chỉ thấy ' + attachRes.attached + '/' + attachRes.expected + ' ảnh trong ô chat'
            : 'Ảnh có thể chưa tải xong';
          setEvent('warn', imgProb + ' — em đã điền' + (message ? ' chữ' : ' ảnh') + ' vào ô chat của ' + (target.name || 'khách đang mở') + ' và KHÔNG tự gửi. Anh kiểm tra ô chat, đợi ảnh hiện rõ' + (!attachRes.matches ? ' và chèn bù ảnh còn thiếu bằng nút kẹp giấy' : '') + ' rồi tự bấm Gửi trong Facebook giúp em nhé.');
          toast(!attachRes.matches ? 'Chỉ đính kèm được ' + attachRes.attached + '/' + attachRes.expected + ' ảnh — em không tự gửi. Anh kiểm tra rồi gửi tay nhé.' : 'Ảnh đang tải chậm — em không tự gửi. Anh đợi ảnh xong rồi bấm Enter/Gửi giúp em nhé.', 'warn');
          return;
        }

        if (!autoSend) {
          setEvent('info', 'Đã điền tin' + imgNote + ' cho ' + (target.name || 'khách đang mở') + '. Anh kiểm tra rồi bấm Enter/Gửi trong Facebook nhé.');
          toast('Đã điền' + imgNote + ' vào ô chat. Anh bấm Enter để gửi.', 'info');
          return;
        }

        // Có ảnh: kiểm tra LẦN NỮA ngay sát lúc bấm Gửi (đủ số ảnh, không còn
        // ảnh đang tải, nút Gửi của trang đang bật). Có bất thường là không gửi.
        if (hasImages) {
          await sleep(200);
          if (!attachmentsStillReady(composer, attachRes.before, attachRes.expected)) {
            setEvent('warn', 'Ảnh vừa thay đổi hoặc chưa sẵn sàng ngay trước lúc gửi, nên em KHÔNG tự bấm Gửi. Anh kiểm tra ảnh + chữ trong ô chat rồi tự bấm Enter/Gửi trong Facebook giúp em nhé.');
            toast('Ảnh chưa sẵn sàng — em không tự gửi. Anh kiểm tra rồi bấm Enter/Gửi nhé.', 'warn');
            return;
          }
        }

        setEvent('info', 'Đang gửi cho ' + (target.name || 'khách đang mở') + imgNote + '…');
        await sleep(200);
        var sendOpts = {};
        if (hasImages) {
          // Có ảnh: chỉ bấm nút Gửi của trang ĐÚNG MỘT LẦN (không bấm Enter thay
          // thế để tránh gửi trùng); chờ tối đa 9 giây để xác nhận cả ô chat
          // trống VÀ dãy ảnh biến mất (2 lần liên tiếp).
          var clearHits = 0;
          sendOpts.waitMs = 9000;
          sendOpts.noEnterFallback = true;
          sendOpts.sentCheck = function () {
            var gone = isComposerEmpty(composer) && attachItems(composerScope(composer), composer).length <= attachRes.before;
            clearHits = gone ? clearHits + 1 : 0;
            return clearHits >= 2;
          };
        }
        var sent = await attemptSend(composer, sendOpts);
        if (sent) {
          // Tin chỉ có ảnh: không có chữ để theo dõi nên tự đánh dấu ở đây (nếu
          // bộ theo dõi chip chưa kịp đánh dấu). Tin có chữ: bộ theo dõi ô chat
          // trống sẽ tự đánh dấu.
          if (!message && pendingSend && pendingSend.composer === composer) {
            handleSent({ customerId: target.customer ? target.customer.id : null, name: target.name || '', composer: composer });
          }
          return;
        }
        // Nếu bộ theo dõi đã kịp đánh dấu “Đã gửi” thì thôi, không ghi đè cảnh báo.
        if (!pendingSend || pendingSend.composer !== composer) return;
        if (hasImages) {
          setEvent('warn', 'Em đã bấm Gửi nhưng chưa xác nhận được tin đã đi. Anh xem lại trong Facebook giúp em: nếu tin đã gửi, em sẽ tự đánh dấu khi ô chat trống / ảnh biến mất; nếu chưa, anh bấm Enter/Gửi một lần (em không bấm lần hai để tránh gửi trùng).');
          toast('Chưa xác nhận được tin đã gửi — anh xem lại trong Facebook nhé.', 'warn');
        } else {
          setEvent('warn', 'Chưa gửi được tự động. Anh bấm Enter hoặc nút Gửi trong Facebook giúp em — nếu ô chat không nhận, xóa đi rồi dán (Ctrl+V) tin nhắn đã sao chép. Em vẫn theo dõi và tự đánh dấu khi gửi xong.');
          toast('Chưa gửi tự động được — anh bấm Enter/Gửi trong Facebook nhé.', 'warn');
        }
      } catch (e) {
        setEvent('warn', 'Có lỗi khi điền tin: ' + (e && e.message ? e.message : e));
        toast('Có lỗi khi điền tin. Anh thử lại giúp em.', 'warn');
      } finally {
        setBusy(false);
      }
    })();
  }

  function beginSentWatch(target, composer, opts) {
    opts = opts || {};
    if (pendingSend) {
      pendingSend = null;
      clearInterval(sendWatchTimer);
    }
    pendingSend = {
      customerId: target.customer ? target.customer.id : null,
      name: target.name || '',
      composer: composer,
      trackChips: !!opts.trackChips,
      baseline: Number(opts.baseline) || 0
    };
    var emptyHits = 0;
    sendWatchTimer = setInterval(function () {
      if (!pendingSend || pendingSend.composer !== composer) { clearInterval(sendWatchTimer); return; }
      if (!composer.isConnected || !isVisible(composer)) {
        // The page changed under us; stop watching without marking anything.
        clearInterval(sendWatchTimer);
        pendingSend = null;
        return;
      }
      var gone;
      if (pendingSend.trackChips) {
        // Tin chỉ có ảnh: chờ dãy ảnh đính kèm trong ô chat biến mất (gửi xong
        // hoặc người dùng tự bỏ hết ảnh) — chỉ đánh dấu khi số chip về mức cũ.
        gone = attachItems(composerScope(composer), composer).length <= pendingSend.baseline;
      } else {
        gone = isComposerEmpty(composer);
      }
      if (!gone) { emptyHits = 0; return; }
      emptyHits += 1;
      if (emptyHits >= 2) {
        clearInterval(sendWatchTimer);
        var ps = pendingSend;
        pendingSend = null;
        handleSent(ps);
      }
    }, 220);
  }

  function handleSent(ps) {
    // Đánh dấu xong thì dừng bộ theo dõi để không xử lý “đã gửi” hai lần
    // (tránh tự mở khách kế tiếp hai lần).
    if (pendingSend) {
      clearInterval(sendWatchTimer);
      pendingSend = null;
    }
    var now = Date.now();
    var sentCustomer = null;
    if (ps.customerId) {
      var c = findCustomer(ps.customerId);
      if (c) {
        c.status = STATUS.SENT;
        c.sentAt = now;
        c.updatedAt = now;
        sentCustomer = c;
      }
    }
    var displayName = (sentCustomer && sentCustomer.name) || ps.name || 'khách';
    setEvent('sent', 'Đã gửi cho ' + displayName + ' lúc ' + Core.formatClock(now) + '.');

    var next = null;
    // Khi đang tự động gửi lần lượt, vòng lặp của batch tự mở khách kế tiếp —
    // không để bộ hẹn giờ "tự mở khách kế" chạy song song gây mở trùng.
    if (sentCustomer && state.activeId === sentCustomer.id && !batchActive()) {
      next = Core.nextPending(state.customers, sentCustomer.id);
      if (next && state.autoNext && (next.url || (next.locator && next.locator.key))) state.activeId = next.id;
    }
    persistNow();
    renderView();

    if (next && state.autoNext && !batchActive() && (next.url || (next.locator && next.locator.key))) {
      toast('Đã gửi cho ' + displayName + '! Đang mở khách tiếp theo…', 'success');
      clearTimeout(navTimer);
      navTimer = setTimeout(function () {
        if (next.url) location.href = next.url;
        else openRowCustomer(next);
      }, 1000);
    } else if (next) {
      toast('Đã gửi cho ' + displayName + '! Bấm “Khách tiếp theo” để sang ' + customerDisplayName(next) + '.', 'success');
    } else {
      toast('Đã gửi cho ' + displayName + '!', 'success');
    }
  }

  /* ------------------------------------------------------------------ */
  /* DOM: composer, send button, text insertion                          */
  /* ------------------------------------------------------------------ */

  function findComposer() {
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    var all = document.querySelectorAll('[contenteditable="true"], [contenteditable="plaintext-only"]');
    var best = null;
    var bestScore = -Infinity;
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var ce = el.getAttribute('contenteditable');
      if (ce !== 'true' && ce !== 'plaintext-only') continue;
      if (!isVisible(el)) continue;
      if (el.getAttribute('role') === 'searchbox' || el.closest('[role="search"]')) continue;
      var label = (el.getAttribute('aria-label') || el.getAttribute('data-placeholder') || el.getAttribute('aria-placeholder') || el.getAttribute('placeholder') || '').toLowerCase();
      if (/tìm kiếm|search/.test(label)) continue;
      var r = el.getBoundingClientRect();
      if (r.width < 140 || r.height < 16) continue;
      if (r.left + r.width * 0.5 < vw * 0.18) continue;
      if (r.top < vh * 0.35) continue;
      var score = r.bottom + Math.min(r.width, 900) * 0.05;
      if (/tin nhắn|message|aa\b|nhập|type/.test(label)) score += vh;
      if (r.left > vw * 0.2) score += 120;
      if (el.closest('[role="dialog"]')) score -= 50;
      if (score > bestScore) { bestScore = score; best = el; }
    }
    return best;
  }

  function composerHasText(el, text) {
    var hay = Core.normalizeSpace(el.innerText || el.textContent || '').replace(/\u200b/g, '');
    var needle = Core.normalizeSpace(text).replace(/\u200b/g, '');
    if (!needle) return false;
    if (hay.indexOf(needle) !== -1) return true;
    return needle.length > 30 && hay.indexOf(needle.slice(0, 30)) !== -1;
  }

  function normalizedMessageLines(text) {
    var t = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\u200b/g, '');
    var lines = t.split('\n').map(function (line) { return Core.normalizeSpace(line); });
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    while (lines.length && !lines[0]) lines.shift();
    return lines;
  }

  // A raw newline character inside a text node is exactly what Facebook's
  // Lexical composer flattens when sending; real line breaks (Shift+Enter)
  // are <br> / paragraph nodes and contain no "\n" in text nodes.
  function composerHasRawNewline(el) {
    var found = false;
    try {
      var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
      var n;
      while ((n = walker.nextNode())) {
        if (/[\r\n]/.test(n.nodeValue || '')) { found = true; break; }
      }
    } catch (e) {}
    return found;
  }

  // Facebook's Lexical composer shows raw "\n" characters as line breaks but
  // sends them collapsed on one line. Requiring the same non-empty lines in
  // order — with no raw newline left in text nodes — verifies that real editor
  // line breaks (like Shift+Enter) were made.
  function composerLinesMatch(el, text) {
    var want = normalizedMessageLines(text);
    if (want.length <= 1) return true;
    if (composerHasRawNewline(el)) return false;
    var got = normalizedMessageLines(el.innerText || el.textContent || '');
    if (got.length !== want.length) return false;
    for (var i = 0; i < want.length; i++) {
      if (got[i] !== want[i]) return false;
    }
    return true;
  }

  function composerMessageMatches(el, text) {
    return composerHasText(el, text) && composerLinesMatch(el, text);
  }

  function composerBreakCount(el) {
    var t = String(el.innerText || '').replace(/\r\n?/g, '\n');
    var m = t.match(/\n/g);
    return m ? m.length : 0;
  }

  function composerBreakIncreased(el, before, beforeText) {
    if (!el || !el.isConnected) return false;
    if (composerBreakCount(el) > before) return true;
    return String(el.innerText || '').length > beforeText.length && composerBreakCount(el) > before;
  }

  async function waitComposerBreak(el, before, beforeText, timeoutMs) {
    var start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (composerBreakIncreased(el, before, beforeText)) return true;
      await sleep(25);
    }
    return composerBreakIncreased(el, before, beforeText);
  }

  function dispatchShiftEnter(composer, type) {
    var ev = new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: true,
      bubbles: true, cancelable: true, composed: true, view: window
    });
    try {
      Object.defineProperty(ev, 'keyCode', { get: function () { return 13; } });
      Object.defineProperty(ev, 'which', { get: function () { return 13; } });
    } catch (e) {}
    composer.dispatchEvent(ev);
  }

  // Insert EXACTLY one real line break, verified by the DOM (never by whether
  // an event was preventDefault'ed — Lexical calls preventDefault() even when
  // the insertLineBreak command has no handler, which silently swallows it).
  //   1. Shift+Enter keydown → Lexical KEY_ENTER_COMMAND, closest to a human
  //      pressing Shift+Enter (NEVER plain Enter, which may send the message).
  //   2. beforeinput insertLineBreak → Lexical INSERT_LINE_BREAK_COMMAND.
  //   3. execCommand insertParagraph / insertLineBreak (plain contenteditable).
  // Every step waits for a real break in the DOM before trying the next one, so
  // two strategies can never add two breaks. fillComposer then checks the whole
  // message again (line count + NO raw "\n" left in text nodes).
  async function insertComposerLineBreak(composer) {
    var before = composerBreakCount(composer);
    var beforeText = String(composer.innerText || '');
    try { dispatchShiftEnter(composer, 'keydown'); } catch (e) {}
    var ok = await waitComposerBreak(composer, before, beforeText, 420);
    try { dispatchShiftEnter(composer, 'keyup'); } catch (e) {}
    if (ok) return true;
    try {
      composer.dispatchEvent(new InputEvent('beforeinput', {
        inputType: 'insertLineBreak',
        bubbles: true,
        cancelable: true,
        composed: true
      }));
    } catch (e) {}
    if (await waitComposerBreak(composer, before, beforeText, 420)) return true;
    try { document.execCommand('insertParagraph'); } catch (e) {}
    if (await waitComposerBreak(composer, before, beforeText, 260)) return true;
    try { document.execCommand('insertLineBreak'); } catch (e) {}
    return waitComposerBreak(composer, before, beforeText, 220);
  }

  function isComposerEmpty(el) {
    return Core.normalizeSpace(el.innerText || el.textContent || '').replace(/\u200b/g, '').length === 0;
  }

  async function fillComposer(composer, text) {
    try { composer.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    try { composer.focus(); } catch (e) {}
    try {
      var sel = window.getSelection();
      var range = document.createRange();
      range.selectNodeContents(composer);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {}
    var normalized = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    var lines = normalized.split('\n');
    try {
      if (lines[0]) document.execCommand('insertText', false, lines[0]);
      else document.execCommand('delete');
    } catch (e) {}
    await sleep(lines.length > 1 ? 60 : 120);
    if (lines.length > 1) {
      for (var i = 1; i < lines.length; i++) {
        var broke = await insertComposerLineBreak(composer);
        if (!broke) return false;
        await sleep(25);
        if (lines[i]) {
          try { document.execCommand('insertText', false, lines[i]); } catch (e) {}
          await sleep(35);
        }
      }
      await sleep(100);
      return composerMessageMatches(composer, normalized);
    }
    if (composerHasText(composer, normalized)) return true;
    // If the composer became empty, the user likely sent/cleared it while we were verifying.
    // Don't fight the page by refilling.
    if (isComposerEmpty(composer)) return false;
    try {
      composer.textContent = normalized;
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: false, inputType: 'insertText', data: normalized }));
    } catch (e) {}
    await sleep(150);
    return composerHasText(composer, normalized);
  }

  var SEND_LABEL_RE = /^(gửi|send)( tin nhắn| message| now| bây giờ)?$/i;

  function findSendButton(composer) {
    var node = composer;
    for (var depth = 0; depth < 12 && node; depth++, node = node.parentElement) {
      var els = node.querySelectorAll('button, [role="button"], [aria-label]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (el === composer || el.contains(composer)) continue;
        if (!isVisible(el)) continue;
        var label = (el.getAttribute('aria-label') || '').trim();
        var txt = Core.normalizeSpace(el.textContent || '');
        var isBtn = el.tagName === 'BUTTON' || el.getAttribute('role') === 'button';
        if (isBtn && (SEND_LABEL_RE.test(label) || SEND_LABEL_RE.test(txt))) return el;
        if (!isBtn && label && SEND_LABEL_RE.test(label) && el.children.length <= 2) return el;
      }
    }
    var cands = [];
    var all = document.querySelectorAll('[aria-label]');
    for (var k = 0; k < all.length; k++) {
      var c = all[k];
      if (!isVisible(c)) continue;
      if (SEND_LABEL_RE.test((c.getAttribute('aria-label') || '').trim())) cands.push(c);
    }
    return cands.length ? cands[cands.length - 1] : null;
  }

  function isDisabled(el) {
    return el.disabled === true || el.getAttribute('aria-disabled') === 'true';
  }

  function pressEnter(el) {
    try { el.focus(); } catch (e) {}
    var base = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true, view: window };
    ['keydown', 'keypress', 'keyup'].forEach(function (type) {
      var ev;
      try { ev = new KeyboardEvent(type, base); } catch (e) { return; }
      try {
        Object.defineProperty(ev, 'keyCode', { get: function () { return 13; } });
        Object.defineProperty(ev, 'which', { get: function () { return 13; } });
      } catch (e) {}
      el.dispatchEvent(ev);
    });
  }

  async function waitUntil(fn, timeoutMs) {
    var start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (fn()) return true;
      await sleep(90);
    }
    return fn();
  }

  // The chat composer plus the surrounding attachment preview list (Meta puts
  // the previews a few levels above the contenteditable box).
  function composerScope(composer) {
    var n = composer;
    for (var i = 0; i < 6; i++) {
      var p = n.parentElement;
      if (!p || p === document.body || p === document.documentElement) break;
      n = p;
    }
    return n;
  }

  function attachItems(scope, composer) {
    if (!scope) return [];
    var found = [];
    var list = scope.querySelectorAll('[role="listitem"], [data-mtinbox-attach]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === composer || el.contains(composer) || composer.contains(el)) continue;
      if (!isVisible(el)) continue;
      found.push(el);
    }
    // Meta nests list/listitem several levels deep for a single attachment
    // (list > listitem > list > listitem > listitem). Count each attachment
    // once by keeping only the outermost listitem of every nested group.
    var out = [];
    for (var a = 0; a < found.length; a++) {
      var nested = false;
      for (var b = 0; b < found.length; b++) {
        if (a !== b && found[b].contains(found[a])) { nested = true; break; }
      }
      if (!nested) out.push(found[a]);
    }
    return out;
  }

  function attachItemPending(el) {
    if (!el || !el.getAttribute) return false;
    var state = (el.getAttribute('data-state') || '').toLowerCase();
    if (state === 'uploading' || state === 'sending') return true;
    if (el.querySelector('[role="progressbar"]')) return true;
    // Quan sát trên Meta Business Suite thật (ảnh 3 MB): trong lúc tải, chip có
    // span[role=progressbar][aria-valuetext="Đang tải"], span[aria-busy="true"]
    // và div[data-visualcompletion="loading-state"]; tải xong thì mất hết.
    if (el.querySelector('[aria-busy="true"], [data-visualcompletion="loading-state"]')) return true;
    var vals = el.querySelectorAll('[aria-valuetext]');
    for (var v = 0; v < vals.length; v++) {
      if (/đang tải|đang xử lý|loading|uploading/i.test(vals[v].getAttribute('aria-valuetext') || '')) return true;
    }
    var txt = Core.normalizeSpace((el.getAttribute('aria-label') || '') + ' ' + (el.innerText || '')).toLowerCase();
    if (/đang tải|đang upload|uploading|đang xử lý|đang gửi/.test(txt)) return true;
    var imgs = el.querySelectorAll('img');
    for (var i = 0; i < imgs.length; i++) {
      var src = imgs[i].getAttribute('src') || '';
      if (/^(blob:|data:image)/i.test(src) && !(imgs[i].complete && imgs[i].naturalWidth > 0)) return true;
    }
    return false;
  }

  // Kiểm tra ngay sát lúc bấm Gửi: đủ số ảnh, không còn ảnh nào đang tải và
  // nút Gửi của trang đang bật. Sai bất kỳ điều kiện nào là không gửi.
  function attachmentsStillReady(composer, before, expected) {
    if (!composer || !composer.isConnected) return false;
    var now = attachItems(composerScope(composer), composer).slice(before);
    if (now.length !== expected) return false;
    for (var i = 0; i < now.length; i++) if (attachItemPending(now[i])) return false;
    var btn = findSendButton(composer);
    return !!(btn && !isDisabled(btn));
  }

  async function waitAttachmentsSettled(composer, before, timeoutMs) {
    var start = Date.now();
    var cleanHits = 0;
    while (Date.now() - start < timeoutMs) {
      // Re-query the chips on every tick: Meta replaces the preview nodes while
      // an image finishes uploading, so keeping the first nodes can report
      // "done" too early.
      var now = attachItems(composerScope(composer), composer).slice(before);
      var pending = false;
      for (var i = 0; i < now.length; i++) {
        if (attachItemPending(now[i])) { pending = true; break; }
      }
      if (!pending && now.length) {
        await sleep(140);
        var btn = findSendButton(composer);
        if (btn && isDisabled(btn) && Date.now() - start < timeoutMs - 400) { await sleep(160); continue; }
        cleanHits += 1;
        if (cleanHits >= 2) return true; // 2 lần liên tiếp sạch mới coi là xong
        continue;
      }
      cleanHits = 0;
      await sleep(150);
    }
    return false;
  }

  async function attachImagesToComposer(composer, atts) {
    var files = [];
    for (var i = 0; i < atts.length; i++) {
      var f = attachmentToFile(atts[i]);
      if (f) files.push(f);
    }
    if (!files.length) return { ok: false, attached: 0, expected: atts.length, items: [], before: 0, settled: false, matches: false };
    var scope = composerScope(composer);
    var before = attachItems(scope, composer).length;
    try { composer.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    try { composer.focus(); } catch (e) {}

    function newItems() {
      return attachItems(composerScope(composer), composer).slice(before);
    }
    async function waitItems(ms) {
      var start = Date.now();
      while (Date.now() - start < ms) {
        var got = newItems();
        if (got.length) return got;
        await sleep(130);
      }
      return newItems();
    }

    // 1) Paste: Meta's Lexical composer (and most chat boxes) accepts image
    //    files carried by a paste event, exactly like a user pressing Ctrl+V.
    try {
      var dt = new DataTransfer();
      for (var a = 0; a < files.length; a++) dt.items.add(files[a]);
      var ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
      composer.dispatchEvent(ev);
    } catch (e) {}
    var items = await waitItems(2600);

    // 2) Fallback: drop the files onto the composer.
    if (!items.length) {
      try {
        var dt2 = new DataTransfer();
        for (var b = 0; b < files.length; b++) dt2.items.add(files[b]);
        var q = composer.getBoundingClientRect();
        var ev2 = new DragEvent('drop', {
          bubbles: true, cancelable: true, composed: true, dataTransfer: dt2,
          clientX: q.left + Math.min(40, Math.max(8, q.width / 2)),
          clientY: q.top + Math.max(8, q.height / 2)
        });
        composer.dispatchEvent(ev2);
      } catch (e) {}
      items = await waitItems(2200);
    }
    if (!items.length) return { ok: false, attached: 0, expected: files.length, items: [], before: before, settled: false, matches: false };
    var settled = await waitAttachmentsSettled(composer, before, 9000);
    var finalItems = attachItems(composerScope(composer), composer).slice(before);
    var attached = finalItems.length;
    return {
      ok: attached > 0,
      attached: attached,
      expected: files.length,
      items: finalItems,
      before: before,
      settled: settled,
      matches: attached === files.length
    };
  }

  async function attemptSend(composer, opts) {
    opts = opts || {};
    var sentCheck = typeof opts.sentCheck === 'function' ? opts.sentCheck : function () { return isComposerEmpty(composer); };
    var waitMs = Number(opts.waitMs) || 0;
    var confirmMs = waitMs > 0 ? waitMs : 1700;
    var btn = findSendButton(composer);
    if (btn && isDisabled(btn) && waitMs > 0) {
      // Uploads in progress usually keep the page's Send button disabled.
      await waitUntil(function () { var b = findSendButton(composer); return !!(b && !isDisabled(b)); }, waitMs);
      btn = findSendButton(composer);
    }
    if (btn && isDisabled(btn)) {
      await sleep(220);
      btn = findSendButton(composer);
    }
    if (btn && !isDisabled(btn)) {
      try {
        btn.click();
        if (typeof opts.onSendClick === 'function') opts.onSendClick();
      } catch (e) {}
      if (await waitUntil(sentCheck, confirmMs)) return true;
      // Có ảnh: KHÔNG bấm Enter thay thế và KHÔNG bấm Gửi lần hai — nếu lần
      // bấm đầu thực ra đã gửi thì bấm nữa sẽ gửi trùng.
      if (opts.noEnterFallback) return false;
    } else if (opts.noEnterFallback) {
      return false;
    }
    pressEnter(composer);
    if (await waitUntil(sentCheck, confirmMs)) return true;
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* Automatic batch sending (user-started, one customer at a time)      */
  /* ------------------------------------------------------------------ */

  function clearBatchSession() {
    try { sessionStorage.removeItem(BATCH_SESSION_KEY); } catch (e) {}
  }

  function persistBatchRun(run, navPending, pendingId) {
    try {
      sessionStorage.setItem(BATCH_SESSION_KEY, JSON.stringify({
        active: true,
        runId: run.runId,
        sent: run.sent,
        planned: run.planned,
        delayMs: run.delayMs,
        startedAt: run.startedAt,
        pendingIds: (run.pendingIds || []).slice(),
        navPending: !!navPending,
        // Wall-clock time of our own navigation, so a stale flag can never
        // auto-start a batch when the user comes back to the inbox later.
        navAt: navPending ? Date.now() : 0,
        pendingId: pendingId || null
      }));
    } catch (e) {}
  }

  function saveBatchCheckpoint(run) {
    if (!run) { state.batchCheckpoint = null; return; }
    var remaining = batchPendingEligibleIds(run.pendingIds);
    if (!remaining.length) {
      state.batchCheckpoint = null;
      return;
    }
    state.batchCheckpoint = {
      id: run.runId,
      startedAt: run.startedAt,
      planned: run.planned,
      sent: run.sent,
      delaySec: Math.round((Number(run.delayMs) || batchDelayMs()) / 1000),
      pendingIds: remaining
    };
  }

  function pickBatchTarget(run, resumeId) {
    var ids = run && Array.isArray(run.pendingIds) ? run.pendingIds : [];
    if (!ids.length) return null;
    function usable(id) {
      var c = findCustomer(id);
      return (c && c.status === STATUS.PENDING && isBatchNameUsable(c.name) && batchOpenable(c)) ? c : null;
    }
    if (resumeId && ids.indexOf(resumeId) !== -1) {
      var r = usable(resumeId);
      if (r) return r;
    }
    for (var i = 0; i < ids.length; i++) {
      var c = usable(ids[i]);
      if (c) return c;
    }
    return null;
  }

  // Wait until the visible conversation header shows the target customer AND a
  // chat composer exists, and keep that state stable for a short moment before
  // trusting it. Business Suite recycles DOM nodes while switching threads.
  async function waitForBatchTarget(c, timeoutMs, run) {
    var start = Date.now();
    var hitAt = 0;
    while (Date.now() - start < timeoutMs) {
      if (run && run.cancel) return 'cancelled';
      ui.liveNameEdited = false;
      syncLiveName(true);
      var matched = Core.sameName(ui.liveName, c.name);
      var composer = matched ? findComposer() : null;
      if (matched && composer) {
        if (!hitAt) hitAt = Date.now();
        if (Date.now() - hitAt >= 450) {
          if (run && run.cancel) return 'cancelled';
          return 'ok';
        }
      } else {
        hitAt = 0;
      }
      await sleep(150);
    }
    return 'timeout';
  }

  async function batchWait(run, upcoming) {
    var nextAt = Date.now() + Math.max(1000, run.delayMs);
    while (Date.now() < nextAt) {
      if (run.cancel) return false;
      var left = Math.max(0, Math.ceil((nextAt - Date.now()) / 1000));
      setEvent('info', 'Đã gửi ' + run.sent + '/' + run.planned + ' khách. Nghỉ ' + left + ' giây rồi tự mở ' + upcoming.name + '… (bấm “Dừng tự động” để dừng)');
      await sleep(Math.min(250, Math.max(50, nextAt - Date.now())));
    }
    return !run.cancel;
  }

  // Process ONE customer: open → verify name + clean composer → attach images →
  // wait until ready → fill text → verify again → click Send ONCE → confirm →
  // mark sent. Returns {status:'sent'} | {status:'cancelled', draft} | {status:'error', message}.
  // On any doubt it returns an error BEFORE clicking Send (or, if Send was
  // already clicked, never clicks again and reports 'unconfirmed').
  async function batchSendOne(c, run) {
    var name = c.name;
    var step = 'Tự động ' + (run.sent + 1) + '/' + run.planned + ': ';

    // 1) Open the conversation.
    if (c.locator && c.locator.key) {
      ui.liveNameEdited = false;
      setEvent('info', step + 'đang mở hội thoại của ' + name + '…');
      var opened = await openRowCustomer(c);
      if (!opened) {
        return { status: 'error', message: 'Không thấy dòng hội thoại của ' + name + ' trong danh sách bên trái. Em dừng tự động để anh kiểm tra.' };
      }
    }
    if (run.cancel) return { status: 'cancelled', draft: false };

    // 2) The header must show this customer and the page must have a composer.
    var targetState = await waitForBatchTarget(c, BATCH_OPEN_TIMEOUT_MS, run);
    if (targetState === 'cancelled') return { status: 'cancelled', draft: false };
    if (targetState !== 'ok') {
      var seen = ui.liveName || 'chưa rõ';
      return { status: 'error', message: 'Không xác nhận được đang mở đúng hội thoại của ' + name + ' (đang thấy “' + seen + '”). Em dừng để tránh gửi nhầm, KHÔNG gửi gì thêm.' };
    }
    await sleep(250);
    if (run.cancel) return { status: 'cancelled', draft: false };
    ui.liveNameEdited = false;
    syncLiveName(true);
    if (!Core.sameName(ui.liveName, name)) {
      return { status: 'error', message: 'Hội thoại vừa chuyển sang “' + (ui.liveName || 'không rõ') + '” — em dừng, KHÔNG gửi cho ' + name + '.' };
    }
    var composer = findComposer();
    if (!composer) return { status: 'error', message: 'Không thấy ô chat của ' + name + '. Em dừng tự động, KHÔNG gửi gì thêm.' };

    // 3) Never send on top of a leftover draft or leftover images.
    if (!isComposerEmpty(composer) || attachItems(composerScope(composer), composer).length > 0) {
      return { status: 'error', message: 'Ô chat của ' + name + ' đang có sẵn nội dung hoặc ảnh. Em không tự gửi để tránh nhầm — anh xử lý ô chat đó rồi bấm tự động gửi lại nhé.' };
    }

    // 4) Build this customer's message from the current template.
    var tpl = state.template || '';
    var attachments = state.attachments.slice();
    var message = '';
    if (tpl.trim()) {
      message = Core.renderTemplate(tpl, { fullName: name });
      if (!message.trim()) return { status: 'error', message: 'Nội dung tin nhắn sau khi điền tên bị trống — em dừng, KHÔNG gửi.' };
    }

    // 5) Attach images and wait until ALL of them are truly ready.
    var hasImages = attachments.length > 0;
    var attachRes = { ok: true, attached: 0, expected: 0, items: [], before: 0, settled: true, matches: true };
    if (hasImages) {
      setEvent('info', step + 'đang đính kèm ' + attachments.length + ' ảnh cho ' + name + '…');
      attachRes = await attachImagesToComposer(composer, attachments);
      if (run.cancel) {
        return { status: 'cancelled', draft: attachItems(composerScope(composer), composer).length > attachRes.before };
      }
      if (!attachRes.ok) {
        return { status: 'error', message: 'Chưa đính kèm được ảnh cho ' + name + ' nên em dừng, KHÔNG gửi. Anh kiểm tra ô chat rồi gửi tay hoặc chạy lại nhé.' };
      }
      if (!attachRes.matches) {
        return { status: 'error', message: 'Chỉ thấy ' + attachRes.attached + '/' + attachRes.expected + ' ảnh trong ô chat của ' + name + ' — em dừng, KHÔNG gửi. Anh xử lý ảnh trong ô chat rồi chạy lại nhé.' };
      }
      if (attachRes.settled === false) {
        return { status: 'error', message: 'Ảnh của ' + name + ' chưa tải xong sau ~9 giây — em dừng, KHÔNG gửi. Anh kiểm tra ô chat rồi chạy lại nhé.' };
      }
    }

    // 6) Fill the text (if any).
    if (message) {
      setEvent('info', step + 'đang điền tin cho ' + name + '…');
      var filled = await fillComposer(composer, message);
      if (run.cancel) return { status: 'cancelled', draft: true };
      if (!filled) {
        return { status: 'error', message: 'Không điền được tin cho ' + name + ' — em dừng, KHÔNG gửi. Anh kiểm tra ô chat rồi chạy lại nhé.' };
      }
    }

    // 7) Last checks right before the single Send click: still the same thread,
    //    text still there, images still complete/settled, page Send button enabled.
    await sleep(220);
    if (run.cancel) return { status: 'cancelled', draft: true };
    ui.liveNameEdited = false;
    syncLiveName(true);
    if (!Core.sameName(ui.liveName, name)) {
      return { status: 'error', message: 'Hội thoại vừa chuyển sang “' + (ui.liveName || 'không rõ') + '” ngay trước lúc gửi — em dừng, KHÔNG gửi cho ' + name + '.' };
    }
    if (hasImages && !attachmentsStillReady(composer, attachRes.before, attachRes.expected)) {
      return { status: 'error', message: 'Ảnh của ' + name + ' vừa thay đổi hoặc chưa sẵn sàng ngay trước lúc gửi — em dừng, KHÔNG gửi. Anh kiểm tra ô chat rồi chạy lại nhé.' };
    }
    if (message && !composerMessageMatches(composer, message)) {
      return { status: 'error', message: 'Chữ trong ô chat của ' + name + ' không còn đúng như mẫu (kể cả xuống dòng) — em dừng, KHÔNG gửi.' };
    }
    var preBtn = findSendButton(composer);
    if (!preBtn || isDisabled(preBtn)) {
      return { status: 'error', message: 'Nút Gửi của trang chưa sẵn sàng cho ' + name + ' — em dừng, KHÔNG gửi. Anh kiểm tra ô chat rồi chạy lại nhé.' };
    }

    // 8) Click the page's Send button exactly once (never Enter, never a second
    //    click) and wait for the composer + attachment strip to clear.
    setEvent('info', step + 'đang gửi cho ' + name + '…');
    var clicked = false;
    var clearHits = 0;
    var sent = await attemptSend(composer, {
      waitMs: BATCH_SEND_CONFIRM_MS,
      noEnterFallback: true,
      onSendClick: function () { clicked = true; },
      sentCheck: function () {
        var gone = isComposerEmpty(composer) && attachItems(composerScope(composer), composer).length <= attachRes.before;
        clearHits = gone ? clearHits + 1 : 0;
        return clearHits >= 2;
      }
    });
    if (!sent) {
      if (!clicked) {
        return { status: 'error', message: 'Nút Gửi của trang chưa sẵn sàng cho ' + name + ' nên em chưa bấm — em dừng, KHÔNG gửi. Anh kiểm tra ô chat rồi chạy lại nhé.' };
      }
      // Mark as "Lỗi" (not pending) so pressing Continue later can NEVER resend
      // this customer automatically in case Facebook did deliver the message
      // but the confirmation was slow. The human checks and sets the status.
      c.status = STATUS.ERROR;
      c.sentAt = null;
      c.updatedAt = Date.now();
      persistNow();
      return { status: 'error', message: 'Em đã bấm Gửi cho ' + name + ' nhưng chưa xác nhận được tin đã đi (chờ ~9 giây). Em dừng và KHÔNG bấm lần hai để tránh gửi trùng — anh xem lại hội thoại của ' + name + ' trong Facebook nhé. Khách này được đánh dấu “Lỗi” để không bị tự gửi lại khi tiếp tục; nếu tin đã đi, anh bấm biểu tượng trạng thái để chuyển sang “Đã gửi”.' };
    }

    // 9) Confirmed: mark sent.
    var now = Date.now();
    c.status = STATUS.SENT;
    c.sentAt = now;
    c.updatedAt = now;
    persistNow();
    setEvent('sent', 'Đã gửi cho ' + name + ' lúc ' + Core.formatClock(now) + '.');
    return { status: 'sent' };
  }

  async function runBatchLoop() {
    var run = batchRun;
    if (!run) return;
    var reason = 'done';
    var draftCustomer = null;
    try {
      while (!run.cancel) {
        var c = pickBatchTarget(run, run.resumeId);
        run.resumeId = null;
        if (!c) break;

        // Customers with a thread URL: navigate (page reloads) and resume on
        // the new page via sessionStorage. Customers from scanned rows open by
        // clicking their row inside the page (no reload).
        if (c.url && c.url !== location.href) {
          run.resumeId = c.id;
          saveBatchCheckpoint(run);
          persistNow();
          persistBatchRun(run, true, c.id);
          state.activeId = c.id;
          persistNow();
          setEvent('info', 'Đang mở hội thoại của ' + c.name + '…');
          await sleep(160);
          var navTarget = c;
          try { location.href = c.url; } catch (e) {}
          // If the browser never leaves this page, stop instead of hanging.
          setTimeout(function () {
            if (batchRun === run) {
              run.failMessage = 'Trình duyệt chưa chuyển sang hội thoại của ' + navTarget.name + ' — em dừng tự động. Anh kiểm tra link hội thoại giúp em nhé.';
              finishBatch(run, 'error', null);
            }
          }, 12000);
          return;
        }

        state.activeId = c.id;
        persistNow();
        var res = await batchSendOne(c, run);
        if (res.status === 'sent') {
          run.sent += 1;
          run.pendingIds = (run.pendingIds || []).filter(function (id) { return id !== c.id; });
          saveBatchCheckpoint(run);
          persistNow();
          persistBatchRun(run, false, null);
          renderView();
          if (run.cancel) break;
          var upcoming = pickBatchTarget(run, null);
          if (!upcoming) break;
          var waited = await batchWait(run, upcoming);
          if (!waited) break;
        } else if (res.status === 'cancelled') {
          reason = 'cancelled';
          draftCustomer = res.draft ? c : null;
          break;
        } else {
          reason = 'error';
          run.failMessage = res.message || '';
          draftCustomer = (res.message && /ô chat/.test(res.message)) ? c : null;
          // An unconfirmed Send is marked Lỗi, not pending, so it is removed
          // from the saved remainder; pending customers stay resumable.
          run.pendingIds = batchPendingEligibleIds(run.pendingIds);
          break;
        }
      }
      if (reason === 'done' && run.cancel) reason = 'cancelled';
    } catch (e) {
      reason = 'error';
      run.failMessage = 'Có lỗi khi tự động gửi: ' + (e && e.message ? e.message : e) + '. Em đã dừng.';
      draftCustomer = null;
    }
    if (batchRun === run) finishBatch(run, reason, draftCustomer);
  }

  function finishBatch(run, reason, draftCustomer) {
    clearBatchSession();
    if (batchRun === run) batchRun = null;
    if (reason === 'done') {
      state.batchCheckpoint = null;
    } else {
      run.pendingIds = batchPendingEligibleIds(run.pendingIds);
      saveBatchCheckpoint(run);
    }
    persistNow();
    var done = run.sent;
    var savedNow = reason === 'done' ? null : savedBatch();
    var remain = savedNow ? savedNow.pendingIds.length : 0;
    var left = batchEligible().length;
    var continueHint = remain ? ' Còn ' + remain + ' khách của lượt đã được lưu — bấm “Tiếp tục gửi ' + remain + ' khách” để gửi tiếp.' : '';
    if (reason === 'done') {
      setEvent('sent', 'Đã gửi tự động xong ' + done + ' khách' + (left
        ? '. Còn ' + left + ' khách chờ gửi — bấm “Tự động gửi” lần nữa để gửi tiếp.'
        : '. Không còn khách nào chờ gửi.'));
      toast('Đã gửi tự động xong ' + done + ' khách.', 'success');
    } else if (reason === 'cancelled') {
      var cMsg = 'Đã dừng tự động gửi. Đã gửi ' + done + ' khách trong lượt này.';
      if (draftCustomer) cMsg += ' Tin của ' + draftCustomer.name + ' chưa gửi — đang điền sẵn trong ô chat để anh tự xem rồi gửi hoặc xóa.';
      cMsg += continueHint;
      setEvent('warn', cMsg);
      toast('Đã dừng tự động gửi (' + done + ' khách trong lượt này).' + (remain ? ' Tiến độ đã lưu.' : ''), 'info');
    } else {
      var base = run.failMessage || 'Có lỗi khi tự động gửi.';
      var fMsg = base + ' Đã gửi ' + done + '/' + run.planned + ' khách trong lượt này.';
      if (draftCustomer && base.indexOf('ô chat') === -1) fMsg += ' Ô chat của ' + draftCustomer.name + ' đang có bản nháp chưa gửi.';
      fMsg += continueHint;
      setEvent('warn', fMsg);
      toast(done
        ? 'Tự động gửi đã dừng (đã gửi ' + done + ' khách) — anh xem thông báo trong panel nhé.'
        : 'Tự động gửi đã dừng — anh xem thông báo trong panel nhé.', 'warn');
    }
    setBusy(false);
    renderView();
  }

  function handleBatchStart(forceNew) {
    if (batchActive() || ui.busy) return;
    if (scan.active) {
      toast('Đang quét hội thoại — anh đợi quét xong rồi hãy bấm tự động gửi nhé.', 'warn');
      return;
    }
    var tpl = state.template || '';
    var attachments = state.attachments.slice();
    if (!tpl.trim() && !attachments.length) {
      toast('Anh nhập nội dung tin nhắn (hoặc chèn ảnh) trước nhé.', 'warn');
      return;
    }
    var saved = forceNew ? null : savedBatch();
    var plannedIds;
    var planned;
    var prevSent = 0;
    var runId = 'b' + Date.now();
    var startedAt = Date.now();
    if (saved) {
      plannedIds = saved.pendingIds.slice();
      prevSent = saved.sent;
      planned = prevSent + plannedIds.length;
      runId = saved.id || runId;
      startedAt = saved.startedAt || startedAt;
    } else {
      var eligible = batchEligible();
      if (!eligible.length) {
        toast('Chưa có khách chờ gửi có thể mở tự động. Anh cần khách đã quét (có vị trí dòng) hoặc có link hội thoại và tên rõ ràng.', 'warn');
        return;
      }
      var max = batchMaxCount();
      var count = max > 0 ? Math.min(eligible.length, max) : eligible.length;
      plannedIds = eligible.slice(0, count).map(function (c) { return c.id; });
      planned = plannedIds.length;
    }
    var delayMs = batchDelayMs();
    var flow = 'Mỗi khách: mở đúng hội thoại → ' + (attachments.length ? 'đính ' + attachments.length + ' ảnh, chờ ảnh tải xong → ' : '') + 'điền tin → bấm Gửi đúng 1 lần → nghỉ ' + Math.round(delayMs / 1000) + ' giây.';
    var safety = 'Em tự dừng nếu không xác nhận được đúng tên khách, ô chat có sẵn nội dung, ảnh chưa sẵn sàng hoặc tin chưa xác nhận đã gửi (không bấm Gửi lần hai). Tiến độ được lưu sau mỗi khách để có thể tiếp tục sau.';
    var msg;
    if (saved) {
      msg = 'Tiếp tục lượt tự động gửi trước: còn ' + plannedIds.length + ' khách (đã gửi ' + prevSent + '/' + planned + ')?\n\n' + flow + '\n\n' + safety;
    } else {
      msg = 'Tự động gửi lần lượt cho ' + planned + ' khách?' + (forceNew && state.batchCheckpoint ? ' (Bỏ tiến độ lượt trước đã lưu.)' : '') + '\n\n' + flow + '\n\n' + safety;
    }
    if (!window.confirm(msg)) return;

    // A leftover "Chỉ điền" watcher must not auto-open a customer mid-batch.
    if (pendingSend) { clearInterval(sendWatchTimer); pendingSend = null; }
    clearTimeout(navTimer);
    batchRun = {
      runId: runId,
      cancel: false,
      sent: prevSent,
      planned: planned,
      delayMs: delayMs,
      startedAt: startedAt,
      resumeId: null,
      pendingIds: plannedIds.slice()
    };
    state.batchCheckpoint = {
      id: runId,
      startedAt: startedAt,
      planned: planned,
      sent: prevSent,
      delaySec: Math.round(delayMs / 1000),
      pendingIds: plannedIds.slice()
    };
    persistNow();
    ui.liveNameEdited = false;
    setBusy(true);
    renderView();
    toast((saved ? 'Tiếp tục tự động gửi ' : 'Bắt đầu tự động gửi ') + plannedIds.length + ' khách…', 'info');
    runBatchLoop();
  }

  function handleBatchStop() {
    if (!batchRun || batchRun.cancel) return;
    batchRun.cancel = true;
    setEvent('info', 'Đang dừng tự động gửi… (không bấm Gửi thêm cho khách hiện tại)');
    var b = viewEl && viewEl.querySelector('[data-action="batch-stop"]');
    if (b) { b.disabled = true; b.textContent = 'Đang dừng…'; }
    toast('Đang dừng tự động gửi…', 'info');
  }

  // Called once on page init. Only resumes when the previous page navigated
  // here itself as part of the run (navPending) — e.g. a customer with a
  // thread URL. A manual reload in the middle of a batch cancels it instead of
  // silently continuing.
  function maybeResumeBatch() {
    if (batchRun) return;
    var saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(BATCH_SESSION_KEY) || 'null'); } catch (e) { saved = null; }
    if (!saved) return;
    var fresh = saved.navAt && (Date.now() - Number(saved.navAt) <= 30000);
    if (!saved.active || !saved.navPending || !fresh) {
      clearBatchSession();
      if (saved.active) {
        var cp = savedBatch();
        var tail = cp ? ' Tiến độ đã được lưu: còn ' + cp.pendingIds.length + ' khách trong lượt — bấm “Tiếp tục gửi ' + cp.pendingIds.length + ' khách” để gửi tiếp.' : '';
        setEvent('warn', 'Lượt tự động gửi trước đã bị dừng (trang được tải lại hoặc mở quá lâu). Khách chưa gửi vẫn ở trạng thái “Chờ gửi”.' + tail);
      }
      return;
    }
    var pendingIds = batchPendingEligibleIds(saved.pendingIds);
    if (!pendingIds.length) {
      var cps = savedBatch();
      if (cps) pendingIds = cps.pendingIds.slice();
    }
    if (!pendingIds.length) { clearBatchSession(); return; }
    var prevSent = Number(saved.sent) || 0;
    var planned = Number(saved.planned) || (prevSent + pendingIds.length);
    var run = {
      runId: saved.runId || ('b' + Date.now()),
      cancel: false,
      sent: prevSent,
      planned: Math.max(planned, prevSent + pendingIds.length),
      delayMs: Number(saved.delayMs) || BATCH_DEFAULT_DELAY_SEC * 1000,
      startedAt: saved.startedAt || Date.now(),
      resumeId: saved.pendingId || null,
      pendingIds: pendingIds
    };
    batchRun = run;
    if (!state.batchCheckpoint) {
      state.batchCheckpoint = {
        id: run.runId,
        startedAt: run.startedAt,
        planned: run.planned,
        sent: run.sent,
        delaySec: Math.round(run.delayMs / 1000),
        pendingIds: pendingIds.slice()
      };
      persistNow();
    }
    persistBatchRun(run, false, null);
    ui.liveNameEdited = false;
    setBusy(true);
    renderView();
    setEvent('info', 'Đang tiếp tục tự động gửi sau khi mở hội thoại…');
    runBatchLoop();
  }

  function copyText(text) {
    return new Promise(function (resolve) {
      var done = false;
      function finish(ok) { if (!done) { done = true; resolve(!!ok); } }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { finish(true); }, function () { finish(legacyCopy(text)); });
          setTimeout(function () { finish(false); }, 800);
          return;
        }
      } catch (e) {}
      finish(legacyCopy(text));
    });
  }

  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
      (document.body || document.documentElement).appendChild(ta);
      ta.select();
      var ok = document.execCommand('copy');
      if (ta.parentNode) ta.parentNode.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Live conversation name detection (conservative)                     */
  /* ------------------------------------------------------------------ */

  var GENERIC_TITLE_RE = /^(inbox|hộp thư|hộp thư đến|messenger|all messages|tất cả tin nhắn|tin nhắn|messages|business suite|meta business suite|quảng cáo|ads|trang chủ|home|thông báo|notifications|đoạn chat|chats|khách hàng|người dùng|tìm kiếm|search|trả lời|reply|đang hoạt động|active now|lưu trữ|archived|spam|khác|more|chi tiết|details|trang|page|bảng điều khiển|dashboard|nội dung|content|cài đặt|settings|trung tâm hóa đơn|billing|trợ lý ai|ai assistant|meta ai|mới|new|đang chờ|pending|phân loại|labels|thẻ|tags|ghi chú|notes|tất cả|all|chưa đọc|unread|đã đọc|read|chia sẻ|share|đính kèm|attach|ảnh|photo|ảnh động|gif|nhãn dán|sticker|emoji|biểu tượng cảm xúc|hôm nay|hôm qua|today|yesterday)$/i;

  function isGenericTitle(text) {
    var n = Core.normalizeSpace(text).toLowerCase();
    if (!n) return true;
    if (GENERIC_TITLE_RE.test(n)) return true;
    if (/^(bạn|anh|chị|em|ông|bà)\s*(đang|đã|vừa)?\s*(trả lời|nhắn|gửi)/i.test(n)) return true;
    if (/^\d{1,2}:\d{2}/.test(n)) return true;
    return false;
  }

  function detectConversationName() {
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    if (!vw || !vh) return '';
    var all = document.querySelectorAll('h1, h2, h3, h4, [role="heading"], strong, b, span, div[dir="auto"]');
    var nodes = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var text = Core.normalizeSpace(el.textContent);
      if (!text || text.length > 60) continue;
      if (isGenericTitle(text)) continue;
      // leaf-ish only: skip containers wrapping other text elements
      var childTextCount = 0;
      for (var j = 0; j < el.children.length; j++) {
        if (Core.normalizeSpace(el.children[j].textContent)) childTextCount++;
      }
      if (childTextCount > 0) continue;
      if (!isVisible(el)) continue;
      var r = el.getBoundingClientRect();
      if (r.left < vw * 0.25 || r.top > vh * 0.32) continue;
      if (r.width > vw * 0.92 || r.height > 70) continue;
      var cs;
      try { cs = getComputedStyle(el); } catch (e) { continue; }
      var font = parseFloat(cs.fontSize) || 0;
      var isHeading = /^H[1-4]$/i.test(el.tagName) || el.getAttribute('role') === 'heading';
      var fw = parseInt(cs.fontWeight, 10) || (isHeading ? 700 : 400);
      if (!isHeading && (font < 15 || fw < 600)) continue;
      nodes.push({ text: text, font: font, heading: isHeading ? 1 : 0, top: r.top, left: r.left });
    }
    if (!nodes.length) return '';
    nodes.sort(function (a, b) {
      return (b.heading - a.heading) || (b.font - a.font) || (a.top - b.top) || (a.left - b.left);
    });
    return nodes[0].text;
  }

  function syncLiveName(force) {
    if (ui.liveNameEdited) return;
    var detected = detectConversationName();
    if (detected === ui.liveName && !force) return;
    ui.liveName = detected;
    if (liveInputEl) {
      var ae = shadow.activeElement;
      if (ae !== liveInputEl) liveInputEl.value = detected;
    }
    renderLiveLine();
    if (ui.tab === 'compose' && !ui.busy) {
      var active = shadow.activeElement;
      var editing = active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT');
      if (!editing) renderCompose();
      else { updateTargetBox(); updateComposePreview(); }
    } else {
      updateComposePreview();
    }
  }

  function onUrlChange() {
    ui.lastUrl = location.href;
    pendingSend = null;
    clearInterval(sendWatchTimer);
    ui.liveNameEdited = false;
    ui.liveName = detectConversationName();
    if (liveInputEl) liveInputEl.value = ui.liveName;
    if (ui.tab === 'compose' && !ui.busy) renderView();
    else { renderLiveLine(); updateTargetBox(); updateComposePreview(); }
  }

  function tick() {
    if (location.href !== ui.lastUrl) onUrlChange();
    syncLiveName(false);
  }

  /* ------------------------------------------------------------------ */
  /* Init                                                                */
  /* ------------------------------------------------------------------ */

  async function init() {
    await loadState();
    await loadTokenCreds(false);
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area !== 'local' || tokenBatchActive()) return;
        if (!changes[TOKEN_KEY] && !changes[TOKEN_BATCH_KEY]) return;
        var nextCreds = tokenCreds;
        if (changes[TOKEN_KEY]) {
          var nv = changes[TOKEN_KEY].newValue || {};
          var nt = String(nv.token || '').trim();
          nextCreds = {
            token: nt,
            pageId: String(nv.pageId || '').replace(/[^0-9]/g, ''),
            pageName: String(nv.pageName || ''),
            baseToken: String(nv.baseToken || nt || '').trim()
          };
          tokenUi.pages = [];
          tokenUi.pagesBase = '';
        }
        var nextCp = tokenCredsCheckpointNext(changes);
        var credsChanged = nextCreds.token !== tokenCreds.token || nextCreds.pageId !== tokenCreds.pageId;
        var cpChanged = JSON.stringify(nextCp) !== JSON.stringify(tokenCheckpoint);
        tokenCreds = nextCreds;
        tokenCheckpoint = nextCp;
        if ((credsChanged || cpChanged) && viewEl && ui.tab === 'compose') renderView();
      });
    }

    var cssText = '';
    try {
      var resp = await fetch(chrome.runtime.getURL('src/panel.css'));
      cssText = await resp.text();
    } catch (e) {
      console.warn('[mtinbox] could not load stylesheet', e);
    }

    buildShell(cssText);

    // The panel is only opened from the extension icon. A brand-new install
    // starts closed even on the inbox; after the user has opened it, the
    // open/closed choice is remembered across page navigations.
    if (!state.userToggledPanel) state.panelOpen = false;
    applyPanelVisibility();

    ui.liveName = detectConversationName();
    renderView();

    if (pendingPanelToggle) {
      pendingPanelToggle = false;
      state.panelOpen = !state.panelOpen;
      state.userToggledPanel = true;
      persistNow();
      applyPanelVisibility();
      renderView();
    }

    setInterval(tick, 1800);
    // Resume an automatic batch only if this page load is our own navigation
    // to the next customer's thread URL. (A manual reload cancels instead.)
    maybeResumeBatch();
  }

  if (chrome.runtime && chrome.runtime.onMessage && chrome.runtime.onMessage.addListener) {
    chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
      if (msg && msg.type === 'MTINBOX_TOGGLE') {
        togglePanelFromAction();
        if (sendResponse) sendResponse({ ok: true, open: state.panelOpen });
      }
      return false;
    });
  }

  init();
})();
