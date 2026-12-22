#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <objbase.h>
#include <tlhelp32.h>
#include <wrl.h>
#include <WebView2.h>
#include "CommandLines.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <charconv>
#include <cstdint>
#include <cstdio>
#include <cwchar>
#include <filesystem>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#pragma comment(lib, "gdi32.lib")

namespace {

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

constexpr wchar_t popupClass[] = L"AeLocalizerQuickEffects";
constexpr wchar_t origin[] = L"aelocalizer-effects.local";
constexpr wchar_t page[] = L"https://aelocalizer-effects.local/index.html?quick-effects=1";
constexpr int hotkey = 1;
constexpr UINT foregroundChanged = WM_APP + 1;
constexpr UINT_PTR inputTimer = 1, loadTimer = 3;
constexpr UINT summonGraceMs = 280;
constexpr size_t maxReply = 1024 * 1024;
constexpr int popupWidthDip = 408, compactHeightDip = 48;
constexpr std::string_view whitespace = " \t\r\n";
HWND messageTarget = nullptr;

void emit(std::string_view line) {
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

std::wstring take(LPWSTR raw) {
    std::wstring text(raw ? raw : L"");
    CoTaskMemFree(raw);
    return text;
}

std::string utf8(const std::wstring& text) {
    const int length = static_cast<int>(text.size());
    const int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), length, nullptr, 0, nullptr, nullptr);
    std::string output(size, '\0');
    if (size) WideCharToMultiByte(CP_UTF8, 0, text.data(), length, output.data(), size, nullptr, nullptr);
    return output;
}

std::wstring wide(std::string_view text) {
    const int length = static_cast<int>(text.size());
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, nullptr, 0);
    std::wstring output(size, L'\0');
    if (size) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, output.data(), size);
    return output;
}

bool isEditorWindow(HWND window, DWORD pid) {
    DWORD owner = 0;
    wchar_t name[128]{};
    return GetWindowThreadProcessId(window, &owner) && owner == pid && GetClassNameW(window, name, ARRAYSIZE(name)) &&
        std::wstring_view(name).starts_with(L"AE_CApplication_");
}

HWND editorWindow(DWORD pid) {
    struct Search { DWORD pid; HWND window = nullptr; } search{pid};
    EnumWindows([](HWND window, LPARAM data) -> BOOL {
        auto& search = *reinterpret_cast<Search*>(data);
        if (!IsWindowVisible(window) || !isEditorWindow(window, search.pid)) return TRUE;
        search.window = window;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&search));
    return search.window;
}

ULONGLONG processCreated(DWORD pid) {
    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return 0;
    FILETIME created{}, exited{}, kernel{}, user{};
    const bool alive = GetProcessTimes(process, &created, &exited, &kernel, &user) &&
        !exited.dwHighDateTime && !exited.dwLowDateTime;
    CloseHandle(process);
    return alive ? (static_cast<ULONGLONG>(created.dwHighDateTime) << 32) | created.dwLowDateTime : 0;
}

bool cepDescendant(DWORD pid, DWORD host) {
    std::vector<PROCESSENTRY32W> tree;
    const auto snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32W row{};
    row.dwSize = sizeof(row);
    if (Process32FirstW(snapshot, &row)) {
        do { tree.push_back(row); } while (Process32NextW(snapshot, &row));
    }
    CloseHandle(snapshot);
    const auto find = [&tree](DWORD id) {
        return std::find_if(tree.begin(), tree.end(), [id](const auto& candidate) { return candidate.th32ProcessID == id; });
    };
    auto current = find(pid);
    if (current == tree.end() || _wcsicmp(current->szExeFile, L"CEPHtmlEngine.exe") != 0) return false;

    // Windows can reuse an exited parent's PID. A live parent must be at least as old as its child.
    auto newest = MAXULONGLONG;
    for (size_t depth = 0; current != tree.end() && depth < tree.size(); ++depth) {
        const auto created = processCreated(current->th32ProcessID);
        if (!created || created > newest) return false;
        if (current->th32ProcessID == host) return true;
        newest = created;
        current = find(current->th32ParentProcessID);
    }
    return false;
}

