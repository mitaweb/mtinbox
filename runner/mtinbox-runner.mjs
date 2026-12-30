#!/usr/bin/env node
/*
 * mtinbox runner - chạy mtinbox trong một profile Chromium/Edge RIÊNG (không dùng
 * trình duyệt hằng ngày của bạn), có thể ẩn (--mode hidden) để chạy nhiều lượt
 * theo lịch: giờ nghỉ, giới hạn tin/ngày, nghỉ giữa các lượt, tự dừng khi bất
 * thường, lưu log + tiến độ. Mọi tin vẫn đi qua chính nút Gửi của Facebook nhờ
 * extension mtinbox; runner chỉ bấm nút bắt đầu/tiếp tục thay bạn.
 *
 * Không có stealth/anti-detection, không gọi API nội bộ Facebook, không đọc
 * cookie, không vượt CAPTCHA/2FA. Cần đăng nhập thủ công một lần ở chế độ hiển
 * thị (--mode visible) và tự chịu trách nhiệm về giới hạn/spam của Meta.
 *
 * Cần Node.js >= 22 (có fetch + WebSocket toàn cục) và Chromium/Edge/Chrome.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXT = path.join(REPO_ROOT, 'mtinbox');
const RUNNER_VERSION = '0.6.2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const HELP = `mtinbox runner v${RUNNER_VERSION} — tự động gửi mtinbox trong Chromium riêng

CÁCH DÙNG
  node runner/mtinbox-runner.mjs --mode visible --dry-run --keep-open
      Mở Chromium riêng (profile riêng) để đăng nhập Facebook thủ công, quét khách /
      nhập backup / đặt mẫu tin + ảnh trong panel mtinbox. Đóng cửa sổ để thoát.

  node runner/mtinbox-runner.mjs --mode hidden --cycles 0
      Chạy ẩn, gửi hết khách đang "Chờ gửi" (có link hoặc đã quét), có thể qua đêm
      theo giờ nghỉ + giới hạn ngày, dùng checkpoint của extension để tiếp tục.

TUỲ CHỌN CHÍNH
  --mode visible|hidden     Mặc định visible. hidden dùng Chromium/Edge headless.
                            Nên dùng Chromium hoặc Edge (Chrome bản mới có thể không
                            nạp extension khi headless).
  --cycles N                Số lượt tối đa (mặc định 1). 0 = không giới hạn (24/7).
  --delay-sec N             Nghỉ giữa mỗi tin, 3–300 giây (mặc định 6).
  --max-per-cycle N         Tối đa mỗi lượt, 0 = tất cả (mặc định 30, tối đa 5000).
  --daily-cap N             Tối đa tin/ngày theo giờ máy, 0 = không giới hạn (mặc định 150).
  --cooldown-min N          Nghỉ giữa các lượt (mặc định 20 phút).
  --error-backoff-min N     Nghỉ sau khi lượt gặp bất thường (mặc định 15 phút).
  --quiet-start HH:MM       Bắt đầu giờ nghỉ (mặc định 22:00).
  --quiet-end HH:MM         Kết thúc giờ nghỉ (mặc định 07:00).
  --no-quiet-hours          Tắt giờ nghỉ (gửi cả đêm).
  --import-backup FILE.json Nhập file backup mtinbox vào profile runner trước khi gửi
                            (khách + mẫu tin + ảnh), qua đúng chức năng Nhập file.
  --dry-run                 Chỉ mở panel, in trạng thái, KHÔNG bấm gửi.
  --keep-open               Giữ trình duyệt mở sau khi xong (đóng cửa sổ để thoát).
  --inbox-url URL           Trang inbox (mặc định .../latest/inbox/all/).
  --browser PATH            Đường dẫn Chromium/Edge/Chrome (mặc định tự tìm).
  --extension DIR           Thư mục extension mtinbox (mặc định ./mtinbox).
  --profile DIR             Profile riêng của runner (mặc định ~/.mtinbox-runner/profile).
  --port N                  Cổng DevTools nội bộ (mặc định 9333).
  --log-file FILE           File log (mặc định ~/.mtinbox-runner/runner.log).
  --state-file FILE         File trạng thái (mặc định ~/.mtinbox-runner/runner-state.json).
  --login-wait-min N        Thời gian chờ đăng nhập thủ công (mặc định 10 phút; 0 = chờ mãi).
  --help                    Hiện hướng dẫn này.

AN TOÀN & GIỚI HẠN
  • Runner không né phát hiện, không giả lập dấu vân tay, không gọi API nội bộ,
    không đọc cookie, không vượt CAPTCHA/2FA. Chỉ điều khiển UI như người dùng.
  • Chỉ nhắn khách đã đồng ý/đủ điều kiện theo chính sách Meta. Gửi tự động số
    lượng lớn có thể bị giới hạn tần suất hoặc khóa tài khoản — nên thử 1–2 khách
    trước, để thời gian nghỉ >= 6–10 giây và giới hạn ngày thấp.
  • Lượt gửi dừng ngay khi extension báo bất thường; khách đã bấm Gửi nhưng chưa
    xác nhận được sẽ bị đánh dấu "Lỗi" và KHÔNG tự gửi lại.
`;

function parseArgs(argv) {
  const home = os.homedir();
  const baseDir = path.join(home, '.mtinbox-runner');
  const cfg = {
    browser: '', profile: path.join(baseDir, 'profile'),
    extension: DEFAULT_EXT,
    inboxUrl: 'https://business.facebook.com/latest/inbox/all/',
    mode: 'visible', port: 9333,
    delaySec: 6, maxPerCycle: 30,
    cycles: 1, dailyCap: 150, cooldownMin: 20, errorBackoffMin: 15,
    quietHours: true, quietStart: '22:00', quietEnd: '07:00',
    loginWaitMin: 10, importBackup: '', dryRun: false, keepOpen: false,
    logFile: path.join(baseDir, 'runner.log'),
    stateFile: path.join(baseDir, 'runner-state.json'),
    help: false
  };
  const STRING = {
    'browser': 'browser', 'profile': 'profile', 'extension': 'extension', 'inbox-url': 'inboxUrl',
    'mode': 'mode', 'quiet-start': 'quietStart', 'quiet-end': 'quietEnd',
    'import-backup': 'importBackup', 'log-file': 'logFile', 'state-file': 'stateFile'
  };
  const NUMBER = {
    'port': 'port', 'delay-sec': 'delaySec', 'max-per-cycle': 'maxPerCycle', 'cycles': 'cycles',
    'daily-cap': 'dailyCap', 'cooldown-min': 'cooldownMin', 'error-backoff-min': 'errorBackoffMin',
    'login-wait-min': 'loginWaitMin'
  };
  for (let i = 0; i < argv.length; i++) {
    let a = String(argv[i]);
    if (a === '--help' || a === '-h') { cfg.help = true; continue; }
    if (!a.startsWith('--')) throw new Error('Tham số không hợp lệ: ' + a + ' (xem --help)');
    let inline = null;
    const eq = a.indexOf('=');
    if (eq !== -1) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    const name = a.slice(2);
    if (name === 'hidden') { cfg.mode = 'hidden'; continue; }
    if (name === 'visible') { cfg.mode = 'visible'; continue; }
    if (name === 'dry-run') { cfg.dryRun = true; continue; }
    if (name === 'keep-open') { cfg.keepOpen = true; continue; }
    if (name === 'no-quiet-hours') { cfg.quietHours = false; continue; }
    if (name === 'quiet-hours') { cfg.quietHours = true; continue; }
    if (name in STRING || name in NUMBER) {
      let val = inline;
      if (val == null) { i += 1; if (i >= argv.length) throw new Error('Thiếu giá trị cho --' + name); val = String(argv[i]); }
      if (name in NUMBER) {
        const n = Number(val);
        if (!Number.isFinite(n)) throw new Error('--' + name + ' phải là số, nhận: ' + val);
        cfg[NUMBER[name]] = n;
      } else {
        cfg[STRING[name]] = val;
      }
      continue;
    }
    throw new Error('Tham số không hợp lệ: ' + a + ' (xem --help)');
  }
  if (cfg.help) return cfg;
  if (cfg.mode !== 'visible' && cfg.mode !== 'hidden') throw new Error('--mode phải là visible hoặc hidden.');
  if (!/^https?:\/\//i.test(cfg.inboxUrl)) throw new Error('--inbox-url phải là http(s) URL.');
  if (!(cfg.port >= 1024 && cfg.port <= 65535)) throw new Error('--port phải trong khoảng 1024–65535.');
  if (!(cfg.delaySec >= 3 && cfg.delaySec <= 300)) throw new Error('--delay-sec phải trong khoảng 3–300 (extension chặn dưới 3 giây).');
  if (!(cfg.maxPerCycle >= 0 && cfg.maxPerCycle <= 5000)) throw new Error('--max-per-cycle phải trong khoảng 0–5000.');
  if (!(cfg.cycles >= 0)) throw new Error('--cycles phải >= 0 (0 = vô hạn).');
  if (!(cfg.dailyCap >= 0)) throw new Error('--daily-cap phải >= 0.');
  if (!(cfg.cooldownMin >= 0)) throw new Error('--cooldown-min phải >= 0.');
  if (!(cfg.errorBackoffMin >= 0)) throw new Error('--error-backoff-min phải >= 0.');
  if (!(cfg.loginWaitMin >= 0)) throw new Error('--login-wait-min phải >= 0.');
  for (const [k, v] of [['quiet-start', cfg.quietStart], ['quiet-end', cfg.quietEnd]]) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v));
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error('--' + k + ' phải có dạng HH:MM (00:00–23:59).');
  }
  cfg.profile = path.resolve(cfg.profile);
  cfg.extension = path.resolve(cfg.extension);
  cfg.baseDir = path.dirname(cfg.profile);
  cfg.lockFile = path.join(cfg.baseDir, 'runner.lock');
  if (cfg.importBackup) cfg.importBackup = path.resolve(cfg.importBackup);
  cfg.logFile = path.resolve(cfg.logFile);
  cfg.stateFile = path.resolve(cfg.stateFile);
  return cfg;
}

/* ------------------------------------------------------------------ */
/* Log + runner state                                                  */
/* ------------------------------------------------------------------ */

