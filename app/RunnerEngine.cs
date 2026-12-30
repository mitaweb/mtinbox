// Core engine of mtinbox.exe: same behaviour as runner/mtinbox-runner.mjs but
// self-contained in C# (.NET Framework 4.x, no Node.js required).
//
// Safety boundaries (unchanged):
//  - Drives only the mtinbox extension and the normal Facebook UI via CDP.
//  - No Facebook token/cookie input, no internal Facebook API, no stealth or
//    anti-detection, no CAPTCHA/2FA bypass.
//  - Manual login happens once in the dedicated Chromium/Edge profile.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace MtInbox
{
    public class RunnerConfig
    {
        public const int BATCH_DELAY_MIN = 3, BATCH_DELAY_MAX = 300, BATCH_MAX_LIMIT = 5000;

        public string Browser = "";
        public string BrowserPath = "";
        public string Profile = "";
        public string Extension = "";
        public string InboxUrl = "";
        public string Mode = "visible";
        public int Port = 9333;
        public int DelaySec = 6;
        public int MaxPerCycle = 30;
        public int Cycles = 1;
        public int DailyCap = 150;
        public int CooldownMin = 20;
        public int ErrorBackoffMin = 15;
        public int LoginWaitMin = 10;
        public bool QuietHours = true;
        public string QuietStart = "22:00";
        public string QuietEnd = "07:00";
        public string ImportBackup = "";
        public bool DryRun = false;
        public bool KeepOpen = false;
        public bool PrepareOnly = false;
        public string BaseDir = "";
        public string LockFile = "";
        public string LogFile = "";
        public string StateFile = "";

        public static RunnerConfig CreateDefault()
        {
            RunnerConfig c = new RunnerConfig();
            c.BaseDir = Util.BaseDir();
            c.Profile = Path.Combine(c.BaseDir, "profile");
            c.Extension = Path.Combine(c.BaseDir, "extension");
            c.InboxUrl = "https://business.facebook.com/latest/inbox/all/";
            c.LockFile = Path.Combine(c.BaseDir, "runner.lock");
            c.LogFile = Path.Combine(c.BaseDir, "runner.log");
            c.StateFile = Path.Combine(c.BaseDir, "runner-state.json");
            return c;
        }
    }

    public class RunnerState
    {
        public string day = "";
        public int sentToday = 0;
        public int totalSent = 0;
        public string extId = "";
        public string lastOutcome = "";
        public string lastRunAt = "";
    }

    public class PageSnap
    {
        public bool Host, Shadow, Panel, Open, Stop;
        public bool? StartDisabled;
        public string Ready = "", Href = "", Title = "", StartLabel = "", Status = "", EventText = "", EventClass = "", Live = "", Version = "", Io = "", Toast = "";
    }

    public class Checkpoint
    {
        public int sent, planned;
        public List<string> pendingIds = new List<string>();
    }

    public class CustomerInfo
    {
        public string id = "", name = "", status = "pending", url = "";
        public bool hasLoc;
    }

    public class ExtState
    {
        public string Template = "", ActiveId = "";
        public bool PanelOpen;
        public int BatchDelaySec, BatchMax;
        public Checkpoint Checkpoint;
        public List<CustomerInfo> Customers = new List<CustomerInfo>();

        public int CountStatus(string status)
        {
            int n = 0;
            foreach (CustomerInfo c in Customers) if (c.status == status) n++;
            return n;
        }
    }

    public class CycleResult
    {
        public string Outcome = "error", EventText = "";
        public int BeforeSent, AfterSent, Delta;
        public PageSnap Next;
        public ExtState State;
        public bool QuietStop, SignalStop;
    }

    public class DialogInfo
    {
        public string Message = "";
        public bool Accepted;
    }

    public class RunnerEngine
    {
        public const string RunnerVersion = "0.6.2";

        private readonly RunnerConfig cfg;
        private readonly Action<string> logSink;
        private readonly object logLock = new object();
        private RunnerState state;
        private volatile bool stopRequested;
        private bool lockAcquired;
        private Process browser;
        private CdpClient pageCdp;
        private CdpClient workerCdp;
        private string pageTargetId = "";
        private string extId = "";
        private volatile string dialogMode = "normal";
        private readonly object dialogLock = new object();
        private string lastDialogMessage = "";
        private bool lastDialogAccepted;
        private long lastDialogAt = 0;

        public RunnerEngine(RunnerConfig config, Action<string> logSink)
        {
            cfg = config;
            this.logSink = logSink;
            state = new RunnerState();
        }

        public void RequestStop() { stopRequested = true; }
        public bool IsStopRequested { get { return stopRequested; } }
        public RunnerConfig Config { get { return cfg; } }

        public void Log(string msg)
        {
            string line = "[" + DateTime.Now.ToString("HH:mm:ss dd/MM/yyyy") + "] " + msg;
            lock (logLock)
            {
                if (!string.IsNullOrEmpty(cfg.LogFile))
                {
                    try { File.AppendAllText(cfg.LogFile, line + "\n", new UTF8Encoding(false)); } catch { }
                }
                if (logSink != null) { try { logSink(line); } catch { } }
            }
        }

        /* ---------------------------- state / lock ---------------------------- */

        private static string TodayKey()
        {
            return TodayKey(DateTime.Now);
        }

        private static string TodayKey(DateTime d)
        {
            return d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        }

        private void LoadState()
        {
            RunnerState st = new RunnerState();
            try
            {
                if (File.Exists(cfg.StateFile))
                {
                    Dictionary<string, object> d = Util.AsDict(Util.Deserialize(File.ReadAllText(cfg.StateFile, Encoding.UTF8)));
                    if (d != null)
                    {
                        st.day = Util.Str(d, "day");
                        st.sentToday = Util.Int(d, "sentToday");
                        st.totalSent = Util.Int(d, "totalSent");
                        st.extId = Util.Str(d, "extId");
                        st.lastOutcome = Util.Str(d, "lastOutcome");
                        st.lastRunAt = Util.Str(d, "lastRunAt");
                    }
                }
            }
            catch { }
            if (st.sentToday < 0) st.sentToday = 0;
            if (st.totalSent < 0) st.totalSent = 0;
            if (st.day != TodayKey()) { st.day = TodayKey(); st.sentToday = 0; }
            state = st;
        }

        private void ResetDayIfNeeded()
        {
            string k = TodayKey();
            if (state.day != k) { state.day = k; state.sentToday = 0; }
        }

        private void SaveState()
        {
            try
            {
                string dir = Path.GetDirectoryName(cfg.StateFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllText(cfg.StateFile, Util.Serialize(state), new UTF8Encoding(false));
            }
            catch { }
        }

        private static bool IsPidAlive(int pid)
        {
            try
            {
                Process p = Process.GetProcessById(pid);
                return !p.HasExited;
            }
            catch (ArgumentException) { return false; }
            catch { return true; }
        }

        private void AcquireLock()
        {
            try
            {
                if (File.Exists(cfg.LockFile))
                {
                    int pid = 0;
                    try
                    {
                        Dictionary<string, object> d = Util.AsDict(Util.Deserialize(File.ReadAllText(cfg.LockFile, Encoding.UTF8)));
                        pid = Util.Int(d, "pid");
                    }
                    catch { }
                    if (pid > 0 && pid != Process.GetCurrentProcess().Id && IsPidAlive(pid))
                        throw new Exception("Một runner khác đang chạy với profile này (PID " + pid + "). Nếu chắc chắn không còn, hãy xóa file " + cfg.LockFile);
                }
            }
            catch (Exception ex)
            {
                if (ex.Message.StartsWith("Một runner khác")) throw;
            }
            Directory.CreateDirectory(cfg.BaseDir);
            File.WriteAllText(cfg.LockFile, "{\"pid\":" + Process.GetCurrentProcess().Id + ",\"startedAt\":\"" + DateTime.UtcNow.ToString("o") + "\"}", new UTF8Encoding(false));
            lockAcquired = true;
        }

        private void ReleaseLock()
        {
            if (!lockAcquired) return;
            try
            {
                if (File.Exists(cfg.LockFile))
                {
                    Dictionary<string, object> d = Util.AsDict(Util.Deserialize(File.ReadAllText(cfg.LockFile, Encoding.UTF8)));
                    if (d != null && Util.Int(d, "pid") == Process.GetCurrentProcess().Id) File.Delete(cfg.LockFile);
                }
            }
            catch { }
            lockAcquired = false;
        }

        private void PrepareLog()
        {
            if (string.IsNullOrEmpty(cfg.LogFile)) return;
            try
            {
                string dir = Path.GetDirectoryName(cfg.LogFile);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                if (File.Exists(cfg.LogFile) && new FileInfo(cfg.LogFile).Length > 5 * 1024 * 1024)
                {
                    string old = cfg.LogFile + ".old";
                    try { if (File.Exists(old)) File.Delete(old); File.Move(cfg.LogFile, old); } catch { }
                }
            }
            catch { }
        }

        /* --------------------------- quiet hours ----------------------------- */

        private static int HhmmToMin(string s)
        {
            Match m = Regex.Match(s ?? "", @"^(\d{1,2}):(\d{2})$");
            if (!m.Success) return 0;
            return int.Parse(m.Groups[1].Value, CultureInfo.InvariantCulture) * 60 + int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture);
        }

        public static bool InQuiet(RunnerConfig c, DateTime d)
        {
            if (!c.QuietHours) return false;
            int a = HhmmToMin(c.QuietStart);
            int b = HhmmToMin(c.QuietEnd);
            if (a == b) return false;
            int m = d.Hour * 60 + d.Minute;
            return a < b ? (m >= a && m < b) : (m >= a || m < b);
        }

        private static DateTime QuietUntil(RunnerConfig c, DateTime d)
        {
            int b = HhmmToMin(c.QuietEnd);
            DateTime t = new DateTime(d.Year, d.Month, d.Day, b / 60, b % 60, 0);
            if (t <= d) t = t.AddDays(1);
            return t;
        }

        /* ----------------------------- browser ------------------------------- */

        public static string FindBrowser(RunnerConfig c)
        {
            if (!string.IsNullOrEmpty(c.Browser))
            {
                if (!File.Exists(c.Browser)) throw new Exception("Không thấy trình duyệt tại: " + c.Browser);
                return c.Browser;
            }
            List<string> list = new List<string>();
            string env = Environment.GetEnvironmentVariable("CHROME_PATH");
            if (!string.IsNullOrEmpty(env)) list.Add(env);
            if (Environment.OSVersion.Platform == PlatformID.Win32NT)
            {
                string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                list.Add(@"C:\Program Files\Chromium\Application\chrome.exe");
                list.Add(@"C:\Program Files (x86)\Chromium\Application\chrome.exe");
                if (!string.IsNullOrEmpty(local)) list.Add(Path.Combine(local, @"Chromium\Application\chrome.exe"));
                list.Add(@"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe");
                list.Add(@"C:\Program Files\Microsoft\Edge\Application\msedge.exe");
                list.Add(@"C:\Program Files\Google\Chrome\Application\chrome.exe");
                list.Add(@"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe");
            }
            else if (Environment.OSVersion.Platform == PlatformID.MacOSX)
            {
                list.Add("/Applications/Chromium.app/Contents/MacOS/Chromium");
                list.Add("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
                list.Add("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
            }
            else
            {
                list.Add("/usr/bin/chromium");
                list.Add("/usr/bin/chromium-browser");
                list.Add("/usr/bin/google-chrome");
                list.Add("/usr/bin/microsoft-edge");
            }
            foreach (string p in list)
            {
                if (File.Exists(p)) return p;
            }
            throw new Exception("Không tìm thấy Chromium/Edge/Chrome. Chọn đường dẫn trình duyệt hoặc đặt biến môi trường CHROME_PATH.");
        }

        private static string Q(string s)
        {
            return "\"" + s + "\"";
        }

        private void LaunchBrowser()
        {
            if (!File.Exists(Path.Combine(cfg.Extension, "manifest.json")))
                throw new Exception("Không thấy extension mtinbox tại: " + cfg.Extension);
            List<string> args = new List<string>();
            args.Add("--remote-debugging-port=" + cfg.Port);
            args.Add("--user-data-dir=" + Q(cfg.Profile));
            args.Add("--no-first-run");
            args.Add("--no-default-browser-check");
            args.Add("--mute-audio");
            args.Add("--window-size=1366,900");
            args.Add("--disable-extensions-except=" + Q(cfg.Extension));
            args.Add("--load-extension=" + Q(cfg.Extension));
            if (cfg.Mode == "hidden") { args.Add("--headless=new"); args.Add("--disable-gpu"); }
            args.Add("about:blank");
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = cfg.BrowserPath;
            psi.Arguments = string.Join(" ", args.ToArray());
            psi.UseShellExecute = false;
            psi.CreateNoWindow = cfg.Mode == "hidden";
            browser = new Process();
            browser.StartInfo = psi;
            browser.Start();
        }

        private void WaitForDevtools()
        {
            DateTime start = DateTime.UtcNow;
            while ((DateTime.UtcNow - start).TotalSeconds < 30)
            {
                if (browser != null && browser.HasExited)
                    throw new Exception("Trình duyệt thoát ngay khi khởi động (mã " + browser.ExitCode + "). Kiểm tra trình duyệt/profile (profile có thể đang mở ở cửa sổ khác).");
                try
                {
                    Dictionary<string, object> v = DevHttp.Json(cfg.Port, "/json/version", "GET");
                    if (v != null && v.ContainsKey("Browser")) return;
                }
                catch { }
                Thread.Sleep(200);
            }
            throw new Exception("Không kết nối được DevTools trên cổng " + cfg.Port + ". Có thể profile đang được mở bởi cửa sổ trình duyệt khác.");
        }

        private void CloseBrowser()
        {
            try { if (pageCdp != null) pageCdp.Close(); } catch { }
            pageCdp = null;
            try { if (workerCdp != null) workerCdp.Close(); } catch { }
            workerCdp = null;
            if (browser == null) return;
            try { if (browser.HasExited) return; } catch { return; }
            try
            {
                Dictionary<string, object> ver = DevHttp.Json(cfg.Port, "/json/version", "GET");
                string bws = ver != null ? Util.Str(ver, "webSocketDebuggerUrl") : "";
                if (!string.IsNullOrEmpty(bws))
                {
                    CdpClient b = new CdpClient(bws, "browser", null, false);
                    try { b.Connect(); b.Send("Browser.close", new Dictionary<string, object>()); }
                    catch { }
                    finally { b.Close(); }
                }
            }
            catch { }
            DateTime start = DateTime.UtcNow;
            while ((DateTime.UtcNow - start).TotalSeconds < 3)
            {
                try { if (browser.HasExited) return; } catch { return; }
                Thread.Sleep(100);
            }
            try { if (!browser.HasExited) browser.Kill(); } catch { }
            Thread.Sleep(300);
        }

        /* ------------------------- extension / worker ------------------------ */

        private string ExtIdFromTargets(List<Dictionary<string, object>> list)
        {
            if (list == null) return "";
            if (!string.IsNullOrEmpty(extId))
            {
                foreach (Dictionary<string, object> t in list)
                {
                    if (Util.Str(t, "url").StartsWith("chrome-extension://" + extId + "/src/background.js")) return extId;
                }
            }
            foreach (Dictionary<string, object> t in list)
            {
                Match m = Regex.Match(Util.Str(t, "url"), @"^chrome-extension://([a-p]{32})/src/background\.js(\?|$)");
                if (m.Success) return m.Groups[1].Value;
            }
            return "";
        }

        private static string ReadExtIdFromPrefs(string profileDir, string extDir)
        {
            string want = Util.NormPath(extDir);
            string[] rels = new string[] { Path.Combine("Default", "Secure Preferences"), Path.Combine("Default", "Preferences") };
            foreach (string rel in rels)
            {
                try
                {
                    string file = Path.Combine(profileDir, rel);
                    if (!File.Exists(file)) continue;
                    Dictionary<string, object> j = Util.AsDict(Util.Deserialize(File.ReadAllText(file, Encoding.UTF8)));
                    if (j == null) continue;
                    Dictionary<string, object> exts = Util.AsDict(j.ContainsKey("extensions") ? j["extensions"] : null);
                    Dictionary<string, object> settings = exts != null ? Util.AsDict(exts.ContainsKey("settings") ? exts["settings"] : null) : null;
                    if (settings == null) continue;
                    foreach (KeyValuePair<string, object> kv in settings)
                    {
                        Dictionary<string, object> v = Util.AsDict(kv.Value);
                        if (v == null) continue;
                        string p = Util.Str(v, "path");
                        if (!string.IsNullOrEmpty(p) && Util.NormPath(p) == want) return kv.Key;
                    }
                }
                catch { }
            }
            return "";
        }

        private string GetExtId()
        {
            if (!string.IsNullOrEmpty(extId)) return extId;
            List<Dictionary<string, object>> list = null;
            try { list = DevHttp.Targets(cfg.Port); } catch { }
            string id = ExtIdFromTargets(list);
            if (string.IsNullOrEmpty(id) && !string.IsNullOrEmpty(state.extId)) id = state.extId;
            if (string.IsNullOrEmpty(id)) id = ReadExtIdFromPrefs(cfg.Profile, cfg.Extension);
            if (!string.IsNullOrEmpty(id))
            {
                extId = id;
                if (state.extId != id) { state.extId = id; SaveState(); }
            }
            return id ?? "";
        }

        private Dictionary<string, object> FindWorkerTarget()
        {
            List<Dictionary<string, object>> list;
            try { list = DevHttp.Targets(cfg.Port); } catch { return null; }
            Dictionary<string, object> any = null;
            foreach (Dictionary<string, object> t in list)
            {
                if (Util.Str(t, "type") != "service_worker") continue;
                if (string.IsNullOrEmpty(Util.Str(t, "webSocketDebuggerUrl"))) continue;
                string url = Util.Str(t, "url");
                if (!string.IsNullOrEmpty(extId) && url.StartsWith("chrome-extension://" + extId + "/src/background.js")) return t;
                if (Regex.IsMatch(url, @"^chrome-extension://[a-p]{32}/src/background\.js(\?|$)")) { if (any == null) any = t; }
            }
            return any;
        }

        private Dictionary<string, object> WakeWorker()
        {
            string id = GetExtId();
            if (string.IsNullOrEmpty(id))
                throw new Exception("Không tìm thấy ID extension mtinbox trong profile. Kiểm tra extension và chắc chắn nó đã được nạp.");
            string wakeUrl = "chrome-extension://" + id + "/runner-wake.html";
            Log("Đang đánh thức service worker của mtinbox...");
            string wakeId = "";
            try
            {
                string resp = DevHttp.Request(cfg.Port, "/json/new?" + Uri.EscapeDataString(wakeUrl), "PUT");
                Dictionary<string, object> j = Util.AsDict(Util.Deserialize(resp));
                if (j != null) wakeId = Util.Str(j, "id");
            }
            catch { }
            if (string.IsNullOrEmpty(wakeId))
            {
                try
                {
                    Dictionary<string, object> ver = DevHttp.Json(cfg.Port, "/json/version", "GET");
                    string bws = ver != null ? Util.Str(ver, "webSocketDebuggerUrl") : "";
                    if (!string.IsNullOrEmpty(bws))
                    {
                        CdpClient b = new CdpClient(bws, "browser", null, false);
                        try
                        {
                            b.Connect();
                            Dictionary<string, object> pars = new Dictionary<string, object>();
                            pars["url"] = wakeUrl;
                            Dictionary<string, object> r = b.Send("Target.createTarget", pars);
                            wakeId = Util.Str(r, "targetId");
                        }
                        finally { b.Close(); }
                    }
                }
                catch { }
            }
            Dictionary<string, object> target = null;
            DateTime start = DateTime.UtcNow;
            while ((DateTime.UtcNow - start).TotalMilliseconds < 9000)
            {
                target = FindWorkerTarget();
                if (target != null) break;
                Thread.Sleep(200);
            }
            if (!string.IsNullOrEmpty(wakeId))
            {
                try { DevHttp.Request(cfg.Port, "/json/close/" + wakeId, "GET"); } catch { }
            }
            if (target == null) throw new Exception("Không đánh thức được service worker của mtinbox (đã thử mở " + wakeUrl + ").");
            return target;
        }

        private CdpClient EnsureWorkerCdp()
        {
            if (workerCdp != null && !workerCdp.IsClosed) return workerCdp;
            Dictionary<string, object> target = FindWorkerTarget();
            if (target == null) target = WakeWorker();
            string id = ExtIdFromTargets(new List<Dictionary<string, object>> { target });
            if (!string.IsNullOrEmpty(id))
            {
                extId = id;
                if (state.extId != id) { state.extId = id; SaveState(); }
            }
            CdpClient c = new CdpClient(Util.Str(target, "webSocketDebuggerUrl"), "worker", null, true);
            c.Connect();
            workerCdp = c;
            return workerCdp;
        }

        private object WorkerEval(string expression)
        {
            Exception last = null;
            for (int attempt = 0; attempt < 4; attempt++)
            {
                try
                {
                    return EnsureWorkerCdp().Eval(expression);
                }
                catch (EvalException) { throw; }
                catch (Exception ex)
                {
                    last = ex;
                    if (workerCdp != null) { try { workerCdp.Close(); } catch { } workerCdp = null; }
                    Thread.Sleep(350);
                }
            }
            throw last ?? new Exception("Service worker không phản hồi.");
        }

        /* ------------------------------- page -------------------------------- */

        private void OnPageEvent(CdpClient cdp, Dictionary<string, object> msg)
        {
            if (Util.Str(msg, "method") != "Page.javascriptDialogOpening") return;
            Dictionary<string, object> p = Util.AsDict(msg.ContainsKey("params") ? msg["params"] : null);
            string message = p != null ? Util.Str(p, "message") : "";
            string first = message.Split('\n')[0];
            bool accept = false;
            lock (dialogLock)
            {
                if (dialogMode == "batch") accept = Regex.IsMatch(message, "Tự động gửi|Tiếp tục lượt tự động gửi");
                lastDialogMessage = message;
                lastDialogAccepted = accept;
                lastDialogAt = Environment.TickCount;
            }
            Log((accept ? "Hộp thoại xác nhận: " : "Hộp thoại bị từ chối: ") + first);
            try
            {
                Dictionary<string, object> hp = new Dictionary<string, object>();
                hp["accept"] = accept;
                // Must not block the receive thread waiting for a response; use fire-and-forget.
                cdp.Notify("Page.handleJavaScriptDialog", hp);
            }
            catch { }
        }

        private void ConnectPage()
        {
            List<Dictionary<string, object>> list = DevHttp.Targets(cfg.Port);
            Dictionary<string, object> target = null;
            if (!string.IsNullOrEmpty(pageTargetId))
            {
                foreach (Dictionary<string, object> t in list)
                    if (Util.Str(t, "id") == pageTargetId && Util.Str(t, "type") == "page") { target = t; break; }
            }
            if (target == null)
            {
                List<Dictionary<string, object>> pages = list.Where(delegate(Dictionary<string, object> t)
                {
                    return Util.Str(t, "type") == "page" && !string.IsNullOrEmpty(Util.Str(t, "webSocketDebuggerUrl")) && !Util.Str(t, "url").StartsWith("chrome-extension:");
                }).ToList();
                target = pages.FirstOrDefault(delegate(Dictionary<string, object> t) { return Util.Str(t, "url") == "about:blank"; });
                if (target == null) target = pages.FirstOrDefault(delegate(Dictionary<string, object> t) { return Regex.IsMatch(Util.Str(t, "url"), "^https?:"); });
                if (target == null) target = pages.FirstOrDefault(delegate(Dictionary<string, object> t) { return !Regex.IsMatch(Util.Str(t, "url"), "^(chrome|edge|devtools|chrome-extension):"); });
                if (target == null && pages.Count > 0) target = pages[0];
            }
            if (target == null || string.IsNullOrEmpty(Util.Str(target, "webSocketDebuggerUrl")))
                throw new Exception("Không tìm thấy tab trình duyệt của runner.");
            pageTargetId = Util.Str(target, "id");
            if (pageCdp != null) { try { pageCdp.Close(); } catch { } pageCdp = null; }
            CdpClient cdp = new CdpClient(Util.Str(target, "webSocketDebuggerUrl"), "page", OnPageEvent, true);
            cdp.Connect();
            pageCdp = cdp;
            try { cdp.Send("Page.enable", new Dictionary<string, object>()); } catch { }
        }

        private CdpClient EnsurePageCdp()
        {
            if (pageCdp != null && !pageCdp.IsClosed) return pageCdp;
            ConnectPage();
            return pageCdp;
        }

        private object PageEval(string expression)
        {
            Exception last = null;
            for (int attempt = 0; attempt < 4; attempt++)
            {
                try
                {
                    return EnsurePageCdp().Eval(expression);
                }
                catch (EvalException ex)
                {
                    if (!Regex.IsMatch(ex.Message, "Execution context was destroyed|Cannot find context|Inspected target navigated", RegexOptions.IgnoreCase)) throw;
                    last = ex;
                }
                catch (Exception ex)
                {
                    last = ex;
                    if (pageCdp != null && pageCdp.IsClosed) { try { pageCdp.Close(); } catch { } pageCdp = null; }
                }
                Thread.Sleep(450);
            }
            throw last ?? new Exception("Trang không phản hồi.");
        }

        private void CloseExtraTabs()
        {
            try
            {
                List<Dictionary<string, object>> list = DevHttp.Targets(cfg.Port);
                foreach (Dictionary<string, object> t in list)
                {
                    if (Util.Str(t, "type") != "page") continue;
                    string id = Util.Str(t, "id");
                    if (string.IsNullOrEmpty(id) || id == pageTargetId) continue;
                    try { DevHttp.Request(cfg.Port, "/json/close/" + id, "GET"); } catch { }
                }
            }
            catch { }
            Thread.Sleep(200);
        }

        private void Navigate(string url)
        {
            try
            {
                Dictionary<string, object> pars = new Dictionary<string, object>();
                pars["url"] = url;
                EnsurePageCdp().Send("Page.navigate", pars);
            }
            catch { }
        }

        private void WaitForInbox()
        {
            bool isLocal = Regex.IsMatch(cfg.InboxUrl, "^https?://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:|/|$)", RegexOptions.IgnoreCase);
            DateTime loginDeadline = cfg.LoginWaitMin > 0 ? DateTime.UtcNow.AddMinutes(cfg.LoginWaitMin) : DateTime.MaxValue;
            Nullable<DateTime> notLoginSince = null;
            DateTime lastLog = DateTime.MinValue;
            bool loginLogged = false;
            string infoJs = @"(function () {
                return { href: location.href, ready: document.readyState, host: !!document.getElementById('mtinbox-host'),
                  text: document.body ? String(document.body.innerText || '').slice(0, 300) : '', title: document.title };
            })()";
            while (true)
            {
                if (stopRequested) throw new StopException();
                Dictionary<string, object> info = null;
                try { info = Util.AsDict(PageEval(infoJs)); } catch { info = null; }
                if (info != null)
                {
                    string u = Util.Str(info, "href");
                    if (!string.IsNullOrEmpty(u) && u != "about:blank")
                    {
                        bool host = Util.Bool(info, "host");
                        string text = Util.Str(info, "text");
                        bool loginish = !isLocal && (
                            Regex.IsMatch(u, "/login|login\\.php|checkpoint|two_factor|/recover", RegexOptions.IgnoreCase) ||
                            (!host && Regex.IsMatch(text, "đăng nhập|log in|login|tài khoản bị khóa|account restricted", RegexOptions.IgnoreCase) && Regex.IsMatch(u, "facebook\\.com", RegexOptions.IgnoreCase))
                        );
                        if (host && !Regex.IsMatch(u, "/login|login\\.php|/checkpoint", RegexOptions.IgnoreCase)) return;
                        if (loginish)
                        {
                            if (cfg.Mode == "hidden")
                                throw new Exception("Profile này chưa đăng nhập Facebook. Hãy chạy ở chế độ hiển thị (--mode visible --dry-run --keep-open) để đăng nhập thủ công, rồi chạy lại chế độ ẩn.");
                            if (!loginLogged)
                            {
                                Log("Chưa đăng nhập Facebook. Hãy đăng nhập trong cửa sổ Chromium vừa mở (runner không đọc/không lưu mật khẩu, không vượt 2FA).");
                                loginLogged = true;
                            }
                            if (cfg.LoginWaitMin > 0 && DateTime.UtcNow > loginDeadline)
                                throw new Exception("Hết thời gian chờ đăng nhập (" + cfg.LoginWaitMin + " phút). Có thể tăng --login-wait-min hoặc đặt 0 để chờ mãi.");
                            notLoginSince = null;
                        }
                        else if (!host)
                        {
                            if (notLoginSince == null) notLoginSince = DateTime.UtcNow;
                            double limit = isLocal ? 45000 : 60000;
                            if ((DateTime.UtcNow - notLoginSince.Value).TotalMilliseconds > limit)
                                throw new Exception("Trang inbox chưa sẵn sàng hoặc không thấy panel mtinbox (URL: " + u + "). Kiểm tra mạng/đăng nhập/giao diện Facebook; nếu đã đăng nhập mà vẫn không có panel, trình duyệt có thể không nạp extension khi chạy ẩn (thử Chromium/Edge hoặc chế độ hiển thị).");
                        }
                        else notLoginSince = null;
                    }
                }
                if ((DateTime.UtcNow - lastLog).TotalSeconds > 20)
                {
                    Log("Đang chờ trang inbox & extension sẵn sàng... (" + (info != null ? Util.Str(info, "href") : "?") + ")");
                    lastLog = DateTime.UtcNow;
                }
                Thread.Sleep(700);
            }
        }

        private const string SnapJs = @"(function () {
            var h = document.getElementById('mtinbox-host');
            var sr = h && h.shadowRoot;
            if (!sr) return { host: !!h, shadow: false, ready: document.readyState, href: location.href, title: document.title };
            var panel = sr.querySelector('.mt-panel');
            var start = sr.querySelector('#mt-batch-start');
            var stop = sr.querySelector('#mt-batch-stop');
            var status = sr.querySelector('#mt-batch-status');
            var ev = sr.querySelector('#mt-event');
            var live = sr.querySelector('#mt-live-line');
            var io = sr.querySelector('#mt-io-status');
            var toasts = [];
            var all = sr.querySelectorAll('.mt-toast');
            for (var i = 0; i < all.length; i++) { if (!all[i].hidden) toasts.push(all[i].textContent.trim()); }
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
        })()";

        private PageSnap GetSnap()
        {
            Dictionary<string, object> d = Util.AsDict(PageEval(SnapJs));
            PageSnap s = new PageSnap();
            if (d == null) return s;
            s.Host = Util.Bool(d, "host");
            s.Shadow = Util.Bool(d, "shadow");
            s.Ready = Util.Str(d, "ready");
            s.Href = Util.Str(d, "href");
            s.Title = Util.Str(d, "title");
            s.Panel = Util.Bool(d, "panel");
            s.Open = Util.Bool(d, "open");
            s.Stop = Util.Bool(d, "stop");
            s.StartLabel = Util.Str(d, "startLabel");
            object sd;
            if (d.TryGetValue("startDisabled", out sd))
            {
                if (sd == null || sd == DBNull.Value) s.StartDisabled = null;
                else
                {
                    try { s.StartDisabled = Convert.ToBoolean(sd, CultureInfo.InvariantCulture); } catch { s.StartDisabled = null; }
                }
            }
            s.Status = Util.Str(d, "status");
            s.EventText = Util.Str(d, "event");
            s.EventClass = Util.Str(d, "eventClass");
            s.Live = Util.Str(d, "live");
            s.Version = Util.Str(d, "version");
            s.Io = Util.Str(d, "io");
            s.Toast = Util.Str(d, "toast");
            return s;
        }

        private static bool IsTruthy(object o)
        {
            if (o == null) return false;
            if (o is bool) return (bool)o;
            string s = o as string;
            if (s != null) return s.Length > 0;
            return true;
        }

        private object WaitFor(Func<object> fn, int timeoutMs, string label)
        {
            DateTime start = DateTime.UtcNow;
            object lastVal = null;
            string lastErr = "";
            while ((DateTime.UtcNow - start).TotalMilliseconds < timeoutMs)
            {
                if (stopRequested) throw new StopException();
                try
                {
                    lastVal = fn();
                    if (IsTruthy(lastVal)) return lastVal;
                }
                catch (StopException) { throw; }
                catch (Exception ex) { lastErr = ex.Message; }
                Thread.Sleep(180);
            }
            throw new Exception("Hết giờ chờ " + label + " (giá trị cuối: " + Util.Serialize(lastVal) + (lastErr != "" ? ", lỗi: " + lastErr : "") + ")");
        }

        private void EnsurePanelOpen()
        {
            PageSnap snap = GetSnap();
            for (int i = 0; i < 10 && !snap.Panel; i++) { Thread.Sleep(300); snap = GetSnap(); }
            if (!snap.Panel) throw new Exception("Không thấy panel mtinbox trong trang (content script chưa chạy trên trang này?).");
            if (snap.Open) return;
            object tabsObj = WorkerEval("(function () { return chrome.tabs.query({}).then(function (ts) { return ts.map(function (t) { return { id: t.id, url: t.url || '', active: !!t.active }; }); }); })()");
            object[] tabs = tabsObj as object[];
            if (tabs == null) throw new Exception("Không lấy được danh sách tab từ service worker.");
            Uri want = null;
            try { want = new Uri(string.IsNullOrEmpty(snap.Href) ? cfg.InboxUrl : snap.Href); } catch { }
            Dictionary<string, object> tab = null;
            List<Dictionary<string, object>> tabList = new List<Dictionary<string, object>>();
            foreach (object o in tabs)
            {
                Dictionary<string, object> t = Util.AsDict(o);
                if (t == null) continue;
                tabList.Add(t);
                if (!t.ContainsKey("id") || t["id"] == null) continue;
                string url = Util.Str(t, "url");
                if (Regex.IsMatch(url, "^(chrome-extension:|devtools:|about:)")) continue;
                bool match = false;
                if (want != null)
                {
                    try
                    {
                        Uri u = new Uri(url);
                        match = u.Scheme == want.Scheme && u.Host == want.Host && u.Port == want.Port && (u.AbsolutePath == want.AbsolutePath || url.Contains("/inbox"));
                    }
                    catch { }
                }
                if (match) { tab = t; break; }
            }
            if (tab == null)
            {
                foreach (Dictionary<string, object> t in tabList)
                {
                    if (Util.Bool(t, "active") && !Regex.IsMatch(Util.Str(t, "url"), "^(chrome-extension:|about:)") && t.ContainsKey("id") && t["id"] != null) { tab = t; break; }
                }
            }
            if (tab == null)
            {
                foreach (Dictionary<string, object> t in tabList)
                {
                    if (!Regex.IsMatch(Util.Str(t, "url"), "^(chrome-extension:|about:)") && t.ContainsKey("id") && t["id"] != null) { tab = t; break; }
                }
            }
            if (tab == null) throw new Exception("Không tìm thấy tab inbox trong cửa sổ runner: " + Util.Serialize(tabs));
            int tabId = Convert.ToInt32(tab["id"], CultureInfo.InvariantCulture);
            Dictionary<string, object> res = Util.AsDict(WorkerEval("mtInboxActionClick(" + tabId.ToString(CultureInfo.InvariantCulture) + ")"));
            if (res == null || !Util.Bool(res, "ok")) throw new Exception("Không mở được panel qua service worker: " + Util.Serialize(res));
            DateTime start = DateTime.UtcNow;
            while ((DateTime.UtcNow - start).TotalMilliseconds < 8000)
            {
                snap = GetSnap();
                if (snap.Open) return;
                Thread.Sleep(200);
            }
            throw new Exception("Panel không mở sau khi gọi service worker (thử tải lại extension trong profile runner).");
        }

        private void ClickTab(string name)
        {
            string expr = "(function () { var sr = document.getElementById('mtinbox-host').shadowRoot; var b = sr.querySelector('button[data-tab=' + " + Util.JsLit(name) + " + ']'); if (!b) return false; b.click(); return true; })()";
            if (!IsTruthy(PageEval(expr))) throw new Exception("Không thấy tab \"" + name + "\" trong panel.");
        }

        private void ImportBackup()
        {
            string text = File.ReadAllText(cfg.ImportBackup, Encoding.UTF8);
            ClickTab("customers");
            WaitFor(delegate { return PageEval("!!(document.getElementById('mtinbox-host').shadowRoot.querySelector('#mt-import-file'))"); }, 6000, "ô nhập file backup");
            string expr = "(function (text, name) { var sr = document.getElementById('mtinbox-host').shadowRoot; var input = sr.querySelector('#mt-import-file'); if (!input) return 'no-input'; var dt = new DataTransfer(); dt.items.add(new File([text], name, { type: 'application/json' })); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true, composed: true })); return 'ok'; })(" +
                Util.JsLit(text) + ", " + Util.JsLit(Path.GetFileName(cfg.ImportBackup)) + ")";
            object res = PageEval(expr);
            if (Convert.ToString(res, CultureInfo.InvariantCulture) != "ok") throw new Exception("Không đưa được file backup vào panel: " + Convert.ToString(res));
            DateTime start = DateTime.UtcNow;
            string ioJs = "(function () { var sr = document.getElementById('mtinbox-host').shadowRoot; var el = sr.querySelector('#mt-io-status'); return el ? el.textContent.trim() : ''; })()";
            while ((DateTime.UtcNow - start).TotalMilliseconds < 12000)
            {
                if (stopRequested) throw new StopException();
                string io = Convert.ToString(PageEval(ioJs), CultureInfo.InvariantCulture) ?? "";
                if (io.StartsWith("Đã nhập")) { Log("Đã nhập backup: " + io); return; }
                if (io.StartsWith("Không nhập") || io.StartsWith("Không xuất")) throw new Exception(io);
                Thread.Sleep(200);
            }
            throw new Exception("Nhập backup chưa xác nhận được (không thấy “Đã nhập”).");
        }

        private void SetBatchInputs()
        {
            ClickTab("compose");
            WaitFor(delegate { return PageEval("!!(document.getElementById('mtinbox-host').shadowRoot.querySelector('#mt-batch-box'))"); }, 6000, "mục tự động gửi");
            string expr = @"(function (delay, max) {
                var sr = document.getElementById('mtinbox-host').shadowRoot;
                function set(id, v) {
                    var el = sr.querySelector(id);
                    if (!el || el.disabled) return false;
                    el.focus();
                    el.value = String(v);
                    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
                    return true;
                }
                return set('#mt-batch-delay', delay) && set('#mt-batch-max', max);
            })(" + cfg.DelaySec.ToString(CultureInfo.InvariantCulture) + ", " + cfg.MaxPerCycle.ToString(CultureInfo.InvariantCulture) + ")";
            if (!IsTruthy(PageEval(expr))) throw new Exception("Không đặt được thời gian nghỉ / tối đa mỗi lượt (ô đang bị khoá?).");
            Thread.Sleep(300);
        }

        private ExtState ReadExtState()
        {
            string js = @"chrome.storage.local.get(['mtinbox_state_v1']).then(function (r) {
                var s = r.mtinbox_state_v1 || {};
                return {
                    template: s.template || '',
                    batchCheckpoint: s.batchCheckpoint || null,
                    activeId: s.activeId || null,
                    panelOpen: !!s.panelOpen,
                    batchDelaySec: Number(s.batchDelaySec) || 0,
                    batchMax: Number(s.batchMax) || 0,
                    customers: (s.customers || []).map(function (c) { return { id: c.id, name: c.name || '', status: c.status || 'pending', url: c.url || '', hasLoc: !!(c.locator && c.locator.key) }; })
                };
            })";
            Dictionary<string, object> d = Util.AsDict(WorkerEval(js));
            ExtState st = new ExtState();
            if (d == null) return st;
            st.Template = Util.Str(d, "template");
            st.ActiveId = Util.Str(d, "activeId");
            st.PanelOpen = Util.Bool(d, "panelOpen");
            st.BatchDelaySec = Util.Int(d, "batchDelaySec");
            st.BatchMax = Util.Int(d, "batchMax");
            object cpObj;
            if (d.TryGetValue("batchCheckpoint", out cpObj) && cpObj != null && cpObj != DBNull.Value)
            {
                Dictionary<string, object> cd = Util.AsDict(cpObj);
                if (cd != null)
                {
                    Checkpoint cp = new Checkpoint();
                    cp.sent = Util.Int(cd, "sent");
                    cp.planned = Util.Int(cd, "planned");
                    object idsObj;
                    if (cd.TryGetValue("pendingIds", out idsObj) && idsObj != null)
                    {
                        object[] ids = idsObj as object[];
                        if (ids != null) foreach (object id in ids) if (id != null) cp.pendingIds.Add(Convert.ToString(id, CultureInfo.InvariantCulture));
                    }
                    st.Checkpoint = cp;
                }
            }
            object custObj;
            if (d.TryGetValue("customers", out custObj) && custObj != null)
            {
                object[] arr = custObj as object[];
                if (arr != null)
                {
                    foreach (object o in arr)
                    {
                        Dictionary<string, object> c = Util.AsDict(o);
                        if (c == null) continue;
                        CustomerInfo ci = new CustomerInfo();
                        ci.id = Util.Str(c, "id");
                        ci.name = Util.Str(c, "name");
                        ci.status = Util.Str(c, "status");
                        if (ci.status == "") ci.status = "pending";
                        ci.url = Util.Str(c, "url");
                        ci.hasLoc = Util.Bool(c, "hasLoc");
                        st.Customers.Add(ci);
                    }
                }
            }
            return st;
        }

        /* ----------------------------- batch cycle --------------------------- */

        private static bool IsFinalEvent(string t)
        {
            if (string.IsNullOrEmpty(t)) return false;
            if (t.StartsWith("Đã gửi tự động xong")) return true;
            if (t.StartsWith("Đã dừng tự động gửi")) return true;
            if (t.StartsWith("Lượt tự động gửi trước đã bị dừng")) return true;
            if (Regex.IsMatch(t, @"Đã gửi \d+/\d+ khách trong lượt này")) return true;
            return false;
        }

        private void SetDialogMode(string mode) { dialogMode = mode; }
        private void ResetDialog() { lock (dialogLock) { lastDialogAt = 0; lastDialogMessage = ""; lastDialogAccepted = false; } }
        private DialogInfo GetDialog()
        {
            lock (dialogLock)
            {
                if (lastDialogAt == 0) return null;
                DialogInfo d = new DialogInfo();
                d.Message = lastDialogMessage;
                d.Accepted = lastDialogAccepted;
                return d;
            }
        }

        private bool ClickBatchStop()
        {
            try
            {
                string expr = @"(function () {
                    var h = document.getElementById('mtinbox-host');
                    var sr = h && h.shadowRoot;
                    if (!sr) return false;
                    var b = sr.querySelector('[data-action=""batch-stop""]');
                    if (b && !b.disabled) { b.click(); return true; }
                    return false;
                })()";
                return IsTruthy(PageEval(expr));
            }
            catch { return false; }
        }

        private CycleResult RunCycle()
        {
            EnsurePanelOpen();
            SetBatchInputs();
            PageSnap snap = GetSnap();
            ExtState st = ReadExtState();
            int beforeSent = st.CountStatus("sent");
            int nSent = beforeSent;
            int nPending = st.CountStatus("pending");
            int nErr = st.CountStatus("error");
            Log("Trạng thái: " + nSent + " đã gửi, " + nPending + " chờ gửi" + (nErr > 0 ? ", " + nErr + " lỗi" : "") +
                (st.Checkpoint != null ? ", lượt dở còn " + st.Checkpoint.pendingIds.Count + "/" + st.Checkpoint.planned + " khách" : "") + ".");
            Log("Nút bắt đầu: “" + snap.StartLabel + "”" + (snap.StartDisabled == true ? " (đang tắt)" : "") + ".");
            if (!string.IsNullOrEmpty(snap.Version)) Log("Extension đang chạy: " + snap.Version);
            if (snap.StartDisabled == true || string.IsNullOrEmpty(snap.StartLabel) || snap.StartLabel.Contains("Chưa có khách"))
                return new CycleResult { Outcome = "idle", EventText = snap.EventText, BeforeSent = beforeSent, AfterSent = beforeSent, Delta = 0, Next = snap, State = st };
            if (cfg.DryRun)
                return new CycleResult { Outcome = "dry-run", EventText = snap.EventText, BeforeSent = beforeSent, AfterSent = beforeSent, Delta = 0, Next = snap, State = st };

            SetDialogMode("batch");
            ResetDialog();
            string clickJs = "(function () { var sr = document.getElementById('mtinbox-host').shadowRoot; var b = sr.querySelector('#mt-batch-start'); if (!b || b.disabled) return false; b.click(); return true; })()";
            bool clicked = IsTruthy(PageEval(clickJs));
            if (!clicked) { SetDialogMode("normal"); throw new Exception("Không bấm được nút bắt đầu tự động gửi."); }

            bool active = false;
            DateTime activeDeadline = DateTime.UtcNow.AddSeconds(14);
            while (DateTime.UtcNow < activeDeadline)
            {
                PageSnap s = null;
                try { s = GetSnap(); } catch { s = null; }
                if (s != null && s.Stop) { active = true; break; }
                DialogInfo dlg = GetDialog();
                if (dlg != null && !dlg.Accepted)
                {
                    SetDialogMode("normal");
                    return new CycleResult { Outcome = "not-started", EventText = "Hộp thoại xác nhận bị từ chối: " + dlg.Message.Split('\n')[0], BeforeSent = beforeSent, AfterSent = beforeSent, Delta = 0, Next = snap, State = st };
                }
                Thread.Sleep(300);
            }
            if (!active)
            {
                SetDialogMode("normal");
                PageSnap s = GetSnap();
                string ev = !string.IsNullOrEmpty(s.EventText) ? s.EventText : "Không thấy nút “Dừng tự động” sau khi bắt đầu.";
                if (!string.IsNullOrEmpty(s.Toast)) ev += " | Toast: " + s.Toast;
                return new CycleResult { Outcome = "not-started", EventText = ev, BeforeSent = beforeSent, AfterSent = beforeSent, Delta = 0, Next = s, State = st };
            }
            SetDialogMode("normal");
            Log("Đã bắt đầu lượt tự động gửi.");

            DateTime pollStart = DateTime.UtcNow;
            PageSnap finalSnap = null;
            Nullable<DateTime> idleSince = null;
            Nullable<DateTime> notReadySince = null;
            string lastHref = snap.Href ?? "";
            string lastProgressKey = "";
            string lastStatusLogged = "";
            bool stopByQuiet = false;
            bool stopBySignal = false;
            bool quietClickOk = false;
            bool signalClickOk = false;

            while ((DateTime.UtcNow - pollStart).TotalHours < 8)
            {
                DateTime now = DateTime.Now;
                if (!stopByQuiet && cfg.QuietHours && InQuiet(cfg, now))
                {
                    stopByQuiet = true;
                    Log("Đến giờ nghỉ (" + cfg.QuietStart + "–" + cfg.QuietEnd + "): bấm “Dừng tự động” sau khách hiện tại (tiến độ được lưu).");
                    quietClickOk = ClickBatchStop();
                }
                if (!stopBySignal && stopRequested)
                {
                    stopBySignal = true;
                    Log("Nhận yêu cầu dừng: bấm “Dừng tự động” sau khách hiện tại (nếu đã bấm Gửi thì chờ xác nhận).");
                    signalClickOk = ClickBatchStop();
                }

                PageSnap s = null;
                try { s = GetSnap(); } catch { s = null; }
                if (s == null || !s.Host)
                {
                    if (notReadySince == null) notReadySince = DateTime.UtcNow;
                    if ((DateTime.UtcNow - notReadySince.Value).TotalSeconds > 45)
                    {
                        finalSnap = new PageSnap();
                        finalSnap.Host = false;
                        finalSnap.EventText = "Trang không tải được sau khi chuyển hội thoại (quá 45 giây).";
                        break;
                    }
                    idleSince = null;
                    Thread.Sleep(1000);
                    continue;
                }
                notReadySince = null;
                if (s.Href != lastHref)
                {
                    if (!string.IsNullOrEmpty(lastHref)) Log("Trang chuyển hội thoại: " + s.Href);
                    lastHref = s.Href ?? "";
                }

                if (s.Stop)
                {
                    idleSince = null;
                    // Nếu lần bấm Dừng trước rơi vào lúc trang đang chuyển hội thoại thì bấm lại.
                    if (stopBySignal && !signalClickOk) signalClickOk = ClickBatchStop();
                    if (stopByQuiet && !quietClickOk) quietClickOk = ClickBatchStop();
                    if (!string.IsNullOrEmpty(s.Status) && s.Status.Contains("Đang tự động gửi"))
                    {
                        string head = s.Status.Split('.')[0];
                        if (head != lastStatusLogged) { lastStatusLogged = head; Log(head + "."); }
                    }
                    ExtState st2 = null;
                    try { st2 = ReadExtState(); } catch { st2 = null; }
                    if (st2 != null && st2.Checkpoint != null)
                    {
                        Checkpoint cp = st2.Checkpoint;
                        string key = cp.sent + "/" + cp.planned + "|" + cp.pendingIds.Count;
                        if (key != lastProgressKey)
                        {
                            lastProgressKey = key;
                            CustomerInfo activeCust = null;
                            foreach (CustomerInfo c in st2.Customers) if (c.id == st2.ActiveId) { activeCust = c; break; }
                            Log("Tiến độ: đã gửi " + cp.sent + "/" + cp.planned + " trong lượt, còn " + cp.pendingIds.Count + " khách" + (activeCust != null ? " (đang ở: " + activeCust.name + ")" : "") + ".");
                        }
                    }
                }
                else
                {
                    bool fin = IsFinalEvent(s.EventText) || (s.StartDisabled == false && !string.IsNullOrEmpty(s.StartLabel) && !s.StartLabel.Contains("Chưa có khách"));
                    if (fin)
                    {
                        if (idleSince == null) idleSince = DateTime.UtcNow;
                        if ((DateTime.UtcNow - idleSince.Value).TotalMilliseconds >= 2200) { finalSnap = s; break; }
                    }
                    else idleSince = null;
                }
                Thread.Sleep(1000);
            }

            if (finalSnap == null)
            {
                ClickBatchStop();
                throw new Exception("Lượt tự động gửi chạy quá lâu (> 8 giờ) — đã bấm dừng. Tiến độ được lưu để tiếp tục.");
            }

            Thread.Sleep(300);
            ExtState afterSt = null;
            for (int i = 0; i < 4; i++)
            {
                try { afterSt = ReadExtState(); break; }
                catch { Thread.Sleep(400); }
            }
            if (afterSt == null) afterSt = st;
            int afterSent = afterSt.CountStatus("sent");
            int delta = Math.Max(0, afterSent - beforeSent);
            string eventText = finalSnap.EventText ?? "";
            string outcome = "error";
            if (eventText.StartsWith("Đã gửi tự động xong")) outcome = "done";
            else if (eventText.StartsWith("Đã dừng tự động gửi")) outcome = "cancelled";
            Log("Kết thúc lượt (" + outcome + "): " + (eventText != "" ? eventText : "(không có thông báo)"));
            return new CycleResult
            {
                Outcome = outcome, EventText = eventText, BeforeSent = beforeSent, AfterSent = afterSent, Delta = delta,
                Next = finalSnap, State = afterSt, QuietStop = stopByQuiet, SignalStop = stopBySignal
            };
        }

        /* ----------------------------- scheduling ---------------------------- */

        private void SleepInterruptible(int ms)
        {
            DateTime end = DateTime.UtcNow.AddMilliseconds(Math.Max(0, ms));
            while (DateTime.UtcNow < end)
            {
                if (stopRequested) return;
                int left = (int)(end - DateTime.UtcNow).TotalMilliseconds;
                Thread.Sleep(Math.Min(200, Math.Max(1, left)));
            }
        }

        private bool WaitForWindow()
        {
            string loggedKey = "";
            while (true)
            {
                if (stopRequested) return false;
                ResetDayIfNeeded();
                DateTime now = DateTime.Now;
                if (cfg.QuietHours && InQuiet(cfg, now))
                {
                    DateTime until = QuietUntil(cfg, now);
                    string key = "quiet-" + until.ToString("yyyyMMddHHmm");
                    if (loggedKey != key)
                    {
                        Log("Đang trong giờ nghỉ (" + cfg.QuietStart + "–" + cfg.QuietEnd + "), chờ đến " + until.ToString("HH:mm") + " ngày " + until.ToString("dd/MM/yyyy") + ".");
                        loggedKey = key;
                    }
                    double ms = (until - now).TotalMilliseconds;
                    SleepInterruptible((int)Math.Min(30000, Math.Max(1000, ms)));
                    continue;
                }
                if (cfg.DailyCap > 0 && state.sentToday >= cfg.DailyCap)
                {
                    if (cfg.Cycles == 1)
                    {
                        Log("Đã đạt giới hạn " + cfg.DailyCap + " tin/ngày (hôm nay đã gửi " + state.sentToday + ") — kết thúc vì chỉ chạy 1 lượt.");
                        return false;
                    }
                    DateTime next = now.Date.AddDays(1);
                    string key = "cap-" + TodayKey(now);
                    if (loggedKey != key)
                    {
                        Log("Đã đạt giới hạn " + cfg.DailyCap + " tin/ngày (hôm nay đã gửi " + state.sentToday + "). Chờ qua ngày mới để gửi tiếp...");
                        loggedKey = key;
                    }
                    double ms = (next - now).TotalMilliseconds + 1500;
                    SleepInterruptible((int)Math.Min(60000, Math.Max(1000, ms)));
                    continue;
                }
                return true;
            }
        }

        private int RunCycles()
        {
            int cyclesStarted = 0, errorStreak = 0, exitCode = 0;
            while (!stopRequested)
            {
                if (cfg.Cycles > 0 && cyclesStarted >= cfg.Cycles)
                {
                    Log("Đã chạy đủ " + cfg.Cycles + " lượt theo cấu hình.");
                    break;
                }
                if (!WaitForWindow()) break;
                if (stopRequested) break;

                CycleResult res = RunCycle();
                state.lastRunAt = DateTime.UtcNow.ToString("o");
                state.lastOutcome = res.Outcome;
                SaveState();

                if (res.Outcome == "dry-run")
                {
                    Log("--dry-run: chưa bấm gửi gì. Nút hiện tại: “" + (res.Next != null ? res.Next.StartLabel : "") + "”." +
                        (res.State.Checkpoint != null ? " Lượt dở còn " + res.State.Checkpoint.pendingIds.Count + " khách." : ""));
                    break;
                }
                if (res.Outcome == "idle")
                {
                    Log("Không còn khách chờ gửi tự động — không có gì để gửi.");
                    break;
                }
                if (res.Outcome == "not-started")
                {
                    errorStreak++;
                    exitCode = 2;
                    cyclesStarted++;
                    Log("Chưa bắt đầu được lượt gửi: " + res.EventText);
                    if (errorStreak >= 3)
                    {
                        Log("Đã thử 3 lần không bắt đầu được — dừng hẳn để tránh lặp.");
                        break;
                    }
                    if (cfg.Cycles == 1) break;
                    Log("Tạm nghỉ " + cfg.ErrorBackoffMin + " phút rồi thử lại...");
                    SleepInterruptible(cfg.ErrorBackoffMin * 60000);
                    continue;
                }

                if (res.Delta > 0)
                {
                    ResetDayIfNeeded();
                    state.sentToday += res.Delta;
                    state.totalSent += res.Delta;
                    SaveState();
                }
                Log("Lượt này gửi thêm " + res.Delta + " khách (hôm nay " + state.sentToday + (cfg.DailyCap > 0 ? "/" + cfg.DailyCap : "") + ", tổng " + state.totalSent + ").");

                if (res.Outcome == "done")
                {
                    errorStreak = 0;
                    exitCode = 0;
                    cyclesStarted++;
                    bool more = res.Next != null && res.Next.StartDisabled == false && !string.IsNullOrEmpty(res.Next.StartLabel) && !res.Next.StartLabel.Contains("Chưa có khách");
                    if (!more)
                    {
                        Log("Đã gửi xong toàn bộ khách chờ gửi trong danh sách.");
                        break;
                    }
                    if (cfg.Cycles > 0 && cyclesStarted >= cfg.Cycles)
                    {
                        Log("Hết " + cfg.Cycles + " lượt cấu hình; vẫn còn khách chờ gửi — chạy lại runner để gửi tiếp.");
                        break;
                    }
                    Log("Còn khách chờ gửi (nút: “" + res.Next.StartLabel + "”).");
                    int waitMs = Math.Max(0, cfg.CooldownMin * 60000);
                    if (waitMs > 0)
                    {
                        Log("Nghỉ " + cfg.CooldownMin + " phút trước lượt kế tiếp...");
                        SleepInterruptible(waitMs);
                    }
                    continue;
                }

                if (res.Outcome == "cancelled")
                {
                    errorStreak = 0;
                    exitCode = 0;
                    if (res.SignalStop)
                    {
                        Log("Đã dừng theo yêu cầu.");
                        break;
                    }
                    int remain = res.State != null && res.State.Checkpoint != null ? res.State.Checkpoint.pendingIds.Count : 0;
                    if (res.QuietStop)
                    {
                        Log("Đã dừng vì đến giờ nghỉ; còn " + remain + " khách trong lượt đã lưu. Sẽ tiếp tục sau giờ nghỉ.");
                        continue;
                    }
                    cyclesStarted++;
                    Log("Lượt bị dừng (nút Dừng hoặc trang bị tải lại). Còn " + remain + " khách được lưu để tiếp tục lần sau.");
                    break;
                }

                // anomaly / error
                errorStreak++;
                exitCode = 2;
                cyclesStarted++;
                Log("Lượt gặp bất thường và đã tự dừng: " + (string.IsNullOrEmpty(res.EventText) ? "(không rõ)" : res.EventText));
                if (res.State != null && res.State.Checkpoint != null)
                    Log("Còn " + res.State.Checkpoint.pendingIds.Count + " khách trong lượt đã lưu. Khách đã bấm Gửi nhưng chưa xác nhận (nếu có) đã được đánh dấu “Lỗi” để không gửi trùng.");
                if (cfg.Cycles == 1) break;
                if (errorStreak >= 3)
                {
                    Log("Đã gặp bất thường 3 lần liên tiếp — dừng hẳn để tránh lặp. Kiểm tra Facebook rồi chạy lại.");
                    break;
                }
                Log("Tạm nghỉ " + cfg.ErrorBackoffMin + " phút rồi thử tiếp phần còn lại...");
                SleepInterruptible(cfg.ErrorBackoffMin * 60000);
            }
            return exitCode;
        }

        /* -------------------------------- run -------------------------------- */

        public int Run()
        {
            int exitCode = 0;
            try
            {
                Directory.CreateDirectory(cfg.BaseDir);
                Directory.CreateDirectory(cfg.Profile);
                AcquireLock();
                PrepareLog();
                LoadState();
                if (string.IsNullOrEmpty(cfg.BrowserPath)) cfg.BrowserPath = FindBrowser(cfg);
                Log("mtinbox runner v" + RunnerVersion + " (bản .exe) — chế độ " + cfg.Mode + ", trình duyệt " + Path.GetFileName(cfg.BrowserPath) + ", profile " + cfg.Profile + ".");
                Log("Cấu hình: nghỉ " + cfg.DelaySec + "s/tin, tối đa " + (cfg.MaxPerCycle == 0 ? "tất cả" : cfg.MaxPerCycle.ToString()) + " khách/lượt, " +
                    (cfg.Cycles == 0 ? "không giới hạn lượt" : cfg.Cycles + " lượt") + ", giới hạn ngày " + (cfg.DailyCap == 0 ? "không" : cfg.DailyCap + " tin") +
                    ", giờ nghỉ " + (cfg.QuietHours ? cfg.QuietStart + "–" + cfg.QuietEnd : "tắt") + (cfg.DryRun ? ", DRY-RUN (không gửi)" : "") + ".");
                if (!string.IsNullOrEmpty(cfg.ImportBackup) && !File.Exists(cfg.ImportBackup))
                    throw new Exception("Không thấy file backup: " + cfg.ImportBackup);
                LaunchBrowser();
                WaitForDevtools();
                ConnectPage();
                CloseExtraTabs();
                Navigate(cfg.InboxUrl);
                Log("Đã mở trang inbox: " + cfg.InboxUrl);
                WaitForInbox();
                EnsurePanelOpen();
                if (!string.IsNullOrEmpty(cfg.ImportBackup)) ImportBackup();
                exitCode = RunCycles();
                if (stopRequested) Log("Đã dừng theo yêu cầu.");
            }
            catch (StopException)
            {
                exitCode = 0;
                Log("Đã dừng theo yêu cầu.");
            }
            catch (Exception ex)
            {
                exitCode = 1;
                Log("LỖI: " + ex.Message);
            }
            finally
            {
                if (cfg.KeepOpen && browser != null && !stopRequested)
                {
                    bool alive = true;
                    try { alive = !browser.HasExited; } catch { alive = false; }
                    if (alive)
                    {
                        Log("Giữ trình duyệt mở (--keep-open). Đóng cửa sổ trình duyệt để thoát runner.");
                        while (!stopRequested)
                        {
                            try { if (browser.HasExited) break; } catch { break; }
                            Thread.Sleep(200);
                        }
                    }
                }
                CloseBrowser();
                ReleaseLock();
                if (lockAcquired || state != null) SaveState();
                Log("Kết thúc runner (mã " + exitCode + ").");
            }
            return exitCode;
        }
    }
}
