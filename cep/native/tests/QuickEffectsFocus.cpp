#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <filesystem>
#include <stdexcept>
#include <string>

// QuickEffectsFocus.exe <picker.exe> <staged frontend> <fresh WebView2 profile>
// All windows and messages stay on a new, noninteractive desktop. No input is injected.
namespace {
HANDLE toPicker, fromPicker;
PROCESS_INFORMATION picker{};
std::string buffer;

void require(bool ok, const char* message) {
    if (!ok) throw std::runtime_error(message);
}

void pump(DWORD duration) {
    const auto deadline = GetTickCount64() + duration;
    do {
        MSG msg{};
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        Sleep(5);
    } while (GetTickCount64() < deadline);
}

void send(std::string text) {
    text += '\n';
    DWORD written{};
    require(WriteFile(toPicker, text.data(), static_cast<DWORD>(text.size()), &written, nullptr) &&
        written == text.size(), "write command");
}

std::string receive(const char* type) {
    auto deadline = GetTickCount64() + 15000;
    while (GetTickCount64() < deadline) {
        const auto end = buffer.find('\n');
        if (end != std::string::npos) {
            const auto line = buffer.substr(0, end);
            buffer.erase(0, end + 1);
            std::puts(line.c_str());
            if (!line.starts_with('{') || line.find(R"("type":"warning")") != std::string::npos) continue;
            require(line.find(std::string(R"("type":")") + type + '"') != std::string::npos, "unexpected picker event");
            return line;
        }
        pump(5);
        DWORD available{};
        require(PeekNamedPipe(fromPicker, nullptr, 0, nullptr, &available, nullptr), "picker disconnected");
        if (available) {
            char chunk[4096];
            DWORD length{};
            require(ReadFile(fromPicker, chunk, sizeof(chunk), &length, nullptr), "read event");
            buffer.append(chunk, length);
        }
    }
    throw std::runtime_error(type);
}

void launch(wchar_t** args, std::wstring& desktop) {
    SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
    HANDLE input{}, output{};
    require(CreatePipe(&input, &toPicker, &inherit, 0) && CreatePipe(&fromPicker, &output, &inherit, 0) &&
        SetHandleInformation(toPicker, HANDLE_FLAG_INHERIT, 0) && SetHandleInformation(fromPicker, HANDLE_FLAG_INHERIT, 0),
        "create picker pipes");
    STARTUPINFOW start{sizeof(start)};
    start.lpDesktop = desktop.data();
    start.dwFlags = STARTF_USESTDHANDLES;
    start.hStdInput = input;
    start.hStdOutput = start.hStdError = output;
    auto command = L"\"" + std::wstring(args[1]) + L"\" " + std::to_wstring(GetCurrentProcessId()) +
        L" \"" + args[2] + L"\" \"" + args[3] + L"\"";
    require(CreateProcessW(args[1], command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr,
        &start, &picker), "launch picker");
    CloseHandle(input);
    CloseHandle(output);
    CloseHandle(picker.hThread);
}

void checkWindow(HWND popup, bool visible, const char* stage, HWND expectedActive) {
    // Windows only exposes GetForegroundWindow on the input desktop. Inspect actual activation
    // and keyboard focus on the shared test queue without ever switching the user's desktop.
    GUITHREADINFO gui{sizeof(gui)};
    require(GetGUIThreadInfo(picker.dwThreadId, &gui), "read picker thread focus");
    RECT bounds{};
    require(GetWindowRect(popup, &bounds), "read popup dimensions");
    std::printf("%s hwnd=%p active=%p focus=%p visible=%d size=%ldx%ld\n", stage, popup, gui.hwndActive, gui.hwndFocus,
        IsWindowVisible(popup), bounds.right - bounds.left, bounds.bottom - bounds.top);
    require((IsWindowVisible(popup) != FALSE) == visible, stage);
    if (visible) {
        require(bounds.right > bounds.left && bounds.bottom > bounds.top, "empty popup");
        require(gui.hwndActive == expectedActive, "unexpected active window");
        require(gui.hwndFocus == expectedActive || IsChild(expectedActive, gui.hwndFocus), "unexpected keyboard focus");
    }
}

void focus(HWND window) {
    SetActiveWindow(window);
    SetFocus(window);
    NotifyWinEvent(EVENT_SYSTEM_FOREGROUND, window, OBJID_WINDOW, CHILDID_SELF);
    pump(1000);
}

void sendKey(HWND target, UINT key) {
    const auto code = (MapVirtualKeyW(key, MAPVK_VK_TO_VSC) << 16) | 1;
    require(PostMessageW(target, WM_KEYDOWN, key, code) &&
        PostMessageW(target, WM_KEYUP, key, code | 0xc0000000), "post key to test window");
    pump(400);
}

void checkCapsule(HWND popup) {
    RECT bounds{};
    require(GetClientRect(popup, &bounds), "read capsule dimensions");
    require(bounds.bottom == MulDiv(48, GetDpiForWindow(popup), 96), "unexpected empty height");
    const auto shape = CreateRectRgn(0, 0, 0, 0);
    require(shape && GetWindowRgn(popup, shape) == COMPLEXREGION, "missing rounded outline");
    require(!PtInRegion(shape, 2, 2) && PtInRegion(shape, 2, bounds.bottom / 2), "capsule outline");
    DeleteObject(shape);
}

void exercise(wchar_t** args) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    std::wstring desktop = L"AeLocPickerFocus" + std::to_wstring(GetCurrentProcessId());
    const auto desk = CreateDesktopW(desktop.c_str(), nullptr, nullptr, 0, GENERIC_ALL, nullptr);
    require(desk && SetThreadDesktop(desk), "isolate desktop");
    WNDCLASSW wc{};
    wc.hInstance = GetModuleHandleW(nullptr);
    wc.lpfnWndProc = DefWindowProcW;
    wc.lpszClassName = L"AE_CApplication_TestHost";
    require(RegisterClassW(&wc), "register test window");
    const auto host = CreateWindowW(wc.lpszClassName, L"Host", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        10, 10, 700, 600, nullptr, nullptr, wc.hInstance, nullptr);
    const auto other = CreateWindowW(L"STATIC", L"Other", WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        740, 10, 400, 200, nullptr, nullptr, wc.hInstance, nullptr);
    require(host && other, "create test windows");
    std::printf("desktop=%ls host=%p other=%p\n", desktop.c_str(), host, other);
    launch(args, desktop);
    receive("connected");
    require(AttachThreadInput(GetCurrentThreadId(), picker.dwThreadId, TRUE), "join test input queues");
    send(R"({"type":"summon","session":0})");
    const auto opened = receive("opened");
    require(opened.find(R"("session":1)") != std::string::npos, "session 1");
    const auto popup = FindWindowW(L"AeLocalizerQuickEffects", nullptr);
    DWORD pid{};
    require(popup && GetWindowThreadProcessId(popup, &pid) && pid == picker.dwProcessId, "unexpected window owner");
    send(R"({"type":"open","session":1,"preference":{"favorites":[],"recent":[]},"colorMode":"dark"})");
    for (int i = 0; i < 4; ++i) {
        const auto line = receive("request");
        const auto id = line.find(R"("id":")");
        require(id != std::string::npos, "missing request id");
        const auto value = line.substr(id + 6, line.find('"', id + 6) - id - 6);
        std::string data;
        if (line.find(R"("action":"open")") != std::string::npos) data = "{}";
        else if (line.find(R"("action":"view")") != std::string::npos)
            data = R"({"results":[],"busy":false,"error":false,"canApply":false})";
        else if (line.find(R"("action":"catalog")") != std::string::npos)
            data = R"([{"match":"ADBE Glow","en":"Glow","zh":"发光","detail":"Stylize"}])";
        else if (line.find(R"("action":"scripts")") != std::string::npos) data = "[]";
        else throw std::runtime_error("unexpected command");
        send(R"({"type":"reply","session":1,"id":")" + value + R"(","result":)" + data + "}");
    }
    pump(500);
    checkWindow(popup, true, "opened", popup);
    checkCapsule(popup);
    const auto webview = GetFocus();
    require(IsChild(popup, webview), "WebView did not receive focus");
    sendKey(webview, 'G');
    checkWindow(popup, true, "search", popup);
    RECT bounds{};
    require(GetClientRect(popup, &bounds) && bounds.bottom > MulDiv(120, GetDpiForWindow(popup), 96), "no result drawer");
    sendKey(webview, VK_BACK);
    checkWindow(popup, true, "cleared", popup);
    checkCapsule(popup);
    sendKey(webview, 'G');
    require(GetClientRect(popup, &bounds) && bounds.bottom > MulDiv(120, GetDpiForWindow(popup), 96), "no second search");
    focus(other);
    sendKey(other, VK_ESCAPE);
    checkWindow(popup, true, "other-focused", other);
    focus(host);
    sendKey(host, VK_ESCAPE);
    checkWindow(popup, true, "host-focused", host);
    send(R"({"type":"summon","session":1})");
    receive("focused");
    send(R"({"type":"focus","session":1})");
    pump(400);
    checkWindow(popup, true, "refocused", popup);
    checkCapsule(popup);
    require(IsChild(popup, GetFocus()), "WebView did not regain focus");
    sendKey(GetFocus(), 'G');
    sendKey(GetFocus(), VK_ESCAPE);
    receive("closed");
    checkWindow(popup, false, "webview-escape", nullptr);
    send(R"({"type":"close","session":1})");
    send(R"({"type":"summon","session":1})");
    receive("opened");
    checkWindow(popup, true, "reopened", popup);
    checkCapsule(popup);
    sendKey(popup, VK_ESCAPE);
    receive("closed");
    checkWindow(popup, false, "native-escape", nullptr);
    send(R"({"type":"summon","session":2})");
    receive("opened");
    require(PostMessageW(popup, WM_CLOSE, 0, 0), "send WM_CLOSE");
    receive("closed");
    checkWindow(popup, false, "closed", nullptr);
    require(AttachThreadInput(GetCurrentThreadId(), picker.dwThreadId, FALSE), "detach test input queues");
    CloseHandle(toPicker);
    toPicker = nullptr;
    const auto deadline = GetTickCount64() + 3000;
    while (WaitForSingleObject(picker.hProcess, 0) == WAIT_TIMEOUT && GetTickCount64() < deadline) pump(10);
    DWORD code{};
    require(GetExitCodeProcess(picker.hProcess, &code) && code == 0, "picker did not exit normally");
    std::puts("PASS: IPC EOF, process exit 0");
}
}

int wmain(int argc, wchar_t** args) {
    if (argc != 4 || std::filesystem::exists(args[3])) return 2;
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    try {
        exercise(args);
        return 0;
    } catch (const std::exception& error) {
        std::printf("FAIL: %s (Win32 %lu)\n", error.what(), GetLastError());
        if (toPicker) CloseHandle(toPicker);
        if (picker.hProcess && WaitForSingleObject(picker.hProcess, 3000) == WAIT_TIMEOUT) TerminateProcess(picker.hProcess, 1);
        return 1;
    }
}
