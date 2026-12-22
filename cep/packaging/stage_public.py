"""Build an unsigned, model-free CEP directory from source and pinned runtime dependencies."""
import argparse
import json
import re
import shutil
from pathlib import Path

from modular_catalog import check_core_name, sha256_file
from mam2_catalog import check_manager

ROOT = Path(__file__).resolve().parents[2]
CEP = ROOT / "cep"
RUNTIME = Path(__file__).with_name("public-runtime.json")
INTEGRATIONS = {
    "blender": ("launch.cjs", "README.md", "YingAnchors.jsx", "YingBlender.jsx", "ying_blender.py"),
    "character": ("character.cjs", "models.json", "prepare.py", "run.py", "runtime.json"),
    "editors": ("export.cjs", "picker.ps1", "README.md", "uxp/index.html", "uxp/main.js",
                "uxp/manifest.json", "YingEditors.cmd", "YingPremiere.jsx"),
    "layers": ("package.json", "package-lock.json", "run.cjs", "split.py"),
    "photoshop": ("README.md", "YingLayers.jsx"),
}


def stage(frontend: Path, runtime: Path, binaries: Path, guard: Path, output: Path, version: str,
          manager: Path | None = None):
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        raise ValueError("CEP 版本应为三段数字。")
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    inventory = []

    def copy(source: Path, name: str, expected=None):
        check_core_name(name)
        dest = output / name
        if (source.is_symlink() or not source.is_file() or not dest.resolve().is_relative_to(output)
                or dest.exists() or "\\" in name or ".." in Path(name).parts):
            raise ValueError(f"文件缺失、路径不安全或重复: {name}")
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        sha = sha256_file(dest)
        if expected and sha != expected.lower():
            raise ValueError(f"外部组件与发行清单不匹配: {name}")
        inventory.append({"path": name, "sha256": sha.upper()})

    for item in json.loads(RUNTIME.read_text(encoding="utf-8")):
        name, digest = item["path"], item["sha256"]
        if not re.fullmatch("[0-9a-fA-F]{64}", digest):
            raise ValueError(f"外部组件缺少有效的 SHA-256: {name}")
        copy(runtime / name, name, digest)
    for name in ("LICENSE", "LICENSE-MIT", "NOTICE", "THIRD_PARTY_NOTICES.md", "PRIVACY.md", "MODELS.md", "SECURITY.md"):
        copy(ROOT / name, name)
    for name in ("host/bridge.jsx", "integrations/README.md"):
        copy(CEP / name, name)
    for folder in ("media", "local"):
        for f in sorted((CEP / folder).iterdir()):
            if f.suffix in (".cjs", ".py") and not f.name.endswith(".test.cjs"):
                copy(f, folder + "/" + f.name)
    for folder, names in INTEGRATIONS.items():
        for name in names:
            rel = f"integrations/{folder}/{name}"
            copy(CEP / rel, rel)
    deps = CEP / "integrations/layers/node_modules"
    for name in ("ag-psd", "pngjs", "pako", "base64-js"):
        pkg = deps / name
        if not (pkg / "package.json").is_file() or not (pkg / "LICENSE").is_file():
            raise ValueError(f"拆图依赖不完整: {name}")
        for f in sorted(pkg.rglob("*")):
            if not f.is_file():
                continue
            rel = f.relative_to(pkg)
            if f.name in ("LICENSE", "package.json") or (
                f.suffix in (".js", ".json") and rel.parts[0] in ("dist", "lib", "index.js")
            ):
                copy(f, f.relative_to(CEP).as_posix())
    copy(frontend / "index.html", "index.html")
    assets = sorted((frontend / "assets").iterdir())
    # Vite emits imported preview media even after removing the browser demo from the bundle.
    references = "\n".join(f.read_text(encoding="utf-8") for f in [frontend / "index.html", *assets]
                           if f.suffix in (".html", ".js", ".css"))
    entries = set(re.findall(r'(?:src|href)="\./assets/([^"/]+)"', (frontend / "index.html").read_text(encoding="utf-8")))
    if not entries.issubset({f.name for f in assets}) or not {".js", ".css"}.issubset({Path(n).suffix for n in entries}):
        raise ValueError("面板入口缺少已构建的脚本或样式。")
    for f in assets:
        if not f.is_file() or f.suffix not in (".css", ".js", ".webm", ".jpg", ".png", ".svg", ".woff2"):
            raise ValueError(f"未预期的前端文件或个人素材目录: {f.name}")
        if f.name in references:
            copy(f, "assets/" + f.name)
    copy(binaries / "AeLocalizerService.exe", "runtime/localization/AeLocalizerService.exe")
    copy(binaries / "AeLocalizerSetup.exe", "runtime/installer/AeLocalizerSetup.exe")
    if manager:
        check_manager(manager, version)
        for name in ("installer-catalog.json", f"packages/aeloc-cep-{version}-pack-mam2.zip"):
            copy(manager / name, "runtime/installer/mam2/" + name)
    prefix = "runtime/localization/resources/rust-guard/"
    data = json.loads((guard / "version.json").read_text(encoding="utf-8-sig"))
    copy(guard / "version.json", prefix + "version.json")
    copy(guard / "aelocalizer-guard-host.exe", prefix + "aelocalizer-guard-host.exe", data["sha256"])
    copy(ROOT / "LICENSE", prefix + "LICENSE")
    manifest = output / "CSXS/manifest.xml"
    manifest.parent.mkdir()
    xml = (CEP / "CSXS/manifest.xml").read_text(encoding="utf-8")
    xml = re.sub(r'(ExtensionBundleVersion| Version)="0\.1\.0"', rf'\1="{version}"', xml)
    manifest.write_text(xml, encoding="utf-8", newline="\n")
    inventory.append({"path": "CSXS/manifest.xml", "sha256": sha256_file(manifest).upper()})
    (output / "linked-inventory.json").write_text(
        json.dumps(sorted(inventory, key=lambda e: e["path"]), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8", newline="\n")
    return len(inventory)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    for directory in ("frontend", "runtime", "binaries", "guard", "output"):
        cli.add_argument("--" + directory, type=Path, required=True)
    cli.add_argument("--version", required=True)
    cli.add_argument("--manager", type=Path)
    print("Staged", stage(**vars(cli.parse_args())), "verified files.")
