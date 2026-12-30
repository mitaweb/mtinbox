// Build dist/mtinbox.exe (self-contained Windows GUI app, no Node.js/npm needed
// at runtime). Uses the C# compiler that ships with .NET Framework 4.x on Windows.
//
// Usage: node build/build-exe.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'mtinbox');
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'dist');
const VERSION = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8')).version;

function walk(dir, rel = '') {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const r = rel ? rel + '/' + name : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...walk(full, r));
    else out.push({ full, rel: r });
  }
  return out;
}

function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  const probe = spawnSync('where', ['csc.exe'], { encoding: 'utf8' });
  if (probe.status === 0) return probe.stdout.split(/\r?\n/)[0].trim();
  throw new Error('Không tìm thấy csc.exe (.NET Framework 4.x). Cần Windows có .NET Framework 4.x.');
}

fs.mkdirSync(BUILD, { recursive: true });
fs.mkdirSync(DIST, { recursive: true });

// 1. Embed the extension files (base64 inside JSON) so the exe extracts them at runtime.
const files = {};
for (const f of walk(EXT)) {
  if (f.rel === 'README.md' || f.rel.endsWith('.md')) continue; // docs not needed at runtime
  files[f.rel] = fs.readFileSync(f.full).toString('base64');
}
const bundle = { version: VERSION, files };
const bundlePath = path.join(BUILD, 'ext-bundle.json');
fs.writeFileSync(bundlePath, JSON.stringify(bundle));

// 2. Build a small .ico from icons/icon128.png (PNG-compressed ICO entry).
const png = fs.readFileSync(path.join(EXT, 'icons', 'icon128.png'));
const ico = Buffer.alloc(6 + 16);
ico.writeUInt16LE(0, 0);
ico.writeUInt16LE(1, 2);
ico.writeUInt16LE(1, 4);
ico.writeUInt8(128, 6);
ico.writeUInt8(128, 7);
ico.writeUInt8(0, 8);
ico.writeUInt8(0, 9);
ico.writeUInt16LE(1, 10);
ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14);
ico.writeUInt32LE(22, 18);
const icoPath = path.join(BUILD, 'mtinbox.ico');
fs.writeFileSync(icoPath, Buffer.concat([ico, png]));

// 3. Compile.
const csc = findCsc();
const outExe = path.join(DIST, 'mtinbox.exe');
const args = [
  '/nologo',
  '/target:winexe',
  '/optimize+',
  '/codepage:65001',
  '/platform:anycpu',
  '/out:' + outExe,
  '/r:System.dll',
  '/r:System.Core.dll',
  '/r:System.Windows.Forms.dll',
  '/r:System.Drawing.dll',
  '/r:System.Web.Extensions.dll',
  '/resource:' + bundlePath + ',ext.bundle.json',
  '/win32icon:' + icoPath,
  path.join(ROOT, 'app', 'Cdp.cs'),
  path.join(ROOT, 'app', 'RunnerEngine.cs'),
  path.join(ROOT, 'app', 'MainForm.cs'),
  path.join(ROOT, 'app', 'Program.cs')
];
const res = spawnSync(csc, args, { stdio: 'inherit' });
if (res.status !== 0) {
  console.error('Biên dịch thất bại (mã ' + res.status + ').');
  process.exit(res.status || 1);
}
const sizeKb = Math.round(fs.statSync(outExe).size / 1024);
console.log('Đã tạo ' + path.relative(ROOT, outExe) + ' (' + sizeKb + ' KB, mtinbox v' + VERSION + ', ' + Object.keys(files).length + ' file extension nhúng).');
