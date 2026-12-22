#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <ole2.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <tlhelp32.h>
#include <wincodec.h>
#include <wrl.h>

#include <algorithm>
#include <atomic>
#include <cstdio>
#include <cwchar>
#include <thread>
#include <vector>

#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "windowscodecs.lib")

namespace {

constexpr int invalidInput = 2;
constexpr int platformError = 3;
constexpr int noDrop = 5;
constexpr wchar_t sourceClass[] = L"AeLocalizerOleDragSource";

using Microsoft::WRL::ComPtr;

bool buttonHeld(int key) {
    return (GetAsyncKeyState(key) & 0x8000) != 0;
}

bool isAbsolutePath(const wchar_t* path) {
    if (std::wcslen(path) < 3) {
        return false;
    }

    const wchar_t drive = path[0];
    const bool hasDrive = (drive >= L'A' && drive <= L'Z') || (drive >= L'a' && drive <= L'z');
    return (hasDrive && path[1] == L':' && (path[2] == L'\\' || path[2] == L'/')) ||
           (path[0] == L'\\' && path[1] == L'\\');
}

int reportError(const char* operation, HRESULT result) {
    std::fprintf(stderr, "%s failed (0x%08lx)\n", operation, static_cast<unsigned long>(result));
    return platformError;
}

void trace(const char* phase, HRESULT result, DWORD effect, HWND window = nullptr) {
    char text[240]{};
    const int size = std::snprintf(text, sizeof(text),
        "{\"pid\":%lu,\"phase\":\"%s\",\"hwnd\":\"%p\",\"hresult\":\"0x%08lx\",\"effect\":%lu}\n",
        GetCurrentProcessId(), phase, static_cast<void*>(window), static_cast<unsigned long>(result), effect);
    if (size <= 0 || static_cast<size_t>(size) >= sizeof(text)) {
        return;
    }
    std::fputs(text, stdout);
    std::fflush(stdout);
    wchar_t filename[MAX_PATH]{};
    const DWORD length = GetEnvironmentVariableW(L"AELOC_CEP_DRAG_TRACE", filename, ARRAYSIZE(filename));
    if (length >= ARRAYSIZE(filename) || filename[1] != L':' || !isAbsolutePath(filename)) {
        return;
    }
    const HANDLE file = CreateFileW(filename, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                    nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file != INVALID_HANDLE_VALUE) {
        DWORD written = 0;
        WriteFile(file, text, static_cast<DWORD>(size), &written, nullptr);
        CloseHandle(file);
    }
}

struct WindowIdentity {
    HWND window = nullptr;
    DWORD process = 0;
    DWORD thread = 0;

    explicit WindowIdentity(HWND handle) : window(handle) {
        if (handle) {
            thread = GetWindowThreadProcessId(handle, &process);
        }
    }

    bool stillExists() const {
        const WindowIdentity current(window);
        return thread && current.thread == thread && current.process == process;
    }
};

std::vector<PROCESSENTRY32W> readProcessTree() {
    const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    std::vector<PROCESSENTRY32W> processes;
    if (snapshot != INVALID_HANDLE_VALUE) {
        PROCESSENTRY32W entry{};
        entry.dwSize = sizeof(entry);
        if (Process32FirstW(snapshot, &entry)) {
            do {
                processes.push_back(entry);
            } while (Process32NextW(snapshot, &entry));
        }
        CloseHandle(snapshot);
    }
    return processes;
}

ULONGLONG processCreated(DWORD pid) {
    const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) {
        return 0;
    }
    FILETIME created{}, exited{}, kernel{}, user{};
    const BOOL alive = GetProcessTimes(process, &created, &exited, &kernel, &user) &&
                       !exited.dwHighDateTime && !exited.dwLowDateTime;
    CloseHandle(process);
    return alive ? (static_cast<ULONGLONG>(created.dwHighDateTime) << 32) | created.dwLowDateTime : 0;
}

