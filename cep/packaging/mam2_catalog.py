"""生成 MAM2 安装清单。权重仅由安装器向发布者获取，运行库从已核验的离线套件提取。"""
import argparse
import hashlib
import json
import re
from contextlib import ExitStack
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

if __package__:
    from . import archive, modular_catalog as mc
else:
    import archive
    import modular_catalog as mc

CHECKPOINTS = json.loads(Path(__file__).with_name("mam2-checkpoints.json").read_text("utf-8"))
LOCK = "models.matte.lock.json"
LOCK_SHA = "6f964d8231c19ef90ee6e56fe8c8fffa5759d34ba20ee36efa0dbe58e079a004"
MEDIA_LOCK_SHA = "d93f30d4cbdb1d2bc75a008985e8e585348dca287fa55b7612a4f3f4a53f4107"
SCIPY_ROOT = "upstream-separation/python-deps-mdxc/"
PARTS = 4
RELEASE = "https://github.com/LUXU218/Ying-CEP/releases/download/v"
RUNTIMES = ("runtime-torch-cuda", "runtime-py-cpu", "pack-matte-basic", "pack-matte-cuda")


def package(key, name, filename, digest, size, installed, count, checks, urls):
    return {
        "id": key, "name": name, "filename": filename, "kind": "runtime", "group": "runtime",
        "target": "mediaModelsRoot", "summary": "MAM2 手选主体抠图", "requiresCuda": True,
        "required": False, "defaultSelected": False, "requires": [], "urls": urls,
        "sha256": digest, "archiveBytes": size, "installedBytes": installed, "fileCount": count,
        "verifyFiles": [{"path": path, "sha256": sha} for path, sha in checks.items()],
    }


def checkpoints(locked):
    result = []
    for item in CHECKPOINTS:
        name, size, digest = item["filename"], item["bytes"], item["sha256"]
        path = "matte/weights/" + name
        if locked.get(path) != digest:
            raise ValueError(f"MAM2 权重与发布者版本不符: {name}")
        result.append(package(item["id"], item["name"], name, digest, size, size, 1,
                              {path: digest}, [item["url"]]))
    return result


def read_lock(path):
    if mc.sha256_file(path) != LOCK_SHA:
        raise ValueError("MAM2 清单与已核验的运行库不匹配。")
    return json.loads(path.read_bytes())["models"]["mam2"]


def guidance_files(kit, spec):
    # 选点的连通区域和边缘处理使用共享的 scipy.ndimage，MAM2 自身清单没有列出它。
    filename = spec["filename"]
    path = kit / "packages" / filename
    if Path(filename).name != filename or mc.sha256_file(path) != spec["sha256"]:
        raise ValueError("共享运行库清单包校验失败。")
    with ZipFile(path) as z:
        data = z.read("models.lock.json")
    if hashlib.sha256(data).hexdigest() != MEDIA_LOCK_SHA:
        raise ValueError("共享运行库清单与已核验的版本不匹配。")
    prefixes = tuple(SCIPY_ROOT + part for part in ("scipy/", "scipy.libs/", "scipy-1.18.1.dist-info/"))
    return {key: digest for key, digest in json.loads(data)["models"]["sam2"]["files"].items()
            if key.startswith(prefixes) and "/tests/" not in key and not key.endswith(".a")}


def runtime_entries(kit, model, stack):
    catalog = json.loads((kit / "installer-catalog.json").read_bytes())
    specs = {p["id"]: p for p in catalog["packages"]}
    expected = dict(model["files"])
    for p in checkpoints(expected):
        del expected[p["verifyFiles"][0]["path"]]
    expected.update(guidance_files(kit, specs["runtime-media-locks"]))
    files = {}
    for key in RUNTIMES:
        spec = specs[key]
        filename = spec["filename"]
        path = kit / "packages" / filename
        if Path(filename).name != filename or mc.sha256_file(path) != spec["sha256"]:
            raise ValueError(f"输入分包校验失败: {key}")
        z = stack.enter_context(ZipFile(path))
        if key == "runtime-torch-cuda":
            manifest = model["runtimeManifest"]
            data = z.read(manifest)
            if hashlib.sha256(data).hexdigest() != expected[manifest]:
                raise ValueError("CUDA 运行库清单校验失败。")
            for name, value in json.loads(data)["files"].items():
                if expected.setdefault(name, value) != value:
                    raise ValueError(f"运行库文件摘要冲突: {name}")
        for name, info in archive.checked_entries(z):
            if name not in expected:
                continue
            if name in files or name.lower().startswith("matte/weights/") or Path(name).suffix.lower() in {
                ".pt", ".pth", ".onnx", ".bin", ".safetensors", ".gguf", ".ckpt", ".weights", ".engine", ".tflite"
            }:
                raise ValueError(f"运行库含重复项或权重: {name}")
            files[name] = (z, info, expected[name])
    missing = expected.keys() - files.keys()
    if missing:
        raise ValueError(f"运行库缺少文件: {min(missing)}")
    return files


