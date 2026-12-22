#!/usr/bin/env python3
"""将 AeLocalizer-CEP 锁定运行库拆分为按需下载的模块化分包与 installer-catalog.json。"""

from __future__ import annotations

import argparse
import json
import re
import shutil
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

if __package__:
    from . import archive
else:
    import archive

# 包名、目录归属及依赖都与 cep-installer 的安装预览共用一份定义。
_PREVIEW = json.loads(Path(__file__).with_name("installer-preview.json").read_text(encoding="utf-8-sig"))
SCHEMA_VERSION = _PREVIEW["schemaVersion"]
PACKAGE_SPECS = _PREVIEW["packages"]
SPEC_BY_ID = {spec["id"]: spec for spec in PACKAGE_SPECS}
MEDIA_LOCK_FILES = tuple(SPEC_BY_ID["runtime-media-locks"]["ownedPaths"])


def owners(target):
    return {name.lower(): spec["id"] for spec in PACKAGE_SPECS if spec["target"] == target
            for name in spec["ownedPaths"]}


MEDIA_OWNERS = owners("mediaModelsRoot")
MODEL_OWNERS = owners("modelsRoot")
MEDIA_INVENTORY = "upstream-interpolation.inventory.json"
CORE_EXCLUDED = {
    "meta-inf", ".debug", "__pycache__", "build-inventory.json", "qa-candidate.json", "offline-payload.json",
    "third-party-qa.md", "ffmpeg-copying.gplv3.txt", "qwen-license", "llm.lock.json", MEDIA_INVENTORY,
}
CORE_EXCLUDED.update("runtime/media/" + path.partition("/")[0] for path in MEDIA_OWNERS)
CORE_EXCLUDED.update("runtime/models/" + path for path in MODEL_OWNERS)


def sha256_file(path: Path) -> str:
    with path.open("rb") as stream:
        return archive.sha256_stream(stream)


def classify_media_file(rel: str) -> str | None:
    """优先按目录归属分包。共享目录中的运行库和模型分别安装，根目录 FFmpeg 留在核心。"""
    top, sep, rest = rel.lower().partition("/")
    if not sep:
        return MEDIA_OWNERS.get(top)
    owner = MEDIA_OWNERS.get(top) or MEDIA_OWNERS.get(top + "/" + rest.partition("/")[0])
    if owner:
        return owner
    if top == "upstream-matte":
        return "pack-matte-basic"
    if top == "upstream-separation":
        return "pack-audio-separation"
    raise ValueError(f"未识别的 runtime/media 子目录，无法归类分包: {rel}")


def classify_models_file(rel: str) -> str:
    name = rel.lower()
    if name.endswith(".gguf"):
        return "pack-llm-translate"
    owner = MODEL_OWNERS.get(name.partition("/")[0])
    if owner:
        return owner
    raise ValueError(f"未识别的 runtime/models 文件，无法归类分包: {rel}")


def check_core_name(name: str) -> None:
    if name.lower().endswith((".gguf", ".pt", ".pth", ".onnx", ".safetensors", ".ckpt", ".pkl", ".tflite", ".engine", ".weights", ".pdparams")):
        raise ValueError(f"核心包不能内置模型文件: {name}")


def collect_sources(core_dir, media_dir, models_dir):
    buckets = {pack_id: {} for pack_id in SPEC_BY_ID}
    sources = {}

    def collect(root, classify=None):
        excluded = {"__pycache__"} if classify else CORE_EXCLUDED
        for rel, path in archive.tree_files(root, exclude=excluded, follow_links=bool(classify)):
            if rel.endswith(".pyc") or (not classify and rel.lower().endswith(".gguf")):
                continue
            if not classify:
                check_core_name(rel)
            pack_id = classify(rel) if classify else "core-cep"
            if not pack_id:
                continue
            key = (SPEC_BY_ID[pack_id]["target"], rel.lower())
            if key in sources:
                raise ValueError(f"安装路径重复: {rel}")
            sources[key] = path
            buckets[pack_id][rel] = path

    if core_dir:
        collect(core_dir)
    collect(media_dir, classify_media_file)
    collect(models_dir, classify_models_file)
    return buckets, sources


def lock_hashes(sources):
    """每个源文件只校验一次。多个模型共享运行库时，锁中声明的摘要必须一致。"""
    expected = {}

    def add_files(target, label, files):
        if not isinstance(files, dict):
            raise ValueError(f"{label} 缺少有效的 files 清单。")
        for rel, value in files.items():
            path = sources.get((target, rel.replace("\\", "/").lower()))
            if path is None:
                raise ValueError(f"{label} 引用的文件未被任何分包覆盖: {rel}")
            digest = value.get("sha256") if isinstance(value, dict) else value
            if not isinstance(digest, str) or not re.fullmatch("[0-9a-fA-F]{64}", digest):
                raise ValueError(f"{label} 声明了无效的 SHA-256: {rel}")
            digest = digest.lower()
            if expected.setdefault(path, digest) != digest:
                raise ValueError(f"{label} 声明的 SHA-256 与其他锁文件冲突: {rel}")

    for name in (*MEDIA_LOCK_FILES, MEDIA_INVENTORY, "llm.lock.json"):
        target = "modelsRoot" if name == "llm.lock.json" else "mediaModelsRoot"
        path = sources.get((target, name.lower()))
        if not path:
            continue
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if name in MEDIA_LOCK_FILES:
            if not isinstance(data.get("models"), dict):
                raise ValueError(f"{name} 缺少有效的 models 清单。")
            for model, entry in data["models"].items():
                add_files(target, f"{name} ({model})", entry.get("files"))
        else:
            add_files(target, name, data.get("files"))
    return expected