HWND foregroundEditor(DWORD pid, HWND foreground = GetForegroundWindow()) {
    DWORD owner = 0;
    if (!GetWindowThreadProcessId(foreground, &owner) || !IsWindowEnabled(foreground)) return nullptr;
    const auto root = GetAncestor(foreground, GA_ROOTOWNER);
    if (isEditorWindow(root, pid)) return root;
    if (owner != pid && !cepDescendant(owner, pid)) return nullptr;
    const auto editor = editorWindow(pid);
    return editor ? editor : foreground;
}


bool keyDown(int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; }

std::string_view trim(std::string_view value) {
    const auto start = value.find_first_not_of(whitespace);
    if (start == std::string_view::npos) return {};
    return value.substr(start, value.find_last_not_of(whitespace) - start + 1);
}

std::string_view jsonMember(std::string_view message, std::string_view name) {
    // WebView2 supplies serialized JSON. Nested values and strings can also contain member names.
    const auto object = trim(message);
    if (!object.starts_with('{') || !object.ends_with('}')) return {};
    size_t begin = 1, colon = std::string_view::npos, depth = 0;
    bool quoted = false;
    for (size_t i = begin; i < object.size(); ++i) {
        const char c = object[i];
        if (quoted) {
            if (c == '\\') ++i;
            else if (c == '"') quoted = false;
        } else if (c == '"') {
            quoted = true;
        } else if (c == '{' || c == '[') {
            ++depth;
        } else if (depth && (c == '}' || c == ']')) {
            --depth;
        } else if (depth == 0 && c == ':') {
            colon = i;
        } else if (depth == 0 && (c == ',' || c == '}')) {
            if (colon != std::string_view::npos && trim(object.substr(begin, colon - begin)) == name) {
                return trim(object.substr(colon + 1, i - colon - 1));
            }
            begin = i + 1;
            colon = std::string_view::npos;
        }
    }
    return {};
}

bool matchesSession(std::string_view message, std::uint64_t current) {
    const auto field = jsonMember(message, R"("session")");
    if (field.empty()) return false;
    std::uint64_t received = 0;
    const auto end = field.data() + field.size();
    const auto parsed = std::from_chars(field.data(), end, received);
    return parsed.ec == std::errc{} && parsed.ptr == end && received == current;
}

class PickerWindow {
public:
    PickerWindow(DWORD hostPid, HANDLE host, std::wstring folder, std::wstring profile)
        : hostPid_(hostPid), host_(host), folder_(std::move(folder)), profile_(std::move(profile)) {}

    void setWindow(HWND window) { window_ = window; }

    bool canEscape() const { return visible_ && !composing_; }

    void syncHotkey() {
        if (!hotkeyActive()) {
            releaseHotkey();
            conflict_ = false;
            return;
        }
        if (registered_ || keyboardHook_ || conflict_) return;
        registered_ = RegisterHotKey(window_, hotkey, MOD_CONTROL | MOD_NOREPEAT, VK_SPACE) != FALSE;
        if (registered_) return;
        spaceDown_ = keyDown(VK_SPACE);
        keyboardHook_ = SetWindowsHookExW(WH_KEYBOARD_LL, keyboardProc, GetModuleHandleW(nullptr), 0);
        if (!keyboardHook_) {
            conflict_ = true;
            emit("{\"type\":\"warning\",\"reason\":\"无法注册 Ctrl+Space，请从面板打开快找。\",\"session\":" +
                 std::to_string(session_) + '}');
        }
    }

    void summon(bool explicitRequest = false) {
        if (WaitForSingleObject(host_, 0) != WAIT_TIMEOUT) return;
        // A panel request is already bound to this host by the private pipe.
        // Only the system shortcut needs foreground attribution.
        if (!explicitRequest) {
            if (visible_ && GetTickCount64() - shownAt_ < summonGraceMs) return;
            if (popupForeground()) { hide(); return; }
            if (!hotkeyActive()) return;
        }
        if (visible_) {
            activate("focused");
            return;
        }
        if (ready_) show();
        else if (!initializing_) initialize();
    }

    void foregroundChange() {
        if (GetForegroundWindow() != editingWindow_) editingWindow_ = nullptr;
        outsidePress();
        syncHotkey();
    }

