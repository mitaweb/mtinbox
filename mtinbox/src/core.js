/*
 * mtinbox - pure helpers (no DOM, no chrome.*)
 * Loaded as a content script before content.js and also require()-able from Node for tests.
 */
(function (root, factory) {
  'use strict';
  var api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  root.MtInboxCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var STATUS = Object.freeze({
    PENDING: 'pending',
    SENT: 'sent',
    ERROR: 'error',
    SKIPPED: 'skipped'
  });
  var STATUS_ORDER = [STATUS.PENDING, STATUS.SENT, STATUS.ERROR, STATUS.SKIPPED];
  var STATUS_LABEL = {
    pending: 'Chờ gửi',
    sent: 'Đã gửi',
    error: 'Lỗi',
    skipped: 'Bỏ qua'
  };

  function normalizeSpace(s) {
    return String(s == null ? '' : s).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function stripDiacritics(s) {
    return String(s == null ? '' : s)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D');
  }

  function normalizeName(s) {
    return stripDiacritics(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function sameName(a, b) {
    var na = normalizeName(a);
    var nb = normalizeName(b);
    return !!na && na === nb;
  }

  function isUrlLike(part) {
    var s = String(part || '').trim();
    if (!s || /\s/.test(s)) return false;
    if (/^https?:\/\//i.test(s)) return true;
    return /^(www\.|m\.|web\.|business\.)?[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(s);
  }

  function normalizeUrl(raw) {
    var u = String(raw || '').trim();
    if (!u) return '';
    if (!/^https?:\/\//i.test(u)) {
      if (!isUrlLike(u)) return '';
      u = 'https://' + u;
    }
    try {
      var p = new URL(u);
      if (p.protocol !== 'http:' && p.protocol !== 'https:') return '';
      return p.href;
    } catch (e) {
      return '';
    }
  }

  /**
   * Parse one line of a pasted customer list.
   * Accepted shapes:
   *   Name | Thread URL | Note
   *   Name | Note
   *   Thread URL | Name
   *   Name Thread URL
   *   Name
   */
  function parseCustomerLine(line) {
    var raw = String(line == null ? '' : line).trim();
    if (!raw) return null;

    var parts = raw.split(/\s*[|\t]\s*/).map(function (s) { return s.trim(); });
    while (parts.length && parts[0] === '') parts.shift();
    while (parts.length && parts[parts.length - 1] === '') parts.pop();
    if (!parts.length) return null;

    var name = '';
    var url = '';
    var note = '';

    if (parts.length >= 2) {
      if (isUrlLike(parts[0])) {
        url = normalizeUrl(parts[0]);
        if (parts[1] && !isUrlLike(parts[1])) {
          name = parts[1];
          note = parts.slice(2).join(' | ');
        } else {
          note = parts.slice(1).filter(Boolean).join(' | ');
        }
      } else if (isUrlLike(parts[1])) {
        name = parts[0];
        url = normalizeUrl(parts[1]);
        note = parts.slice(2).join(' | ');
      } else {
        name = parts[0];
        note = parts.slice(1).join(' | ');
      }
    } else {
      var urlMatch = raw.match(/https?:\/\/[^\s|]+/i);
      if (urlMatch && /^https?:\/\//i.test(raw)) {
        url = normalizeUrl(urlMatch[0]);
      } else if (urlMatch) {
        url = normalizeUrl(urlMatch[0]);
        name = raw.replace(urlMatch[0], '').replace(/[\s|,:\-–]+$/g, '').trim();
      } else {
        name = raw;
      }
    }

    name = normalizeSpace(name);
    note = normalizeSpace(note);
    if (!name && !url) return null;
    return { name: name, url: url, note: note };
  }

  function parseCustomerList(text) {
    var out = [];
    String(text == null ? '' : text).split(/\r?\n/).forEach(function (line) {
      var item = parseCustomerLine(line);
      if (item) out.push(item);
    });
    return out;
  }

  function customerKey(c) {
    if (!c) return '';
    if (c.url) return 'u:' + String(c.url).replace(/\/+$/, '').toLowerCase();
    if (c.locator && c.locator.key) return 'loc:' + String(c.locator.key).toLowerCase();
    var n = normalizeName(c.name);
    return n ? 'n:' + n : '';
  }

  function renderTemplate(tpl, vars) {
    vars = vars || {};
    return String(tpl == null ? '' : tpl).replace(/\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}/g, function (m, key) {
      if (key.toLowerCase() === 'full_name') {
        return vars.fullName == null ? '' : String(vars.fullName);
      }
      return m;
    });
  }

  function hasNameToken(tpl) {
    return /\{\s*full_name\s*\}/i.test(String(tpl || ''));
  }

  /** First pending customer after `afterId` (wraps around). Returns null when none left. */
  function nextPending(customers, afterId) {
    if (!Array.isArray(customers) || !customers.length) return null;
    var start = 0;
    if (afterId) {
      var idx = -1;
      for (var i = 0; i < customers.length; i++) {
        if (customers[i] && customers[i].id === afterId) { idx = i; break; }
      }
      start = idx >= 0 ? idx + 1 : 0;
    }
    for (var n = 0; n < customers.length; n++) {
      var c = customers[(start + n) % customers.length];
      if (c && c.id !== afterId && c.status === STATUS.PENDING) return c;
    }
    return null;
  }

  function nextStatus(status) {
    var idx = STATUS_ORDER.indexOf(status);
    return STATUS_ORDER[(idx + 1) % STATUS_ORDER.length];
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function timeParts(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return null;
    try {
      var fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Ho_Chi_Minh',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hourCycle: 'h23'
      });
      var o = {};
      fmt.formatToParts(d).forEach(function (p) {
        if (p.type !== 'literal') o[p.type] = p.value;
      });
      if (o.hour === '24') o.hour = '00';
      return o;
    } catch (e) {
      return {
        year: String(d.getFullYear()), month: pad2(d.getMonth() + 1), day: pad2(d.getDate()),
        hour: pad2(d.getHours()), minute: pad2(d.getMinutes()), second: pad2(d.getSeconds())
      };
    }
  }

  function formatDateTime(ts) {
    if (ts == null || ts === '' || ts === false) return '';
    var n = Number(ts);
    if (!Number.isFinite(n)) return '';
    var p = timeParts(n);
    if (!p) return '';
    return p.hour + ':' + p.minute + ' ' + p.day + '/' + p.month + '/' + p.year;
  }

  function formatClock(ts) {
    if (ts == null || ts === '' || ts === false) return '';
    var n = Number(ts);
    if (!Number.isFinite(n)) return '';
    var p = timeParts(n);
    if (!p) return '';
    return p.hour + ':' + p.minute + ':' + p.second;
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function buildCsv(customers) {
    var rows = [['Tên', 'Link hội thoại', 'Trạng thái', 'Thời gian gửi', 'Ghi chú']];
    (customers || []).forEach(function (c) {
      rows.push([
        c.name || '',
        c.url || '',
        STATUS_LABEL[c.status] || c.status || '',
        c.sentAt ? formatDateTime(c.sentAt) : '',
        c.note || ''
      ]);
    });
    return rows.map(function (r) { return r.map(csvCell).join(','); }).join('\r\n') + '\r\n';
  }

  function newId() {
    return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /* ------------------------- Backup file (export/import) ------------------------- */

  var BACKUP_APP = 'mtinbox';
  var BACKUP_FORMAT = 'mtinbox-backup';
  var BACKUP_VERSION = 1;
  var MAX_BACKUP_ATTACHMENTS = 5;
  var MAX_ATTACHMENT_DATA_CHARS = 8000000;

  function cleanUrl(raw) {
    var u = String(raw == null ? '' : raw).trim().slice(0, 2000);
    return /^https?:\/\//i.test(u) ? u : '';
  }

  function cleanLocator(loc) {
    if (!loc || typeof loc !== 'object' || !loc.key) return null;
    var out = {
      key: String(loc.key).slice(0, 240),
      name: normalizeSpace(loc.name || '').slice(0, 120),
      date: normalizeSpace(loc.date || '').slice(0, 60),
      occurrence: Number(loc.occurrence) > 0 ? Math.floor(Number(loc.occurrence)) : 1
    };
    var y = Number(loc.y);
    if (Number.isFinite(y) && y > 0) out.y = Math.round(y);
    var cid = String(loc.contactId || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 40);
    if (cid) out.contactId = cid;
    return out;
  }

  function cleanAttachment(a) {
    if (!a || typeof a !== 'object') return null;
    var dataUrl = String(a.dataUrl || '').replace(/\s+/g, '');
    if (!dataUrl || dataUrl.length > MAX_ATTACHMENT_DATA_CHARS) return null;
    var m = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([a-z0-9+/=]+)$/i);
    if (!m) return null;
    var type = m[1].toLowerCase();
    if (type === 'image/jpg') type = 'image/jpeg';
    var b64 = m[2];
    var size = Number(a.size);
    if (!Number.isFinite(size) || size <= 0) size = Math.floor((b64.length * 3) / 4);
    return {
      id: String(a.id || '').slice(0, 60) || ('img' + Math.random().toString(36).slice(2, 8)),
      name: normalizeSpace(a.name || 'image').slice(0, 120) || 'image',
      type: type,
      size: Math.round(size),
      dataUrl: 'data:' + type + ';base64,' + b64
    };
  }

  function cleanPsid(v) {
    var s = String(v == null ? '' : v).trim();
    return /^\d{5,20}$/.test(s) ? s : '';
  }

  function tokenMask(token) {
    var s = String(token == null ? '' : token).trim();
    if (!s) return '';
    if (s.length <= 10) return '••••';
    return s.slice(0, 4) + '••••' + s.slice(-4);
  }

  function buildTokenMessagePayload(opts) {
    opts = opts || {};
    var psid = cleanPsid(opts.psid);
    if (!psid) return null;
    var text = opts.text == null ? '' : String(opts.text);
    var attachmentId = String(opts.attachmentId == null ? '' : opts.attachmentId).trim();
    var msg = {};
    if (text) msg.text = text;
    if (attachmentId) msg.attachment = { type: 'image', payload: { attachment_id: attachmentId } };
    if (!msg.text && !msg.attachment) return null;
    return {
      recipient: JSON.stringify({ id: psid }),
      messaging_type: 'UPDATE',
      message: JSON.stringify(msg)
    };
  }

  function tokenErrorInfo(err) {
    err = err || {};
    var code = Number(err.code) || 0;
    var message = String(err.message == null ? '' : err.message);
    if (code === 190 || code === 102) return { stop: true, text: 'Token không hợp lệ hoặc đã hết hạn. Hãy dán token mới rồi thử lại.' };
    if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80001 || code === 80004) {
      return { stop: true, text: 'Facebook giới hạn tần suất gửi (mã ' + code + '). Dừng để tránh bị khoá, thử lại sau.' };
    }
    if (code === 0) return { stop: true, text: 'Không kết nối được tới Facebook (lỗi mạng). Kiểm tra mạng rồi thử lại.' };
    return { stop: false, text: 'Không gửi được cho khách này (mã ' + code + '): ' + (message || 'lỗi không rõ') };
  }

  function cleanCustomer(c) {
    if (!c || typeof c !== 'object') return null;
    var id = String(c.id || '').trim().slice(0, 80);
    if (!id) return null;
    var status = STATUS_LABEL[c.status] ? c.status : STATUS.PENDING;
    var sentAt = Number(c.sentAt) > 0 ? Number(c.sentAt) : null;
    var updatedAt = Number(c.updatedAt) > 0 ? Number(c.updatedAt) : null;
    var avatar = String(c.avatar || '').trim();
    if (avatar.length > 120000) avatar = '';
    return {
      id: id,
      psid: cleanPsid(c.psid),
      name: normalizeSpace(c.name || '').slice(0, 120),
      url: cleanUrl(c.url),
      note: normalizeSpace(c.note || '').slice(0, 300),
      avatar: avatar,
      locator: cleanLocator(c.locator),
      status: status,
      sentAt: status === STATUS.PENDING ? null : sentAt,
      updatedAt: updatedAt
    };
  }

  function buildBackup(state, now) {
    var st = state && typeof state === 'object' ? state : {};
    var ts = now == null ? Date.now() : Number(now);
    var d = new Date(isFinite(ts) ? ts : Date.now());
    var attachments = (Array.isArray(st.attachments) ? st.attachments : [])
      .map(cleanAttachment).filter(Boolean).slice(0, MAX_BACKUP_ATTACHMENTS);
    return {
      app: BACKUP_APP,
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: d.toISOString(),
      template: typeof st.template === 'string' ? st.template : '',
      autoNext: st.autoNext !== false,
      attachments: attachments,
      customers: (Array.isArray(st.customers) ? st.customers : []).map(cleanCustomer).filter(Boolean)
    };
  }

  function backupFilename(now) {
    var ts = now == null ? Date.now() : Number(now);
    var p = timeParts(isFinite(ts) ? ts : Date.now());
    return 'mtinbox-du-lieu-' + p.year + '-' + p.month + '-' + p.day + '.json';
  }

  function parseBackup(text) {
    var raw = String(text == null ? '' : text).replace(/^\uFEFF/, '').trim();
    if (!raw) return { ok: false, error: 'File trống.' };
    var data;
    try { data = JSON.parse(raw); } catch (e) {
      return { ok: false, error: 'File không phải JSON hợp lệ. Anh chọn file .json đã xuất từ mtinbox nhé.' };
    }
    if (Array.isArray(data)) data = { customers: data };
    if (!data || typeof data !== 'object' || !Array.isArray(data.customers)) {
      return { ok: false, error: 'File không đúng định dạng mtinbox (thiếu danh sách khách).' };
    }
    if (data.app && data.app !== BACKUP_APP) return { ok: false, error: 'File này không phải của mtinbox.' };
    if (data.format && data.format !== BACKUP_FORMAT) return { ok: false, error: 'File này không phải file sao lưu của mtinbox.' };
    var customers = [];
    var skipped = 0;
    for (var i = 0; i < data.customers.length; i++) {
      var c = cleanCustomer(data.customers[i]);
      if (c) customers.push(c); else skipped += 1;
    }
    if (!customers.length && data.customers.length) {
      return { ok: false, error: 'File không có khách nào hợp lệ.' };
    }
    var attachments = (Array.isArray(data.attachments) ? data.attachments : [])
      .map(cleanAttachment).filter(Boolean).slice(0, MAX_BACKUP_ATTACHMENTS);
    return {
      ok: true,
      data: {
        exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : '',
        template: typeof data.template === 'string' ? data.template : null,
        autoNext: typeof data.autoNext === 'boolean' ? data.autoNext : null,
        attachments: attachments,
        customers: customers,
        skipped: skipped
      }
    };
  }

  return {
    STATUS: STATUS,
    STATUS_ORDER: STATUS_ORDER,
    STATUS_LABEL: STATUS_LABEL,
    normalizeSpace: normalizeSpace,
    stripDiacritics: stripDiacritics,
    normalizeName: normalizeName,
    sameName: sameName,
    normalizeUrl: normalizeUrl,
    parseCustomerLine: parseCustomerLine,
    parseCustomerList: parseCustomerList,
    customerKey: customerKey,
    renderTemplate: renderTemplate,
    hasNameToken: hasNameToken,
    nextPending: nextPending,
    nextStatus: nextStatus,
    formatDateTime: formatDateTime,
    formatClock: formatClock,
    buildCsv: buildCsv,
    newId: newId,
    BACKUP_FORMAT: BACKUP_FORMAT,
    cleanLocator: cleanLocator,
    cleanAttachment: cleanAttachment,
    cleanCustomer: cleanCustomer,
    cleanPsid: cleanPsid,
    tokenMask: tokenMask,
    buildTokenMessagePayload: buildTokenMessagePayload,
    tokenErrorInfo: tokenErrorInfo,
    buildBackup: buildBackup,
    backupFilename: backupFilename,
    parseBackup: parseBackup
  };
});
