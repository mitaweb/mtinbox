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
using Microsoft.Win32;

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

        public string Token = "";
        public string PageId = "";
        public string Cookie = "";
        public string GraphBase = "";
        public bool ListPagesOnly = false;
        public bool ListConversationsOnly = false;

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
        public bool TokenStart, TokenStop;
        public bool? TokenStartDisabled;
        public string Ready = "", Href = "", Title = "", StartLabel = "", Status = "", EventText = "", EventClass = "", Live = "", Version = "", Io = "", Toast = "";
        public string TokenStartLabel = "", TokenStatus = "";
    }

    public class Checkpoint
    {
        public int sent, planned, pending;
    }

    /// <summary>Summary of the extension state (counted in the browser, so its size does not grow with the list).</summary>
    public class ExtState
    {
        public string ActiveName = "";
        public int Sent, Pending, Error;
        public Checkpoint Checkpoint;
        public Checkpoint TokenCheckpoint;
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
        public const string RunnerVersion = "0.7.0";

        private readonly RunnerConfig cfg;
        private readonly Action<string> logSink;
        private readonly object logLock = new object();
        private RunnerState state;
        private volatile bool stopRequested;
        private readonly ManualResetEvent stopSignal = new ManualResetEvent(false);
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

        public void RequestStop() { stopRequested = true; stopSignal.Set(); }

        // From the click on "start" until the cycle result is known, a stop must go
        // through the panel's own Stop button and wait for the current customer.
        // Outside that window nothing is being sent, so stopping can be immediate.
        private volatile bool batchRunning;
        private bool CanAbort() { return stopRequested && !batchRunning; }

        private void Pause(int ms)
        {
            if (batchRunning) { Thread.Sleep(ms); return; }
            if (stopSignal.WaitOne(ms)) throw new StopException();
        }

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
            List<string> list = BrowserCandidates();
            foreach (string p in list)
            {
                if (File.Exists(p)) return p;
            }
            throw new Exception("Không tìm thấy Chromium/Edge/Chrome. Chọn đường dẫn trình duyệt hoặc đặt biến môi trường CHROME_PATH.");
        }

        private static List<string> BrowserCandidates()
        {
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
            return list;
        }

        private static readonly string[] ChromiumExes = { "chrome.exe", "chromium.exe", "msedge.exe", "brave.exe", "vivaldi.exe", "opera.exe", "browser.exe" };

        public static bool IsChromiumBrowser(string path)
        {
            string file = "";
            try { file = Path.GetFileName(path ?? ""); } catch { }
            return Array.IndexOf(ChromiumExes, file.ToLowerInvariant()) >= 0;
        }

        public static string BrowserName(string path)
        {
            try
            {
                string n = (FileVersionInfo.GetVersionInfo(path).ProductName ?? "").Trim();
                if (n != "") return n;
            }
            catch { }
            return Path.GetFileNameWithoutExtension(path);
        }

        /// <summary>Chromium-based browsers installed on this computer (known folders + Windows' browser list).</summary>
        public static List<string> InstalledBrowsers()
        {
            List<string> all = BrowserCandidates();
            string[] roots = {
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
            };
            foreach (string root in roots)
            {
                if (string.IsNullOrEmpty(root)) continue;
                foreach (string rel in new string[] { @"Google\Chrome\Application\chrome.exe", @"CocCoc\Browser\Application\browser.exe", @"BraveSoftware\Brave-Browser\Application\brave.exe", @"Vivaldi\Application\vivaldi.exe" })
                    all.Add(Path.Combine(root, rel));
            }
            foreach (RegistryKey hive in new RegistryKey[] { Registry.LocalMachine, Registry.CurrentUser })
            {
                try
                {
                    using (RegistryKey list = hive.OpenSubKey(@"SOFTWARE\Clients\StartMenuInternet"))
                    {
                        if (list == null) continue;
                        foreach (string name in list.GetSubKeyNames())
                            using (RegistryKey cmd = list.OpenSubKey(name + @"\shell\open\command"))
                            {
                                string v = cmd != null ? Convert.ToString(cmd.GetValue("")) : "";
                                Match m = Regex.Match(v ?? "", "^\\s*\"?(.+?\\.exe)", RegexOptions.IgnoreCase);
                                if (m.Success) all.Add(m.Groups[1].Value);
                            }
                    }
                }
                catch { }
            }
            List<string> found = new List<string>();
            HashSet<string> seen = new HashSet<string>();
            foreach (string p in all)
                if (IsChromiumBrowser(p) && File.Exists(p) && seen.Add(Util.NormPath(p))) found.Add(p);
            return found;
        }

        // Official Google Chrome ignores --load-extension; it needs the DevTools
        // command Extensions.loadUnpacked instead (see LoadExtensionInChrome).
        private bool IsGoogleChrome() { return BrowserName(cfg.BrowserPath) == "Google Chrome"; }

        private void LoadExtensionInChrome()
        {
            Dictionary<string, object> ver = DevHttp.Json(cfg.Port, "/json/version", "GET");
            CdpClient b = new CdpClient(Util.Str(ver, "webSocketDebuggerUrl"), "browser", null, false);
            b.Cancelled = CanAbort;
            try
            {
                b.Connect();
                Dictionary<string, object> pars = new Dictionary<string, object>();
                pars["path"] = cfg.Extension;
                string id = Util.Str(b.Send("Extensions.loadUnpacked", pars), "id");
                if (id != "") extId = id;
            }
            catch (StopException) { throw; }
            catch (Exception ex)
            {
                throw new Exception("Google Chrome không cho nạp extension mtinbox (" + ex.Message + "). Hãy cập nhật Chrome hoặc chọn Microsoft Edge ở ô Trình duyệt.");
            }
            finally { b.Close(); }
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
            // Chrome tự đánh dấu cửa sổ "bị che" (native window occlusion) khi mở bằng
            // tự động hoá rồi ngừng vẽ -> cửa sổ trắng dù trang đã tải xong. Tắt đi để
            // cửa sổ đăng nhập luôn hiển thị (áp dụng cho cả Chrome lẫn Edge, vô hại).
            args.Add("--disable-features=CalculateNativeWinOcclusion");
            args.Add("--disable-backgrounding-occluded-windows");
            args.Add("--mute-audio");
            args.Add("--window-size=1366,900");
            if (IsGoogleChrome()) args.Add("--enable-unsafe-extension-debugging");
            else
            {
                args.Add("--disable-extensions-except=" + Q(cfg.Extension));
                args.Add("--load-extension=" + Q(cfg.Extension));
            }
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
                Pause(200);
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
            try { if (browser.WaitForExit(3000)) return; } catch { return; }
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
                Pause(200);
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
            c.Cancelled = CanAbort;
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
                catch (StopException) { throw; }
                catch (Exception ex)
                {
                    last = ex;
                    if (workerCdp != null) { try { workerCdp.Close(); } catch { } workerCdp = null; }
                    Pause(350);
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
                if (dialogMode == "batch") accept = Regex.IsMatch(message, "Tự động gửi|Tiếp tục lượt tự động gửi|Gửi bằng token|Tiếp tục gửi token");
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
            cdp.Cancelled = CanAbort;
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
                catch (StopException) { throw; }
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
                Pause(450);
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

        // ---- Lấy token Facebook từ trình duyệt đang đăng nhập (không bao giờ ghi token ra log) ----

        private const string TokenScanJs =
            "(function(){var out=[],seen={};function push(s){if(typeof s!=='string')return;var m=s.match(/EAA[0-9A-Za-z_\\-]{20,}/g);if(!m)return;for(var i=0;i<m.length;i++){var t=m[i];if(!seen[t]){seen[t]=1;out.push(t);}}}" +
            "try{push(document.documentElement?document.documentElement.innerHTML:'');}catch(e){}" +
            "try{push(JSON.stringify(window.localStorage));}catch(e){}" +
            "try{push(JSON.stringify(window.sessionStorage));}catch(e){}" +
            "try{for(var k in window){try{var v=window[k];if(typeof v==='string')push(v);}catch(e){}}}catch(e){}" +
            "return out.slice(0,16);})()";

        private readonly HashSet<string> triedTokens = new HashSet<string>();

        /// <summary>
        /// Reads a working Facebook access token out of the browser the user just logged into.
        /// Call only while a setup/keep-open session holds the browser open: the engine thread is
        /// idle in the keep-open wait then, so the page CDP is free to use from the UI thread.
        /// </summary>
        public string ExtractToken()
        {
            if (browser == null)
                throw new Exception("Chưa mở trình duyệt. Bấm \"1. Đăng nhập & cài đặt (mở cửa sổ)\" rồi đăng nhập Facebook trước nhé.");
            triedTokens.Clear();
            bool sawAny = false;

            // 1) Trang đang mở (business.facebook.com thường nhúng sẵn token).
            List<string> cands = new List<string>();
            try { cands = CollectTokens(EnsurePageCdp()); } catch { }
            sawAny = sawAny || cands.Count > 0;
            string ok = ValidateFirst(cands);
            if (ok != "") return ok;

            // 2) Mở tab tạm tới vài trang có nhúng token rồi đóng lại (không đụng tab inbox).
            string[] sources = {
                "https://business.facebook.com/business_locations",
                "https://www.facebook.com/adsmanager/manage/accounts",
                "https://business.facebook.com/latest/home"
            };
            for (int i = 0; i < sources.Length; i++)
            {
                List<string> more = CollectTokensInNewTab(sources[i]);
                sawAny = sawAny || more.Count > 0;
                ok = ValidateFirst(more);
                if (ok != "") return ok;
            }

            if (!sawAny)
                throw new Exception("Chưa đọc được token từ trình duyệt. Hãy chắc chắn anh đã đăng nhập Facebook trong cửa sổ vừa mở (vào được Business/inbox), rồi bấm lại.");
            throw new Exception("Đọc được token nhưng Facebook không chấp nhận (phiên có thể bị hạn chế hoặc đã hết hạn). Thử đăng nhập lại, hoặc dán token thủ công.");
        }

        private List<string> CollectTokens(CdpClient c)
        {
            List<string> list = new List<string>();
            object raw = c.Eval(TokenScanJs);
            object[] arr = raw as object[];
            if (arr != null)
            {
                foreach (object o in arr)
                {
                    string str = Convert.ToString(o, CultureInfo.InvariantCulture);
                    if (!string.IsNullOrEmpty(str)) list.Add(str);
                }
            }
            return list;
        }

        private List<string> CollectTokensInNewTab(string url)
        {
            List<string> found = new List<string>();
            CdpClient b = null, tab = null;
            string targetId = "";
            try
            {
                Dictionary<string, object> ver = DevHttp.Json(cfg.Port, "/json/version", "GET");
                b = new CdpClient(Util.Str(ver, "webSocketDebuggerUrl"), "browser", null, false);
                b.Cancelled = CanAbort;
                b.Connect();
                Dictionary<string, object> pars = new Dictionary<string, object>();
                pars["url"] = url;
                targetId = Util.Str(b.Send("Target.createTarget", pars), "targetId");
                if (string.IsNullOrEmpty(targetId)) return found;

                string ws = "";
                for (int i = 0; i < 40 && ws == ""; i++)
                {
                    foreach (Dictionary<string, object> tg in DevHttp.Targets(cfg.Port))
                        if (Util.Str(tg, "id") == targetId) { ws = Util.Str(tg, "webSocketDebuggerUrl"); break; }
                    if (ws == "") Pause(150);
                }
                if (ws == "") return found;

                tab = new CdpClient(ws, "token", null, false);
                tab.Cancelled = CanAbort;
                tab.Connect();

                // Trang tải động (JS): quét vài lần tới khi thấy token hoặc hết ~8s.
                for (int i = 0; i < 12; i++)
                {
                    Pause(600);
                    List<string> got = new List<string>();
                    try { got = CollectTokens(tab); } catch { }
                    for (int j = 0; j < got.Count; j++) if (found.IndexOf(got[j]) < 0) found.Add(got[j]);
                    if (found.Count > 0) break;
                }
                return found;
            }
            catch (StopException) { throw; }
            catch { return found; }
            finally
            {
                try { if (tab != null) tab.Close(); } catch { }
                try
                {
                    if (b != null && !string.IsNullOrEmpty(targetId))
                    {
                        Dictionary<string, object> cp = new Dictionary<string, object>();
                        cp["targetId"] = targetId;
                        b.Send("Target.closeTarget", cp);
                    }
                }
                catch { }
                try { if (b != null) b.Close(); } catch { }
            }
        }

        private string ValidateFirst(List<string> candidates)
        {
            for (int i = 0; i < candidates.Count; i++)
            {
                string t = (candidates[i] ?? "").Trim();
                if (t.Length < 20 || !triedTokens.Add(t)) continue;
                try { if (GraphApi.ValidToken(t, cfg.GraphBase)) return t; }
                catch { }
            }
            return "";
        }

        private void WaitForInbox()
        {
            bool isLocal = Regex.IsMatch(cfg.InboxUrl, "^https?://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:|/|$)", RegexOptions.IgnoreCase);
            DateTime loginDeadline = cfg.LoginWaitMin > 0 ? DateTime.UtcNow.AddMinutes(cfg.LoginWaitMin) : DateTime.MaxValue;
            Nullable<DateTime> notLoginSince = null;
            DateTime lastLog = DateTime.MinValue;
            bool loginLogged = false;
            string infoJs = @"(function () {
                var host = !!document.getElementById('mtinbox-host');
                return { href: location.href, ready: document.readyState, host: host,
                  text: !host && document.body ? String(document.body.innerText || '').slice(0, 300) : '', title: document.title };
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
                Pause(700);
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
            var tstart = sr.querySelector('#mt-token-batch-start');
            var tstop = sr.querySelector('#mt-token-batch-stop');
            var tstatus = sr.querySelector('#mt-token-batch-status');
            var tbox = sr.querySelector('#mt-token-box');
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
                toast: toasts.join(' | '),
                tokenBox: !!tbox,
                tokenStart: !!tstart,
                tokenStop: !!tstop,
                tokenStartLabel: tstart ? tstart.textContent.trim() : '',
                tokenStartDisabled: tstart ? !!tstart.disabled : null,
                tokenStatus: tstatus ? tstatus.textContent.trim() : ''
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
            s.TokenStart = Util.Bool(d, "tokenStart");
            s.TokenStop = Util.Bool(d, "tokenStop");
            s.TokenStartLabel = Util.Str(d, "tokenStartLabel");
            s.TokenStatus = Util.Str(d, "tokenStatus");
            object tsd;
            if (d.TryGetValue("tokenStartDisabled", out tsd))
            {
                if (tsd == null || tsd == DBNull.Value) s.TokenStartDisabled = null;
                else { try { s.TokenStartDisabled = Convert.ToBoolean(tsd, CultureInfo.InvariantCulture); } catch { s.TokenStartDisabled = null; } }
            }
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
                Pause(180);
            }
            throw new Exception("Hết giờ chờ " + label + " (giá trị cuối: " + Util.Serialize(lastVal) + (lastErr != "" ? ", lỗi: " + lastErr : "") + ")");
        }

        private void EnsurePanelOpen()
        {
            PageSnap snap = GetSnap();
            for (int i = 0; i < 10 && !snap.Panel; i++) { Pause(300); snap = GetSnap(); }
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
                Pause(200);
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
                Pause(200);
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
            Pause(300);
        }

        private ExtState ReadExtState()
        {
            string js = @"chrome.storage.local.get(['mtinbox_state_v1', 'mtinbox_token_batch_v1']).then(function (r) {
                var s = r.mtinbox_state_v1 || {};
                var out = { sent: 0, pending: 0, error: 0, activeName: '' };
                (s.customers || []).forEach(function (c) {
                    var k = c.status || 'pending';
                    if (k === 'sent' || k === 'pending' || k === 'error') out[k] += 1;
                    if (s.activeId && c.id === s.activeId) out.activeName = c.name || '';
                });
                function cp(x) { return x ? { sent: x.sent, planned: x.planned, pending: (x.pendingIds || []).length } : null; }
                out.batchCheckpoint = cp(s.batchCheckpoint);
                out.tokenCheckpoint = cp(r.mtinbox_token_batch_v1);
                return out;
            })";
            Dictionary<string, object> d = Util.AsDict(WorkerEval(js));
            ExtState st = new ExtState();
            if (d == null) return st;
            st.Sent = Util.Int(d, "sent");
            st.Pending = Util.Int(d, "pending");
            st.Error = Util.Int(d, "error");
            st.ActiveName = Util.Str(d, "activeName");
            st.Checkpoint = ParseCheckpoint(d, "batchCheckpoint");
            st.TokenCheckpoint = ParseCheckpoint(d, "tokenCheckpoint");
            return st;
        }

        private static Checkpoint ParseCheckpoint(Dictionary<string, object> d, string key)
        {
            object o;
            Dictionary<string, object> cd = d.TryGetValue(key, out o) ? Util.AsDict(o) : null;
            if (cd == null) return null;
            Checkpoint cp = new Checkpoint();
            cp.sent = Util.Int(cd, "sent");
            cp.planned = Util.Int(cd, "planned");
            cp.pending = Util.Int(cd, "pending");
            return cp;
        }

        private void SetTokenStorage()
        {
            string js = "chrome.storage.local.set({mtinbox_token_v1:{token:" + Util.JsLit(cfg.Token) + ",pageId:" + Util.JsLit(cfg.PageId ?? "") +
                ",baseToken:" + Util.JsLit(cfg.Token) +
                ",savedAt:Date.now()},mtinbox_graph_base_v1:" + Util.JsLit(cfg.GraphBase ?? "") + "})";
            WorkerEval(js);
            Pause(450);
        }

        private void ApplyCookies()
        {
            int n = 0;
            string[] parts = (cfg.Cookie ?? "").Split(';');
            foreach (string raw in parts)
            {
                string part = (raw ?? "").Trim();
                if (part == "") continue;
                int eq = part.IndexOf('=');
                if (eq <= 0) continue;
                string name = part.Substring(0, eq).Trim();
                string value = part.Substring(eq + 1).Trim();
                if (name == "" || value == "") continue;
                try
                {
                    Dictionary<string, object> ck = new Dictionary<string, object>();
                    ck["name"] = name;
                    ck["value"] = value;
                    ck["domain"] = ".facebook.com";
                    ck["path"] = "/";
                    ck["secure"] = true;
                    ck["httpOnly"] = true;
                    EnsurePageCdp().Send("Network.setCookie", ck);
                    n++;
                }
                catch (Exception ex) { Log("Không đặt được cookie " + name + ": " + ex.Message); }
            }
            Log("Đã nạp " + n + " cookie đăng nhập vào profile (không ghi giá trị).");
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

        private bool ClickBatchStop(bool tokenMode)
        {
            try
            {
                string act = tokenMode ? "token-batch-stop" : "batch-stop";
                string expr = @"(function () {
                    var h = document.getElementById('mtinbox-host');
                    var sr = h && h.shadowRoot;
                    if (!sr) return false;
                    var b = sr.querySelector('[data-action=""" + act + @"""]');
                    if (b && !b.disabled) { b.click(); return true; }
                    return false;
                })()";
                return IsTruthy(PageEval(expr));
            }
            catch { return false; }
        }

        private CycleResult RunCycle()
        {
            try { return RunCycleCore(); }
            finally { batchRunning = false; }
        }

        private CycleResult RunCycleCore()
        {
            EnsurePanelOpen();
            bool tokenMode = !string.IsNullOrEmpty(cfg.Token);
            if (tokenMode) SetTokenStorage();
            SetBatchInputs();
            PageSnap snap = GetSnap();
            ExtState st = ReadExtState();
            string startLabel0 = tokenMode ? snap.TokenStartLabel : snap.StartLabel;
            bool? startDisabled0 = tokenMode ? snap.TokenStartDisabled : snap.StartDisabled;
            Checkpoint cp0 = tokenMode ? st.TokenCheckpoint : st.Checkpoint;
            int beforeSent = st.Sent;
            int nSent = beforeSent;
            int nPending = st.Pending;
            int nErr = st.Error;
            Log("Trạng thái: " + nSent + " đã gửi, " + nPending + " chờ gửi" + (nErr > 0 ? ", " + nErr + " lỗi" : "") +
                (cp0 != null ? ", lượt dở còn " + cp0.pending + "/" + cp0.planned + " khách" : "") + ".");
            Log("Nút bắt đầu: “" + startLabel0 + "”" + (startDisabled0 == true ? " (đang tắt)" : "") + ".");
            if (!string.IsNullOrEmpty(snap.Version)) Log("Extension đang chạy: " + snap.Version);
            bool idleNow = tokenMode
                ? (snap.TokenStop == false && (snap.TokenStartDisabled == true || string.IsNullOrEmpty(snap.TokenStartLabel) || snap.TokenStartLabel.Contains("Chưa có")))
                : (snap.StartDisabled == true || string.IsNullOrEmpty(snap.StartLabel) || snap.StartLabel.Contains("Chưa có khách"));
            if (idleNow)
                return new CycleResult { Outcome = "idle", EventText = snap.EventText, BeforeSent = beforeSent, AfterSent = beforeSent, Delta = 0, Next = snap, State = st };
            if (cfg.DryRun)
                return new CycleResult { Outcome = "dry-run", EventText = snap.EventText, BeforeSent = beforeSent, AfterSent = beforeSent, Delta = 0, Next = snap, State = st };

            if (stopRequested) throw new StopException();
            batchRunning = true;
            SetDialogMode("batch");
            ResetDialog();
            string startSel = tokenMode ? "#mt-token-batch-start" : "#mt-batch-start";
            string clickJs = "(function () { var sr = document.getElementById('mtinbox-host').shadowRoot; var b = sr.querySelector('" + startSel + "'); if (!b || b.disabled) return false; b.click(); return true; })()";
            bool clicked = IsTruthy(PageEval(clickJs));
            if (!clicked) { SetDialogMode("normal"); throw new Exception("Không bấm được nút bắt đầu tự động gửi."); }

            bool active = false;
            DateTime activeDeadline = DateTime.UtcNow.AddSeconds(14);
            while (DateTime.UtcNow < activeDeadline)
            {
                PageSnap s = null;
                try { s = GetSnap(); } catch { s = null; }
                if (s != null && (tokenMode ? s.TokenStop : s.Stop)) { active = true; break; }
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
            string lastPanelProgress = null;
            DateTime readStateUntil = DateTime.MinValue;
            DateTime nextStateRead = DateTime.MinValue;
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
                    quietClickOk = ClickBatchStop(tokenMode);
                }
                if (!stopBySignal && stopRequested)
                {
                    stopBySignal = true;
                    Log("Nhận yêu cầu dừng: bấm “Dừng tự động” sau khách hiện tại (nếu đã bấm Gửi thì chờ xác nhận).");
                    signalClickOk = ClickBatchStop(tokenMode);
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
                    PollPause(1000);
                    continue;
                }
                notReadySince = null;
                if (s.Href != lastHref)
                {
                    if (!string.IsNullOrEmpty(lastHref)) Log("Trang chuyển hội thoại: " + s.Href);
                    lastHref = s.Href ?? "";
                }

                if (tokenMode ? s.TokenStop : s.Stop)
                {
                    idleSince = null;
                    // Nếu lần bấm Dừng trước rơi vào lúc trang đang chuyển hội thoại thì bấm lại.
                    if (stopBySignal && !signalClickOk) signalClickOk = ClickBatchStop(tokenMode);
                    if (stopByQuiet && !quietClickOk) quietClickOk = ClickBatchStop(tokenMode);
                    string stText = tokenMode ? s.TokenStatus : s.Status;
                    if (!string.IsNullOrEmpty(stText) && stText.Contains("Đang tự động gửi"))
                    {
                        string head = stText.Split('.')[0];
                        if (head != lastStatusLogged) { lastStatusLogged = head; Log(head + "."); }
                    }
                    // Reading storage loads the whole list (avatars included) in the
                    // worker, so do it when the counter on the panel moves (retrying
                    // briefly until storage catches up), plus a slow safety refresh.
                    string panelProgress = Regex.Match(stText ?? "", @"\d+/\d+").Value;
                    if (panelProgress != lastPanelProgress)
                    {
                        lastPanelProgress = panelProgress;
                        readStateUntil = DateTime.UtcNow.AddSeconds(5);
                    }
                    ExtState st2 = null;
                    if (DateTime.UtcNow < readStateUntil || DateTime.UtcNow >= nextStateRead)
                    {
                        try { st2 = ReadExtState(); } catch { st2 = null; }
                        nextStateRead = DateTime.UtcNow.AddSeconds(15);
                    }
                    Checkpoint cp2 = st2 != null ? (tokenMode ? st2.TokenCheckpoint : st2.Checkpoint) : null;
                    if (cp2 != null)
                    {
                        string key = cp2.sent + "/" + cp2.planned + "|" + cp2.pending;
                        if (key != lastProgressKey)
                        {
                            lastProgressKey = key;
                            readStateUntil = DateTime.MinValue;
                            string custNote = "";
                            if (!tokenMode)
                            {
                                if (st2.ActiveName != "") custNote = " (đang ở: " + st2.ActiveName + ")";
                            }
                            Log("Tiến độ: đã gửi " + cp2.sent + "/" + cp2.planned + " trong lượt, còn " + cp2.pending + " khách" + custNote + ".");
                        }
                    }
                }
                else
                {
                    bool fin = IsFinalEvent(s.EventText) || (tokenMode
                        ? (s.TokenStartDisabled == false && !string.IsNullOrEmpty(s.TokenStartLabel))
                        : (s.StartDisabled == false && !string.IsNullOrEmpty(s.StartLabel) && s.StartLabel.IndexOf("Chưa có khách") < 0));
                    if (fin)
                    {
                        if (idleSince == null) idleSince = DateTime.UtcNow;
                        if ((DateTime.UtcNow - idleSince.Value).TotalMilliseconds >= 2200) { finalSnap = s; break; }
                    }
                    else idleSince = null;
                }
                PollPause(1000);
            }

            if (finalSnap == null)
            {
                ClickBatchStop(tokenMode);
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
            int afterSent = afterSt.Sent;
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

        // Waits on the stop signal instead of waking up 5 times a second, so long
        // breaks cost no CPU and "Dừng" takes effect at once. Capped slices keep the
        // wall-clock deadline right after the computer has been asleep.
        private void SleepInterruptible(int ms)
        {
            DateTime end = DateTime.UtcNow.AddMilliseconds(Math.Max(0, ms));
            while (!stopRequested)
            {
                double left = (end - DateTime.UtcNow).TotalMilliseconds;
                if (left <= 0) return;
                stopSignal.WaitOne((int)Math.Min(5000, Math.Max(1, left)));
            }
        }

        // Pause between polls of a running batch: a new stop request ends it early,
        // but once stopping, keep the normal pace while waiting for confirmation.
        private void PollPause(int ms)
        {
            if (stopRequested) Thread.Sleep(ms); else stopSignal.WaitOne(ms);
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
            bool tokenMode = !string.IsNullOrEmpty(cfg.Token);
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
                    Checkpoint cpDry = res.State != null ? (tokenMode ? res.State.TokenCheckpoint : res.State.Checkpoint) : null;
                    Log("--dry-run: chưa bấm gửi gì. Nút hiện tại: “" + (res.Next != null ? (tokenMode ? res.Next.TokenStartLabel : res.Next.StartLabel) : "") + "”." +
                        (cpDry != null ? " Lượt dở còn " + cpDry.pending + " khách." : ""));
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
                    bool more = res.Next != null && (tokenMode ? (!res.Next.TokenStop && res.Next.TokenStartDisabled == false && !string.IsNullOrEmpty(res.Next.TokenStartLabel)) : (res.Next.StartDisabled == false && !string.IsNullOrEmpty(res.Next.StartLabel) && res.Next.StartLabel.IndexOf("Chưa có khách") < 0));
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
                    Log("Còn khách chờ gửi (nút: “" + (tokenMode ? res.Next.TokenStartLabel : res.Next.StartLabel) + "”).");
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
                    Checkpoint cpRemain = res.State != null ? (tokenMode ? res.State.TokenCheckpoint : res.State.Checkpoint) : null;
                    int remain = cpRemain != null ? cpRemain.pending : 0;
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
                Checkpoint cpAnomaly = res.State != null ? (tokenMode ? res.State.TokenCheckpoint : res.State.Checkpoint) : null;
                if (cpAnomaly != null)
                    Log("Còn " + cpAnomaly.pending + " khách trong lượt đã lưu. Khách đã bấm Gửi nhưng chưa xác nhận (nếu có) đã được đánh dấu “Lỗi” để không gửi trùng.");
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
                    ", giờ nghỉ " + (cfg.QuietHours ? cfg.QuietStart + "–" + cfg.QuietEnd : "tắt") + (cfg.DryRun ? ", DRY-RUN (không gửi)" : "") +
                    (string.IsNullOrEmpty(cfg.Token) ? "" : ", gửi bằng token (Graph API)") + (string.IsNullOrEmpty(cfg.Cookie) ? "" : ", có cookie đăng nhập") + ".");
                if (!string.IsNullOrEmpty(cfg.ImportBackup) && !File.Exists(cfg.ImportBackup))
                    throw new Exception("Không thấy file backup: " + cfg.ImportBackup);
                LaunchBrowser();
                WaitForDevtools();
                if (IsGoogleChrome()) LoadExtensionInChrome();
                ConnectPage();
                if (!string.IsNullOrEmpty(cfg.Cookie)) ApplyCookies();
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
                            stopSignal.WaitOne(500);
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