let LOG_FILE = '';

function log(msg) {
  const line = '[' + new Date().toLocaleString('vi-VN', { hour12: false }) + '] ' + msg;
  console.log(line);
  if (LOG_FILE) {
    try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
  }
}

function todayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function loadRunnerState(file) {
  let st = {};
  try { st = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) { st = {}; }
  const out = {
    day: typeof st.day === 'string' ? st.day : todayKey(),
    sentToday: Number.isFinite(Number(st.sentToday)) ? Math.max(0, Number(st.sentToday)) : 0,
    totalSent: Number.isFinite(Number(st.totalSent)) ? Math.max(0, Number(st.totalSent)) : 0,
    extId: typeof st.extId === 'string' ? st.extId : '',
    lastOutcome: typeof st.lastOutcome === 'string' ? st.lastOutcome : '',
    lastRunAt: typeof st.lastRunAt === 'string' ? st.lastRunAt : ''
  };
  if (out.day !== todayKey()) { out.day = todayKey(); out.sentToday = 0; }
  return out;
}

function saveRunnerState(file, st) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(st, null, 2));
  } catch (e) {}
}

function resetDayIfNeeded(st) {
  const k = todayKey();
  if (st.day !== k) { st.day = k; st.sentToday = 0; }
}

/* ------------------------------------------------------------------ */
/* Quiet hours                                                         */
/* ------------------------------------------------------------------ */

function hhmmToMin(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s));
  return Number(m[1]) * 60 + Number(m[2]);
}

function inQuiet(cfg, d = new Date()) {
  if (!cfg.quietHours) return false;
  const a = hhmmToMin(cfg.quietStart);
  const b = hhmmToMin(cfg.quietEnd);
  if (a === b) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return a < b ? (m >= a && m < b) : (m >= a || m < b);
}

function quietUntil(cfg, d = new Date()) {
  const b = hhmmToMin(cfg.quietEnd);
  const t = new Date(d);
  t.setHours(Math.floor(b / 60), b % 60, 0, 0);
  if (t <= d) t.setDate(t.getDate() + 1);
  return t;
}

function fmtClock(d) {
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

/* ------------------------------------------------------------------ */
/* Lock                                                                */
/* ------------------------------------------------------------------ */

function isPidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}

function acquireLock(cfg) {
  try {
    if (fs.existsSync(cfg.lockFile)) {
      let pid = 0;
      try { pid = Number((JSON.parse(fs.readFileSync(cfg.lockFile, 'utf8')) || {}).pid); } catch (e) {}
      if (pid && pid !== process.pid && isPidAlive(pid)) {
        throw new Error('Một runner khác đang chạy với profile này (PID ' + pid + '). Nếu chắc chắn không còn, hãy xóa file ' + cfg.lockFile);
      }
    }
  } catch (e) {
    if (/^Một runner khác/.test(String(e && e.message))) throw e;
  }
  fs.mkdirSync(cfg.baseDir, { recursive: true });
  fs.writeFileSync(cfg.lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
}

function releaseLock(cfg) {
  try {
    if (fs.existsSync(cfg.lockFile)) {
      const j = JSON.parse(fs.readFileSync(cfg.lockFile, 'utf8')) || {};
      if (Number(j.pid) === process.pid) fs.unlinkSync(cfg.lockFile);
    }
  } catch (e) {}
}

/* ------------------------------------------------------------------ */
/* Browser                                                             */
/* ------------------------------------------------------------------ */

function browserCandidates() {
  const list = [];
  if (process.env.CHROME_PATH) list.push(process.env.CHROME_PATH);
  if (process.platform === 'win32') {
    list.push(
      'C:\\Program Files\\Chromium\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Chromium\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Chromium\\Application\\chrome.exe'),
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    );
  } else if (process.platform === 'darwin') {
    list.push(
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    );
  } else {
    list.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge');
  }
  return list.filter(Boolean);
}

