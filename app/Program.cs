// Entry point of mtinbox.exe. With no arguments it opens the settings window;
// with arguments it runs the same CLI as runner/mtinbox-runner.mjs (useful for
// Task Scheduler and automated tests). There are no token/cookie arguments.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace MtInbox
{
    static class Program
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AttachConsole(int processId);

        private const string HelpText =
@"mtinbox runner v0.7.0 (ban .exe) - tu dong gui mtinbox trong Chromium/Edge RIENG

CACH DUNG
  mtinbox.exe
      Mo cua so cai dat (nhap thong so, dang nhap, chay thu, bat dau chay, dung).
  mtinbox.exe --mode visible --dry-run --keep-open
      Mo cua so Chromium rieng de dang nhap Facebook thu cong + chuan bi du lieu.
  mtinbox.exe --mode hidden --cycles 0
      Chay an 24/7 voi profile rieng, gio nghi, gioi han ngay, luu checkpoint.

TUY CHON CHINH
  --mode visible|hidden     Mac dinh visible. hidden = Chromium/Edge headless.
  --cycles N                So luot toi da (mac dinh 1). 0 = khong gioi han (24/7).
  --delay-sec N             Nghi giua moi tin, 3-300 giay (mac dinh 6).
  --max-per-cycle N         Toi da moi luot, 0 = tat ca (mac dinh 30, toi da 5000).
  --daily-cap N             Toi da tin/ngay (mac dinh 150, 0 = khong gioi han).
  --cooldown-min N          Nghi giua cac luot (mac dinh 20 phut).
  --error-backoff-min N     Nghi sau bat thuong (mac dinh 15 phut).
  --quiet-start HH:MM       Bat dau gio nghi (mac dinh 22:00).
  --quiet-end HH:MM         Ket thuc gio nghi (mac dinh 07:00).
  --no-quiet-hours          Tat gio nghi.
  --import-backup FILE.json Nhap backup qua panel truoc khi gui.
  --dry-run                 Chi mo panel, in trang thai, KHONG bam gui.
  --keep-open               Giu trinh duyet mo sau khi xong.
  --inbox-url URL           Trang inbox (mac dinh .../latest/inbox/all/).
  --browser PATH            Duong dan Chromium/Edge/Chrome.
  --extension DIR           Thu muc extension (mac dinh: extension nhung trong .exe).
  --profile DIR             Profile rieng (mac dinh ~/.mtinbox-runner/profile).
  --port N                  Cong DevTools noi bo (mac dinh 9333).
  --log-file FILE           File log (mac dinh ~/.mtinbox-runner/runner.log).
  --state-file FILE         File trang thai (mac dinh ~/.mtinbox-runner/runner-state.json).
  --login-wait-min N        Thoi gian cho dang nhap thu cong (mac dinh 10; 0 = cho mai).
  --token TOKEN             Gui bang token Facebook (Graph API), khong can Meta app.
  --token-file FILE         Doc token tu file (UTF-8).
  --page-id ID              Page ID (tuy chon; trong = lay tu token).
  --list-pages              In danh sach Page co the gui cua token (kiem tra).
  --cookie STRING           Cookie dang nhap Facebook (tuy chon) cho profile rieng.
  --cookie-file FILE        Doc cookie tu file (UTF-8).
  --graph-base URL          Chi dung cho test (mac dinh https://graph.facebook.com/v21.0).
  --help                    Hien huong dan nay.

AN TOAN
  Co the nhap token Facebook (--token/--token-file) de gui bang Graph API, va cookie (--cookie/--cookie-file) de dang nhap san profile rieng. Token/cookie khong ghi vao log/state. Phan mem chi dieu khien trinh
  duyet rieng da dang nhap thu cong qua UI Facebook, khong goi API noi bo, khong
  ne phat hien, khong vuot CAPTCHA/2FA. Gui tu dong so luong lon co the bi Meta
  gioi han tan suat hoac khoa tinh nang nhan tin - hay chay thu 2 khach truoc.
";

        [STAThread]
        static int Main(string[] args)
        {
            if (args != null && args.Length > 0) return RunCli(args);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
            return 0;
        }

        private static int RunCli(string[] args)
        {
            try { AttachConsole(-1); } catch { }
            try { Console.OutputEncoding = Encoding.UTF8; } catch { }
            try
            {
                RunnerConfig c = ParseArgs(args);
                if (c == null) return 0; // --help
                string error = Validate(c);
                if (error != null) { Console.Error.WriteLine("Loi: " + error); return 1; }
                if (c.ListPagesOnly)
                {
                    if (string.IsNullOrEmpty(c.Token)) { Console.Error.WriteLine("Loi: --list-pages can --token hoac --token-file."); return 1; }
                    try
                    {
                        List<GraphPage> pages = GraphApi.ListPages(c.Token, c.GraphBase);
                        Console.WriteLine("Tim thay " + pages.Count + " Page co the gui:");
                        foreach (GraphPage p in pages) Console.WriteLine("  - " + p.ToString());
                        return 0;
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine("Loi: " + ex.Message);
                        return 1;
                    }
                }
                if (c.ListConversationsOnly)
                {
                    if (string.IsNullOrEmpty(c.Token)) { Console.Error.WriteLine("Loi: --list-conversations can --token hoac --token-file."); return 1; }
                    try
                    {
                        List<GraphCustomer> cs = GraphApi.ListConversations(c.Token, c.PageId, c.GraphBase);
                        Console.WriteLine("Tim thay " + cs.Count + " khach da nhan tin:");
                        foreach (GraphCustomer gc in cs) Console.WriteLine("  - " + gc.Psid + " | " + gc.Name);
                        return 0;
                    }
                    catch (Exception ex)
                    {
                        Console.Error.WriteLine("Loi: " + ex.Message);
                        return 1;
                    }
                }
                bool usingEmbedded = c.Extension == "" || c.Extension == "@embedded";
                c.Profile = Path.GetFullPath(c.Profile);
                c.BaseDir = Path.GetDirectoryName(c.Profile);
                if (usingEmbedded) c.Extension = Path.Combine(c.BaseDir, "extension");
                c.Extension = Path.GetFullPath(c.Extension);
                c.LockFile = Path.Combine(c.BaseDir, "runner.lock");
                c.LogFile = Path.GetFullPath(c.LogFile);
                c.StateFile = Path.GetFullPath(c.StateFile);
                if (!string.IsNullOrEmpty(c.ImportBackup)) c.ImportBackup = Path.GetFullPath(c.ImportBackup);
                if (usingEmbedded)
                {
                    try { ExtensionBundle.Ensure(c.Extension, RunnerEngine.RunnerVersion); }
                    catch (Exception ex) { Console.Error.WriteLine("Loi giai nen extension: " + ex.Message); return 1; }
                }
                if (c.PrepareOnly)
                {
                    Console.WriteLine("Da chuan bi extension: " + c.Extension);
                    return 0;
                }
                RunnerEngine eng = new RunnerEngine(c, delegate(string line) { try { Console.WriteLine(line); } catch { } });
                return eng.Run();
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("mtinbox runner loi khoi dong: " + ex.Message); } catch { }
                return 1;
            }
        }

        private static RunnerConfig ParseArgs(string[] argv)
        {
            RunnerConfig c = RunnerConfig.CreateDefault();
            c.Extension = "@embedded";
            bool extSet = false;
            for (int i = 0; i < argv.Length; i++)
            {
                string a = argv[i];
                if (a == "--help" || a == "-h") { Console.WriteLine(HelpText); return null; }
                if (!a.StartsWith("--")) throw new Exception("Tham số không hợp lệ: " + a + " (xem --help)");
                string inline = null;
                int eq = a.IndexOf('=');
                if (eq != -1) { inline = a.Substring(eq + 1); a = a.Substring(0, eq); }
                string name = a.Substring(2);
                if (name == "hidden") { c.Mode = "hidden"; continue; }
                if (name == "visible") { c.Mode = "visible"; continue; }
                if (name == "dry-run") { c.DryRun = true; continue; }
                if (name == "keep-open") { c.KeepOpen = true; continue; }
                if (name == "no-quiet-hours") { c.QuietHours = false; continue; }
                if (name == "quiet-hours") { c.QuietHours = true; continue; }
                if (name == "prepare-only") { c.PrepareOnly = true; continue; }
                if (name == "list-pages") { c.ListPagesOnly = true; continue; }
                if (name == "list-conversations") { c.ListConversationsOnly = true; continue; }
                bool isStr = name == "browser" || name == "profile" || name == "extension" || name == "inbox-url" || name == "mode" || name == "quiet-start" || name == "quiet-end" || name == "import-backup" || name == "log-file" || name == "state-file" || name == "token" || name == "token-file" || name == "page-id" || name == "cookie" || name == "cookie-file" || name == "graph-base";
                bool isNum = name == "port" || name == "delay-sec" || name == "max-per-cycle" || name == "cycles" || name == "daily-cap" || name == "cooldown-min" || name == "error-backoff-min" || name == "login-wait-min";
                if (!isStr && !isNum) throw new Exception("Tham số không hợp lệ: " + a + " (xem --help)");
                string val = inline;
                if (val == null)
                {
                    i++;
                    if (i >= argv.Length) throw new Exception("Thiếu giá trị cho --" + name);
                    val = argv[i];
                }
                if (isNum)
                {
                    int n;
                    if (!int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out n))
                        throw new Exception("--" + name + " phải là số, nhận: " + val);
                    switch (name)
                    {
                        case "port": c.Port = n; break;
                        case "delay-sec": c.DelaySec = n; break;
                        case "max-per-cycle": c.MaxPerCycle = n; break;
                        case "cycles": c.Cycles = n; break;
                        case "daily-cap": c.DailyCap = n; break;
                        case "cooldown-min": c.CooldownMin = n; break;
                        case "error-backoff-min": c.ErrorBackoffMin = n; break;
                        case "login-wait-min": c.LoginWaitMin = n; break;
                    }
                }
                else
                {
                    switch (name)
                    {
                        case "browser": c.Browser = val; break;
                        case "profile": c.Profile = val; break;
                        case "extension": c.Extension = val; extSet = true; break;
                        case "inbox-url": c.InboxUrl = val; break;
                        case "mode": c.Mode = val; break;
                        case "quiet-start": c.QuietStart = val; break;
                        case "quiet-end": c.QuietEnd = val; break;
                        case "import-backup": c.ImportBackup = val; break;
                        case "log-file": c.LogFile = val; break;
                        case "state-file": c.StateFile = val; break;
                        case "token": c.Token = val.Trim(); break;
                        case "token-file": c.Token = ReadSecretFile(val, "token"); break;
                        case "page-id": c.PageId = Regex.Replace(val ?? "", "[^0-9]", ""); break;
                        case "cookie": c.Cookie = val.Trim(); break;
                        case "cookie-file": c.Cookie = ReadSecretFile(val, "cookie"); break;
                        case "graph-base": c.GraphBase = (val ?? "").Trim().TrimEnd('/'); break;
                    }
                }
            }
            if (!extSet) c.Extension = "@embedded";
            return c;
        }

        private static string ReadSecretFile(string file, string label)
        {
            if (string.IsNullOrEmpty(file) || !File.Exists(file)) throw new Exception("Không thấy file " + label + ": " + file);
            return File.ReadAllText(file, Encoding.UTF8).Trim();
        }

        private static string Validate(RunnerConfig c)
        {
            if (c.Mode != "visible" && c.Mode != "hidden") return "--mode phải là visible hoặc hidden.";
            if (!Regex.IsMatch(c.InboxUrl ?? "", "^https?://", RegexOptions.IgnoreCase)) return "--inbox-url phải là http(s) URL.";
            if (!(c.Port >= 1024 && c.Port <= 65535)) return "--port phải trong khoảng 1024–65535.";
            if (!(c.DelaySec >= 3 && c.DelaySec <= 300)) return "--delay-sec phải trong khoảng 3–300 (extension chặn dưới 3 giây).";
            if (!(c.MaxPerCycle >= 0 && c.MaxPerCycle <= 5000)) return "--max-per-cycle phải trong khoảng 0–5000.";
            if (c.Cycles < 0) return "--cycles phải >= 0 (0 = vô hạn).";
            if (c.DailyCap < 0) return "--daily-cap phải >= 0.";
            if (c.CooldownMin < 0) return "--cooldown-min phải >= 0.";
            if (c.ErrorBackoffMin < 0) return "--error-backoff-min phải >= 0.";
            if (c.LoginWaitMin < 0) return "--login-wait-min phải >= 0.";
            foreach (string[] kv in new string[][] { new string[] { "quiet-start", c.QuietStart }, new string[] { "quiet-end", c.QuietEnd } })
            {
                Match m = Regex.Match(kv[1] ?? "", @"^(\d{1,2}):(\d{2})$");
                if (!m.Success || int.Parse(m.Groups[1].Value) > 23 || int.Parse(m.Groups[2].Value) > 59)
                    return "--" + kv[0] + " phải có dạng HH:MM (00:00–23:59).";
            }
            if (!string.IsNullOrEmpty(c.GraphBase) && !Regex.IsMatch(c.GraphBase, "^https?://", RegexOptions.IgnoreCase))
                return "--graph-base phai bat dau bang http:// hoac https://.";
            return null;
        }
    }
}
