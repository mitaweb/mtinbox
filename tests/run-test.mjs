// End-to-end test of the real content scripts on a mock Messenger inbox, driven through headless Chrome + CDP.
// Usage: node tests/run-test.mjs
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
const MOCK = path.join(__dirname, 'mock', 'inbox.html');
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME) {
  console.error('Chrome/Edge not found. Set CHROME_PATH.');
  process.exit(2);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json'
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/avatar') {
    const n = Number(url.searchParams.get('n')) || 0;
    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="#dbeafe"/><text x="32" y="42" font-family="Arial" font-size="28" font-weight="700" fill="#1d4ed8" text-anchor="middle">${n}</text></svg>`);
    return;
  }
  let file = null;
  if (url.pathname === '/inbox') {
    file = MOCK;
  } else if (url.pathname.startsWith('/mtinbox/')) {
    const rel = decodeURIComponent(url.pathname.slice('/mtinbox/'.length));
    file = path.resolve(EXT, rel);
    if (!file.startsWith(EXT)) { res.writeHead(403); res.end(); return; }
  }
  if (!file) { res.writeHead(404); res.end('not found'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(data);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const port = 9400 + Math.floor(Math.random() * 300);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-test-'));
const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-dl-'));
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${userDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--window-size=1280,860',
  'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getTarget() {
  const start = Date.now();
  while (Date.now() - start < 15000) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page;
    } catch (e) { /* not up yet */ }
    await sleep(150);
  }
  throw new Error('Chrome DevTools endpoint did not start');
}

let ws;
let nextId = 1;
const pending = new Map();
let passed = 0;

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function ev(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) {
    throw new Error('Eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\nExpr: ' + expression.slice(0, 240));
  }
  return r.result.value;
}

async function waitFor(expression, timeout = 9000, label = '') {
  const start = Date.now();
  let lastErr = '';
  let lastVal;
  while (Date.now() - start < timeout) {
    try {
      const v = await ev(expression);
      lastVal = v;
      if (v) return v;
    } catch (e) {
      lastErr = e.message;
    }
    await sleep(140);
  }
  let debug = '';
  try {
    debug = await ev(`JSON.stringify({ href: location.href, live: (${LIVE_NAME}), head: (document.querySelector('#mtinbox-host') && document.querySelector('#mtinbox-host').shadowRoot ? document.querySelector('#mtinbox-host').shadowRoot.querySelector('.mt-live')?.textContent : null), title: document.title })`);
  } catch (e) {}
  throw new Error('Timeout waiting for ' + (label || expression) + ' | last value: ' + JSON.stringify(lastVal) + (lastErr ? ' | last error: ' + lastErr : '') + (debug ? ' | debug: ' + debug : ''));
}

const SR = `document.getElementById('mtinbox-host') && document.getElementById('mtinbox-host').shadowRoot`;
const READY = `(() => { const sr = ${SR}; const p = sr && sr.querySelector('.mt-panel'); return !!(p && !p.hidden); })()`;

async function click(sel) {
  const ok = await ev(`(() => { const sr = ${SR}; const el = sr.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  assert.equal(ok, true, 'element to click not found: ' + sel);
}
async function clickAction(action, id) {
  const sel = id ? `[data-action="${action}"][data-id="${id}"]` : `[data-action="${action}"]`;
  await click(sel);
}
async function setValue(sel, val) {
  const ok = await ev(`(() => { const sr = ${SR}; const el = sr.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.focus(); el.value = ${JSON.stringify(val)}; el.dispatchEvent(new Event('input', { bubbles: true, composed: true })); return true; })()`);
  assert.equal(ok, true, 'input not found: ' + sel);
}
async function importBackupText(text, filename) {
  return ev(`((text, filename) => { const sr = ${SR}; const input = sr.querySelector('#mt-import-file'); if (!input) return 'no input'; const dt = new DataTransfer(); dt.items.add(new File([text], filename || 'backup.json', { type: 'application/json' })); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true, composed: true })); return 'ok'; })(${JSON.stringify(text)}, ${JSON.stringify(filename || 'backup.json')})`);
}

// Put freshly generated files into a hidden <input type=file> inside the panel, like a user picking them.
async function pickFiles(selector, files) {
  return ev(`(async () => {
  const sr = ${SR};
  const input = sr.querySelector(${JSON.stringify(selector)});
  if (!input) return 'missing input';
  const dt = new DataTransfer();
  for (const f of ${JSON.stringify(files)}) {
    if (f.type && f.type.indexOf('image/') === 0) {
      const cv = document.createElement('canvas'); cv.width = 120; cv.height = 80;
      const ctx = cv.getContext('2d'); ctx.fillStyle = f.color || '#2563eb'; ctx.fillRect(0, 0, 120, 80);
      ctx.fillStyle = '#ffffff'; ctx.font = 'bold 16px Arial'; ctx.fillText('MT', 46, 46);
      const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
      dt.items.add(new File([blob], f.name, { type: f.type }));
    } else {
      dt.items.add(new File([f.text || ''], f.name, { type: f.type || 'application/octet-stream' }));
    }
  }
  const count = dt.files.length;
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
  return count;
})()`);
}

function clearDownloads() {
  for (const n of fs.readdirSync(dlDir)) {
    try { fs.rmSync(path.join(dlDir, n), { force: true }); } catch (e) {}
  }
}

async function waitForDownload(re, timeout = 9000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const names = fs.readdirSync(dlDir).filter((n) => re.test(n) && !/\.crdownload$/i.test(n));
    if (names.length) {
      const p = path.join(dlDir, names.sort().pop());
      const s1 = fs.statSync(p).size;
      await sleep(200);
      const s2 = fs.existsSync(p) ? fs.statSync(p).size : -1;
      if (s1 > 0 && s1 === s2) return { path: p, name: path.basename(p), text: fs.readFileSync(p, 'utf8') };
    }
    await sleep(140);
  }
  throw new Error('Download not found: ' + re + ' (dir: ' + JSON.stringify(fs.readdirSync(dlDir)) + ')');
}

const STORAGE = `JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage') || '{}').mtinbox_state_v1`;
const OUT_MSGS = `[...document.querySelectorAll('#log .msg.out')].map(e => e.textContent)`;
const COMPOSER_TEXT = `document.getElementById('composer').innerText`;
const LIVE_NAME = `(() => { const sr = ${SR}; const el = sr && sr.querySelector('#mt-live-name'); return el ? el.value : null; })()`;

function ok(name, extra) {
  passed += 1;
  console.log('  ok  ' + name + (extra ? '  (' + extra + ')' : ''));
}

try {
  const target = await getTarget();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('ws error')); });
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  };
  await send('Page.enable');
  await send('Runtime.enable');
  try {
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, eventsEnabled: false });
  } catch (e) {
    console.warn('  (Browser.setDownloadBehavior unavailable: ' + e.message + ')');
  }

  const urlA = `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1`;
  const urlB = `${base}/inbox?name=${encodeURIComponent('Trần Thị B')}&thread=2`;
  const urlC = `${base}/inbox?name=${encodeURIComponent('Lê Văn C')}&thread=3`;

  // ---- 1. Open page A -------------------------------------------------
  await send('Page.navigate', { url: urlA });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready on page A');
  assert.equal(await ev(`(() => { const sr = ${SR}; const p = sr && sr.querySelector('.mt-panel'); return !!(p && p.hidden); })()`), true, 'panel must stay hidden until extension icon is clicked');
  assert.equal(await ev(`(() => { const sr = ${SR}; return !sr.querySelector('.mt-launcher'); })()`), true, 'no floating launcher button');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready after extension toggle on page A');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'detect live name A');
  ok('panel stays hidden until extension toggle, then detects open chat name', 'Nguyễn Văn A');

  const headText = await ev(`(() => { const sr = ${SR}; return sr.querySelector('.mt-head').innerText.replace(/\\s+/g, ' '); })()`);
  assert.match(headText, /mtinbox/);
  assert.match(headText, /Đang mở: Nguyễn Văn A/);
  ok('header shows brand and live conversation');

  // ---- 2. Add customers ----------------------------------------------
  await click('button[data-tab="customers"]');
  const list = [`Nguyễn Văn A | ${urlA} | khách quen`, `Trần Thị B | ${urlB}`].join('\n');
  await setValue('#mt-bulk-input', list);
  await clickAction('add-bulk');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 2; })()`, 4000, 'two customers added');
  await sleep(300);
  const saved1 = await ev(STORAGE);
  assert.equal(saved1.customers.length, 2);
  assert.equal(saved1.customers[0].name, 'Nguyễn Văn A');
  assert.equal(saved1.customers[0].note, 'khách quen');
  assert.equal(saved1.customers[1].url, urlB);
  assert.equal(saved1.activeId, saved1.customers[0].id);
  ok('bulk add parses name/url/note, dedupes and persists');

  // adding the same list again must not duplicate
  await setValue('#mt-bulk-input', list);
  await clickAction('add-bulk');
  await sleep(250);
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length; })()`), 2);
  ok('duplicate lines are ignored');

  // ---- 3. Compose & fill + send on page A ----------------------------
  await click('button[data-tab="compose"]');
  const tpl = 'Chào {full_name}, ưu đãi tháng này!';
  await setValue('#mt-template', tpl);
  const preview = await ev(`(() => { const sr = ${SR}; return sr.querySelector('#mt-preview').textContent; })()`);
  assert.equal(preview, 'Chào Nguyễn Văn A, ưu đãi tháng này!');
  ok('preview personalizes {full_name}');

  const targetBox = await ev(`(() => { const sr = ${SR}; return sr.querySelector('#mt-target-box').innerText.replace(/\\s+/g, ' '); })()`);
  assert.match(targetBox, /Khách đang chọn: Nguyễn Văn A/);
  ok('active customer shown without mismatch warning');

  await clickAction('fill-send');
  // The auto-next navigation happens after sending, so wait for the next page to load with B.
  await waitFor(`location.search.includes('thread=2') && document.readyState === 'complete' && !!document.getElementById('mtinbox-host')`, 12000, 'auto-open next customer B');
  await waitFor(READY, 6000, 'panel ready on page B');
  await waitFor(`${LIVE_NAME} === 'Trần Thị B'`, 5000, 'detect live name B');
  const saved2 = await ev(STORAGE);
  assert.equal(saved2.customers[0].status, 'sent');
  assert.ok(saved2.customers[0].sentAt > 0);
  assert.equal(saved2.customers[1].status, 'pending');
  assert.equal(saved2.activeId, saved2.customers[1].id);
  assert.equal(await ev(`document.title`), 'Inbox - Trần Thị B');
  ok('Điền & gửi sends once via page UI, marks A sent, auto-opens B', 'navigation to thread=2');

  // ---- 4. Template + panel persist across navigation; send B ---------
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelector('#mt-template').value; })()`), tpl);
  ok('template persisted across navigation');
  const targetBoxB = await ev(`(() => { const sr = ${SR}; return sr.querySelector('#mt-target-box').innerText.replace(/\\s+/g, ' '); })()`);
  assert.match(targetBoxB, /Khách đang chọn: Trần Thị B/);

  await clickAction('fill-send');
  await waitFor(`document.querySelectorAll('#log .msg.out').length === 1 && document.querySelector('#log .msg.out').textContent === 'Chào Trần Thị B, ưu đãi tháng này!'`, 6000, 'message B sent');
  await waitFor(`(() => { const s = ${STORAGE}; return s && s.customers[1].status === 'sent'; })()`, 4000, 'B marked sent');
  await sleep(400);
  const saved3 = await ev(STORAGE);
  assert.equal(saved3.customers[0].status, 'sent');
  assert.equal(saved3.customers[1].status, 'sent');
  assert.ok(decodeURIComponent(await ev('location.search')).includes('thread=2'), 'should stay on B when no pending customer is left');
  ok('B sent, no further navigation when queue is finished');

  // ---- 5. Add C, open via list, fill only, human presses Enter --------
  await click('button[data-tab="customers"]');
  await setValue('#mt-bulk-input', `Lê Văn C | ${urlC} | khách mới`);
  await clickAction('add-bulk');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 3; })()`, 4000, 'third customer added');
  await sleep(300);
  const cId = await ev(`(() => { const s = ${STORAGE}; return s.customers[2].id; })()`);
  await ev(`(() => { const sr = ${SR}; const rows = [...sr.querySelectorAll('.mt-cust')]; const row = rows.find(r => r.innerText.includes('Lê Văn C')); row.querySelector('[data-action="open"]').click(); return true; })()`);
  await waitFor(`location.search.includes('thread=3') && document.readyState === 'complete' && !!document.getElementById('mtinbox-host')`, 8000, 'open C thread');
  await waitFor(READY, 6000, 'panel ready on page C');
  await waitFor(`${LIVE_NAME} === 'Lê Văn C'`, 5000, 'detect live name C');

  await click('button[data-tab="compose"]');
  await clickAction('fill');
  await waitFor(`document.getElementById('composer').innerText.includes('Chào Lê Văn C, ưu đãi tháng này!')`, 4000, 'composer filled for C');
  assert.equal(await ev(`document.querySelectorAll('#log .msg.out').length`), 0, 'fill-only must not send');
  assert.equal(await ev(`(() => { const s = ${STORAGE}; return s.customers[2].status; })()`), 'pending');
  ok('Chỉ điền vào ô chat fills without sending');

  // Human presses Enter in the page's own composer (after fill verification settles).
  await sleep(350);
  await ev(`(() => { const c = document.getElementById('composer'); c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })); })()`);
  await waitFor(`document.querySelectorAll('#log .msg.out').length === 1`, 3000, 'human Enter sends message');
  await waitFor(`(() => { const s = ${STORAGE}; return s && s.customers.find(c => c.id === ${JSON.stringify(cId)}).status === 'sent'; })()`, 5000, 'C auto-marked sent');
  ok('send is auto-detected after the human presses Enter');

  // ---- 6. Results tab -------------------------------------------------
  await click('button[data-tab="results"]');
  const stats = await ev(`(() => { const sr = ${SR}; return [...sr.querySelectorAll('.mt-stat b')].map(b => b.textContent); })()`);
  assert.deepEqual(stats, ['3', '0', '0', '0']);
  const barWidth = await ev(`(() => { const sr = ${SR}; return sr.querySelector('.mt-progress-bar').style.width; })()`);
  assert.equal(barWidth, '100%');
  ok('results tab shows 3 sent / 0 remaining / 100%');

  // ---- 7. Scan lazy-loaded conversation list --------------------------
  await click('button[data-tab="customers"]');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 3 && !!sr.querySelector('#mt-scan-btn'); })()`, 4000, 'customers tab with scan button');
  assert.equal(await ev(`document.querySelectorAll('#thread-list .thread').length`), 6, 'mock inbox lazy-loads 6 rows first');
  await clickAction('scan-threads');
  await waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong') === 0; })()`, 20000, 'scan conversation list complete');
  await sleep(350);
  const afterScan = await ev(`(() => { const s = ${STORAGE}; return { count: s.customers.length, names: s.customers.map(c => c.name), statuses: s.customers.map(c => c.status), urls: s.customers.map(c => c.url), avatars: s.customers.map(c => c.avatar) }; })()`);
  assert.equal(afterScan.count, 12);
  assert.equal(new Set(afterScan.names).size, 12);
  assert.ok(afterScan.names.includes('Phạm Văn D'));
  assert.ok(afterScan.names.includes('Mai Văn M'));
  assert.equal(afterScan.statuses.slice(0, 3).every((s) => s === 'sent'), true);
  assert.equal(afterScan.statuses.slice(3).every((s) => s === 'pending'), true);
  assert.equal(afterScan.urls.slice(3).every((u) => /^http:\/\/127\.0\.0\.1:\d+\/inbox\?name=.+&thread=(?:[4-9]|1[0-2])$/.test(u)), true);
  assert.equal(afterScan.avatars.every((a) => /^http:\/\/127\.0\.0\.1:\d+\/avatar\?n=\d+$/.test(a)), true);
  const scanStatus = await ev(`(() => { const sr = ${SR}; return sr.querySelector('#mt-scan-status').textContent; })()`);
  assert.match(scanStatus, /thấy 12 hội thoại/);
  assert.match(scanStatus, /thêm mới 9 khách/);
  assert.match(scanStatus, /bỏ qua 3 khách đã có/);
  assert.equal(await ev(`document.getElementById('thread-list').scrollTop`), 0, 'scan restores list scroll position');
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length; })()`), 12);
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust .mt-avatar-img').length; })()`), 12);
  await waitFor(`(() => { const sr = ${SR}; const img = sr.querySelector('.mt-cust .mt-avatar-img'); return !!img && img.complete && img.naturalWidth > 0; })()`, 5000, 'scanned avatar loads in panel');
  ok('Quét hội thoại auto-scrolls lazy list, adds 9 new customers, captures avatars, dedupes and keeps old statuses');

  // ---- 8. Meta Business Suite style rows (no per-thread <a href>) -----
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage')`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready on business inbox');
  assert.equal(await ev(`(() => { const sr = ${SR}; const p = sr && sr.querySelector('.mt-panel'); return !!(p && p.hidden); })()`), true, 'business inbox panel starts hidden');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready after extension toggle on business inbox');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'detect live name on business inbox');
  assert.equal(await ev(`[...document.querySelectorAll('#thread-list a[href]')].filter((a) => a.getAttribute('href') !== '#').length`), 0, 'business mock has no thread links (only hash action buttons)');
  assert.equal(await ev(`document.querySelectorAll('#thread-list a[href="#"]').length`), 12, 'business mock rows carry hash action buttons like the real inbox');
  assert.equal(await ev(`document.querySelectorAll('#thread-list .thread[role="listitem"]').length`), 6, 'business mock lazy-loads 6 div rows');

  await click('button[data-tab="customers"]');
  await waitFor(`(() => { const sr = ${SR}; return !!sr.querySelector('#mt-scan-btn'); })()`, 4000, 'customers tab on business inbox');
  await clickAction('scan-threads');
  await waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong') === 0; })()`, 25000, 'scan business rows complete');
  await sleep(350);
  const biz = await ev(`(() => { const s = ${STORAGE}; return { count: s.customers.length, names: s.customers.map(c => c.name), urls: s.customers.map(c => c.url), avatars: s.customers.map(c => c.avatar), locators: s.customers.map(c => c.locator && c.locator.key) }; })()`);
  assert.equal(biz.count, 12);
  assert.equal(new Set(biz.names).size, 12);
  assert.ok(biz.names.includes('Phạm Văn D'));
  assert.ok(biz.names.includes('Mai Văn M'));
  assert.equal(biz.urls.every((u) => u === ''), true, 'div rows have no thread URL');
  assert.equal(biz.locators.every(Boolean), true, 'div rows stored with DOM locators');
  assert.equal(biz.avatars.every((a) => /^http:\/\/127\.0\.0\.1:\d+\/avatar\?n=\d+$/.test(a)), true);
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust .mt-avatar-img').length; })()`), 12);
  await waitFor(`(() => { const sr = ${SR}; const img = sr.querySelector('.mt-cust .mt-avatar-img'); return !!img && img.complete && img.naturalWidth > 0; })()`, 5000, 'business avatar loads in panel');
  assert.equal(await ev(`document.getElementById('thread-list').scrollTop`), 0, 'business scan restores scroll position');
  ok('Quét hội thoại reads Business Suite-style div rows without links, grabs 12 avatars and auto-scrolls');

  // Re-scanning the same loaded rows must not duplicate locator-based customers.
  await clickAction('scan-threads');
  await waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong: thấy 12 hội thoại, tất cả đã có') === 0; })()`, 25000, 'business re-scan dedupe');
  assert.equal(await ev(`(() => { const s = ${STORAGE}; return s.customers.length; })()`), 12, 're-scan does not duplicate rows without links');
  ok('Quét lại danh sách không link không bị nhân đôi');

  // Opening a customer without URL clicks its row in the conversation list.
  await ev(`(() => { const sr = ${SR}; const rows = [...sr.querySelectorAll('.mt-cust')]; const row = rows.find(r => r.innerText.includes('Phạm Văn D')); row.querySelector('[data-action="open"]').click(); return true; })()`);
  await waitFor(`document.querySelector('#thread-title').textContent === 'Phạm Văn D' && location.search.includes('thread=4')`, 6000, 'row open switches conversation');
  await click('button[data-tab="compose"]');
  await waitFor(`${LIVE_NAME} === 'Phạm Văn D'`, 6000, 'live name after row open');
  assert.equal(await ev(`document.querySelector('#thread-list .thread.is-selected') && document.querySelector('#thread-list .thread.is-selected').dataset.thread`), '4');
  ok('Mở khách không có link bằng cách bấm đúng dòng trong danh sách hội thoại');

  // ---- 9. Export / import full backup (.json) -------------------------
  const backupRe = /^mtinbox-du-lieu-\d{4}-\d{2}-\d{2}\.json$/;
  const bizState = await ev(`(() => { const s = ${STORAGE}; return { template: s.template, customers: s.customers.map(c => ({ name: c.name, avatar: c.avatar, locator: c.locator, status: c.status, url: c.url })) }; })()`);
  assert.equal(bizState.customers.length, 12);
  await click('button[data-tab="customers"]');
  await waitFor(`(() => { const sr = ${SR}; const b = sr.querySelector('[data-action="export-file"]'); return !!(b && /Xuất file/.test(b.textContent)); })()`, 3000, 'export-file button on customers tab');
  clearDownloads();
  await clickAction('export-file');
  const dl1 = await waitForDownload(backupRe);
  const backup1 = JSON.parse(dl1.text);
  assert.equal(backup1.app, 'mtinbox');
  assert.equal(backup1.format, 'mtinbox-backup');
  assert.equal(backup1.template, bizState.template);
  assert.equal(backup1.customers.length, 12);
  assert.deepEqual(backup1.customers.map((c) => c.name), bizState.customers.map((c) => c.name));
  assert.equal(backup1.customers.every((c, i) => c.locator && c.locator.key === bizState.customers[i].locator.key), true, 'backup keeps locator key');
  assert.equal(backup1.customers.every((c) => c.locator && /^mockcid\d+$/.test(c.locator.contactId || '')), true, 'backup keeps locator contactId');
  assert.equal(backup1.customers.every((c) => c.locator && c.locator.y > 0), true, 'backup keeps row position y');
  assert.equal(backup1.customers.every((c, i) => c.avatar === bizState.customers[i].avatar), true, 'backup keeps avatars');
  assert.equal(await ev(`(() => { const sr = ${SR}; return (sr.querySelector('#mt-io-status')?.textContent || ''); })()`).then((t) => t.includes('12 khách')), true, 'export status line shown in panel');
  ok('Xuất file (.json) tải về đủ 12 khách kèm vị trí dòng đã quét (locator key, contactId, y), ảnh đại diện và mẫu tin');

  // Fresh profile: import the file back.
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage')`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready after storage reset');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready after storage reset');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name after storage reset');
  await click('button[data-tab="customers"]');
  await waitFor(`(() => { const sr = ${SR}; return !!sr.querySelector('#mt-import-file') && sr.querySelectorAll('.mt-cust').length === 0; })()`, 4000, 'empty customer list with import input');
  assert.equal(await importBackupText(dl1.text, dl1.name), 'ok');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 12 && (sr.querySelector('#mt-io-status')?.textContent || '').includes('thêm mới 12 khách'); })()`, 5000, 'import restores 12 customers');
  await sleep(350);
  const restored = await ev(`(() => { const s = ${STORAGE}; return { template: s.template, customers: s.customers.map(c => ({ name: c.name, avatar: c.avatar, locator: c.locator, status: c.status, url: c.url })) }; })()`);
  assert.equal(restored.customers.length, 12);
  assert.deepEqual(restored.customers, bizState.customers);
  assert.equal(restored.template, bizState.template);
  ok('Nhập file (.json) vào danh sách trống khôi phục đúng 12 khách kèm vị trí dòng, ảnh đại diện và trạng thái');

  // Local progress (sent) must survive re-importing an older file, and no duplicates.
  const firstRowId = await ev(`(() => { const sr = ${SR}; const row = sr.querySelector('.mt-cust[data-id]'); row.querySelector('[data-action="cycle-status"]').click(); return row.dataset.id; })()`);
  await waitFor(`(() => { const s = ${STORAGE}; return s && s.customers[0].status === 'sent'; })()`, 3000, 'first customer marked sent via status cycle');
  assert.equal(await importBackupText(dl1.text, dl1.name), 'ok');
  await waitFor(`(() => { const sr = ${SR}; return (sr.querySelector('#mt-io-status')?.textContent || '').includes('cập nhật 0 khách'); })()`, 4000, 'second import keeps progress');
  await sleep(350);
  const merged = await ev(`(() => { const s = ${STORAGE}; return { count: s.customers.length, first: s.customers[0].status, firstId: s.customers[0].id }; })()`);
  assert.equal(merged.count, 12);
  assert.equal(merged.first, 'sent');
  assert.equal(merged.firstId, firstRowId);
  ok('Nhập lại file cũ không nhân đôi khách và không ghi đè trạng thái “đã gửi” đang có');

  // Importing a file with an extra customer adds it with its status; a bad file is rejected.
  const extended = JSON.parse(dl1.text);
  extended.customers.push({ id: 'imp-new-1', name: 'Khách Nhập Thêm', url: '', note: 'từ file', avatar: '', locator: { key: 'Khách Nhập Thêm|10:30', name: 'Khách Nhập Thêm', date: '10:30', occurrence: 1, y: 640, contactId: 'mock999' }, status: 'sent', sentAt: 1700000000000, updatedAt: 1700000000000 });
  assert.equal(await importBackupText(JSON.stringify(extended), 'mo-rong.json'), 'ok');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 13 && (sr.querySelector('#mt-io-status')?.textContent || '').includes('thêm mới 1 khách'); })()`, 5000, 'import adds one new customer');
  await sleep(350);
  const ext = await ev(`(() => { const s = ${STORAGE}; const c = s.customers.find(x => x.id === 'imp-new-1'); return { count: s.customers.length, c: c ? { name: c.name, status: c.status, sentAt: c.sentAt, note: c.note, locator: c.locator } : null, first: s.customers[0].status }; })()`);
  assert.equal(ext.count, 13);
  assert.equal(ext.c.name, 'Khách Nhập Thêm');
  assert.equal(ext.c.status, 'sent');
  assert.equal(ext.c.sentAt, 1700000000000);
  assert.equal(ext.c.note, 'từ file');
  assert.equal(ext.c.locator.contactId, 'mock999');
  assert.equal(ext.first, 'sent');
  assert.equal(await importBackupText('{"khong-phai":"mtinbox"}', 'sai.json'), 'ok');
  await waitFor(`(() => { const sr = ${SR}; return (sr.querySelector('#mt-io-status')?.textContent || '').includes('Không nhập được'); })()`, 4000, 'bad file rejected with message');
  await sleep(250);
  assert.equal(await ev(`(() => JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage')).mtinbox_state_v1.customers.length)()`), 13);
  ok('Nhập file có khách mới thì thêm đúng khách đó kèm trạng thái; file sai bị từ chối và giữ nguyên danh sách');

  // ---- 10. Image attachments: choose / paste / remove / validate / fill / send ----
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage'); sessionStorage.removeItem('__mtinboxSentLog');`);
  await send('Page.navigate', { url: `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&upload=700` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for image test');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for image test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for image test');

  await click('button[data-tab="customers"]');
  await setValue('#mt-bulk-input', [`Nguyễn Văn A | ${urlA}`, `Trần Thị B | ${urlB}`].join('\n'));
  await clickAction('add-bulk');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 2; })()`, 4000, 'two customers for image test');
  await sleep(250);

  await click('button[data-tab="compose"]');
  const attachUi = await ev(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-pick-image'); const q = btn && btn.getBoundingClientRect(); const box = sr.querySelector('#mt-attach-box'); const panel = sr.querySelector('.mt-panel'); return { btn: btn ? btn.textContent.trim() : '', w: q ? Math.round(q.width) : 0, h: q ? Math.round(q.height) : 0, empty: (box && box.innerText) || '', label: (panel && panel.innerText || '').includes('Chèn hình ảnh') }; })()`);
  assert.equal(attachUi.btn, '+ Chèn ảnh');
  assert.ok(attachUi.w > 60 && attachUi.h > 20, 'attach button must be visibly sized');
  assert.match(attachUi.empty, /Chưa chèn ảnh nào/);
  assert.equal(attachUi.label, true);
  ok('Tab Soạn tin có mục “Chèn hình ảnh” với nút “+ Chèn ảnh” nhìn thấy được');

  const tplImg = 'Chào {full_name}, tham khảo ảnh nha!';
  await setValue('#mt-template', tplImg);
  assert.equal(await pickFiles('#mt-image-input', [{ name: 'uu-dai.png', type: 'image/png', color: '#dc2626' }, { name: 'bang-gia.png', type: 'image/png', color: '#2563eb' }]), 2);
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 2 && sr.querySelectorAll('.mt-attach-thumb').length === 2; })()`, 5000, 'two picked images shown');
  await waitFor(`(() => { const sr = ${SR}; const im = [...sr.querySelectorAll('.mt-attach-thumb')]; return im.length === 2 && im.every(i => i.complete && i.naturalWidth > 0); })()`, 5000, 'attachment thumbnails render');
  await waitFor(`(() => { const s = JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage') || '{}').mtinbox_attachments_v1; return Array.isArray(s) && s.length === 2; })()`, 4000, 'attachments persisted');
  const attStored = await ev(`JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage')).mtinbox_attachments_v1.map(a => ({ name: a.name, prefix: a.dataUrl.slice(0, 22), size: a.size }))`);
  assert.deepEqual(attStored.map((a) => a.name), ['uu-dai.png', 'bang-gia.png']);
  assert.equal(attStored.every((a) => a.prefix === 'data:image/png;base64,' && a.size > 0), true);
  ok('Chọn 2 ảnh từ máy: hiện thumbnail trong panel và lưu lại để không mất khi chuyển trang');

  // Paste an image straight into the panel (Ctrl+V).
  const pasted = await ev(`(async () => {
    const sr = ${SR};
    const cv = document.createElement('canvas'); cv.width = 120; cv.height = 80; const ctx = cv.getContext('2d'); ctx.fillStyle = '#16a34a'; ctx.fillRect(0, 0, 120, 80);
    const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'paste-them.png', { type: 'image/png' }));
    const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
    sr.querySelector('#mt-template').dispatchEvent(ev);
    return { files: ev.clipboardData ? ev.clipboardData.files.length : -1, prevented: ev.defaultPrevented };
  })()`);
  assert.deepEqual(pasted, { files: 1, prevented: true });
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 3; })()`, 5000, 'pasted image added');
  ok('Dán ảnh (Ctrl+V) ngay trong panel cũng chèn được ảnh');

  // Remove the pasted one.
  await ev(`(() => { const sr = ${SR}; const item = [...sr.querySelectorAll('.mt-attach-item')].find(i => i.title === 'paste-them.png'); item.querySelector('[data-action="remove-image"]').click(); return true; })()`);
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 3000, 'remove one image');
  assert.deepEqual(await ev(`JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage')).mtinbox_attachments_v1.map(a => a.name)`), ['uu-dai.png', 'bang-gia.png']);

  // Non-image file is rejected with a warning.
  assert.equal(await pickFiles('#mt-image-input', [{ name: 'ghi-chu.txt', type: 'text/plain', text: 'hello' }]), 1);
  await sleep(350);
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length; })()`), 2);
  assert.match(await ev(`(() => { const sr = ${SR}; return sr.querySelector('.mt-toast').textContent; })()`), /Không chèn được ảnh/);
  ok('Bỏ ảnh khỏi tin và từ chối file không phải ảnh (có cảnh báo, không thêm vào)');

  // Fill only on A: images are attached first, upload finishes, text is filled, nothing is sent.
  await clickAction('fill');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelector('#mt-event').textContent.includes('Đã điền tin và 2 ảnh cho Nguyễn Văn A') && document.querySelectorAll('#attach-strip [role="listitem"][data-state="ready"]').length === 2 && document.getElementById('composer').innerText.includes('Chào Nguyễn Văn A, tham khảo ảnh nha!'); })()`, 12000, 'fill-with-images completes');
  assert.equal(await ev(`window.__mtinboxSentLog.length`), 0, 'fill-only must not send');
  assert.equal(await ev(`(() => { const s = ${STORAGE}; return s.customers[0].status; })()`), 'pending');
  assert.equal(await ev(`document.getElementById('send-btn').getAttribute('aria-disabled')`), 'false');
  ok('“Chỉ điền vào ô chat”: đính 2 ảnh vào ô chat, chờ ảnh tải xong rồi mới điền chữ; không tự gửi');

  // Human presses Enter on A -> mock sends text + 2 images, A is marked sent, next customer B auto-opens.
  await sleep(300);
  await ev(`(() => { const c = document.getElementById('composer'); c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true })); })()`);
  await waitFor(`window.__mtinboxSentLog.length === 1`, 3000, 'human Enter sends message with images');
  const logA = await ev(`window.__mtinboxSentLog[0]`);
  assert.equal(logA.text, 'Chào Nguyễn Văn A, tham khảo ảnh nha!');
  assert.deepEqual(logA.attachments, ['uu-dai.png', 'bang-gia.png']);
  assert.equal(await ev(`document.querySelectorAll('#log .msg.out .msg-attach').length`), 2, 'two images appear in the sent bubble');
  await waitFor(`location.search.includes('thread=2') && document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && !!document.getElementById('mtinbox-host').shadowRoot?.querySelector('.mt-panel:not([hidden])')`, 12000, 'auto-open next customer B after sending A');
  await waitFor(`${LIVE_NAME} === 'Trần Thị B'`, 6000, 'live name B after image send');
  await waitFor(`(() => { const s = ${STORAGE}; return s && s.customers[0].status === 'sent' && s.activeId === s.customers[1].id; })()`, 4000, 'A marked sent and B active');
  ok('Người dùng bấm Enter: tin + 2 ảnh được gửi trong trang, A tự đánh dấu đã gửi và tự mở khách B');

  // On B the attachments + template survived navigation. Có ảnh: vẫn có nút
  // "Điền & gửi" — extension đính ảnh, chờ ảnh tải xong, điền chữ rồi bấm Gửi
  // ĐÚNG MỘT LẦN; ghi chú trong panel nói rõ điều kiện an toàn.
  await waitFor(`document.querySelectorAll('#attach-strip [role="listitem"]').length === 0`, 3000, 'composer on B is fresh');
  await click('button[data-tab="compose"]');
  await waitFor(`(() => { const sr = ${SR}; const t = sr.querySelector('#mt-template'); return sr.querySelectorAll('.mt-attach-item').length === 2 && t && t.value === ${JSON.stringify(tplImg)}; })()`, 5000, 'attachments and template persisted on B');
  const imgButtons = await ev(`(() => { const sr = ${SR}; const fs = sr.querySelector('[data-action="fill-send"]'); const f = sr.querySelector('[data-action="fill"]'); const box = sr.querySelector('#mt-attach-box'); return { fillSend: fs ? fs.textContent.trim() : '', fillLabel: f ? f.textContent.trim() : '', note: (box && box.innerText) || '' }; })()`);
  assert.equal(imgButtons.fillSend, 'Điền & gửi');
  assert.equal(imgButtons.fillLabel, 'Chỉ điền vào ô chat');
  assert.match(imgButtons.note, /chờ ảnh tải xong và đủ số ảnh/i);
  assert.match(imgButtons.note, /Thiếu ảnh hoặc ảnh chưa xong em không gửi/i);
  const t0 = Date.now();
  await clickAction('fill-send');
  await waitFor(`window.__mtinboxSentLog.length === 2`, 15000, 'fill-send on B with images');
  const elapsedSend = Date.now() - t0;
  const logB = await ev(`window.__mtinboxSentLog[1]`);
  assert.equal(logB.text, 'Chào Trần Thị B, tham khảo ảnh nha!');
  assert.deepEqual(logB.attachments, ['uu-dai.png', 'bang-gia.png']);
  assert.ok(elapsedSend >= 500, 'must wait for the page upload before sending (took ' + elapsedSend + 'ms)');
  await waitFor(`(() => { const s = ${STORAGE}; return s && s.customers[1].status === 'sent'; })()`, 4000, 'B marked sent');
  await sleep(900);
  assert.equal(await ev(`window.__mtinboxSentLog.length`), 2, 'send button clicked exactly once (no duplicate send)');
  assert.equal(await ev(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length; })()`), 2, 'images stay attached for the next customer');
  ok('“Điền & gửi” với ảnh: đợi ảnh tải xong mới điền chữ rồi bấm Gửi đúng một lần, gửi đủ tin + 2 ảnh, tự đánh dấu B đã gửi (không gửi trùng)', Math.round(elapsedSend) + 'ms');

  // Image-only message (template empty): sends just the images with one Send click.
  await setValue('#mt-template', '');
  await clickAction('fill-send');
  await waitFor(`window.__mtinboxSentLog.length === 3`, 15000, 'image-only send on B');
  const logImgOnly = await ev(`window.__mtinboxSentLog[2]`);
  assert.equal(logImgOnly.text, '');
  assert.deepEqual(logImgOnly.attachments, ['uu-dai.png', 'bang-gia.png']);
  assert.equal(logImgOnly.thread, '2');
  await waitFor(`(() => { const sr = ${SR}; return /Đã gửi cho Trần Thị B/.test(sr.querySelector('#mt-event').textContent); })()`, 4000, 'image-only send confirmed');
  await sleep(900);
  assert.equal(await ev(`window.__mtinboxSentLog.length`), 3, 'image-only send must happen exactly once');
  ok('Để trống nội dung chữ vẫn gửi được chỉ với ảnh đính kèm (bấm Gửi một lần, tự đánh dấu đã gửi, không gửi trùng)');

  // Backup with attachments: export -> clear images -> import restores them.
  clearDownloads();
  await click('button[data-tab="customers"]');
  await clickAction('export-file');
  const dl2 = await waitForDownload(backupRe);
  const backup2 = JSON.parse(dl2.text);
  assert.equal(backup2.customers.length, 2);
  assert.equal(backup2.customers.every((c) => c.status === 'sent'), true);
  assert.deepEqual(backup2.attachments.map((a) => a.name), ['uu-dai.png', 'bang-gia.png']);
  assert.equal(backup2.attachments.every((a) => /^data:image\/png;base64,/.test(a.dataUrl)), true);
  await click('button[data-tab="compose"]');
  await clickAction('clear-images');
  await waitFor(`(() => { const sr = ${SR}; const s = JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage') || '{}').mtinbox_attachments_v1; return sr.querySelectorAll('.mt-attach-item').length === 0 && Array.isArray(s) && s.length === 0; })()`, 4000, 'clear all images');
  await click('button[data-tab="customers"]');
  assert.equal(await importBackupText(dl2.text, dl2.name), 'ok');
  await waitFor(`(() => { const sr = ${SR}; return (sr.querySelector('#mt-io-status')?.textContent || '').includes('khôi phục 2 ảnh đính kèm'); })()`, 5000, 'import restores attachments');
  await click('button[data-tab="compose"]');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 4000, 'restored attachments visible');
  ok('File .json giữ cả ảnh đính kèm: bỏ hết ảnh rồi nhập lại file là có lại 2 ảnh');

  // Limit: only 5 images can be attached; picking more adds up to 5, then the picker warns.
  assert.equal(await pickFiles('#mt-image-input', [{ name: 'a1.png', type: 'image/png', color: '#111111' }, { name: 'a2.png', type: 'image/png', color: '#222222' }, { name: 'a3.png', type: 'image/png', color: '#333333' }, { name: 'a4.png', type: 'image/png', color: '#444444' }]), 4);
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 5; })()`, 5000, 'capped at five images');
  assert.equal(await ev(`JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage')).mtinbox_attachments_v1.length`), 5);
  await clickAction('pick-image');
  await sleep(200);
  assert.match(await ev(`(() => { const sr = ${SR}; return sr.querySelector('.mt-toast').textContent; })()`), /Đã đủ 5 ảnh/);
  ok('Giới hạn tối đa 5 ảnh: chọn thừa thì chỉ nhận tới 5 và nút “+ Chèn ảnh” báo đã đủ');

  // Partial attach (trang chỉ nhận 1 trong 2 ảnh): extension phải báo thiếu ảnh,
  // điền chữ nhưng KHÔNG báo thành công và KHÔNG gửi.
  await clickAction('clear-images');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 0; })()`, 4000, 'cleared images before partial test');
  assert.equal(await pickFiles('#mt-image-input', [{ name: 'uu-dai.png', type: 'image/png', color: '#dc2626' }, { name: 'bang-gia.png', type: 'image/png', color: '#2563eb' }]), 2);
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 5000, 'two images before partial test');
  await setValue('#mt-template', 'Chào {full_name}, kèm ảnh nhé!');
  await sleep(350); // đợi debounce 100ms của saveState ghi xong trước khi rời trang
  await send('Page.navigate', { url: `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&upload=400&maxattach=1` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for partial-attach test');
  const partialOpen = await ev(`(() => { const h = document.getElementById('mtinbox-host'); const p = h && h.shadowRoot && h.shadowRoot.querySelector('.mt-panel'); return !!(p && !p.hasAttribute('hidden')); })()`);
  if (!partialOpen) await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for partial-attach test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for partial-attach test');
  await click('button[data-tab="compose"]');
  await waitFor(`(() => { const sr = ${SR}; const t = sr.querySelector('#mt-template'); return t && t.value === 'Chào {full_name}, kèm ảnh nhé!' && sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 5000, 'template and images ready for partial test');
  await clickAction('fill-send');
  await waitFor(`(() => { const sr = ${SR}; return /Chỉ thấy 1\\/2 ảnh/.test(sr.querySelector('#mt-event').textContent); })()`, 12000, 'partial attach warning');
  const partial = await ev(`(() => { const sr = ${SR}; return { ev: sr.querySelector('#mt-event').textContent, toast: (sr.querySelector('.mt-toast') || {}).textContent || '', text: document.getElementById('composer').innerText, ready: document.querySelectorAll('#attach-strip [role="listitem"][data-state="ready"]').length, sent: window.__mtinboxSentLog.length }; })()`);
  assert.match(partial.ev, /Chỉ thấy 1\/2 ảnh trong ô chat/);
  assert.match(partial.ev, /chèn bù ảnh còn thiếu/);
  assert.equal(partial.text.includes('Chào Nguyễn Văn A, kèm ảnh nhé!'), true, 'text still filled so the user can add the missing image');
  assert.equal(partial.ready, 1);
  assert.equal(partial.sent, 3, 'partial attach must not send');
  assert.match(partial.toast, /Chỉ đính kèm được 1\/2 ảnh/);
  await sleep(500);
  assert.equal(await ev(`window.__mtinboxSentLog.length`), 3, 'still nothing sent');
  ok('Trang chỉ nhận 1/2 ảnh: báo “Chỉ thấy 1/2 ảnh”, điền chữ, không báo thành công và không tự gửi');

  // Ảnh tải quá lâu (mock upload=12000ms > chờ tối đa ~9s): extension điền chữ,
  // báo "Ảnh có thể chưa tải xong" và KHÔNG bấm Gửi.
  await send('Page.navigate', { url: `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&upload=12000` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for slow-upload test');
  const slowOpen = await ev(`(() => { const h = document.getElementById('mtinbox-host'); const p = h && h.shadowRoot && h.shadowRoot.querySelector('.mt-panel'); return !!(p && !p.hasAttribute('hidden')); })()`);
  if (!slowOpen) await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for slow-upload test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for slow-upload test');
  await click('button[data-tab="compose"]');
  await waitFor(`(() => { const sr = ${SR}; const t = sr.querySelector('#mt-template'); return t && t.value === 'Chào {full_name}, kèm ảnh nhé!' && sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 5000, 'template and images ready for slow-upload test');
  await clickAction('fill-send');
  await waitFor(`(() => { const sr = ${SR}; return /Ảnh có thể chưa tải xong/.test(sr.querySelector('#mt-event').textContent); })()`, 25000, 'slow upload warning');
  const slow = await ev(`(() => { const sr = ${SR}; return { ev: sr.querySelector('#mt-event').textContent, toast: (sr.querySelector('.mt-toast') || {}).textContent || '', text: document.getElementById('composer').innerText, uploading: document.querySelectorAll('#attach-strip [role="listitem"][data-state="uploading"]').length, sent: window.__mtinboxSentLog.length }; })()`);
  assert.match(slow.ev, /Ảnh có thể chưa tải xong/);
  assert.match(slow.ev, /KHÔNG tự gửi/);
  assert.match(slow.ev, /tự bấm Gửi trong Facebook/);
  assert.equal(slow.text.includes('Chào Nguyễn Văn A, kèm ảnh nhé!'), true, 'text still filled while images are still uploading');
  assert.equal(slow.uploading, 2);
  assert.equal(slow.sent, 3, 'slow upload must not send');
  assert.match(slow.toast, /Ảnh đang tải chậm — em không tự gửi/);
  ok('Ảnh tải quá lâu (quá ~9 giây): điền chữ, báo “Ảnh có thể chưa tải xong”, KHÔNG tự bấm Gửi');

  // ---- 11. Tự động gửi lần lượt (batch) trên giao diện Business Suite ----
  // Dòng hội thoại không có link (chỉ có locator): một lần bấm "Tự động gửi"
  // phải tự mở từng khách, đính 2 ảnh, chờ ảnh tải xong, điền chữ theo tên
  // từng khách, bấm Gửi đúng 1 lần/khách, xác nhận, đánh dấu đã gửi, nghỉ rồi
  // tự sang khách kế tiếp.
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage'); sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&upload=500` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for batch test');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for batch test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for batch test');
  await click('button[data-tab="customers"]');
  await clickAction('scan-threads');
  await waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong: thấy 12 hội thoại') === 0; })()`, 30000, 'batch test scan 12 threads');
  await sleep(300);

  await click('button[data-tab="compose"]');
  await setValue('#mt-template', 'Chào {full_name}, tự động nhé!');
  assert.equal(await pickFiles('#mt-image-input', [{ name: 'uu-dai.png', type: 'image/png', color: '#dc2626' }, { name: 'bang-gia.png', type: 'image/png', color: '#2563eb' }]), 2);
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 5000, 'two images for batch test');
  await setValue('#mt-batch-delay', '3');
  await setValue('#mt-batch-max', '3');
  await sleep(300);
  const batchUi0 = await ev(`(() => { const sr = ${SR}; return { start: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', stop: !!sr.querySelector('[data-action="batch-stop"]'), status: (sr.querySelector('#mt-batch-status') || {}).textContent || '', delay: sr.querySelector('#mt-batch-delay').value, max: sr.querySelector('#mt-batch-max').value }; })()`);
  assert.equal(batchUi0.start, 'Tự động gửi 3 khách');
  assert.equal(batchUi0.stop, false);
  assert.equal(batchUi0.delay, '3');
  assert.equal(batchUi0.max, '3');
  assert.match(batchUi0.status, /Còn 12 khách chờ gửi/);
  assert.match(batchUi0.status, /Lượt này gửi tối đa 3 khách/);
  ok('Tab Soạn tin có mục “Tự động gửi lần lượt”: đặt được thời gian nghỉ & số khách tối đa mỗi lượt, nút hiện đúng “Tự động gửi 3 khách”');

  await ev(`window.confirm = () => true;`);
  const tBatch = Date.now();
  await clickAction('batch-start');
  await waitFor(`(() => { const sr = ${SR}; const stop = sr.querySelector('[data-action="batch-stop"]'); return !!stop && sr.querySelector('#mt-event').textContent.includes('đang mở hội thoại của Nguyễn Văn A'); })()`, 5000, 'batch started with stop button');
  const batchLocked = await ev(`(() => { const sr = ${SR}; return { templateDisabled: sr.querySelector('#mt-template').disabled, delayDisabled: sr.querySelector('#mt-batch-delay').disabled, fillDisabled: sr.querySelector('[data-action="fill-send"]').disabled, stopDisabled: sr.querySelector('[data-action="batch-stop"]').disabled }; })()`);
  assert.deepEqual(batchLocked, { templateDisabled: true, delayDisabled: true, fillDisabled: true, stopDisabled: false });
  await waitFor(`(() => { const sr = ${SR}; return window.__mtinboxSentLog.length === 3 && !sr.querySelector('[data-action="batch-stop"]'); })()`, 45000, 'batch auto-sent 3 customers with images');
  const elapsedBatch = Date.now() - tBatch;
  const batchLog = await ev(`window.__mtinboxSentLog.map(x => ({ text: x.text, att: x.attachments, thread: x.thread }))`);
  assert.deepEqual(batchLog, [
    { text: 'Chào Nguyễn Văn A, tự động nhé!', att: ['uu-dai.png', 'bang-gia.png'], thread: '1' },
    { text: 'Chào Trần Thị B, tự động nhé!', att: ['uu-dai.png', 'bang-gia.png'], thread: '2' },
    { text: 'Chào Lê Văn C, tự động nhé!', att: ['uu-dai.png', 'bang-gia.png'], thread: '3' }
  ]);
  assert.ok(elapsedBatch >= 8000, 'batch must wait for each upload and the 3s pauses (took ' + elapsedBatch + 'ms)');
  await waitFor(`(() => { const sr = ${SR}; return /Đã gửi tự động xong 3 khách/.test(sr.querySelector('#mt-event').textContent); })()`, 5000, 'batch done message');
  const batchState = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { statuses: s.customers.map(c => c.status), stop: !!sr.querySelector('[data-action="batch-stop"]'), start: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', templateDisabled: sr.querySelector('#mt-template').disabled, live: sr.querySelector('#mt-live-name').value, title: document.getElementById('thread-title').textContent, composer: document.getElementById('composer').innerText.trim(), sentClicks: window.__mtinboxSendClicks, enterKeys: window.__mtinboxEnterKeys, session: sessionStorage.getItem('mtinbox_batch_v1') }; })()`);
  assert.equal(batchState.statuses.slice(0, 4).join(','), 'sent,sent,sent,pending');
  assert.equal(batchState.statuses.filter((x) => x === 'sent').length, 3);
  assert.equal(batchState.stop, false);
  assert.equal(batchState.start, 'Tự động gửi 3 khách');
  assert.equal(batchState.templateDisabled, false);
  assert.equal(batchState.live, 'Lê Văn C');
  assert.equal(batchState.title, 'Lê Văn C');
  assert.equal(batchState.composer, '');
  assert.equal(batchState.sentClicks, 3, 'exactly one Send click per customer');
  assert.equal(batchState.enterKeys, 0, 'no Enter fallback');
  assert.equal(batchState.session, null);
  ok('“Tự động gửi” với ảnh (dòng Business Suite không link): tự mở đúng 3 khách liên tiếp, đính 2 ảnh, chờ ảnh tải xong, điền tên từng khách, bấm Gửi đúng 1 lần/khách, nghỉ giữa tin, đánh dấu đã gửi rồi tự dừng', Math.round(elapsedBatch) + 'ms');

  // ---- 12. Bấm "Dừng tự động" giữa lúc nghỉ → không gửi tiếp khách kế ----
  await setValue('#mt-batch-delay', '10');
  await setValue('#mt-batch-max', '2');
  await sleep(300);
  await clickAction('batch-start');
  await waitFor(`window.__mtinboxSentLog.length === 4`, 20000, 'second batch run sends Phạm Văn D');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelector('#mt-event').textContent.includes('rồi tự mở Hoàng Thị E'); })()`, 5000, 'pause countdown before Hoàng Thị E');
  const tStop = Date.now();
  await clickAction('batch-stop');
  await waitFor(`(() => { const sr = ${SR}; return /Đã dừng tự động gửi/.test(sr.querySelector('#mt-event').textContent) && !sr.querySelector('[data-action="batch-stop"]'); })()`, 5000, 'batch stop during pause');
  const stopElapsed = Date.now() - tStop;
  assert.ok(stopElapsed < 2500, 'Stop during the pause must take effect quickly (took ' + stopElapsed + 'ms)');
  await sleep(4500);
  assert.equal(await ev(`window.__mtinboxSentLog.length`), 4, 'stopped batch must not send the next customer');
  const stopState = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { statuses: s.customers.map(c => c.status), ev: sr.querySelector('#mt-event').textContent, start: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', newBtn: !!sr.querySelector('[data-action="batch-new"]'), status: (sr.querySelector('#mt-batch-status') || {}).textContent || '', cp: s.batchCheckpoint, session: sessionStorage.getItem('mtinbox_batch_v1') }; })()`);
  assert.equal(stopState.statuses[3], 'sent');
  assert.equal(stopState.statuses[4], 'pending');
  assert.equal(stopState.statuses[5], 'pending');
  assert.match(stopState.ev, /Đã dừng tự động gửi.*Đã gửi 1 khách/);
  assert.match(stopState.ev, /Còn 1 khách của lượt đã được lưu/);
  assert.equal(stopState.start, 'Tiếp tục gửi 1 khách');
  assert.equal(stopState.newBtn, true);
  assert.match(stopState.status, /Lượt trước đã gửi 1\/2 khách, còn 1 khách/);
  assert.ok(stopState.cp && Array.isArray(stopState.cp.pendingIds) && stopState.cp.pendingIds.length === 1, 'saved batch checkpoint has the remaining customer');
  assert.equal(stopState.session, null);
  ok('Bấm “Dừng tự động” giữa lúc nghỉ: dừng ngay, không gửi tiếp khách kế, lưu tiến độ còn 1 khách và hiện “Tiếp tục gửi 1 khách”', Math.round(stopElapsed) + 'ms');

  // ---- 13. Chốt chống gửi nhầm: tiêu đề hội thoại không đổi sang khách kế ----
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage'); sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&wrongtitle=1` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for wrong-thread test');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for wrong-thread test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for wrong-thread test');
  await click('button[data-tab="customers"]');
  await clickAction('scan-threads');
  await waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong: thấy 12 hội thoại') === 0; })()`, 30000, 'wrong-thread scan 12 threads');
  await sleep(300);
  await click('button[data-tab="compose"]');
  await setValue('#mt-template', 'Chào {full_name}, kiểm tra nhầm nhé!');
  await setValue('#mt-batch-delay', '3');
  await setValue('#mt-batch-max', '3');
  await sleep(300);
  await ev(`window.confirm = () => true;`);
  await clickAction('batch-start');
  await waitFor(`(() => { const sr = ${SR}; return /Không xác nhận được đang mở đúng hội thoại của Trần Thị B/.test(sr.querySelector('#mt-event').textContent) && !sr.querySelector('[data-action="batch-stop"]'); })()`, 40000, 'wrong-thread guard stops batch');
  const wrong = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { sentLog: window.__mtinboxSentLog.map(x => x.text), statuses: s.customers.map(c => c.status), ev: sr.querySelector('#mt-event').textContent, sendClicks: window.__mtinboxSendClicks, enterKeys: window.__mtinboxEnterKeys, title: document.getElementById('thread-title').textContent, live: sr.querySelector('#mt-live-name').value }; })()`);
  assert.deepEqual(wrong.sentLog, ['Chào Nguyễn Văn A, kiểm tra nhầm nhé!']);
  assert.equal(wrong.statuses[0], 'sent');
  assert.equal(wrong.statuses[1], 'pending');
  assert.equal(wrong.statuses[2], 'pending');
  assert.match(wrong.ev, /tránh gửi nhầm/);
  assert.match(wrong.ev, /Đã gửi 1\/3 khách/);
  assert.equal(wrong.sendClicks, 1);
  assert.equal(wrong.enterKeys, 0);
  assert.equal(wrong.title, 'Nguyễn Văn A');
  assert.equal(wrong.live, 'Nguyễn Văn A');
  ok('Chốt chống gửi nhầm: hàng đợi mở Trần Thị B nhưng tiêu đề vẫn là Nguyễn Văn A → tự dừng, KHÔNG gửi cho B, chỉ A đã gửi');

  // ---- 14. Batch với ảnh bị thiếu (trang chỉ nhận 1/2 ảnh) → dừng, không gửi ----
  await ev(`sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&upload=400&maxattach=1` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for batch partial-attach test');
  await waitFor(READY, 6000, 'panel ready for batch partial-attach test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for batch partial-attach test');
  await click('button[data-tab="compose"]');
  await waitFor(`(() => { const sr = ${SR}; const t = sr.querySelector('#mt-template'); return !!(t && t.value === 'Chào {full_name}, kiểm tra nhầm nhé!'); })()`, 5000, 'template kept for batch partial-attach test');
  assert.equal(await pickFiles('#mt-image-input', [{ name: 'uu-dai.png', type: 'image/png', color: '#dc2626' }, { name: 'bang-gia.png', type: 'image/png', color: '#2563eb' }]), 2);
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-attach-item').length === 2; })()`, 5000, 'two images for batch partial-attach test');
  await setValue('#mt-batch-delay', '3');
  await setValue('#mt-batch-max', '3');
  await sleep(300);
  await ev(`window.confirm = () => true;`);
  await clickAction('batch-start');
  await waitFor(`(() => { const sr = ${SR}; return /Chỉ thấy 1\\/2 ảnh trong ô chat của Trần Thị B/.test(sr.querySelector('#mt-event').textContent) && !sr.querySelector('[data-action="batch-stop"]'); })()`, 15000, 'batch partial-attach stops');
  await sleep(500);
  const partialBatch = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { ev: sr.querySelector('#mt-event').textContent, statuses: s.customers.map(c => c.status), ready: document.querySelectorAll('#attach-strip [role="listitem"][data-state="ready"]').length, text: document.getElementById('composer').innerText.trim(), sentLog: window.__mtinboxSentLog.length, clicks: window.__mtinboxSendClicks }; })()`);
  assert.match(partialBatch.ev, /Chỉ thấy 1\/2 ảnh trong ô chat của Trần Thị B/);
  assert.match(partialBatch.ev, /KHÔNG gửi/);
  assert.match(partialBatch.ev, /Đã gửi 1\/3 khách/);
  assert.match(partialBatch.ev, /Còn 2 khách của lượt đã được lưu/);
  assert.equal(partialBatch.statuses[0], 'sent');
  assert.equal(partialBatch.statuses[1], 'pending');
  assert.equal(partialBatch.ready, 1, 'only 1 of 2 images attached');
  assert.equal(partialBatch.text, '', 'text is not filled when the images are incomplete');
  assert.equal(partialBatch.sentLog, 0);
  assert.equal(partialBatch.clicks, 0, 'no Send click when images are incomplete');
  ok('Tự động gửi với ảnh bị thiếu (trang chỉ nhận 1/2 ảnh): báo “Chỉ thấy 1/2 ảnh…”, KHÔNG điền chữ, KHÔNG bấm Gửi và tự dừng');

  // ---- 15. Đã bấm Gửi nhưng trang không phản hồi → không bấm lần hai, không Enter ----
  await ev(`sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&sendmode=noop` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for batch unconfirmed test');
  await waitFor(READY, 6000, 'panel ready for batch unconfirmed test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for batch unconfirmed test');
  await click('button[data-tab="compose"]');
  await waitFor(`(() => { const sr = ${SR}; const t = sr.querySelector('#mt-template'); return !!(t && t.value === 'Chào {full_name}, kiểm tra nhầm nhé!' && sr.querySelectorAll('.mt-attach-item').length === 2); })()`, 5000, 'template and images kept for batch unconfirmed test');
  await setValue('#mt-batch-max', '1');
  await sleep(300);
  await ev(`window.confirm = () => true;`);
  // Start a fresh run (ignore the saved remainder from the previous test) so max=1 applies.
  await waitFor(`!!(${SR}).querySelector('[data-action="batch-new"]')`, 3000, 'new-batch button while a checkpoint is saved');
  await clickAction('batch-new');
  await waitFor(`(() => { const sr = ${SR}; return /chưa xác nhận được tin đã đi/.test(sr.querySelector('#mt-event').textContent) && !sr.querySelector('[data-action="batch-stop"]'); })()`, 30000, 'unconfirmed batch send stops');
  await sleep(900);
  const unconf = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { ev: sr.querySelector('#mt-event').textContent, statuses: s.customers.map(c => c.status), clicks: window.__mtinboxSendClicks, enterKeys: window.__mtinboxEnterKeys, sentLog: window.__mtinboxSentLog.length, text: document.getElementById('composer').innerText.trim(), ready: document.querySelectorAll('#attach-strip [role="listitem"][data-state="ready"]').length, start: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', cp: s.batchCheckpoint }; })()`);
  assert.match(unconf.ev, /Em đã bấm Gửi cho Trần Thị B nhưng chưa xác nhận được tin đã đi/);
  assert.match(unconf.ev, /KHÔNG bấm lần hai để tránh gửi trùng/);
  assert.match(unconf.ev, /đánh dấu “Lỗi”/);
  assert.match(unconf.ev, /Đã gửi 0\/1 khách/);
  assert.equal(unconf.statuses[0], 'sent');
  assert.equal(unconf.statuses[1], 'error', 'unconfirmed send is marked Lỗi so Continue never auto-sends it again');
  assert.equal(unconf.clicks, 1, 'Send button clicked exactly once');
  assert.equal(unconf.enterKeys, 0, 'never falls back to Enter');
  assert.equal(unconf.sentLog, 0);
  assert.ok(unconf.text.includes('Chào Trần Thị B, kiểm tra nhầm nhé!'), 'draft stays in the composer for the human to inspect');
  assert.equal(unconf.ready, 2);
  assert.equal(unconf.cp, null, 'no checkpoint remains for an unconfirmed send');
  assert.equal(unconf.start, 'Tự động gửi 1 khách');
  ok('Đã bấm Gửi nhưng trang không phản hồi: chỉ bấm Gửi đúng 1 lần, không bấm Enter, không bấm lần hai, đánh dấu “Lỗi” để không tự gửi lại và tự dừng');

  // ---- 16. Khách có link hội thoại: gửi A → tự chuyển trang sang B → tự gửi tiếp B ----
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage'); sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: urlA });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for URL-batch test');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for URL-batch test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for URL-batch test');
  await click('button[data-tab="customers"]');
  await setValue('#mt-bulk-input', [`Nguyễn Văn A | ${urlA}`, `Trần Thị B | ${urlB}`].join('\n'));
  await clickAction('add-bulk');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 2; })()`, 4000, 'two URL customers for URL-batch test');
  await click('button[data-tab="compose"]');
  await setValue('#mt-template', 'Chào {full_name}, link nhé!');
  await setValue('#mt-batch-delay', '3');
  await setValue('#mt-batch-max', '2');
  await sleep(400);
  await ev(`window.confirm = () => true;`);
  await clickAction('batch-start');
  await waitFor(`location.search.includes('thread=2') && /Đã gửi tự động xong 2 khách/.test((document.getElementById('mtinbox-host').shadowRoot.querySelector('#mt-event') || {}).textContent || '')`, 30000, 'URL batch finishes on thread 2');
  const urlBatch = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { href: location.href, log: window.__mtinboxSentLog.map(x => ({ text: x.text, thread: x.thread })), statuses: s.customers.map(c => c.status), ev: sr.querySelector('#mt-event').textContent, composer: document.getElementById('composer').innerText.trim(), session: sessionStorage.getItem('mtinbox_batch_v1'), stop: !!sr.querySelector('[data-action="batch-stop"]'), clicks: window.__mtinboxSendClicks, enterKeys: window.__mtinboxEnterKeys }; })()`);
  assert.equal(urlBatch.href, urlB);
  assert.deepEqual(urlBatch.log, [
    { text: 'Chào Nguyễn Văn A, link nhé!', thread: '1' },
    { text: 'Chào Trần Thị B, link nhé!', thread: '2' }
  ]);
  assert.deepEqual(urlBatch.statuses, ['sent', 'sent']);
  assert.match(urlBatch.ev, /Đã gửi tự động xong 2 khách/);
  assert.equal(urlBatch.composer, '');
  assert.equal(urlBatch.session, null);
  assert.equal(urlBatch.stop, false);
  assert.equal(urlBatch.clicks, 1, 'on page B only B was sent with one click');
  assert.equal(urlBatch.enterKeys, 0);
  ok('Khách có link hội thoại: tự gửi A, tự chuyển trang sang hội thoại B rồi tự gửi tiếp B sau khi trang tải lại (không bấm thêm, không gửi trùng)');

  // ---- 17. Tải lại trang giữa lúc tự động gửi → lượt gửi bị hủy, KHÔNG tự chạy tiếp ----
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage'); sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: `${base}/inbox?ui=business&name=${encodeURIComponent('Nguyễn Văn A')}&thread=1&upload=300` });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for reload-cancel test');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for reload-cancel test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for reload-cancel test');
  await click('button[data-tab="customers"]');
  await clickAction('scan-threads');
  await waitFor(`(() => { const sr = ${SR}; const btn = sr.querySelector('#mt-scan-btn'); const st = sr.querySelector('#mt-scan-status'); return btn && !btn.disabled && st && st.textContent.indexOf('Đã quét xong: thấy 12 hội thoại') === 0; })()`, 30000, 'reload-cancel scan 12 threads');
  await sleep(300);
  await click('button[data-tab="compose"]');
  await setValue('#mt-template', 'Chào {full_name}, thử tải lại nhé!');
  await setValue('#mt-batch-delay', '10');
  await setValue('#mt-batch-max', '3');
  await sleep(400);
  await ev(`window.confirm = () => true;`);
  await clickAction('batch-start');
  await waitFor(`(() => { const sr = ${SR}; return window.__mtinboxSentLog.length === 1 && sr.querySelector('#mt-event').textContent.includes('rồi tự mở Trần Thị B'); })()`, 20000, 'first customer sent, waiting before the second');
  await ev(`window.__mtinboxReloadMarker = 1;`);
  await send('Page.reload', {});
  await waitFor(`document.readyState === 'complete' && !window.__mtinboxReloadMarker && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready after reload mid-batch');
  await waitFor(READY, 6000, 'panel ready after reload mid-batch');
  await sleep(600);
  const reloadState = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { statuses: s.customers.slice(0, 4).map(c => c.status), ev: sr.querySelector('#mt-event').textContent, stop: !!sr.querySelector('[data-action="batch-stop"]'), start: !!(sr.querySelector('[data-action="batch-start"]') || {}).disabled === false, startLabel: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', status: (sr.querySelector('#mt-batch-status') || {}).textContent || '', cp: s.batchCheckpoint, templateDisabled: sr.querySelector('#mt-template').disabled, session: sessionStorage.getItem('mtinbox_batch_v1'), clicks: window.__mtinboxSendClicks, enterKeys: window.__mtinboxEnterKeys, log: window.__mtinboxSentLog.length }; })()`);
  assert.equal(reloadState.statuses.join(','), 'sent,pending,pending,pending');
  assert.match(reloadState.ev, /Lượt tự động gửi trước đã bị dừng/);
  assert.match(reloadState.ev, /Chờ gửi/);
  assert.match(reloadState.ev, /Tiến độ đã được lưu: còn 2 khách/);
  assert.equal(reloadState.stop, false);
  assert.equal(reloadState.start, true);
  assert.equal(reloadState.startLabel, 'Tiếp tục gửi 2 khách');
  assert.match(reloadState.status, /Lượt trước đã gửi 1\/3 khách, còn 2 khách/);
  assert.ok(reloadState.cp && reloadState.cp.pendingIds.length === 2, 'checkpoint survives the manual reload');
  assert.equal(reloadState.templateDisabled, false);
  assert.equal(reloadState.session, null);
  assert.equal(reloadState.clicks, 0);
  assert.equal(reloadState.enterKeys, 0);
  await sleep(4000);
  assert.equal(await ev(`window.__mtinboxSentLog.length`), 1, 'no extra send after a manual reload');
  assert.equal(await ev(`JSON.parse(localStorage.getItem('mtinbox_test_chrome_storage')).mtinbox_state_v1.customers.slice(0, 4).map(c => c.status).join(',')`), 'sent,pending,pending,pending');
  ok('Tải lại trang giữa lúc tự động gửi: lượt gửi bị hủy (báo rõ trong panel), KHÔNG tự chạy tiếp, không gửi thêm và lưu tiến độ còn 2 khách');

  // ---- 18. Tiếp tục sau khi tải lại trang + sửa mẫu nhiều dòng → gửi nốt 2 khách, giữ xuống dòng ----
  assert.equal(await ev(`(() => { const sr = ${SR}; return (sr.querySelector('[data-action="batch-start"]') || {}).textContent || ''; })()`), 'Tiếp tục gửi 2 khách');
  const multiTpl = 'Chào {full_name},\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!';
  await setValue('#mt-template', multiTpl);
  await setValue('#mt-batch-delay', '3');
  await sleep(350);
  await ev(`window.confirm = () => true;`);
  const tResume = Date.now();
  await clickAction('batch-start');
  await waitFor(`(() => { const sr = ${SR}; return window.__mtinboxSentLog.length === 3 && /Đã gửi tự động xong 3 khách/.test(sr.querySelector('#mt-event').textContent) && !sr.querySelector('[data-action="batch-stop"]'); })()`, 40000, 'resumed batch sends the remaining 2 customers');
  const resumeState = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { log: window.__mtinboxSentLog.map(x => ({ text: x.text, thread: x.thread })), statuses: s.customers.slice(0, 4).map(c => c.status), ev: sr.querySelector('#mt-event').textContent, startLabel: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', cp: s.batchCheckpoint, session: sessionStorage.getItem('mtinbox_batch_v1'), clicks: window.__mtinboxSendClicks, enterKeys: window.__mtinboxEnterKeys, shiftBreaks: window.__mtinboxShiftEnterLineBreaks || 0, lineBreaks: window.__mtinboxBeforeInputLineBreaks, composer: document.getElementById('composer').innerText.trim() }; })()`);
  assert.deepEqual(resumeState.log, [
    { text: 'Chào Nguyễn Văn A, thử tải lại nhé!', thread: '1' },
    { text: 'Chào Trần Thị B,\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!', thread: '2' },
    { text: 'Chào Lê Văn C,\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!', thread: '3' }
  ]);
  assert.equal(resumeState.statuses.join(','), 'sent,sent,sent,pending');
  assert.match(resumeState.ev, /Đã gửi tự động xong 3 khách/);
  assert.match(resumeState.ev, /Còn 9 khách chờ gửi/);
  assert.equal(resumeState.cp, null, 'checkpoint cleared after finishing the planned run');
  assert.equal(resumeState.session, null);
  assert.equal(resumeState.clicks, 2, 'only B and C clicked Send after resuming; A is not resent');
  assert.equal(resumeState.enterKeys, 0);
  assert.ok(resumeState.shiftBreaks >= 6, 'line breaks inserted via Shift+Enter keydown (3 per multi-line message incl. blank line), got ' + resumeState.shiftBreaks);
  assert.equal(resumeState.composer, '');
  assert.equal(resumeState.startLabel, 'Tự động gửi 3 khách');
  ok('Tiếp tục sau khi tải lại: sửa mẫu thành 4 dòng (có 1 dòng trống) rồi bấm “Tiếp tục gửi 2 khách” → gửi nốt B, C đúng thứ tự, không gửi lại A, xuống dòng bằng Shift+Enter + dòng trống được giữ nguyên trong tin đã gửi', Math.round(Date.now() - tResume) + 'ms');

  // ---- 19. Tin nhiều dòng với “Điền & gửi”: giữ đúng xuống dòng, không dùng Enter gửi ----
  await ev(`localStorage.removeItem('mtinbox_test_chrome_storage'); sessionStorage.removeItem('__mtinboxSentLog'); sessionStorage.removeItem('mtinbox_batch_v1');`);
  await send('Page.navigate', { url: urlA });
  await waitFor(`document.readyState === 'complete' && !!document.getElementById('mtinbox-host') && typeof window.__mtinboxTestToggle === 'function'`, 9000, 'content script ready for multiline test');
  await ev(`window.__mtinboxTestToggle()`);
  await waitFor(READY, 6000, 'panel ready for multiline test');
  await waitFor(`${LIVE_NAME} === 'Nguyễn Văn A'`, 5000, 'live name for multiline test');
  await click('button[data-tab="customers"]');
  await setValue('#mt-bulk-input', `Nguyễn Văn A | ${urlA}`);
  await clickAction('add-bulk');
  await waitFor(`(() => { const sr = ${SR}; return sr.querySelectorAll('.mt-cust').length === 1; })()`, 4000, 'one URL customer for multiline test');
  await click('button[data-tab="compose"]');
  await setValue('#mt-template', 'Xin chào {full_name}!\nDòng hai có tiếng Việt: ưu đãi.\nDòng ba.');
  await sleep(300);
  await clickAction('fill-send');
  await waitFor(`window.__mtinboxSentLog.length === 1 && (${STORAGE}).customers[0].status === 'sent' && document.getElementById('composer').innerText.trim() === ''`, 15000, 'multiline single send');
  const multiSingle = await ev(`(() => { const s = ${STORAGE}; const sr = ${SR}; return { log: window.__mtinboxSentLog.map(x => x.text), shiftBreaks: window.__mtinboxShiftEnterLineBreaks || 0, enter: window.__mtinboxEnterKeys, clicks: window.__mtinboxSendClicks, statuses: s.customers.map(c => c.status), composer: document.getElementById('composer').innerText.trim(), startLabel: (sr.querySelector('[data-action="batch-start"]') || {}).textContent || '', ver: (sr.querySelector('.mt-ver') || {}).textContent || '' }; })()`);
  assert.deepEqual(multiSingle.log, ['Xin chào Nguyễn Văn A!\nDòng hai có tiếng Việt: ưu đãi.\nDòng ba.']);
  assert.ok(multiSingle.shiftBreaks >= 2, 'two line breaks via Shift+Enter keydown, got ' + multiSingle.shiftBreaks);
  assert.equal(multiSingle.ver, 'v0.6.2', 'panel shows the running extension version');
  assert.equal(multiSingle.enter, 0);
  assert.equal(multiSingle.clicks, 1);
  assert.equal(multiSingle.statuses[0], 'sent');
  assert.equal(multiSingle.composer, '');
  ok('“Điền & gửi” với mẫu nhiều dòng: tin gửi đi giữ đúng 3 dòng như ô soạn, xuống dòng bằng Shift+Enter (không bấm Enter gửi), chỉ 1 lần bấm Gửi; panel hiện đúng phiên bản v0.6.2');

  console.log('\n' + passed + ' browser checks passed');
} finally {
  try { if (ws && ws.readyState === 1) ws.close(); } catch (e) {}
  try { chrome.kill(); } catch (e) {}
  server.close();
  await sleep(400);
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch (e) {}
}