function pickBrowser(cfg) {
  if (cfg.browser) {
    if (!fs.existsSync(cfg.browser)) throw new Error('Không thấy trình duyệt tại: ' + cfg.browser);
    return cfg.browser;
  }
  const found = browserCandidates().find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
  if (!found) throw new Error('Không tìm thấy Chromium/Edge/Chrome. Truyền --browser PATH hoặc đặt biến môi trường CHROME_PATH.');
  return found;
}

function launchBrowser(cfg) {
  if (!fs.existsSync(path.join(cfg.extension, 'manifest.json'))) {
    throw new Error('Không thấy extension mtinbox tại: ' + cfg.extension);
  }
  const args = [
    '--remote-debugging-port=' + cfg.port,
    '--user-data-dir=' + cfg.profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    '--window-size=1366,900',
    '--disable-extensions-except=' + cfg.extension,
    '--load-extension=' + cfg.extension
  ];
  if (cfg.mode === 'hidden') args.push('--headless=new', '--disable-gpu');
  args.push('about:blank');
  return spawn(cfg.browserPath, args, { stdio: 'ignore', windowsHide: cfg.mode === 'hidden' });
}

async function fetchJson(url, opts) {
  const r = await fetch(url, opts);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function listTargets(port) {
  return fetchJson('http://127.0.0.1:' + port + '/json/list');
}

async function waitForDevtools(port, child) {
  const start = Date.now();
  while (Date.now() - start < 30000) {
    if (child && child.exitCode !== null) {
      throw new Error('Trình duyệt thoát ngay khi khởi động (mã ' + child.exitCode + '). Kiểm tra --browser/--profile (profile có thể đang mở ở cửa sổ khác).');
    }
    try {
      const v = await fetchJson('http://127.0.0.1:' + port + '/json/version');
      if (v && v.Browser) return v;
    } catch (e) {}
    await sleep(200);
  }
  throw new Error('Không kết nối được DevTools trên cổng ' + port + '. Có thể profile đang được mở bởi cửa sổ trình duyệt khác.');
}

/* ------------------------------------------------------------------ */
/* Minimal CDP client                                                  */
/* ------------------------------------------------------------------ */

class CDP {
  constructor(wsUrl, label, onEvent, enableRuntime = true) {
    this.wsUrl = wsUrl;
    this.label = label;
    this.onEvent = onEvent || null;
    this.enableRuntime = enableRuntime;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    this.ws = null;
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(this.label + ': hết giờ kết nối WebSocket')), 8000);
      this.ws.onopen = () => { clearTimeout(t); resolve(); };
      this.ws.onerror = () => { clearTimeout(t); reject(new Error(this.label + ': lỗi kết nối WebSocket')); };
    });
    this.ws.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(this.label + ': ' + JSON.stringify(msg.error)));
        else resolve(msg.result);
        return;
      }
      if (msg.method && this.onEvent) {
        try { this.onEvent(msg); } catch (err) {}
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error(this.label + ': kết nối đã đóng'));
      this.pending.clear();
    };
    if (this.enableRuntime) await this.send('Runtime.enable');
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed || !this.ws || this.ws.readyState !== 1) { reject(new Error(this.label + ': kết nối đã đóng')); return; }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async ev(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const err = new Error(this.label + ' eval error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + ' | ' + expression.slice(0, 200));
      err.isEvalError = true;
      throw err;
    }
    return r.result ? r.result.value : undefined;
  }
  close() {
    this.closed = true;
    try { if (this.ws) this.ws.close(); } catch (e) {}
  }
}

/* ------------------------------------------------------------------ */
/* Extension / worker helpers                                          */
/* ------------------------------------------------------------------ */

function normPath(p) {
  try { return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase(); } catch (e) { return String(p || '').toLowerCase(); }
}

function readExtIdFromPrefs(profileDir, extDir) {
  const want = normPath(extDir);
  for (const rel of ['Default/Secure Preferences', 'Default/Preferences']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(profileDir, rel), 'utf8'));
      const settings = (j && j.extensions && j.extensions.settings) || {};
      for (const [id, v] of Object.entries(settings)) {
        if (v && v.path && normPath(v.path) === want) return id;
      }
    } catch (e) {}
  }
  return '';
}

function extIdFromTargets(list) {
  for (const t of list || []) {
    const m = /^chrome-extension:\/\/([a-p]{32})\/src\/background\.js(?:\?|$)/.exec(String(t.url || ''));
    if (m) return m[1];
  }
  return '';
}

async function findWorkerTarget(port) {
  let list = [];
  try { list = await listTargets(port); } catch (e) { return null; }
  return list.find((t) => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/src\/background\.js(?:\?|$)/.test(String(t.url || '')) && t.webSocketDebuggerUrl) || null;
}

async function getExtId(ctx) {
  if (ctx.extId) return ctx.extId;
  let list = [];
  try { list = await listTargets(ctx.cfg.port); } catch (e) {}
  let id = extIdFromTargets(list);
  if (!id && ctx.runState.extId) id = ctx.runState.extId;
  if (!id) id = readExtIdFromPrefs(ctx.cfg.profile, ctx.cfg.extension);
  if (id) {
    ctx.extId = id;
    if (ctx.runState.extId !== id) { ctx.runState.extId = id; saveRunnerState(ctx.cfg.stateFile, ctx.runState); }
  }
  return id || '';
}

async function wakeWorker(ctx) {
  const extId = await getExtId(ctx);
  if (!extId) throw new Error('Không tìm thấy ID extension mtinbox trong profile. Kiểm tra --extension và chắc chắn extension đã nạp.');
  const wakeUrl = 'chrome-extension://' + extId + '/runner-wake.html';
  log('Đang đánh thức service worker của mtinbox...');
  let wakeId = '';
  try {
    const r = await fetch('http://127.0.0.1:' + ctx.cfg.port + '/json/new?' + encodeURIComponent(wakeUrl), { method: 'PUT' });
    if (r.ok) { const j = await r.json(); wakeId = j.id || ''; }
  } catch (e) {}
  if (!wakeId) {
    try {
      const ver = await fetchJson('http://127.0.0.1:' + ctx.cfg.port + '/json/version');
      if (ver && ver.webSocketDebuggerUrl) {
        const b = new CDP(ver.webSocketDebuggerUrl, 'browser', null, false);
        await b.connect();
        try {
          const t = await b.send('Target.createTarget', { url: wakeUrl });
          wakeId = t.targetId || '';
        } finally { b.close(); }
      }
    } catch (e) {}
  }
  let target = null;
  const start = Date.now();
  while (Date.now() - start < 9000) {
    target = await findWorkerTarget(ctx.cfg.port);
    if (target) break;
    await sleep(200);
  }
  if (wakeId) { try { await fetch('http://127.0.0.1:' + ctx.cfg.port + '/json/close/' + wakeId); } catch (e) {} }
  if (!target) throw new Error('Không đánh thức được service worker của mtinbox (đã thử mở ' + wakeUrl + ').');
  return target;
}

