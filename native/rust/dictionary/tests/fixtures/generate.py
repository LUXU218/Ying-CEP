"""Regenerate synthetic compatibility fixtures with the baseline Python implementation."""
from pathlib import Path
import hashlib
import json
import os
import sys
import zlib

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[4]))
os.environ.pop("AELOC_LEGACY_DICT_KEY", None)

from core.dictpack import build_pack
from core.dictstore import DictStore
from core.legacy.dict_key import DICT_KEY
from core.legacy.writer import encrypt_legacy


terms = {"Blur": "模糊", "Glow": "光晕", "Emoji": "🦉"}
entries = {"Blur": {"zh": "柔化", "priority": 0}, "Glow": {"zh": "发光"},
           "Emoji": {"zh": "🦉", "note": None, "extra": {"small": 1e-7, "large": 1e16,
                                                           "integer": 2**120}}}
pack = build_pack(pack_id="com.example.baseline", name="参考词典", version="1.0.0",
                  author="Fixture", entries=entries, sign_key=bytes(range(32)),
                  glossary={"Glow": {"zh": "光晕", "strict": True}}, readme="Synthetic fixture")
(HERE / "baseline.aeloc").write_bytes(pack)
store = DictStore()
store.set_builtin(terms)
store.upsert_user("Blur", "锁定模糊", True)
store.import_pack(pack)
snapshot = store.snapshot()
(HERE / "baseline-store.json").write_text(json.dumps(snapshot, ensure_ascii=False), encoding="utf-8")
(HERE / "baseline-counter.dat").write_bytes(encrypt_legacy(terms))

raw = json.dumps(terms, ensure_ascii=False).encode("utf-8")
stream_id = b"baseline-lxdc2"
blocks = (hashlib.sha256(b"|".join((DICT_KEY, stream_id, i.to_bytes(8, "little")))).digest()
          for i in range((len(raw) + 31) // 32))
cipher = bytes(a ^ b for a, b in zip(raw, b"".join(blocks)))
(HERE / "baseline-lxdc2.dat").write_bytes(b"LXDC2" + len(raw).to_bytes(4, "little")
                                        + hashlib.sha256(raw).digest() + zlib.compress(cipher))

stream_id = b"baseline-lxae2"
nonce = bytes(range(12))
key = hashlib.sha256(bytes(range(32)) + b"||" + stream_id).digest()
cipher = AESGCM(key).encrypt(nonce, raw, stream_id)
(HERE / "baseline-lxae2.dat").write_bytes(b"LXAE2" + nonce + len(raw).to_bytes(4, "little") + cipher)
