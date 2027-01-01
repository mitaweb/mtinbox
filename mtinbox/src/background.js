/*
 * mtinbox - background service worker
 *
 * The toolbar extension icon is the only way to open/close the mtinbox panel.
 * Clicking it sends a toggle message to the content script on the active tab.
 * If the tab was opened before the extension was installed/reloaded, the
 * content script is not there yet, so it is injected on demand (removing any
 * stale panel host left by a previous extension instance first).
 */
'use strict';

async function mtInboxShowOrTogglePanel(tab) {
  if (!tab || !tab.id) return { ok: false, error: 'no-tab' };
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'MTINBOX_TOGGLE' });
    return { ok: true, injected: false };
  } catch (e) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: function () {
          var old = document.getElementById('mtinbox-host');
          if (old && old.parentNode) old.parentNode.removeChild(old);
        }
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['src/core.js', 'src/content.js']
      });
      await chrome.tabs.sendMessage(tab.id, { type: 'MTINBOX_TOGGLE' });
      return { ok: true, injected: true };
    } catch (e2) {
      return { ok: false, error: String((e2 && e2.message) || e2) };
    }
  }
}

chrome.action.onClicked.addListener(function (tab) {
  mtInboxShowOrTogglePanel(tab);
});

// The runner helper page (runner-wake.html) pings the worker only to wake it
// when Chrome has unloaded the service worker while the browser stays open.

async function mtInboxGraphBase() {
  try {
    const r = await chrome.storage.local.get(['mtinbox_graph_base_v1']);
    const b = r && typeof r.mtinbox_graph_base_v1 === 'string' ? r.mtinbox_graph_base_v1.trim().replace(/\/+$/, '') : '';
    return b || 'https://graph.facebook.com/v21.0';
  } catch (e) {
    return 'https://graph.facebook.com/v21.0';
  }
}

function mtInboxGraphErr(httpStatus, data) {
  const err = (data && data.error) || {};
  return {
    code: Number(err.code) || Number(httpStatus) || 0,
    subcode: Number(err.error_subcode) || 0,
    message: String(err.message || ('HTTP ' + httpStatus))
  };
}

async function mtInboxGraphFetch(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs || 30000);
  try {
    const res = await fetch(url, Object.assign({}, options || {}, { signal: ctrl.signal }));
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    const apiErr = data && data.error;
    if (!res.ok || apiErr) return { ok: false, error: mtInboxGraphErr(res.status, data) };
    return { ok: true, data: data || {} };
  } catch (e) {
    return { ok: false, error: { code: 0, subcode: 0, message: String((e && e.message) || e) } };
  } finally {
    clearTimeout(timer);
  }
}

async function mtInboxTokenCheck(msg) {
  const token = String((msg && msg.token) || '').trim();
  if (!token) return { ok: false, error: { code: 190, message: 'Thiếu token.' } };
  const base = await mtInboxGraphBase();
  const res = await mtInboxGraphFetch(base + '/me?fields=id,name', {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + token }
  }, 30000);
  if (!res.ok) return { ok: false, error: res.error };
  const d = res.data || {};
  return { ok: true, id: String(d.id || ''), name: String(d.name || '') };
}

async function mtInboxTokenPages(msg) {
  const token = String((msg && msg.token) || '').trim();
  if (!token) return { ok: false, error: { code: 190, message: 'Thiếu token.' } };
  const base = await mtInboxGraphBase();
  const acct = await mtInboxGraphFetch(base + '/me/accounts?fields=id,name,access_token&limit=100', {
    method: 'GET',
    headers: { 'Authorization': 'Bearer ' + token }
  }, 30000);
  if (acct.ok) {
    const arr = Array.isArray(acct.data && acct.data.data) ? acct.data.data : [];
    const pages = [];
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i] || {};
      const id = String(p.id || '').replace(/[^0-9]/g, '');
      if (!id) continue;
      pages.push({ id: id, name: String(p.name || ''), token: String(p.access_token || '') });
    }
    if (pages.length) return { ok: true, pages: pages };
  } else if (acct.error && (acct.error.code === 190 || acct.error.code === 102)) {
    return { ok: false, error: acct.error };
  }
  // A Page token cannot call /me/accounts: fall back to the token's own Page.
  const me = await mtInboxTokenCheck({ token: token });
  if (!me.ok) return { ok: false, error: me.error };
  const meId = String(me.id || '').replace(/[^0-9]/g, '');
  if (!meId) return { ok: true, pages: [] };
  return { ok: true, pages: [{ id: meId, name: String(me.name || ''), token: '' }] };
}