async function workerCdp(ctx) {
  if (ctx.workerCdp && !ctx.workerCdp.closed) return ctx.workerCdp;
  let target = await findWorkerTarget(ctx.cfg.port);
  if (!target) target = await wakeWorker(ctx);
  const id = extIdFromTargets([target]);
  if (id) {
    ctx.extId = id;
    if (ctx.runState.extId !== id) { ctx.runState.extId = id; saveRunnerState(ctx.cfg.stateFile, ctx.runState); }
  }
  const cdp = new CDP(target.webSocketDebuggerUrl, 'worker');
  await cdp.connect();
  ctx.workerCdp = cdp;
  return cdp;
}

async function workerEv(ctx, expression) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const cdp = await workerCdp(ctx);
      return await cdp.ev(expression);
    } catch (e) {
      lastErr = e;
      if (e && e.isEvalError) throw e;
      if (ctx.workerCdp && ctx.workerCdp.closed) ctx.workerCdp = null;
      await sleep(350);
    }
  }
  throw lastErr || new Error('Service worker không phản hồi.');
}

/* ------------------------------------------------------------------ */
/* Page helpers                                                        */
/* ------------------------------------------------------------------ */

function onPageEvent(ctx, msg) {
  if (msg.method !== 'Page.javascriptDialogOpening') return;
  const d = msg.params || {};
  const message = String(d.message || '');
  const first = message.split('\n')[0];
  let accept = false;
  if (ctx.dialogMode === 'batch') accept = /Tự động gửi|Tiếp tục lượt tự động gửi/.test(message);
  ctx.lastDialog = { type: d.type, message, accepted: accept, at: Date.now() };
  log((accept ? 'Hộp thoại xác nhận: ' : 'Hộp thoại bị từ chối: ') + first);
  const cdp = ctx.pageCdp;
  if (cdp && !cdp.closed) cdp.send('Page.handleJavaScriptDialog', { accept }).catch(() => {});
}

async function connectPage(ctx) {
  const list = await listTargets(ctx.cfg.port);
  let target = ctx.pageTargetId ? list.find((t) => t.id === ctx.pageTargetId && t.type === 'page') : null;
  if (!target) {
    const pages = list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl && !/^chrome-extension:/.test(t.url || ''));
    // Prefer the clean about:blank tab over a restored edge://newtab or an old inbox tab.
    target = pages.find((t) => t.url === 'about:blank') ||
      pages.find((t) => /^https?:/.test(t.url || '')) ||
      pages.find((t) => !/^(chrome|edge|devtools|chrome-extension):/.test(t.url || '')) ||
      pages[0];
  }
  if (!target || !target.webSocketDebuggerUrl) throw new Error('Không tìm thấy tab trình duyệt của runner.');
  ctx.pageTargetId = target.id;
  const cdp = new CDP(target.webSocketDebuggerUrl, 'page', (m) => onPageEvent(ctx, m));
  ctx.pageCdp = cdp;
  await cdp.connect();
  await cdp.send('Page.enable');
  return cdp;
}

async function pageEv(ctx, expression) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (!ctx.pageCdp || ctx.pageCdp.closed) await connectPage(ctx);
      return await ctx.pageCdp.ev(expression);
    } catch (e) {
      lastErr = e;
      if (e && e.isEvalError) {
        const m = String(e.message || '');
        // "Execution context was destroyed" comes through as eval error while navigating.
        if (!/Execution context was destroyed|Cannot find context|Inspected target navigated/i.test(m)) throw e;
      }
      if (ctx.pageCdp && ctx.pageCdp.closed) ctx.pageCdp = null;
      await sleep(450);
    }
  }
  throw lastErr || new Error('Trang không phản hồi.');
}

async function getSnap(ctx) {
  return pageEv(ctx, `(() => {
    const h = document.getElementById('mtinbox-host');
    const sr = h && h.shadowRoot;
    if (!sr) return { host: !!h, shadow: false, ready: document.readyState, href: location.href, title: document.title };
    const panel = sr.querySelector('.mt-panel');
    const start = sr.querySelector('#mt-batch-start');
    const stop = sr.querySelector('#mt-batch-stop');
    const status = sr.querySelector('#mt-batch-status');
    const ev = sr.querySelector('#mt-event');
    const live = sr.querySelector('#mt-live-line');
    const io = sr.querySelector('#mt-io-status');
    const toasts = [...sr.querySelectorAll('.mt-toast')].filter((x) => !x.hidden).map((x) => x.textContent.trim());
    return {
      host: true, shadow: true, ready: document.readyState, href: location.href, title: document.title,
      panel: !!panel, open: !!(panel && !panel.hidden),
      stop: !!stop,
      startLabel: start ? start.textContent.trim() : '',
      startDisabled: start ? !!start.disabled : null,
      status: status ? status.textContent.trim() : '',
      event: ev ? ev.textContent.trim() : '',
      eventClass: ev ? ev.className : '',
      live: live ? live.textContent.trim() : '',
      version: (sr.querySelector('.mt-ver') || {}).textContent || '',
      io: io ? io.textContent.trim() : '',
      toast: toasts.join(' | ')
    };
  })()`);
}

async function waitFor(ctx, expression, timeoutMs, label) {
  const start = Date.now();
  let lastVal;
  let lastErr = '';
  while (Date.now() - start < timeoutMs) {
    if (ctx.stopRequested) throw stopError();
    try {
      lastVal = await pageEv(ctx, expression);
      if (lastVal) return lastVal;
    } catch (e) { lastErr = e.message; }
    await sleep(180);
  }
  throw new Error('Hết giờ chờ ' + (label || expression) + ' (giá trị cuối: ' + JSON.stringify(lastVal) + (lastErr ? ', lỗi: ' + lastErr : '') + ')');
}

function stopError() {
  const e = new Error('Đã dừng theo yêu cầu (Ctrl+C).');
  e.code = 'STOP';
  return e;
}

async function readExtensionState(ctx) {
  return workerEv(ctx, `chrome.storage.local.get(['mtinbox_state_v1']).then(r => {
    const s = r.mtinbox_state_v1 || {};
    return {
      template: s.template || '',
      batchCheckpoint: s.batchCheckpoint || null,
      activeId: s.activeId || null,
      panelOpen: !!s.panelOpen,
      batchDelaySec: Number(s.batchDelaySec) || 0,
      batchMax: Number(s.batchMax) || 0,
      customers: (s.customers || []).map(c => ({ id: c.id, name: c.name || '', status: c.status || 'pending', url: c.url || '', hasLoc: !!(c.locator && c.locator.key) }))
    };
  })`);
}

function countSent(state) {
  return (state.customers || []).filter((c) => c.status === 'sent').length;
}

