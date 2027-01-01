// End-to-end test of the compiled dist/mtinbox.exe (Windows GUI .exe):
//  - CLI --prepare-only extracts the embedded mtinbox extension from the exe.
//  - CLI mode (hidden, headless) drives the real unpacked mtinbox extension
//    against the local mock inbox: imports a backup through the panel, starts
//    the batch, sends 2 customers in order with a multi-line template (blank
//    line included), one page Send click each, no plain Enter, then closes
//    cleanly. No Facebook account is used and nothing is sent to Facebook.
//
// Usage: node tests/exe.test.mjs   (requires dist/mtinbox.exe; build with build/build-exe.mjs)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'mtinbox');
const MOCK = path.join(__dirname, 'mock', 'inbox.html');
const EXE = path.join(ROOT, 'dist', 'mtinbox.exe');
if (!fs.existsSync(EXE)) {
  console.error('dist/mtinbox.exe not found. Run: node build/build-exe.mjs');
  process.exit(2);
}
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

// ---- 1. Embedded extension extraction (--prepare-only) ----
{
  const prepBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-exe-prep-'));
  try {
    const prepProfile = path.join(prepBase, 'profile');
    const res = spawnSync(EXE, ['--profile', prepProfile, '--prepare-only'], { timeout: 30000, windowsHide: true });
    assert.equal(res.status, 0, '--prepare-only exit code; stderr=' + (res.stderr ? res.stderr.toString() : ''));
    const prepExt = path.join(prepBase, 'extension');
    const mf = JSON.parse(fs.readFileSync(path.join(prepExt, 'manifest.json'), 'utf8'));
    assert.equal(mf.name, 'mtinbox');
    assert.equal(mf.version, '0.7.0');
    assert.equal(fs.readFileSync(path.join(prepExt, '.bundle-version'), 'utf8').trim(), '0.7.0');
    for (const rel of ['src/content.js', 'src/background.js', 'src/core.js', 'src/panel.css', 'runner-wake.html', 'runner-wake.js', 'icons/icon128.png']) {
      assert.ok(fs.existsSync(path.join(prepExt, rel)), 'missing embedded file ' + rel);
    }
    assert.equal(fs.readFileSync(path.join(prepExt, 'src/content.js'), 'utf8'), fs.readFileSync(path.join(EXT, 'src/content.js'), 'utf8'), 'embedded content.js matches source');
    ok('.exe nhúng sẵn extension mtinbox v0.7.0; --prepare-only giải nén đủ file, không cần thư mục mtinbox bên ngoài');
  } finally {
    try { fs.rmSync(prepBase, { recursive: true, force: true }); } catch (e) {}
  }
}

// ---- 2. Real end-to-end run on the mock inbox ----
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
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

// Temporary copy of the real extension with the localhost match added (the
// embedded one only matches Facebook, as it should).
const tempExt = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-exe-ext-'));
const extDir = path.join(tempExt, 'mtinbox');
fs.cpSync(EXT, extDir, { recursive: true });
const manifestPath = path.join(extDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const LOCAL_MATCH = 'http://127.0.0.1/*';
manifest.host_permissions = Array.from(new Set([...(manifest.host_permissions || []), LOCAL_MATCH]));
manifest.content_scripts[0].matches = Array.from(new Set([...manifest.content_scripts[0].matches, LOCAL_MATCH]));
for (const war of manifest.web_accessible_resources || []) war.matches = Array.from(new Set([...war.matches, LOCAL_MATCH]));
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-exe-test-'));
const urlA = `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1`;
const urlB = `${base}/inbox?name=${encodeURIComponent('Trần Thị B')}&thread=2`;
const TEMPLATE = 'Chào {full_name}!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!';
const backupFile = path.join(workDir, 'backup.json');
// --large: thêm 4.000 khách đã gửi kèm ảnh đại diện (backup > 2 MB, vượt giới hạn
// JSON mặc định của .NET) để chắc chắn .exe vẫn nhập và chạy bình thường.
const LARGE = process.argv.includes('--large');
const AVATAR = 'data:image/png;base64,' + 'A'.repeat(1200);
const extraCustomers = Array.from({ length: LARGE ? 4000 : 0 }, (_, i) => ({
  id: 'x' + i, name: 'Khách cũ ' + i, url: `${base}/inbox?thread=${1000 + i}`, note: '', avatar: AVATAR, status: 'sent', sentAt: 1700000000000, updatedAt: 1700000000000
}));
fs.writeFileSync(backupFile, JSON.stringify({
  app: 'mtinbox', format: 'mtinbox-backup', version: 1, exportedAt: new Date().toISOString(),
  template: TEMPLATE, autoNext: true, attachments: [],
  customers: [
    { id: 'cA', name: 'Nguyễn Văn A', url: urlA, note: '', avatar: '', status: 'pending', sentAt: null, updatedAt: Date.now() },
    { id: 'cB', name: 'Trần Thị B', url: urlB, note: '', avatar: '', status: 'pending', sentAt: null, updatedAt: Date.now() },
    ...extraCustomers
  ]
}, null, 2));

const port = 9800 + Math.floor(Math.random() * 150);
const profileDir = path.join(workDir, 'profile');
const logFile = path.join(workDir, 'runner.log');
const stateFile = path.join(workDir, 'runner-state.json');
const lockFile = path.join(workDir, 'runner.lock');

const child = spawn(EXE, [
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
], { stdio: 'ignore', windowsHide: true });
let childExit = null;
child.on('exit', (code) => { childExit = code; });

function readLog() {
  try { return fs.readFileSync(logFile, 'utf8'); } catch (e) { return ''; }
}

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
  throw new Error('Timeout waiting for ' + label + (lastErr ? ' | last error: ' + lastErr : '') + '\n--- exe log (tail) ---\n' + readLog().slice(-3000));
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

function readExtIdFromPrefs(profile, ext) {
  const want = path.resolve(ext).replace(/[\\/]+$/, '').toLowerCase();
  for (const rel of ['Default/Secure Preferences', 'Default/Preferences']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(profile, rel), 'utf8'));
      for (const [id, v] of Object.entries((j.extensions && j.extensions.settings) || {})) {
        if (v && v.path && path.resolve(v.path).replace(/[\\/]+$/, '').toLowerCase() === want) return id;
      }
    } catch (e) {}
  }
  return '';
}

