"""Disposable host used only by the P2.4-E2 production JS load test.

Maps the installed AE DLLs without running their DllMain, then advertises the
PID. It is not After Effects and this test is never reported as AE acceptance.
"""
import ctypes
import os
import sys
import time

support = sys.argv[1]
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.LoadLibraryExW.argtypes = [ctypes.c_wchar_p, ctypes.c_void_p, ctypes.c_uint32]
kernel32.LoadLibraryExW.restype = ctypes.c_void_p
DONT_RESOLVE_DLL_REFERENCES = 0x1
for name in ("dvaui.dll", "TDB.dll", "flt.dll", "AfterFXLib.dll"):
    path = os.path.join(support, name)
    handle = kernel32.LoadLibraryExW(path, None, DONT_RESOLVE_DLL_REFERENCES)
    if not handle:
        print("FAILED", name, ctypes.get_last_error(), flush=True)
        sys.exit(3)
print("READY", os.getpid(), flush=True)
time.sleep(120)