DWORD afterEffectsHost(const std::vector<PROCESSENTRY32W>& processes, DWORD pid,
                       ULONGLONG descendantCreated, bool requireCep) {
    for (int depth = 0; depth < 8 && pid; ++depth) {
        const auto process = std::find_if(processes.begin(), processes.end(),
            [pid](const PROCESSENTRY32W& item) { return item.th32ProcessID == pid; });
        if (process == processes.end()) {
            break;
        }
        const ULONGLONG created = processCreated(pid);
        if (!created || created > descendantCreated) {
            break;
        }
        if (_wcsicmp(process->szExeFile, L"AfterFX.exe") == 0) {
            return (depth || !requireCep) ? pid : 0;
        }
        if (_wcsicmp(process->szExeFile, L"CEPHtmlEngine.exe") != 0) {
            break;
        }
        pid = process->th32ParentProcessID;
        descendantCreated = created;
    }
    return 0;
}

bool belongsToHost(const std::vector<PROCESSENTRY32W>& processes, DWORD host, const WindowIdentity& window) {
    return window.thread && afterEffectsHost(processes, window.process, MAXULONGLONG, false) == host;
}

class InputAttachment {
public:
    explicit InputAttachment(DWORD target) : target_(target),
        attached_(AttachThreadInput(GetCurrentThreadId(), target_, TRUE) != FALSE) {}

    ~InputAttachment() {
        if (attached_) {
            AttachThreadInput(GetCurrentThreadId(), target_, FALSE);
        }
    }

    bool attached() const { return attached_; }

private:
    DWORD target_;
    bool attached_;
};

class DropSource final : public Microsoft::WRL::RuntimeClass<
    Microsoft::WRL::RuntimeClassFlags<Microsoft::WRL::ClassicCom>, IDropSource> {
public:
    HRESULT STDMETHODCALLTYPE QueryContinueDrag(BOOL escape, DWORD) override {
        if (escape || buttonHeld(VK_ESCAPE)) {
            return DRAGDROP_S_CANCEL;
        }
        return buttonHeld(VK_LBUTTON) ? S_OK : DRAGDROP_S_DROP;
    }

    HRESULT STDMETHODCALLTYPE GiveFeedback(DWORD) override { return DRAGDROP_S_USEDEFAULTCURSORS; }
};

class ReleaseWatch {
public:
    explicit ReleaseWatch(HANDLE stop) : stop_(stop), worker_([this] { watch(); }) {}

    ~ReleaseWatch() {
        SetEvent(stop_);
        worker_.join();
    }

    void phase(const char* phase) { phase_.store(phase); }

private:
    void watch() const {
        ULONGLONG releasedAt = 0;
        while (WaitForSingleObject(stop_, 40) == WAIT_TIMEOUT) {
            if (buttonHeld(VK_LBUTTON)) {
                releasedAt = 0;
                continue;
            }
            const ULONGLONG now = GetTickCount64();
            if (!releasedAt) {
                releasedAt = now;
            } else if (now - releasedAt > 4000) {
                // OLE can block inside another application's Drop call. End only this disposable
                // source process if its modal loop stays stuck after the physical button was released.
                trace(phase_.load(), HRESULT_FROM_WIN32(ERROR_TIMEOUT), DROPEFFECT_NONE);
                TerminateProcess(GetCurrentProcess(), platformError);
                return;
            }
        }
    }

    HANDLE stop_;
    std::atomic<const char*> phase_{"input-timeout"};
    std::thread worker_;
};

HWND makeSourceWindow() {
    const HINSTANCE instance = GetModuleHandleW(nullptr);
    WNDCLASSW windowClass{};
    windowClass.hInstance = instance;
    windowClass.lpfnWndProc = DefWindowProcW;
    windowClass.lpszClassName = sourceClass;
    if (!RegisterClassW(&windowClass)) {
        return nullptr;
    }
    POINT origin{};
    if (!GetCursorPos(&origin)) {
        return nullptr;
    }
    const HWND window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_LAYERED, sourceClass, L"",
        WS_POPUP, origin.x + 2, origin.y + 2, 1, 1, nullptr, nullptr, instance, nullptr);
    if (window && !SetLayeredWindowAttributes(window, 0, 1, LWA_ALPHA)) {
        const DWORD error = GetLastError();
        DestroyWindow(window);
        SetLastError(error);
        return nullptr;
    }
    return window;
}

