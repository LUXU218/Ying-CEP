# popup-fault (P2.4-E3.7b-F verification tool)

Isolated fault-injection harness for the E3.7b popup write/restore state
machine. It runs the real `apply_target_with_backend` and
`restore_with_backend` code against a 21-byte test buffer and a scripted
`MemoryBackend`; it never opens or writes After Effects.

## Covered fault cases

- normal write and restore;
- failure before any bytes are written;
- partial write followed by failure;
- unknown/timeout result, including one where the full target was written;
- restore failure after a partial target write;
- off restore failure followed by retry;
- automatic restore failure followed by explicit off retry;
- off unknown restore followed by retry;
- `complete` result with corrupted readback.

## Run

```powershell
cargo run -- --work ..\..\p3.7b-f\fault-work-final-debug --out ..\..\p3.7b-f\evidence\fault-report-debug.json
cargo run --release -- --work ..\..\p3.7b-f\fault-work-final-release --out ..\..\p3.7b-f\evidence\fault-report-release.json
cargo test
cargo test --release
```

The report includes per-scenario state phase, final buffer SHA-256, write
attempts and explicit pass/fail checks. The harness never attaches to or
writes After Effects. Validate the target build separately in After Effects.
