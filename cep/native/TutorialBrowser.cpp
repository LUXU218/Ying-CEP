#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <windowsx.h>
#include <bcrypt.h>
#include <dwmapi.h>
#include <objbase.h>
#include <shlwapi.h>
#include <tlhelp32.h>
#include <urlmon.h>
#include <winhttp.h>
#include <wrl.h>
#include <WebView2.h>
#include "CommandLines.h"
#include <roapi.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.Collections.h>

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <cstdio>
#include <cwctype>
#include <filesystem>
#include <functional>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "runtimeobject.lib")
#pragma comment(lib, "winhttp.lib")

namespace {

using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;

constexpr wchar_t windowClass[] = L"AeLocalizerTutorialBrowser";
constexpr wchar_t floatingClass[] = L"AeLocalizerTutorialFloatingPlayer";
constexpr wchar_t bilibiliHome[] = L"https://www.bilibili.com/";
constexpr wchar_t feedPath[] = L"/x/web-interface/wbi/index/top/feed/rcmd";
constexpr wchar_t bilibiliLogin[] = L"https://passport.bilibili.com/login";
constexpr wchar_t douyinHome[] = L"https://www.douyin.com/";
constexpr std::size_t maxUrlLength = 4096;
constexpr ULONGLONG metadataStartDelay = 1500, metadataInterval = 1200;
constexpr UINT bilibiliProfileReady = WM_APP + 2;

std::wstring take(LPWSTR value) {
    std::wstring text(value ? value : L"");
    CoTaskMemFree(value);
    return text;
}

std::wstring takeBstr(BSTR value) {
    std::wstring text(value ? value : L"");
    SysFreeString(value);
    return text;
}

std::string utf8(std::wstring_view text) {
    if (text.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    std::string output(size, '\0');
    if (size) WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), output.data(), size, nullptr, nullptr);
    return output;
}

std::wstring fromUtf8(std::string_view text) {
    const auto length = static_cast<int>(text.size());
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, nullptr, 0);
    std::wstring output(size, L'\0');
    if (size) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), length, output.data(), size);
    return output;
}

std::string json(std::wstring_view text) {
    std::string value = "\"";
    for (const auto ch : utf8(text)) {
        if (ch == '"' || ch == '\\') value += '\\';
        if (static_cast<unsigned char>(ch) < 32) {
            char escaped[7]{};
            std::snprintf(escaped, sizeof(escaped), "\\u%04x", static_cast<unsigned char>(ch));
            value += escaped;
        } else {
            value += ch;
        }
    }
    return value + '"';
}

void emit(std::string_view value) {
    std::fwrite(value.data(), 1, value.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

void fail(std::wstring_view message) {
    emit("{\"type\":\"error\",\"message\":" + json(message) + '}');
}

struct WebAddress {
    std::wstring host, path;
    bool https = false, wss = false;
};

WebAddress address(const wchar_t* text) {
    if (!text || !*text) return {};
    const bool wss = _wcsnicmp(text, L"wss://", 6) == 0;
    if (!wss && _wcsnicmp(text, L"https://", 8) != 0) return {};
    // URLMon does not consistently parse the authority of WebSocket URLs. The secure
    // schemes share the same authority syntax and default port; retain the original scheme.
    const auto normalized = wss ? L"https://" + std::wstring(text + 6) : std::wstring{};
    if (wss) text = normalized.c_str();
    ComPtr<IUri> uri;
    if (FAILED(CreateUri(text, Uri_CREATE_CANONICALIZE | Uri_CREATE_NO_DECODE_EXTRA_INFO, 0, &uri))) return {};
    BSTR host = nullptr;
    BSTR path = nullptr;
    BSTR user = nullptr;
    BSTR password = nullptr;
    DWORD scheme = 0;
    DWORD port = 0;
    uri->GetHost(&host);
    uri->GetPath(&path);
    uri->GetUserName(&user);
    uri->GetPassword(&password);
    uri->GetScheme(&scheme);
    const auto portStatus = uri->GetPort(&port);
    auto name = takeBstr(host);
    const auto username = takeBstr(user);
    const auto secret = takeBstr(password);
    const bool secure = scheme == URL_SCHEME_HTTPS && (portStatus == S_FALSE || (portStatus == S_OK && port == 443)) &&
        username.empty() && secret.empty();
    return {std::move(name), takeBstr(path), secure && !wss, secure && wss};
}

bool inDomain(std::wstring_view hostname, std::wstring_view suffix) {
    return hostname == suffix || (hostname.size() > suffix.size() && hostname.ends_with(suffix) &&
        hostname[hostname.size() - suffix.size() - 1] == L'.');
}

bool bilibiliHost(std::wstring_view host) {
    return inDomain(host, L"bilibili.com") || host == L"b23.tv" || inDomain(host, L"biligame.com") ||
        inDomain(host, L"hdslb.com") || inDomain(host, L"geetest.com");
}

bool douyinHost(std::wstring_view host, bool allowFrameHosts = false) {
    if (inDomain(host, L"douyin.com") || inDomain(host, L"iesdouyin.com") || inDomain(host, L"bytedance.com") ||
        inDomain(host, L"snssdk.com") || inDomain(host, L"bytedanceapi.com")) return true;
    if (!allowFrameHosts) return false;
    // The login and security flows embed these origins; keep them out of the top-level allowlist.
    static constexpr std::wstring_view domains[] = {
        L"douyinvod.com", L"douyinpic.com", L"bytecdn.cn", L"byteimg.com", L"zjcdn.com", L"toutiao.com",
        L"bytedance.net", L"bytegoofy.com", L"douyinstatic.com", L"bytetos.com", L"pstatp.com", L"zijieapi.com",
        L"amemv.com", L"toutiaostatic.com", L"bdstatic.com", L"bytegecko.com", L"bytescm.com", L"byteeffecttos.com"
    };
    return std::any_of(std::begin(domains), std::end(domains), [host](std::wstring_view domain) {
        return inDomain(host, domain);
    });
}

bool platformHost(std::wstring_view host) {
    return bilibiliHost(host) || douyinHost(host);
}

bool pageAddress(const wchar_t* url) {
    const auto destination = address(url);
    return destination.https && platformHost(destination.host);
}

bool douyinPage(const wchar_t* url) {
    const auto destination = address(url);
    return destination.https && (inDomain(destination.host, L"douyin.com") || inDomain(destination.host, L"iesdouyin.com"));
}

bool floatingAddress(const wchar_t* url) {
    return pageAddress(url);
}

bool inlineAddress(std::wstring_view source) {
    if (source.starts_with(L"data:")) return true;
    source = source.substr(0, source.find(L'#'));
    return source == L"about:blank" || source == L"about:srcdoc";
}

bool frameAddress(const wchar_t* url) {
    if (inlineAddress(url ? url : L"")) return true;
    const auto destination = address(url);
    return destination.https && (bilibiliHost(destination.host) || douyinHost(destination.host, true) ||
        inDomain(destination.host, L"bilivideo.com") || inDomain(destination.host, L"bilivideo.cn"));
}

bool resourceAddress(const wchar_t* url) {
    const std::wstring_view source(url ? url : L"");
    if (inlineAddress(source)) return true;
    const bool blob = source.starts_with(L"blob:");
    const auto destination = address(blob ? url + 5 : url);
    // Public CDN and WebSocket resources are allowed; HTTP, local names, and IP literals are not.
    if (!(destination.https || (!blob && destination.wss)) || destination.host.find(L'.') == std::wstring::npos ||
        destination.host.find_first_of(L":[]") != std::wstring::npos) return false;
    const auto suffix = std::wstring_view(destination.host).substr(destination.host.find_last_of(L'.') + 1);
    return !suffix.empty() && std::iswalpha(suffix.front()) && suffix != L"localhost" && suffix != L"local" &&
        suffix != L"localdomain" && suffix != L"internal" && suffix != L"test" && suffix != L"lan" &&
        suffix != L"home" && suffix != L"corp";
}

bool boundedUrl(std::wstring_view url) {
    return !url.empty() && url.size() <= maxUrlLength &&
        std::none_of(url.begin(), url.end(), [](wchar_t ch) { return ch <= L' ' || ch == 127; });
}

unsigned localPlayerPort(std::wstring_view url, bool resources = false, bool requirePort = false) {
    constexpr std::wstring_view origin = L"http://127.0.0.1";
    if (!boundedUrl(url) || !url.starts_with(origin)) return 0;
    url.remove_prefix(origin.size());
    // Chromium can omit :80 in event URIs; the stdin command must still specify a port.
    unsigned port = 80;
    if (url.starts_with(L':')) {
        const auto end = url.find(L'/');
        if (end < 2 || end > 6) return 0;
        port = 0;
        for (const auto digit : url.substr(1, end - 1)) {
            if (digit < L'0' || digit > L'9') return 0;
            port = port * 10 + static_cast<unsigned>(digit - L'0');
        }
        if (!port || port > 65535) return 0;
        url.remove_prefix(end);
    } else if (requirePort) {
        return 0;
    }
    const auto path = url.substr(0, url.find_first_of(L"?#"));
    return path == L"/v1/local-player" || (resources && path == L"/v1/local-media") ? port : 0;
}

bool restrictHostAccess(ICoreWebView2* view, bool localPlayer) {
    ComPtr<ICoreWebView2Settings> settings;
    if (FAILED(view->get_Settings(&settings))) return false;
    if (FAILED(settings->put_AreHostObjectsAllowed(FALSE)) ||
        FAILED(settings->put_IsWebMessageEnabled(localPlayer))) return false;
    settings->put_AreDevToolsEnabled(FALSE);
    settings->put_AreDefaultContextMenusEnabled(FALSE);
    ComPtr<ICoreWebView2Settings3> settings3;
    if (SUCCEEDED(settings.As(&settings3))) settings3->put_AreBrowserAcceleratorKeysEnabled(FALSE);
    ComPtr<ICoreWebView2Settings4> settings4;
    if (SUCCEEDED(settings.As(&settings4))) {
        settings4->put_IsPasswordAutosaveEnabled(FALSE);
        settings4->put_IsGeneralAutofillEnabled(FALSE);
    }
    EventRegistrationToken token{};
    if (FAILED(view->add_PermissionRequested(Callback<ICoreWebView2PermissionRequestedEventHandler>(
        [](ICoreWebView2*, ICoreWebView2PermissionRequestedEventArgs* args) -> HRESULT {
            return args->put_State(COREWEBVIEW2_PERMISSION_STATE_DENY);
        }).Get(), &token))) return false;
    ComPtr<ICoreWebView2_18> externalView;
    return SUCCEEDED(view->QueryInterface(IID_PPV_ARGS(&externalView))) && SUCCEEDED(externalView->add_LaunchingExternalUriScheme(
        Callback<ICoreWebView2LaunchingExternalUriSchemeEventHandler>(
            [](ICoreWebView2*, ICoreWebView2LaunchingExternalUriSchemeEventArgs* args) -> HRESULT {
                return args->put_Cancel(TRUE);
            }).Get(), &token));
}

bool lockDownWebView(ICoreWebView2* view, ICoreWebView2Environment* environment, unsigned localPort = 0) {
    ComPtr<ICoreWebView2_22> requestView;
    if (!restrictHostAccess(view, localPort != 0) || FAILED(view->QueryInterface(IID_PPV_ARGS(&requestView)))) return false;
    if (FAILED(requestView->AddWebResourceRequestedFilterWithRequestSourceKinds(L"*",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL))) return false;
    EventRegistrationToken token{};
    if (FAILED(view->add_FrameNavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
        [localPort](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
            if (localPort) return args->put_Cancel(TRUE);
            LPWSTR uri = nullptr;
            args->get_Uri(&uri);
            return frameAddress(take(uri).c_str()) ? S_OK : args->put_Cancel(TRUE);
        }).Get(), &token))) return false;
    if (FAILED(view->add_WebResourceRequested(Callback<ICoreWebView2WebResourceRequestedEventHandler>(
        [environment, localPort](ICoreWebView2*, ICoreWebView2WebResourceRequestedEventArgs* args) -> HRESULT {
            ComPtr<ICoreWebView2WebResourceRequest> request;
            LPWSTR uri = nullptr;
            if (SUCCEEDED(args->get_Request(&request)) && request && SUCCEEDED(request->get_Uri(&uri))) {
                const auto target = take(uri);
                if (localPort ? localPlayerPort(target, true) == localPort : resourceAddress(target.c_str())) return S_OK;
            }
            ComPtr<ICoreWebView2WebResourceResponse> blocked;
            const auto result = environment->CreateWebResourceResponse(nullptr, 403, L"Forbidden", L"", &blocked);
            return FAILED(result) ? result : args->put_Response(blocked.Get());
        }).Get(), &token))) return false;
    return true;
}

bool mediaAddress(const wchar_t* url) {
    const std::wstring_view source(url ? url : L"");
    const auto destination = address(source.starts_with(L"blob:") ? url + 5 : url);
    if (!destination.https) return false;
    return inDomain(destination.host, L"bilibili.com") || destination.host == L"b23.tv" ||
        inDomain(destination.host, L"douyin.com") || destination.host == L"www.iesdouyin.com" ||
        inDomain(destination.host, L"bilivideo.com") ||
        inDomain(destination.host, L"bilivideo.cn") || inDomain(destination.host, L"hdslb.com") ||
        inDomain(destination.host, L"douyinvod.com") || inDomain(destination.host, L"douyinpic.com") ||
        inDomain(destination.host, L"bytecdn.cn") || inDomain(destination.host, L"byteimg.com");
}

std::wstring mediaExtension(const std::wstring& suggested, std::wstring_view mime) {
    if (!mime.starts_with(L"video/") && mime != L"application/octet-stream") return {};
    auto extension = std::filesystem::path(suggested).extension().wstring();
    for (auto& ch : extension) ch = static_cast<wchar_t>(std::towlower(ch));
    static constexpr std::wstring_view extensions[] = {L".mp4", L".m4v", L".mov", L".avi", L".mpeg", L".mpg", L".mxf", L".wmv"};
    if (std::find(std::begin(extensions), std::end(extensions), extension) != std::end(extensions)) return extension;
    if (mime == L"video/mp4") return L".mp4";
    if (mime == L"video/quicktime") return L".mov";
    return {};
}

