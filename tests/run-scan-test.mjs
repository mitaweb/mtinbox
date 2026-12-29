// Real-extension browser test: loads the unpacked mtinbox MV3 extension into Chrome
// (with content-script matches extended to the local mock origin), opens a
// Meta Business Suite-style inbox mock, toggles the panel through the actual
// background service worker action handler, and tests ONLY customer scanning.
// No message is composed or sent in this test.
//
// Usage: node tests/run-scan-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'mtinbox');
const MOCK = path.join(__dirname, 'mock', 'scan.html');
// Edge is preferred on Windows because branded Chrome 159+ ignores
// --load-extension in headless automation; Edge/Chromium still loads the real unpacked MV3 extension.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('Chrome/Edge not found. Set CHROME_PATH.');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Mock Business Suite inbox server ---------------------------------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/avatar') {
    const n = Number(url.searchParams.get('n')) || 0;
    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#dbeafe"/><text x="40" y="52" font-family="Arial" font-size="34" font-weight="700" fill="#1d4ed8" text-anchor="middle">${n}</text></svg>`);
    return;
  }
  if (url.pathname === '/inbox') {
    fs.readFile(MOCK, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(data);
    });
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- Temporary copy of the real extension with localhost match added ---
const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const tempExt = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-ext-'));
const extDir = path.join(tempExt, 'mtinbox');
fs.cpSync(EXT, extDir, { recursive: true });
const manifestPath = path.join(extDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const LOCAL_MATCH = 'http://127.0.0.1/*';
manifest.host_permissions = Array.from(new Set([...(manifest.host_permissions || []), LOCAL_MATCH]));
manifest.content_scripts[0].matches = Array.from(new Set([...manifest.content_scripts[0].matches, LOCAL_MATCH]));
for (const war of manifest.web_accessible_resources || []) {
  war.matches = Array.from(new Set([...war.matches, LOCAL_MATCH]));
}
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

const port = 9700 + Math.floor(Math.random() * 250);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-scan-profile-'));
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--disable-background-networking',
  '--disable-sync',
  `--disable-extensions-except=${extDir}`,
  `--load-extension=${extDir}`,
  '--window-size=1280,900',
  'about:blank'
], { stdio: 'ignore' });

class CDP {
  constructor(url, label) {
    this.url = url;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
  }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = () => reject(new Error(this.label + ' ws error')); });
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(this.label + ': ' + JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails || {};
        this.exceptions.push((d.exception && d.exception.description) || d.text || 'exception');
      }
    };
    await this.send('Runtime.enable');
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async ev(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      throw new Error(this.label + ' eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\nExpr: ' + expression.slice(0, 260));
    }
    return r.result.value;
  }
  async waitFor(expression, timeout = 10000, label = '') {
    const start = Date.now();
    let lastErr = '';
    let lastVal;
    while (Date.now() - start < timeout) {
      try {
        const v = await this.ev(expression);
        lastVal = v;
        if (v) return v;
      } catch (e) { lastErr = e.message; }
      await sleep(140);
    }
    throw new Error('Timeout waiting for ' + (label || expression) + ' | last value: ' + JSON.stringify(lastVal) + (lastErr ? ' | last error: ' + lastErr : ''));
  }
  close() { try { if (this.ws && this.ws.readyState === 1) this.ws.close(); } catch (e) {} }
}

async function getTargets() {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      const worker = list.find((t) => t.type === 'service_worker' && /\/src\/background\.js/.test(t.url));
      if (page && page.webSocketDebuggerUrl && worker && worker.webSocketDebuggerUrl) return { page, worker, list };
    } catch (e) { /* Chrome not ready yet */ }
    await sleep(150);
  }
  throw new Error('Chrome DevTools targets (page + extension service worker) did not start');
}

let passed = 0;
function ok(name, extra) {
  passed += 1;
  console.log('  ok  ' + name + (extra ? '  (' + extra + ')' : ''));
}

