// End-to-end test of runner/mtinbox-runner.mjs: launches the real unpacked
// mtinbox extension in a dedicated headless Chromium profile against the local
// mock inbox, imports a backup through the panel, then lets the runner start
// and drive the extension's normal batch send (2 customers, multi-line template
// with a blank line and URL navigation between threads).
// No real Facebook account is used and nothing is sent to Facebook.
//
// Usage: node tests/runner.test.mjs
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
const RUNNER = path.join(ROOT, 'runner', 'mtinbox-runner.mjs');
// Edge is preferred on Windows because branded Chrome 159+ ignores
// --load-extension in headless automation; Edge/Chromium still loads the real unpacked MV3 extension.
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Chromium\\Application\\chrome.exe',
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
const startedAt = Date.now();
let passed = 0;
function ok(name, extra) {
  passed += 1;
  console.log('  ok  ' + name + (extra ? '  (' + extra + ')' : ''));
}

// ---- Mock inbox server (no /mtinbox/* files: the REAL extension injects the panel) ----
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/avatar') {
    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#dbeafe"/></svg>');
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

// ---- Backup file: 2 customers, multi-line template with a blank line ----
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-runner-test-'));
const urlA = `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1`;
const urlB = `${base}/inbox?name=${encodeURIComponent('Trần Thị B')}&thread=2`;
const TEMPLATE = 'Chào {full_name}!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!';
const backupFile = path.join(workDir, 'backup.json');
fs.writeFileSync(backupFile, JSON.stringify({
  app: 'mtinbox',
  format: 'mtinbox-backup',
  version: 1,
  exportedAt: new Date().toISOString(),
  template: TEMPLATE,
  autoNext: true,
  attachments: [],
  customers: [
    { id: 'cA', name: 'Nguyễn Văn A', url: urlA, note: '', avatar: '', status: 'pending', sentAt: null, updatedAt: Date.now() },
    { id: 'cB', name: 'Trần Thị B', url: urlB, note: '', avatar: '', status: 'pending', sentAt: null, updatedAt: Date.now() }
  ]
}, null, 2));

const port = 9800 + Math.floor(Math.random() * 150);
const profileDir = path.join(workDir, 'profile');
const logFile = path.join(workDir, 'runner.log');
const stateFile = path.join(workDir, 'runner-state.json');

let runnerOut = '';
const runner = spawn(process.execPath, [
  RUNNER,
  '--browser', CHROME,
  '--extension', extDir,
  '--profile', profileDir,
  '--port', String(port),
  '--mode', 'hidden',
  '--inbox-url', urlA,
  '--import-backup', backupFile,
  '--cycles', '1',
  '--delay-sec', '3',
  '--max-per-cycle', '2',
  '--no-quiet-hours',
  '--keep-open',
  '--log-file', logFile,
  '--state-file', stateFile
], { stdio: ['ignore', 'pipe', 'pipe'] });
runner.stdout.on('data', (d) => { runnerOut += d.toString('utf8'); });
runner.stderr.on('data', (d) => { runnerOut += d.toString('utf8'); });
let runnerExit = null;
runner.on('exit', (code) => { runnerExit = code; });

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let lastErr = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e.message; }
    await sleep(250);
  }
  throw new Error('Timeout waiting for ' + label + (lastErr ? ' | last error: ' + lastErr : '') + '\n--- runner output ---\n' + runnerOut.slice(-3000));
}

class CDP {
  constructor(wsUrl, label) { this.wsUrl = wsUrl; this.label = label; this.nextId = 1; this.pending = new Map(); }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = () => reject(new Error(this.label + ' ws error')); });
    this.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) {
        const { resolve, reject } = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) reject(new Error(this.label + ': ' + JSON.stringify(m.error))); else resolve(m.result);
      }
    };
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
    if (r.exceptionDetails) throw new Error(this.label + ' eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

async function targets() { return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()); }