    // AE 轮询选区和输入法会短暂拿回焦点。只在浮窗外按下鼠标时收起，
    // 拖选搜索文字或拖动滚动条经过窗口边缘时保留会话。
    void outsidePress() {
        if (!visible_) return;
        const bool down = (GetAsyncKeyState(GetSystemMetrics(SM_SWAPBUTTON) ? VK_RBUTTON : VK_LBUTTON) & 0x8000) != 0;
        const bool pressed = down && !mouseDown_;
        mouseDown_ = down;
        if (!pressed || composing_) return;
        POINT cursor{};
        RECT bounds{};
        if (GetCursorPos(&cursor) && GetWindowRect(window_, &bounds) && !PtInRect(&bounds, cursor)
            && !popupForeground(WindowFromPoint(cursor))) hide(false);
    }

    void hide(bool restoreFocus = true) {
        if (!visible_) return;
        const bool wasActive = popupForeground();
        visible_ = false;
        composing_ = false;
        dipHeight_ = compactHeightDip;
        controller_->put_IsVisible(FALSE);
        ShowWindow(window_, SW_HIDE);
        emitSession("closed");
        if (restoreFocus && wasActive && IsWindow(owner_)) SetForegroundWindow(owner_);
    }

    void syncBounds() {
        RECT bounds{};
        if (!GetClientRect(window_, &bounds)) return;
        if (bounds.right > 0 && bounds.bottom > 0) {
            // WebView2 paints an opaque rectangle. Clip the actual window, including hit testing.
            const auto diameter = dipHeight_ == compactHeightDip ? bounds.bottom : MulDiv(40, GetDpiForWindow(window_), 96);
            const auto region = CreateRoundRectRgn(0, 0, bounds.right + 1, bounds.bottom + 1, diameter, diameter);
            if (!region || !SetWindowRgn(window_, region, TRUE)) {
                if (region) DeleteObject(region);
                std::fputs("Unable to apply the quick effects window shape\n", stderr);
            }
        }
        if (controller_) controller_->put_Bounds(bounds);
    }

    void dpiChanged(int dpi, const RECT& suggested) {
        if (window_ && positionPopup({suggested.left, suggested.top}, MonitorFromRect(&suggested, MONITOR_DEFAULTTONEAREST), dpi)) {
            syncBounds();
        }
    }

    void read() {
        outsidePress();
        if (WaitForSingleObject(host_, 0) == WAIT_OBJECT_0) {
            PostQuitMessage(0);
            return;
        }
        const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        DWORD available = 0;
        if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) {
            PostQuitMessage(0);
            return;
        }
        if (!available) return;
        std::array<char, 64 * 1024> buffer;
        DWORD length = 0;
        if (!ReadFile(input, buffer.data(), std::min<DWORD>(available, static_cast<DWORD>(buffer.size())), &length, nullptr)) {
            PostQuitMessage(0);
            return;
        }
        const bool ok = consumeCommandLines(input_, {buffer.data(), length}, maxReply, [this](std::string_view line) {
            if (!matchesSession(line, session_)) return true;
            const auto type = jsonMember(line, R"("type")");
            if (type == R"("summon")") {
                summon(true);
            } else if (type == R"("dismiss")") {
                if (!composing_) hide(false);
            } else if (type == R"("editing")" || type == R"("idle")") {
                editingWindow_ = type == R"("editing")" ? GetForegroundWindow() : nullptr;
                syncHotkey();
            } else if (view_ && (visible_ || type == R"("close")")) {
                const auto json = wide(line);
                if (!json.empty() && FAILED(view_->PostWebMessageAsJson(json.c_str()))) {
                    fail("快找页面无法接收消息。");
                }
            }
            return true;
        });
        if (!ok) PostQuitMessage(2);
    }

    void close() {
        KillTimer(window_, loadTimer);
        releaseHotkey();
        if (controller_) controller_->Close();
        view_.Reset();
        controller_.Reset();
    }

    void loadTimeout() {
        if (!ready_) fail("快找页面未就绪，请检查扩展的前端资源。");
    }