async function openWorker() {
  let list = await targets();
  let w = list.find((t) => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/src\/background\.js/.test(t.url || ''));
  if (!w) {
    const extId = readExtIdFromPrefs(profileDir, extDir);
    assert.ok(extId, 'extension id not found in profile preferences');
    const wakeUrl = `chrome-extension://${extId}/runner-wake.html`;
    const r = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(wakeUrl)}`, { method: 'PUT' });
    const j = await r.json().catch(() => ({}));
    for (let i = 0; i < 40 && !w; i++) {
      list = await targets();
      w = list.find((t) => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/src\/background\.js/.test(t.url || ''));
      if (!w) await sleep(200);
    }
    if (j.id) { try { await fetch(`http://127.0.0.1:${port}/json/close/${j.id}`); } catch (e) {} }
  }
  assert.ok(w, 'service worker target not found');
  const cdp = new CDP(w.webSocketDebuggerUrl, 'worker');
  await cdp.connect();
  return cdp;
}

let pageCdp = null;
let workerCdp = null;
try {
  // ---- Runner starts hidden, imports backup, sends 2 customers, finishes ----
  await waitFor(() => readLog().includes('Giữ trình duyệt mở (--keep-open)') || childExit !== null, 90000, 'exe finish (keep-open)');
  assert.equal(childExit, null, 'exe should still be open with --keep-open\n' + readLog().slice(-3000));
  const log1 = readLog();
  assert.doesNotMatch(log1, /LỖI:/, 'exe log has error:\n' + log1.slice(-3000));
  ok('.exe chạy ẩn (headless): mở panel qua service worker, nhập backup, bắt đầu và chạy xong lượt');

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
  assert.equal(sent.clicks, 1, 'one page Send click on the last thread');
  assert.equal(sent.enter, 0, 'never presses plain Enter to send');
  assert.equal(sent.version, 'v0.7.0', 'panel shows extension version ' + sent.version);
  assert.ok(sent.shiftBreaks >= 3, 'Shift+Enter line breaks on last thread, got ' + sent.shiftBreaks);
  ok('Gửi đúng thứ tự A → B, giữ đủ 4 dòng + dòng trống, mỗi khách bấm Gửi đúng 1 lần, không bấm Enter; panel hiện v0.7.0');

  workerCdp = await openWorker();
  const extState = await workerCdp.ev(`chrome.storage.local.get('mtinbox_state_v1').then(r => { const s = r.mtinbox_state_v1 || {}; return { statuses: (s.customers || []).map(c => c.status), checkpoint: s.batchCheckpoint || null }; })`);
  assert.equal(extState.statuses.length, 2 + extraCustomers.length);
  assert.deepEqual(extState.statuses.slice(0, 2), ['sent', 'sent']);
  assert.equal(extState.checkpoint, null, 'checkpoint cleared after completed plan');
  ok('Extension đánh dấu cả 2 khách “Đã gửi” và xóa checkpoint sau khi xong');

  const rs = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(rs.sentToday, 2);
  assert.equal(rs.totalSent, 2);
  assert.equal(rs.lastOutcome, 'done');
  const log2 = readLog();
  assert.match(log2, /Tiến độ: đã gửi 1\/2 trong lượt/);
  assert.match(log2, /Kết thúc lượt \(done\)/);
  assert.match(log2, /Đã gửi xong toàn bộ khách chờ gửi/);
  assert.match(log2, /Extension đang chạy: v0\.7\.0/);
  assert.doesNotMatch(log2, /LỖI:/);
  assert.ok(fs.existsSync(lockFile), 'lock file exists while running');
  ok('Log ghi tiến độ từng khách + trạng thái ngày (sentToday=2, totalSent=2, done), có lock khi đang chạy');

  // ---- Close browser: exe exits 0 and releases lock ----
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const browserCdp = new CDP(ver.webSocketDebuggerUrl, 'browser');
  await browserCdp.connect();
  await browserCdp.send('Browser.close');
  browserCdp.close();
  await waitFor(() => childExit !== null, 12000, 'exe exit after browser close');
  assert.equal(childExit, 0, 'exe exit code after clean close\n' + readLog().slice(-2500));
  assert.ok(!fs.existsSync(lockFile), 'lock file released');
  ok('Đóng trình duyệt → .exe thoát êm (mã 0) và nhả lock');

  console.log('\n' + passed + ' exe checks passed  (' + Math.round(Date.now() - startedAt) + 'ms)');
} catch (e) {
  console.error('\nEXE TEST FAILED: ' + (e && e.stack ? e.stack : e));
  console.error('\n--- exe log (tail) ---\n' + readLog().slice(-5000));
  try { if (pageCdp) pageCdp.close(); } catch (e2) {}
  try { if (workerCdp) workerCdp.close(); } catch (e2) {}
  try { child.kill(); } catch (e2) {}
  process.exitCode = 1;
} finally {
  try { server.close(); } catch (e) {}
  await sleep(600);
  try { child.kill(); } catch (e) {}
  await sleep(400);
  try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(tempExt, { recursive: true, force: true }); } catch (e) {}
}
