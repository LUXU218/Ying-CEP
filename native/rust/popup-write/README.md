# popup-write (P2.4-E3.7b verification tool)

Controlled single-record write/restore for AE `TDB_DynamicEnglishDisplayName`
popup definitions. This is not the production language backend and does not
install hooks.

## Scope

- Selects exactly one record from the E3.7a scanner by absolute address.
- Revalidates vtable, GUID, parent, `+0x70` pointer, private committed
  `PAGE_READWRITE` page and capacity immediately before writing.
- Translates with the formal `extra_overrides.json` semantics and system
  `mbcs` (ACP 936); a Python-generated plan must match byte-for-byte.
- Refuses if the target plus NUL does not fit capacity. No truncation or buffer
  growth.
- Saves the full original capacity buffer, raw string, length, identity and
  hashes before writing. `off` writes the original bytes back and verifies the
  whole capacity buffer.
- On write/readback error after arming, attempts an immediate safe restore and
  records the failure reason. If the target is not the expected current value,
  `off` fails closed without writing.

## Commands

```text
aelocalizer-popup-write check --pid <AE_PID> --data-root <profile-dir> \
  --dict <engine_dict> --address <0xADDR> [--plan plan.json] [--out report.json]

aelocalizer-popup-write on  ... --state <state.json>
aelocalizer-popup-write off ... --state <state.json>
aelocalizer-popup-write cycle ... --state <state.json> --cycles 3
```

`--effect` defaults to `CC Light Burst 2.5`; `--parameter` defaults to
`CC Light Burst 2.5-0004`. `--expect-text` should be
`Straight|Fade|Center` for this test.

## Tests

```powershell
cargo test
cargo test --release
cargo clippy --all-targets -- -D warnings
```

Live After Effects validation requires a separate, isolated test project.
