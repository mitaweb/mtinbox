/*
 * mtinbox - tiny helper page opened by runner/mtinbox-runner.mjs only to wake
 * the MV3 background service worker when Chrome has put it to sleep.
 * It does not open the panel or change any state by itself.
 */
'use strict';

try {
  chrome.runtime.sendMessage({ type: 'MTINBOX_RUNNER_WAKE' }, function () {
    // Reading lastError just prevents "Unchecked runtime.lastError" noise.
    void chrome.runtime.lastError;
  });
} catch (e) {}
