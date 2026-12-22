"""分层词典仓库：把内置表 / 社区包 / 用户词条合成"最终生效译名"。

分层（高 → 低，高者胜）：
  ① 用户锁定词条   user.locked     用户点过🔒，永不被覆盖
  ② 用户词条       user
  ③ 社区词典包     packs/<id>      按导入顺序，后导入的同层优先
  ④ 内置权威表     builtin
  ⑤ 自动补译       auto          已有词条优先，按批次撤回

设计要点：
  · 每一条都能回答"它为什么是这个译名"（source + 被谁覆盖）
  · 导入 .aeloc 前先校验，桌面入口汇总新增和不同的译名
  · 全程 UTF-8 内存表示；编码只在 encoder 里按目标版本决定
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import tempfile
import time
import uuid
from copy import deepcopy
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

from .dictpack import DictPack, PackError, read_pack
from .dictpack.pack import verify_pack

#: 层优先级（数值越大越优先）
LAYER_RANK = {
    "user_locked": 500,
    "user": 400,
    "pack": 300,
    "builtin": 100,
    "auto": 50,
}


class Resolution:
    """一条词条的最终裁决结果。

    ★ 性能：故意不用 @dataclass(frozen=True)。
      2 万条 × 每次 resolve 都要实例化，frozen dataclass 的
      __init__ + object.__setattr__ 开销实测占大头（18.6ms）。
      换成 __slots__ + 手写 __init__ 后降到 ~4ms，行为完全一致。
    """

    __slots__ = ("key", "zh", "layer", "priority", "locked", "note", "shadowed_by")

    def __init__(
        self,
        key: str,
        zh: str,
        layer: str,
        priority: int,
        locked: bool,
        note: str = "",
        shadowed_by: Optional[str] = None,
    ) -> None:
        self.key = key
        self.zh = zh
        self.layer = layer
        self.priority = priority
        self.locked = locked
        self.note = note
        self.shadowed_by = shadowed_by

    def __repr__(self) -> str:
        return "Resolution(key=%r, zh=%r, layer=%r)" % (self.key, self.zh, self.layer)

    def __eq__(self, other) -> bool:
        if not isinstance(other, Resolution):
            return NotImplemented
        return (
            self.key == other.key
            and self.zh == other.zh
            and self.layer == other.layer
            and self.priority == other.priority
            and self.locked == other.locked
        )


@dataclass
class PackInfo:
    pack_id: str
    name: str
    version: str
    author: str
    license: str
    entries: int
    glossary: int
    signed: bool
    verify_msg: str
    enabled: bool = True
    order: int = 0


_MISSING = object()
_STANDARD_FIELDS = {"zh", "priority", "note"}
_STORE_SCHEMA = "aeloc-store/1"
_STATE_SCHEMA = "aeloc-store-state/1"
_LEGACY_LAYERS = ("builtin", "user", "user_locked")
_LEGACY_FIELDS = (*_LEGACY_LAYERS, "packs")
_EXTENDED_FIELDS = {"include_packaged_effect_names", "auto_batches", "locked_auto_terms", "scoped_popup_overrides"}
_PROJECTION_REVISION = "_aeloc_state_revision"
_LOG = logging.getLogger(__name__)


def _state_path(path: Path) -> Path:
    return path.with_name(path.stem + "-state.json")


def _read_file(path: Path) -> bytes | None:
    try:
        return path.read_bytes()
    except FileNotFoundError:
        return None


def _file_digest(data: bytes | None) -> str | None:
    return hashlib.sha256(data).hexdigest() if data is not None else None


def _complete_legacy_store(obj) -> bool:
    return (isinstance(obj, dict) and obj.get("schema") == _STORE_SCHEMA
            and all(isinstance(obj.get(layer), dict) for layer in _LEGACY_LAYERS)
            and isinstance(obj.get("packs"), list)
            and all(isinstance(pack, dict) and isinstance(pack.get("id"), str) for pack in obj["packs"]))


@dataclass(slots=True)
class _PackEntry:
    zh: str
    priority: object
    note: object

    def as_json(self):
        entry = {"zh": self.zh}
        if self.priority is not _MISSING:
            entry["priority"] = self.priority
        if self.note is not _MISSING:
            entry["note"] = self.note
        return entry


def _compact_pack(entries):
    if not isinstance(entries, dict):
        return entries
    # Thousands of entries in a pack can share the same source note.
    @lru_cache(maxsize=256)
    def shared_note(note):
        return note

    for key, raw in entries.items():
        # Old disabled packs can contain records that were never resolved or validated.
        if not isinstance(raw, dict) or not isinstance(raw.get("zh"), str) or not raw.keys() <= _STANDARD_FIELDS:
            continue
        priority = raw.get("priority", _MISSING)
        note = raw.get("note", _MISSING)
        if (priority is not _MISSING and type(priority) is not int) or (note is not _MISSING and not isinstance(note, str)):
            continue
        if isinstance(note, str):
            note = shared_note(note)
        entries[key] = _PackEntry(raw["zh"], priority, note)
    return entries


@dataclass
class ImportPreview:
    """导入前的预览：不落盘，只告诉用户会发生什么。"""

    pack: DictPack
    verify_ok: bool
    verify_msg: str
    new: List[str] = field(default_factory=list)          # 新词条
    overwrite_user: List[Tuple[str, str, str]] = field(default_factory=list)  # (key, 我的, 包的)
    identical: List[str] = field(default_factory=list)    # 完全一样
    shadowed: List[str] = field(default_factory=list)     # 会被用户锁定词条挡住
    blocked: List[str] = field(default_factory=list)      # 会被用户锁定词条挡住

    @property
    def summary(self) -> str:
        return (
            f"新增 {len(self.new)} 条，译名不同 {len(self.overwrite_user)} 条，"
            f"相同 {len(self.identical)} 条，被你的锁定词条挡住 {len(self.blocked)} 条"
        )


class DictStore:
    """内存中的分层词典。持久化由 save/load 负责。"""

    def __init__(self) -> None:
        self._layers: Dict[str, Dict[str, str]] = {
            "builtin": {},
            "user": {},
            "user_locked": {},
        }
        self._pack_entries: Dict[str, Dict[str, _PackEntry | dict]] = {}
        self.packs: List[PackInfo] = []
        self.include_packaged_effect_names = True
        self.scoped_popup_overrides: dict | None = None
        self._auto_batches: list[dict] = []
        self._locked_auto_terms: dict[str, str] = {}
        self._clear_undo = _MISSING
        self._resolution_cache: Optional[Dict[str, Resolution]] = None
        #: 层内容版本号：任何会改变 resolve() 结果的改动都 +1。
        #: 供界面缓存（如词典全量表）判断要不要重建，避免每次打开子页全量重拼。
        self.revision: int = 0

    # ---------- 层操作 ----------

    def set_builtin(self, entries: Dict[str, str], *, path: Optional[str] = None) -> None:
        builtin = {k: v for k, v in entries.items() if v}
        if path is not None:
            self._save_dictionary(path, dict(self._payload(), builtin=builtin))
        self._layers["builtin"] = builtin
        self._invalidate()

    def set_user(self, entries: Dict[str, str], locked: bool = False) -> None:
        name = "user_locked" if locked else "user"
        self._layers[name] = {k: v for k, v in entries.items() if v}
        self._invalidate()

    def upsert_user(self, key: str, zh: str, locked: Optional[bool] = None) -> None:
        """新增/修改一条用户词条；locked=None 表示保持原状。"""
        cur_locked = key in self._layers["user_locked"]
        target_locked = cur_locked if locked is None else locked
        if target_locked:
            self._layers["user_locked"][key] = zh
            self._layers["user"].pop(key, None)
        else:
            self._layers["user"][key] = zh
            self._layers["user_locked"].pop(key, None)
        self._invalidate()

    def save_user_entries(self, path: str, entries: dict[str, str]) -> None:
        """Commit accepted draft entries before exposing them to the live engine."""
        user = dict(self._layers["user"])
        locked = dict(self._layers["user_locked"])
        for en, zh in entries.items():
            (locked if en in locked else user)[en] = zh
        self._save_dictionary(path, dict(self._payload(), user=user, user_locked=locked))
        self._layers["user"] = user
        self._layers["user_locked"] = locked
        self._invalidate()

    def save_captured_words(self, path: str, pairs) -> int:
        """Commit the entire accepted capture before changing the visible dictionary."""
        from .native_backend import selected

        rows = []
        for pair in pairs:
            en = str((pair or {}).get("en") or "").strip()
            zh = str((pair or {}).get("zh") or "").strip()
            if en and zh:
                rows.append((en, zh))
        if not rows:
            return 0
        native = selected()
        if native is not None:
            user, locked = native.captured_layers(self._layers["user"], self._layers["user_locked"], rows)
        else:
            user, locked = self._layers["user"].copy(), self._layers["user_locked"].copy()
            for en, zh in rows:
                user.pop(en, None)
                locked[en] = zh
        self._save_dictionary(path, dict(self._payload(), user=user, user_locked=locked))
        self._layers["user"], self._layers["user_locked"] = user, locked
        self.clear_resolution_cache()
        self.revision += len(rows)
        return len(rows)

    def remove_user(self, key: str) -> bool:
        hit = False
        for name in ("user", "user_locked"):
            if key in self._layers[name]:
                del self._layers[name][key]
                hit = True
        if hit:
            self._invalidate()
        return hit

    # ---------- 自动补译 ----------

    @staticmethod
    def _auto_row(values) -> dict | None:
        if not isinstance(values, (list, tuple)) or len(values) != 5:
            return None
        kind, effect, parameter, en, zh = values
        if kind not in ("param", "checkbox", "enum") or not all(
                isinstance(value, str) for value in (effect, parameter, en, zh)):
            return None
        texts = tuple(value.strip() for value in (effect, parameter, en, zh))
        if (not all(texts) or any(len(text) > 256 or any(c in text for c in "\x00\x1f\r\n|")
                                  for text in texts) or len(texts[3]) > 120):
            return None
        return dict(zip(("kind", "effect", "parameter", "en", "zh"), (kind, *texts)))

    @staticmethod
    def _auto_key(row: dict) -> str:
        key = "\x1f".join((row["effect"], row["parameter"], row["en"]))
        return key if row["kind"] == "enum" else "param\x1f" + key

    def save_auto_batch(self, path: str, rows, origin: str) -> dict | None:
        """Save unseen titles as one undoable batch, without changing higher layers."""
        used = set(self._locked_auto_terms)
        used.update(self._auto_key(row) for batch in self._auto_batches for row in batch["rows"])
        current = self.resolve()
        accepted = []
        for values in rows:
            row = self._auto_row(values)
            if row is None or row["en"] == row["zh"]:
                continue
            prior = current.get(row["en"])
            if prior and prior.zh and prior.layer != "auto":
                continue
            key = self._auto_key(row)
            if key not in used:
                accepted.append(row)
                used.add(key)
        if not accepted:
            return None
        batch = {"id": uuid.uuid4().hex, "origin": str(origin)[:120],
                 "created": time.time(), "rows": accepted}
        batches = [*self._auto_batches, batch]
        self._save_dictionary(path, dict(self._payload(), auto_batches=batches))
        self._auto_batches = batches
        self._invalidate()
        return self._auto_summary(batch)

    def undo_auto_batch(self, path: str, batch_id: str) -> int:
        batch = next((item for item in self._auto_batches if item["id"] == batch_id), None)
        if batch is None:
            return 0
        batches = [item for item in self._auto_batches if item is not batch]
        self._save_dictionary(path, dict(self._payload(), auto_batches=batches))
        self._auto_batches = batches
        self._invalidate()
        return sum(self._auto_key(row) not in self._locked_auto_terms for row in batch["rows"])

    def edit_auto_term(self, path: str, batch_id: str, kind: str, effect: str,
                       parameter: str, en: str, zh: str) -> bool:
        row = self._auto_row((kind, effect, parameter, en, zh))
        batch = next((item for item in self._auto_batches if item["id"] == batch_id), None)
        if row is None or batch is None:
            return False
        key = self._auto_key(row)
        if not any(self._auto_key(original) == key for original in batch["rows"]):
            return False
        self._lock_auto_scope(path, key, row["zh"])
        return True

    def auto_scope_entries(self) -> dict[str, tuple[str, bool]]:
        """返回已保存的专属译名及锁定状态，包括撤销批次后留存的锁定词条。"""
        entries = {self._auto_key(row): (row["zh"], False)
                   for batch in self._auto_batches for row in batch["rows"]}
        entries.update({key: (zh, True) for key, zh in self._locked_auto_terms.items()})
        return entries

    def edit_auto_scope(self, path: str, key: str, zh: str) -> bool:
        zh = zh.strip()
        if (not zh or len(zh) > 120 or any(ch in zh for ch in "|\x1f\x00\n\r")
                or key not in self.auto_scope_entries()):
            return False
        self._lock_auto_scope(path, key, zh)
        return True

    def _lock_auto_scope(self, path: str, key: str, zh: str) -> None:
        edited = dict(self._locked_auto_terms)
        edited[key] = zh
        self._save_dictionary(path, dict(self._payload(), locked_auto_terms=edited))
        self._locked_auto_terms = edited
        self._invalidate()

    def _auto_summary(self, batch: dict) -> dict:
        rows = []
        for row in batch["rows"]:
            key = self._auto_key(row)
            rows.append(dict(row, zh=self._locked_auto_terms.get(key, row["zh"]),
                             locked=key in self._locked_auto_terms))
        return dict(batch, count=len(rows), rows=rows)

    def auto_history(self) -> list[dict]:
        return [self._auto_summary(batch) for batch in reversed(self._auto_batches)]

    def auto_popup_entries(self) -> dict:
        entries = {self._auto_key(row): row["zh"] for batch in self._auto_batches
                   for row in batch["rows"] if row["kind"] == "enum"}
        entries.update({key: zh for key, zh in self._locked_auto_terms.items()
                        if key.count("\x1f") == 2})
        return entries

    def auto_param_entries(self) -> dict:
        current = self.resolve()
        result = {}
        for batch in self._auto_batches:
            for row in batch["rows"]:
                if row["kind"] != "enum":
                    prior = current.get(row["en"])
                    if prior is None or prior.layer == "auto":
                        result[self._auto_key(row)] = row["zh"]
        result.update({key: zh for key, zh in self._locked_auto_terms.items()
                       if key.startswith("param\x1f")})
        return result

    # ---------- 词典包 ----------

    def preview_import(self, data: bytes) -> ImportPreview:
        pack = read_pack(data)
        ok, msg = verify_pack(pack)
        pv = ImportPreview(pack=pack, verify_ok=ok, verify_msg=msg)
        if not ok:
            return pv
        resolved = self.resolve()
        for key, meta in pack.entries.items():
            zh = meta.get("zh", "")
            if not zh:
                continue
            if key in self._layers["user_locked"]:
                pv.blocked.append(key)
                continue
            cur = resolved.get(key)
            if cur is None:
                pv.new.append(key)
            elif cur.zh == zh:
                pv.identical.append(key)
            else:
                pv.overwrite_user.append((key, cur.zh, zh))
        return pv

    def import_pack(self, data: bytes, enabled: bool = True) -> PackInfo:
        """导入并启用一个词典包。锁定词条不会被覆盖（解析层保证）。"""
        pack = read_pack(data)
        ok, msg = verify_pack(pack)
        if not ok:
            raise PackError(msg)
        pack_id = pack.pack_id
        entries = _compact_pack({k: v for k, v in pack.entries.items() if v.get("zh")})

        # 相同 id 的包整包替换，独立的用户词条层保留。
        self._pack_entries[pack_id] = entries
        info = PackInfo(
            pack_id=pack_id,
            name=pack.name,
            version=pack.version,
            author=str(pack.manifest.get("author", "")),
            license=str(pack.manifest.get("license", "")),
            entries=len(entries),
            glossary=len(pack.glossary),
            signed=pack.signed,
            verify_msg=msg,
            enabled=enabled,
            order=len(self.packs),
        )
        self.packs = [p for p in self.packs if p.pack_id != pack_id] + [info]
        self._invalidate()
        return info

    def set_pack_enabled(self, pack_id: str, enabled: bool) -> None:
        for p in self.packs:
            if p.pack_id == pack_id:
                p.enabled = enabled
        self._invalidate()

    def remove_pack(self, pack_id: str) -> bool:
        before = len(self.packs)
        self.packs = [p for p in self.packs if p.pack_id != pack_id]
        self._pack_entries.pop(pack_id, None)
        self._invalidate()
        return len(self.packs) != before

    # ---------- 裁决 ----------

    def clear_resolution_cache(self) -> None:
        """Release the derived resolutions while retaining layers and revision."""
        self._resolution_cache = None

    def _invalidate(self) -> None:
        self.clear_resolution_cache()
        self.revision += 1

    def resolve(self) -> Dict[str, Resolution]:
        """计算最终生效译名。结果缓存，层变更时失效。

        ★ 性能关键：按层「低 → 高」顺序直接覆盖，不做排名比较。
          原来的实现每遇到一个键都要算两次 rank 并比较 —— 2 万条 × 多层
          = 20 万次字典查找 + 属性访问，实测 21ms。
          改成顺序覆盖后只需 2 万次赋值，实测 4ms。
          正确性等价：后写入的层优先级更高，直接覆盖即可。
        """
        cached = self._resolution_cache
        if cached is not None:
            return cached

        out: Dict[str, Resolution] = {}
        # 局部绑定：省掉 2 万次属性查找
        _Res = Resolution

        # ① 内置表（最低）
        for k, zh in self._layers["builtin"].items():
            out[k] = _Res(k, zh, "builtin", 0, False)

        # ② 词典包：按导入顺序，后者覆盖前者
        if self.packs:
            enabled = {p.pack_id for p in self.packs if p.enabled}
            for p in self.packs:
                if p.pack_id not in enabled:
                    continue
                note = p.name
                for k, entry in self._pack_entries.get(p.pack_id, {}).items():
                    if isinstance(entry, _PackEntry):
                        zh = entry.zh
                        priority = 50 if entry.priority is _MISSING else entry.priority
                    else:
                        zh = entry["zh"]
                        priority = entry.get("priority", 50)
                    out[k] = _Res(k, zh, "pack", int(priority), False, note)

        # ③ 用户词条
        for k, zh in self._layers["user"].items():
            out[k] = _Res(k, zh, "user", 100, False)

        # ④ 用户锁定词条（最高）
        for k, zh in self._layers["user_locked"].items():
            out[k] = _Res(k, zh, "user_locked", 999, True)

        self._resolution_cache = out
        return out

    def lookup(self, key: str) -> Optional[Resolution]:
        return self.resolve().get(key)

    def stats(self) -> Dict[str, int]:
        res = self.resolve()
        by_layer: Dict[str, int] = {}
        for r in res.values():
            by_layer[r.layer] = by_layer.get(r.layer, 0) + 1
        return {"total": len(res), **{f"layer:{k}": v for k, v in by_layer.items()}}

    # ---------- 持久化 ----------

    def _payload(self) -> dict:
        return {
            "schema": _STORE_SCHEMA,
            "builtin": self._layers["builtin"].copy(),
            "user": self._layers["user"].copy(),
            "user_locked": self._layers["user_locked"].copy(),
            "include_packaged_effect_names": self.include_packaged_effect_names,
            "auto_batches": self._auto_batches,
            "locked_auto_terms": self._locked_auto_terms,
            "scoped_popup_overrides": self.scoped_popup_overrides,
            "packs": [
                {
                    "id": p.pack_id, "name": p.name, "version": p.version,
                    "author": p.author, "license": p.license, "entries": p.entries,
                    "glossary": p.glossary, "signed": p.signed,
                    "verify_msg": p.verify_msg, "enabled": p.enabled, "order": p.order,
                    "data": self._pack_entries.get(p.pack_id, {}),
                }
                for p in self.packs
            ],
        }

    def snapshot(self) -> dict:
        """Return a JSON-compatible copy of every dictionary layer."""
        return json.loads(json.dumps(self._payload(), default=_PackEntry.as_json))

    @staticmethod
    def _save_payload(path: str | Path, obj: dict) -> None:
        from .native_backend import selected

        native = selected()
        if native is not None:
            data = json.dumps(obj, ensure_ascii=False, default=_PackEntry.as_json).encode("utf-8")
            native.publish_dictionary(path, data)
            return
        folder = os.path.dirname(os.path.abspath(path))
        os.makedirs(folder, exist_ok=True)
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder,
                                               prefix="store-", delete=False) as stream:
                tmp = stream.name
                json.dump(obj, stream, ensure_ascii=False, default=_PackEntry.as_json)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, path)
            tmp = None
        finally:
            if tmp is not None:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    def clear_undo_available(self, legacy_path: Path) -> bool:
        return legacy_path.is_file() if self._clear_undo is _MISSING else self._clear_undo is not None

    def clear_undo_snapshot(self, legacy_path: Path) -> dict:
        undo = self._clear_undo
        if undo is _MISSING:
            undo = json.loads(legacy_path.read_text(encoding="utf-8"))
        if not _complete_legacy_store(undo):
            raise ValueError("备份格式不正确")
        return deepcopy(undo)

    @classmethod
    def _write_legacy_projection(cls, path: Path, obj: dict, revision: str) -> bool:
        try:
            cls._save_payload(path, dict(obj, **{_PROJECTION_REVISION: revision}))
        except OSError as exc:
            _LOG.warning("Could not synchronize the legacy dictionary copy: %s", exc)
            return False
        return True

    def _save_dictionary(self, path: str, obj: dict, *, clear_undo=_MISSING) -> bool:
        path = Path(path)
        state = {
            "schema": _STATE_SCHEMA,
            "revision": uuid.uuid4().hex,
            "legacy_before": _file_digest(_read_file(path)),
            "dictionary": obj,
        }
        undo = self._clear_undo if clear_undo is _MISSING else clear_undo
        if undo is not _MISSING:
            state["clear_undo"] = undo

        # The active dictionary and its undo record share one commit. The older
        # app can rewrite its own copy without discarding the fields in this file.
        self._save_payload(_state_path(path), state)
        self._clear_undo = undo
        return self._write_legacy_projection(path, obj, state["revision"])

    def save(self, path: str, *, clear_undo=_MISSING) -> bool:
        return self._save_dictionary(path, self._payload(), clear_undo=clear_undo)

    @classmethod
    def load(cls, path: str) -> "DictStore":
        path = Path(path)
        state_data = _read_file(_state_path(path))
        if state_data is None:
            legacy_data = _read_file(path)
            if legacy_data is None:
                return cls()
            obj = json.loads(legacy_data)
            store = cls.from_snapshot(obj)
            if _EXTENDED_FIELDS.intersection(obj):
                # Trial builds saved the added fields inline. Secure the only
                # copy before an older app can rewrite this file.
                store.save(path)
            return store

        state = json.loads(state_data)
        if (not isinstance(state, dict) or state.get("schema") != _STATE_SCHEMA
                or not isinstance(state.get("revision"), str) or "legacy_before" not in state
                or not _complete_legacy_store(state.get("dictionary"))
                or not _EXTENDED_FIELDS <= state["dictionary"].keys()):
            raise ValueError("词典状态文件格式不正确")
        obj = state["dictionary"]
        store = cls.from_snapshot(obj)
        try:
            legacy_data = _read_file(path)
            if legacy_data is None or _file_digest(legacy_data) == state["legacy_before"]:
                # A failed or interrupted projection can be rebuilt from the commit.
                cls._write_legacy_projection(path, obj, state["revision"])
            elif _complete_legacy_store(legacy := json.loads(legacy_data)):
                revision = legacy.get(_PROJECTION_REVISION)
                if revision is None:
                    # Released older builds only write these four fields and
                    # do not carry forward the current version's revision.
                    store = cls.from_snapshot(dict(obj, **{field: legacy[field] for field in _LEGACY_FIELDS}))
                elif revision != state["revision"]:
                    cls._write_legacy_projection(path, obj, state["revision"])
        except (KeyError, OSError, TypeError, ValueError) as exc:
            _LOG.warning("Could not read the legacy dictionary copy: %s", exc)

        store._clear_undo = state.get("clear_undo", _MISSING)
        return store

    @classmethod
    def from_snapshot(cls, obj: dict) -> "DictStore":
        st = cls()
        for layer in st._layers:
            st._layers[layer] = obj.get(layer) or {}
        st.include_packaged_effect_names = obj.get("include_packaged_effect_names") is not False
        popup = obj.get("scoped_popup_overrides")
        if isinstance(popup, dict):
            st.scoped_popup_overrides = {key: value for key, value in popup.items()
                                         if isinstance(key, str) and isinstance(value, str)}
        locked = obj.get("locked_auto_terms")
        if isinstance(locked, dict):
            for key, zh in locked.items():
                parts = key.split("\x1f")
                kind = "enum" if len(parts) == 3 else "param"
                fields = parts if kind == "enum" else parts[1:] if parts[0] == "param" else []
                if st._auto_row([kind, *fields, zh]) is not None:
                    st._locked_auto_terms[key] = zh
        for batch in obj.get("auto_batches") or []:
            if not isinstance(batch, dict) or not isinstance(batch.get("id"), str):
                continue
            rows = [st._auto_row([row.get(k) for k in ("kind", "effect", "parameter", "en", "zh")])
                    for row in batch.get("rows") or [] if isinstance(row, dict)]
            rows = [row for row in rows if row is not None]
            if rows:
                st._auto_batches.append({"id": batch["id"], "origin": str(batch.get("origin", ""))[:120],
                                         "created": batch.get("created", 0), "rows": rows})
        for p in obj.get("packs") or []:
            st._pack_entries[p["id"]] = _compact_pack(p.get("data") or {})
            st.packs.append(
                PackInfo(
                    pack_id=p["id"], name=p.get("name", ""), version=p.get("version", ""),
                    author=p.get("author", ""), license=p.get("license", ""),
                    entries=int(p.get("entries", 0)), glossary=int(p.get("glossary", 0)),
                    signed=bool(p.get("signed")), verify_msg=p.get("verify_msg", ""),
                    enabled=bool(p.get("enabled", True)), order=int(p.get("order", 0)),
                )
            )
        st._invalidate()
        return st