std::wstring uniqueName() {
    GUID guid{};
    wchar_t name[40]{};
    if (FAILED(CoCreateGuid(&guid)) || !StringFromGUID2(guid, name, ARRAYSIZE(name))) return {};
    return std::wstring(name + 1, 36);
}

std::vector<PROCESSENTRY32W> processTree() {
    std::vector<PROCESSENTRY32W> tree;
    const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return tree;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    if (Process32FirstW(snapshot, &entry)) {
        do { tree.push_back(entry); } while (Process32NextW(snapshot, &entry));
    }
    CloseHandle(snapshot);
    return tree;
}

const PROCESSENTRY32W* processEntry(const std::vector<PROCESSENTRY32W>& tree, DWORD pid) {
    const auto entry = std::find_if(tree.begin(), tree.end(), [pid](const auto& row) { return row.th32ProcessID == pid; });
    return entry == tree.end() ? nullptr : &*entry;
}

ULONGLONG processCreated(DWORD pid) {
    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return 0;
    FILETIME created{}, exited{}, kernel{}, user{};
    const BOOL alive = GetProcessTimes(process, &created, &exited, &kernel, &user) &&
        !exited.dwLowDateTime && !exited.dwHighDateTime;
    CloseHandle(process);
    return alive ? (static_cast<ULONGLONG>(created.dwHighDateTime) << 32) | created.dwLowDateTime : 0;
}

DWORD aeAncestor(const std::vector<PROCESSENTRY32W>& tree, DWORD pid) {
    auto newest = MAXULONGLONG;
    for (int depth = 0; depth < 8 && pid; ++depth) {
        const auto entry = processEntry(tree, pid);
        const auto created = processCreated(pid);
        if (!entry || !created || created > newest) return 0;
        if (_wcsicmp(entry->szExeFile, L"AfterFX.exe") == 0) return pid;
        if (_wcsicmp(entry->szExeFile, L"CEPHtmlEngine.exe") != 0) return 0;
        newest = created;
        pid = entry->th32ParentProcessID;
    }
    return 0;
}

HWND editorWindow(DWORD pid) {
    struct Search { DWORD pid; HWND result; } search{pid, nullptr};
    EnumWindows([](HWND window, LPARAM data) -> BOOL {
        auto& found = *reinterpret_cast<Search*>(data);
        DWORD owner = 0;
        wchar_t name[128]{};
        if (!IsWindowVisible(window) || !GetWindowThreadProcessId(window, &owner) || owner != found.pid ||
            !GetClassNameW(window, name, ARRAYSIZE(name)) || !std::wstring_view(name).starts_with(L"AE_CApplication_")) return TRUE;
        found.result = window;
        return FALSE;
    }, reinterpret_cast<LPARAM>(&search));
    return search.result;
}

struct Layout {
    double left, top, right, bottom;
    double clipLeft, clipTop, clipRight, clipBottom;
    double width, height, dpr, screenX, screenY;
    double clickX, clickY, clickScreenX, clickScreenY;
    std::string panel;
};

struct ViewportSearch {
    const Layout& layout;
    const std::vector<PROCESSENTRY32W>& tree;
    DWORD host;
    DWORD launcher;
    POINT pointer;
    bool usePointer;
    bool douyinPanel;
    HWND result = nullptr;
    double best = 100000;
    bool ambiguous = false;
};

double distance(POINT point, double x, double y) {
    return std::abs(x - point.x) + std::abs(y - point.y);
}

bool isYingViewport(HWND viewport, DWORD host, std::string_view panel) {
    wchar_t name[128]{};
    auto node = viewport;
    for (const auto expected : {L"Chrome_RenderWidgetHostHWND", L"Chrome_WidgetWin_0", L"CefBrowserWindow"}) {
        if (!node || !GetClassNameW(node, name, ARRAYSIZE(name)) || std::wstring_view(name) != expected) return false;
        node = GetAncestor(node, GA_PARENT);
    }
    // AE inserts a per-panel GUID window between CEF and the PlugPlug container.
    for (; node; node = GetAncestor(node, GA_PARENT)) {
        if (!GetClassNameW(node, name, ARRAYSIZE(name)) ||
            std::wstring_view(name) != L"WC_PLUGPLUG_HTMLEXTENSION_CLASS_NAME") continue;
        DWORD pid = 0;
        if (!GetWindowThreadProcessId(node, &pid) || pid != host || !GetWindowTextW(node, name, ARRAYSIZE(name))) return false;
        return ((panel.empty() || panel == "main") && std::wstring_view(name) == L"AeLocalizer · 映") ||
            ((panel.empty() || panel == "tutorials") && std::wstring_view(name) == L"映 · 教程");
    }
    return false;
}

BOOL CALLBACK considerViewport(HWND window, LPARAM parameter) {
    auto& search = *reinterpret_cast<ViewportSearch*>(parameter);
    if (!IsWindowVisible(window)) return TRUE;
    wchar_t name[64]{};
    if (!GetClassNameW(window, name, ARRAYSIZE(name)) || std::wstring_view(name) != L"Chrome_RenderWidgetHostHWND") return TRUE;
    DWORD pid = 0;
    GetWindowThreadProcessId(window, &pid);
    if (search.douyinPanel && !isYingViewport(window, search.host, search.layout.panel)) return TRUE;
    if (pid == search.host || aeAncestor(search.tree, pid) != search.host) return TRUE;

    RECT client{};
    POINT origin{};
    if (!GetClientRect(window, &client) || !ClientToScreen(window, &origin)) return TRUE;
    const auto& layout = search.layout;
    const double scale = client.right / layout.width;
    const double heightError = std::abs(client.bottom - layout.height * scale);
    if (scale < 0.5 || scale > 5.0 || heightError > 10) return TRUE;
    const auto zoomError = std::min(std::abs(scale - layout.dpr), std::abs(scale - 1.0));
    if (zoomError > 0.15) return TRUE;

    double offset = std::min(distance(origin, layout.screenX, layout.screenY),
        distance(origin, layout.screenX * layout.dpr, layout.screenY * layout.dpr));
    const POINT globalClick{static_cast<LONG>(std::lround(layout.clickScreenX)), static_cast<LONG>(std::lround(layout.clickScreenY))};
    if (search.usePointer && layout.clickX >= 0 &&
        (distance(search.pointer, globalClick.x, globalClick.y) < 42 ||
         distance(search.pointer, globalClick.x * layout.dpr, globalClick.y * layout.dpr) < 42)) {
        const double clickOffset = distance(search.pointer, origin.x + layout.clickX * scale, origin.y + layout.clickY * scale);
        offset = std::min(offset, clickOffset);
    }
    if (search.usePointer) {
        GUITHREADINFO input{sizeof(input)};
        if (GetGUIThreadInfo(0, &input) && input.hwndFocus == window) offset = 0;
    }
    // In docked CEP panels screenX/Y may describe the AE frame. Only consider a
    // geometry-only match if the verified panel ancestry makes it unambiguous.
    if (offset > 54) {
        if (!search.douyinPanel) return TRUE;
        offset = 100.0;
    }
    const auto rank = offset + heightError + (pid == search.launcher ? 0.0 : 12.0);
    if (rank + 4 < search.best) {
        search.result = window;
        search.best = rank;
        search.ambiguous = false;
    } else if (search.result != window && std::abs(rank - search.best) <= 4) {
        search.ambiguous = true;
    }
    return TRUE;
}

BOOL CALLBACK findInAeWindow(HWND root, LPARAM parameter) {
    const auto& search = *reinterpret_cast<ViewportSearch*>(parameter);
    DWORD pid = 0;
    GetWindowThreadProcessId(root, &pid);
    if (pid == search.host || aeAncestor(search.tree, pid) == search.host) {
        considerViewport(root, parameter);
        EnumChildWindows(root, considerViewport, parameter);
    }
    return TRUE;
}

constexpr wchar_t currentVideoScript[] = LR"SCRIPT((() => {
  if (location.protocol !== 'https:' || location.port || !/(^|\.)bilibili\.com$/i.test(location.hostname)) return null;
  const href = location.href;
  const videos = Array.from(document.querySelectorAll('video'));
  const playing = videos.find(video => !video.paused && !video.ended && video.readyState >= 2);
  const canonical = value => {
    if (!value) return '';
    try {
      const url = new URL(value, href);
      if (url.protocol !== 'https:') return '';
      if (/^(www\.|m\.)?bilibili\.com$/.test(url.hostname)) {
        const path = url.pathname.match(/^\/(video\/(?:BV[a-z\d]{10}|av\d+)|bangumi\/play\/ep\d+)\/?$/i);
        if (!path) return '';
        const part = Number(url.searchParams.get('p') || 1);
        const suffix = path[1].startsWith('video/') ? '/' : '';
        return 'https://www.bilibili.com/' + path[1] + suffix + (Number.isSafeInteger(part) && part > 1 ? '?p=' + part : '');
      }
    } catch (err) {
      console.warn('AeLocalizer tutorial url normalize failed', value, err);
    }
    return '';
  };
  const pageUrl = canonical(href);
  const url = pageUrl || (playing && canonical(playing.getAttribute('data-share-url')));
  if (!url) return null;
  const active = playing || videos[0];
  const meta = key => document.querySelector('meta[property="' + key + '"]')?.content || '';
  const og = canonical(meta('og:url'));
  const pageMatches = og ? og === url : pageUrl === url;
  return { url,
    title: ((pageMatches ? meta('og:title') : '') || active?.getAttribute('title') || active?.getAttribute('aria-label') || '').slice(0, 100),
    cover: (active?.poster || (pageMatches ? meta('og:image') : '')).slice(0, 4096) };
})())SCRIPT";

constexpr wchar_t cleanPlayerStyleScript[] = LR"SCRIPT((() => {
  if (location.origin !== 'https://www.bilibili.com' || !/^\/(video|bangumi\/play)\//.test(location.pathname)) return;
  const id = 'aelocalizer-clean-player';
  if (document.getElementById(id)) return;
  const player = ':is(#bilibili-player, .bpx-player-container)';
  const login = ':is(.bili-mini-mask, .bili-mini-login-wrapper, .login-panel-popover)';
  const chrome = ':is(#biliMainHeader, .bili-header, #comment, .comment-container, .right-container, #right-container)';
  const style = document.createElement('style');
  style.id = id;
  style.textContent = `
    html, body { margin: 0 !important; overflow: hidden !important; background: #000 !important; }
    ${chrome}:not(:has(${login}, ${player})) { display: none !important; }
    /* Avoid a transformed or clipped site wrapper becoming the viewport for the fixed player. */
    body :where(:has(${player})):not(${player}, ${login}) {
      overflow: visible !important; contain: none !important; isolation: auto !important;
      transform: none !important; filter: none !important; z-index: auto !important;
    }
    /* Raise a separate dialog branch without disturbing its transforms or positioning. */
    body :where(:has(${login})):not(:has(${player}), ${player}, ${login}) {
      overflow: visible !important; z-index: 2147483646 !important;
    }
    ${chrome}:has(${login}):not(:has(${player})) > :not(${login}, :has(${login})) {
      visibility: hidden !important;
    }
    ${player} {
      position: fixed !important; inset: 0 !important; margin: 0 !important;
      width: 100vw !important; height: 100vh !important;
      max-width: none !important; max-height: none !important;
      transform: none !important; z-index: 10 !important;
    }
    ${login} { z-index: 2147483647 !important; }
  `;
  (document.head || document.documentElement)?.appendChild(style);
})())SCRIPT";

constexpr wchar_t removeCleanPlayerStyleScript[] = LR"SCRIPT((() => {
  if (location.origin === 'https://www.bilibili.com') document.getElementById('aelocalizer-clean-player')?.remove();
})())SCRIPT";

bool bilibiliVideo(const WebAddress& page) {
    return page.https && page.host == L"www.bilibili.com" &&
        (page.path.starts_with(L"/video/") || page.path.starts_with(L"/bangumi/play/"));
}

std::wstring douyinVideoId(const std::wstring& url) {
    const auto parsed = address(url.c_str());
    if (!parsed.https || !(inDomain(parsed.host, L"douyin.com") || inDomain(parsed.host, L"iesdouyin.com"))) return {};
    const auto isId = [](std::wstring_view id) {
        return !id.empty() && id.size() <= 30 &&
            std::all_of(id.begin(), id.end(), [](wchar_t ch) { return ch >= L'0' && ch <= L'9'; });
    };
    auto path = std::wstring_view(parsed.path);
    if (path.starts_with(L"/share/video/")) path.remove_prefix(6);
    if (path.starts_with(L"/video/")) {
        path.remove_prefix(7);
        if (path.ends_with(L'/')) path.remove_suffix(1);
        if (isId(path)) return std::wstring(path);
    }
    auto source = std::wstring_view(url).substr(0, url.find(L'#'));
    const auto query = source.find(L'?');
    if (query == std::wstring_view::npos) return {};
    source.remove_prefix(query + 1);
    while (!source.empty()) {
        const auto end = source.find(L'&');
        const auto field = source.substr(0, end);
        if (field.starts_with(L"modal_id=")) {
            const auto id = field.substr(9);
            return isId(id) ? std::wstring(id) : std::wstring{};
        }
        if (end == std::wstring_view::npos) break;
        source.remove_prefix(end + 1);
    }
    return {};
}

bool accountPage(const WebAddress& page) {
    if (!page.https) return false;
    return page.host == L"passport.bilibili.com" || page.host == L"account.bilibili.com" ||
        page.host == L"passport.biligame.com" || page.host == L"sso.douyin.com" || page.host == L"login.douyin.com";
}

std::wstring webViewSource(ICoreWebView2* view) {
    LPWSTR uri = nullptr;
    view->get_Source(&uri);
    return take(uri);
}

// Truncate display text without leaving an unpaired high surrogate at the end.
void truncateText(std::wstring& text, std::size_t limit) {
    if (text.size() > limit) {
        text.resize(limit);
        if (!text.empty() && IS_HIGH_SURROGATE(text.back())) text.pop_back();
    }
}

struct BilibiliProfile {
    std::wstring name, avatar;
    bool available() const { return !name.empty() || !avatar.empty(); }
};

