using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

// The two applications keep their original top-level windows and input queues.
internal sealed class Companion : IDisposable
{
    [StructLayout(LayoutKind.Sequential)]
    internal struct Rect
    {
        internal int left, top, right, bottom;
        internal int Width { get { return right - left; } }
        internal int Height { get { return bottom - top; } }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Placement
    {
        internal int length, flags, show, minX, minY, maxX, maxY;
        internal Rect normal;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Startup
    {
        internal int size;
        internal IntPtr reserved, desktop, title;
        internal int x, y, width, height, charsX, charsY, fill, flags;
        internal short show, count;
        internal IntPtr bytes, stdin, stdout, stderr;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Child
    {
        internal IntPtr process, thread;
        internal int pid, tid;
    }

    delegate bool EnumProc(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr data);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, int cmd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int count);
    [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr window, int index);
    [DllImport("user32.dll")] static extern int GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll", SetLastError = true)] internal static extern bool GetWindowRect(IntPtr window, out Rect rect);
    [DllImport("user32.dll", SetLastError = true)] static extern bool GetWindowPlacement(IntPtr window, ref Placement state);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPlacement(IntPtr window, ref Placement state);
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int w, int h, int flags);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window, int cmd);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string app, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes,
        bool inherit, int flags, IntPtr environment, string cwd, ref Startup startup, out Child child);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    const int Hide = 0, Maximized = 3, ShowInactive = 4, MinimizeInactive = 7;
    const int NoActivate = 0x10, NoZOrder = 4, NoMove = 2, NoSize = 1;

    internal static void EnableDpi()
    {
        if (!SetProcessDpiAwarenessContext(new IntPtr(-4)))
            throw new InvalidOperationException("无法获取屏幕缩放信息。");
    }

    internal static void Launch(string path)
    {
        // STARTF_USESHOWWINDOW requests a non-activating launch and the client inherits no CEP pipes.
        var startup = new Startup { size = Marshal.SizeOf(typeof(Startup)), flags = 1, show = ShowInactive };
        Child child;
        if (!CreateProcess(path, new StringBuilder("\"" + path + "\""), IntPtr.Zero, IntPtr.Zero, false, 0,
            IntPtr.Zero, Path.GetDirectoryName(path), ref startup, out child))
            throw new Win32Exception();
        CloseHandle(child.thread);
        CloseHandle(child.process);
    }

    static int Owner(IntPtr window)
    {
        int pid;
        GetWindowThreadProcessId(window, out pid);
        return pid;
    }

    internal static IntPtr FindWindow(int pid, bool editor)
    {
        var best = IntPtr.Zero;
        int area = 0;
        EnumWindows(delegate(IntPtr window, IntPtr data) {
            if (Owner(window) != pid || !IsWindowVisible(window) || GetWindow(window, 4) != IntPtr.Zero) return true;
            if (editor)
            {
                var name = new StringBuilder(128);
                if (GetClassName(window, name, name.Capacity) == 0 ||
                    !name.ToString().StartsWith("AE_CApplication_", StringComparison.Ordinal)) return true;
            }
            else if ((GetWindowLongW(window, -20) & 0x80) != 0) return true; // WS_EX_TOOLWINDOW
            var state = new Placement { length = Marshal.SizeOf(typeof(Placement)) };
            if (!GetWindowPlacement(window, ref state)) return true;
            int w = state.normal.Width, h = state.normal.Height;
            if (w >= 360 && h >= 240 && w * h > area)
            {
                best = window;
                area = w * h;
            }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    readonly IntPtr host, client;
    readonly int hostPid, clientPid;
    readonly bool startMinimized;
    Placement original;
    Rect last;
    bool suspended, above, placed;

    internal Companion(IntPtr editor, IntPtr window, bool launched)
    {
        host = editor;
        client = window;
        hostPid = Owner(host);
        clientPid = Owner(client);
        original.length = Marshal.SizeOf(typeof(Placement));
        if (!GetWindowPlacement(client, ref original)) throw new Win32Exception();
        startMinimized = launched || IsIconic(client);
    }

    internal bool Follow()
    {
        if (Owner(host) != hostPid || Owner(client) != clientPid || !IsWindowVisible(client)) return false;
        if (!IsWindowVisible(host) || IsIconic(host))
        {
            if (!suspended) ShowWindow(client, MinimizeInactive);
            suspended = true;
            return true;
        }
        if (placed && !suspended && IsIconic(client)) return false;
        var foreground = GetForegroundWindow();
        bool raise = foreground == host && IsWindowEnabled(host);
        Rect bounds;
        if (!GetWindowRect(host, out bounds)) throw new Win32Exception();
        if (!placed || suspended || !bounds.Equals(last))
        {
            if (!placed || suspended) ShowWindow(client, ShowInactive);
            int dpi = GetDpiForWindow(host);
            int gap = 10 * dpi / 96;
            int right = bounds.right - gap, top = bounds.top + 52 * dpi / 96;
            int w = Math.Min(bounds.Width - 2 * gap, Math.Max(900 * dpi / 96, bounds.Width / 2));
            int h = bounds.bottom - gap - top;
            if (w < 360 || h < 240) throw new InvalidOperationException("请放大 AE 窗口后重新打开抖音。");
            if (!SetWindowPos(client, IntPtr.Zero, right - w, top, w, h, NoActivate | (raise ? 0 : NoZOrder)))
                throw new Win32Exception();
            // Chromium may enforce a larger minimum width than requested.
            Rect actual;
            if (GetWindowRect(client, out actual) && actual.right > right &&
                !SetWindowPos(client, IntPtr.Zero, Math.Max(bounds.left, right - actual.Width), top, 0, 0, NoSize | NoZOrder | NoActivate))
                throw new Win32Exception();
            placed = true;
            last = bounds;
        }
        else if (raise && !above &&
            !SetWindowPos(client, IntPtr.Zero, 0, 0, 0, 0, NoMove | NoSize | NoActivate))
            throw new Win32Exception();
        above = raise;
        suspended = false;
        return true;
    }

    public void Dispose()
    {
        if (Owner(client) != clientPid) return;
        bool visible = IsWindowVisible(client);
        bool minimize = startMinimized || (IsIconic(client) && !suspended);
        // SW_SHOWMAXIMIZED activates the window. Restore through the minimized
        // placement instead so an unrelated application keeps keyboard focus.
        bool maximized = original.show == Maximized;
        if (maximized) original.flags |= 2; // WPF_RESTORETOMAXIMIZED
        original.show = !visible ? Hide : minimize || maximized ? MinimizeInactive : ShowInactive;
        if (!SetWindowPlacement(client, ref original)) throw new Win32Exception();
        if (visible && maximized && !minimize) ShowWindow(client, ShowInactive);
        // Leave an already-running client accessible behind the editor after detaching.
        if (GetForegroundWindow() == host && Owner(host) == hostPid &&
            !SetWindowPos(client, host, 0, 0, 0, 0, NoMove | NoSize | NoActivate))
            throw new Win32Exception();
    }
}