private:
    bool popupForeground(HWND foreground = GetForegroundWindow()) const {
        if (!window_ || !foreground) return false;
        if (foreground == window_ || IsChild(window_, foreground) ||
            GetAncestor(foreground, GA_ROOTOWNER) == window_) return true;
        // WebView2 can also use owned top-level widgets in another process. The popup itself
        // is owned by AE, so GA_ROOTOWNER alone would skip over it for those widgets.
        for (auto root = GetAncestor(foreground, GA_ROOT); root; root = GetWindow(root, GW_OWNER)) {
            if (root == window_ || IsChild(window_, root)) return true;
        }
        return false;
    }

    bool hotkeyActive() const {
        const auto foreground = GetForegroundWindow();
        return popupForeground(foreground) || (foreground != editingWindow_ && foregroundEditor(hostPid_, foreground));
    }


    void releaseHotkey() {
        if (registered_) UnregisterHotKey(window_, hotkey);
        if (keyboardHook_) UnhookWindowsHookEx(keyboardHook_);
        registered_ = false;
        keyboardHook_ = nullptr;
    }

    static LRESULT CALLBACK keyboardProc(int code, WPARAM message, LPARAM data) {
        if (code == HC_ACTION && messageTarget) {
            const auto& key = *reinterpret_cast<const KBDLLHOOKSTRUCT*>(data);
            if (key.vkCode == VK_SPACE && !(key.flags & LLKHF_INJECTED)) {
                const auto picker = reinterpret_cast<PickerWindow*>(GetWindowLongPtrW(messageTarget, GWLP_USERDATA));
                if (picker && picker->handleSpace(message)) return 1;
            }
        }
        return CallNextHookEx(nullptr, code, message, data);
    }

    bool handleSpace(WPARAM message) {
        if (message == WM_KEYUP || message == WM_SYSKEYUP) spaceDown_ = false;
        return (message == WM_KEYDOWN || message == WM_SYSKEYDOWN) && !std::exchange(spaceDown_, true) &&
            keyDown(VK_CONTROL) && !keyDown(VK_MENU) && !keyDown(VK_SHIFT) && !keyDown(VK_LWIN) && !keyDown(VK_RWIN) &&
            hotkeyActive() && PostMessageW(messageTarget, WM_HOTKEY, hotkey, MAKELPARAM(MOD_CONTROL, VK_SPACE));
    }

    void fail(const char* reason = "无法加载快找 WebView2，请检查运行时和配置目录权限。") {
        emit(std::string("{\"type\":\"failure\",\"reason\":\"") + reason + "\",\"session\":" +
             std::to_string(session_) + '}');
        PostQuitMessage(3);
    }

    void initialize() {
        initializing_ = true;
        if (!SetTimer(window_, loadTimer, 12000, nullptr)) return fail();
        std::error_code error;
        std::filesystem::create_directories(profile_, error);
        if (error) return fail("无法创建快找 WebView2 配置目录，请检查工作区权限。");
        if (!std::filesystem::is_regular_file(std::filesystem::path(folder_) / L"index.html", error))
            return fail("快找入口 index.html 缺失或不可读。");
        const auto result = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile_.c_str(), nullptr,
            Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
                [this](HRESULT error, ICoreWebView2Environment* environment) {
                    if (FAILED(error) || !environment) { fail(); return S_OK; }
                    const auto result = environment->CreateCoreWebView2Controller(window_,
                        Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                            [this](HRESULT error, ICoreWebView2Controller* controller) {
                                if (FAILED(error) || !controller || !configure(controller)) fail();
                                return S_OK;
                            }).Get());
                    if (FAILED(result)) fail();
                    return S_OK;
                }).Get());
        if (FAILED(result)) fail();
    }

    bool configure(ICoreWebView2Controller* controller) {
        controller_ = controller;
        if (FAILED(controller_->get_CoreWebView2(&view_))) return false;
        controller_->put_IsVisible(FALSE);
        ComPtr<ICoreWebView2Controller2> controller2;
        if (SUCCEEDED(controller_.As(&controller2))) controller2->put_DefaultBackgroundColor({255, 16, 16, 24});
        ComPtr<ICoreWebView2_3> localResources;
        if (FAILED(view_.As(&localResources)) || FAILED(localResources->SetVirtualHostNameToFolderMapping(
            origin, folder_.c_str(), COREWEBVIEW2_HOST_RESOURCE_ACCESS_KIND_DENY))) return false;
        ComPtr<ICoreWebView2Settings> settings;
        if (SUCCEEDED(view_->get_Settings(&settings))) {
            settings->put_AreDefaultContextMenusEnabled(FALSE);
            settings->put_AreDevToolsEnabled(FALSE);
            settings->put_IsStatusBarEnabled(FALSE);
            settings->put_IsZoomControlEnabled(FALSE);
        }
        EventRegistrationToken token{};
        // The focused WebView child receives keyboard input before the popup's WM_KEYDOWN.
        // Defer hiding until the synchronous accelerator callback returns.
        if (FAILED(controller_->add_AcceleratorKeyPressed(Callback<ICoreWebView2AcceleratorKeyPressedEventHandler>(
            [this](ICoreWebView2Controller*, ICoreWebView2AcceleratorKeyPressedEventArgs* args) -> HRESULT {
                COREWEBVIEW2_KEY_EVENT_KIND kind{};
                UINT key = 0;
                if (canEscape() && SUCCEEDED(args->get_KeyEventKind(&kind)) && kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN &&
                    SUCCEEDED(args->get_VirtualKey(&key)) && key == VK_ESCAPE && PostMessageW(window_, WM_CLOSE, 0, 0))
                    return args->put_Handled(TRUE);
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(view_->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
                [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) {
                    LPWSTR uri = nullptr;
                    args->get_Uri(&uri);
                    return args->put_Cancel(take(uri) != page);
                }).Get(), &token)) ||
            FAILED(view_->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
                [](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) {
                    return args->put_Handled(TRUE);
                }).Get(), &token)) ||
            FAILED(view_->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
                [this](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) {
                    BOOL success = FALSE;
                    if (FAILED(args->get_IsSuccess(&success)) || !success) fail("无法打开快找页面 index.html。");
                    return S_OK;
                }).Get(), &token)) ||
            FAILED(view_->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>(
                [this](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs*) {
                    fail("快找 WebView2 进程异常退出。");
                    return S_OK;
                }).Get(), &token)) ||
            FAILED(view_->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
                [this](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) {
                    onMessage(args);
                    return S_OK;
                }).Get(), &token))) return false;
        return SUCCEEDED(view_->Navigate(page));
    }

    void onMessage(ICoreWebView2WebMessageReceivedEventArgs* args) {
        LPWSTR source = nullptr;
        args->get_Source(&source);
        if (take(source) != page) return;
        LPWSTR value = nullptr;
        args->get_WebMessageAsJson(&value);
        const auto message = utf8(take(value));
        if (message.empty() || message.size() > maxReply || !matchesSession(message, session_)) return;
        const auto type = jsonMember(message, R"("type")");
        if (type == R"("ready")" && !std::exchange(ready_, true)) {
            KillTimer(window_, loadTimer);
            show();
            return;
        }
        if (!visible_) return;
        if (type == R"("composition")") {
            composing_ = jsonMember(message, R"("composing")") == "true";
            return;
        }
        if (type == R"("resize")" || type == R"("close")") {
            if (type == R"("close")") {
                hide();
                return;
            }
            const auto height = jsonMember(message, R"("height")");
            if (!height.empty()) {
                int dipHeight = 0;
                const auto end = height.data() + height.size();
                const auto parsed = std::from_chars(height.data(), end, dipHeight);
                if (parsed.ec == std::errc{} && parsed.ptr == end && dipHeight >= compactHeightDip && dipHeight <= 440)
                    resizeTo(dipHeight);
            }
            return;
        }
        // Only the packaged local UI can send effect API commands through the private parent pipe.
        if (type == R"("request")" || type == R"("preference")" || type == R"("cancel")") emit(message);
    }

    void resizeTo(int dipHeight) {
        if (!visible_) return;
        dipHeight_ = dipHeight;
        RECT bounds{};
        if (GetWindowRect(window_, &bounds) && positionPopup({bounds.left, bounds.top},
            MonitorFromWindow(window_, MONITOR_DEFAULTTONEAREST), GetDpiForWindow(window_))) syncBounds();
    }

    bool positionPopup(POINT anchor, HMONITOR monitor, int dpi, bool reveal = false) {
        MONITORINFO info{};
        info.cbSize = sizeof(info);
        if (!GetMonitorInfoW(monitor, &info)) return false;
        const auto area = info.rcWork;
        const auto width = std::min<LONG>(MulDiv(popupWidthDip, dpi, 96), area.right - area.left);
        const auto height = std::min<LONG>(MulDiv(dipHeight_, dpi, 96), area.bottom - area.top);
        const auto left = std::clamp(anchor.x, area.left, area.right - width);
        const auto top = std::clamp(anchor.y, area.top, area.bottom - height);
        return SetWindowPos(window_, reveal ? HWND_TOP : nullptr, left, top, width, height,
            SWP_NOACTIVATE | (reveal ? SWP_SHOWWINDOW : SWP_NOZORDER)) != FALSE;
    }

    void emitSession(const char* type) const {
        emit(std::string("{\"type\":\"") + type + "\",\"session\":" + std::to_string(session_) + '}');
    }

    void activate(const char* event) {
        shownAt_ = GetTickCount64();
        const auto foreground = GetForegroundWindow();
        const auto fgThread = GetWindowThreadProcessId(foreground, nullptr);
        const auto currentThread = GetCurrentThreadId();
        // Attach only while activating, never while waiting for WebView2 or IPC.
        const bool attached = fgThread && fgThread != currentThread && AttachThreadInput(currentThread, fgThread, TRUE);
        BringWindowToTop(window_);
        SetForegroundWindow(window_);
        SetActiveWindow(window_);
        SetFocus(window_);
        if (attached) AttachThreadInput(currentThread, fgThread, FALSE);
        // Windows 拒绝抢焦点时仍然显示结果，允许用户直接点击输入框。
        if (GetActiveWindow() == window_ && FAILED(controller_->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC))) {
            std::fputs("WebView2 refused keyboard focus, search stays available by mouse\n", stderr);
        }
        emitSession(event);
    }

    void show() {
        if (visible_ || WaitForSingleObject(host_, 0) != WAIT_TIMEOUT) return;
        ++session_;
        POINT cursor{};
        if (!GetCursorPos(&cursor)) {
            RECT bounds{};
            if (!GetWindowRect(editorWindow(hostPid_), &bounds) &&
                !SystemParametersInfoW(SPI_GETWORKAREA, 0, &bounds, 0)) return fail("无法确定快找显示位置。");
            cursor = { (bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2 };
            std::fputs("Cursor unavailable, positioning quick effects in the editor area\n", stderr);
        }
        const auto monitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
        owner_ = editorWindow(hostPid_);
        const auto owner = owner_ && !IsIconic(owner_) ? owner_ : nullptr;
        SetWindowLongPtrW(window_, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(owner));
        if (!SetWindowPos(window_, nullptr, cursor.x, cursor.y, 0, 0, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOSIZE))
            return fail("无法定位快找窗口。");
        const auto dpi = static_cast<int>(GetDpiForWindow(window_));
        cursor.y += MulDiv(12, dpi, 96);
        if (!positionPopup(cursor, monitor, dpi, true)) return fail("无法显示快找窗口。");
        mouseDown_ = (GetAsyncKeyState(GetSystemMetrics(SM_SWAPBUTTON) ? VK_RBUTTON : VK_LBUTTON) & 0x8000) != 0;
        visible_ = true;
        if (FAILED(controller_->put_IsVisible(TRUE))) return fail();
        syncBounds();
        activate("opened");
    }

    DWORD hostPid_;
    HANDLE host_;
    std::wstring folder_, profile_;
    std::string input_;
    HWND window_ = nullptr, owner_ = nullptr, editingWindow_ = nullptr;
    HHOOK keyboardHook_ = nullptr;
    ComPtr<ICoreWebView2Controller> controller_;
    ComPtr<ICoreWebView2> view_;
    int dipHeight_ = compactHeightDip;
    std::uint64_t session_ = 0;
    ULONGLONG shownAt_ = 0;
    bool composing_ = false;
    bool mouseDown_ = false;
    bool registered_ = false, conflict_ = false, initializing_ = false, ready_ = false, visible_ = false;
    bool spaceDown_ = false;
};