bool acquireInput(HWND window, const WindowIdentity& foreground, const InputAttachment& attachment,
                  const std::vector<PROCESSENTRY32W>& processes, DWORD host) {
    if (!attachment.attached() || GetForegroundWindow() != foreground.window || !foreground.stillExists()) {
        return false;
    }
    const WindowIdentity capture(GetCapture());
    if (capture.window && (!belongsToHost(processes, host, capture) || !ReleaseCapture())) {
        return false;
    }
    if (!buttonHeld(VK_LBUTTON) || GetForegroundWindow() != foreground.window) {
        return false;
    }
    ShowWindow(window, SW_SHOWNOACTIVATE);
    if (GetForegroundWindow() != foreground.window || !foreground.stillExists()) {
        return false;
    }
    SetForegroundWindow(window);
    SetFocus(window);
    if (GetForegroundWindow() != window || GetFocus() != window) {
        return false;
    }
    return true;
}

int performDrag(HWND window, IDataObject* data, ReleaseWatch& watch, const WindowIdentity& foreground,
                const std::vector<PROCESSENTRY32W>& processes, DWORD host) {
    // OLE needs the input queue that received the original CEF press until it processes the release.
    InputAttachment attachment(foreground.thread);
    if (!acquireInput(window, foreground, attachment, processes, host)) {
        const bool stillHeld = buttonHeld(VK_LBUTTON);
        trace("source-activation", stillHeld ? E_ACCESSDENIED : DRAGDROP_S_CANCEL, DROPEFFECT_NONE, window);
        return stillHeld ? platformError : noDrop;
    }
    if (!buttonHeld(VK_LBUTTON)) {
        trace("button-released-during-activation", DRAGDROP_S_CANCEL, DROPEFFECT_NONE, window);
        return noDrop;
    }
    SetCapture(window);
    if (GetCapture() != window || GetForegroundWindow() != window) {
        trace("source-capture", E_ACCESSDENIED, DROPEFFECT_NONE, window);
        return platformError;
    }

    const auto source = Microsoft::WRL::Make<DropSource>();
    if (!source) {
        trace("drop-source", E_OUTOFMEMORY, DROPEFFECT_NONE, window);
        return platformError;
    }
    DWORD effect = DROPEFFECT_NONE;
    watch.phase("ole-release-timeout");
    trace("ole-enter", S_OK, effect, window);
    const HRESULT result = DoDragDrop(data, source.Get(), DROPEFFECT_COPY, &effect);
    trace("ole-return", result, effect, window);
    if (FAILED(result)) {
        return platformError;
    }
    return result == DRAGDROP_S_DROP && (effect & DROPEFFECT_COPY) ? 0 : noDrop;
}

int runNativeDrag(IDataObject* data) {
    if (!buttonHeld(VK_LBUTTON)) {
        trace("button-already-released", DRAGDROP_S_CANCEL, DROPEFFECT_NONE);
        return noDrop;
    }
    const auto processes = readProcessTree();
    const DWORD self = GetCurrentProcessId();
    const auto own = std::find_if(processes.begin(), processes.end(),
        [self](const PROCESSENTRY32W& entry) { return entry.th32ProcessID == self; });
    const DWORD host = own == processes.end() ? 0 :
        afterEffectsHost(processes, own->th32ParentProcessID, processCreated(self), true);
    const WindowIdentity foreground(GetForegroundWindow());
    if (!host || !belongsToHost(processes, host, foreground)) {
        trace("foreign-foreground", E_ACCESSDENIED, DROPEFFECT_NONE, foreground.window);
        return platformError;
    }
    const HWND window = makeSourceWindow();
    if (!window) {
        trace("source-window", HRESULT_FROM_WIN32(GetLastError()), DROPEFFECT_NONE);
        return platformError;
    }

    const HANDLE stop = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stop) {
        trace("release-monitor", HRESULT_FROM_WIN32(GetLastError()), DROPEFFECT_NONE, window);
        DestroyWindow(window);
        return platformError;
    }
    int status = platformError;
    {
        ReleaseWatch watch(stop);
        status = performDrag(window, data, watch, foreground, processes, host);
        watch.phase("cleanup-timeout");
        if (GetCapture() == window) {
            ReleaseCapture();
        }
        if (GetForegroundWindow() == window && foreground.stillExists()) {
            SetForegroundWindow(foreground.window);
        }
        DestroyWindow(window);
    }
    CloseHandle(stop);
    return status;
}