async function waitForInbox(ctx) {
  const cfg = ctx.cfg;
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(cfg.inboxUrl);
  const loginDeadline = cfg.loginWaitMin > 0 ? Date.now() + cfg.loginWaitMin * 60000 : 0;
  let lastLog = 0;
  let loginLogged = false;
  let notLoginSince = 0;
  for (;;) {
    if (ctx.stopRequested) throw stopError();
    let info = null;
    try {
      info = await pageEv(ctx, `(() => ({
        href: location.href, ready: document.readyState,
        host: !!document.getElementById('mtinbox-host'),
        text: document.body ? String(document.body.innerText || '').slice(0, 300) : '',
        title: document.title
      }))()`);
    } catch (e) { info = null; }
    if (info && info.href && info.href !== 'about:blank') {
      const u = String(info.href);
      const loginish = !isLocal && (
        /\/login|login\.php|checkpoint|two_factor|\/recover/i.test(u) ||
        (!info.host && /đăng nhập|log in|login|tài khoản bị khóa|account restricted/i.test(info.text) && /facebook\.com/i.test(u))
      );
      if (info.host && !/\/login|login\.php|\/checkpoint/i.test(u)) return info;
      if (loginish) {
        if (cfg.mode === 'hidden') {
          throw new Error('Profile này chưa đăng nhập Facebook. Hãy chạy runner một lần ở chế độ hiển thị (--mode visible --dry-run --keep-open) để đăng nhập thủ công, rồi chạy lại chế độ ẩn.');
        }
        if (!loginLogged) {
          log('Chưa đăng nhập Facebook. Hãy đăng nhập trong cửa sổ Chromium vừa mở (runner không đọc/không lưu mật khẩu, không vượt 2FA).');
          loginLogged = true;
        }
        if (loginDeadline && Date.now() > loginDeadline) {
          throw new Error('Hết thời gian chờ đăng nhập (' + cfg.loginWaitMin + ' phút). Có thể tăng --login-wait-min hoặc đặt 0 để chờ mãi.');
        }
        notLoginSince = 0;
      } else if (!info.host) {
        if (!notLoginSince) notLoginSince = Date.now();
        const limit = isLocal ? 45000 : 60000;
        if (Date.now() - notLoginSince > limit) {
          throw new Error('Trang inbox chưa sẵn sàng hoặc không thấy panel mtinbox (URL: ' + u + '). Kiểm tra mạng/đăng nhập/giao diện Facebook; nếu đã đăng nhập mà vẫn không có panel, trình duyệt có thể không nạp extension khi chạy ẩn (thử Chromium/Edge hoặc --mode visible).');
        }
      } else {
        notLoginSince = 0;
      }
    }
    if (Date.now() - lastLog > 20000) {
      log('Đang chờ trang inbox & extension sẵn sàng... (' + ((info && info.href) || '?') + ')');
      lastLog = Date.now();
    }
    await sleep(700);
  }
}

async function openPanel(ctx) {
  let snap = await getSnap(ctx);
  for (let i = 0; i < 10 && !snap.panel; i++) { await sleep(300); snap = await getSnap(ctx); }
  if (!snap.panel) throw new Error('Không thấy panel mtinbox trong trang (content script chưa chạy trên trang này?).');
  if (snap.open) return snap;
  const tabs = await workerEv(ctx, `chrome.tabs.query({}).then(ts => ts.map(t => ({ id: t.id, url: t.url || '', active: !!t.active })))`);
  let want = null;
  try { want = new URL(snap.href || ctx.cfg.inboxUrl); } catch (e) {}
  let tab = tabs.find((t) => {
    if (!t || !t.id || /^chrome-extension:|^devtools:|^about:/.test(t.url || '')) return false;
    try {
      const u = new URL(t.url);
      return want && u.origin === want.origin && (u.pathname === want.pathname || t.url.includes('/inbox'));
    } catch (e) { return false; }
  });
  if (!tab) tab = tabs.find((t) => t.active && !/^chrome-extension:|^about:/.test(t.url || '')) || tabs.find((t) => !/^chrome-extension:|^about:/.test(t.url || ''));
  if (!tab) throw new Error('Không tìm thấy tab inbox trong cửa sổ runner: ' + JSON.stringify(tabs));
  const res = await workerEv(ctx, `mtInboxActionClick(${Number(tab.id)})`);
  if (!res || !res.ok) throw new Error('Không mở được panel qua service worker: ' + JSON.stringify(res));
  const start = Date.now();
  while (Date.now() - start < 8000) {
    snap = await getSnap(ctx);
    if (snap.open) return snap;
    await sleep(200);
  }
  throw new Error('Panel không mở sau khi gọi service worker (thử tải lại extension trong profile runner).');
}

async function clickTab(ctx, name) {
  const ok = await pageEv(ctx, `(() => {
    const sr = document.getElementById('mtinbox-host').shadowRoot;
    const b = sr.querySelector('button[data-tab=' + ${JSON.stringify(name)} + ']');
    if (!b) return false;
    b.click();
    return true;
  })()`);
  if (!ok) throw new Error('Không thấy tab "' + name + '" trong panel.');
}

async function importBackup(ctx) {
  const text = fs.readFileSync(ctx.cfg.importBackup, 'utf8');
  await clickTab(ctx, 'customers');
  await waitFor(ctx, `!!(document.getElementById('mtinbox-host').shadowRoot.querySelector('#mt-import-file'))`, 6000, 'ô nhập file backup');
  const res = await pageEv(ctx, `((text, name) => {
    const sr = document.getElementById('mtinbox-host').shadowRoot;
    const input = sr.querySelector('#mt-import-file');
    if (!input) return 'no-input';
    const dt = new DataTransfer();
    dt.items.add(new File([text], name, { type: 'application/json' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return 'ok';
  })(${JSON.stringify(text)}, ${JSON.stringify(path.basename(ctx.cfg.importBackup))})`);
  if (res !== 'ok') throw new Error('Không đưa được file backup vào panel: ' + res);
  const start = Date.now();
  while (Date.now() - start < 12000) {
    const io = await pageEv(ctx, `(() => { const el = document.getElementById('mtinbox-host').shadowRoot.querySelector('#mt-io-status'); return el ? el.textContent.trim() : ''; })()`);
    if (io.startsWith('Đã nhập')) { log('Đã nhập backup: ' + io); return; }
    if (io.startsWith('Không nhập') || io.startsWith('Không xuất')) throw new Error(io);
    await sleep(200);
  }
  throw new Error('Nhập backup chưa xác nhận được (không thấy “Đã nhập”).');
}

async function setBatchInputs(ctx) {
  await clickTab(ctx, 'compose');
  await waitFor(ctx, `!!(document.getElementById('mtinbox-host').shadowRoot.querySelector('#mt-batch-box'))`, 6000, 'mục tự động gửi');
  const ok = await pageEv(ctx, `((delay, max) => {
    const sr = document.getElementById('mtinbox-host').shadowRoot;
    function set(id, v) {
      const el = sr.querySelector(id);
      if (!el || el.disabled) return false;
      el.focus();
      el.value = String(v);
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    }
    return set('#mt-batch-delay', delay) && set('#mt-batch-max', max);
  })(${Number(ctx.cfg.delaySec)}, ${Number(ctx.cfg.maxPerCycle)})`);
  if (!ok) throw new Error('Không đặt được thời gian nghỉ / tối đa mỗi lượt (ô đang bị khoá?).');
  await sleep(300);
}