let page = null;
let worker = null;
try {
  const targets = await getTargets();
  page = new CDP(targets.page.webSocketDebuggerUrl, 'page');
  worker = new CDP(targets.worker.webSocketDebuggerUrl, 'worker');
  await page.connect();
  await worker.connect();
  await page.send('Page.enable');

  const SR = `document.getElementById('mtinbox-host') && document.getElementById('mtinbox-host').shadowRoot`;
  const READY = `(() => { const sr = ${SR}; const p = sr && sr.querySelector('.mt-panel'); return !!(p && p.hidden === false); })()`;

  async function click(sel) {
    const done = await page.ev(`(() => { const sr = ${SR}; const el = sr && sr.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
    assert.equal(done, true, 'element to click not found: ' + sel);
  }

  // ---- 1. Real extension loads, panel stays hidden until toolbar icon click
  await page.send('Page.navigate', { url: `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1` });
  await page.waitFor(`location.href.includes('/inbox') && document.readyState === 'complete' && !!document.getElementById('mtinbox-host')`, 12000, 'real content script injected');
  const initialUi = await page.ev(`(() => { const h = document.getElementById('mtinbox-host'); const sr = h && h.shadowRoot; const p = sr && sr.querySelector('.mt-panel'); return { hidden: !!(p && p.hidden), launcher: !!(sr && sr.querySelector('.mt-launcher')), panel: !!p }; })()`);
  assert.deepEqual(initialUi, { hidden: true, launcher: false, panel: true });
  ok('Extension thật load trong trình duyệt; panel ẩn sẵn, không còn nút nổi');

  const extTabs = await worker.ev(`chrome.tabs.query({}).then(ts => ts.map(t => ({ id: t.id, url: t.url || '', active: !!t.active })))`);
  const inboxTab = extTabs.find((t) => t.url.includes('/inbox'));
  assert.ok(inboxTab, 'inbox tab not found from service worker: ' + JSON.stringify(extTabs));

  const toggleRes = await worker.ev(`mtInboxActionClick(${inboxTab.id})`);
  assert.equal(toggleRes.ok, true, 'background action handler failed: ' + JSON.stringify(toggleRes));
  assert.equal(toggleRes.injected, false, 'existing content script should be messaged directly');
  await page.waitFor(READY, 5000, 'panel opens from background action click');
  const openedState = await worker.ev(`chrome.storage.local.get('mtinbox_state_v1').then(r => { const s = r.mtinbox_state_v1 || {}; return { panelOpen: s.panelOpen, userToggledPanel: s.userToggledPanel }; })`);
  assert.deepEqual(openedState, { panelOpen: true, userToggledPanel: true });
  ok('Bấm icon extension (qua background service worker) mới mở panel');

  // ---- 2. Scan the lazy-loaded Business Suite-style list (no send tested)
  await click('button[data-tab="customers"]');
  await page.waitFor(`(() => { const sr = ${SR}; return !!sr.querySelector('#mt-scan-btn'); })()`, 5000, 'customers tab visible');
  assert.equal(await page.ev(`document.querySelectorAll('#thread-list a[href]').length`), 0, 'mock has no per-thread links');
  assert.equal(await page.ev(`document.querySelectorAll('#thread-list .thread[role="listitem"]').length`), 6, 'first lazy batch is 6 rows');

  await click('[data-action="scan-threads"]');
  await page.waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong') === 0; })()`, 30000, 'scan complete');
  await sleep(350);

  const state = await worker.ev(`chrome.storage.local.get('mtinbox_state_v1').then(r => r.mtinbox_state_v1)`);
  const expectedNames = ['Nguyễn Văn A', 'Trần Thị B', 'Lê Văn C', 'Phạm Văn D', 'Hoàng Thị E', 'Vũ Văn F', 'Đặng Thị G', 'Bùi Văn H', 'Ngô Thị I', 'Dương Văn K', 'Lý Thị L', 'Mai Văn M', 'Đỗ Thị N', 'Phan Văn O'];
  assert.equal(state.customers.length, 14);
  assert.deepEqual(state.customers.map((c) => c.name), expectedNames);
  assert.equal(state.customers.every((c) => c.status === 'pending'), true);
  assert.equal(state.customers.every((c) => c.url === ''), true, 'div rows have no thread URL');
  assert.equal(state.customers.every((c) => c.locator && c.locator.key), true, 'div rows stored with DOM locators');
  assert.equal(state.customers.every((c) => /^http:\/\/127\.0\.0\.1:\d+\/avatar\?n=(?:[1-9]|1[0-4])$/.test(c.avatar || '')), true, 'every scanned customer has its row avatar');
  ok('Quét đủ 14 khách từ danh sách Business Suite không link, tự cuộn lazy-load');

  const scanText = await page.ev(`(() => { const sr = ${SR}; return { status: sr.querySelector('#mt-scan-status').textContent, rows: sr.querySelectorAll('.mt-cust').length, imgs: sr.querySelectorAll('.mt-cust .mt-avatar-img').length, scrollTop: document.getElementById('thread-list').scrollTop }; })()`);
  assert.match(scanText.status, /thấy 14 hội thoại/);
  assert.match(scanText.status, /thêm mới 14 khách/);
  assert.equal(scanText.rows, 14);
  assert.equal(scanText.imgs, 14);
  assert.equal(scanText.scrollTop, 0, 'scan restores conversation list scroll position');
  await page.waitFor(`(() => { const sr = ${SR}; return [...sr.querySelectorAll('.mt-cust .mt-avatar-img')].some(img => img.complete && img.naturalWidth > 0); })()`, 6000, 'avatar image rendered in panel');
  ok('Panel hiển thị đủ 14 khách kèm ảnh đại diện, cuộn trả danh sách về vị trí cũ');

  // Re-scan must dedupe, not duplicate.
  await click('[data-action="scan-threads"]');
  await page.waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong: thấy 14 hội thoại, tất cả đã có') === 0; })()`, 30000, 're-scan dedupe');
  assert.equal(await worker.ev(`chrome.storage.local.get('mtinbox_state_v1').then(r => r.mtinbox_state_v1.customers.length)`), 14, 're-scan does not duplicate');
  ok('Quét lại không nhân đôi khách');

  // Opening a no-link customer clicks the matching row.
  await page.ev(`(() => { const sr = ${SR}; const row = [...sr.querySelectorAll('.mt-cust')].find(r => r.innerText.includes('Phạm Văn D')); row.querySelector('[data-action="open"]').click(); return true; })()`);
  await page.waitFor(`document.getElementById('thread-title').textContent === 'Phạm Văn D' && location.search.includes('thread=4')`, 8000, 'row open switches conversation');
  await click('button[data-tab="compose"]');
  await page.waitFor(`(() => { const sr = ${SR}; const i = sr.querySelector('#mt-live-name'); return i && i.value === 'Phạm Văn D'; })()`, 7000, 'live name updates after row open');
  assert.equal(await page.ev(`document.querySelector('#thread-list .thread.is-selected') && document.querySelector('#thread-list .thread.is-selected').dataset.thread`), '4');
  ok('Bấm mở khách không link sẽ bấm đúng dòng hội thoại tương ứng');

  // The real extension renders the batch box on the compose tab (not clicked here: this test never sends).
  const batchUi = await page.ev(`(() => { const sr = ${SR}; const box = sr.querySelector('#mt-batch-box'); const btn = sr.querySelector('#mt-batch-start'); return { box: !!box, label: btn ? btn.textContent : '', disabled: btn ? btn.disabled : null, delay: (sr.querySelector('#mt-batch-delay') || {}).value, max: (sr.querySelector('#mt-batch-max') || {}).value, status: (sr.querySelector('#mt-batch-status') || {}).textContent || '', stop: !!sr.querySelector('[data-action="batch-stop"]') }; })()`);
  assert.equal(batchUi.box, true);
  assert.equal(batchUi.label, 'Tự động gửi 14 khách');
  assert.equal(batchUi.disabled, false);
  assert.equal(batchUi.delay, '6');
  assert.equal(batchUi.max, '30');
  assert.match(batchUi.status, /Còn 14 khách chờ gửi có thể mở tự động/);
  assert.equal(batchUi.stop, false);
  ok('Extension thật hiện mục “Tự động gửi lần lượt” trong tab Soạn tin: nút “Tự động gửi 14 khách”, nghỉ 6 giây, tối đa 30 khách/lượt');

  // Toggle the panel closed and open again through the action handler.
  const closeRes = await worker.ev(`mtInboxActionClick(${inboxTab.id})`);
  assert.equal(closeRes.ok, true);
  await page.waitFor(`(() => { const sr = ${SR}; const p = sr && sr.querySelector('.mt-panel'); return !!(p && p.hidden); })()`, 5000, 'second action click hides panel');
  const openRes = await worker.ev(`mtInboxActionClick(${inboxTab.id})`);
  assert.equal(openRes.ok, true);
  await page.waitFor(READY, 5000, 'third action click shows panel again');
  ok('Bấm icon extension lần nữa để ẩn/mở lại panel');

  assert.deepEqual(page.exceptions, [], 'page exceptions: ' + page.exceptions.join(' | '));
  assert.deepEqual(worker.exceptions, [], 'worker exceptions: ' + worker.exceptions.join(' | '));

  console.log('\n' + passed + ' real-extension scan checks passed');
} finally {
  try { if (page) page.close(); } catch (e) {}
  try { if (worker) worker.close(); } catch (e) {}
  try { chrome.kill(); } catch (e) {}
  server.close();
  await sleep(500);
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(tempExt, { recursive: true, force: true }); } catch (e) {}
}
