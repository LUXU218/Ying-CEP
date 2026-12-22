"""Native workbench services selected alongside the explicit Rust backend."""


def selected():
    from .guardruntime import rust_guard_selected

    if rust_guard_selected():
        from . import _rust_core

        return _rust_core
    return None
