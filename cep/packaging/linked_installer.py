"""将验签后的基础包与联动包组装为可在空目录安装的本机核心。"""

import argparse
import json
import shutil
import tempfile
from pathlib import Path
from zipfile import ZipFile

import archive
import modular_catalog as catalog


def from_base(name):
    # 联动包已有完整前端和脚本。基础包只补运行库与许可，避免把旧页面一同装回。
    if name.startswith("runtime/media/"):
        return not catalog.classify_media_file(name.removeprefix("runtime/media/"))
    return name.startswith(("runtime/drag/", "runtime/localization/", "runtime/quick-effects/",
                            "runtime/tutorial-browser/", "qa-notices/"))


def stage(base, linked, target, frontend, manager):
    target.mkdir()
    with ZipFile(base) as old, ZipFile(linked) as update:
        baseline = dict(archive.checked_entries(old))
        current = dict(archive.checked_entries(update))
        for entries, inventory in [(baseline, "build-inventory.json"), (current, "linked-inventory.json")]:
            for required in (inventory, "CSXS/manifest.xml", "META-INF/signatures.xml", "index.html"):
                if required not in entries:
                    raise ValueError(f"{inventory} 对应的包缺少 {required}")
        names = {name: (old, info) for name, info in baseline.items() if from_base(name)}
        names.update({name: (update, info) for name, info in current.items()
                      if not name.lower().startswith("meta-inf/") and name != "mimetype"})
        for name in ("runtime/media/ffmpeg.exe", "runtime/media/ffprobe.exe", "runtime/drag/AeLocalizerDragFile.exe",
                     "runtime/installer/AeLocalizerSetup.exe", "runtime/localization/AeLocalizerService.exe",
                     "runtime/localization/resources/rust-guard/aelocalizer-guard-host.exe", "runtime/node/node.exe",
                     "vendor/CSInterface.js", "host/bridge.jsx", "local/index.cjs"):
            if name not in names:
                raise ValueError(f"核心缺少 {name}")

        for name, (source, info) in names.items():
            dest = target / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            with source.open(info) as item, dest.open("xb") as output:
                if name == "index.html" or (name.startswith("assets/") and not name.startswith("assets/covers/")):
                    # 本机构建的前端必须与签名联动包一致。个人封面只从本机包读取。
                    with (frontend / name).open("rb") as built:
                        if archive.sha256_stream(built, output) != archive.sha256_stream(item):
                            raise ValueError(f"前端构建与联动包版本不符 {name}")
                else:
                    shutil.copyfileobj(item, output)
        manifest = json.loads(update.read(current["linked-inventory.json"]).decode("utf-8-sig"))
        for entry in manifest:
            name = entry["path"]
            if name not in current or catalog.sha256_file(target / name) != entry["sha256"].lower():
                raise ValueError(f"联动清单与文件不符 {name}")
        # 安装入口和面板内的管理器使用同一份构建，更新摘要后再签名。
        setup = "runtime/installer/AeLocalizerSetup.exe"
        record = next((entry for entry in manifest if entry["path"] == setup), None)
        if record is None:
            raise ValueError("联动清单缺少安装器")
        shutil.copyfile(manager, target / setup)
        record["sha256"] = catalog.sha256_file(target / setup).upper()
        (target / "linked-inventory.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    assemble = actions.add_parser("stage")
    for arg in ("base", "linked", "target", "manager"):
        assemble.add_argument(arg, type=Path)
    write = actions.add_parser("catalog")
    write.add_argument("zxp", type=Path)
    write.add_argument("output", type=Path)
    write.add_argument("version")
    args = parser.parse_args()
    if args.action == "stage":
        stage(args.base, args.linked, args.target, Path(__file__).resolve().parents[1] / "frontend/dist", args.manager)
    else:
        # 本机核心只使用同目录的离线包，不发布模型或生成公开下载链接。
        with tempfile.TemporaryDirectory(dir=args.zxp.parent) as folder:
            catalog.build_catalog(version=args.version, output_dir=args.output, core_dir=None,
                                  core_zxp=args.zxp, media_dir=Path(folder), models_dir=Path(folder),
                                  mirrors=[], vc_redist=None, vc_version=None)


if __name__ == "__main__":
    main()
