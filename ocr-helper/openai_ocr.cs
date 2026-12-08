using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AquaMapOpenAIOcr
{
    internal class OcrConfig
    {
        public string BaseUrl = "https://api.openai.com/v1";
        public string ApiKey = "";
        public string Model = "gpt-4o-mini";
        public int TimeoutMs = 5500;
        public int FileTimeoutMs = 45000;
        public double Scale = 2.0;
        public int FileMaxDim = 1280;
        public string ImageFormat = "png";
        public long JpegQuality = 85;
        public int MaxTokens = 128;
        public double Temperature = 0.0;
        public string Proxy = "";
        public Dictionary<string, object> ExtraBody = new Dictionary<string, object>();
        public string Prompt = "你是《逃离塔科夫》游戏截图OCR助手。图中是鼠标悬停物品时截取的提示框区域，请准确识别最左侧、最主要的物品完整名称（保留原始中英文、数字和符号）。只输出识别到的名称文本本身，不要添加任何解释、引号、前缀或Markdown格式。如果图中没有可识别文字，请直接返回空。";
        public string FilePrompt = "你是游戏界面OCR助手。请按从上到下的阅读顺序，准确转写图中所有可见文字，每行一条，保留原始中英文和数字，不要添加任何解释或Markdown格式。";
        public bool DebugLog = true;
        public bool DebugSaveImage = false;
    }

    internal static class Program
    {
        private const string EndMark = "__OCR_END__";
        private static readonly string AppDir = AppDomain.CurrentDomain.BaseDirectory;
        private static readonly string ConfigPath = ResolveConfigPath();
        private static readonly string LogDir = ResolveLogDir();
        private static readonly string LogPath = Path.Combine(LogDir, "llm_ocr.log");
        private static readonly string LastCapturePath = Path.Combine(LogDir, "last_capture.png");

        private static string ResolveConfigPath()
        {
            string envPath = Environment.GetEnvironmentVariable("AQUAMAP_OCR_CONFIG");
            if (!string.IsNullOrWhiteSpace(envPath)) return envPath.Trim();
            return Path.Combine(AppDir, "openai_ocr_config.json");
        }

        private static string ResolveLogDir()
        {
            try
            {
                string dir = Path.GetDirectoryName(ConfigPath);
                if (!string.IsNullOrWhiteSpace(dir)) return dir;
            }
            catch { }
            return AppDir;
        }

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
        private static readonly Regex ThinkTagRe = new Regex(@"<think>[\s\S]*?</think>", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex CodeFenceRe = new Regex(@"^```[a-zA-Z0-9_-]*\s*|\s*```$", RegexOptions.Compiled);

        private static OcrConfig _config = new OcrConfig();
        private static DateTime _configMtime = DateTime.MinValue;
        private static HttpClient _httpClient;
        private static string _httpProxyKey = null;

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiFlag);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        private static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll")]
        private static extern bool BitBlt(IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight,
            IntPtr hdcSrc, int nXSrc, int nYSrc, int dwRop);

        private const int SRCCOPY = 0x00CC0020;
        private const int CAPTUREBLT = 0x40000000;

        private static void EnablePerMonitorDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
            }
            catch { }
            try
            {
                // PROCESS_PER_MONITOR_DPI_AWARE = 2
                if (SetProcessDpiAwareness(2) == 0) return;
            }
            catch { }
            try
            {
                SetProcessDPIAware();
            }
            catch { }
        }

        private static void EnableModernTls()
        {
            try
            {
                // TLS 1.2 (3072) + TLS 1.3 (12288)
                ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072 | (SecurityProtocolType)12288;
            }
            catch
            {
                try
                {
                    ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
                }
                catch { }
            }
            ServicePointManager.DefaultConnectionLimit = 8;
        }

        private static int Main(string[] args)
        {
            EnablePerMonitorDpiAwareness();
            EnableModernTls();

            try
            {
                Console.InputEncoding = new UTF8Encoding(false);
                Console.OutputEncoding = new UTF8Encoding(false);
            }
            catch { }

            ReloadConfigIfNeeded(force: true);

            if (args != null && args.Length > 0)
            {
                return RunCliMode(args);
            }

            return RunServeMode();
        }

        private static int RunCliMode(string[] args)
        {
            string first = args[0].Trim().ToLowerInvariant();
            if (first == "--test" || first == "-t")
            {
                return RunSelfTest();
            }

            try
            {
                string text;
                if (first == "f" || first == "file")
                {
                    if (args.Length < 2)
                    {
                        Console.Error.WriteLine("用法: paddle_ocr.exe f <图片路径> [x y w h]");
                        return 2;
                    }
                    Rectangle? box = null;
                    if (args.Length >= 6)
                    {
                        int bx = int.Parse(args[2]);
                        int by = int.Parse(args[3]);
                        int bw = int.Parse(args[4]);
                        int bh = int.Parse(args[5]);
                        box = new Rectangle(bx, by, Math.Max(1, bw), Math.Max(1, bh));
                    }
                    text = RecognizeFile(args[1], box);
                }
                else if (args.Length >= 4)
                {
                    int x = int.Parse(args[0]);
                    int y = int.Parse(args[1]);
                    int w = Math.Max(8, int.Parse(args[2]));
                    int h = Math.Max(8, int.Parse(args[3]));
                    text = RecognizeScreen(x, y, w, h);
                }
                else
                {
                    Console.Error.WriteLine("bad args");
                    return 2;
                }

                if (!string.IsNullOrEmpty(text)) Console.Out.WriteLine(text);
                Console.Out.Flush();
                return 0;
            }
            catch (Exception ex)
            {
                Console.Out.WriteLine("OCR_ERROR: " + ex.Message);
                Console.Out.Flush();
                return 1;
            }
        }

        private static int RunSelfTest()
        {
            Console.WriteLine("配置文件: " + ConfigPath);
            Console.WriteLine("接口地址: " + ResolveEndpoint(_config.BaseUrl));
            Console.WriteLine("模型名称: " + _config.Model);

            string apiKey = ResolveApiKey(_config);
            if (string.IsNullOrWhiteSpace(apiKey))
            {
                Console.WriteLine("测试失败: 未填写 api_key，请编辑 openai_ocr_config.json。");
                return 1;
            }

            // 生成一张写有塔科夫测试物品名的小图，验证多模态视觉接口完整链路
            var sw = Stopwatch.StartNew();
            try
            {
                using (var bmp = new Bitmap(360, 56, PixelFormat.Format24bppRgb))
                using (var g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.FromArgb(20, 22, 24));
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAlias;
                    using (var font = new Font("Microsoft YaHei", 16f, FontStyle.Bold, GraphicsUnit.Pixel))
                    using (var brush = new SolidBrush(Color.FromArgb(235, 232, 220)))
                    {
                        g.DrawString("LEDX 皮肤透照仪", font, brush, new PointF(14, 16));
                    }
                    string res = CallVisionApi(bmp, isFileMode: false);
                    sw.Stop();
                    Console.WriteLine("测试成功 (" + sw.ElapsedMilliseconds + " ms)");
                    Console.WriteLine("识别结果: " + res);
                    return 0;
                }
            }
            catch (Exception ex)
            {
                sw.Stop();
                Console.WriteLine("测试失败 (" + sw.ElapsedMilliseconds + " ms): " + ex.Message);
                return 1;
            }
        }

        private static int RunServeMode()
        {
            Log("服务启动 (OpenAI 兼容视觉 OCR), config=" + ConfigPath);
            // 按 Aquamap 协议向 stderr 输出 ready 表示模型服务已就绪
            Console.Error.WriteLine("ready");
            Console.Error.Flush();

            while (true)
            {
                string rawLine;
                try
                {
                    rawLine = Console.In.ReadLine();
                }
                catch
                {
                    break;
                }
                if (rawLine == null) break;

                string line = rawLine.Trim();
                if (line.Length == 0) continue;

                string low = line.ToLowerInvariant();
                if (low == "quit" || low == "exit" || low == "q") break;

                ReloadConfigIfNeeded(force: false);

                try
                {
                    string result = HandleCommand(line);
                    Emit(result);
                }
                catch (Exception ex)
                {
                    Log("请求失败: " + ex.Message);
                    Emit("OCR_ERROR: " + SanitizeSingleLine(ex.Message));
                }
            }

            Log("服务退出");
            return 0;
        }

        private static void Emit(string text)
        {
            if (!string.IsNullOrEmpty(text))
            {
                Console.Out.Write(text);
                if (!text.EndsWith("\n")) Console.Out.Write('\n');
            }
            Console.Out.Write(EndMark);
            Console.Out.Write('\n');
            Console.Out.Flush();
        }

        private static string HandleCommand(string line)
        {
            // 文件模式: f "path" [x y w h] 或 file "path" [x y w h]
            if (line.StartsWith("f ", StringComparison.OrdinalIgnoreCase) ||
                line.StartsWith("file ", StringComparison.OrdinalIgnoreCase))
            {
                int firstSpace = line.IndexOf(' ');
                string rest = line.Substring(firstSpace + 1).Trim();
                string filePath;
                Rectangle? box;
                ParseFileCommandArgs(rest, out filePath, out box);
                return RecognizeFile(filePath, box);
            }

            // 截屏模式: x y w h
            string[] parts = line.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 4)
            {
                throw new ArgumentException("need x y w h");
            }
            int x, y, w, h;
            if (!int.TryParse(parts[0], out x) ||
                !int.TryParse(parts[1], out y) ||
                !int.TryParse(parts[2], out w) ||
                !int.TryParse(parts[3], out h))
            {
                throw new ArgumentException("bad args");
            }
            w = Math.Max(8, w);
            h = Math.Max(8, h);
            return RecognizeScreen(x, y, w, h);
        }

        private static void ParseFileCommandArgs(string rest, out string filePath, out Rectangle? box)
        {
            box = null;
            if (rest.StartsWith("\""))
            {
                int closeQuote = rest.IndexOf('"', 1);
                if (closeQuote > 1)
                {
                    filePath = rest.Substring(1, closeQuote - 1);
                    string tail = rest.Substring(closeQuote + 1).Trim();
                    if (tail.Length > 0)
                    {
                        box = ParseOptionalBox(tail);
                    }
                    return;
                }
            }

            // 无引号情况：末尾如果有 4 个整数，则视为裁剪框，前面是路径
            string[] tokens = rest.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length >= 5)
            {
                int n = tokens.Length;
                int bx, by, bw, bh;
                if (int.TryParse(tokens[n - 4], out bx) &&
                    int.TryParse(tokens[n - 3], out by) &&
                    int.TryParse(tokens[n - 2], out bw) &&
                    int.TryParse(tokens[n - 1], out bh))
                {
                    filePath = string.Join(" ", tokens, 0, n - 4).Trim('"');
                    box = new Rectangle(bx, by, Math.Max(1, bw), Math.Max(1, bh));
                    return;
                }
            }

            filePath = rest.Trim('"');
        }

        private static Rectangle? ParseOptionalBox(string tail)
        {
            string[] parts = tail.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 4) return null;
            int bx, by, bw, bh;
            if (int.TryParse(parts[0], out bx) &&
                int.TryParse(parts[1], out by) &&
                int.TryParse(parts[2], out bw) &&
                int.TryParse(parts[3], out bh))
            {
                return new Rectangle(bx, by, Math.Max(1, bw), Math.Max(1, bh));
            }
            return null;
        }

        private static Bitmap CaptureScreenBitmap(int x, int y, int w, int h)
        {
            var bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            try
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    IntPtr screenDc = GetDC(IntPtr.Zero);
                    if (screenDc != IntPtr.Zero)
                    {
                        IntPtr destDc = IntPtr.Zero;
                        try
                        {
                            destDc = g.GetHdc();
                            if (BitBlt(destDc, 0, 0, w, h, screenDc, x, y, SRCCOPY | CAPTUREBLT))
                            {
                                return bmp;
                            }
                        }
                        finally
                        {
                            if (destDc != IntPtr.Zero) g.ReleaseHdc(destDc);
                            ReleaseDC(IntPtr.Zero, screenDc);
                        }
                    }
                    // 兜底：使用 GDI+ CopyFromScreen
                    g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                }
                return bmp;
            }
            catch
            {
                bmp.Dispose();
                throw;
            }
        }

        private static string RecognizeScreen(int x, int y, int w, int h)
        {
            var sw = Stopwatch.StartNew();
            using (var rawBmp = CaptureScreenBitmap(x, y, w, h))
            {
                double scale = _config.Scale;
                if (scale <= 0) scale = 1.0;
                if (w >= 700 && scale > 1.5) scale = 1.5;

                using (var processed = ResizeBitmap(rawBmp, scale))
                {
                    if (_config.DebugSaveImage)
                    {
                        try { processed.Save(LastCapturePath, ImageFormat.Png); } catch { }
                    }
                    string text = CallVisionApi(processed, isFileMode: false);
                    sw.Stop();
                    Log(string.Format("screen ({0},{1} {2}x{3} -> {4}x{5}) {6}ms => {7}",
                        x, y, w, h, processed.Width, processed.Height, sw.ElapsedMilliseconds,
                        text.Replace("\r", "").Replace("\n", " / ")));
                    return text;
                }
            }
        }

        private static string RecognizeFile(string path, Rectangle? box)
        {
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
            {
                throw new FileNotFoundException("image not found: " + path);
            }

            var sw = Stopwatch.StartNew();
            using (var src = new Bitmap(path))
            {
                Rectangle cropRect = new Rectangle(0, 0, src.Width, src.Height);
                if (box.HasValue)
                {
                    int cx = Math.Max(0, Math.Min(src.Width - 1, box.Value.X));
                    int cy = Math.Max(0, Math.Min(src.Height - 1, box.Value.Y));
                    int cw = Math.Max(1, Math.Min(src.Width - cx, box.Value.Width));
                    int ch = Math.Max(1, Math.Min(src.Height - cy, box.Value.Height));
                    cropRect = new Rectangle(cx, cy, cw, ch);
                }

                using (var cropped = src.Clone(cropRect, PixelFormat.Format24bppRgb))
                {
                    double scale = 1.0;
                    int maxDim = Math.Max(cropped.Width, cropped.Height);
                    if (_config.FileMaxDim > 0 && maxDim > _config.FileMaxDim)
                    {
                        scale = (double)_config.FileMaxDim / maxDim;
                    }
                    else if (cropped.Width < 500 && _config.Scale > 1.0)
                    {
                        scale = Math.Min(2.0, _config.Scale);
                    }

                    using (var processed = ResizeBitmap(cropped, scale))
                    {
                        string text = CallVisionApi(processed, isFileMode: true);
                        sw.Stop();
                        Log(string.Format("file ({0} -> {1}x{2}) {3}ms => {4}",
                            Path.GetFileName(path), processed.Width, processed.Height, sw.ElapsedMilliseconds,
                            text.Replace("\r", "").Replace("\n", " / ")));
                        return text;
                    }
                }
            }
        }

        private static Bitmap ResizeBitmap(Bitmap src, double scale)
        {
            if (Math.Abs(scale - 1.0) < 0.01)
            {
                return new Bitmap(src);
            }
            int nw = Math.Max(1, (int)Math.Round(src.Width * scale));
            int nh = Math.Max(1, (int)Math.Round(src.Height * scale));
            var dst = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
            using (var g = Graphics.FromImage(dst))
            {
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(src, 0, 0, nw, nh);
            }
            return dst;
        }

        private static string EncodeImageDataUri(Bitmap bmp)
        {
            bool useJpeg = string.Equals(_config.ImageFormat, "jpg", StringComparison.OrdinalIgnoreCase) ||
                           string.Equals(_config.ImageFormat, "jpeg", StringComparison.OrdinalIgnoreCase);

            using (var ms = new MemoryStream())
            {
                if (useJpeg)
                {
                    ImageCodecInfo jpgCodec = GetEncoder(ImageFormat.Jpeg);
                    if (jpgCodec != null)
                    {
                        var encParams = new EncoderParameters(1);
                        long q = Math.Max(30, Math.Min(100, _config.JpegQuality));
                        encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
                        bmp.Save(ms, jpgCodec, encParams);
                    }
                    else
                    {
                        bmp.Save(ms, ImageFormat.Jpeg);
                    }
                    return "data:image/jpeg;base64," + Convert.ToBase64String(ms.ToArray());
                }
                else
                {
                    bmp.Save(ms, ImageFormat.Png);
                    return "data:image/png;base64," + Convert.ToBase64String(ms.ToArray());
                }
            }
        }

        private static ImageCodecInfo GetEncoder(ImageFormat format)
        {
            foreach (var codec in ImageCodecInfo.GetImageDecoders())
            {
                if (codec.FormatID == format.Guid) return codec;
            }
            return null;
        }

        private static string CallVisionApi(Bitmap bmp, bool isFileMode)
        {
            string apiKey = ResolveApiKey(_config);
            if (string.IsNullOrWhiteSpace(apiKey))
            {
                throw new InvalidOperationException("未配置 api_key，请编辑 openai_ocr_config.json");
            }

            string endpoint = ResolveEndpoint(_config.BaseUrl);
            string dataUri = EncodeImageDataUri(bmp);
            string prompt = isFileMode ? _config.FilePrompt : _config.Prompt;
            int timeoutMs = isFileMode ? _config.FileTimeoutMs : _config.TimeoutMs;
            if (timeoutMs < 1000) timeoutMs = 5500;

            var payload = new Dictionary<string, object>
            {
                { "model", _config.Model },
                { "temperature", _config.Temperature },
                { "max_tokens", isFileMode ? Math.Max(512, _config.MaxTokens) : _config.MaxTokens },
                { "messages", new object[]
                    {
                        new Dictionary<string, object>
                        {
                            { "role", "user" },
                            { "content", new object[]
                                {
                                    new Dictionary<string, object>
                                    {
                                        { "type", "text" },
                                        { "text", prompt }
                                    },
                                    new Dictionary<string, object>
                                    {
                                        { "type", "image_url" },
                                        { "image_url", new Dictionary<string, object>
                                            {
                                                { "url", dataUri },
                                                { "detail", isFileMode ? "high" : "low" }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            };

            // 合并用户自定义 extra_body（例如关闭思考模式 enable_thinking: false 等）
            if (_config.ExtraBody != null)
            {
                foreach (var kv in _config.ExtraBody)
                {
                    payload[kv.Key] = kv.Value;
                }
            }

            string bodyJson = Json.Serialize(payload);
            var client = GetHttpClient(_config.Proxy);

            using (var req = new HttpRequestMessage(HttpMethod.Post, endpoint))
            {
                req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
                req.Content = new StringContent(bodyJson, Encoding.UTF8, "application/json");

                using (var cts = new CancellationTokenSource(timeoutMs))
                {
                    HttpResponseMessage resp;
                    try
                    {
                        resp = client.SendAsync(req, cts.Token).GetAwaiter().GetResult();
                    }
                    catch (TaskCanceledException)
                    {
                        throw new TimeoutException("API 请求超时 (" + timeoutMs + "ms)");
                    }

                    using (resp)
                    {
                        string respBody = resp.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                        if (!resp.IsSuccessStatusCode)
                        {
                            string snippet = respBody != null && respBody.Length > 260 ? respBody.Substring(0, 260) : (respBody ?? "");
                            throw new InvalidOperationException("HTTP " + (int)resp.StatusCode + ": " + SanitizeSingleLine(snippet));
                        }
                        return ExtractTextFromResponse(respBody);
                    }
                }
            }
        }

        private static string ExtractTextFromResponse(string respBody)
        {
            if (string.IsNullOrWhiteSpace(respBody)) return "";
            var root = Json.DeserializeObject(respBody) as Dictionary<string, object>;
            if (root == null) return "";

            object choicesObj;
            if (!root.TryGetValue("choices", out choicesObj)) return "";
            var choices = choicesObj as object[];
            if (choices == null || choices.Length == 0) return "";

            var firstChoice = choices[0] as Dictionary<string, object>;
            if (firstChoice == null) return "";

            object msgObj;
            if (!firstChoice.TryGetValue("message", out msgObj)) return "";
            var msg = msgObj as Dictionary<string, object>;
            if (msg == null) return "";

            object contentObj;
            if (!msg.TryGetValue("content", out contentObj) || contentObj == null) return "";

            string rawText = "";
            if (contentObj is string)
            {
                rawText = (string)contentObj;
            }
            else if (contentObj is object[])
            {
                var sb = new StringBuilder();
                foreach (var item in (object[])contentObj)
                {
                    var part = item as Dictionary<string, object>;
                    if (part == null) continue;
                    object textVal;
                    if (part.TryGetValue("text", out textVal) && textVal != null)
                    {
                        if (sb.Length > 0) sb.Append('\n');
                        sb.Append(textVal.ToString());
                    }
                }
                rawText = sb.ToString();
            }

            return CleanModelOutput(rawText);
        }

        private static string CleanModelOutput(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return "";
            string s = ThinkTagRe.Replace(raw, "").Trim();
            s = CodeFenceRe.Replace(s, "").Trim();

            var lines = new List<string>();
            foreach (var l in s.Split(new[] { "\r\n", "\n", "\r" }, StringSplitOptions.RemoveEmptyEntries))
            {
                string t = l.Trim();
                if (t.Length == 0) continue;
                // 避免模型误输出“无文字/空”类提示语被当成物品名
                if (t == "无" || t == "空" || t == "无文字" || string.Equals(t, "none", StringComparison.OrdinalIgnoreCase)) continue;
                lines.Add(t);
            }
            return string.Join("\n", lines);
        }

        private static string ResolveEndpoint(string baseUrl)
        {
            string u = (baseUrl ?? "").Trim().TrimEnd('/');
            if (u.Length == 0) u = "https://api.openai.com/v1";
            if (u.EndsWith("/chat/completions", StringComparison.OrdinalIgnoreCase)) return u;
            return u + "/chat/completions";
        }

        private static string ResolveApiKey(OcrConfig cfg)
        {
            string k = (cfg.ApiKey ?? "").Trim();
            if (k.Length == 0 || k.Contains("请替换") || k == "sk-xxxxxxxxxxxxxxxx")
            {
                string env = Environment.GetEnvironmentVariable("OPENAI_API_KEY");
                if (!string.IsNullOrWhiteSpace(env)) return env.Trim();
                return "";
            }
            return k;
        }

        private static HttpClient GetHttpClient(string proxyUrl)
        {
            string key = (proxyUrl ?? "").Trim();
            if (_httpClient != null && _httpProxyKey == key) return _httpClient;

            var handler = new HttpClientHandler();
            if (key.Length > 0)
            {
                handler.Proxy = new WebProxy(key);
                handler.UseProxy = true;
            }
            var client = new HttpClient(handler);
            client.Timeout = Timeout.InfiniteTimeSpan; // 单次超时由 CancellationTokenSource 精细控制
            var old = _httpClient;
            _httpClient = client;
            _httpProxyKey = key;
            if (old != null)
            {
                try { old.Dispose(); } catch { }
            }
            return client;
        }

        private static void ReloadConfigIfNeeded(bool force)
        {
            try
            {
                if (!File.Exists(ConfigPath)) return;
                DateTime mtime = File.GetLastWriteTimeUtc(ConfigPath);
                if (!force && mtime == _configMtime) return;

                string text = File.ReadAllText(ConfigPath, Encoding.UTF8);
                var dict = Json.DeserializeObject(text) as Dictionary<string, object>;
                if (dict == null) return;

                var cfg = new OcrConfig();
                cfg.BaseUrl = ReadStr(dict, "base_url", cfg.BaseUrl);
                cfg.ApiKey = ReadStr(dict, "api_key", cfg.ApiKey);
                cfg.Model = ReadStr(dict, "model", cfg.Model);
                cfg.TimeoutMs = ReadInt(dict, "timeout_ms", cfg.TimeoutMs);
                cfg.FileTimeoutMs = ReadInt(dict, "file_timeout_ms", cfg.FileTimeoutMs);
                cfg.Scale = ReadDouble(dict, "scale", cfg.Scale);
                cfg.FileMaxDim = ReadInt(dict, "file_max_dim", cfg.FileMaxDim);
                cfg.ImageFormat = ReadStr(dict, "image_format", cfg.ImageFormat);
                cfg.JpegQuality = ReadInt(dict, "jpeg_quality", (int)cfg.JpegQuality);
                cfg.MaxTokens = ReadInt(dict, "max_tokens", cfg.MaxTokens);
                cfg.Temperature = ReadDouble(dict, "temperature", cfg.Temperature);
                cfg.Proxy = ReadStr(dict, "proxy", cfg.Proxy);
                cfg.Prompt = ReadStr(dict, "prompt", cfg.Prompt);
                cfg.FilePrompt = ReadStr(dict, "file_prompt", cfg.FilePrompt);
                cfg.DebugLog = ReadBool(dict, "debug_log", cfg.DebugLog);
                cfg.DebugSaveImage = ReadBool(dict, "debug_save_image", cfg.DebugSaveImage);

                object extraObj;
                if (dict.TryGetValue("extra_body", out extraObj) && extraObj is Dictionary<string, object>)
                {
                    cfg.ExtraBody = (Dictionary<string, object>)extraObj;
                }

                _config = cfg;
                _configMtime = mtime;
                if (!force) Log("已热重载配置: model=" + cfg.Model + ", base_url=" + cfg.BaseUrl);
            }
            catch (Exception ex)
            {
                Log("读取配置失败: " + ex.Message);
            }
        }

        private static string ReadStr(Dictionary<string, object> d, string key, string def)
        {
            object v;
            if (d.TryGetValue(key, out v) && v != null) return v.ToString();
            return def;
        }

        private static int ReadInt(Dictionary<string, object> d, string key, int def)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return def;
            int r;
            if (int.TryParse(v.ToString(), out r)) return r;
            return def;
        }

        private static double ReadDouble(Dictionary<string, object> d, string key, double def)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return def;
            double r;
            if (double.TryParse(v.ToString(), System.Globalization.NumberStyles.Any,
                System.Globalization.CultureInfo.InvariantCulture, out r)) return r;
            return def;
        }

        private static bool ReadBool(Dictionary<string, object> d, string key, bool def)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return def;
            bool r;
            if (bool.TryParse(v.ToString(), out r)) return r;
            return def;
        }

        private static string SanitizeSingleLine(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace('\r', ' ').Replace('\n', ' ').Trim();
        }

        private static void Log(string msg)
        {
            if (!_config.DebugLog) return;
            try
            {
                var fi = new FileInfo(LogPath);
                if (fi.Exists && fi.Length > 2 * 1024 * 1024)
                {
                    File.WriteAllText(LogPath, "", new UTF8Encoding(false));
                }
                string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + " " + msg + Environment.NewLine;
                File.AppendAllText(LogPath, line, new UTF8Encoding(false));
            }
            catch { }
        }
    }
}