def inspect_zxp(zxp_path: Path, hints=()):
    """只读签名包，检查 Windows 解包路径及模块边界，并为关键文件计算摘要。"""
    installed = 0
    hashes = {}
    with ZipFile(zxp_path) as zf:
        for name, info in archive.checked_entries(zf):
            check_core_name(name)
            lower = name.lower()
            if lower.startswith("runtime/media/") and classify_media_file(lower[len("runtime/media/"):]):
                raise ValueError(f"签名核心包包含应独立分包的媒体文件: {name}")
            if lower.startswith("runtime/models/") and (lower.endswith(".gguf") or lower.split("/")[2] in MODEL_OWNERS):
                raise ValueError(f"签名核心包包含应独立分包的翻译模型或运行库: {name}")
            installed += info.file_size
            hashes[name] = None
            if name in hints:
                with zf.open(info) as stream:
                    hashes[name] = archive.sha256_stream(stream)
    return zxp_path.stat().st_size, installed, len(hashes), sha256_file(zxp_path), hashes


def pack_zip(dest, entries, compress_level, expected, hints):
    """正式构建在写入 ZIP 时校验锁和关键文件。预检只读取需要校验的源文件。"""
    installed = 0
    hashes = {}
    output = ZipFile(dest, "x", compresslevel=compress_level) if dest else nullcontext()
    with output as zf:
        for rel, path in sorted(entries.items()):
            locked = expected.get(path)
            if zf:
                digest = archive.write_entry(zf, rel, path, digest=bool(locked) or rel in hints)
                installed += zf.getinfo(rel).file_size
            else:
                digest = sha256_file(path) if locked else None
                installed += path.stat().st_size
            if locked and digest != locked:
                raise ValueError(f"锁文件声明的 SHA-256 与打包文件不一致: {rel}")
            if rel in hints:
                hashes[rel] = digest
    size, digest = (dest.stat().st_size, sha256_file(dest)) if dest else (installed, "dry-run")
    return size, installed, len(entries), digest, hashes


def package_sizes(pkg):
    return {"installedMB": round(pkg["installedBytes"] / 1048576, 2),
            "archiveMB": round(pkg["archiveBytes"] / 1048576, 2)}


def verification_report(catalog):
    packages = catalog["packages"]
    return {
        "version": catalog["version"],
        "packageCount": len(packages),
        "totalFiles": sum(p["fileCount"] for p in packages),
        "totalInstalledMB": round(sum(p["installedBytes"] for p in packages) / 1048576, 2),
        "totalArchiveMB": round(sum(p["archiveBytes"] for p in packages) / 1048576, 2),
        "packages": [{"id": p["id"], "filename": p["filename"], "fileCount": p["fileCount"],
                      "sha256": p["sha256"], **package_sizes(p)} for p in packages],
    }


