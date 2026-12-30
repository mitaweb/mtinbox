// Shared helpers for mtinbox.exe: JSON helpers, minimal CDP client,
// HTTP calls to the local DevTools endpoint and extraction of the embedded
// mtinbox extension. No external NuGet packages; compiled with csc.exe (.NET 4.x).
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace MtInbox
{
    public static class Util
    {
        private static readonly JavaScriptSerializer Ser = new JavaScriptSerializer();
        private static readonly object SerLock = new object();

        public static string Serialize(object o)
        {
            lock (SerLock) { return Ser.Serialize(o); }
        }

        public static object Deserialize(string s)
        {
            lock (SerLock) { return Ser.DeserializeObject(s); }
        }

        public static string JsLit(string s)
        {
            if (s == null) s = "";
            return Serialize(s).Replace("\u2028", "\\u2028").Replace("\u2029", "\\u2029");
        }

        public static Dictionary<string, object> AsDict(object o)
        {
            return o as Dictionary<string, object>;
        }

        public static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null && v != DBNull.Value)
                return Convert.ToString(v, CultureInfo.InvariantCulture);
            return "";
        }

        public static bool Bool(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null && v != DBNull.Value)
            {
                try { return Convert.ToBoolean(v, CultureInfo.InvariantCulture); } catch { return false; }
            }
            return false;
        }

        public static int Int(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null && v != DBNull.Value)
            {
                try { return Convert.ToInt32(v, CultureInfo.InvariantCulture); } catch { return 0; }
            }
            return 0;
        }

        public static string NormPath(string p)
        {
            try
            {
                if (string.IsNullOrEmpty(p)) return "";
                string full = Path.GetFullPath(p);
                return full.TrimEnd('\\', '/').Replace('/', '\\').ToLowerInvariant();
            }
            catch
            {
                return (p ?? "").TrimEnd('\\', '/').Replace('/', '\\').ToLowerInvariant();
            }
        }

        public static string BaseDir()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".mtinbox-runner");
        }
    }

    public class EvalException : Exception
    {
        public EvalException(string message) : base(message) { }
    }

    public class StopException : Exception
    {
        public StopException() : base("Đã dừng theo yêu cầu.") { }
    }

    /// <summary>Very small Chrome DevTools Protocol client over WebSocket.</summary>
    public class CdpClient : IDisposable
    {
        private class Pending
        {
            public ManualResetEventSlim Ev = new ManualResetEventSlim(false);
            public Dictionary<string, object> Result;
            public string Error;
        }

        private readonly string _wsUrl;
        private readonly string _label;
        private readonly Action<CdpClient, Dictionary<string, object>> _onEvent;
        private readonly bool _enableRuntime;
        private ClientWebSocket _ws;
        private Thread _recvThread;
        private int _nextId = 1;
        private volatile bool _closed;
        private readonly Dictionary<int, Pending> _pending = new Dictionary<int, Pending>();
        private readonly object _pendingLock = new object();
        private readonly object _sendLock = new object();

        public CdpClient(string wsUrl, string label, Action<CdpClient, Dictionary<string, object>> onEvent, bool enableRuntime)
        {
            _wsUrl = wsUrl;
            _label = label;
            _onEvent = onEvent;
            _enableRuntime = enableRuntime;
        }

        public bool IsClosed { get { return _closed; } }

        public void Connect()
        {
            _ws = new ClientWebSocket();
            try
            {
                Task t = _ws.ConnectAsync(new Uri(_wsUrl), CancellationToken.None);
                if (!t.Wait(8000)) throw new TimeoutException(_label + ": hết giờ kết nối WebSocket");
            }
            catch (AggregateException ae)
            {
                throw new Exception(_label + ": lỗi kết nối WebSocket: " + (ae.InnerException != null ? ae.InnerException.Message : ae.Message));
            }
            _recvThread = new Thread(ReceiveLoop);
            _recvThread.IsBackground = true;
            _recvThread.Start();
            if (_enableRuntime) Send("Runtime.enable", new Dictionary<string, object>());
        }

        private void ReceiveLoop()
        {
            byte[] buffer = new byte[65536];
            try
            {
                while (!_closed && _ws != null && _ws.State == WebSocketState.Open)
                {
                    using (MemoryStream ms = new MemoryStream())
                    {
                        WebSocketReceiveResult res;
                        do
                        {
                            res = _ws.ReceiveAsync(new ArraySegment<byte>(buffer), CancellationToken.None).Result;
                            if (res.MessageType == WebSocketMessageType.Close)
                            {
                                CloseInternal("kết nối đã đóng");
                                return;
                            }
                            ms.Write(buffer, 0, res.Count);
                        } while (!res.EndOfMessage);
                        string text = Encoding.UTF8.GetString(ms.ToArray());
                        HandleMessage(text);
                    }
                }
            }
            catch (Exception ex)
            {
                CloseInternal(GetBaseMessage(ex));
                return;
            }
            CloseInternal("kết nối đã đóng");
        }

        private static string GetBaseMessage(Exception ex)
        {
            AggregateException ae = ex as AggregateException;
            if (ae != null && ae.InnerException != null) return ae.InnerException.Message;
            return ex != null ? ex.Message : "lỗi không rõ";
        }

        private void HandleMessage(string text)
        {
            Dictionary<string, object> msg;
            try { msg = Util.Deserialize(text) as Dictionary<string, object>; } catch { return; }
            if (msg == null) return;
            object idObj;
            if (msg.TryGetValue("id", out idObj) && idObj != null)
            {
                int id;
                try { id = Convert.ToInt32(idObj, CultureInfo.InvariantCulture); } catch { return; }
                Pending p = null;
                lock (_pendingLock)
                {
                    if (_pending.TryGetValue(id, out p)) _pending.Remove(id);
                }
                if (p == null) return;
                object errObj;
                if (msg.TryGetValue("error", out errObj) && errObj != null)
                {
                    p.Error = _label + ": " + Util.Serialize(errObj);
                }
                else
                {
                    object resultObj;
                    msg.TryGetValue("result", out resultObj);
                    p.Result = Util.AsDict(resultObj) ?? new Dictionary<string, object>();
                }
                p.Ev.Set();
                return;
            }
            object methodObj;
            if (msg.TryGetValue("method", out methodObj) && methodObj != null && _onEvent != null)
            {
                try { _onEvent(this, msg); } catch { }
            }
        }

        private void CloseInternal(string reason)
        {
            if (_closed) return;
            _closed = true;
            List<Pending> list = new List<Pending>();
            lock (_pendingLock)
            {
                foreach (Pending p in _pending.Values) { p.Error = _label + ": " + reason; list.Add(p); }
                _pending.Clear();
            }
            foreach (Pending p in list) { try { p.Ev.Set(); } catch { } }
        }

        public Dictionary<string, object> Send(string method, Dictionary<string, object> parameters)
        {
            if (_closed || _ws == null) throw new Exception(_label + ": kết nối đã đóng");
            int id;
            Pending p = new Pending();
            lock (_pendingLock)
            {
                id = _nextId++;
                _pending[id] = p;
            }
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["id"] = id;
            req["method"] = method;
            if (parameters != null) req["params"] = parameters;
            string json = Util.Serialize(req);
            byte[] bytes = Encoding.UTF8.GetBytes(json);
            try
            {
                lock (_sendLock)
                {
                    Task t = _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None);
                    if (!t.Wait(10000)) throw new Exception(_label + ": hết giờ gửi lệnh " + method);
                }
            }
            catch (Exception ex)
            {
                lock (_pendingLock) { _pending.Remove(id); }
                if (ex is AggregateException && ex.InnerException != null) throw new Exception(_label + ": " + ex.InnerException.Message);
                throw;
            }
            if (!p.Ev.Wait(20000))
            {
                lock (_pendingLock) { _pending.Remove(id); }
                throw new Exception(_label + ": hết giờ chờ phản hồi " + method);
            }
            if (p.Error != null) throw new Exception(p.Error);
            return p.Result ?? new Dictionary<string, object>();
        }

        /// <summary>Fire-and-forget command (safe to call from the receive thread, e.g. handling a JS dialog).</summary>
        public void Notify(string method, Dictionary<string, object> parameters)
        {
            if (_closed || _ws == null) return;
            int id;
            lock (_pendingLock) { id = _nextId++; }
            Dictionary<string, object> req = new Dictionary<string, object>();
            req["id"] = id;
            req["method"] = method;
            if (parameters != null) req["params"] = parameters;
            string json = Util.Serialize(req);
            byte[] bytes = Encoding.UTF8.GetBytes(json);
            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    lock (_sendLock)
                    {
                        if (_ws != null && _ws.State == WebSocketState.Open)
                            _ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None).Wait(5000);
                    }
                }
                catch { }
            });
        }

        /// <summary>Runtime.evaluate in the page/worker; throws EvalException on JS errors.</summary>
        public object Eval(string expression)
        {
            Dictionary<string, object> pars = new Dictionary<string, object>();
            pars["expression"] = expression;
            pars["awaitPromise"] = true;
            pars["returnByValue"] = true;
            Dictionary<string, object> res = Send("Runtime.evaluate", pars);
            object excObj;
            if (res.TryGetValue("exceptionDetails", out excObj) && excObj != null)
            {
                Dictionary<string, object> exc = Util.AsDict(excObj);
                string desc = "";
                Dictionary<string, object> ex = exc != null ? Util.AsDict(exc.ContainsKey("exception") ? exc["exception"] : null) : null;
                if (ex != null) desc = Util.Str(ex, "description");
                if (string.IsNullOrEmpty(desc) && exc != null) desc = Util.Str(exc, "text");
                throw new EvalException(_label + " eval error: " + desc + " | " + (expression.Length > 200 ? expression.Substring(0, 200) : expression));
            }
            Dictionary<string, object> result = res.ContainsKey("result") ? Util.AsDict(res["result"]) : null;
            object value;
            if (result != null && result.TryGetValue("value", out value)) return value;
            return null;
        }

        public void Close()
        {
            try { if (_ws != null && _ws.State == WebSocketState.Open) _ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None).Wait(1000); } catch { }
            CloseInternal("đã đóng");
            try { if (_ws != null) _ws.Dispose(); } catch { }
        }

        public void Dispose() { Close(); }
    }

    /// <summary>HTTP helpers for the local DevTools endpoint (127.0.0.1 only).</summary>
    public static class DevHttp
    {
        public static string Request(int port, string path, string method)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + path);
            req.Method = method;
            req.Proxy = null;
            req.Timeout = 3000;
            req.ReadWriteTimeout = 3000;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }

        public static Dictionary<string, object> Json(int port, string path, string method)
        {
            string text = Request(port, path, method);
            return Util.Deserialize(text) as Dictionary<string, object>;
        }

        public static List<Dictionary<string, object>> Targets(int port)
        {
            List<Dictionary<string, object>> list = new List<Dictionary<string, object>>();
            object o = Util.Deserialize(Request(port, "/json/list", "GET"));
            object[] arr = o as object[];
            if (arr != null)
            {
                foreach (object item in arr)
                {
                    Dictionary<string, object> d = Util.AsDict(item);
                    if (d != null) list.Add(d);
                }
            }
            return list;
        }
    }

    /// <summary>Writes the mtinbox extension embedded in this .exe into a stable folder.</summary>
    public static class ExtensionBundle
    {
        public const string ResourceName = "ext.bundle.json";

        public static void Ensure(string extDir, string version)
        {
            string marker = Path.Combine(extDir, ".bundle-version");
            string manifest = Path.Combine(extDir, "manifest.json");
            if (File.Exists(manifest) && File.Exists(marker))
            {
                try { if (File.ReadAllText(marker, Encoding.UTF8).Trim() == version) return; } catch { }
            }
            string json;
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream(ResourceName))
            {
                if (s == null) throw new Exception("Bản .exe thiếu dữ liệu extension mtinbox (resource " + ResourceName + ").");
                using (StreamReader sr = new StreamReader(s, Encoding.UTF8)) json = sr.ReadToEnd();
            }
            Dictionary<string, object> bundle = Util.Deserialize(json) as Dictionary<string, object>;
            if (bundle == null) throw new Exception("Dữ liệu extension nhúng bị lỗi.");
            object filesObj;
            if (!bundle.TryGetValue("files", out filesObj)) throw new Exception("Dữ liệu extension nhúng thiếu danh sách file.");
            Dictionary<string, object> files = Util.AsDict(filesObj);
            try { if (Directory.Exists(extDir)) Directory.Delete(extDir, true); } catch { }
            Directory.CreateDirectory(extDir);
            foreach (KeyValuePair<string, object> kv in files)
            {
                string rel = kv.Key.Replace('/', Path.DirectorySeparatorChar);
                string dest = Path.Combine(extDir, rel);
                string dir = Path.GetDirectoryName(dest);
                if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                File.WriteAllBytes(dest, Convert.FromBase64String(Convert.ToString(kv.Value)));
            }
            File.WriteAllText(marker, version, new UTF8Encoding(false));
        }
    }
}