void CALLBACK foregroundEvent(HWINEVENTHOOK, DWORD, HWND, LONG, LONG, DWORD, DWORD) {
    if (messageTarget) PostMessageW(messageTarget, foregroundChanged, 0, 0);
}

LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    if (message == WM_NCCREATE) {
        const auto create = reinterpret_cast<CREATESTRUCTW*>(lparam);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
    }
    const auto picker = reinterpret_cast<PickerWindow*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (picker) {
        switch (message) {
        case WM_ACTIVATE:
            if (LOWORD(wparam) == WA_INACTIVE) picker->outsidePress();
            break;
        case WM_TIMER:
            if (wparam == inputTimer) picker->read();
            else if (wparam == loadTimer) picker->loadTimeout();
            return 0;
        case WM_HOTKEY: if (wparam == hotkey) picker->summon(); return 0;
        case WM_SIZE: picker->syncBounds(); return 0;
        case WM_DPICHANGED: picker->dpiChanged(HIWORD(wparam), *reinterpret_cast<const RECT*>(lparam)); return 0;
        case WM_KEYDOWN:
            if (wparam != VK_ESCAPE || !picker->canEscape()) break;
            [[fallthrough]];
        case WM_CLOSE: picker->hide(); return 0;
        case foregroundChanged: picker->foregroundChange(); return 0;
        }
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    if (argc != 4 || !std::filesystem::path(argv[2]).is_absolute() || !std::filesystem::path(argv[3]).is_absolute()) return 2;
    wchar_t* end = nullptr;
    errno = 0;
    const auto pid = std::wcstoul(argv[1], &end, 10);
    if (errno || !pid || *end) return 2;
    const HANDLE host = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!host) return 2;
    const auto mutex = CreateMutexW(nullptr, FALSE, (L"Local\\AeLocalizerQuickEffects_" + std::to_wstring(pid)).c_str());
    const auto mutexError = GetLastError();
    if (!mutex || mutexError == ERROR_ALREADY_EXISTS) {
        if (mutex) CloseHandle(mutex);
        CloseHandle(host);
        return mutex ? 0 : 3;
    }
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    SetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", nullptr);
    SetEnvironmentVariableW(L"WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", nullptr);
    SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", nullptr);
    SetEnvironmentVariableW(L"WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", nullptr);
    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) {
        CloseHandle(mutex);
        CloseHandle(host);
        return 3;
    }
    PickerWindow picker(pid, host, argv[2], argv[3]);
    WNDCLASSW definition{};
    definition.hInstance = GetModuleHandleW(nullptr);
    definition.lpfnWndProc = windowProc;
    definition.lpszClassName = popupClass;
    const auto window = RegisterClassW(&definition) ? CreateWindowExW(WS_EX_TOOLWINDOW, popupClass,
        L"快找效果与脚本", WS_POPUP, 0, 0, 0, 0, nullptr, nullptr, definition.hInstance, &picker) : nullptr;
    messageTarget = window;
    const auto hook = window ? SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr,
        foregroundEvent, 0, 0, WINEVENT_OUTOFCONTEXT) : nullptr;
    int result = 3;
    if (window && SetTimer(window, inputTimer, 30, nullptr)) {
        picker.setWindow(window);
        if (hook) picker.syncHotkey();
        else emit(R"({"type":"warning","session":0,"reason":"无法监听前台窗口，请在映面板中使用快找。"})");
        emit(R"({"type":"connected","session":0})");
        MSG message{};
        while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        if (result == 0) result = static_cast<int>(message.wParam);
        KillTimer(window, inputTimer);
    }
    messageTarget = nullptr;
    if (hook) UnhookWinEvent(hook);
    picker.close();
    if (window) DestroyWindow(window);
    CoUninitialize();
    CloseHandle(mutex);
    CloseHandle(host);
    return result;
}