/* ------------------------------------------------------------------ */
/* Batch cycle                                                         */
/* ------------------------------------------------------------------ */

function isFinalEvent(t) {
  t = String(t || '');
  if (!t) return false;
  if (/^Đã gửi tự động xong/.test(t)) return true;
  if (/^Đã dừng tự động gửi/.test(t)) return true;
  if (/^Lượt tự động gửi trước đã bị dừng/.test(t)) return true;
  if (/Đã gửi \d+\/\d+ khách trong lượt này/.test(t)) return true;
  return false;
}

async function clickBatchStop(ctx) {
  try {
    return await pageEv(ctx, `(() => {
      const sr = document.getElementById('mtinbox-host').shadowRoot;
      const b = sr.querySelector('[data-action="batch-stop"]');
      if (b && !b.disabled) { b.click(); return true; }
      return false;
    })()`);
  } catch (e) { return false; }
}

async function runCycle(ctx) {
  const cfg = ctx.cfg;
  await openPanel(ctx);
  await setBatchInputs(ctx);
  let snap = await getSnap(ctx);
  let st = await readExtensionState(ctx);
  const beforeSent = countSent(st);
  const cp0 = st.batchCheckpoint;
  const nSent = st.customers.filter((c) => c.status === 'sent').length;
  const nPending = st.customers.filter((c) => c.status === 'pending').length;
  const nErr = st.customers.filter((c) => c.status === 'error').length;
  log('Trạng thái: ' + nSent + ' đã gửi, ' + nPending + ' chờ gửi' + (nErr ? ', ' + nErr + ' lỗi' : '') +
    (cp0 ? ', lượt dở còn ' + cp0.pendingIds.length + '/' + cp0.planned + ' khách' : '') + '.');
  log('Nút bắt đầu: “' + (snap.startLabel || '') + '”' + (snap.startDisabled ? ' (đang tắt)' : '') + '.');
  if (snap.version) log('Extension đang chạy: ' + snap.version);
  if (snap.startDisabled || !snap.startLabel || /Chưa có khách/.test(snap.startLabel)) {
    return { outcome: 'idle', event: snap.event, beforeSent, afterSent: beforeSent, delta: 0, next: snap, state: st };
  }
  if (cfg.dryRun) {
    return { outcome: 'dry-run', event: snap.event, beforeSent, afterSent: beforeSent, delta: 0, next: snap, state: st };
  }

  ctx.dialogMode = 'batch';
  ctx.lastDialog = null;
  const clicked = await pageEv(ctx, `(() => {
    const sr = document.getElementById('mtinbox-host').shadowRoot;
    const b = sr.querySelector('#mt-batch-start');
    if (!b || b.disabled) return false;
    b.click();
    return true;
  })()`);
  if (!clicked) { ctx.dialogMode = 'normal'; throw new Error('Không bấm được nút bắt đầu tự động gửi.'); }

  let active = false;
  const activeDeadline = Date.now() + 14000;
  while (Date.now() < activeDeadline) {
    let s = null;
    try { s = await getSnap(ctx); } catch (e) { s = null; }
    if (s && s.stop) { active = true; break; }
    const dlg = ctx.lastDialog;
    if (dlg && !dlg.accepted) {
      ctx.dialogMode = 'normal';
      return { outcome: 'not-started', event: 'Hộp thoại xác nhận bị từ chối: ' + dlg.message.split('\n')[0], beforeSent, afterSent: beforeSent, delta: 0, next: snap, state: st };
    }
    await sleep(300);
  }
  if (!active) {
    ctx.dialogMode = 'normal';
    const s = await getSnap(ctx);
    return { outcome: 'not-started', event: (s.event || s.toast || 'Không thấy nút “Dừng tự động” sau khi bắt đầu.') + (s.toast ? ' | Toast: ' + s.toast : ''), beforeSent, afterSent: beforeSent, delta: 0, next: s, state: st };
  }
  ctx.dialogMode = 'normal';
  log('Đã bắt đầu lượt tự động gửi.');

  const pollStart = Date.now();
  const MAX_CYCLE_MS = 8 * 60 * 60 * 1000;
  let finalSnap = null;
  let idleSince = 0;
  let notReadySince = 0;
  let lastHref = snap.href || '';
  let lastProgressKey = '';
  let lastStatusLogged = '';
  let stopByQuiet = false;
  let stopBySignal = false;

  while (Date.now() - pollStart < MAX_CYCLE_MS) {
    const now = new Date();
    if (!stopByQuiet && cfg.quietHours && inQuiet(cfg, now)) {
      stopByQuiet = true;
      log('Đến giờ nghỉ (' + cfg.quietStart + '–' + cfg.quietEnd + '): bấm “Dừng tự động” sau khách hiện tại (tiến độ được lưu).');
      await clickBatchStop(ctx);
    }
    if (!stopBySignal && ctx.stopRequested) {
      stopBySignal = true;
      log('Nhận yêu cầu dừng: bấm “Dừng tự động” sau khách hiện tại (nếu đã bấm Gửi thì chờ xác nhận).');
      await clickBatchStop(ctx);
    }

    let s = null;
    let st2 = null;
    try { s = await getSnap(ctx); } catch (e) { s = null; }
    if (!s || !s.host) {
      if (!notReadySince) notReadySince = Date.now();
      if (Date.now() - notReadySince > 45000) {
        finalSnap = { host: false, event: 'Trang không tải được sau khi chuyển hội thoại (quá 45 giây).', stop: false, startLabel: '', startDisabled: null, status: '', toast: '' };
        break;
      }
      idleSince = 0;
      await sleep(1000);
      continue;
    }
    notReadySince = 0;
    if (s.href !== lastHref) {
      if (lastHref) log('Trang chuyển hội thoại: ' + s.href);
      lastHref = s.href;
    }

    if (s.stop) {
      idleSince = 0;
      if (s.status && /Đang tự động gửi/.test(s.status)) {
        const head = s.status.split('.')[0];
        if (head !== lastStatusLogged) { lastStatusLogged = head; log(head + '.'); }
      }
      try { st2 = await readExtensionState(ctx); } catch (e) { st2 = null; }
      if (st2 && st2.batchCheckpoint) {
        const cp = st2.batchCheckpoint;
        const key = cp.sent + '/' + cp.planned + '|' + cp.pendingIds.length;
        if (key !== lastProgressKey) {
          lastProgressKey = key;
          const activeCust = st2.customers.find((c) => c.id === st2.activeId);
          log('Tiến độ: đã gửi ' + cp.sent + '/' + cp.planned + ' trong lượt, còn ' + cp.pendingIds.length + ' khách' + (activeCust ? ' (đang ở: ' + activeCust.name + ')' : '') + '.');
        }
      }
    } else {
      const fin = isFinalEvent(s.event) || (s.startDisabled === false && !!s.startLabel && !/Chưa có khách/.test(s.startLabel));
      if (fin) {
        if (!idleSince) idleSince = Date.now();
        if (Date.now() - idleSince >= 2200) { finalSnap = s; break; }
      } else {
        idleSince = 0;
      }
    }
    await sleep(1000);
  }

  if (!finalSnap) {
    await clickBatchStop(ctx);
    throw new Error('Lượt tự động gửi chạy quá lâu (> 8 giờ) — đã bấm dừng. Tiến độ được lưu để tiếp tục.');
  }

  await sleep(300);
  let afterSt = null;
  for (let i = 0; i < 4; i++) {
    try { afterSt = await readExtensionState(ctx); break; } catch (e) { await sleep(400); }
  }
  if (!afterSt) afterSt = st;
  const afterSent = countSent(afterSt);
  const delta = Math.max(0, afterSent - beforeSent);
  const event = finalSnap.event || '';
  let outcome = 'error';
  if (/^Đã gửi tự động xong/.test(event)) outcome = 'done';
  else if (/^Đã dừng tự động gửi/.test(event)) outcome = 'cancelled';
  log('Kết thúc lượt (' + outcome + '): ' + (event || '(không có thông báo)'));
  return { outcome, event, beforeSent, afterSent, delta, next: finalSnap, state: afterSt, quietStop: stopByQuiet, signalStop: stopBySignal };
}