bool validCookieValue(std::wstring_view value) {
    return !value.empty() && value.size() <= 4096 && std::none_of(value.begin(), value.end(), [](wchar_t ch) {
        return ch <= L' ' || ch >= 127 || ch == L';';
    });
}

// The persistent auth probe and the one-shot feed process must derive the same
// opaque identity. Never put the account number or session in an IPC message.
std::string accountKey(const std::wstring& session, const std::wstring& user) {
    if (session.empty() && user.empty()) return "guest";
    auto input = utf8(L"AeLocalizer/bilibili\n" + user + L"\n" + session);
    std::array<UCHAR, 32> digest{};
    const auto status = BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0,
        reinterpret_cast<PUCHAR>(input.data()), static_cast<ULONG>(input.size()),
        digest.data(), static_cast<ULONG>(digest.size()));
    SecureZeroMemory(input.data(), input.size());
    if (!BCRYPT_SUCCESS(status)) {
        std::fprintf(stderr, "Bilibili session digest failed (%ld)\n", status);
        return {};
    }
    constexpr char hex[] = "0123456789abcdef";
    std::string key;
    for (const auto byte : digest) {
        key += hex[byte >> 4];
        key += hex[byte & 15];
    }
    return key;
}

DWORD remainingMs(ULONGLONG deadline) {
    const auto now = GetTickCount64();
    return now < deadline ? static_cast<DWORD>(deadline - now) : 0;
}

std::string bilibiliRequest(const std::wstring& cookies, unsigned freshIndex, ULONGLONG deadline) {
    const std::size_t maxResponse = freshIndex ? 1024 * 1024 : 256 * 1024;
    constexpr wchar_t userAgent[] = L"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        L"(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    std::wstring path = L"/x/web-interface/nav";
    if (freshIndex) {
        const auto index = std::to_wstring(freshIndex);
        path = std::wstring(feedPath) + L"?feed_version=V8&fresh_type=3&ps=12&fresh_idx=" + index + L"&fresh_idx_1h=" + index;
    }
    using HttpHandle = std::unique_ptr<void, decltype(&WinHttpCloseHandle)>;
    const HttpHandle session(WinHttpOpen(userAgent, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, nullptr, nullptr, 0),
        WinHttpCloseHandle);
    if (!session || !remainingMs(deadline)) return {};
    const HttpHandle connection(WinHttpConnect(session.get(), L"api.bilibili.com", INTERNET_DEFAULT_HTTPS_PORT, 0),
        WinHttpCloseHandle);
    if (!connection) return {};
    const HttpHandle request(WinHttpOpenRequest(connection.get(), L"GET", path.c_str(), nullptr,
        bilibiliHome, nullptr, WINHTTP_FLAG_SECURE), WinHttpCloseHandle);
    DWORD disabled = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS | WINHTTP_DISABLE_AUTHENTICATION;
    if (!request || !WinHttpSetOption(request.get(), WINHTTP_OPTION_DISABLE_FEATURE, &disabled, sizeof(disabled))) return {};
    const auto header = L"Cookie: " + cookies;
    // Send may resolve, connect and write. Each stage gets a share of the
    // remaining budget. Receive and each read then use the actual time left.
    const auto setBudget = [&] {
        const int left = static_cast<int>(remainingMs(deadline));
        const int phase = std::min(2500, left / 3);
        return phase > 0 && WinHttpSetTimeouts(request.get(), phase, phase, phase, std::min(3000, left));
    };
    if (!setBudget() || !WinHttpSendRequest(request.get(), header.c_str(), static_cast<DWORD>(header.size()), nullptr, 0, 0, 0) ||
        !setBudget() || !WinHttpReceiveResponse(request.get(), nullptr)) return {};
    DWORD status = 0, size = sizeof(status);
    if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            WINHTTP_HEADER_NAME_BY_INDEX, &status, &size, WINHTTP_NO_HEADER_INDEX) || status != 200) return {};
    std::array<char, 8192> buffer{};
    std::string body;
    while (true) {
        DWORD received = 0;
        if (!setBudget() ||
            !WinHttpReadData(request.get(), buffer.data(), static_cast<DWORD>(buffer.size()), &received) ||
            received > maxResponse - body.size()) return {};
        if (!received) break;
        body.append(buffer.data(), received);
    }
    if (!remainingMs(deadline)) return {};
    return body;
}

BilibiliProfile fetchBilibiliProfile(const std::wstring& sessionCookie) {
    if (!validCookieValue(sessionCookie)) return {};
    const auto body = bilibiliRequest(L"SESSDATA=" + sessionCookie, 0, GetTickCount64() + 10000);
    using winrt::Windows::Data::Json::JsonObject;
    JsonObject result{nullptr};
    if (!JsonObject::TryParse(fromUtf8(body), result) || result.GetNamedNumber(L"code", -1) != 0) return {};
    const auto data = result.GetNamedObject(L"data");
    if (!data.GetNamedBoolean(L"isLogin", false)) return {};
    BilibiliProfile profile{std::wstring(data.GetNamedString(L"uname", L"")), std::wstring(data.GetNamedString(L"face", L""))};
    const auto isText = [](wchar_t ch) { return ch && !std::iswspace(ch) && !std::iswcntrl(ch); };
    const auto first = std::find_if(profile.name.begin(), profile.name.end(), isText);
    profile.name.erase(profile.name.begin(), first);
    profile.name.erase(std::find_if(profile.name.rbegin(), profile.name.rend(), isText).base(), profile.name.end());
    truncateText(profile.name, 64);
    if (_wcsnicmp(profile.avatar.c_str(), L"http://", 7) == 0) profile.avatar.replace(0, 7, L"https://");
    const auto avatar = boundedUrl(profile.avatar) ? address(profile.avatar.c_str()) : WebAddress{};
    if (!avatar.https || !inDomain(avatar.host, L"hdslb.com")) profile.avatar.clear();
    return profile;
}

// Only public video fields cross the process boundary. A zero mid means the API
// returned a guest feed, even when the profile still had an expired session.
std::string feedCards(const std::string& body, const std::wstring& userId, const std::string& key) {
    using namespace winrt::Windows::Data::Json;
    JsonObject result{nullptr};
    if (!JsonObject::TryParse(fromUtf8(body), result) || result.GetNamedNumber(L"code", -1) != 0) return {};
    const auto data = result.GetNamedObject(L"data");
    const auto mid = data.GetNamedNumber(L"mid", 0);
    if (!(mid > 0 && mid <= 9007199254740991.0 && std::floor(mid) == mid) ||
        (!userId.empty() && std::to_wstring(static_cast<UINT64>(mid)) != userId)) return {};
    const auto rows = data.GetNamedArray(L"item");
    if (rows.Size() > 50) return {};
    std::string cards;
    for (UINT i = 0; i < rows.Size() && i < 12; ++i) {
        if (rows.GetAt(i).ValueType() != JsonValueType::Object) continue;
        const auto row = rows.GetObjectAt(i);
        if (row.GetNamedString(L"goto", L"") != L"av") continue;
        const std::wstring id(row.GetNamedString(L"bvid", L""));
        if (id.size() != 12 || !id.starts_with(L"BV") || !std::all_of(id.begin(), id.end(),
            [](wchar_t c) { return (c >= L'0' && c <= L'9') || (c >= L'A' && c <= L'Z') || (c >= L'a' && c <= L'z'); })) continue;
        std::wstring title(row.GetNamedString(L"title", L"")), pic(row.GetNamedString(L"pic", L""));
        std::wstring author(row.GetNamedObject(L"owner").GetNamedString(L"name", L""));
        const auto views = row.GetNamedObject(L"stat").GetNamedNumber(L"view", 0);
        const auto duration = row.GetNamedNumber(L"duration", 0);
        if (title.empty() || title.size() > 512 || author.size() > 128 || pic.size() > maxUrlLength ||
            !(views >= 0 && views <= 9007199254740991.0 && std::floor(views) == views) ||
            !(duration >= 0 && duration <= 2147483647 && std::floor(duration) == duration)) continue;
        if (!cards.empty()) cards += ',';
        cards += "{\"bvid\":" + json(id) + ",\"title\":" + json(title) + ",\"pic\":" + json(pic) +
            ",\"owner\":{\"name\":" + json(author) + "},\"stat\":{\"view\":" + std::to_string(static_cast<UINT64>(views)) +
            "},\"duration\":" + std::to_string(static_cast<unsigned>(duration)) + '}';
    }
    return cards.empty() ? std::string{} :
        "{\"status\":\"personal\",\"accountKey\":\"" + key + "\",\"items\":[" + cards + "]}";
}

class AuthState {
public:
    AuthState(const std::wstring& profile, std::function<void()> updated) : profile_(profile), updated_(std::move(updated)) {}

    void setMessageWindow(HWND window) { messageWindow_ = window; }
    bool bilibiliLoggedIn() const { return bilibili_; }
    const std::wstring& bilibiliName() const { return bilibiliProfile_.name; }

    // The one-shot command owns its message loop. Release WebView2 before
    // waiting on WinHTTP so playback and account windows remain independent.
    int readFeed(unsigned index, ULONGLONG deadline) {
        feedOnly_ = true;
        check();
        MSG message{};
        while (true) {
            const auto left = remainingMs(deadline);
            if (!left || MsgWaitForMultipleObjectsEx(0, nullptr, left, QS_ALLINPUT, MWMO_INPUTAVAILABLE) != WAIT_OBJECT_0) {
                return 4;
            }
            if (!PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) continue;
            if (message.message == WM_QUIT) break;
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        releaseProbe();
        if (message.wParam || !remainingMs(deadline)) return 4;
        if (feedCookies_.empty()) {
            emit(R"({"status":"guest","accountKey":"guest"})");
            return 0;
        }
        try {
            const auto cards = feedCards(bilibiliRequest(feedCookies_, index, deadline), feedUser_, accountKey_);
            if (cards.empty() || !remainingMs(deadline)) return 5;
            emit(cards);
            return 0;
        } catch (const winrt::hresult_error&) {
            return 5;
        }
    }

    void check() {
        if (stopped_) return;
        if (busy_) {
            queued_ = true;
            return;
        }
        busy_ = true;
        if (cookies_) {
            query(false);
            return;
        }
        // Keep one invisible view in the public profile so checks also work with both UIs closed.
        const auto started = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile_.c_str(), nullptr,
            Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
                [this](HRESULT status, ICoreWebView2Environment* environment) -> HRESULT {
                    if (stopped_) return S_OK;
                    if (FAILED(status) || !environment) return probeFailed();
                    environment_ = environment;
                    const auto pending = environment->CreateCoreWebView2Controller(HWND_MESSAGE,
                        Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                            [this](HRESULT created, ICoreWebView2Controller* controller) -> HRESULT {
                                if (stopped_) return controller ? controller->Close() : S_OK;
                                if (FAILED(created) || !controller) return probeFailed();
                                controller_ = controller;
                                ComPtr<ICoreWebView2> view;
                                ComPtr<ICoreWebView2_2> view2;
                                if (FAILED(controller->put_IsVisible(FALSE)) || FAILED(controller->get_CoreWebView2(&view)) ||
                                    !lockDownWebView(view.Get(), environment_.Get()) || FAILED(view.As(&view2)) ||
                                    FAILED(view2->get_CookieManager(&cookies_)) || !cookies_) return probeFailed();
                                query(false);
                                return S_OK;
                            }).Get());
                    return FAILED(pending) ? probeFailed() : S_OK;
                }).Get());
        if (FAILED(started)) probeFailed();
    }

    bool pending() const { return busy_ || profileReply_; }

    void profileReady() {
        if (!profileReply_) return;
        bool current = false;
        {
            const std::lock_guard lock(profileReply_->mutex);
            if (!profileReply_->done) return;
            current = profileReply_->epoch == profileEpoch_;
            if (current) {
                bilibiliProfile_ = std::move(profileReply_->profile);
                profileRetryAt_ = GetTickCount64() + profileRetryDelay;
            }
        }
        profileReply_.reset();
        if (busy_) return;  // The outstanding cookie check will publish the latest state.
        if (current && bilibiliProfile_.available()) publish();
        else if (!current) startProfileQuery();
    }

    void shutdown() {
        stopped_ = true;
        messageWindow_ = nullptr;
        if (profileReply_) {
            {
                const std::lock_guard lock(profileReply_->mutex);
                profileReply_->window = nullptr;
            }
            profileReply_.reset();
        }
        sessionCookie_.clear();
        releaseProbe();
    }

