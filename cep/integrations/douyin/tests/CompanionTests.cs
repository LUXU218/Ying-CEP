using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.ComponentModel;

// Exercise only the window-positioning code. The private desktop is never switched to.
internal static class CompanionTests
{
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateWindowEx(int style, string cls, string text, int flags, int x, int y, int w, int h,
        IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int cmd);
    [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetActiveWindow();
    [DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool MoveWindow(IntPtr window, int x, int y, int w, int h, bool repaint);

    static IntPtr NewWindow(int x, int y, int w, int h)
    {
        var hwnd = CreateWindowEx(0, "STATIC", "", 0x10cf0000, x, y, w, h, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
        if (hwnd == IntPtr.Zero) throw new Win32Exception();
        return hwnd;
    }

    static Companion.Rect Bounds(IntPtr window)
    {
        Companion.Rect result;
        if (!Companion.GetWindowRect(window, out result)) throw new Win32Exception();
        Console.WriteLine("x={0} y={1} width={2} height={3}", result.left, result.top, result.Width, result.Height);
        return result;
    }

    static void Check(bool ok, string label)
    {
        if (!ok) throw new InvalidOperationException(label);
        Console.WriteLine("PASS " + label);
    }

    static int Main()
    {
        try
        {
            Companion.EnableDpi();
            var desktop = CreateDesktop("YingCompanion" + Process.GetCurrentProcess().Id,
                IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
            if (desktop == IntPtr.Zero || !SetThreadDesktop(desktop)) throw new Win32Exception();
            var editor = NewWindow(20, 30, 1360, 850);
            var client = NewWindow(55, 75, 680, 510);
            var other = NewWindow(5, 5, 150, 150);
            var initial = Bounds(client);
            SetActiveWindow(other);
            using (var dock = new Companion(editor, client, false))
            {
                Check(dock.Follow(), "attached");
                var first = Bounds(client);
                Check(first.right <= 1380 && first.right > 1340 && first.left > 20 && first.top > 30 &&
                    first.bottom <= 880, "aligned on the right within host");
                Check(GetActiveWindow() == other, "no activation while unrelated window active");
                Check(MoveWindow(editor, 60, 50, 1360, 850, false) && dock.Follow(), "host moved");
                var moved = Bounds(client);
                Check(moved.left - first.left == 40 && moved.top - first.top == 20, "followed host");
                ShowWindow(editor, 7);
                Check(dock.Follow() && IsIconic(client), "host minimized");
                ShowWindow(editor, 4);
                Check(dock.Follow() && !IsIconic(client), "host restored");
                Check(GetActiveWindow() == other, "other still active");
            }
            Check(Bounds(client).Equals(initial), "original position and dimensions");
            Check(GetActiveWindow() == other, "detach did not activate");
            using (var dock = new Companion(editor, client, true))
                Check(dock.Follow(), "new client");
            Check(IsIconic(client), "new client minimized on detach");
            ShowWindow(client, 4);
            Check(Bounds(client).Equals(initial), "new client restored location");
            ShowWindow(client, 3);
            SetActiveWindow(other);
            using (var dock = new Companion(editor, client, false))
                Check(dock.Follow() && !IsZoomed(client), "maximized client docked");
            Check(IsZoomed(client), "maximized state restored");
            Check(GetActiveWindow() == other, "restoring maximized client did not activate");
            ShowWindow(client, 4);
            Check(Bounds(client).Equals(initial), "restored normal dimensions after maximize");
            using (var dock = new Companion(editor, client, false))
            {
                Check(dock.Follow(), "docked before manual minimize");
                ShowWindow(client, 7);
                Check(!dock.Follow(), "user minimized client");
            }
            Check(IsIconic(client), "manual minimize preserved");
            using (var dock = new Companion(editor, client, false))
                Check(dock.Follow() && !IsIconic(client), "originally minimized client docked");
            Check(IsIconic(client), "originally minimized client restored");
            ShowWindow(client, 4);
            using (var dock = new Companion(editor, client, false))
            {
                Check(dock.Follow(), "reattached");
                ShowWindow(client, 0);
                Check(!dock.Follow(), "hidden by user");
            }
            Check(!IsWindowVisible(client), "hidden state preserved");
            ShowWindow(client, 4);
            using (var dock = new Companion(editor, client, false))
            {
                Check(dock.Follow(), "reattached after hide");
                Check(DestroyWindow(client) && !dock.Follow(), "user closed client");
            }
            DestroyWindow(other);
            DestroyWindow(editor);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            return 1;
        }
    }
}