/* ------------------------------------------------------------------ */
/* Scheduling helpers                                                  */
/* ------------------------------------------------------------------ */

async function interruptibleSleep(ctx, ms) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (ctx.stopRequested) return;
    await sleep(Math.min(1000, end - Date.now()));
  }
}

async function waitForWindow(ctx, runState) {
  const cfg = ctx.cfg;
  let loggedKey = '';
  for (;;) {
    if (ctx.stopRequested) return false;
    resetDayIfNeeded(runState);
    const now = new Date();
    if (cfg.quietHours && inQuiet(cfg, now)) {
      const until = quietUntil(cfg, now);
      const key = 'quiet-' + until.getTime();
      if (loggedKey !== key) {
        log('Đang trong giờ nghỉ (' + cfg.quietStart + '–' + cfg.quietEnd + '), chờ đến ' + fmtClock(until) + ' ngày ' + until.toLocaleDateString('vi-VN') + '.');
        loggedKey = key;
      }
      await interruptibleSleep(ctx, Math.min(30000, Math.max(1000, until.getTime() - Date.now())));
      continue;
    }
    if (cfg.dailyCap > 0 && runState.sentToday >= cfg.dailyCap) {
      if (cfg.cycles === 1) {
        log('Đã đạt giới hạn ' + cfg.dailyCap + ' tin/ngày (hôm nay đã gửi ' + runState.sentToday + ') — kết thúc vì chỉ chạy 1 lượt.');
        return false;
      }
      const next = new Date(now);
      next.setHours(24, 0, 0, 0);
      const key = 'cap-' + todayKey(now);
      if (loggedKey !== key) {
        log('Đã đạt giới hạn ' + cfg.dailyCap + ' tin/ngày (hôm nay đã gửi ' + runState.sentToday + '). Chờ qua ngày mới để gửi tiếp...');
        loggedKey = key;
      }
      await interruptibleSleep(ctx, Math.min(60000, Math.max(1000, next.getTime() - Date.now() + 1500)));
      continue;
    }
    return true;
  }
}

/* ------------------------------------------------------------------ */
/* Close browser + main                                                */
/* ------------------------------------------------------------------ */

async function closeBrowser(ctx) {
  try {
    if (ctx.pageCdp) ctx.pageCdp.close();
    if (ctx.workerCdp) ctx.workerCdp.close();
  } catch (e) {}
  if (!ctx.child || ctx.child.exitCode !== null) return;
  try {
    const ver = await fetchJson('http://127.0.0.1:' + ctx.cfg.port + '/json/version');
    if (ver && ver.webSocketDebuggerUrl) {
      const b = new CDP(ver.webSocketDebuggerUrl, 'browser', null, false);
      await b.connect();
      await b.send('Browser.close').catch(() => {});
      b.close();
    }
  } catch (e) {}
  await Promise.race([new Promise((r) => ctx.child.once('exit', r)), sleep(3000)]);
  if (ctx.child.exitCode === null) {
    try { ctx.child.kill(); } catch (e) {}
    await sleep(500);
  }
}

