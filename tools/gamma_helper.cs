using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

namespace AquaMapGammaHelper
{
    internal static class Program
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
        private struct RAMP
        {
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)]
            public ushort[] Red;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)]
            public ushort[] Green;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 256)]
            public ushort[] Blue;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct DISPLAY_DEVICE
        {
            public int cb;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string DeviceName;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceString;
            public int StateFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceID;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
            public string DeviceKey;
        }

        private const int DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 0x1;
        private const int DISPLAY_DEVICE_PRIMARY_DEVICE = 0x4;

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);

        [DllImport("gdi32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateDC(string lpszDriver, string lpszDevice, string lpszOutput, IntPtr lpInitData);

        [DllImport("gdi32.dll")]
        private static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll")]
        private static extern bool GetDeviceGammaRamp(IntPtr hdc, ref RAMP lpRamp);

        [DllImport("gdi32.dll")]
        private static extern bool SetDeviceGammaRamp(IntPtr hdc, ref RAMP lpRamp);

        private sealed class MonitorInfo
        {
            public string name;
            public string label;
            public bool primary;
        }

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        private static readonly Dictionary<string, RAMP> OriginalRamps = new Dictionary<string, RAMP>(StringComparer.OrdinalIgnoreCase);
        private static readonly HashSet<string> ModifiedMonitors = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        private static int Main(string[] args)
        {
            try
            {
                Console.InputEncoding = new UTF8Encoding(false);
                Console.OutputEncoding = new UTF8Encoding(false);
            }
            catch { }

            var monitors = EnumerateMonitors();
            BackupOriginals(monitors);

            if (args != null && args.Length > 0)
            {
                return RunOnce(args, monitors);
            }

            Console.Out.WriteLine("READY " + Json.Serialize(monitors));
            Console.Out.Flush();

            try
            {
                while (true)
                {
                    string raw = Console.In.ReadLine();
                    if (raw == null) break;
                    string line = raw.Trim();
                    if (line.Length == 0) continue;

                    if (string.Equals(line, "quit", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(line, "exit", StringComparison.OrdinalIgnoreCase))
                    {
                        break;
                    }

                    try
                    {
                        string resp = HandleLine(line);
                        Console.Out.WriteLine(resp);
                        Console.Out.Flush();
                    }
                    catch (Exception ex)
                    {
                        Console.Out.WriteLine("ERR " + Sanitize(ex.Message));
                        Console.Out.Flush();
                    }
                }
            }
            finally
            {
                RestoreAllModified();
            }
            return 0;
        }

        private static int RunOnce(string[] args, List<MonitorInfo> monitors)
        {
            string cmd = args[0].Trim().ToLowerInvariant();
            if (cmd == "monitors" || cmd == "--monitors")
            {
                Console.Out.WriteLine(Json.Serialize(monitors));
                return 0;
            }
            if (cmd == "reset")
            {
                string target = args.Length > 1 ? args[1] : "all";
                ApplyLinearReset(target);
                Console.Out.WriteLine("OK");
                return 0;
            }
            if (cmd == "apply" && args.Length > 1)
            {
                string jsonStr = string.Join(" ", args, 1, args.Length - 1);
                string res = HandleApply(jsonStr);
                Console.Out.WriteLine(res);
                return res.StartsWith("OK") ? 0 : 1;
            }
            Console.Error.WriteLine("Usage: gamma_helper.exe [monitors | reset [target] | apply <json>]");
            return 2;
        }

        private static string HandleLine(string line)
        {
            if (string.Equals(line, "monitors", StringComparison.OrdinalIgnoreCase))
            {
                var list = EnumerateMonitors();
                BackupOriginals(list);
                return "OK " + Json.Serialize(list);
            }
            if (line.StartsWith("reset", StringComparison.OrdinalIgnoreCase))
            {
                string target = line.Length > 5 ? line.Substring(5).Trim() : "all";
                if (string.IsNullOrEmpty(target)) target = "all";
                RestoreTarget(target);
                return "OK";
            }
            if (line.StartsWith("apply ", StringComparison.OrdinalIgnoreCase))
            {
                string payload = line.Substring(6).Trim();
                return HandleApply(payload);
            }
            return "ERR unknown command";
        }

        private static List<MonitorInfo> EnumerateMonitors()
        {
            var list = new List<MonitorInfo>();
            var dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(dd);
            uint idx = 0;
            while (EnumDisplayDevices(null, idx, ref dd, 0))
            {
                if ((dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) != 0)
                {
                    bool isPrimary = (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0;
                    string friendly = dd.DeviceName;
                    try
                    {
                        var mon = new DISPLAY_DEVICE();
                        mon.cb = Marshal.SizeOf(mon);
                        if (EnumDisplayDevices(dd.DeviceName, 0, ref mon, 0) && !string.IsNullOrWhiteSpace(mon.DeviceString))
                        {
                            friendly = mon.DeviceString.Trim();
                        }
                    }
                    catch { }

                    list.Add(new MonitorInfo
                    {
                        name = dd.DeviceName,
                        label = string.Format("{0} ({1}){2}", dd.DeviceName.Replace("\\\\.\\", ""), friendly, isPrimary ? " [主屏]" : ""),
                        primary = isPrimary
                    });
                }
                idx++;
                dd = new DISPLAY_DEVICE();
                dd.cb = Marshal.SizeOf(dd);
            }
            return list;
        }

        private static void BackupOriginals(List<MonitorInfo> monitors)
        {
            foreach (var m in monitors)
            {
                if (OriginalRamps.ContainsKey(m.name)) continue;
                RAMP ramp;
                if (TryGetRamp(m.name, out ramp))
                {
                    OriginalRamps[m.name] = CloneRamp(ramp);
                }
            }
        }

        private static string HandleApply(string jsonStr)
        {
            var dict = Json.DeserializeObject(jsonStr) as Dictionary<string, object>;
            if (dict == null) return "ERR invalid json";

            string monitorTarget = ReadStr(dict, "monitor", "primary");
            bool syncRgb = ReadBool(dict, "syncRgb", true);

            double gAll = ReadDouble(dict, "gamma", 1.0);
            double bAll = ReadDouble(dict, "brightness", 0.0);
            double cAll = ReadDouble(dict, "contrast", 0.0);

            double gR = gAll, bR = bAll, cR = cAll;
            double gG = gAll, bG = bAll, cG = cAll;
            double gB = gAll, bB = bAll, cB = cAll;

            if (!syncRgb)
            {
                ReadChannel(dict, "r", ref gR, ref bR, ref cR);
                ReadChannel(dict, "g", ref gG, ref bG, ref cG);
                ReadChannel(dict, "b", ref gB, ref bB, ref cB);
            }

            var monitors = EnumerateMonitors();
            BackupOriginals(monitors);
            var targets = ResolveTargets(monitors, monitorTarget);
            if (targets.Count == 0) return "ERR 未找到可用显示器";

            // 如果之前改过别的显示器但这次目标变窄了（例如从“全部”切到“仅主屏”），先把不在目标里的屏还原
            var targetSet = new HashSet<string>(targets, StringComparer.OrdinalIgnoreCase);
            var toRestore = new List<string>();
            foreach (var mod in ModifiedMonitors)
            {
                if (!targetSet.Contains(mod)) toRestore.Add(mod);
            }
            foreach (var name in toRestore)
            {
                RestoreOne(name);
            }

            var ramp = BuildRamp(gR, bR, cR, gG, bG, cG, gB, bB, cB);
            int okCount = 0;
            foreach (var dev in targets)
            {
                if (TrySetRampWithFallback(dev, ramp))
                {
                    ModifiedMonitors.Add(dev);
                    okCount++;
                }
            }

            if (okCount == 0)
            {
                return "ERR 显卡驱动拒绝了 Gamma 写入（请检查是否开启了 Windows HDR 或自动颜色管理 ACM）";
            }
            return "OK";
        }

        private static List<string> ResolveTargets(List<MonitorInfo> monitors, string target)
        {
            var outList = new List<string>();
            if (string.IsNullOrWhiteSpace(target) || string.Equals(target, "primary", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var m in monitors)
                {
                    if (m.primary) { outList.Add(m.name); break; }
                }
                if (outList.Count == 0 && monitors.Count > 0) outList.Add(monitors[0].name);
                return outList;
            }
            if (string.Equals(target, "all", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var m in monitors) outList.Add(m.name);
                return outList;
            }
            foreach (var m in monitors)
            {
                if (string.Equals(m.name, target, StringComparison.OrdinalIgnoreCase))
                {
                    outList.Add(m.name);
                    break;
                }
            }
            if (outList.Count == 0 && monitors.Count > 0) outList.Add(monitors[0].name);
            return outList;
        }

        private static RAMP BuildRamp(
            double gR, double bR, double cR,
            double gG, double bG, double cG,
            double gB, double bB, double cB)
        {
            var ramp = new RAMP
            {
                Red = BuildChannelLut(gR, bR, cR),
                Green = BuildChannelLut(gG, bG, cG),
                Blue = BuildChannelLut(gB, bB, cB)
            };
            return ramp;
        }

        private static ushort[] BuildChannelLut(double gamma, double brightness, double contrast)
        {
            // 合法范围钳制（与 Gamma Panel 手感一致）
            double g = Clamp(gamma, 0.35, 3.5);
            double b = Clamp(brightness, -50.0, 50.0) / 100.0; // -0.5 ~ +0.5
            // contrast: -50 -> 0.25x, 0 -> 1.0x, +50 -> 2.0x
            double cNorm = Clamp(contrast, -50.0, 50.0) / 50.0;
            double cFactor = cNorm >= 0 ? (1.0 + cNorm * 1.0) : (1.0 + cNorm * 0.75);

            var lut = new ushort[256];
            double invG = 1.0 / g;
            for (int i = 0; i < 256; i++)
            {
                double x = i / 255.0;
                double v = Math.Pow(x, invG);
                v = (v - 0.5) * cFactor + 0.5 + b;
                v = Clamp(v, 0.0, 1.0);
                lut[i] = (ushort)Math.Round(v * 65535.0);
            }
            return lut;
        }

        private static RAMP BuildLinearRamp()
        {
            var r = new RAMP
            {
                Red = new ushort[256],
                Green = new ushort[256],
                Blue = new ushort[256]
            };
            for (int i = 0; i < 256; i++)
            {
                ushort v = (ushort)(i * 256);
                r.Red[i] = v;
                r.Green[i] = v;
                r.Blue[i] = v;
            }
            return r;
        }

        private static bool TryGetRamp(string deviceName, out RAMP ramp)
        {
            ramp = new RAMP { Red = new ushort[256], Green = new ushort[256], Blue = new ushort[256] };
            IntPtr hdc = CreateDC("DISPLAY", deviceName, null, IntPtr.Zero);
            if (hdc == IntPtr.Zero) return false;
            try
            {
                return GetDeviceGammaRamp(hdc, ref ramp);
            }
            finally
            {
                DeleteDC(hdc);
            }
        }

        private static bool TrySetRampWithFallback(string deviceName, RAMP ramp)
        {
            IntPtr hdc = CreateDC("DISPLAY", deviceName, null, IntPtr.Zero);
            if (hdc == IntPtr.Zero) return false;
            try
            {
                if (SetDeviceGammaRamp(hdc, ref ramp)) return true;

                // Windows 驱动有时对极端斜率/纯平段拒绝写入：与线性表按 15% 温和混合后重试一次
                var linear = BuildLinearRamp();
                var soft = BlendRamp(ramp, linear, 0.15);
                if (SetDeviceGammaRamp(hdc, ref soft)) return true;

                var softer = BlendRamp(ramp, linear, 0.35);
                return SetDeviceGammaRamp(hdc, ref softer);
            }
            finally
            {
                DeleteDC(hdc);
            }
        }

        private static RAMP BlendRamp(RAMP a, RAMP b, double bWeight)
        {
            double aWeight = 1.0 - bWeight;
            var outRamp = new RAMP { Red = new ushort[256], Green = new ushort[256], Blue = new ushort[256] };
            for (int i = 0; i < 256; i++)
            {
                outRamp.Red[i] = (ushort)Math.Round(a.Red[i] * aWeight + b.Red[i] * bWeight);
                outRamp.Green[i] = (ushort)Math.Round(a.Green[i] * aWeight + b.Green[i] * bWeight);
                outRamp.Blue[i] = (ushort)Math.Round(a.Blue[i] * aWeight + b.Blue[i] * bWeight);
            }
            return outRamp;
        }

        private static void RestoreTarget(string target)
        {
            if (string.Equals(target, "all", StringComparison.OrdinalIgnoreCase))
            {
                RestoreAllModified();
                return;
            }
            var monitors = EnumerateMonitors();
            foreach (var dev in ResolveTargets(monitors, target))
            {
                RestoreOne(dev);
            }
        }

        private static void ApplyLinearReset(string target)
        {
            var monitors = EnumerateMonitors();
            var linear = BuildLinearRamp();
            foreach (var dev in ResolveTargets(monitors, target))
            {
                IntPtr hdc = CreateDC("DISPLAY", dev, null, IntPtr.Zero);
                if (hdc == IntPtr.Zero) continue;
                try { SetDeviceGammaRamp(hdc, ref linear); }
                finally { DeleteDC(hdc); }
            }
        }

        private static void RestoreAllModified()
        {
            var list = new List<string>(ModifiedMonitors);
            foreach (var dev in list)
            {
                RestoreOne(dev);
            }
        }

        private static void RestoreOne(string deviceName)
        {
            RAMP orig;
            if (!OriginalRamps.TryGetValue(deviceName, out orig))
            {
                orig = BuildLinearRamp();
            }
            IntPtr hdc = CreateDC("DISPLAY", deviceName, null, IntPtr.Zero);
            if (hdc != IntPtr.Zero)
            {
                try { SetDeviceGammaRamp(hdc, ref orig); }
                finally { DeleteDC(hdc); }
            }
            ModifiedMonitors.Remove(deviceName);
        }

        private static RAMP CloneRamp(RAMP src)
        {
            return new RAMP
            {
                Red = (ushort[])src.Red.Clone(),
                Green = (ushort[])src.Green.Clone(),
                Blue = (ushort[])src.Blue.Clone()
            };
        }

        private static void ReadChannel(Dictionary<string, object> dict, string key, ref double g, ref double b, ref double c)
        {
            object obj;
            if (!dict.TryGetValue(key, out obj)) return;
            var ch = obj as Dictionary<string, object>;
            if (ch == null) return;
            g = ReadDouble(ch, "gamma", g);
            b = ReadDouble(ch, "brightness", b);
            c = ReadDouble(ch, "contrast", c);
        }

        private static string ReadStr(Dictionary<string, object> d, string key, string def)
        {
            object v;
            if (d.TryGetValue(key, out v) && v != null) return v.ToString();
            return def;
        }

        private static double ReadDouble(Dictionary<string, object> d, string key, double def)
        {
            object v;
            if (!d.TryGetValue(key, out v) || v == null) return def;
            double r;
            if (double.TryParse(v.ToString(), NumberStyles.Any, CultureInfo.InvariantCulture, out r)) return r;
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

        private static double Clamp(double v, double lo, double hi)
        {
            if (v < lo) return lo;
            if (v > hi) return hi;
            return v;
        }

        private static string Sanitize(string s)
        {
            return string.IsNullOrEmpty(s) ? "" : s.Replace('\r', ' ').Replace('\n', ' ').Trim();
        }
    }
}