int dragFile(const wchar_t* path, bool inspect) {
    const DWORD attributes = GetFileAttributesW(path);
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY)) {
        std::fputs("Expected an existing file.\n", stderr);
        return invalidInput;
    }

    PIDLIST_ABSOLUTE id = ILCreateFromPathW(path);
    if (!id) {
        return reportError("ILCreateFromPathW", E_FAIL);
    }
    PCIDLIST_ABSOLUTE ids[] = {id};
    ComPtr<IShellItemArray> items;
    HRESULT result = SHCreateShellItemArrayFromIDLists(1, ids, &items);
    ILFree(id);
    if (FAILED(result)) {
        return reportError("SHCreateShellItemArrayFromIDLists", result);
    }

    ComPtr<IDataObject> data;
    result = items->BindToHandler(nullptr, BHID_DataObject, IID_PPV_ARGS(&data));
    if (FAILED(result)) {
        return reportError("IShellItemArray::BindToHandler", result);
    }

    FORMATETC format{CF_HDROP, nullptr, DVASPECT_CONTENT, -1, TYMED_HGLOBAL};
    result = data->QueryGetData(&format);
    if (inspect) {
        std::printf("{\"shellHdrop\":%s,\"hresult\":\"0x%08lx\"}\n",
                    result == S_OK ? "true" : "false", static_cast<unsigned long>(result));
    }
    if (result != S_OK) {
        return reportError("IDataObject::QueryGetData(CF_HDROP)", result);
    }
    if (inspect) {
        return 0;
    }

    return runNativeDrag(data.Get());
}

HRESULT writeThumbnailPng(HBITMAP thumbnail, const wchar_t* output) {
    ComPtr<IWICImagingFactory> factory;
    HRESULT result = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
    if (FAILED(result)) return result;
    ComPtr<IWICBitmap> bitmap;
    result = factory->CreateBitmapFromHBITMAP(thumbnail, nullptr, WICBitmapIgnoreAlpha, &bitmap);
    if (FAILED(result)) return result;
    ComPtr<IWICStream> stream;
    result = factory->CreateStream(&stream);
    if (FAILED(result)) return result;
    result = stream->InitializeFromFilename(output, GENERIC_WRITE);
    if (FAILED(result)) return result;
    ComPtr<IWICBitmapEncoder> encoder;
    result = factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder);
    if (FAILED(result)) return result;
    result = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
    if (FAILED(result)) return result;
    ComPtr<IWICBitmapFrameEncode> frame;
    result = encoder->CreateNewFrame(&frame, nullptr);
    if (FAILED(result)) return result;
    result = frame->Initialize(nullptr);
    if (FAILED(result)) return result;
    result = frame->WriteSource(bitmap.Get(), nullptr);
    if (FAILED(result)) return result;
    result = frame->Commit();
    if (FAILED(result)) return result;
    return encoder->Commit();
}

int thumbnailFile(const wchar_t* input, const wchar_t* output) {
    ComPtr<IShellItemImageFactory> item;
    HRESULT result = SHCreateItemFromParsingName(input, nullptr, IID_PPV_ARGS(&item));
    if (FAILED(result)) return reportError("SHCreateItemFromParsingName", result);

    HBITMAP thumbnail = nullptr;
    result = item->GetImage({192, 128}, SIIGBF_THUMBNAILONLY, &thumbnail);
    if (FAILED(result)) return reportError("IShellItemImageFactory::GetImage", result);
    result = writeThumbnailPng(thumbnail, output);
    DeleteObject(thumbnail);
    return FAILED(result) ? reportError("Windows Imaging Component", result) : 0;
}

}  // namespace

int wmain(int argc, wchar_t** argv) {
    const bool thumbnail = argc == 4 && std::wcscmp(argv[1], L"--thumbnail") == 0 &&
        isAbsolutePath(argv[2]) && isAbsolutePath(argv[3]);
    const bool drag = argc == 3 && (std::wcscmp(argv[1], L"--drag") == 0 || std::wcscmp(argv[1], L"--inspect") == 0) &&
        isAbsolutePath(argv[2]);
    if (!thumbnail && !drag) {
        std::fputs("Usage: AeLocalizerDragFile --drag|--inspect <absolute file path>\n"
                   "       AeLocalizerDragFile --thumbnail <absolute file path> <absolute PNG path>\n", stderr);
        return invalidInput;
    }

    const HRESULT result = OleInitialize(nullptr);
    if (FAILED(result)) {
        return reportError("OleInitialize", result);
    }

    const int status = thumbnail ? thumbnailFile(argv[2], argv[3]) : dragFile(argv[2], std::wcscmp(argv[1], L"--inspect") == 0);
    OleUninitialize();
    return status;
}
