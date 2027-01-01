// Quét khách đã nhắn tin qua Graph API (phân trang cursor + khử trùng PSID).
import http from 'node:http';
import { spawn } from 'node:child_process';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXE = process.env.MTINBOX_EXE || path.join(__dirname, '..', 'dist', 'mtinbox.exe');
const PAGE = '778899';
let reqCount = 0;

function conv(upd, uid, name) {
  return { updated_time: upd, participants: { data: [
    { id: PAGE, name: 'Page cua toi' }, { id: String(uid), name } ] } };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('content-type', 'application/json');
  if (u.pathname === '/' + PAGE + '/conversations') {
    reqCount++;
    const after = u.searchParams.get('after');
    if (!after) {
      res.end(JSON.stringify({ data: [conv('2026-12-31T10:00:00+0000', 1001, 'Khach A'),
                                       conv('2026-12-30T09:00:00+0000', 1002, 'Khach B')],
                               paging: { cursors: { after: 'CUR1' } } }));
    } else if (after === 'CUR1') {
      res.end(JSON.stringify({ data: [conv('2026-12-29T08:00:00+0000', 1003, 'Khach C'),
                                       conv('2026-12-28T07:00:00+0000', 1001, 'Khach A trung')] }));
    } else { res.end(JSON.stringify({ data: [] })); }
    return;
  }
  res.statusCode = 404; res.end(JSON.stringify({ error: { code: 100, message: 'no route ' + u.pathname } }));
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = 'http://127.0.0.1:' + port;

const out = await new Promise((resolve) => {
  const ch = spawn(EXE, ['--list-conversations', '--token', 'PAGETOKEN', '--page-id', PAGE, '--graph-base', base], { encoding: 'utf8' });
  let so = '', se = '';
  ch.stdout.on('data', (d) => { so += d; });
  ch.stderr.on('data', (d) => { se += d; });
  const timer = setTimeout(() => { ch.kill(); }, 30000);
  ch.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout: so, stderr: se }); });
});
server.close();

const stdout = (out.stdout || '') + '\n' + (out.stderr || '');
assert.equal(out.status, 0, 'exit 0\n' + stdout);
assert.match(stdout, /Tim thay 3 khach/, 'ra 3 khach (khu trung PSID 1001)\n' + stdout);
for (const psid of ['1001', '1002', '1003']) assert.ok(stdout.includes(psid), 'co PSID ' + psid + '\n' + stdout);
assert.equal(reqCount, 2, 'lat dung 2 trang bang cursor, nhan duoc ' + reqCount);
console.log('OK  Quet qua Graph API: lat het trang bang cursor, khu trung PSID, ra dung 3 khach (' + reqCount + ' request)');
console.log('1 conversations check passed');