private:
    static constexpr ULONGLONG profileRetryDelay = 30000;
    struct ProfileReply {
        std::mutex mutex;
        HWND window = nullptr;
        unsigned epoch = 0;
        bool done = false;
        BilibiliProfile profile;
    };

    static bool hasLoginCookies(ICoreWebView2CookieList* list, bool douyin, std::wstring& sessionCookie, std::wstring& user) {
        bool csrf = false, sid = false, signedIn = false;
        UINT count = 0;
        if (FAILED(list->get_Count(&count))) return false;
        for (UINT i = 0; i < count; ++i) {
            ComPtr<ICoreWebView2Cookie> cookie;
            LPWSTR raw = nullptr;
            if (FAILED(list->GetValueAtIndex(i, &cookie)) || !cookie || FAILED(cookie->get_Name(&raw))) continue;
            const auto name = take(raw);
            const bool session = douyin ? name == L"sessionid" || name == L"sessionid_ss" :
                name == L"DedeUserID" || name == L"SESSDATA";
            if (!session && !(douyin && (name == L"passport_csrf_token" || name == L"sid_tt"))) continue;
            raw = nullptr;
            const auto read = cookie->get_Value(&raw);
            const bool present = SUCCEEDED(read) && raw && *raw;
            if (present && name == L"DedeUserID" && user.empty()) user = raw;
            if (present && name == L"SESSDATA" && sessionCookie.empty()) sessionCookie = raw;
            CoTaskMemFree(raw);
            if (!present) continue;
            if (session) {
                if (douyin) return true;
                signedIn = true;
            } else if (name == L"passport_csrf_token") csrf = true;
            else sid = true;
        }
        return signedIn || (csrf && sid);
    }

    bool collectFeedCookies(ICoreWebView2CookieList* list) {
        UINT count = 0;
        if (FAILED(list->get_Count(&count))) return false;
        std::wstring session, device;
        for (UINT i = 0; i < count; ++i) {
            ComPtr<ICoreWebView2Cookie> cookie;
            LPWSTR raw = nullptr;
            if (FAILED(list->GetValueAtIndex(i, &cookie)) || !cookie || FAILED(cookie->get_Name(&raw))) return false;
            const auto name = take(raw);
            if (name != L"SESSDATA" && name != L"DedeUserID" && name != L"buvid3") continue;
            raw = nullptr;
            if (FAILED(cookie->get_Value(&raw))) return false;
            auto value = take(raw);
            if (value.empty()) continue;
            if (!validCookieValue(value)) return false;
            auto& field = name == L"SESSDATA" ? session : name == L"DedeUserID" ? feedUser_ : device;
            if (!field.empty() && field != value) return false;
            field = std::move(value);
        }
        if (session.empty()) return true;
        accountKey_ = accountKey(session, feedUser_);
        if (accountKey_.empty()) return false;
        feedCookies_ = L"SESSDATA=" + session;
        if (!feedUser_.empty()) feedCookies_ += L"; DedeUserID=" + feedUser_;
        if (!device.empty()) feedCookies_ += L"; buvid3=" + device;
        return true;
    }

    void query(bool douyin) {
        const auto uri = douyin ? std::wstring(douyinHome) : L"https://api.bilibili.com" + std::wstring(feedPath);
        const auto started = cookies_->GetCookies(uri.c_str(),
            Callback<ICoreWebView2GetCookiesCompletedHandler>(
                [this, douyin](HRESULT result, ICoreWebView2CookieList* list) -> HRESULT {
                    if (stopped_) return S_OK;
                    if (feedOnly_) {
                        PostQuitMessage(SUCCEEDED(result) && list && collectFeedCookies(list) ? 0 : 4);
                    } else {
                        std::wstring sessionCookie, user;
                        const bool signedIn = SUCCEEDED(result) && list && hasLoginCookies(list, douyin, sessionCookie, user);
                        record(douyin, signedIn, std::move(sessionCookie), user);
                    }
                    return S_OK;
                }).Get());
        if (FAILED(started)) {
            if (feedOnly_) PostQuitMessage(4);
            else record(douyin, false, {});
        }
    }

    void record(bool douyin, bool signedIn, std::wstring sessionCookie, const std::wstring& user = {}) {
        if (douyin) {
            douyin_ = signedIn;
            finishCheck();
        } else {
            updateBilibili(signedIn, std::move(sessionCookie), user);
            query(true);
        }
    }

    void updateBilibili(bool signedIn, std::wstring sessionCookie, const std::wstring& user = {}) {
        const auto key = accountKey(sessionCookie, user);
        signedIn = signedIn && !key.empty();
        if (signedIn != bilibili_ || key != accountKey_) {
            bilibili_ = signedIn;
            accountKey_ = key;
            sessionCookie_ = std::move(sessionCookie);
            bilibiliProfile_ = {};
            ++profileEpoch_;
            profileRetryAt_ = 0;
        }
    }

    void startProfileQuery() {
        if (!messageWindow_ || profileReply_ || !bilibili_ || sessionCookie_.empty() ||
            bilibiliProfile_.available() || GetTickCount64() < profileRetryAt_) return;
        try {
            const auto reply = std::make_shared<ProfileReply>();
            reply->window = messageWindow_;
            reply->epoch = profileEpoch_;
            std::thread([reply, session = sessionCookie_] {
                BilibiliProfile profile;
                if (SUCCEEDED(RoInitialize(RO_INIT_MULTITHREADED))) {
                    try {
                        profile = fetchBilibiliProfile(session);
                    } catch (const winrt::hresult_error& error) {
                        std::fprintf(stderr, "Bilibili profile parse failed (%ld)\n", static_cast<long>(error.code()));
                    } catch (const std::exception&) {
                        std::fputs("Bilibili profile request failed\n", stderr);
                    }
                    RoUninitialize();
                } else {
                    std::fputs("Bilibili profile runtime unavailable\n", stderr);
                }
                const std::lock_guard lock(reply->mutex);
                reply->profile = std::move(profile);
                reply->done = true;
                // No ownership or cookie in the message. Shutdown can safely disarm the reply.
                if (reply->window) PostMessageW(reply->window, bilibiliProfileReady, 0, 0);
            }).detach();
            profileReply_ = reply;
        } catch (const std::exception&) {
            std::fputs("Cannot start Bilibili profile worker\n", stderr);
            profileRetryAt_ = GetTickCount64() + profileRetryDelay;
        }
    }

    void publish() {
        const auto user = bilibili_ && bilibiliProfile_.available() ?
            "{\"name\":" + json(bilibiliProfile_.name) + ",\"avatar\":" + json(bilibiliProfile_.avatar) + '}' : "null";
        const auto state = std::string(R"({"type":"auth-state","bilibili":)") + (bilibili_ ? "true" : "false") +
            R"(,"accountKey":")" + accountKey_ + R"(","accountEpoch":)" + std::to_string(profileEpoch_) +
            R"(,"douyin":)" + (douyin_ ? "true" : "false") + R"(,"bilibiliUser":)" + user + R"(,"douyinUser":null})";
        if (state == lastPublished_) return;
        lastPublished_ = state;
        emit(state);
        updated_();
    }

    void finishCheck() {
        publish();
        busy_ = false;
        startProfileQuery();
        if (std::exchange(queued_, false)) check();
    }

    HRESULT probeFailed() {
        releaseProbe();
        if (feedOnly_) {
            PostQuitMessage(4);
            return S_OK;
        }
        updateBilibili(false, {});
        douyin_ = false;
        finishCheck();
        return S_OK;
    }

    void releaseProbe() {
        cookies_.Reset();
        if (controller_) controller_->Close();
        controller_.Reset();
        environment_.Reset();
    }

    const std::wstring& profile_;
    std::function<void()> updated_;
    HWND messageWindow_ = nullptr;
    std::wstring sessionCookie_;
    std::string accountKey_ = "guest", lastPublished_;
    bool feedOnly_ = false;
    std::wstring feedCookies_, feedUser_;
    BilibiliProfile bilibiliProfile_;
    std::shared_ptr<ProfileReply> profileReply_;
    ULONGLONG profileRetryAt_ = 0;
    unsigned profileEpoch_ = 0;
    ComPtr<ICoreWebView2Environment> environment_;
    ComPtr<ICoreWebView2Controller> controller_;
    ComPtr<ICoreWebView2CookieManager> cookies_;
    bool busy_ = false, queued_ = false, stopped_ = false, bilibili_ = false, douyin_ = false;
};

std::string jsonNumber(double value) {
    char buffer[64]{};
    const auto converted = std::to_chars(std::begin(buffer), std::end(buffer), value);
    return std::string(buffer, converted.ptr);
}

struct LocalAction {
    winrt::hstring action, assetId, mode, folderName;
    double threshold = 0.32, seconds = 3;

    bool parse(const std::wstring& payload) {
        if (payload.empty() || payload.size() > 2048) return false;
        try {
            using winrt::Windows::Data::Json::JsonObject;
            JsonObject object{nullptr};
            if (!JsonObject::TryParse(payload, object)) return false;
            action = object.GetNamedString(L"action");
            if (action != L"import-timeline" && action != L"auto-split" && action != L"close" && action != L"open-media-scene") {
                return false;
            }
            if (object.HasKey(L"assetId")) assetId = object.GetNamedString(L"assetId");
            if (object.HasKey(L"mode")) mode = object.GetNamedString(L"mode");
            if (object.HasKey(L"folderName")) folderName = object.GetNamedString(L"folderName");
            if (object.HasKey(L"threshold")) threshold = object.GetNamedNumber(L"threshold");
            if (object.HasKey(L"seconds")) seconds = object.GetNamedNumber(L"seconds");
            return assetId.size() <= 256 && mode.size() <= 32 && folderName.size() <= 160 &&
                std::isfinite(threshold) && threshold >= 0 && threshold <= 1 &&
                std::isfinite(seconds) && seconds > 0 && seconds <= 86400;
        } catch (const winrt::hresult_error&) {
            return false;
        }
    }

    void forward() const {
        emit("{\"type\":\"local-action\",\"action\":" + json(action) + ",\"assetId\":" + json(assetId) +
            ",\"mode\":" + json(mode) + ",\"threshold\":" + jsonNumber(threshold) + ",\"seconds\":" + jsonNumber(seconds) +
            ",\"folderName\":" + json(folderName) + '}');
    }
};

class FloatingPlayer {
public:
    enum class Mode { playback, login, local };

    FloatingPlayer(const std::wstring& profile, DWORD host, AuthState& auth) : profile_(profile), hostPid_(host), auth_(auth) {}

    void open(const std::wstring& url, Mode mode = Mode::playback) {
        const auto port = mode == Mode::local ? localPlayerPort(url, false, true) : 0;
        if (mode == Mode::local ? !port : !boundedUrl(url) || !floatingAddress(url.c_str())) {
            playbackError(mode == Mode::local ? L"只允许指定回环端口的本地素材播放器地址。" : L"请选择 B 站或抖音的官方地址。");
            return;
        }
        // Never navigate a controller with the local bridge enabled to a public page (or a different port).
        if (localPort_ != port) releaseView();
        localPort_ = port;
        mode_ = mode;
        loginBrowsing_ = onAccountPage_ = false;
        if (mode == Mode::local) lastVideoUrl_.clear();
        else if (mode == Mode::playback) {
            lastVideoUrl_ = accountPage(address(url.c_str())) ? std::wstring{} : url;
            playbackBounds_ = {};
        } else if (douyinHost(address(url.c_str()).host) != douyinHost(address(lastVideoUrl_.c_str()).host)) {
            lastVideoUrl_.clear();
            playbackBounds_ = {};
        }
        const bool newWindow = !window_;
        if (newWindow) {
            host_ = editorWindow(hostPid_);
            if (!host_) {
                playbackError(L"找不到 After Effects 主窗口。");
                return;
            }
            RECT hostBounds{};
            GetWindowRect(host_, &hostBounds);
            window_ = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_LAYERED, floatingClass, L"AeLocalizer 教程",
                WS_POPUP | WS_CLIPCHILDREN | WS_THICKFRAME, hostBounds.left, hostBounds.top, 1, 1,
                host_, nullptr, GetModuleHandleW(nullptr), this);
            if (!window_) {
                playbackError(L"无法创建教程悬浮窗。");
                return;
            }
            opacity_ = 0;
            SetLayeredWindowAttributes(window_, 0, opacityValues[opacity_], LWA_ALPHA);
            const DWM_WINDOW_CORNER_PREFERENCE corners = DWMWCP_ROUND;
            roundRegion_ = FAILED(DwmSetWindowAttribute(window_, DWMWA_WINDOW_CORNER_PREFERENCE, &corners, sizeof(corners)));
        }
        if (newWindow || mode == Mode::login) {
            RECT hostBounds{};
            GetWindowRect(host_, &hostBounds);
            if (mode == Mode::login && open_ && !lastVideoUrl_.empty() && IsRectEmpty(&playbackBounds_)) {
                GetWindowRect(window_, &playbackBounds_);
            }
            compact_ = false;
            centerOn(hostBounds, mode == Mode::login ? 900 : 560, mode == Mode::login ? 640 : 345);
        }
        url_ = url;
        open_ = true;
        InvalidateRect(window_, nullptr, FALSE);
        // Ownership keeps the popup above AE in its own Z order without making it system-topmost.
        SetWindowPos(window_, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
        if (view_) navigate();
        else if (!initializing_) initialize();
    }

    bool isOpen() const { return open_; }

    void authChanged() const {
        if (window_) InvalidateRect(window_, nullptr, FALSE);
    }

    void close(bool byCommand = false) {
        if (!hide()) return;
        emit(byCommand ? R"({"type":"float-closed","reason":"command"})" : R"({"type":"float-closed","reason":"user"})");
        auth_.check();
    }

    void shutdown() {
        open_ = false;
        releaseView();
        if (window_ && IsWindow(window_)) DestroyWindow(window_);
    }

    static LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
        if (message == WM_NCCREATE) {
            const auto create = reinterpret_cast<CREATESTRUCTW*>(lParam);
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
        }
        auto* player = reinterpret_cast<FloatingPlayer*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (!player) return DefWindowProcW(window, message, wParam, lParam);
        switch (message) {
        case WM_NCCALCSIZE:
            return 0;
        case WM_NCHITTEST:
            return player->hitTest(window, {GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)});
        case WM_GETMINMAXINFO:
            limitSize(window, *reinterpret_cast<MINMAXINFO*>(lParam));
            return 0;
        case WM_SIZING:
            limitEdges(window, wParam, *reinterpret_cast<RECT*>(lParam));
            return TRUE;
        case WM_EXITSIZEMOVE:
        case WM_DISPLAYCHANGE: {
            RECT bounds{};
            if (GetWindowRect(window, &bounds)) player->position(bounds);
            return 0;
        }
        case WM_DPICHANGED:
            player->position(*reinterpret_cast<const RECT*>(lParam));
            return 0;
        case WM_SIZE:
            player->resize(window);
            return 0;
        case WM_MOVE:
            if (player->controller_) player->controller_->NotifyParentWindowPositionChanged();
            return 0;
        case WM_PAINT:
            player->paint(window);
            return 0;
        case WM_LBUTTONUP: {
            const auto bar = player->titleBar(window);
            const POINT cursor{GET_X_LPARAM(lParam), GET_Y_LPARAM(lParam)};
            if (PtInRect(&bar.close, cursor)) player->close();
            else if (PtInRect(&bar.compact, cursor)) player->toggleCompact();
            else if (PtInRect(&bar.opacity, cursor)) player->toggleOpacity();
            else if (PtInRect(&bar.login, cursor)) player->toggleLogin();
            return 0;
        }
        case closeLocalMessage:
            if (player->localMode() && wParam == player->generation_) player->close();
            return 0;
        case WM_KEYDOWN:
            if (wParam != VK_ESCAPE) break;
            [[fallthrough]];
        case WM_CLOSE:
            player->close();
            return 0;
        case WM_NCDESTROY: {
            player->window_ = nullptr;
            const bool wasOpen = std::exchange(player->open_, false);
            player->releaseView();
            if (wasOpen) player->auth_.check();
            break;
        }
        }
        return DefWindowProcW(window, message, wParam, lParam);
    }

