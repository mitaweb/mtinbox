// E2E test: gửi bằng token Facebook (Graph API mock trên localhost).
//  - dist/mtinbox.exe chạy ẩn với --token TESTTOKEN --graph-base <mock>/v21.0
//  - nhập backup 2 khách có psid + 1 ảnh, gửi 2 tin qua mock Graph API
//  - kiểm tra xuống dòng, upload ảnh trước khi gửi, trạng thái, checkpoint, không lộ token
//  - token sai (mock trả mã 190): không gửi tin nào, khách vẫn "Chờ gửi"
// Không gọi Facebook thật.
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
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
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

const VALID_TOKEN = 'TESTTOKEN';
const USER_TOKEN = 'USERTOKEN_ABC';
const PAGE_TOKEN_1 = 'PAGETOKEN_ONE';
const PAGE_TOKEN_2 = 'PAGETOKEN_TWO';
const INVALID_TOKEN = 'BADTOKEN_123';
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const TEMPLATE = 'Chào {full_name}!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!';

// ---- mock server: inbox + Graph API ----
const graph = { checks: 0, pageLists: 0, uploads: 0, uploadHasFile: 0, sends: [], seq: 0 };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/inbox' && req.method === 'GET') {
    fs.readFile(MOCK, (err, data) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(data);
    });
    return;
  }
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
    const badToken = () => json(400, { error: { message: 'Invalid OAuth access token.', type: 'OAuthException', code: 190 } });
    const sendTokens = [VALID_TOKEN, PAGE_TOKEN_1, PAGE_TOKEN_2];
    if (url.pathname === '/v21.0/me' && req.method === 'GET') {
      graph.checks += 1;
      if (token === VALID_TOKEN) return json(200, { id: '1234567890', name: 'Page Thử Nghiệm' });
      if (token === PAGE_TOKEN_1) return json(200, { id: '111111111', name: 'Page Một' });
      if (token === PAGE_TOKEN_2) return json(200, { id: '222222222', name: 'Page Hai' });
      if (token === USER_TOKEN) return json(200, { id: '999999999', name: 'Người Dùng Thử' });
      return badToken();
    }
    if (url.pathname === '/v21.0/me/accounts' && req.method === 'GET') {
      graph.pageLists += 1;
      if (token === USER_TOKEN) {
        return json(200, { data: [
          { id: '111111111', name: 'Page Một', access_token: PAGE_TOKEN_1 },
          { id: '222222222', name: 'Page Hai', access_token: PAGE_TOKEN_2 }
        ] });
      }
      if (token === PAGE_TOKEN_1 || token === PAGE_TOKEN_2) {
        return json(400, { error: { message: 'Tried accessing nonexisting field (accounts)', type: 'GraphMethodException', code: 100 } });
      }
      if (token === VALID_TOKEN) return json(200, { data: [] });
      return badToken();
    }
    if (/^\/v21\.0\/(me|\d+)\/message_attachments$/.test(url.pathname) && req.method === 'POST') {
      if (!sendTokens.includes(token)) return badToken();
      graph.uploads += 1;
      if (raw.includes('name="filedata"')) graph.uploadHasFile += 1;
      return json(200, { attachment_id: 'att_1' });
    }
    if (/^\/v21\.0\/(me|\d+)\/messages$/.test(url.pathname) && req.method === 'POST') {
      if (!sendTokens.includes(token)) return badToken();
      const params = new URLSearchParams(raw);
      graph.seq += 1;
      graph.sends.push({
        path: url.pathname,
        authToken: token,
        recipient: params.get('recipient'),
        messaging_type: params.get('messaging_type'),
        message: params.get('message'),
        uploadsBefore: graph.uploads
      });
      return json(200, { message_id: 'm_' + graph.seq });
    }
    return json(404, { error: { message: 'not found', code: 404 } });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

