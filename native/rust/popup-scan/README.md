# aelocalizer-popup-scan (P2.4-E3.7a)

Read-only scanner for AE `TDB_DynamicEnglishDisplayName` popup records. It is
an E3.7a verification tool, not a production backend.

- Opens AfterFX.exe with `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ`.
- Has no write path, no Frida, no hook, and no UI code.
- Uses the tracked `aelocalizer-guard-profile` crate for the popup/parade
  vtable derivation and its own minimal Win32 reader.
- Loads only the `adapter_profiles.json` fields needed for the verified build,
  selected by the exact FLT.dll SHA-256.

Usage:

```powershell
cargo run --release -- --pid 34980 `
  --data-root E:\path\to\profile-dir `
  --out E:\path\to\records.json
```

The output contains `address`, `guid`, `parent`, `pointer`, `raw`, `original`,
`capacity`, `text`, `effectMatchName`, `matchName`, and read-only diagnostics.
The E3.7d reusable discovery API is exposed as `Catalog`/`ReadOnlyMemory`
and `DiscoveryState`/`DiscoveryOptions`. `Catalog::popup_ownership_rows`
covers the Python `rows(popup_ownership=True)` subset. The high-level
`discover(pid, data_root, &mut state, &options)` entry point revalidates the
target, advances the private-region cursor within a deadline/cancel budget,
and resolves visible-stream priorities. It remains strictly read-only and has
no write API.

The live test is opt-in:

```powershell
$env:AELOC_AE_PID='34980'
$env:AELOC_DATA_ROOT='E:\path\to\profile-dir'
$env:AELOC_E37A_PY_JSON='E:\path\to\python-records.json' # optional
cargo test --release --test live_scan -- --nocapture
```

Keep local host captures and Python/Rust comparisons outside the source tree.
