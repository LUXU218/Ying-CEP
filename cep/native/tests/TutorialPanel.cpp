#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <filesystem>
#include <stdexcept>
#include <string>

// Compile this fixture as AfterFX.exe and copy it next to itself as CEPHtmlEngine.exe
// to reproduce the two process owners on a private desktop. Pass the helper executable
// and an unused profile directory. No navigation command is sent to WebView2.
namespace {
using namespace std::string_literals;
void check(bool condition, const char* what) {
    if (!condition) throw std::runtime_error(what);
}

void pump(DWORD duration) {
    const auto deadline = GetTickCount64() + duration;
    do {
        MSG message{};
        while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        Sleep(5);
    } while (GetTickCount64() < deadline);
}

HWND create(const wchar_t* cls, const wchar_t* title, HWND parent) {
    WNDCLASSW definition{};
    definition.lpfnWndProc = DefWindowProcW;
    definition.hInstance = GetModuleHandleW(nullptr);
    definition.lpszClassName = cls;
    check(RegisterClassW(&definition) || GetLastError() == ERROR_CLASS_ALREADY_EXISTS, "register window");
    auto window = CreateWindowW(cls, title, WS_VISIBLE | (parent ? WS_CHILD : WS_POPUP),
        parent ? 0 : 326, parent ? 0 : 98, 411, 815, parent, nullptr, definition.hInstance, nullptr);
    check(window != nullptr, "create window");
    return window;
}

HANDLE launch(std::wstring exe, std::wstring arguments, std::wstring desktop, HANDLE input = nullptr, HANDLE output = nullptr) {
    STARTUPINFOW info{sizeof(info)};
    info.lpDesktop = desktop.data();
    info.dwFlags = STARTF_USESTDHANDLES;
    info.hStdInput = input;
    info.hStdOutput = output ? output : GetStdHandle(STD_OUTPUT_HANDLE);
    info.hStdError = info.hStdOutput;
    check(SetHandleInformation(info.hStdOutput, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT), "redirect test output");
    auto line = L"\"" + exe + L"\" " + arguments;
    PROCESS_INFORMATION child{};
    check(CreateProcessW(exe.c_str(), line.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr,
        &info, &child), "launch child");
    CloseHandle(child.hThread);
    return child.hProcess;
}

void waitForExit(HANDLE child, DWORD timeout) {
    const auto end = GetTickCount64() + timeout;
    while (WaitForSingleObject(child, 0) == WAIT_TIMEOUT && GetTickCount64() < end) pump(5);
    DWORD code{};
    check(GetExitCodeProcess(child, &code) && code == 0, "child exit");
    CloseHandle(child);
}

HWND viewport(const wchar_t* title) {
    const auto container = FindWindowW(L"WC_PLUGPLUG_HTMLEXTENSION_CLASS_NAME", title);
    check(container != nullptr, "find container");
    return create(L"Chrome_RenderWidgetHostHWND", L"", create(L"Chrome_WidgetWin_0", L"",
        create(L"CefBrowserWindow", L"", container)));
}

void exercise(wchar_t** argv) {
    const auto main = viewport(L"AeLocalizer · 映");
    const auto other = viewport(L"映 · 教程");
    SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
    HANDLE input{}, write{}, output{}, read{};
    check(CreatePipe(&input, &write, &security, 0) && CreatePipe(&read, &output, &security, 0) &&
        SetHandleInformation(write, HANDLE_FLAG_INHERIT, 0) && SetHandleInformation(read, HANDLE_FLAG_INHERIT, 0), "pipes");
    auto child = launch(argv[1], L"\""s + argv[2] + L"\" \"" + argv[2] + L"\\downloads\" --douyin-panel " + argv[3],
        argv[4], input, output);
    CloseHandle(input);
    CloseHandle(output);
    auto send = [write](std::string line) {
        line += "\n";
        DWORD written{};
        check(WriteFile(write, line.data(), static_cast<DWORD>(line.size()), &written, nullptr) &&
            written == line.size(), "write command");
    };
    std::string events;
    auto readEvents = [&] {
        char bytes[4096];
        DWORD available{}, count{};
        check(PeekNamedPipe(read, nullptr, 0, nullptr, &available, nullptr), "helper pipe");
        if (!available) return;
        check(ReadFile(read, bytes, sizeof(bytes), &count, nullptr), "read event");
        std::fwrite(bytes, 1, count, stdout);
        events.append(bytes, count);
        check(events.find("\"error\"") == std::string::npos, "helper error");
    };
    const std::string rect = "rect\t56\t96\t396\t796\t56\t108\t396\t776\t411\t815\t1\t0\t0\t-1\t-1\t-1\t-1\tmain";
    send(rect);
    const auto deadline = GetTickCount64() + 12000;
    HWND browser = nullptr;
    while (GetTickCount64() < deadline) {
        pump(10);
        readEvents();
        browser = FindWindowExW(main, nullptr, L"AeLocalizerTutorialBrowser", nullptr);
        if (browser && IsWindowVisible(browser)) break;
    }
    check(browser && IsWindowVisible(browser) && GetParent(browser) == main &&
        (GetWindowLongW(browser, GWL_STYLE) & WS_CHILD), "missing panel child");
    check(!FindWindowExW(other, nullptr, L"AeLocalizerTutorialBrowser", nullptr) &&
        !FindWindowW(L"AeLocalizerTutorialFloatingPlayer", nullptr), "wrong viewport or floating window");
    RECT box{};
    check(GetWindowRect(browser, &box), "measure");
    MapWindowPoints(nullptr, main, reinterpret_cast<POINT*>(&box), 2);
    const RECT expected{56, 96, 396, 796};
    check(EqualRect(&box, &expected), "wrong bounds");
    const RECT clip{0, 12, 340, 680};
    check(GetWindowRgnBox(browser, &box) == SIMPLEREGION && EqualRect(&box, &clip), "wrong clip");
    readEvents();
    check(events.find("\"ready\"") != std::string::npos && events.find("\"zoom\":0.31") != std::string::npos, "ready and fit");
    std::puts("PASS main only, WS_CHILD 340x700 at (56,96), clip y=12..680, fit 31%");
    const auto expectZoom = [&](const std::string& command, const std::string& zoom) {
        events.clear();
        send(command);
        pump(150);
        readEvents();
        check(events.find("\"zoom\":" + zoom) != std::string::npos, "login zoom or reset");
    };
    expectZoom("zoom-login", "0.45");
    expectZoom("rect\t56\t96\t360\t796\t56\t108\t360\t776\t411\t815\t1\t0\t0\t-1\t-1\t-1\t-1\tmain", "0.40");
    expectZoom(rect, "0.45");
    expectZoom("zoom-in", "0.53");
    expectZoom("zoom-reset", "0.31");
    std::puts("PASS login fit 340px 45%, 304px 40%, 340px 45%, manual 53%, reset 31%");
    events.clear();
    send("zoom-out");
    send("zoom-reset");
    send("hide");
    pump(200);
    readEvents();
    check(!IsWindowVisible(browser) && events.find("\"zoom\":0.25") != std::string::npos &&
        events.find("\"zoom\":0.31") != std::string::npos, "hide or zoom");
    send(rect);
    pump(200);
    check(IsWindowVisible(browser), "restore");
    send("focus");
    pump(200);
    GUITHREADINFO gui{sizeof(gui)};
    check(GetGUIThreadInfo(GetWindowThreadProcessId(browser, nullptr), &gui) &&
        (gui.hwndFocus == browser || IsChild(browser, gui.hwndFocus)), "focus");
    events.clear();
    for (int i = 0; i < 16; ++i) send("zoom-in");
    pump(200);
    readEvents();
    check(events.find("\"zoom\":1.50") != std::string::npos, "max zoom");
    send("close");
    CloseHandle(write);
    waitForExit(child, 3000);
    CloseHandle(read);
    check(!IsWindow(browser), "child remained open");
    std::puts("PASS zoom min, reset, hide, show, focus, zoom max, close");
}
}

int wmain(int argc, wchar_t** argv) {
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    try {
        if (argc == 5) {
            exercise(argv);
            return 0;
        }
        if (argc != 3 || std::filesystem::exists(argv[2])) return 2;
        const auto id = std::to_wstring(GetCurrentProcessId());
        const auto desktop = L"YingPanelFixture" + id;
        const auto desk = CreateDesktopW(desktop.c_str(), nullptr, nullptr, 0, GENERIC_ALL, nullptr);
        check(desk && SetThreadDesktop(desk), "isolate desktop");
        const auto cls = L"WC_PLUGPLUG_HTMLEXTENSION_CLASS_NAME";
        create(cls, L"AeLocalizer · 映", nullptr);
        create(cls, L"映 · 教程", nullptr);
        const auto cep = std::filesystem::path(argv[0]).parent_path() / L"CEPHtmlEngine.exe";
        waitForExit(launch(cep.wstring(), L"\""s + argv[1] + L"\" \"" + argv[2] + L"\" " + id + L" " + desktop, desktop), 18000);
        return 0;
    } catch (const std::exception& error) {
        std::printf("FAIL %s (Win32 %lu)\n", error.what(), GetLastError());
        return 1;
    }
}