function prepExt() {
  const tempExt = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-token-ext-'));
  const extDir = path.join(tempExt, 'mtinbox');
  fs.cpSync(EXT, extDir, { recursive: true });
  const manifestPath = path.join(extDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const LOCAL_MATCH = 'http://127.0.0.1/*';
  manifest.host_permissions = Array.from(new Set([...(manifest.host_permissions || []), LOCAL_MATCH]));
  manifest.content_scripts[0].matches = Array.from(new Set([...manifest.content_scripts[0].matches, LOCAL_MATCH]));
  for (const war of manifest.web_accessible_resources || []) war.matches = Array.from(new Set([...war.matches, LOCAL_MATCH]));
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return { tempExt, extDir };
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

async function runCase(opts) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtinbox-token-' + opts.name + '-'));
  const { tempExt, extDir } = prepExt();
  const inboxUrl = `${base}/inbox?name=${encodeURIComponent('Nguyễn Văn A')}&thread=1`;
  const backupFile = path.join(workDir, 'backup.json');
  fs.writeFileSync(backupFile, JSON.stringify({
    app: 'mtinbox', format: 'mtinbox-backup', version: 1, exportedAt: new Date().toISOString(),
    template: TEMPLATE, autoNext: true,
    attachments: [{ id: 'img1', name: 'anh.png', type: 'image/png', size: 68, dataUrl: PNG_1X1 }],
    customers: [
      { id: 'cA', name: 'Nguyễn Văn A', psid: '100001', url: '', note: '', avatar: '', status: 'pending', sentAt: null, updatedAt: Date.now() },
      { id: 'cB', name: 'Trần Thị B', psid: '100002', url: '', note: '', avatar: '', status: 'pending', sentAt: null, updatedAt: Date.now() }
    ]
  }, null, 2));
  const port = 9900 + Math.floor(Math.random() * 300);
  const profileDir = path.join(workDir, 'profile');
  const logFile = path.join(workDir, 'runner.log');
  const stateFile = path.join(workDir, 'runner-state.json');
  const child = spawn(EXE, [
    '--browser', CHROME,
    '--extension', extDir,
    '--profile', profileDir,
    '--port', String(port),
    '--mode', 'hidden',
    '--inbox-url', inboxUrl,
    '--import-backup', backupFile,
    '--token', opts.token,
    ...(opts.pageId ? ['--page-id', opts.pageId] : []),
    '--graph-base', base + '/v21.0',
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
  const readLog = () => { try { return fs.readFileSync(logFile, 'utf8'); } catch (e) { return ''; } };
  const targets = async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json());
  const openWorker = async () => {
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
  };
  const waitFor = async (fn, timeoutMs, label) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try { if (await fn()) return; } catch (e) {}
      await sleep(300);
    }
    throw new Error('Timeout waiting for ' + label + '\n--- log (tail) ---\n' + readLog().slice(-3000));
  };
  const workerCdp = { cdp: null };
  try {
    await waitFor(() => readLog().includes('Giữ trình duyệt mở (--keep-open)') || childExit !== null, 120000, 'exe finish');
    assert.equal(childExit, null, 'exe should stay open with --keep-open\n' + readLog().slice(-3000));
    workerCdp.cdp = await openWorker();
    const storage = async () => workerCdp.cdp.ev(`chrome.storage.local.get(['mtinbox_state_v1','mtinbox_token_batch_v1','mtinbox_token_v1']).then(r => ({
      statuses: ((r.mtinbox_state_v1 || {}).customers || []).map(c => c.status),
      psids: ((r.mtinbox_state_v1 || {}).customers || []).map(c => c.psid || ''),
      checkpoint: r.mtinbox_token_batch_v1 || null,
      hasToken: !!(r.mtinbox_token_v1 && r.mtinbox_token_v1.token)
    }))`);
    return { child, readLog, stateFile, logFile, storage, ev: (expr) => workerCdp.cdp.ev(expr), getExit: () => childExit, workDir, port, closeBrowser: () => closeBrowser(port) };
  } catch (e) {
    try { if (workerCdp.cdp) workerCdp.cdp.close(); } catch (e2) {}
    try { await closeBrowser(port); } catch (e2) {}
    try { child.kill(); } catch (e2) {}
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e2) {}
    try { fs.rmSync(tempExt, { recursive: true, force: true }); } catch (e2) {}
    throw e;
  }
}

function readLogTail(txt) { return String(txt || '').slice(-2500); }

function runExeCapture(args, timeoutMs) {
  return new Promise((resolve) => {
    const c = spawn(EXE, args, { windowsHide: true });
    let stdout = '', stderr = '';
    c.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    c.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve({ stdout, stderr, ...r }); };
    const timer = setTimeout(() => { try { c.kill(); } catch (e) {} finish({ status: null }); }, timeoutMs || 30000);
    c.on('exit', (code) => finish({ status: code }));
  });
}

async function closeBrowser(port) {
  try {
    const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    const browserCdp = new CDP(ver.webSocketDebuggerUrl, 'browser');
    await browserCdp.connect();
    await browserCdp.send('Browser.close');
    browserCdp.close();
  } catch (e) {}
}

