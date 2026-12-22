/* 宿主身份辅助库:在 AE 进程内返回 {pid, creationTime, image},供 jsx 校验请求确实落在目标 AE。
   移植自 After-Effects-Plugin-Localizer(MIT License,Copyright (c) 2026 verse)。 */
/* ExtendScript identity and Windows script relay support. */
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
typedef struct {union {long integer;double number;char *string;void *object;} data;long type,filler;} TaggedData;
#define API __declspec(dllexport)

static const wchar_t relay_deadline[] = L"AeLocalizer.ScriptRelay.RestoreUntil";

static LRESULT CALLBACK preserve_window(int code, WPARAM window, LPARAM details) {
    if (code == HCBT_MINMAX && (InSendMessageEx(NULL) & ISMEX_SEND)) {
        HWND hwnd = (HWND)window;
        UINT command = LOWORD(details);
        ULONGLONG expires = (ULONG_PTR)GetPropW(hwnd, relay_deadline);
        /* The command-line relay asks the editor to restore before executing the script.
           A restore from the editor's own system menu does not arrive in a sent message. */
        if (expires > GetTickCount64() && !IsIconic(hwnd)
                && (command == SW_RESTORE || command == SW_SHOWNORMAL))
            return 1;
    }
    return CallNextHookEx(NULL, code, window, details);
}

API HHOOK begin_window_guard(HWND hwnd, DWORD pid, DWORD duration_ms) {
    DWORD owner = 0;
    DWORD thread = GetWindowThreadProcessId(hwnd, &owner);
    wchar_t class_name[64];
    static const wchar_t editor_prefix[] = L"AE_CApplication_";
    if (!thread || owner != pid || !IsWindowVisible(hwnd)
            || !GetClassNameW(hwnd, class_name, ARRAYSIZE(class_name))
            || wcsncmp(class_name, editor_prefix, ARRAYSIZE(editor_prefix) - 1) != 0) {
        SetLastError(ERROR_INVALID_WINDOW_HANDLE);
        return NULL;
    }
    ULONGLONG now = GetTickCount64();
    if ((ULONG_PTR)GetPropW(hwnd, relay_deadline) > now) {
        SetLastError(ERROR_BUSY);
        return NULL;
    }
    HMODULE module;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS
                             | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            (LPCWSTR)preserve_window, &module))
        return NULL;
    if (!SetPropW(hwnd, relay_deadline, (HANDLE)(ULONG_PTR)(now + duration_ms)))
        return NULL;
    HHOOK hook = SetWindowsHookExW(WH_CBT, preserve_window, module, thread);
    if (!hook) {
        DWORD error = GetLastError();
        RemovePropW(hwnd, relay_deadline);
        SetLastError(error);
    }
    return hook;
}

API void end_window_guard(HWND hwnd, DWORD pid, HHOOK hook) {
    DWORD owner = 0;
    GetWindowThreadProcessId(hwnd, &owner);
    if (owner == pid) RemovePropW(hwnd, relay_deadline);
    UnhookWindowsHookEx(hook);
}

API long ESGetVersion(void){return 1;}
API char *ESInitialize(TaggedData *a,long n){(void)a;(void)n;return "identity,watchReport";}
API void ESTerminate(void){}
API void ESFreeMem(void *p){free(p);}
API long identity(TaggedData *a,long n,TaggedData *out){
    (void)a;(void)n;wchar_t path[32768];FILETIME c,e,k,u;
    DWORD length=GetModuleFileNameW(NULL,path,32768);
    if(!length||length>=32768||!GetProcessTimes(GetCurrentProcess(),&c,&e,&k,&u))return 32;
    char *json=malloc(200000);if(!json)return 32;
    int pos=sprintf(json,"{\"pid\":%lu,\"creationTime\":\"%08lx%08lx\",\"image\":\"",GetCurrentProcessId(),c.dwHighDateTime,c.dwLowDateTime);
    for(int i=0;path[i];i++)pos+=sprintf(json+pos,"\\u%04x",(unsigned)path[i]);
    sprintf(json+pos,"\"}");out->type=4;out->data.string=json;return 0;
}

/* The ExtendScript File writer can truncate but fail to flush on AE 18's
   scheduled callbacks. Publish verified, ASCII-encoded watch reports with
   normal Win32 I/O; never expose arbitrary files to the report action. */
static int digit(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

API long watchReport(TaggedData *a,long n,TaggedData *out) {
    out->type=123;
    out->data.integer=0;
    if(n!=3 || a[0].type!=4 || a[1].type!=4 || a[2].type!=4 ||
       !a[0].data.string || !a[1].data.string || !a[2].data.string) return 0;
    const char *encoded=a[0].data.string,*token=a[1].data.string,*body=a[2].data.string;
    enum { MAX_WATCH_PATH=2048, MAX_REPORT_BYTES=8*1024*1024 };
    size_t chars=strlen(encoded),bytes=strlen(body);
    if(chars%4 || chars<4 || chars/4>=MAX_WATCH_PATH-16 || strlen(token)!=32 ||
       bytes<43 || bytes>MAX_REPORT_BYTES) return 0;
    wchar_t path[MAX_WATCH_PATH];
    for(size_t i=0;i<chars;i+=4) {
        unsigned value=0;
        for(size_t j=0;j<4;j++) {
            int d=digit(encoded[i+j]);
            if(d<0) return 0;
            value=(value<<4)|(unsigned)d;
        }
        if(!value) return 0;
        path[i/4]=(wchar_t)value;
    }
    path[chars/4]=0;
    for(wchar_t *c=path;*c;c++) if(*c==L'/') *c=L'\\';
    wchar_t *leaf=wcsrchr(path,L'\\');
    if(!leaf || leaf-path<11 || wcsncmp(leaf-11,L"\\auto-watch",11) ||
       wcslen(leaf+1)!=38 || wcscmp(leaf+33,L".lease")) return 0;
    for(size_t i=0;i<32;i++) if(digit(token[i])<0 || leaf[i+1]!=token[i]) return 0;
    /* Normal drive or UNC paths only; no device namespaces or traversal. */
    int drive=path[1]==L':' && path[2]==L'\\';
    int unc=path[0]==L'\\' && path[1]==L'\\' && path[2]!=L'?' && path[2]!=L'.';
    if((!drive&&!unc) || wcsstr(path,L"\\..\\") || wcsstr(path,L"\\.\\") ||
       strncmp(body,"{\"token\":\"",10) || strncmp(body+10,token,32) ||
       body[42]!='"') return 0;
    if(GetFileAttributesW(path)==INVALID_FILE_ATTRIBUTES) return 0;
    wchar_t final[MAX_WATCH_PATH],tmp[MAX_WATCH_PATH];
    wcscpy(final,path);
    wcscpy(final+(leaf-path)+33,L".json");
    wcscpy(tmp,final);
    wcscat(tmp,L".part");
    HANDLE h=CreateFileW(tmp,GENERIC_WRITE,0,NULL,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,NULL);
    if(h==INVALID_HANDLE_VALUE) return 0;
    DWORD written=0;
    BOOL ok=WriteFile(h,body,(DWORD)bytes,&written,NULL);
    CloseHandle(h);
    if(ok && written==bytes && GetFileAttributesW(path)!=INVALID_FILE_ATTRIBUTES &&
       MoveFileExW(tmp,final,MOVEFILE_REPLACE_EXISTING)) {
        out->data.integer=1;
    } else DeleteFileW(tmp);
    return 0;
}