def build_catalog(*, version: str, output_dir: Path, core_dir: Path | None, core_zxp: Path | None,
                  media_dir: Path, models_dir: Path, mirrors: list[dict[str, str]],
                  vc_redist: Path | None, vc_version: str | None,
                  dry_run: bool = False, compress_level: int = 1) -> dict:
    if bool(core_dir) == bool(core_zxp):
        raise ValueError("必须提供 --core-dir 或 --core-zxp 之一。")
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,40}", version):
        raise ValueError(f"无效的版本号格式: {version}")
    if not 0 <= compress_level <= 9:
        raise ValueError("ZIP 压缩等级应为 0 到 9。")
    if vc_redist and not vc_redist.is_file():
        raise FileNotFoundError(vc_redist)
    output_dir = output_dir.resolve()
    for root in (core_dir, media_dir, models_dir):
        if root and root.resolve() in (output_dir, *output_dir.parents):
            raise ValueError(f"输出目录不能位于待打包目录中: {root}")
    packs_dir = output_dir / "packages"
    if packs_dir.resolve() != packs_dir:
        raise ValueError(f"分包目录不能是目录链接: {packs_dir}")

    buckets, sources = collect_sources(core_dir, media_dir, models_dir)
    expected = lock_hashes(sources)
    if core_dir and "CSXS/manifest.xml" not in buckets["core-cep"]:
        raise ValueError("核心包缺少 CSXS/manifest.xml。")
    present = {key for key, files in buckets.items() if files} | {"core-cep"}
    for key in present:
        for dep in SPEC_BY_ID[key]["requires"]:
            if dep not in present:
                raise ValueError(f"包 {key} 依赖的 {dep} 未包含在当前目录输出中。")

    def urls(name):
        return [m["baseUrl"].rstrip("/") + "/" + name for m in mirrors]

    packages = []
    if not dry_run:
        output_dir.parent.mkdir(parents=True, exist_ok=True)
    # 校验失败时只删除本次暂存的新文件，旧清单和已发布分包保持不变。
    staging = nullcontext() if dry_run else TemporaryDirectory(dir=output_dir.parent)
    with staging as temp:
        for spec in PACKAGE_SPECS:
            key = spec["id"]
            if key not in present:
                continue
            signed = key == "core-cep" and core_zxp is not None
            filename = f"aeloc-cep-{version}-{key}." + ("zxp" if signed else "zip")
            dest = Path(temp) / filename if temp else None
            hints = spec["verifyHints"]
            if signed:
                src = shutil.copyfile(core_zxp, dest) if dest else core_zxp
                size, installed, count, digest, hashes = inspect_zxp(src, hints)
                if "CSXS/manifest.xml" not in hashes:
                    raise ValueError("签名核心包缺少 CSXS/manifest.xml。")
            else:
                size, installed, count, digest, hashes = pack_zip(dest, buckets[key], compress_level, expected, hints)
            packages.append({
                **{k: v for k, v in spec.items() if k != "verifyHints"},
                "filename": filename, "archiveBytes": size, "installedBytes": installed,
                "fileCount": count, "sha256": digest, "urls": urls(filename),
                "verifyFiles": [{"path": name, "sha256": hashes[name]} for name in hints if name in hashes],
            })

        vc_version = vc_version or _PREVIEW["minVcRedistVersion"]
        vc_info = None
        if vc_redist:
            name = vc_redist.name
            if any(name.lower() == p["filename"].lower() for p in packages):
                raise ValueError(f"运行库与组件包文件重名: {name}")
            src = shutil.copyfile(vc_redist, Path(temp) / name) if temp else vc_redist
            vc_info = {
                "version": vc_version, "filename": name, "bytes": src.stat().st_size,
                "sha256": sha256_file(src) if temp else "dry-run",
                "urls": urls(name) + ["https://aka.ms/vs/17/release/vc_redist.x64.exe"],
            }
        catalog = {
            "schemaVersion": SCHEMA_VERSION,
            "product": _PREVIEW["product"],
            "version": version,
            "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "minVcRedistVersion": vc_version,
            "mirrors": mirrors,
            "vcRedist": vc_info,
            "packages": packages,
        }
        if temp:
            packs_dir.mkdir(parents=True, exist_ok=True)
            for path in Path(temp).iterdir():
                path.replace(packs_dir / path.name)
            for name, data in (("catalog-verification.json", verification_report(catalog)),
                               ("installer-catalog.json", catalog)):
                path = Path(temp) / name
                path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                path.replace(output_dir / name)
    return catalog


def parse_mirrors(values: list[str], version: str) -> list[dict[str, str]]:
    # 常规组件只接受显式配置的镜像。MAM2 权重由专用清单指定作者地址。
    if not values:
        return []
    parsed = []
    for idx, raw in enumerate(values, start=1):
        label, sep, url = raw.partition("=")
        if not sep:
            label, url = f"下载源 {idx}", raw
        else:
            label = label.strip() or f"镜像 {idx}"
        parsed.append({"id": f"mirror-{idx}", "label": label, "baseUrl": url.strip()})
    return parsed


def main() -> None:
    parser = argparse.ArgumentParser(description="构建 AeLocalizer-CEP 模块化分包与 installer-catalog.json")
    parser.add_argument("--version", required=True, help="候选/发行版本号，例如 12.16.0")
    parser.add_argument("--output", dest="output_dir", type=Path, required=True, help="分包与清单输出目录")
    parser.add_argument("--core-dir", type=Path, help="已暂存的 CEP 目录（与 --core-zxp 二选一）")
    parser.add_argument("--core-zxp", type=Path, help="已签名的 AeLocalizer-CEP.zxp（保留完整 Adobe 签名）")
    parser.add_argument("--media-dir", type=Path, required=True, help="源 runtime/media 目录")
    parser.add_argument("--models-dir", type=Path, required=True, help="源 runtime/models 目录")
    parser.add_argument("--vc-redist", type=Path, help="可选：VC_redist.x64.exe 路径")
    parser.add_argument("--vc-version", default=_PREVIEW["minVcRedistVersion"], help="最低 VC++ 运行库版本")
    parser.add_argument("--mirror", dest="mirrors", action="append", default=[], help="下载镜像，格式为 '名称=URL'，可重复传入")
    parser.add_argument("--compress-level", type=int, default=1, help="ZIP 压缩等级 (0-9，默认 1 兼顾速度与体积)")
    parser.add_argument("--dry-run", action="store_true", help="仅验证文件归类、去重与体积统计，不写磁盘压缩包")
    args = parser.parse_args()

    args.mirrors = parse_mirrors(args.mirrors, args.version)
    catalog = build_catalog(**vars(args))
    summary = [{"id": p["id"], "target": p["target"], "files": p["fileCount"],
                **package_sizes(p), "requires": p["requires"]} for p in catalog["packages"]]
    print(json.dumps({"version": catalog["version"], "packages": summary}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
