using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

// OCR 辅助程序（Windows 自带 OCR）：截取屏幕指定区域，或用**图片文件**，识别文字。
//
// 用法:
//   ocr-helper.exe <x> <y> <w> <h>          截屏识别（屏幕坐标，物理像素）
//   ocr-helper.exe file <path> [x y w h]    识别图片文件（可选：只识别图内一块）
// 输出: 识别出的文字（多行，UTF-8）。失败时输出空行或 "OCR_ERROR:..."。
// 说明: 这是编译好的 exe，不依赖任何运行时注入（区别于 PowerShell Add-Type）。
//
// 为什么支持文件：查价是"截屏幕上那一小块"，而"截图添加任务"要识别的是
// 游戏自己存下来的 PNG（玩家按 Print Screen 生成的），那种图不在屏幕上摆着，只能读文件。

// 关键：声明进程 DPI-aware，否则 Windows 会对 CopyFromScreen 做 DPI 虚拟化，
// 在系统缩放 ≠100%（如 150%）时坐标会错位，导致截到空白、OCR 识别不出。
// 用 SetProcessDpiAwarenessContext（Win10 1607+）优先，退回旧 API。
[DllImport("user32.dll")]
static extern bool SetProcessDpiAwarenessContext(IntPtr value);

[DllImport("user32.dll")]
static extern bool SetProcessDPIAware();

try
{
    // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
    if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
        SetProcessDPIAware();
}
catch { try { SetProcessDPIAware(); } catch { } }

// 关键：强制 UTF-8 输出。否则 Console.WriteLine 会用系统代码页（中文 Windows 是 GBK），
// 导致 Node spawn 按 UTF-8 解码时中文乱码。
try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }

bool fromFile = args.Length >= 2 && args[0].Equals("file", StringComparison.OrdinalIgnoreCase);
string? filePath = null;
int x = 0, y = 0, w = 0, h = 0;

if (fromFile)
{
    filePath = args[1];
    // 可选裁剪框：file <path> x y w h（不给就整张图）
    if (args.Length >= 6)
    {
        if (!int.TryParse(args[2], out x) || !int.TryParse(args[3], out y) ||
            !int.TryParse(args[4], out w) || !int.TryParse(args[5], out h))
        {
            Console.WriteLine("OCR_ERROR: bad crop args");
            return 1;
        }
    }
    if (!File.Exists(filePath))
    {
        Console.WriteLine("OCR_ERROR: file not found");
        return 1;
    }
}
else
{
    if (args.Length < 4)
    {
        Console.WriteLine("OCR_ERROR: need x y w h");
        return 1;
    }
    if (!int.TryParse(args[0], out x) ||
        !int.TryParse(args[1], out y) ||
        !int.TryParse(args[2], out w) ||
        !int.TryParse(args[3], out h))
    {
        Console.WriteLine("OCR_ERROR: bad args");
        return 1;
    }
}

// 最小尺寸保护（OCR 太小的图识别率差，但至少别崩）
w = Math.Max(8, w);
h = Math.Max(8, h);

try
{
    // 1. 取图：截屏 or 读文件（读文件时可只裁一块）
    Bitmap raw;
    Bitmap? opened = null;
    if (fromFile)
    {
        opened = new Bitmap(filePath!);
        if (w > 0 && h > 0 && args.Length >= 6)
        {
            int cw = Math.Min(w, opened.Width - x);
            int ch = Math.Min(h, opened.Height - y);
            if (cw < 1 || ch < 1)
            {
                Console.WriteLine("OCR_ERROR: crop out of range");
                return 1;
            }
            raw = opened.Clone(new Rectangle(x, y, cw, ch), opened.PixelFormat);
        }
        else
        {
            raw = opened.Clone(new Rectangle(0, 0, opened.Width, opened.Height), opened.PixelFormat);
        }
    }
    else
    {
        raw = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        using var g0 = Graphics.FromImage(raw);
        g0.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
    }

    using (raw)
    using (opened)
    {
        // 1.5 放大 2 倍（高质量插值），提高小字识别率
        const int SCALE = 2;
        using var bmp = new Bitmap(raw.Width * SCALE, raw.Height * SCALE, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            g.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
            g.DrawImage(raw, 0, 0, bmp.Width, bmp.Height);
        }

        // 2. 转成 Windows OCR 需要的 SoftwareBitmap
        using var ms = new MemoryStream();
        bmp.Save(ms, ImageFormat.Png);
        ms.Position = 0;

        var stream = ms.AsRandomAccessStream();
        var decoder = await Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream);
        var softwareBitmap = await decoder.GetSoftwareBitmapAsync(
            Windows.Graphics.Imaging.BitmapPixelFormat.Bgra8,
            Windows.Graphics.Imaging.BitmapAlphaMode.Premultiplied);

        // 3. OCR：优先中文，识别不出再试英文（中文引擎通常也能识别英文）
        var langs = new List<Windows.Globalization.Language>();
        foreach (var l in Windows.Media.Ocr.OcrEngine.AvailableRecognizerLanguages)
        {
            if (l.LanguageTag == "zh-Hans-CN") langs.Add(l);
        }
        // 保证至少有一个语言（按可用顺序补英文/日文）
        foreach (var l in Windows.Media.Ocr.OcrEngine.AvailableRecognizerLanguages)
        {
            if (!langs.Contains(l)) langs.Add(l);
            if (langs.Count >= 2) break;
        }

        var engine = langs.Count > 0
            ? Windows.Media.Ocr.OcrEngine.TryCreateFromLanguage(langs[0])
            : Windows.Media.Ocr.OcrEngine.TryCreateFromUserProfileLanguages();

        if (engine == null)
        {
            Console.WriteLine("OCR_ERROR: no engine");
            return 1;
        }

        var result = await engine.RecognizeAsync(softwareBitmap);

        // 4. 拼出文字（按行，行间用换行符；查价只取第一行，任务识别按行匹配）
        var lines = new List<string>();
        foreach (var line in result.Lines)
        {
            var t = line.Text.Trim();
            if (t.Length > 0) lines.Add(t);
        }
        Console.WriteLine(string.Join("\n", lines));
        return 0;
    }
}
catch (Exception e)
{
    Console.WriteLine("OCR_ERROR: " + e.GetType().Name + ": " + e.Message);
    return 1;
}