def build_runtime(kit, out, version):
    """按压缩大小均分应用依赖。每个 ZIP 可独立核验和续传，均小于 GitHub 附件上限。"""
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("需要三段数字版本号。")
    model = read_lock(kit / "optional-manifests" / LOCK)
    out.mkdir(parents=True, exist_ok=False)
    ready = []
    with ExitStack() as stack:
        files = runtime_entries(kit, model, stack)
        parts, sizes = [[] for _ in range(PARTS)], [0] * PARTS
        for name in sorted(files, key=lambda n: (-files[n][1].compress_size, n)):
            index = sizes.index(min(sizes))
            parts[index].append(name)
            sizes[index] += files[name][1].compress_size
        for i, entries in enumerate(parts, 1):
            path = out / f"Ying-CEP-{version}-MAM2-Runtime-{i}.zip"
            checks = {}
            total = 0
            with ZipFile(path, "x", compression=ZIP_DEFLATED, compresslevel=3) as packed:
                for name in entries:
                    z, info, expected = files[name]
                    with z.open(info) as source, packed.open(name, "w", force_zip64=True) as dest:
                        if archive.sha256_stream(source, dest) != expected:
                            raise ValueError(f"运行库文件校验失败: {name}")
                    total += info.file_size
                    if info.file_size >= 40 * 1024**2 or name in (
                            model["executable"], model["config"], model["runtimeManifest"], SCIPY_ROOT + "scipy/ndimage/__init__.py"):
                        checks[name] = expected
                # 每个下载分包都保留配套用途和 GPU 许可入口。
                notice = Path(__file__).with_name("mam2-runtime-notice.txt").read_bytes()
                packed.writestr(f"matte/notices/Ying-CEP-runtime-{i}.txt", notice)
                total += len(notice)
            size = path.stat().st_size
            if size >= 2 * 1024**3 or not checks:
                raise ValueError(f"运行库分包超限或缺少校验项: {path.name}")
            ready.append(package(f"runtime-mam2-{i}", f"MAM2 运行库 {i}/{PARTS}", path.name, mc.sha256_file(path),
                                 size, total, len(entries) + 1, checks, [RELEASE + version + "/" + path.name]))
            print(path.name, size, len(entries), flush=True)
    (out / "runtime.json").write_text(json.dumps(ready, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def extend(kit, lock, runtime=None):
    """为新建套件加入选装项。网盘版复用精细抠图包，核心版仅按需下载无权重运行库。"""
    path = kit / "installer-catalog.json"
    catalog = json.loads(path.read_bytes())
    packages = catalog["packages"]
    ids = {p["id"] for p in packages}
    if "pack-mam2" in ids:
        raise ValueError("清单已经包含 MAM2。")
    model = read_lock(lock)
    weights = checkpoints(model["files"])
    if runtime:
        deps = json.loads((runtime / "runtime.json").read_bytes())
        required = [p["id"] for p in deps]
        if required != [f"runtime-mam2-{i}" for i in range(1, PARTS + 1)]:
            raise ValueError("运行库分包不完整。")
        for index, p in enumerate(deps, 1):
            filename = f"Ying-CEP-{catalog['version']}-MAM2-Runtime-{index}.zip"
            if (p["filename"] != filename or p["urls"] != [RELEASE + catalog["version"] + "/" + filename]
                    or (runtime / filename).stat().st_size != p["archiveBytes"]
                    or mc.sha256_file(runtime / filename) != p["sha256"]):
                raise ValueError("运行库版本或摘要不匹配。")
        packages.extend(deps)
    elif set(RUNTIMES) <= ids:
        required = ["pack-matte-cuda"]
    else:
        raise ValueError("核心套件缺少网上运行库清单。")
    for item in weights:
        if any((kit / folder / item["filename"]).exists() for folder in ("", "packages")):
            raise ValueError("发行套件不能内置 MAM2 权重。")
    packages.extend(weights)
    name = f"aeloc-cep-{catalog['version']}-pack-mam2.zip"
    target = kit / "packages" / name
    with ZipFile(target, "x", compression=ZIP_DEFLATED, compresslevel=6) as z:
        z.writestr(ZipInfo(LOCK), lock.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)
    feature = package("pack-mam2", "MAM2 手选主体抠图", name, mc.sha256_file(target),
                      target.stat().st_size, lock.stat().st_size, 1, {LOCK: LOCK_SHA}, [])
    feature.update(kind="feature", group="mam2", summary="点选或框选图片、视频中的主体",
                   hardwareHint="需 NVIDIA BF16", requires=required + [p["id"] for p in weights])
    packages.append(feature)
    path.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (kit / "catalog-verification.json").write_text(
        json.dumps(mc.verification_report(catalog), indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def check_manager(root, version):
    catalog = json.loads((root / "installer-catalog.json").read_bytes())
    specs = {p["id"]: p for p in catalog["packages"]}
    name = f"aeloc-cep-{version}-pack-mam2.zip"
    config = root / "packages" / name
    parts = [f"runtime-mam2-{i}" for i in range(1, PARTS + 1)]
    weights = [item["id"] for item in CHECKPOINTS]
    feature = specs.get("pack-mam2", {})
    if (catalog["version"] != version or "core-cep" in specs or catalog["mirrors"]
            or len(specs) != len(catalog["packages"]) or feature.get("filename") != name
            or feature.get("requires") != parts + weights or not set(parts + weights) <= specs.keys()
            or feature.get("defaultSelected") is not False or feature.get("required") is not False
            or any(p["urls"] for key, p in specs.items() if key not in parts + weights)
            or mc.sha256_file(config) != feature["sha256"]):
        raise ValueError("内置管理器清单不匹配。")
    for index, key in enumerate(parts, 1):
        filename = f"Ying-CEP-{version}-MAM2-Runtime-{index}.zip"
        if (specs[key]["filename"] != filename or
                specs[key]["urls"] != [RELEASE + version + "/" + filename]):
            raise ValueError("管理器运行库下载地址不匹配。")
    with ZipFile(config) as z:
        if z.namelist() != [LOCK] or hashlib.sha256(z.read(LOCK)).hexdigest() != LOCK_SHA:
            raise ValueError("管理器配置包只允许包含已核验的模型清单。")
        model = json.loads(z.read(LOCK))["models"]["mam2"]
    for expected in checkpoints(model["files"]):
        if specs[expected["id"]] != expected:
            raise ValueError("管理器权重与发布者版本不匹配。")


def manager(source, runtime, output, version):
    """面板内管理器只管理选装组件。核心包不能把自身摘要嵌入签名内容。"""
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("需要三段数字版本号。")
    catalog = json.loads((source / "installer-catalog.json").read_bytes())
    catalog["packages"] = [p for p in catalog["packages"] if p["id"] != "core-cep"]
    if catalog["mirrors"] or any(p["urls"] for p in catalog["packages"]):
        raise ValueError("只接受没有模型镜像的已核验离线清单。")
    for p in catalog["packages"]:
        p["filename"] = p["filename"].replace(f"-{catalog['version']}-", f"-{version}-")
    catalog.update(version=version, vcRedist=None, generatedAt="")
    output.mkdir(parents=True, exist_ok=False)
    (output / "packages").mkdir()
    (output / "installer-catalog.json").write_text(json.dumps(catalog, ensure_ascii=False), encoding="utf-8")
    extend(output, source / "optional-manifests" / LOCK, runtime)
    check_manager(output, version)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    build = commands.add_parser("runtime")
    build.add_argument("kit", type=Path)
    build.add_argument("out", type=Path)
    build.add_argument("version")
    add = commands.add_parser("add")
    add.add_argument("kit", type=Path)
    add.add_argument("lock", type=Path)
    add.add_argument("--runtime", type=Path)
    manage = commands.add_parser("manager")
    manage.add_argument("kit", type=Path)
    manage.add_argument("runtime", type=Path)
    manage.add_argument("out", type=Path)
    manage.add_argument("version")
    args = parser.parse_args()
    if args.operation == "runtime":
        build_runtime(args.kit, args.out, args.version)
    elif args.operation == "manager":
        manager(args.kit, args.runtime, args.out, args.version)
    else:
        extend(args.kit, args.lock, args.runtime)