async function mtInboxTokenSend(msg) {
  msg = msg || {};
  const token = String(msg.token || '').trim();
  const pageId = String(msg.pageId || '').replace(/[^0-9]/g, '');
  const psid = String(msg.psid || '').replace(/[^0-9]/g, '');
  const text = msg.text == null ? '' : String(msg.text);
  const image = msg.image && msg.image.dataUrl ? msg.image : null;
  if (!token) return { ok: false, stage: 'send', error: { code: 190, message: 'Thiếu token.' } };
  if (!psid) return { ok: false, stage: 'send', error: { code: 100, message: 'Thiếu PSID.' } };
  const base = await mtInboxGraphBase();
  const target = pageId || 'me';
  let attachmentId = '';
  if (image) {
    try {
      const blobResp = await fetch(image.dataUrl);
      const blob = await blobResp.blob();
      const fd = new FormData();
      fd.append('filedata', blob, String(image.name || 'image.jpg'));
      const up = await mtInboxGraphFetch(base + '/' + target + '/message_attachments', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token },
        body: fd
      }, 60000);
      if (!up.ok) return { ok: false, stage: 'upload', error: up.error };
      attachmentId = String((up.data && up.data.attachment_id) || '');
      if (!attachmentId) return { ok: false, stage: 'upload', error: { code: 0, message: 'Upload ảnh không trả về attachment_id.' } };
    } catch (e) {
      return { ok: false, stage: 'upload', error: { code: 0, message: String((e && e.message) || e) } };
    }
  }
  const messageObj = {};
  if (text) messageObj.text = text;
  if (attachmentId) messageObj.attachment = { type: 'image', payload: { attachment_id: attachmentId } };
  if (!messageObj.text && !messageObj.attachment) {
    return { ok: false, stage: 'send', error: { code: 100, message: 'Tin rỗng.' } };
  }
  const body = new URLSearchParams();
  body.set('recipient', JSON.stringify({ id: psid }));
  body.set('messaging_type', 'UPDATE');
  body.set('message', JSON.stringify(messageObj));
  const sent = await mtInboxGraphFetch(base + '/' + target + '/messages', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: body.toString()
  }, 30000);
  if (!sent.ok) return { ok: false, stage: 'send', error: sent.error };
  const messageId = String((sent.data && sent.data.message_id) || '');
  if (!messageId) return { ok: false, stage: 'send', error: { code: 0, message: 'Facebook không trả về message_id.' } };
  return { ok: true, messageId: messageId, attachmentSent: !!attachmentId };
}

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !msg.type) return false;
  if (msg.type === 'MTINBOX_RUNNER_WAKE') {
    if (sendResponse) sendResponse({ ok: true });
    return false;
  }
  if (msg.type === 'MTINBOX_TOKEN_CHECK') {
    mtInboxTokenCheck(msg).then(function (r) { sendResponse(r); }, function (e) {
      sendResponse({ ok: false, error: { code: 0, message: String((e && e.message) || e) } });
    });
    return true;
  }
  if (msg.type === 'MTINBOX_TOKEN_PAGES') {
    mtInboxTokenPages(msg).then(function (r) { sendResponse(r); }, function (e) {
      sendResponse({ ok: false, error: { code: 0, message: String((e && e.message) || e) } });
    });
    return true;
  }
  if (msg.type === 'MTINBOX_TOKEN_SEND') {
    mtInboxTokenSend(msg).then(function (r) { sendResponse(r); }, function (e) {
      sendResponse({ ok: false, stage: 'send', error: { code: 0, message: String((e && e.message) || e) } });
    });
    return true;
  }
  return false;
});

// Helper used by the automated browser test to invoke the exact same code
// path as a toolbar icon click on the active tab.
globalThis.mtInboxActionClick = async function (tabId) {
  var tab = null;
  if (tabId != null) {
    try { tab = await chrome.tabs.get(tabId); } catch (e) { tab = null; }
  } else {
    var tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = tabs && tabs[0];
  }
  return mtInboxShowOrTogglePanel(tab);
};
