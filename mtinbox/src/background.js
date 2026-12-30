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
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (msg && msg.type === 'MTINBOX_RUNNER_WAKE') {
    if (sendResponse) sendResponse({ ok: true });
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