async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  if (cfg.help) { console.log(HELP); return 0; }
  cfg.browserPath = pickBrowser(cfg);
  LOG_FILE = cfg.logFile;
  fs.mkdirSync(cfg.baseDir, { recursive: true });
  fs.mkdirSync(cfg.profile, { recursive: true });
  try { if (fs.existsSync(cfg.logFile) && fs.statSync(cfg.logFile).size > 5 * 1024 * 1024) fs.renameSync(cfg.logFile, cfg.logFile + '.old'); } catch (e) {}
  acquireLock(cfg);

  const ctx = {
    cfg,
    child: null,
    pageCdp: null,
    workerCdp: null,
    pageTargetId: '',
    extId: '',
    dialogMode: 'normal',
    lastDialog: null,
    stopRequested: false,
    runState: loadRunnerState(cfg.stateFile)
  };
  const runState = ctx.runState;

  process.on('SIGINT', () => {
    if (ctx.stopRequested) {
      log('Ctrl+C lần hai — đóng trình duyệt và thoát ngay.');
      closeBrowser(ctx).finally(() => { releaseLock(cfg); saveRunnerState(cfg.stateFile, runState); process.exit(130); });
      return;
    }
    ctx.stopRequested = true;
    log('Nhận Ctrl+C: sẽ dừng sau bước hiện tại (bấm “Dừng tự động”, chờ xác nhận nếu đã bấm Gửi). Nhấn Ctrl+C lần nữa để thoát ngay.');
  });
  process.on('SIGTERM', () => { ctx.stopRequested = true; });

  let exitCode = 0;
  log('mtinbox runner v' + RUNNER_VERSION + ' — chế độ ' + cfg.mode + ', trình duyệt ' + path.basename(cfg.browserPath) +
    ', profile ' + cfg.profile + '.');
  log('Cấu hình: nghỉ ' + cfg.delaySec + 's/tin, tối đa ' + (cfg.maxPerCycle === 0 ? 'tất cả' : cfg.maxPerCycle) + ' khách/lượt, ' +
    (cfg.cycles === 0 ? 'không giới hạn lượt' : cfg.cycles + ' lượt') + ', giới hạn ngày ' + (cfg.dailyCap === 0 ? 'không' : cfg.dailyCap + ' tin') +
    ', giờ nghỉ ' + (cfg.quietHours ? cfg.quietStart + '–' + cfg.quietEnd : 'tắt') + (cfg.dryRun ? ', DRY-RUN (không gửi)' : '') + '.');

  try {
    if (cfg.importBackup && !fs.existsSync(cfg.importBackup)) throw new Error('Không thấy file backup: ' + cfg.importBackup);
    ctx.child = launchBrowser(cfg);
    ctx.child.on('exit', () => {});
    await waitForDevtools(cfg.port, ctx.child);
    await connectPage(ctx);
    // Close any extra page tabs the browser may have restored (old inbox, newtab…)
    // so only the runner's own tab can ever send or auto-resume a batch.
    try {
      const others = (await listTargets(cfg.port)).filter((t) => t.type === 'page' && t.id !== ctx.pageTargetId);
      for (const t of others) {
        try { await fetch('http://127.0.0.1:' + cfg.port + '/json/close/' + t.id); } catch (e) {}
      }
    } catch (e) {}
    await ctx.pageCdp.send('Page.navigate', { url: cfg.inboxUrl }).catch(() => {});
    log('Đã mở trang inbox: ' + cfg.inboxUrl);
    await waitForInbox(ctx);
    await openPanel(ctx);
    if (cfg.importBackup) await importBackup(ctx);

    let cyclesStarted = 0;
    let errorStreak = 0;
    while (!ctx.stopRequested) {
      if (cfg.cycles > 0 && cyclesStarted >= cfg.cycles) {
        log('Đã chạy đủ ' + cfg.cycles + ' lượt theo cấu hình.');
        break;
      }
      const allowed = await waitForWindow(ctx, runState);
      if (!allowed) break;
      if (ctx.stopRequested) break;

      const res = await runCycle(ctx);
      runState.lastRunAt = new Date().toISOString();
      runState.lastOutcome = res.outcome;
      saveRunnerState(cfg.stateFile, runState);

      if (res.outcome === 'dry-run') {
        log('--dry-run: chưa bấm gửi gì. Nút hiện tại: “' + (res.next.startLabel || '') + '”.' + (res.state.batchCheckpoint ? ' Lượt dở còn ' + res.state.batchCheckpoint.pendingIds.length + ' khách.' : ''));
        break;
      }
      if (res.outcome === 'idle') {
        log('Không còn khách chờ gửi tự động — không có gì để gửi.');
        break;
      }
      if (res.outcome === 'not-started') {
        errorStreak += 1;
        exitCode = 2;
        log('Chưa bắt đầu được lượt gửi: ' + res.event);
        if (errorStreak >= 3) {
          log('Đã thử 3 lần không bắt đầu được — dừng hẳn để tránh lặp.');
          cyclesStarted += 1;
          break;
        }
        if (cfg.cycles === 1) { cyclesStarted += 1; break; }
        log('Tạm nghỉ ' + cfg.errorBackoffMin + ' phút rồi thử lại...');
        await interruptibleSleep(ctx, cfg.errorBackoffMin * 60000);
        cyclesStarted += 1;
        continue;
      }

      if (res.delta > 0) {
        resetDayIfNeeded(runState);
        runState.sentToday += res.delta;
        runState.totalSent += res.delta;
        saveRunnerState(cfg.stateFile, runState);
      }
      log('Lượt này gửi thêm ' + res.delta + ' khách (hôm nay ' + runState.sentToday + (cfg.dailyCap ? '/' + cfg.dailyCap : '') + ', tổng ' + runState.totalSent + ').');

      if (res.outcome === 'done') {
        errorStreak = 0;
        exitCode = 0;
        cyclesStarted += 1;
        const more = res.next && res.next.startDisabled === false && res.next.startLabel && !/Chưa có khách/.test(res.next.startLabel);
        if (!more) {
          log('Đã gửi xong toàn bộ khách chờ gửi trong danh sách.');
          break;
        }
        if (cfg.cycles > 0 && cyclesStarted >= cfg.cycles) {
          log('Hết ' + cfg.cycles + ' lượt cấu hình; vẫn còn khách chờ gửi — chạy lại runner để gửi tiếp.');
          break;
        }
        log('Còn khách chờ gửi (nút: “' + res.next.startLabel + '”).');
        const waitMs = Math.max(0, cfg.cooldownMin * 60000);
        if (waitMs > 0) {
          log('Nghỉ ' + cfg.cooldownMin + ' phút trước lượt kế tiếp...');
          await interruptibleSleep(ctx, waitMs);
        }
        continue;
      }

      if (res.outcome === 'cancelled') {
        errorStreak = 0;
        exitCode = 0;
        if (res.signalStop) {
          log('Đã dừng theo yêu cầu (Ctrl+C).');
          break;
        }
        if (res.quietStop) {
          // Lượt bị ngắt vì giờ nghỉ chưa tính là đã xong: sau giờ nghỉ sẽ chạy tiếp.
          const remain = res.state && res.state.batchCheckpoint ? res.state.batchCheckpoint.pendingIds.length : 0;
          log('Đã dừng vì đến giờ nghỉ; còn ' + remain + ' khách trong lượt đã lưu. Sẽ tiếp tục sau giờ nghỉ.');
          continue;
        }
        cyclesStarted += 1;
        const remain = res.state && res.state.batchCheckpoint ? res.state.batchCheckpoint.pendingIds.length : 0;
        log('Lượt bị dừng (nút Dừng hoặc trang bị tải lại). Còn ' + remain + ' khách được lưu để tiếp tục lần sau.');
        break;
      }

      // error / anomaly
      errorStreak += 1;
      exitCode = 2;
      cyclesStarted += 1;
      log('Lượt gặp bất thường và đã tự dừng: ' + (res.event || '(không rõ)'));
      if (res.state && res.state.batchCheckpoint) {
        log('Còn ' + res.state.batchCheckpoint.pendingIds.length + ' khách trong lượt đã lưu. Khách đã bấm Gửi nhưng chưa xác nhận (nếu có) đã được đánh dấu “Lỗi” để không gửi trùng.');
      }
      if (cfg.cycles === 1) break;
      if (errorStreak >= 3) {
        log('Đã gặp bất thường 3 lần liên tiếp — dừng hẳn để tránh lặp. Kiểm tra Facebook rồi chạy lại.');
        break;
      }
      log('Tạm nghỉ ' + cfg.errorBackoffMin + ' phút rồi thử tiếp phần còn lại...');
      await interruptibleSleep(ctx, cfg.errorBackoffMin * 60000);
    }
  } catch (e) {
    if (e && e.code === 'STOP') {
      exitCode = 0;
      log('Đã dừng theo yêu cầu.');
    } else {
      exitCode = 1;
      log('LỖI: ' + (e && e.message ? e.message : e));
    }
  } finally {
    if (cfg.keepOpen && ctx.child && ctx.child.exitCode === null) {
      log('Giữ trình duyệt mở (--keep-open). Đóng cửa sổ trình duyệt để thoát runner.');
      await new Promise((resolve) => {
        if (!ctx.child || ctx.child.exitCode !== null) return resolve();
        ctx.child.once('exit', resolve);
      });
    } else {
      await closeBrowser(ctx);
    }
    releaseLock(cfg);
    saveRunnerState(cfg.stateFile, runState);
    log('Kết thúc runner (mã ' + exitCode + ').');
  }
  return exitCode;
}

main().then((code) => { process.exit(code); }).catch((e) => {
  console.error('mtinbox runner lỗi khởi động: ' + (e && e.message ? e.message : e));
  process.exit(1);
});
