// WinForms GUI for mtinbox.exe. Every setting is on this window; there is
// deliberately NO Facebook token/cookie field: the app only drives a dedicated
// Chromium/Edge profile where the user logged in manually.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace MtInbox
{
    public class AppSettings
    {
        public bool hidden = true;
        public int delaySec = 6;
        public int maxPerCycle = 30;
        public int cycles = 0;
        public int dailyCap = 150;
        public int cooldownMin = 20;
        public int errorBackoffMin = 15;
        public int loginWaitMin = 10;
        public bool quietHours = true;
        public string quietStart = "22:00";
        public string quietEnd = "07:00";
        public bool dryRun = false;
        public string inboxUrl = "https://business.facebook.com/latest/inbox/all/";
        public string browser = "";
        public string importBackup = "";
    }

    public class MainForm : Form
    {
        private NumericUpDown numDelay, numMax, numCycles, numDailyCap, numCooldown, numBackoff, numLoginWait;
        private CheckBox chkHidden, chkQuiet, chkDryRun;
        private TextBox txtQuietStart, txtQuietEnd, txtInbox, txtBrowser, txtBackup, txtLog;
        private Button btnSetup, btnTest, btnRun, btnStop, btnData;
        private GroupBox grpSettings;
        private Label lblStatus;
        private volatile RunnerEngine _engine;
        private bool _running;
        private bool _closeAfterStop;

        public MainForm()
        {
            Text = "mtinbox runner v" + RunnerEngine.RunnerVersion;
            Font = new Font("Segoe UI", 9F);
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            int winW = Math.Min(1020, Math.Max(860, wa.Width - 40));
            int winH = Math.Min(820, Math.Max(620, wa.Height - 50));
            ClientSize = new Size(winW, winH);
            MinimumSize = new Size(Math.Min(900, wa.Width), Math.Min(660, wa.Height));
            StartPosition = FormStartPosition.CenterScreen;
            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
            BuildUi();
            LoadSettings();
        }

        private static NumericUpDown Num(decimal min, decimal max, decimal value)
        {
            NumericUpDown n = new NumericUpDown();
            n.Minimum = min;
            n.Maximum = max;
            n.Value = value;
            n.DecimalPlaces = 0;
            n.ThousandsSeparator = false;
            n.Margin = new Padding(0, 4, 8, 0);
            return n;
        }

        private static Label FieldLabel(string text)
        {
            Label l = new Label();
            l.Text = text;
            l.TextAlign = ContentAlignment.MiddleLeft;
            l.AutoSize = true;
            l.Margin = new Padding(0, 6, 8, 0);
            return l;
        }

        private static FlowLayoutPanel Flow()
        {
            FlowLayoutPanel f = new FlowLayoutPanel();
            f.Dock = DockStyle.Fill;
            f.WrapContents = true;
            f.Margin = new Padding(0);
            f.Padding = new Padding(0);
            return f;
        }

        private static TableLayoutPanel RowWithButton(TextBox tb, Button b)
        {
            TableLayoutPanel t = new TableLayoutPanel();
            t.Dock = DockStyle.Fill;
            t.ColumnCount = 2;
            t.RowCount = 1;
            t.Margin = new Padding(0);
            t.Padding = new Padding(0);
            t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            t.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            tb.Dock = DockStyle.Fill;
            tb.Margin = new Padding(0, 2, 6, 0);
            b.AutoSize = true;
            b.Margin = new Padding(0, 1, 0, 0);
            t.Controls.Add(tb, 0, 0);
            t.Controls.Add(b, 1, 0);
            return t;
        }

        private void BuildUi()
        {
            TableLayoutPanel root = new TableLayoutPanel();
            root.Dock = DockStyle.Fill;
            root.Padding = new Padding(12);
            root.ColumnCount = 1;
            root.RowCount = 5;
            root.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            root.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, 310));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, 92));
            root.RowStyles.Add(new RowStyle(SizeType.Absolute, 28));
            root.RowStyles.Add(new RowStyle(SizeType.Percent, 100));

            Label lblInfo = new Label();
            lblInfo.AutoSize = true;
            lblInfo.Dock = DockStyle.Fill;
            lblInfo.ForeColor = Color.FromArgb(30, 55, 100);
            lblInfo.Padding = new Padding(0, 0, 0, 8);
            lblInfo.Text =
                "Phần mềm dùng extension mtinbox (v" + RunnerEngine.RunnerVersion + ") + trình duyệt Chromium/Edge RIÊNG, không đụng trình duyệt hằng ngày.\r\n" +
                "KHÔNG nhập token/cookie Facebook: hãy bấm “Đăng nhập & cài đặt” một lần rồi đăng nhập thủ công trong cửa sổ riêng (kể cả 2FA/CAPTCHA nếu có); phiên được lưu trong profile riêng. " +
                "Không gọi API nội bộ Facebook, không né phát hiện. Gửi tự động có thể bị Meta giới hạn tần suất/khóa — nên chạy thử 2 khách trước.";
            root.Controls.Add(lblInfo, 0, 0);

            grpSettings = new GroupBox();
            grpSettings.Text = "Cài đặt gửi";
            grpSettings.Dock = DockStyle.Fill;
            grpSettings.Margin = new Padding(0, 0, 0, 4);

            TableLayoutPanel st = new TableLayoutPanel();
            st.Dock = DockStyle.Fill;
            st.Padding = new Padding(8, 4, 8, 4);
            st.ColumnCount = 4;
            st.RowCount = 8;
            st.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 19));
            st.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 19));
            st.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 22));
            st.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 40));
            for (int i = 0; i < 8; i++) st.RowStyles.Add(new RowStyle(SizeType.Absolute, 34));

            numDelay = Num(3, 300, 6);
            numMax = Num(0, 5000, 30);
            numCycles = Num(0, 99999, 0);
            numDailyCap = Num(0, 100000, 150);
            numCooldown = Num(0, 1440, 20);
            numBackoff = Num(0, 1440, 15);
            numLoginWait = Num(0, 1440, 10);

            st.Controls.Add(FieldLabel("Nghỉ giữa mỗi tin (giây, 3–300)"), 0, 0);
            st.Controls.Add(numDelay, 1, 0);
            st.Controls.Add(FieldLabel("Tối đa mỗi lượt (0 = tất cả)"), 2, 0);
            st.Controls.Add(numMax, 3, 0);

            st.Controls.Add(FieldLabel("Số lượt (0 = chạy 24/7)"), 0, 1);
            st.Controls.Add(numCycles, 1, 1);
            st.Controls.Add(FieldLabel("Giới hạn tin/ngày (0 = không)"), 2, 1);
            st.Controls.Add(numDailyCap, 3, 1);

            st.Controls.Add(FieldLabel("Nghỉ giữa các lượt (phút)"), 0, 2);
            st.Controls.Add(numCooldown, 1, 2);
            st.Controls.Add(FieldLabel("Nghỉ sau bất thường (phút)"), 2, 2);
            st.Controls.Add(numBackoff, 3, 2);

            chkQuiet = new CheckBox();
            chkQuiet.Text = "Bật";
            chkQuiet.AutoSize = true;
            chkQuiet.Checked = true;
            chkQuiet.Margin = new Padding(0, 7, 6, 0);
            txtQuietStart = new TextBox();
            txtQuietStart.Width = 54;
            txtQuietStart.Margin = new Padding(0, 4, 2, 0);
            Label lblSep = new Label();
            lblSep.Text = "–";
            lblSep.AutoSize = true;
            lblSep.Margin = new Padding(0, 7, 2, 0);
            txtQuietEnd = new TextBox();
            txtQuietEnd.Width = 54;
            txtQuietEnd.Margin = new Padding(0, 4, 0, 0);
            FlowLayoutPanel pnlQuiet = Flow();
            pnlQuiet.Controls.Add(chkQuiet);
            pnlQuiet.Controls.Add(txtQuietStart);
            pnlQuiet.Controls.Add(lblSep);
            pnlQuiet.Controls.Add(txtQuietEnd);
            st.Controls.Add(FieldLabel("Giờ nghỉ (từ – đến)"), 0, 3);
            st.Controls.Add(pnlQuiet, 1, 3);
            st.Controls.Add(FieldLabel("Chờ đăng nhập (phút, 0 = mãi)"), 2, 3);
            st.Controls.Add(numLoginWait, 3, 3);

            chkHidden = new CheckBox();
            chkHidden.Text = "Chạy ẩn (headless, không hiện cửa sổ)";
            chkHidden.AutoSize = true;
            chkHidden.Checked = true;
            chkHidden.Margin = new Padding(0, 7, 18, 0);
            chkDryRun = new CheckBox();
            chkDryRun.Text = "Chỉ kiểm tra, không bấm gửi (dry-run)";
            chkDryRun.AutoSize = true;
            chkDryRun.Margin = new Padding(0, 7, 0, 0);
            FlowLayoutPanel pnlMode = Flow();
            pnlMode.Controls.Add(chkHidden);
            pnlMode.Controls.Add(chkDryRun);
            st.Controls.Add(FieldLabel("Chế độ"), 0, 4);
            st.Controls.Add(pnlMode, 1, 4);
            st.SetColumnSpan(pnlMode, 3);

            txtInbox = new TextBox();
            txtInbox.Text = "https://business.facebook.com/latest/inbox/all/";
            txtInbox.Dock = DockStyle.Fill;
            txtInbox.Margin = new Padding(0, 4, 0, 0);
            st.Controls.Add(FieldLabel("Trang inbox Facebook"), 0, 5);
            st.Controls.Add(txtInbox, 1, 5);
            st.SetColumnSpan(txtInbox, 3);

            txtBrowser = new TextBox();
            txtBrowser.Margin = new Padding(0);
            Button btnFindBrowser = new Button();
            btnFindBrowser.Text = "Tự tìm";
            btnFindBrowser.AutoSize = true;
            btnFindBrowser.Click += delegate
            {
                try
                {
                    RunnerConfig probe = RunnerConfig.CreateDefault();
                    probe.Browser = "";
                    txtBrowser.Text = RunnerEngine.FindBrowser(probe);
                }
                catch (Exception ex) { MessageBox.Show(this, ex.Message, "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            };
            TableLayoutPanel pnlBrowser = RowWithButton(txtBrowser, btnFindBrowser);
            st.Controls.Add(FieldLabel("Trình duyệt (trống = tự tìm)"), 0, 6);
            st.Controls.Add(pnlBrowser, 1, 6);
            st.SetColumnSpan(pnlBrowser, 3);

            txtBackup = new TextBox();
            txtBackup.Margin = new Padding(0);
            Button btnBrowseBackup = new Button();
            btnBrowseBackup.Text = "Chọn file…";
            btnBrowseBackup.AutoSize = true;
            btnBrowseBackup.Click += delegate
            {
                using (OpenFileDialog dlg = new OpenFileDialog())
                {
                    dlg.Title = "Chọn file backup mtinbox (.json)";
                    dlg.Filter = "Backup mtinbox (*.json)|*.json|Tất cả (*.*)|*.*";
                    if (dlg.ShowDialog(this) == DialogResult.OK) txtBackup.Text = dlg.FileName;
                }
            };
            TableLayoutPanel pnlBackup = RowWithButton(txtBackup, btnBrowseBackup);
            st.Controls.Add(FieldLabel("Nhập backup (.json, tuỳ chọn)"), 0, 7);
            st.Controls.Add(pnlBackup, 1, 7);
            st.SetColumnSpan(pnlBackup, 3);

            grpSettings.Controls.Add(st);
            root.Controls.Add(grpSettings, 0, 1);

            FlowLayoutPanel pnlButtons = Flow();
            pnlButtons.Padding = new Padding(0, 8, 0, 0);
            btnSetup = new Button();
            btnSetup.Text = "1. Đăng nhập && cài đặt (mở cửa sổ)";
            btnSetup.Size = new Size(232, 38);
            btnSetup.Margin = new Padding(0, 0, 8, 0);
            btnSetup.Click += delegate { StartRun("setup"); };
            btnTest = new Button();
            btnTest.Text = "Chạy thử 2 khách";
            btnTest.Size = new Size(142, 38);
            btnTest.Margin = new Padding(0, 0, 8, 0);
            btnTest.Click += delegate { StartRun("test"); };
            btnRun = new Button();
            btnRun.Text = "Bắt đầu chạy";
            btnRun.Size = new Size(142, 38);
            btnRun.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            btnRun.BackColor = Color.SeaGreen;
            btnRun.ForeColor = Color.White;
            btnRun.FlatStyle = FlatStyle.Flat;
            btnRun.Margin = new Padding(0, 0, 8, 0);
            btnRun.Click += delegate { StartRun("run"); };
            btnStop = new Button();
            btnStop.Text = "Dừng";
            btnStop.Size = new Size(100, 38);
            btnStop.BackColor = Color.IndianRed;
            btnStop.ForeColor = Color.White;
            btnStop.FlatStyle = FlatStyle.Flat;
            btnStop.Enabled = false;
            btnStop.Margin = new Padding(0, 0, 8, 0);
            btnStop.Click += delegate
            {
                if (_engine != null && _running)
                {
                    _engine.RequestStop();
                    btnStop.Enabled = false;
                    lblStatus.Text = "Đang dừng sau bước hiện tại...";
                    AppendLogLine("[UI] Đã yêu cầu dừng — nếu đang bấm Gửi, phần mềm chờ xác nhận xong mới dừng.");
                }
            };
            btnData = new Button();
            btnData.Text = "Mở thư mục dữ liệu";
            btnData.Size = new Size(162, 38);
            btnData.Margin = new Padding(0, 0, 8, 0);
            btnData.Click += delegate
            {
                try
                {
                    string dir = Util.BaseDir();
                    Directory.CreateDirectory(dir);
                    Process.Start("explorer.exe", "\"" + dir + "\"");
                }
                catch (Exception ex) { MessageBox.Show(this, ex.Message, "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            };
            pnlButtons.Controls.Add(btnSetup);
            pnlButtons.Controls.Add(btnTest);
            pnlButtons.Controls.Add(btnRun);
            pnlButtons.Controls.Add(btnStop);
            pnlButtons.Controls.Add(btnData);
            root.Controls.Add(pnlButtons, 0, 2);

            lblStatus = new Label();
            lblStatus.Dock = DockStyle.Fill;
            lblStatus.TextAlign = ContentAlignment.MiddleLeft;
            lblStatus.Font = new Font("Segoe UI", 9F, FontStyle.Bold);
            lblStatus.Text = "Sẵn sàng.";
            root.Controls.Add(lblStatus, 0, 3);

            txtLog = new TextBox();
            txtLog.Dock = DockStyle.Fill;
            txtLog.Multiline = true;
            txtLog.ReadOnly = true;
            txtLog.ScrollBars = ScrollBars.Both;
            txtLog.WordWrap = false;
            txtLog.Font = new Font("Consolas", 9F);
            txtLog.BackColor = Color.FromArgb(250, 250, 250);
            txtLog.Margin = new Padding(0, 4, 0, 0);
            root.Controls.Add(txtLog, 0, 4);

            Controls.Add(root);
        }

        private static string SettingsPath()
        {
            return Path.Combine(Util.BaseDir(), "app-settings.json");
        }

        private static void SetNum(NumericUpDown n, int v)
        {
            decimal d = v;
            if (d < n.Minimum) d = n.Minimum;
            if (d > n.Maximum) d = n.Maximum;
            n.Value = d;
        }

        private void LoadSettings()
        {
            AppSettings s = new AppSettings();
            bool loaded = false;
            try
            {
                string file = SettingsPath();
                if (File.Exists(file))
                {
                    Dictionary<string, object> d = Util.AsDict(Util.Deserialize(File.ReadAllText(file, Encoding.UTF8)));
                    if (d != null)
                    {
                        object o;
                        if (d.TryGetValue("hidden", out o) && o != null) s.hidden = Convert.ToBoolean(o);
                        if (d.TryGetValue("delaySec", out o) && o != null) s.delaySec = Util.Int(d, "delaySec");
                        if (d.TryGetValue("maxPerCycle", out o) && o != null) s.maxPerCycle = Util.Int(d, "maxPerCycle");
                        if (d.TryGetValue("cycles", out o) && o != null) s.cycles = Util.Int(d, "cycles");
                        if (d.TryGetValue("dailyCap", out o) && o != null) s.dailyCap = Util.Int(d, "dailyCap");
                        if (d.TryGetValue("cooldownMin", out o) && o != null) s.cooldownMin = Util.Int(d, "cooldownMin");
                        if (d.TryGetValue("errorBackoffMin", out o) && o != null) s.errorBackoffMin = Util.Int(d, "errorBackoffMin");
                        if (d.TryGetValue("loginWaitMin", out o) && o != null) s.loginWaitMin = Util.Int(d, "loginWaitMin");
                        if (d.TryGetValue("quietHours", out o) && o != null) s.quietHours = Convert.ToBoolean(o);
                        if (d.TryGetValue("quietStart", out o) && o != null) s.quietStart = Util.Str(d, "quietStart");
                        if (d.TryGetValue("quietEnd", out o) && o != null) s.quietEnd = Util.Str(d, "quietEnd");
                        if (d.TryGetValue("dryRun", out o) && o != null) s.dryRun = Convert.ToBoolean(o);
                        if (d.TryGetValue("inboxUrl", out o) && o != null) s.inboxUrl = Util.Str(d, "inboxUrl");
                        if (d.TryGetValue("browser", out o) && o != null) s.browser = Util.Str(d, "browser");
                        if (d.TryGetValue("importBackup", out o) && o != null) s.importBackup = Util.Str(d, "importBackup");
                        loaded = true;
                    }
                }
            }
            catch { }
            if (!loaded) s = new AppSettings();

            chkHidden.Checked = s.hidden;
            SetNum(numDelay, s.delaySec);
            SetNum(numMax, s.maxPerCycle);
            SetNum(numCycles, s.cycles);
            SetNum(numDailyCap, s.dailyCap);
            SetNum(numCooldown, s.cooldownMin);
            SetNum(numBackoff, s.errorBackoffMin);
            SetNum(numLoginWait, s.loginWaitMin);
            chkQuiet.Checked = s.quietHours;
            txtQuietStart.Text = string.IsNullOrEmpty(s.quietStart) ? "22:00" : s.quietStart;
            txtQuietEnd.Text = string.IsNullOrEmpty(s.quietEnd) ? "07:00" : s.quietEnd;
            chkDryRun.Checked = s.dryRun;
            txtInbox.Text = string.IsNullOrEmpty(s.inboxUrl) ? "https://business.facebook.com/latest/inbox/all/" : s.inboxUrl;
            txtBrowser.Text = s.browser ?? "";
            txtBackup.Text = s.importBackup ?? "";
            if (string.IsNullOrEmpty(txtBrowser.Text))
            {
                try { RunnerConfig probe = RunnerConfig.CreateDefault(); probe.Browser = ""; txtBrowser.Text = RunnerEngine.FindBrowser(probe); } catch { }
            }
            try
            {
                ExtensionBundle.Ensure(Path.Combine(Util.BaseDir(), "extension"), RunnerEngine.RunnerVersion);
            }
            catch (Exception ex)
            {
                AppendLogLine("[UI] Không giải nén được extension nhúng: " + ex.Message);
            }
        }

        private AppSettings ReadSettings()
        {
            AppSettings s = new AppSettings();
            s.hidden = chkHidden.Checked;
            s.delaySec = (int)numDelay.Value;
            s.maxPerCycle = (int)numMax.Value;
            s.cycles = (int)numCycles.Value;
            s.dailyCap = (int)numDailyCap.Value;
            s.cooldownMin = (int)numCooldown.Value;
            s.errorBackoffMin = (int)numBackoff.Value;
            s.loginWaitMin = (int)numLoginWait.Value;
            s.quietHours = chkQuiet.Checked;
            s.quietStart = txtQuietStart.Text.Trim();
            s.quietEnd = txtQuietEnd.Text.Trim();
            s.dryRun = chkDryRun.Checked;
            s.inboxUrl = txtInbox.Text.Trim();
            s.browser = txtBrowser.Text.Trim();
            s.importBackup = txtBackup.Text.Trim();
            return s;
        }

        private void SaveSettings()
        {
            try
            {
                Directory.CreateDirectory(Util.BaseDir());
                File.WriteAllText(SettingsPath(), Util.Serialize(ReadSettings()), new UTF8Encoding(false));
            }
            catch { }
        }

        private bool ValidateQuiet(string start, string end)
        {
            foreach (string pair in new string[] { "bắt đầu:" + start, "kết thúc:" + end })
            {
                string label = pair.Substring(0, pair.IndexOf(':'));
                string val = pair.Substring(pair.IndexOf(':') + 1);
                Match m = Regex.Match(val, @"^(\d{1,2}):(\d{2})$");
                if (!m.Success || int.Parse(m.Groups[1].Value) > 23 || int.Parse(m.Groups[2].Value) > 59)
                {
                    MessageBox.Show(this, "Giờ nghỉ (" + label + ") phải có dạng HH:MM, ví dụ 22:00.", "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return false;
                }
            }
            return true;
        }

        private void AppendLogLine(string line)
        {
            if (txtLog.TextLength > 300000) txtLog.Text = txtLog.Text.Substring(txtLog.TextLength - 150000);
            if (txtLog.TextLength > 0) txtLog.AppendText(Environment.NewLine);
            txtLog.AppendText(line ?? "");
            txtLog.SelectionStart = txtLog.TextLength;
            txtLog.ScrollToCaret();
        }

        private void SetRunning(bool running, string status)
        {
            _running = running;
            btnSetup.Enabled = !running;
            btnTest.Enabled = !running;
            btnRun.Enabled = !running;
            btnStop.Enabled = running;
            grpSettings.Enabled = !running;
            lblStatus.Text = status;
            UseWaitCursor = false;
        }

        private void StartRun(string kind)
        {
            if (_running) return;
            AppSettings s = ReadSettings();
            if (chkQuiet.Checked && !ValidateQuiet(s.quietStart, s.quietEnd)) return;
            if (string.IsNullOrEmpty(s.inboxUrl) || !Regex.IsMatch(s.inboxUrl, "^https?://", RegexOptions.IgnoreCase))
            {
                MessageBox.Show(this, "Trang inbox phải bắt đầu bằng http:// hoặc https://.", "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (!string.IsNullOrEmpty(s.browser) && !File.Exists(s.browser))
            {
                MessageBox.Show(this, "Không thấy trình duyệt tại:\n" + s.browser, "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            if (!string.IsNullOrEmpty(s.importBackup) && !File.Exists(s.importBackup))
            {
                MessageBox.Show(this, "Không thấy file backup:\n" + s.importBackup, "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            SaveSettings();

            RunnerConfig c = RunnerConfig.CreateDefault();
            c.Mode = s.hidden ? "hidden" : "visible";
            c.DelaySec = s.delaySec;
            c.MaxPerCycle = s.maxPerCycle;
            c.Cycles = s.cycles;
            c.DailyCap = s.dailyCap;
            c.CooldownMin = s.cooldownMin;
            c.ErrorBackoffMin = s.errorBackoffMin;
            c.LoginWaitMin = s.loginWaitMin;
            c.QuietHours = s.quietHours;
            c.QuietStart = s.quietStart;
            c.QuietEnd = s.quietEnd;
            c.DryRun = s.dryRun;
            c.InboxUrl = s.inboxUrl;
            c.Browser = s.browser;
            c.ImportBackup = s.importBackup;
            c.Extension = Path.Combine(c.BaseDir, "extension");
            try
            {
                ExtensionBundle.Ensure(c.Extension, RunnerEngine.RunnerVersion);
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "Không giải nén được extension mtinbox: " + ex.Message, "mtinbox runner", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string heading;
            if (kind == "setup")
            {
                c.Mode = "visible";
                c.DryRun = true;
                c.KeepOpen = true;
                c.Cycles = 1;
                c.LoginWaitMin = 0;
                c.DailyCap = 0;
                c.CooldownMin = 0;
                c.ErrorBackoffMin = 0;
                c.QuietHours = false;
                heading = "ĐĂNG NHẬP & CÀI ĐẶT (mở cửa sổ riêng, KHÔNG gửi tin)";
            }
            else if (kind == "test")
            {
                c.Cycles = 1;
                if (c.MaxPerCycle == 0 || c.MaxPerCycle > 2) c.MaxPerCycle = 2;
                c.DailyCap = 0;
                c.QuietHours = false;
                c.CooldownMin = 0;
                heading = "CHẠY THỬ " + c.MaxPerCycle + " KHÁCH (chế độ " + (c.Mode == "hidden" ? "ẩn" : "hiển thị") + (c.DryRun ? ", dry-run" : "") + ")";
            }
            else
            {
                heading = "BẮT ĐẦU CHẠY (chế độ " + (c.Mode == "hidden" ? "ẩn" : "hiển thị") + (c.DryRun ? ", dry-run" : "") + ")";
            }

            AppendLogLine("");
            AppendLogLine("=== " + heading + " ===");
            SetRunning(true, kind == "setup" ? "Đang mở cửa sổ Chromium riêng để đăng nhập/cài đặt..." : "Đang chạy...");

            RunnerEngine eng = new RunnerEngine(c, delegate(string line)
            {
                try
                {
                    if (IsHandleCreated && !IsDisposed) BeginInvoke(new Action(delegate { AppendLogLine(line); }));
                }
                catch { }
            });
            _engine = eng;
            Thread t = new Thread(delegate()
            {
                int code = eng.Run();
                try
                {
                    if (IsHandleCreated && !IsDisposed)
                        BeginInvoke(new Action(delegate { OnEngineFinished(code, eng); }));
                }
                catch { }
            });
            t.IsBackground = true;
            t.Start();
        }

        private void OnEngineFinished(int code, RunnerEngine eng)
        {
            if (_engine == eng) _engine = null;
            string status;
            if (code == 0) status = "Đã xong.";
            else if (code == 2) status = "Đã dừng do bất thường / chưa bắt đầu được (mã 2) — xem log.";
            else if (code == 1) status = "Kết thúc có lỗi (mã 1) — xem log.";
            else status = "Đã dừng (mã " + code + ").";
            SetRunning(false, status);
            if (_closeAfterStop)
            {
                _closeAfterStop = false;
                Close();
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (_running && _engine != null)
            {
                if (_closeAfterStop)
                {
                    e.Cancel = true;
                    lblStatus.Text = "Đang dừng sau bước hiện tại (nếu đang gửi sẽ chờ xác nhận)...";
                    return;
                }
                DialogResult r = MessageBox.Show(this,
                    "Runner đang chạy. Dừng sau bước hiện tại rồi thoát?\n(Nếu đang bấm Gửi, phần mềm sẽ chờ xác nhận xong mới thoát; tiến độ được lưu.)",
                    "mtinbox runner", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (r != DialogResult.Yes)
                {
                    e.Cancel = true;
                    return;
                }
                _closeAfterStop = true;
                _engine.RequestStop();
                btnStop.Enabled = false;
                lblStatus.Text = "Đang dừng sau bước hiện tại rồi thoát...";
                AppendLogLine("[UI] Đã yêu cầu dừng và thoát sau bước hiện tại.");
                e.Cancel = true;
                return;
            }
            if (!_running) SaveSettings();
            base.OnFormClosing(e);
        }
    }
}
