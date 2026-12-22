using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

internal static class YingDouyin
{
    const string Uninstall = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\douyin";
    const string Signer = "Douyin Vision Co., Ltd.";

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct TrustFile
    {
        public int size;
        public string path;
        public IntPtr handle, subject;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct TrustData
    {
        public int size;
        public IntPtr callbacks, client;
        public int ui, revocation, choice;
        public IntPtr file;
        public int action;
        public IntPtr state, url;
        public int flags, context;
        public IntPtr settings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    static extern int WinVerifyTrust(IntPtr hwnd, ref Guid action, ref TrustData data);

    static void Verify(string path)
    {
        var action = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        var file = new TrustFile { size = Marshal.SizeOf(typeof(TrustFile)), path = path };
        // Resolve Authenticode timestamps locally. The companion does not use the network.
        var data = new TrustData {
            size = Marshal.SizeOf(typeof(TrustData)), ui = 2, choice = 1, flags = 0x1000,
            file = Marshal.AllocHGlobal(file.size)
        };
        try
        {
            Marshal.StructureToPtr(file, data.file, false);
            if (WinVerifyTrust(new IntPtr(-1), ref action, ref data) != 0)
                throw new InvalidOperationException("抖音客户端签名验证失败，请从官网下载并安装。");
        }
        finally
        {
            Marshal.DestroyStructure(data.file, typeof(TrustFile));
            Marshal.FreeHGlobal(data.file);
        }
        using (var certificate = new X509Certificate2(X509Certificate.CreateFromSignedFile(path)))
        {
            if (certificate.GetNameInfo(X509NameType.SimpleName, false) != Signer ||
                !String.Equals(FileVersionInfo.GetVersionInfo(path).ProductName, "douyin", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("无法确认该程序是官方抖音客户端。");
        }
    }

    internal static string InstalledClient()
    {
        foreach (var hive in new[] { RegistryHive.LocalMachine, RegistryHive.CurrentUser })
        foreach (var view in new[] { RegistryView.Registry32, RegistryView.Registry64 })
        using (var root = RegistryKey.OpenBaseKey(hive, view))
        using (var key = root.OpenSubKey(Uninstall))
        {
            var folder = key == null ? null : key.GetValue("InstallLocation") as string;
            if (String.IsNullOrEmpty(folder) || folder.Length < 3 || folder[1] != ':' || folder[2] != '\\') continue;
            var path = Path.GetFullPath(Path.Combine(folder, "douyin.exe"));
            if (!File.Exists(path)) continue;
            Verify(path);
            return path;
        }
        throw new InvalidOperationException("未找到官方抖音客户端，请先安装 Windows 版抖音。");
    }

    static IntPtr Editor(Process host)
    {
        if (!String.Equals(host.ProcessName, "AfterFX", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("指定的进程不是 After Effects。");
        var info = host.MainModule.FileVersionInfo;
        if (info.ProductName == null || !info.ProductName.StartsWith("Adobe After Effects", StringComparison.Ordinal) ||
            !String.Equals(info.OriginalFilename, "AfterFX.exe", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("无法确认 After Effects 程序身份。");
        var hwnd = Companion.FindWindow(host.Id, true);
        if (hwnd == IntPtr.Zero) throw new InvalidOperationException("未找到 AE 编辑窗口。");
        return hwnd;
    }

    static IntPtr FindClient(string path)
    {
        var clients = Process.GetProcessesByName("douyin");
        try
        {
            foreach (var process in clients)
            {
                var hwnd = Companion.FindWindow(process.Id, false);
                if (hwnd == IntPtr.Zero || process.HasExited) continue;
                if (String.Equals(process.MainModule.FileName, path, StringComparison.OrdinalIgnoreCase)) return hwnd;
            }
            return IntPtr.Zero;
        }
        finally { foreach (var client in clients) client.Dispose(); }
    }

    static void Output(object value)
    {
        Console.WriteLine(new JavaScriptSerializer().Serialize(value));
    }

    static volatile bool disconnected;

    static void Connect(Process host, IntPtr editor, EventWaitHandle stop)
    {
        Output(new { type = "opening" });
        if (Console.IsInputRedirected)
        {
            // Closing the CEP pipe ends the session even if its panel is unloaded.
            ThreadPool.QueueUserWorkItem(delegate {
                try { Console.OpenStandardInput().ReadByte(); }
                catch (IOException error) { Console.Error.WriteLine(error.Message); }
                disconnected = true;
            });
        }
        var path = InstalledClient();
        if (disconnected || stop.WaitOne(0) || host.HasExited) return;
        var hwnd = FindClient(path);
        bool launched = hwnd == IntPtr.Zero;
        if (launched)
        {
            Companion.Launch(path);
            var elapsed = Stopwatch.StartNew();
            while (!stop.WaitOne(180) && !disconnected && !host.HasExited)
            {
                hwnd = FindClient(path);
                if (hwnd != IntPtr.Zero) break;
                if (elapsed.ElapsedMilliseconds >= 20000)
                    throw new InvalidOperationException("抖音已启动，但未找到主窗口。请打开客户端后重试。");
            }
            if (hwnd == IntPtr.Zero) return;
        }
        using (var companion = new Companion(editor, hwnd, launched))
        {
            if (!companion.Follow()) return;
            Output(new { type = "opened" });
            while (!stop.WaitOne(150) && !disconnected && !host.HasExited && companion.Follow()) { }
        }
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        try
        {
            if (args.Length == 1 && args[0] == "--check")
            {
                var info = FileVersionInfo.GetVersionInfo(InstalledClient());
                Output(new { type = "available", version = info.FileVersion });
                return 0;
            }
            int id;
            if (args.Length != 1 || !Int32.TryParse(args[0], out id) || id < 1)
                throw new ArgumentException("请传入 AE 进程编号。");
            Companion.EnableDpi();
            using (var host = Process.GetProcessById(id))
            {
                var editor = Editor(host);
                bool first;
                using (var stop = new EventWaitHandle(false, EventResetMode.ManualReset, @"Local\YingDouyin_" + id, out first))
                {
                    if (first) Connect(host, editor, stop);
                    else stop.Set();
                }
            }
            Output(new { type = "closed" });
            return 0;
        }
        catch (Exception error)
        {
            Output(new { type = "error", message = error.Message });
            return 1;
        }
    }
}