private:
    static constexpr int borderDip = 8, titleDip = 36, minWidthDip = 320, minHeightDip = 200;
    static constexpr UINT closeLocalMessage = WM_APP + 1;
    static constexpr COLORREF background = RGB(18, 18, 27);
    static constexpr std::array<BYTE, 3> opacityValues{255, 199, 140};
    static constexpr std::array opacityLabels{L"100%", L"78%", L"55%"};

    struct TitleBar { RECT label, login, opacity, compact, close; };

    bool localMode() const { return mode_ == Mode::local; }
    bool loginVisible() const { return mode_ == Mode::login || loginBrowsing_ || onAccountPage_; }
    bool showAccountName() const {
        return !localMode() && !loginVisible() && bilibiliVideoPage_ && auth_.bilibiliLoggedIn();
    }

    static LONG pixels(HWND window, int dip) { return MulDiv(dip, GetDpiForWindow(window), 96); }

    static RECT workArea(HMONITOR monitor) {
        MONITORINFO info{sizeof(info)};
        if (GetMonitorInfoW(monitor, &info)) return info.rcWork;
        return {0, 0, GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)};
    }

    TitleBar titleBar(HWND window) const {
        RECT client{};
        GetClientRect(window, &client);
        const auto border = pixels(window, borderDip), gap = pixels(window, 4);
        const auto count = localMode() ? 2 : 3;
        const auto closeWidth = std::min(pixels(window, 32), std::max(0L, (client.right - 2 * border) / (count + 1)));
        const auto available = client.right - 2 * border - closeWidth - (count + 1) * gap;
        const auto loginExtra = showAccountName() ?
            std::clamp(available - pixels(window, 36 + 3 * 40), 0L, pixels(window, 56)) : 0L;
        const auto buttonWidth = std::clamp((available - pixels(window, 36) - loginExtra) / count, 0L, pixels(window, 58));
        auto right = client.right - border;
        const auto button = [&](LONG width) {
            const RECT bounds{right - width, border, right, pixels(window, titleDip - 4)};
            right = bounds.left - gap;
            return bounds;
        };
        TitleBar bar{};
        bar.close = button(closeWidth);
        bar.compact = button(buttonWidth);
        bar.opacity = button(buttonWidth);
        if (!localMode()) bar.login = button(buttonWidth + loginExtra);
        bar.label = {border + pixels(window, 8), border, right, pixels(window, titleDip - 4)};
        return bar;
    }

    LRESULT hitTest(HWND window, POINT cursor) const {
        ScreenToClient(window, &cursor);
        RECT client{};
        GetClientRect(window, &client);
        const auto border = pixels(window, borderDip);
        const bool left = cursor.x < border, right = cursor.x >= client.right - border;
        if (cursor.y < border) return left ? HTTOPLEFT : right ? HTTOPRIGHT : HTTOP;
        if (cursor.y >= client.bottom - border) return left ? HTBOTTOMLEFT : right ? HTBOTTOMRIGHT : HTBOTTOM;
        if (left) return HTLEFT;
        if (right) return HTRIGHT;
        const auto bar = titleBar(window);
        if (cursor.y < pixels(window, titleDip) && !PtInRect(&bar.close, cursor) && !PtInRect(&bar.compact, cursor) &&
            !PtInRect(&bar.opacity, cursor) && !PtInRect(&bar.login, cursor)) return HTCAPTION;
        return HTCLIENT;
    }

    static void limitSize(HWND window, MINMAXINFO& limits) {
        const auto work = workArea(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST));
        limits.ptMaxTrackSize = {work.right - work.left, work.bottom - work.top};
        limits.ptMinTrackSize = {std::min(pixels(window, minWidthDip), limits.ptMaxTrackSize.x),
            std::min(pixels(window, minHeightDip), limits.ptMaxTrackSize.y)};
    }

    static void limitEdges(HWND window, WPARAM edge, RECT& bounds) {
        const auto work = workArea(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST));
        if (edge == WMSZ_LEFT || edge == WMSZ_TOPLEFT || edge == WMSZ_BOTTOMLEFT) bounds.left = std::max(bounds.left, work.left);
        if (edge == WMSZ_RIGHT || edge == WMSZ_TOPRIGHT || edge == WMSZ_BOTTOMRIGHT) bounds.right = std::min(bounds.right, work.right);
        if (edge == WMSZ_TOP || edge == WMSZ_TOPLEFT || edge == WMSZ_TOPRIGHT) bounds.top = std::max(bounds.top, work.top);
        if (edge == WMSZ_BOTTOM || edge == WMSZ_BOTTOMLEFT || edge == WMSZ_BOTTOMRIGHT) bounds.bottom = std::min(bounds.bottom, work.bottom);
    }

    void position(RECT bounds) {
        const auto work = workArea(MonitorFromRect(&bounds, MONITOR_DEFAULTTONEAREST));
        const auto workWidth = work.right - work.left, workHeight = work.bottom - work.top;
        const auto width = std::clamp(bounds.right - bounds.left, std::min(pixels(window_, minWidthDip), workWidth), workWidth);
        const auto height = std::clamp(bounds.bottom - bounds.top, std::min(pixels(window_, minHeightDip), workHeight), workHeight);
        const auto x = std::clamp(bounds.left, work.left, work.right - width);
        const auto y = std::clamp(bounds.top, work.top, work.bottom - height);
        SetWindowPos(window_, nullptr, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE);
    }

    void centerOn(const RECT& anchor, int widthDip, int heightDip, bool onlyEnlarge = false) {
        const auto width = std::max(pixels(window_, widthDip), onlyEnlarge ? anchor.right - anchor.left : 0L);
        const auto height = std::max(pixels(window_, heightDip), onlyEnlarge ? anchor.bottom - anchor.top : 0L);
        const auto left = anchor.left + (anchor.right - anchor.left - width) / 2;
        const auto top = anchor.top + (anchor.bottom - anchor.top - height) / 2;
        position({left, top, left + width, top + height});
    }

    void enlargeForLogin() {
        RECT bounds{};
        if (!GetWindowRect(window_, &bounds)) return;
        if (IsRectEmpty(&playbackBounds_) && !lastVideoUrl_.empty()) playbackBounds_ = bounds;
        compact_ = false;
        centerOn(bounds, 820, 580, true);
    }

    void toggleLogin() {
        if (!open_ || localMode()) return;
        if (loginVisible() && !lastVideoUrl_.empty()) {
            mode_ = Mode::playback;
            loginBrowsing_ = onAccountPage_ = false;
            url_ = lastVideoUrl_;
            if (!IsRectEmpty(&playbackBounds_)) {
                compact_ = false;
                position(std::exchange(playbackBounds_, RECT{}));
            }
        } else {
            const auto page = address((view_ ? webViewSource(view_.Get()) : url_).c_str());
            const bool douyin = douyinHost(page.host) || (page.host.empty() && douyinHost(address(url_.c_str()).host));
            loginBrowsing_ = true;
            url_ = douyin ? douyinHome : bilibiliLogin;
            enlargeForLogin();
        }
        InvalidateRect(window_, nullptr, FALSE);
        if (view_) navigate();
    }

    void toggleOpacity() {
        const auto next = (opacity_ + 1) % opacityValues.size();
        if (SetLayeredWindowAttributes(window_, 0, opacityValues[next], LWA_ALPHA)) {
            opacity_ = next;
            InvalidateRect(window_, nullptr, FALSE);
        }
    }

    void resize(HWND window) {
        RECT bounds{};
        GetClientRect(window, &bounds);
        if (!bounds.right || !bounds.bottom) return;
        if (roundRegion_) {
            const auto diameter = pixels(window, 16);
            const auto region = CreateRoundRectRgn(0, 0, bounds.right + 1, bounds.bottom + 1, diameter, diameter);
            if (region && !SetWindowRgn(window, region, TRUE)) DeleteObject(region);
        }
        if (controller_) {
            const auto border = pixels(window, borderDip);
            controller_->put_Bounds({border, pixels(window, titleDip), bounds.right - border, bounds.bottom - border});
        }
        InvalidateRect(window, nullptr, FALSE);
    }

    void toggleCompact() {
        RECT bounds{};
        if (!GetWindowRect(window_, &bounds)) return;
        const auto dpi = GetDpiForWindow(window_);
        if (!compact_) restoreSize_ = {MulDiv(bounds.right - bounds.left, 96, dpi), MulDiv(bounds.bottom - bounds.top, 96, dpi)};
        compact_ = !compact_;
        bounds.right = bounds.left + pixels(window_, compact_ ? minWidthDip : restoreSize_.cx);
        bounds.bottom = bounds.top + pixels(window_, compact_ ? minHeightDip : restoreSize_.cy);
        position(bounds);
        InvalidateRect(window_, nullptr, FALSE);
    }

    void paint(HWND window) const {
        PAINTSTRUCT paint{};
        const auto dc = BeginPaint(window, &paint);
        SetDCBrushColor(dc, background);
        FillRect(dc, &paint.rcPaint, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        auto bar = titleBar(window);
        SetBkMode(dc, TRANSPARENT);
        const auto font = CreateFontW(-pixels(window, 12), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
        const auto previous = font ? SelectObject(dc, font) : nullptr;
        constexpr UINT textStyle = DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX;
        SetTextColor(dc, RGB(166, 172, 203));
        DrawTextW(dc, localMode() ? L"本地素材" : loginVisible() ? L"账号登录" : L"教程播放", -1, &bar.label,
            textStyle | DT_END_ELLIPSIS);
        const auto brush = SelectObject(dc, GetStockObject(DC_BRUSH));
        const auto pen = SelectObject(dc, GetStockObject(NULL_PEN));
        const auto button = [&](RECT& bounds, const wchar_t* text, COLORREF fill) {
            if (IsRectEmpty(&bounds)) return;
            SetDCBrushColor(dc, fill);
            const auto radius = pixels(window, 8);
            RoundRect(dc, bounds.left, bounds.top, bounds.right, bounds.bottom, radius, radius);
            SetTextColor(dc, RGB(232, 231, 242));
            DrawTextW(dc, text, -1, &bounds, DT_CENTER | textStyle | DT_END_ELLIPSIS);
        };
        if (showAccountName()) {
            auto name = auth_.bilibiliName();
            if (name.size() > 8) {
                truncateText(name, 8);
                name += L"…";
            }
            button(bar.login, name.empty() ? L"已登录" : name.c_str(), RGB(34, 72, 64));
        } else {
            button(bar.login, loginVisible() && !lastVideoUrl_.empty() ? L"原页" : L"登录", RGB(55, 56, 91));
        }
        button(bar.opacity, opacityLabels[opacity_], RGB(41, 42, 58));
        button(bar.compact, compact_ ? L"还原" : L"精简", RGB(41, 42, 58));
        button(bar.close, L"×", RGB(72, 43, 57));
        SelectObject(dc, pen);
        SelectObject(dc, brush);
        if (previous) SelectObject(dc, previous);
        if (font) DeleteObject(font);
        EndPaint(window, &paint);
    }

    void initialize() {
        initializing_ = true;
        const auto generation = generation_;
        const auto result = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile_.c_str(), nullptr,
            Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
                [this, generation](HRESULT status, ICoreWebView2Environment* environment) -> HRESULT {
                    if (generation != generation_) return S_OK;
                    if (FAILED(status) || !environment) return startupFailure();
                    environment_ = environment;
                    const auto completed = Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                        [this, generation](HRESULT created, ICoreWebView2Controller* controller) -> HRESULT {
                            if (generation != generation_) return controller ? controller->Close() : S_OK;
                            if (FAILED(created) || !controller || !configure(controller)) return startupFailure();
                            initializing_ = false;
                            resize(window_);
                            return navigate();
                        });
                    return FAILED(createController(completed.Get())) ? startupFailure() : S_OK;
                }).Get());
        if (FAILED(result)) startupFailure();
    }

    HRESULT createController(ICoreWebView2CreateCoreWebView2ControllerCompletedHandler* completed) const {
        if (!localMode()) return environment_->CreateCoreWebView2Controller(window_, completed);
        // Do not share storage or service workers between the public browser and the local bridge.
        ComPtr<ICoreWebView2Environment10> environment10;
        ComPtr<ICoreWebView2ControllerOptions> options;
        if (FAILED(environment_.As(&environment10)) || FAILED(environment10->CreateCoreWebView2ControllerOptions(&options)) ||
            FAILED(options->put_ProfileName(L"AeLocalizerLocalPlayer")) || FAILED(options->put_IsInPrivateModeEnabled(TRUE))) {
            return E_FAIL;
        }
        return environment10->CreateCoreWebView2ControllerWithOptions(window_, options.Get(), completed);
    }

    bool configure(ICoreWebView2Controller* controller) {
        controller_ = controller;
        ComPtr<ICoreWebView2Controller4> drop;
        if (SUCCEEDED(controller_.As(&drop))) drop->put_AllowExternalDrop(FALSE);
        if (FAILED(controller->get_CoreWebView2(&view_)) || !lockDownWebView(view_.Get(), environment_.Get(), localPort_)) return false;
        EventRegistrationToken token{};
        const auto window = window_;
        if (FAILED(controller->add_AcceleratorKeyPressed(Callback<ICoreWebView2AcceleratorKeyPressedEventHandler>(
            [window](ICoreWebView2Controller*, ICoreWebView2AcceleratorKeyPressedEventArgs* args) -> HRESULT {
                COREWEBVIEW2_KEY_EVENT_KIND kind{};
                UINT key = 0;
                args->get_KeyEventKind(&kind);
                args->get_VirtualKey(&key);
                if (kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN || key != VK_ESCAPE) return S_OK;
                PostMessageW(window, WM_CLOSE, 0, 0);
                return args->put_Handled(TRUE);
            }).Get(), &token))) return false;
        if (FAILED(view_->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
            [this](ICoreWebView2* sender, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                LPWSTR uri = nullptr;
                args->get_Uri(&uri);
                const auto target = take(uri);
                if (sender != view_.Get() || !(localMode() ? localPlayerPort(target) == localPort_ : floatingAddress(target.c_str()))) {
                    return args->put_Cancel(TRUE);
                }
                args->get_NavigationId(&pendingNavigation_);
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(view_->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
            [this](ICoreWebView2* sender, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                const auto handled = args->put_Handled(TRUE);
                if (FAILED(handled) || sender != view_.Get() || localMode()) return handled;
                BOOL fromUser = FALSE;
                if (FAILED(args->get_IsUserInitiated(&fromUser)) || !fromUser) return S_OK;
                LPWSTR uri = nullptr;
                args->get_Uri(&uri);
                const auto target = take(uri);
                if (boundedUrl(target) && (floatingAddress(target.c_str()) || pageAddress(target.c_str()))) {
                    view_->Navigate(target.c_str());
                }
                return S_OK;
            }).Get(), &token))) return false;
        if (!(localMode() ? subscribeLocalMessages() : subscribePublicPage())) return false;
        ComPtr<ICoreWebView2_4> downloads;
        return SUCCEEDED(view_.As(&downloads)) && SUCCEEDED(downloads->add_DownloadStarting(
            Callback<ICoreWebView2DownloadStartingEventHandler>(
                [](ICoreWebView2*, ICoreWebView2DownloadStartingEventArgs* args) -> HRESULT {
                    args->put_Handled(TRUE);
                    return args->put_Cancel(TRUE);
                }).Get(), &token));
    }

    bool subscribeLocalMessages() {
        EventRegistrationToken token{};
        return SUCCEEDED(view_->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
            [this](ICoreWebView2* sender, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
                if (!open_ || !localMode() || sender != view_.Get()) return S_OK;
                LPWSTR raw = nullptr;
                args->get_Source(&raw);
                const auto source = take(raw);
                if (localPlayerPort(source) != localPort_ || source != webViewSource(sender)) return S_OK;
                raw = nullptr;
                args->get_WebMessageAsJson(&raw);
                LocalAction action;
                if (action.parse(take(raw))) {
                    action.forward();
                    if (action.action == L"close") PostMessageW(window_, closeLocalMessage, generation_, 0);
                }
                return S_OK;
            }).Get(), &token));
    }

    bool subscribePublicPage() {
        EventRegistrationToken token{};
        if (FAILED(view_->add_ContentLoading(Callback<ICoreWebView2ContentLoadingEventHandler>(
            [this](ICoreWebView2* sender, ICoreWebView2ContentLoadingEventArgs* args) -> HRESULT {
                UINT64 navigation = 0;
                if (sender == view_.Get() && SUCCEEDED(args->get_NavigationId(&navigation)) && navigation == pendingNavigation_) {
                    cleanStyleInjected_ = false; // Also reset for same-URL reloads.
                    bilibiliVideoPage_ = false;
                    InvalidateRect(window_, nullptr, FALSE);
                }
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(view_->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
            [this](ICoreWebView2* sender, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                UINT64 navigation = 0;
                if (sender != view_.Get() || FAILED(args->get_NavigationId(&navigation)) || navigation != pendingNavigation_) return S_OK;
                pendingNavigation_ = 0;
                BOOL success = FALSE;
                args->get_IsSuccess(&success);
                if (success) syncPublicPage();
                if (loginVisible()) auth_.check();
                return S_OK;
            }).Get(), &token))) return false;
        return SUCCEEDED(view_->add_SourceChanged(Callback<ICoreWebView2SourceChangedEventHandler>(
            [this](ICoreWebView2* sender, ICoreWebView2SourceChangedEventArgs* args) -> HRESULT {
                BOOL newDocument = TRUE;
                if (sender == view_.Get() && SUCCEEDED(args->get_IsNewDocument(&newDocument))) {
                    if (newDocument) cleanStyleInjected_ = false;
                    else if (!pendingNavigation_) syncPublicPage();  // Same-document video switches.
                }
                return S_OK;
            }).Get(), &token));
    }

    void syncPublicPage() {
        const auto source = webViewSource(view_.Get());
        const auto page = address(source.c_str());
        const bool onAccount = accountPage(page);
        if (onAccount && !loginVisible()) enlargeForLogin();
        onAccountPage_ = onAccount;
        const bool cleanPlayer = !loginVisible() && bilibiliVideo(page);
        const bool bilibiliPlayback = cleanPlayer || (!loginVisible() && page.https && page.host == L"player.bilibili.com");
        const bool wasBilibiliPlayback = std::exchange(bilibiliVideoPage_, bilibiliPlayback);
        if (bilibiliPlayback && !wasBilibiliPlayback) auth_.check();
        if (!loginVisible() && page.https && (bilibiliPlayback ||
            (douyinHost(page.host) && (page.path.starts_with(L"/video/") || page.path.starts_with(L"/share/video/") ||
                (page.host == L"open.douyin.com" && page.path.starts_with(L"/player/video")))))) {
            lastVideoUrl_ = source;
        }
        if (cleanPlayer && !cleanStyleInjected_) {
            cleanStyleInjected_ = SUCCEEDED(view_->ExecuteScript(cleanPlayerStyleScript, nullptr));
        } else if (!cleanPlayer && cleanStyleInjected_ && page.https && page.host == L"www.bilibili.com") {
            if (SUCCEEDED(view_->ExecuteScript(removeCleanPlayerStyleScript, nullptr))) cleanStyleInjected_ = false;
        }
        InvalidateRect(window_, nullptr, FALSE);
    }

    HRESULT navigate() {
        if (FAILED(view_->Navigate(url_.c_str()))) {
            playbackError(localMode() ? L"无法打开本地素材播放器。" : L"无法打开官方播放器。");
        }
        return S_OK;
    }

    HRESULT startupFailure() {
        playbackError(L"无法启动教程悬浮窗的 WebView2 浏览组件。");
        return S_OK;
    }

    void playbackError(std::wstring_view message) {
        hide();
        emit("{\"type\":\"float-error\",\"message\":" + json(message) + '}');
    }

    bool hide() {
        if (!std::exchange(open_, false)) return false;
        ShowWindow(window_, SW_HIDE);
        releaseView();
        return true;
    }

    void releaseView() {
        ++generation_;
        initializing_ = false;
        cleanStyleInjected_ = bilibiliVideoPage_ = false;
        pendingNavigation_ = 0;
        if (controller_) controller_->Close();
        controller_.Reset();
        view_.Reset();
        environment_.Reset();
    }

    const std::wstring& profile_;
    DWORD hostPid_;
    AuthState& auth_;
    HWND host_ = nullptr, window_ = nullptr;
    ComPtr<ICoreWebView2Environment> environment_;
    ComPtr<ICoreWebView2Controller> controller_;
    ComPtr<ICoreWebView2> view_;
    std::wstring url_, lastVideoUrl_;
    RECT playbackBounds_{};
    SIZE restoreSize_{};
    UINT64 pendingNavigation_ = 0;
    unsigned generation_ = 0, localPort_ = 0;
    std::size_t opacity_ = 0;
    Mode mode_ = Mode::playback;
    bool open_ = false, initializing_ = false, roundRegion_ = false, compact_ = false;
    bool loginBrowsing_ = false, onAccountPage_ = false;
    bool cleanStyleInjected_ = false, bilibiliVideoPage_ = false;
};

bool panelCommand(std::string_view command, std::string_view line) {
    if (command == "rect") return true;
    if (command == "open") return line == "open\tdouyin";
    return line == "close" || line == "hide" || line == "home" || line == "back" || line == "forward" ||
        line == "reload" || line == "zoom-in" || line == "zoom-out" || line == "zoom-reset" ||
        line == "zoom-login" || line == "focus";
}

class Browser {
public:
    Browser(std::wstring profile, std::wstring downloads, DWORD launcher, DWORD host, HANDLE owner, bool douyinPanel)
        : profile_(std::move(profile)), downloads_(std::move(downloads)), launcher_(launcher), host_(host), owner_(owner),
          douyinPanel_(douyinPanel),
          auth_(profile_, [this] { floating_.authChanged(); }), floating_(profile_, host, auth_) {}

    void setMessageWindow(HWND window) { if (!douyinPanel_) auth_.setMessageWindow(window); }
    void onBilibiliProfileReady() { if (!douyinPanel_) auth_.profileReady(); }

    void openFromCommandLine(std::wstring url) {
        commandLineFloat_ = true;
        floating_.open(url);
    }

    void shutdown() {
        auth_.shutdown();
        floating_.shutdown();
        closeView();
    }

    void tick() {
        if (WaitForSingleObject(owner_, 0) != WAIT_TIMEOUT || !readCommands()) {
            PostQuitMessage(0);
            return;
        }
        if (parent_ && (!IsWindow(parent_) || !IsWindow(window_))) {
            closeView();
            if (douyinPanel_) {
                fail(L"原面板已关闭，请在新面板重新打开抖音。");
                PostQuitMessage(3);
                return;
            }
        }
        const auto now = GetTickCount64();
        const bool refreshLayout = visible_ && now >= nextLayout_;
        if (refreshLayout) {
            nextLayout_ = now + 250;
            if (!parent_ && !initializing_) attach();
            if (parent_) updateBounds();
        }
        if (douyinPanel_) return;
        if (allowedUntil_ && now >= allowedUntil_) clearDownloadPermission(true);
        // ExecuteScript can run in the incoming page during navigation. Keep the current card and its
        // deadline until the new document commits or the pending navigation ends.
        if (controller_ && placed_ && site_ != Site::other && nextMetadata_ && now >= nextMetadata_ &&
            !pendingCommit_ && !waitingForMetadata_) {
            nextMetadata_ = now + metadataInterval;
            pollMetadata();
        }
    }

    void closeView() {
        ++generation_;
        clearDownloadPermission(true);
        if (controller_) controller_->Close();
        controller_.Reset();
        view_.Reset();
        environment_.Reset();
        if (window_ && IsWindow(window_)) DestroyWindow(window_);
        window_ = nullptr;
        parent_ = nullptr;
        placed_ = false;
        initializing_ = false;
        waitingForMetadata_ = false;
        lastMetadata_.clear();
        pendingNavigation_ = nextMetadata_ = 0;
        pendingCommit_ = sourceChangedForLoad_ = false;
        site_ = Site::other;
        if (!manualZoom_) zoom_ = 1.0;
        oldPosition_ = {};
        oldClip_ = {};
        oldLayout_ = {};
    }

private:
    enum class Site { other, bilibili, douyin };

    void focusView(bool intoSite) {
        if (!parent_) return;
        const DWORD uiThread = GetWindowThreadProcessId(parent_, nullptr);
        const DWORD thisThread = GetCurrentThreadId();
        const bool attached = uiThread && uiThread != thisThread && AttachThreadInput(thisThread, uiThread, TRUE);
        if (intoSite) controller_->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
        else if (attached) SetFocus(parent_);
        if (attached) AttachThreadInput(thisThread, uiThread, FALSE);
    }

    bool readCommands() {
        const HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        DWORD available = 0;
        if (!PeekNamedPipe(input, nullptr, 0, nullptr, &available, nullptr)) {
            return commandLineFloat_ && GetFileType(input) != FILE_TYPE_PIPE && (floating_.isOpen() || auth_.pending());
        }
        if (!available) return true;
        char buffer[16384];
        DWORD read = 0;
        if (!ReadFile(input, buffer, std::min<DWORD>(available, sizeof(buffer)), &read, nullptr)) return false;
        return consumeCommandLines(commands_, {buffer, read}, sizeof(buffer) - 1,
            [this](std::string_view line) { return handleCommand(line); });
    }

    bool handleCommand(std::string_view input) {
        std::istringstream parts{std::string(input)};
        std::string command;
        std::getline(parts, command, '\t');
        if (douyinPanel_ && !panelCommand(command, input)) {
            fail(L"不支持的抖音面板命令。");
            return false;
        }
        if (command == "close") return false;
        if (command == "float" || command == "float-login" || command == "float-local") {
            std::string url;
            std::getline(parts, url);
            const auto mode = command == "float-local" ? FloatingPlayer::Mode::local :
                command == "float-login" ? FloatingPlayer::Mode::login : FloatingPlayer::Mode::playback;
            floating_.open(fromUtf8(url), mode);
        } else if (command == "check-auth") {
            auth_.check();
        } else if (command == "float-close") {
            floating_.close(true);
        } else if (command == "rect") {
            Layout layout{};
            const std::array fields{&layout.left, &layout.top, &layout.right, &layout.bottom, &layout.clipLeft,
                &layout.clipTop, &layout.clipRight, &layout.clipBottom, &layout.width, &layout.height, &layout.dpr,
                &layout.screenX, &layout.screenY, &layout.clickX, &layout.clickY, &layout.clickScreenX, &layout.clickScreenY};
            for (auto field : fields) {
                if (!(parts >> *field) || !std::isfinite(*field) || std::abs(*field) > 100000) return true;
            }
            if (layout.width < 12 || layout.height < 12 || layout.dpr < 0.5 || layout.dpr > 5.0 ||
                layout.right <= layout.left || layout.bottom <= layout.top) return true;
            if (douyinPanel_) {
                parts >> layout.panel;
                if (!layout.panel.empty() && layout.panel != "main" && layout.panel != "tutorials") return false;
                if (!visible_) findStarted_ = GetTickCount64();
            }
            layout_ = layout;
            visible_ = true;
            nextLayout_ = 0;
            if (updateZoom()) emitHistory();
        } else if (command == "hide") {
            visible_ = false;
            show(false);
        } else if (command == "open") {
            std::string platform;
            std::getline(parts, platform, '\t');
            if (platform == "bilibili") home_ = bilibiliHome;
            else if (platform == "douyin") home_ = douyinHome;
            else return true;
            clearDownloadPermission(true);
            if (view_ && !initializing_) view_->Navigate(home_.c_str());
        } else if (command == "mode") {
            return true;
        } else if (view_ && !initializing_) {
            if (command == "back") view_->GoBack();
            else if (command == "forward") view_->GoForward();
            else if (command == "reload") view_->Reload();
            else if (command == "home") view_->Navigate(home_.c_str());
            else if (command == "zoom-in" || command == "zoom-out") {
                manualZoom_ = true;
                controller_->get_ZoomFactor(&zoom_);
                const auto zoom = std::clamp(zoom_ + (command == "zoom-in" ? 0.08 : -0.08),
                    douyinPanel_ ? 0.25 : 0.40, douyinPanel_ ? 1.50 : 1.80);
                if (SUCCEEDED(controller_->put_ZoomFactor(zoom))) zoom_ = zoom;
                emitHistory();
            } else if (command == "zoom-reset" || (douyinPanel_ && command == "zoom-login")) {
                manualZoom_ = false;
                loginZoom_ = command == "zoom-login";
                updateZoom();
                emitHistory();
            } else if (command == "focus" && placed_) {
                focusView(true);
            } else if (command == "allow-download") {
                std::string link;
                std::getline(parts, link);
                std::wstring video(link.begin(), link.end());
                const auto source = currentPage();
                if (link.size() < 500 && pageAddress(video.c_str()) && pageAddress(source.c_str()) &&
                    lastMetadata_.find("\"url\":" + json(video)) != std::string::npos) {
                    allowedVideo_ = std::move(video);
                    allowedPage_ = source;
                    allowedDocument_ = committedDocument_;
                    allowedUntil_ = GetTickCount64() + 30000;
                } else if (link.size() < 500) {
                    downloadEvent("unavailable", video);
                }
            }
        }
        return true;
    }

    bool updateZoom() {
        if (!controller_ || manualZoom_) return false;
        const double panelWidth = layout_.right - layout_.left;
        double automatic = 1.0;
        if (site_ == Site::bilibili) automatic = std::clamp(panelWidth / 760.0, 0.50, 1.0);
        if (site_ == Site::douyin) automatic = std::clamp(panelWidth / 600.0, 0.62, 1.0);
        if (douyinPanel_) automatic = std::clamp(panelWidth / (loginZoom_ ? 760.0 : 1080.0), 0.25, 1.0);
        controller_->get_ZoomFactor(&zoom_);
        if (automatic == zoom_ || FAILED(controller_->put_ZoomFactor(automatic))) return false;
        zoom_ = automatic;
        return true;
    }

    void attach() {
        const auto tree = processTree();
        POINT pointer{};
        GetCursorPos(&pointer);
        ViewportSearch search{layout_, tree, host_, launcher_, pointer, GetTickCount64() - started_ < 3000, douyinPanel_};
        EnumWindows(findInAeWindow, reinterpret_cast<LPARAM>(&search));
        if (!search.result || search.ambiguous) {
            if (douyinPanel_ && GetTickCount64() - findStarted_ >= 5000) {
                fail(L"无法定位映面板，请检查面板是否可见后重试。");
                PostQuitMessage(3);
            }
            return;
        }
        clearDownloadPermission();
        parent_ = search.result;
        const auto oldAwareness = SetThreadDpiAwarenessContext(GetWindowDpiAwarenessContext(parent_));
        window_ = CreateWindowExW(0, windowClass, L"", WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | WS_TABSTOP,
            0, 0, 1, 1, parent_, nullptr, GetModuleHandleW(nullptr), nullptr);
        if (oldAwareness) SetThreadDpiAwarenessContext(oldAwareness);
        if (!window_) {
            fail(L"无法在 AE 面板内创建浏览视图。");
            PostQuitMessage(3);
            return;
        }

        initializing_ = true;
        const auto generation = generation_;
        auto started = CreateCoreWebView2EnvironmentWithOptions(nullptr, profile_.c_str(), nullptr,
            Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
                [this, generation](HRESULT result, ICoreWebView2Environment* environment) -> HRESULT {
                    if (generation != generation_) return S_OK;
                    if (FAILED(result) || !environment) return startupFailure();
                    environment_ = environment;
                    const auto pending = environment_->CreateCoreWebView2Controller(window_,
                        Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
                            [this, generation](HRESULT status, ICoreWebView2Controller* controller) -> HRESULT {
                                if (generation != generation_) return S_OK;
                                if (FAILED(status) || !controller) return startupFailure();
                                return startView(controller);
                            }).Get());
                    return FAILED(pending) ? startupFailure() : S_OK;
                }).Get());
        if (FAILED(started)) startupFailure();
    }

    HRESULT startupFailure() {
        fail(L"无法启动 Microsoft Edge WebView2 浏览组件。");
        PostQuitMessage(3);
        return S_OK;
    }

    HRESULT startView(ICoreWebView2Controller* controller) {
        controller_ = controller;
        controller_->put_IsVisible(FALSE);
        controller_->put_ZoomFactor(zoom_);
        ComPtr<ICoreWebView2Controller4> controller4;
        if (SUCCEEDED(controller_.As(&controller4))) controller4->put_AllowExternalDrop(FALSE);
        if (FAILED(controller_->get_CoreWebView2(&view_))) return startupFailure();
        if (douyinPanel_) {
            if (!restrictHostAccess(view_.Get(), false) || !subscribeDouyinPanel()) return startupFailure();
            updateZoom();
        } else if (!lockDownWebView(view_.Get(), environment_.Get()) || !subscribe()) return startupFailure();
        initializing_ = false;
        nextLayout_ = 0;
        emit("{\"type\":\"ready\"}");
        emitHistory();
        if (!home_.empty() && FAILED(view_->Navigate(home_.c_str()))) return startupFailure();
        return S_OK;
    }

    // This surface only receives navigation and focus events. Site content,
    // requests and login data stay inside the dedicated WebView2 profile.
    bool subscribeDouyinPanel() {
        EventRegistrationToken token{};
        ComPtr<ICoreWebView2_8> browser;
        if (FAILED(view_.As(&browser)) || FAILED(browser->put_IsMuted(TRUE))) return false;
        if (FAILED(browser->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
            [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                LPWSTR uri = nullptr;
                args->get_Uri(&uri);
                return douyinPage(take(uri).c_str()) ? S_OK : args->put_Cancel(TRUE);
            }).Get(), &token))) return false;
        if (FAILED(browser->add_FrameNavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
            [](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                LPWSTR uri = nullptr;
                args->get_Uri(&uri);
                const auto target = take(uri);
                return inlineAddress(target) || (target.starts_with(L"https://") && resourceAddress(target.c_str())) ?
                    S_OK : args->put_Cancel(TRUE);
            }).Get(), &token))) return false;
        if (FAILED(browser->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
            [](ICoreWebView2* sender, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                if (FAILED(args->put_Handled(TRUE))) return E_FAIL;
                BOOL fromUser = FALSE;
                LPWSTR uri = nullptr;
                args->get_IsUserInitiated(&fromUser);
                args->get_Uri(&uri);
                const auto target = take(uri);
                if (fromUser && douyinPage(target.c_str()) && FAILED(sender->Navigate(target.c_str())))
                    fail(L"无法在面板内打开此抖音链接。");
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(browser->add_DownloadStarting(Callback<ICoreWebView2DownloadStartingEventHandler>(
            [](ICoreWebView2*, ICoreWebView2DownloadStartingEventArgs* args) -> HRESULT {
                args->put_Handled(TRUE);
                return args->put_Cancel(TRUE);
            }).Get(), &token))) return false;
        if (FAILED(browser->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                BOOL success = FALSE;
                COREWEBVIEW2_WEB_ERROR_STATUS status = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                args->get_IsSuccess(&success);
                args->get_WebErrorStatus(&status);
                if (!success && status != COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED)
                    fail(L"无法加载抖音官网，请检查网络后重试。");
                else emitHistory();
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(browser->add_ProcessFailed(Callback<ICoreWebView2ProcessFailedEventHandler>(
            [](ICoreWebView2*, ICoreWebView2ProcessFailedEventArgs* args) -> HRESULT {
                COREWEBVIEW2_PROCESS_FAILED_KIND kind{};
                if (FAILED(args->get_ProcessFailedKind(&kind)) || kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED ||
                    kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED) fail(L"抖音浏览组件已退出，请重新打开。");
                return S_OK;
            }).Get(), &token))) return false;
        return subscribeHistoryAndFocus();
    }

    bool subscribe() {
        EventRegistrationToken token{};
        if (FAILED(view_->add_NavigationStarting(Callback<ICoreWebView2NavigationStartingEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2NavigationStartingEventArgs* args) -> HRESULT {
                LPWSTR uri = nullptr;
                args->get_Uri(&uri);
                const auto target = take(uri);
                // Attachment responses may start as a normal navigation to the platform's CDN.
                // The committed source is checked separately if the response opens a page.
                if (!pageAddress(target.c_str()) && !(mediaAddress(target.c_str()) && hasDownloadPermission())) {
                    return args->put_Cancel(TRUE);
                }
                UINT64 navigation = 0;
                if (SUCCEEDED(args->get_NavigationId(&navigation)) && navigation != pendingNavigation_) {
                    pendingNavigation_ = navigation;
                    pendingCommit_ = true;
                }
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(view_->add_NewWindowRequested(Callback<ICoreWebView2NewWindowRequestedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2NewWindowRequestedEventArgs* args) -> HRESULT {
                args->put_Handled(TRUE);
                LPWSTR uri = nullptr;
                BOOL fromUser = FALSE;
                args->get_IsUserInitiated(&fromUser);
                args->get_Uri(&uri);
                const auto target = take(uri);
                if (fromUser && pageAddress(target.c_str())) view_->Navigate(target.c_str());
                return S_OK;
            }).Get(), &token))) return false;
        if (!registerInteractionEvents()) return false;
        ComPtr<ICoreWebView2_4> downloadsView;
        return SUCCEEDED(view_.As(&downloadsView)) && SUCCEEDED(downloadsView->add_DownloadStarting(
            Callback<ICoreWebView2DownloadStartingEventHandler>(
                [this](ICoreWebView2*, ICoreWebView2DownloadStartingEventArgs* args) -> HRESULT {
                    return download(args);
                }).Get(), &token));
    }

    bool registerInteractionEvents() {
        EventRegistrationToken token{};
        if (FAILED(view_->add_SourceChanged(Callback<ICoreWebView2SourceChangedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2SourceChangedEventArgs* args) -> HRESULT {
                BOOL newDocument = FALSE;
                args->get_IsNewDocument(&newDocument);
                if (newDocument) sourceChangedForLoad_ = true;
                commitDocument(currentPage());
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(view_->add_ContentLoading(Callback<ICoreWebView2ContentLoadingEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2ContentLoadingEventArgs* args) -> HRESULT {
                UINT64 navigation = 0;
                if (SUCCEEDED(args->get_NavigationId(&navigation)) && navigation == pendingNavigation_) pendingCommit_ = false;
                // A same-URL reload replaces the document without a SourceChanged event.
                if (!std::exchange(sourceChangedForLoad_, false)) commitDocument(currentPage());
                return S_OK;
            }).Get(), &token))) return false;
        if (FAILED(view_->add_NavigationCompleted(Callback<ICoreWebView2NavigationCompletedEventHandler>(
            [this](ICoreWebView2*, ICoreWebView2NavigationCompletedEventArgs* args) -> HRESULT {
                UINT64 navigation = 0;
                if (FAILED(args->get_NavigationId(&navigation)) || navigation != pendingNavigation_) return S_OK;
                pendingNavigation_ = 0;
                const bool beforeCommit = std::exchange(pendingCommit_, false);
                sourceChangedForLoad_ = false;
                BOOL success = FALSE;
                args->get_IsSuccess(&success);
                if (!success) {
                    COREWEBVIEW2_WEB_ERROR_STATUS error = COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN;
                    args->get_WebErrorStatus(&error);
                    if (error == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED) {
                        if (beforeCommit && site_ != Site::other && !nextMetadata_) {
                            nextMetadata_ = GetTickCount64() + metadataStartDelay;
                        }
                    } else {
                        fail(L"官方网页加载失败。可刷新或在浏览器打开。");
                    }
                }
                emitHistory();
                return S_OK;
            }).Get(), &token))) return false;
        return subscribeHistoryAndFocus();
    }

    bool subscribeHistoryAndFocus() {
        EventRegistrationToken token{};
        if (FAILED(view_->add_HistoryChanged(Callback<ICoreWebView2HistoryChangedEventHandler>(
            [this](ICoreWebView2*, IUnknown*) -> HRESULT { emitHistory(); return S_OK; }).Get(), &token))) return false;
        return SUCCEEDED(controller_->add_MoveFocusRequested(Callback<ICoreWebView2MoveFocusRequestedEventHandler>(
            [this](ICoreWebView2Controller*, ICoreWebView2MoveFocusRequestedEventArgs* args) -> HRESULT {
                COREWEBVIEW2_MOVE_FOCUS_REASON reason = COREWEBVIEW2_MOVE_FOCUS_REASON_NEXT;
                args->get_Reason(&reason);
                focusView(false);
                emit(reason == COREWEBVIEW2_MOVE_FOCUS_REASON_PREVIOUS ?
                    "{\"type\":\"focus\",\"backward\":true}" : "{\"type\":\"focus\",\"backward\":false}");
                return args->put_Handled(TRUE);
            }).Get(), &token));
    }

    std::wstring currentPage() const { return webViewSource(view_.Get()); }

    void commitDocument(const std::wstring& source) {
        ++committedDocument_;
        lastMetadata_.clear();
        emit("{\"type\":\"metadata\",\"video\":null}");
        nextMetadata_ = GetTickCount64() + metadataStartDelay;

        const bool blocked = !source.empty() && !pageAddress(source.c_str());
        const auto fallback = blocked ? (allowedPage_.empty() ? home_ : allowedPage_) : std::wstring{};
        clearDownloadPermission(true);
        site_ = Site::other;
        if (blocked) {
            if (!fallback.empty()) view_->Navigate(fallback.c_str());
            return;
        }
        const auto current = address(source.c_str());
        if (inDomain(current.host, L"bilibili.com")) site_ = Site::bilibili;
        else if (inDomain(current.host, L"douyin.com") || inDomain(current.host, L"iesdouyin.com")) site_ = Site::douyin;
        updateZoom();
        emitHistory();
    }

    void emitHistory() {
        BOOL back = FALSE, forward = FALSE;
        view_->get_CanGoBack(&back);
        view_->get_CanGoForward(&forward);
        const auto source = douyinPanel_ ? std::wstring{} : currentPage();
        controller_->get_ZoomFactor(&zoom_);
        char zoom[16]{};
        std::snprintf(zoom, sizeof(zoom), "%.2f", zoom_);
        emit(std::string("{\"type\":\"state\",\"canGoBack\":") + (back ? "true" : "false") +
            ",\"canGoForward\":" + (forward ? "true" : "false") + ",\"zoom\":" + zoom +
            ",\"url\":" + json(source) + '}');
    }

    void pollMetadata() {
        if (site_ == Site::douyin) {
            // Keep public video links without executing JS or inspecting Douyin's page DOM.
            const auto id = douyinVideoId(currentPage());
            publishMetadata(id.empty() ? "null" : "{\"url\":" + json(L"https://www.douyin.com/video/" + id) +
                R"(,"title":"","cover":""})");
            return;
        }
        if (site_ != Site::bilibili) return;
        const auto document = committedDocument_;
        const auto generation = generation_;
        waitingForMetadata_ = true;
        const auto result = view_->ExecuteScript(currentVideoScript, Callback<ICoreWebView2ExecuteScriptCompletedHandler>(
            [this, document, generation](HRESULT status, PCWSTR output) -> HRESULT {
                if (generation != generation_) return S_OK;
                waitingForMetadata_ = false;
                if (document != committedDocument_ || FAILED(status) || !output) return S_OK;
                publishMetadata(utf8(output));
                return S_OK;
            }).Get());
        if (FAILED(result)) waitingForMetadata_ = false;
    }

    void publishMetadata(std::string next) {
        if (next == lastMetadata_ || next.size() > 20000 || next.find_first_of("\r\n") != std::string::npos) return;
        if (allowedUntil_ && next.find("\"url\":" + json(allowedVideo_)) == std::string::npos) clearDownloadPermission(true);
        lastMetadata_ = std::move(next);
        emit("{\"type\":\"metadata\",\"video\":" + lastMetadata_ + '}');
    }

    void downloadEvent(const char* state, const std::wstring& video, const std::wstring& path = {}) {
        emit(std::string("{\"type\":\"download\",\"state\":\"") + state + "\",\"url\":" + json(video) +
            (path.empty() ? "" : ",\"path\":" + json(path)) + '}');
    }

    void clearDownloadPermission(bool notify = false) {
        if (notify && allowedUntil_) downloadEvent("unavailable", allowedVideo_);
        allowedUntil_ = 0;
        allowedPage_.clear();
        allowedVideo_.clear();
        allowedDocument_ = 0;
    }

    bool hasDownloadPermission() const {
        return allowedUntil_ > GetTickCount64() && allowedDocument_ == committedDocument_ && currentPage() == allowedPage_;
    }

    HRESULT download(ICoreWebView2DownloadStartingEventArgs* args) {
        args->put_Handled(TRUE);
        if (!hasDownloadPermission()) return args->put_Cancel(TRUE);
        const auto video = std::move(allowedVideo_);
        clearDownloadPermission();
        ComPtr<ICoreWebView2DownloadOperation> download;
        if (FAILED(args->get_DownloadOperation(&download))) {
            downloadEvent("unavailable", video);
            return args->put_Cancel(TRUE);
        }
        LPWSTR rawUri = nullptr, rawType = nullptr, rawSuggestion = nullptr;
        download->get_Uri(&rawUri);
        download->get_MimeType(&rawType);
        args->get_ResultFilePath(&rawSuggestion);
        const auto uri = take(rawUri);
        const auto mime = take(rawType);
        const auto suggested = take(rawSuggestion);
        const auto extension = mediaExtension(suggested, mime);
        const auto name = uniqueName();
        if (!mediaAddress(uri.c_str()) || extension.empty() || name.empty()) {
            downloadEvent("unavailable", video);
            return args->put_Cancel(TRUE);
        }
        auto stem = std::filesystem::path(suggested).stem().wstring().substr(0, 48);
        for (auto& ch : stem) {
            if (ch < 32 || std::wstring_view(L"<>:\"/\\|?*").find(ch) != std::wstring_view::npos) ch = L'_';
        }
        const auto displayName = stem.empty() ? std::wstring(L"Video") : stem;
        const auto destination = (std::filesystem::path(downloads_) / (displayName + L"-" + name + extension)).wstring();
        if (FAILED(args->put_ResultFilePath(destination.c_str()))) {
            downloadEvent("unavailable", video);
            return args->put_Cancel(TRUE);
        }
        auto token = std::make_shared<EventRegistrationToken>();
        const auto subscribed = download->add_StateChanged(Callback<ICoreWebView2StateChangedEventHandler>(
            [this, video, destination, token](ICoreWebView2DownloadOperation* operation, IUnknown*) -> HRESULT {
                COREWEBVIEW2_DOWNLOAD_STATE state = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
                operation->get_State(&state);
                if (state == COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS) return S_OK;
                const DWORD attributes = GetFileAttributesW(destination.c_str());
                if (state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED && attributes != INVALID_FILE_ATTRIBUTES &&
                    !(attributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) {
                    downloadEvent("ready", video, destination);
                } else {
                    downloadEvent("unavailable", video);
                }
                return operation->remove_StateChanged(*token);
            }).Get(), token.get());
        if (FAILED(subscribed)) {
            downloadEvent("unavailable", video);
            return args->put_Cancel(TRUE);
        }
        downloadEvent("downloading", video);
        return S_OK;
    }

    void show(bool showWindow) {
        if (placed_ == showWindow) return;
        if (douyinPanel_ && view_) {
            ComPtr<ICoreWebView2_8> browser;
            if (FAILED(view_.As(&browser)) || FAILED(browser->put_IsMuted(!showWindow))) {
                fail(L"无法切换抖音网页音频状态。");
                PostQuitMessage(3);
                return;
            }
        }
        placed_ = showWindow;
        if (controller_) controller_->put_IsVisible(placed_);
        if (window_) ShowWindow(window_, placed_ ? SW_SHOWNOACTIVATE : SW_HIDE);
    }

    void updateBounds() {
        if (!visible_ || !IsWindowVisible(parent_) || !controller_ ||
            (douyinPanel_ && (IsIconic(GetAncestor(parent_, GA_ROOT)) || !isYingViewport(parent_, host_, layout_.panel)))) {
            show(false);
            return;
        }
        RECT client{};
        POINT screen{};
        if (!GetClientRect(parent_, &client) || !ClientToScreen(parent_, &screen)) { show(false); return; }
        const auto scale = client.right / layout_.width;
        const auto heightError = std::abs(client.bottom - layout_.height * scale);
        if (scale < 0.5 || scale > 5.0 || heightError > 10) { show(false); return; }
        const auto position = [scale](double value) { return static_cast<LONG>(std::lround(value * scale)); };
        const RECT bounds{position(layout_.left), position(layout_.top), position(layout_.right), position(layout_.bottom)};
        RECT clip{position(layout_.clipLeft), position(layout_.clipTop), position(layout_.clipRight), position(layout_.clipBottom)};
        if (!IntersectRect(&clip, &clip, &client) || !IntersectRect(&clip, &clip, &bounds)) { show(false); return; }
        OffsetRect(&clip, -bounds.left, -bounds.top);
        if (!EqualRect(&oldLayout_, &bounds)) {
            SetWindowPos(window_, HWND_TOP, bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top,
                SWP_NOACTIVATE);
            controller_->put_Bounds({0, 0, bounds.right - bounds.left, bounds.bottom - bounds.top});
            oldLayout_ = bounds;
        }
        if (!EqualRect(&oldClip_, &clip)) {
            const HRGN region = CreateRectRgnIndirect(&clip);
            if (!region || !SetWindowRgn(window_, region, TRUE)) {
                if (region) DeleteObject(region);
                show(false);
                return;
            }
            oldClip_ = clip;
        }
        if (screen.x != oldPosition_.x || screen.y != oldPosition_.y) {
            controller_->NotifyParentWindowPositionChanged();
            oldPosition_ = screen;
        }
        show(true);
    }

    std::wstring profile_, downloads_;
    DWORD launcher_, host_;
    HANDLE owner_;
    const bool douyinPanel_;
    ULONGLONG findStarted_ = 0;
    AuthState auth_;
    FloatingPlayer floating_;
    HWND parent_ = nullptr, window_ = nullptr;
    Layout layout_{};
    RECT oldLayout_{}, oldClip_{};
    POINT oldPosition_{};
    ComPtr<ICoreWebView2Environment> environment_;
    ComPtr<ICoreWebView2Controller> controller_;
    ComPtr<ICoreWebView2> view_;
    std::string commands_, lastMetadata_;
    std::wstring home_, allowedPage_, allowedVideo_;
    const ULONGLONG started_ = GetTickCount64();
    ULONGLONG nextLayout_ = 0, allowedUntil_ = 0, nextMetadata_ = 0;
    UINT64 pendingNavigation_ = 0, committedDocument_ = 0, allowedDocument_ = 0;
    unsigned generation_ = 0;
    double zoom_ = 1.0;
    Site site_ = Site::other;
    bool manualZoom_ = false;
    bool loginZoom_ = false;
    bool pendingCommit_ = false, sourceChangedForLoad_ = false;
    bool visible_ = false, placed_ = false, initializing_ = false, waitingForMetadata_ = false;
    bool commandLineFloat_ = false;
};

LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (message == WM_NCCREATE) {
        const auto create = reinterpret_cast<CREATESTRUCTW*>(lParam);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
    } else if (message == WM_TIMER || message == bilibiliProfileReady) {
        const auto browser = reinterpret_cast<Browser*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (browser) {
            if (message == WM_TIMER) browser->tick();
            else browser->onBilibiliProfileReady();
        }
        return 0;
    }
    return DefWindowProcW(window, message, wParam, lParam);
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    const auto started = GetTickCount64();
    if (argc < 3 || argc > 7 || !std::filesystem::path(argv[1]).is_absolute() || !std::filesystem::path(argv[2]).is_absolute()) return 2;
    std::wstring_view initialFloat;
    const bool douyinPanel = argc == 5 && std::wstring_view(argv[3]) == L"--douyin-panel";
    unsigned feedIndex = 0;
    unsigned timeoutMs = 12000;
    if ((argc == 5 || argc == 7) && std::wstring_view(argv[3]) == L"bilibili_rcmd") {
        if (argc == 7) {
            if (std::wstring_view(argv[5]) != L"--timeout-ms") return 2;
            const std::wstring_view value(argv[6]);
            if (value.empty() || value.size() > 5) return 2;
            timeoutMs = 0;
            for (const auto ch : value) {
                if (ch < L'0' || ch > L'9') return 2;
                timeoutMs = timeoutMs * 10 + static_cast<unsigned>(ch - L'0');
            }
            if (!timeoutMs || timeoutMs > 60000) return 2;
        }
        const std::wstring_view index(argv[4]);
        if (index.empty() || index.size() > 6) return 2;
        for (const auto ch : index) {
            if (ch < L'0' || ch > L'9') return 2;
            feedIndex = feedIndex * 10 + static_cast<unsigned>(ch - L'0');
        }
        if (!feedIndex) return 2;
    } else if (argc == 4 && std::wstring_view(argv[3]).starts_with(L"float\t")) initialFloat = std::wstring_view(argv[3]).substr(6);
    else if (argc == 5 && std::wstring_view(argv[3]) == L"float") initialFloat = argv[4];
    else if (argc != 3 && !douyinPanel) return 2;
    if (argc != 3 && !feedIndex && initialFloat.empty() && !douyinPanel) return 2;
    const auto tree = processTree();
    const auto self = processEntry(tree, GetCurrentProcessId());
    const auto launcher = self ? self->th32ParentProcessID : 0;
    const auto host = aeAncestor(tree, launcher);
    if (douyinPanel && (!host || launcher == host || std::to_wstring(host) != argv[4])) {
        fail(L"面板与 AE 进程不匹配，请重新连接映。");
        return 2;
    }
    if (!launcher || !host || launcher == host) return 2;
    const HANDLE owner = OpenProcess(SYNCHRONIZE, FALSE, launcher);
    if (!owner) return 2;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    SetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", nullptr);
    SetEnvironmentVariableW(L"WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", nullptr);
    SetEnvironmentVariableW(L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", nullptr);
    SetEnvironmentVariableW(L"WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", nullptr);
    if (FAILED(RoInitialize(RO_INIT_SINGLETHREADED))) { CloseHandle(owner); return 3; }
    if (feedIndex) {
        const std::wstring profile(argv[1]);
        AuthState probe(profile, {});
        const int result = probe.readFeed(feedIndex, started + timeoutMs);
        // COM can dispatch a pending WebView2 callback during apartment teardown.
        probe.shutdown();
        RoUninitialize();
        CloseHandle(owner);
        return result;
    }
    Browser browser(argv[1], argv[2], launcher, host, owner, douyinPanel);
    WNDCLASSW definition{};
    definition.hInstance = GetModuleHandleW(nullptr);
    definition.lpfnWndProc = windowProc;
    definition.lpszClassName = windowClass;
    const auto registered = RegisterClassW(&definition);
    const auto messages = registered ? CreateWindowExW(0, windowClass, L"", 0, 0, 0, 0, 0,
        HWND_MESSAGE, nullptr, definition.hInstance, &browser) : nullptr;
    if (!douyinPanel) {
        definition.lpfnWndProc = FloatingPlayer::windowProc;
        definition.lpszClassName = floatingClass;
        definition.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        RegisterClassW(&definition);
    }
    MSG message{};
    int result = 3;
    if (messages && SetTimer(messages, 1, 25, nullptr)) {
        browser.setMessageWindow(messages);
        if (!initialFloat.empty()) browser.openFromCommandLine(std::wstring(initialFloat));
        while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        if (result == 0) result = static_cast<int>(message.wParam);
        KillTimer(messages, 1);
    }
    browser.shutdown();
    if (messages) DestroyWindow(messages);
    RoUninitialize();
    CloseHandle(owner);
    return result;
}
