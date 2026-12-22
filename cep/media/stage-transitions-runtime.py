"""Prepare the verified TransNetV2 ONNX overlay for a frozen CEP Windows media runtime."""

import argparse
import hashlib
import json
import shutil
from pathlib import Path
from tempfile import TemporaryDirectory

HF_REVISION = "e1cfcb717af91e41ffb84b5fd851505682c576ee"
GH_REVISION = "85cef72af9a916bdfd7cc94a670c9cdfbf12d1ed"
WEIGHT = "transnetv2.onnx"
ARTIFACTS = {
    WEIGHT: (
        f"https://huggingface.co/elya5/transnetv2/resolve/{HF_REVISION}/{WEIGHT}",
        "c4d54a682bace32f25136ef83ca2c9d403e8f8193775efeb995172a0d95a8e0c",
    ),
    "LICENSE": (
        f"https://raw.githubusercontent.com/soCzech/TransNetV2/{GH_REVISION}/LICENSE",
        "a8d7a056688ccedebe89f18fd60f1a47128df94cb82669cd02459934919cbb6f",
    ),
}


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("downloads", type=Path, help="Directory containing downloaded transnetv2.onnx and LICENSE")
    parser.add_argument("baseline", type=Path, help="Directory containing baseline models.lock.json")
    parser.add_argument("overlay", type=Path, help="Output directory for upstream-transnetv2 and models.transitions.lock.json")
    args = parser.parse_args()

    baseline = json.loads((args.baseline / "models.lock.json").read_text(encoding="utf-8-sig"))
    modnet = baseline.get("models", {}).get("modnet")
    if not modnet or not isinstance(modnet.get("files"), dict):
        raise ValueError("Baseline models.lock.json must contain a valid modnet ONNX runtime entry.")
    files = {
        name: digest for name, digest in modnet["files"].items()
        if name.startswith(("upstream-matte/python/", "upstream-matte/python-deps/"))
        and not name.startswith(("upstream-matte/python-deps/PIL/", "upstream-matte/python-deps/pillow-"))
        and not name.endswith(".onnx")
    }
    if modnet.get("executable") not in files:
        raise ValueError("Baseline models.lock.json must lock the shared ONNX runtime executable.")

    root = args.overlay / "upstream-transnetv2"
    if root.exists():
        raise FileExistsError(root)
    args.overlay.mkdir(parents=True, exist_ok=True)
    model = {
        "version": f"TransNetV2 ONNX ({HF_REVISION[:10]})",
        "source": ARTIFACTS[WEIGHT][0],
        "license": "MIT",
        "executable": modnet["executable"],
        "weight": f"{root.name}/{WEIGHT}",
        "files": files,
    }
    # Hash the staged bytes once so the lock can only refer to the verified copies.
    with TemporaryDirectory(dir=args.overlay) as temporary:
        staged = Path(temporary) / root.name
        staged.mkdir()
        sources = {}
        for name, (source, expected) in ARTIFACTS.items():
            target = staged / name
            shutil.copyfile(args.downloads / name, target)
            with target.open("rb") as stream:
                actual = hashlib.file_digest(stream, "sha256").hexdigest()
            if actual != expected:
                raise ValueError(f"SHA-256 mismatch for {name}: expected {expected}, got {actual}")
            files[f"{root.name}/{name}"] = actual
            sources[name] = {"source": source, "sha256": actual}
        metadata = staged / "sources.json"
        write_json(metadata, sources)
        files[f"{root.name}/sources.json"] = hashlib.sha256(metadata.read_bytes()).hexdigest()
        lock = Path(temporary) / "models.transitions.lock.json"
        write_json(lock, {"schemaVersion": 1, "models": {"transnetv2": model}})
        staged.rename(root)
        lock.replace(args.overlay / lock.name)


if __name__ == "__main__":
    main()