async function openWorker() {
  let list = await targets();
  let w = list.find((t) => t.type === 'service_worker' && /\/src\/background\.js/.test(t.url));
  if (!w) {
    // The MV3 worker may be asleep; wake it via the helper page from the profile's extension id.
    const extId = list.map((t) => /^chrome-extension:\/\/([a-p]{32})\//.exec(t.url || '')).filter(Boolean).map((m) => m[1])[0];
    throw new Error('worker not running; cannot wake without extension id: ' + JSON.stringify(list.map((t) => t.url)));
  }
  const cdp = new CDP(w.webSocketDebuggerUrl, 'worker');
  await cdp.connect();
  return cdp;
}

let workerCdp = null;
let pageCdp = null;
try {
  // ---- 1. Runner imports backup, starts batch, sends 2 customers, finishes ----
  await waitFor(() => runnerOut.includes('Giữ trình duyệt mở (--keep-open)') || runnerExit !== null, 90000, 'runner finish (keep-open)');
  assert.equal(runnerExit, null, 'runner should still be open with --keep-open\n' + runnerOut.slice(-3000));
  ok('Runner chạy ẩn: đăng nhập/không cần đăng nhập (mock), mở panel, nhập backup, bắt đầu và chạy xong lượt');

  const pg = (await targets()).find((t) => t.type === 'page' && /\/inbox/.test(t.url || ''));
  assert.ok(pg, 'inbox page target not found: ' + JSON.stringify((await targets()).map((t) => t.url)));
  pageCdp = new CDP(pg.webSocketDebuggerUrl, 'page');
  await pageCdp.connect();
  await pageCdp.ev('true');

  const sent = await pageCdp.ev(`(() => ({
    log: window.__mtinboxSentLog.map(x => ({ text: x.text, thread: x.thread })),
    clicks: window.__mtinboxSendClicks,
    enter: window.__mtinboxEnterKeys,
    shiftBreaks: window.__mtinboxShiftEnterLineBreaks || 0,
    version: (() => { const h = document.getElementById('mtinbox-host'); const v = h && h.shadowRoot && h.shadowRoot.querySelector('.mt-ver'); return v ? v.textContent : ''; })()
  }))()`);
  assert.deepEqual(sent.log, [
    { text: 'Chào Nguyễn Văn A!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!', thread: '1' },
    { text: 'Chào Trần Thị B!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!', thread: '2' }
  ]);
  // The page counters reset when the extension navigates to customer B's thread;
  // the sent log survives in sessionStorage and has exactly one record per Send.
  assert.equal(sent.clicks, 1, 'one page Send click on the current (last) thread');
  assert.equal(sent.enter, 0, 'never presses plain Enter to send');
  ok('Tin gửi đi đúng thứ tự A → B (tự chuyển trang), giữ đúng 4 dòng + dòng trống, mỗi khách bấm Gửi đúng 1 lần, không bấm Enter');
  assert.equal(sent.version, 'v0.7.0', 'panel shows extension version ' + sent.version);
  assert.ok(sent.shiftBreaks >= 3, 'line breaks via Shift+Enter keydown on the last thread (3 breaks incl. blank line), got ' + sent.shiftBreaks);
  ok('Panel hiện phiên bản extension v0.7.0; xuống dòng bằng Shift+Enter (' + sent.shiftBreaks + ' lần ở hội thoại cuối)');

  workerCdp = await openWorker();
  const extState = await workerCdp.ev(`chrome.storage.local.get('mtinbox_state_v1').then(r => { const s = r.mtinbox_state_v1 || {}; return { statuses: (s.customers || []).map(c => c.status), checkpoint: s.batchCheckpoint || null, names: (s.customers || []).map(c => c.name) }; })`);
  assert.deepEqual(extState.statuses, ['sent', 'sent']);
  assert.equal(extState.checkpoint, null, 'checkpoint cleared after completed plan');
  ok('Extension đánh dấu cả 2 khách “Đã gửi” và xóa checkpoint sau khi xong');

  const rs = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(rs.sentToday, 2);
  assert.equal(rs.totalSent, 2);
  assert.equal(rs.lastOutcome, 'done');
  assert.match(runnerOut, /Tiến độ: đã gửi 1\/2 trong lượt/);
  assert.match(runnerOut, /Kết thúc lượt \(done\)/);
  assert.match(runnerOut, /Đã gửi xong toàn bộ khách chờ gửi/);
  assert.doesNotMatch(runnerOut, /LỖI:/);
  ok('Runner lưu log tiến độ từng khách + trạng thái ngày (sentToday=2, totalSent=2, done)');

  // ---- 2. Graceful close: close browser, runner exits 0 ----
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browserCdp = new CDP(ver.webSocketDebuggerUrl, 'browser');
  await browserCdp.connect();
  await browserCdp.send('Browser.close');
  browserCdp.close();
  await waitFor(() => runnerExit !== null, 12000, 'runner exit after browser close');
  assert.equal(runnerExit, 0, 'runner exit code after clean close\n' + runnerOut.slice(-2500));
  assert.ok(!fs.existsSync(path.join(workDir, 'runner.lock')), 'lock file released');
  ok('Đóng trình duyệt → runner thoát êm (mã 0) và nhả lock');

  console.log('\n' + passed + ' runner checks passed  (' + Math.round(Date.now() - startedAt) + 'ms)');
} catch (e) {
  console.error('\nRUNNER TEST FAILED: ' + (e && e.stack ? e.stack : e));
  console.error('\n--- runner output (tail) ---\n' + runnerOut.slice(-5000));
  try { if (pageCdp) pageCdp.close(); } catch (e2) {}
  try { if (workerCdp) workerCdp.close(); } catch (e2) {}
  try { runner.kill(); } catch (e2) {}
  process.exitCode = 1;
} finally {
  try { server.close(); } catch (e) {}
  await sleep(600);
  try { runner.kill(); } catch (e) {}
  await sleep(400);
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(tempExt, { recursive: true, force: true }); } catch (e) {}
}