try {
  // ---- Case 1: token hợp lệ, gửi 2 khách ----
  const sendsBefore = graph.sends.length;
  const r1 = await runCase({ name: 'ok', token: VALID_TOKEN });
  const log1 = r1.readLog();
  assert.doesNotMatch(log1, /LỖI:/, 'exe log has error:\n' + log1.slice(-3000));
  assert.match(log1, /Đã gửi tự động xong 2\/2 khách bằng token/, 'log:\n' + log1.slice(-2500));
  assert.match(log1, /Kết thúc lượt \(done\)/);
  ok('.exe chạy ẩn với token: hoàn tất lượt “Đã gửi tự động xong 2/2 khách bằng token”');

  const sent = graph.sends.slice(sendsBefore);
  assert.equal(sent.length, 2, 'exactly 2 Graph send calls');
  assert.equal(sent[0].recipient, '{"id":"100001"}');
  assert.equal(sent[1].recipient, '{"id":"100002"}');
  assert.equal(sent[0].messaging_type, 'UPDATE');
  const m0 = JSON.parse(sent[0].message);
  const m1 = JSON.parse(sent[1].message);
  const exp0 = 'Chào Nguyễn Văn A!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!';
  const exp1 = 'Chào Trần Thị B!\nDòng 2: ưu đãi tháng này.\n\nDòng 4: cảm ơn anh/chị!';
  assert.equal(m0.text, exp0, 'message 1 keeps line breaks');
  assert.equal(m1.text, exp1, 'message 2 keeps line breaks');
  assert.equal(m0.attachment && m0.attachment.type, 'image');
  assert.equal(m0.attachment && m0.attachment.payload && m0.attachment.payload.attachment_id, 'att_1');
  assert.equal(m1.attachment && m1.attachment.payload && m1.attachment.payload.attachment_id, 'att_1');
  assert.ok(graph.uploads >= 2, 'image uploaded before sends');
  assert.ok(graph.uploadHasFile >= 2, 'multipart field filedata present');
  ok('Đúng recipient + messaging_type=UPDATE, giữ đủ xuống dòng, ảnh upload trước rồi gửi kèm attachment_id');

  const st1 = await r1.storage();
  assert.deepEqual(st1.statuses, ['sent', 'sent']);
  assert.deepEqual(st1.psids, ['100001', '100002']);
  assert.equal(st1.checkpoint, null, 'token checkpoint cleared after completed plan');
  ok('Extension đánh dấu cả 2 khách “Đã gửi”, giữ psid trong backup, xoá checkpoint token');

  const rs = JSON.parse(fs.readFileSync(r1.stateFile, 'utf8'));
  assert.equal(rs.sentToday, 2);
  assert.equal(rs.totalSent, 2);
  assert.equal(rs.lastOutcome, 'done');
  assert.ok(!log1.includes(VALID_TOKEN), 'runner.log must not contain the token');
  assert.ok(!fs.readFileSync(r1.stateFile, 'utf8').includes(VALID_TOKEN), 'runner-state.json must not contain the token');
  ok('runner-state: sentToday=2, totalSent=2, done; token KHÔNG xuất hiện trong log/state');

  // ---- Danh sách Page có thể gửi (background MTINBOX_TOKEN_PAGES) ----
  const pagesUser = await r1.ev(`mtInboxTokenPages({ token: '${USER_TOKEN}' })`);
  assert.equal(pagesUser.ok, true, JSON.stringify(pagesUser));
  assert.equal(pagesUser.pages.length, 2);
  assert.deepEqual(pagesUser.pages.map((p) => p.id), ['111111111', '222222222']);
  assert.equal(pagesUser.pages[0].name, 'Page Một');
  assert.equal(pagesUser.pages[0].token, PAGE_TOKEN_1);
  const pagesPageToken = await r1.ev(`mtInboxTokenPages({ token: '${PAGE_TOKEN_1}' })`);
  assert.equal(pagesPageToken.ok, true, JSON.stringify(pagesPageToken));
  assert.equal(pagesPageToken.pages.length, 1);
  assert.equal(pagesPageToken.pages[0].id, '111111111');
  assert.equal(pagesPageToken.pages[0].name, 'Page Một');
  const pagesBad = await r1.ev(`mtInboxTokenPages({ token: '${INVALID_TOKEN}' })`);
  assert.equal(pagesBad.ok, false);
  assert.equal(pagesBad.error.code, 190);
  ok('Extension lấy danh sách Page: user token → 2 Page kèm page token; page token → fallback Page của token; token sai → mã 190');

  // ---- CLI --list-pages (dùng cùng GraphApi với nút trên GUI) ----
  const listUser = await runExeCapture(['--list-pages', '--token', USER_TOKEN, '--graph-base', base + '/v21.0']);
  const listUserOut = (listUser.stdout || '') + (listUser.stderr || '');
  assert.equal(listUser.status, 0, '--list-pages user token exit code; output=' + listUserOut);
  assert.match(listUserOut, /Page Một/);
  assert.match(listUserOut, /Page Hai/);
  const listPage = await runExeCapture(['--list-pages', '--token', PAGE_TOKEN_1, '--graph-base', base + '/v21.0']);
  const listPageOut = (listPage.stdout || '') + (listPage.stderr || '');
  assert.equal(listPage.status, 0, '--list-pages page token exit code; output=' + listPageOut);
  assert.match(listPageOut, /Page Một/);
  assert.doesNotMatch(listPageOut, /Page Hai/);
  const listBad = await runExeCapture(['--list-pages', '--token', INVALID_TOKEN, '--graph-base', base + '/v21.0']);
  assert.notEqual(listBad.status, 0, '--list-pages bad token must fail');
  const listBadOut = (listBad.stdout || '') + (listBad.stderr || '');
  assert.match(listBadOut, /Token không hợp lệ/);
  assert.ok(!listUserOut.includes(USER_TOKEN) && !listUserOut.includes(PAGE_TOKEN_1), 'CLI must not print tokens');
  ok('.exe --list-pages (GraphApi của GUI): liệt kê 2 Page từ user token, fallback page token, báo lỗi token sai, không in token');

  await r1.closeBrowser();
  for (let i = 0; i < 40 && r1.getExit() === null; i++) await sleep(300);
  assert.equal(r1.getExit(), 0, 'exe exit code after clean close\n' + readLogTail(r1.readLog()));
  try { fs.rmSync(r1.workDir, { recursive: true, force: true }); } catch (e) {}

  // ---- Case 2: token sai (mock trả mã 190) ----
  const sendsBefore2 = graph.sends.length;
  const r2 = await runCase({ name: 'bad', token: INVALID_TOKEN });
  const log2 = r2.readLog();
  assert.match(log2, /Token không hợp lệ/, 'log:\n' + log2.slice(-2500));
  assert.equal(graph.sends.length, sendsBefore2, 'no message sent with invalid token');
  const st2 = await r2.storage();
  assert.deepEqual(st2.statuses, ['pending', 'pending'], 'customers stay pending');
  assert.ok(st2.checkpoint && st2.checkpoint.pendingIds && st2.checkpoint.pendingIds.length === 2, 'token checkpoint keeps 2 pending customers');
  assert.ok(!log2.includes(INVALID_TOKEN), 'runner.log must not contain the token');
  ok('Token sai (mã 190): không gửi tin nào, khách vẫn “Chờ gửi”, checkpoint giữ 2 khách, log không lộ token');

  await r2.closeBrowser();
  for (let i = 0; i < 40 && r2.getExit() === null; i++) await sleep(300);
  try { r2.child.kill(); } catch (e) {}
  try { fs.rmSync(r2.workDir, { recursive: true, force: true }); } catch (e) {}

  // ---- Case 3: user token + chọn Page (222222222) như trên GUI/exe ----
  const sendsBefore3 = graph.sends.length;
  const r3 = await runCase({ name: 'page', token: USER_TOKEN, pageId: '222222222' });
  const log3 = r3.readLog();
  assert.doesNotMatch(log3, /LỖI:/, 'exe log has error:\n' + log3.slice(-3000));
  assert.match(log3, /Đã gửi tự động xong 2\/2 khách bằng token/, 'log:\n' + log3.slice(-2500));
  const sent3 = graph.sends.slice(sendsBefore3);
  assert.equal(sent3.length, 2, 'exactly 2 Graph send calls for selected Page');
  assert.equal(sent3[0].path, '/v21.0/222222222/messages');
  assert.equal(sent3[1].path, '/v21.0/222222222/messages');
  assert.equal(sent3[0].authToken, PAGE_TOKEN_2, 'send must use the selected Page access token');
  const st3 = await r3.storage();
  assert.deepEqual(st3.statuses, ['sent', 'sent']);
  assert.ok(!log3.includes(USER_TOKEN) && !log3.includes(PAGE_TOKEN_2), 'log must not contain user or page token');
  const rs3 = fs.readFileSync(r3.stateFile, 'utf8');
  assert.ok(!rs3.includes(USER_TOKEN) && !rs3.includes(PAGE_TOKEN_2), 'state must not contain user or page token');
  const stored3 = await r3.ev(`chrome.storage.local.get(['mtinbox_token_v1']).then(r => r.mtinbox_token_v1 || {})`);
  assert.equal(stored3.pageId, '222222222');
  assert.equal(stored3.baseToken, USER_TOKEN);
  assert.equal(stored3.token, PAGE_TOKEN_2);
  ok('Chọn Page 222222222 từ user token: tự đổi sang page token, gửi đúng /222222222/messages, không lộ token trong log/state');

  await r3.closeBrowser();
  for (let i = 0; i < 40 && r3.getExit() === null; i++) await sleep(300);
  assert.equal(r3.getExit(), 0, 'exe exit code after clean close\n' + readLogTail(r3.readLog()));
  try { fs.rmSync(r3.workDir, { recursive: true, force: true }); } catch (e) {}

  console.log('\n' + passed + ' token checks passed  (' + Math.round(Date.now() - startedAt) + 'ms)');
} catch (e) {
  console.error('\nTOKEN TEST FAILED: ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (e) {}
  try { server.close(); } catch (e) {}
  await sleep(500);
  if (process.exitCode) process.exit(process.exitCode);
}