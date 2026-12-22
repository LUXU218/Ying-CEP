using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

// Photoshop can open an executable without a shell. Each request contains only
// an operation, a pixel count and a mask flag. File paths are derived locally.
internal static class YingPhotoshop
{
    private static readonly Encoding Utf8 = new UTF8Encoding(false);

    private static string Quote(string path)
    {
        if (path.IndexOf('"') >= 0 || !Path.IsPathRooted(path)) throw new InvalidDataException("无效的图片或程序路径。");
        return "\"" + path + "\"";
    }

    private static string ProcessImage(string directory, string config)
    {
        var match = Regex.Match(config.Trim(), @"\A(split|erase|cutout|character) ([0-9]{1,2}) ([01])\z");
        if (!match.Success || int.Parse(match.Groups[2].Value) > 32)
            throw new InvalidDataException("无效的拆图设置。");
        string mode = match.Groups[1].Value;
        bool masked = match.Groups[3].Value == "1";
        if (masked && mode == "character") throw new InvalidDataException("角色分层不接受蒙版。");
        string root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", ".."));
        string node = Path.Combine(root, "runtime", "node", "node.exe");
        string cli = Path.Combine(root, "integrations", "layers", "run.cjs");
        if (!File.Exists(node) || !File.Exists(cli)) throw new FileNotFoundException("未找到映的拆图运行库，请修复安装。");
        string source = Path.Combine(directory, "source.png");
        string mask = Path.Combine(directory, "mask.png");
        string args = Quote(cli) + " " + Quote(source) + " " + mode + " " + match.Groups[2].Value;
        if (masked) args += " " + Quote(mask);
        var settings = new ProcessStartInfo(node, args) {
            WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Utf8, StandardErrorEncoding = Utf8
        };
        string output, last = "";
        using (var child = Process.Start(settings))
        {
            var stdout = child.StandardOutput.ReadToEndAsync();
            string line;
            while ((line = child.StandardError.ReadLine()) != null)
            {
                if (String.IsNullOrWhiteSpace(line)) continue;
                last = line.Trim();
                // Publish complete UTF-8 lines so ExtendScript never reads a partial character.
                var status = Path.Combine(directory, "status.txt");
                if (!File.Exists(status))
                {
                    File.WriteAllText(status + ".part", last, Utf8);
                    File.Move(status + ".part", status);
                }
            }
            child.WaitForExit();
            output = stdout.GetAwaiter().GetResult();
            if (child.ExitCode != 0) throw new InvalidOperationException(last.Length == 0 ? "拆图失败，退出码 " + child.ExitCode : last);
        }
        var result = new JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string, object>>(output);
        string psd = (string)result["psd"];
        if (!String.Equals((string)result["source"], source, StringComparison.OrdinalIgnoreCase)
            || (string)result["mode"] != mode || !Path.IsPathRooted(psd)
            || !String.Equals(psd, Path.Combine((string)result["directory"], "layers.psd"), StringComparison.OrdinalIgnoreCase)
            || !File.Exists(psd)) throw new InvalidDataException("未收到此次拆图的 PSD 文件。");
        return psd;
    }

    private static int Main()
    {
        string spool = Path.Combine(Environment.GetEnvironmentVariable("APPDATA"), "AeLocalizer-CEP", "ps-requests");
        if (!Directory.Exists(spool)) return 2;
        foreach (string folder in Directory.GetDirectories(spool, "ps-*"))
        {
            if (!Regex.IsMatch(Path.GetFileName(folder), @"^ps-[0-9]{13}-[0-9]{1,10}$")
                || (File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0) continue;
            string ready = Path.Combine(folder, "ready.txt"), claim = Path.Combine(folder, "working.txt");
            if (!File.Exists(ready) || File.GetLastWriteTimeUtc(ready) < DateTime.UtcNow.AddMinutes(-2)) continue;
            try { File.Move(ready, claim); }
            catch (IOException) { if (!File.Exists(ready) && File.Exists(claim)) continue; throw; }
            string receipt;
            int exitCode = 0;
            try { receipt = "OK\n" + ProcessImage(folder, File.ReadAllText(claim, Utf8)); }
            catch (Exception error) { receipt = "ERROR\n" + error.Message; exitCode = 1; }
            string result = Path.Combine(folder, "result.txt");
            File.WriteAllText(result + ".part", receipt, Utf8);
            File.Move(result + ".part", result);
            return exitCode;
        }
        return 2;
    }
}
