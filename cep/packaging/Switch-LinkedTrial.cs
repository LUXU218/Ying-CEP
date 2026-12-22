using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Security.Cryptography;
using System.Text;

internal static class YingTrial
{
    private const string Expected = "__ZXP_SHA256__";
    private static readonly string Home = AppDomain.CurrentDomain.BaseDirectory;
    private static readonly string Backup = Path.Combine(Home, "Before-Ying");
    private static readonly char[] InvalidName = Path.GetInvalidFileNameChars();
    private static string root;

    private static string Digest(Stream input)
    {
        using (input)
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "");
    }

    private static string Fingerprint(string name)
    {
        return File.Exists(name) ? Digest(File.OpenRead(name)) : "-";
    }

    // The first process creation for a newly installed binary can take longer
    // than a normal start. Verify the loader during installation, before the
    // panel needs it. Self-check exits before opening any AE or engine session.
    private static void CheckGuardLoader(string name, string expected)
    {
        string path = Local(root, name);
        using (var pinned = File.OpenRead(path))
        using (var hash = SHA256.Create()) {
            if (BitConverter.ToString(hash.ComputeHash(pinned)).Replace("-", "") != expected)
                throw new InvalidDataException("汉化引擎自检前文件校验失败。");
            var launch = new ProcessStartInfo(path, "--self-check") {
                UseShellExecute = false, CreateNoWindow = true,
                WorkingDirectory = Path.GetDirectoryName(path)
            };
            using (var child = Process.Start(launch)) {
                if (child == null || !child.WaitForExit(15000) || child.ExitCode != 0)
                    throw new IOException("汉化引擎无法完成启动自检。");
            }
        }
    }

    // Only the signed update entries are writable. External model directories
    // are junctions and are intentionally outside the update.
    private static string Local(string folder, string name)
    {
        var path = folder;
        foreach (string part in name.Split('/', '\\')) {
            if (part.Length == 0 || part.EndsWith(".") || part.EndsWith(" ") || part.IndexOfAny(InvalidName) >= 0)
                throw new InvalidDataException(name);
            path = Path.Combine(path, part);
            if ((File.Exists(path) || Directory.Exists(path)) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("不覆盖链接路径 " + path);
        }
        return path;
    }

    private static void WriteFile(string target, Stream input, string sha)
    {
        using (input) {
            var directory = Directory.CreateDirectory(Path.GetDirectoryName(target));
            string temp = Path.Combine(directory.FullName, Guid.NewGuid().ToString("N") + ".part");
            try {
                using (var file = new FileStream(temp, FileMode.CreateNew, FileAccess.Write)) input.CopyTo(file);
                if (Fingerprint(temp) != sha) throw new IOException("写入校验失败 " + target);
                if (File.Exists(target)) File.Replace(temp, target, null);
                else File.Move(temp, target);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
        }
    }

    private static void Restore(Dictionary<string, ZipArchiveEntry> files)
    {
        string[] lines = File.ReadAllLines(Local(Backup, "files.tsv"));
        if (lines.Length < 2 || lines[0] != root || lines[1] != Expected)
            throw new InvalidDataException("备份与当前安装位置或试用包不匹配。");
        var changes = new List<string[]>();
        foreach (var line in lines.Skip(2)) {
            var row = line.Split('\t');
            row[0] = row[0].Replace('\\', '/');
            if (row.Length != 3 || !files.ContainsKey(row[0]) || Digest(files[row[0]].Open()) != row[2])
                throw new InvalidDataException("试用包与备份记录不一致。");
            string current = Fingerprint(Local(root, row[0]));
            if (current == row[1]) continue;
            if (current != row[2]) throw new IOException("文件已由其他程序改动，已停止还原 " + row[0]);
            if (Fingerprint(Local(Backup, row[0])) != row[1]) throw new IOException("备份校验失败 " + row[0]);
            changes.Add(row);
        }
        foreach (var row in changes) {
            var path = Local(root, row[0]);
            if (Fingerprint(path) != row[2]) throw new IOException("文件在还原期间已改变 " + path);
            if (row[1] == "-") File.Delete(path);
            else WriteFile(path, File.OpenRead(Local(Backup, row[0])), row[1]);
        }
        Directory.Move(Backup, Backup + "-restored-" + Guid.NewGuid().ToString("N").Substring(0, 8));
        Console.WriteLine("已还原原版，共还原 {0} 个文件。", changes.Count);
    }

    private static void Install(Dictionary<string, ZipArchiveEntry> files)
    {
        if (Directory.Exists(Backup)) throw new IOException("已存在试用备份。请先还原，保留现有备份。");
        foreach (string file in new[] { "CSXS/manifest.xml", "local/index.cjs", "runtime/media/ffmpeg.exe",
            "runtime/localization/AeLocalizerService.exe", "runtime/installer/AeLocalizerSetup.exe" })
            if (!File.Exists(Local(root, file))) throw new IOException("请先安装完整的映 CEP 本机版，缺少 " + file);
        var rows = new List<string> { root, Expected };
        string staging = Backup + "-prepare-" + Guid.NewGuid().ToString("N");
        Directory.CreateDirectory(staging);
        try {
            foreach (var pair in files) {
                string name = pair.Key;
                var path = Local(root, name);
                string old = Fingerprint(path), next = Digest(pair.Value.Open());
                if (old == next) continue;
                if (old != "-") WriteFile(Local(staging, name), File.OpenRead(path), old);
                rows.Add(name + "\t" + old + "\t" + next);
            }
            File.WriteAllLines(Path.Combine(staging, "files.tsv"), rows, Encoding.UTF8);
            Directory.Move(staging, Backup);
        } finally {
            if (Directory.Exists(staging)) Directory.Delete(Local(Home, Path.GetFileName(staging)), true);
        }
        try {
            const string guard = "runtime/localization/resources/rust-guard/aelocalizer-guard-host.exe";
            string guardHash = null;
            foreach (var line in rows.Skip(2)) {
                var row = line.Split('\t');
                string path = Local(root, row[0]);
                if (Fingerprint(path) != row[1]) throw new IOException("安装期间文件已改变 " + path);
                WriteFile(path, files[row[0]].Open(), row[2]);
                if (String.Equals(row[0], guard, StringComparison.OrdinalIgnoreCase)) guardHash = row[2];
            }
            if (guardHash != null) {
                CheckGuardLoader(guard, guardHash);
                Console.WriteLine("汉化引擎启动自检通过。");
            }
        } catch (Exception failure) {
            Console.Error.WriteLine(failure.Message);
            Restore(files);
            throw new IOException("安装中断，已恢复原文件。", failure);
        }
        Console.WriteLine("已更新 {0} 个文件。重新启动 AE 后打开映。", rows.Count - 2);
        Console.WriteLine("脚本目录 " + Path.Combine(root, "integrations"));
        Console.WriteLine("还原所需备份 " + Backup);
    }

    private static int Main(string[] args)
    {
        try {
            if (args.Length < 1 || args.Length > 2 || (args[0] != "Install" && args[0] != "Restore"))
                throw new ArgumentException("请双击启用或还原入口。");
            root = Path.GetFullPath(args.Length == 2 ? args[1] :
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), @"Adobe\CEP\extensions\AeLocalizer-CEP")).TrimEnd('\\');
            if (!Directory.Exists(root) || !String.Equals(Path.GetFileName(root), "AeLocalizer-CEP", StringComparison.OrdinalIgnoreCase))
                throw new DirectoryNotFoundException("未找到已安装的映 CEP 目录 " + root);
            string extensions = Path.GetDirectoryName(root);
            Local(extensions, Path.GetFileName(root));
            Local(Home, "Before-Ying");
            foreach (var name in new[] { "AfterFX", "Photoshop", "AeLocalizerSetup", "YingPhotoshop", "AeLocalizerService" })
                foreach (var process in Process.GetProcessesByName(name))
                    using (process)
                        if (!process.HasExited || process.MainWindowHandle != IntPtr.Zero)
                            throw new IOException("请保存工作并关闭 " + name + " 后重试。");
            string installLock = Path.Combine(Path.GetDirectoryName(extensions), "AeLocalizer-CEP-install.lock");
            using (File.Open(installLock, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
            using (var input = File.OpenRead(Path.Combine(Home, "Ying-Local.zxp"))) {
                using (var sha = SHA256.Create())
                    if (BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "") != Expected)
                        throw new InvalidDataException("试用包校验失败，请使用与入口配套的原始文件。");
                input.Position = 0;
                using (var zip = new ZipArchive(input, ZipArchiveMode.Read)) {
                    var files = zip.Entries.Where(e => e.Name.Length != 0)
                        .ToDictionary(e => e.FullName.Replace('\\', '/'), StringComparer.OrdinalIgnoreCase);
                    if (files.ContainsKey("files.tsv")) throw new InvalidDataException("试用包占用备份索引 files.tsv。");
                    if (args[0] == "Restore") Restore(files);
                    else Install(files);
                }
            }
            return 0;
        } catch (Exception ex) {
            Console.Error.WriteLine(ex.Message);
            if (Directory.Exists(Backup)) Console.Error.WriteLine("请保留备份 " + Backup);
            return 1;
        }
    }
}
