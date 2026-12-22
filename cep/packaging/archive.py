"""ZIP64 离线包和模块包共用流式读写、摘要与归档路径校验。"""

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
from contextlib import ExitStack, contextmanager
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

BLOCK_SIZE = 1024 * 1024
MEDIA_DIR = r"(?:upstream-[^/]+|asr|matte|matte-v2|svfi)"
STORED = {
    ".gguf", ".ckpt", ".pt", ".pth", ".pkl", ".onnx", ".bin", ".safetensors",
    ".zip", ".7z", ".gz", ".xz", ".png", ".jpg", ".jpeg", ".webp", ".mp4", ".webm",
}


def tree_files(root, *, exclude=(), follow_links=False):
    """模型路径可以联接到其他盘。只检查当前递归分支，允许不同组件共享同一源目录。"""
    def visit(folder, prefix, parents):
        if follow_links:
            real = folder.resolve()
            if real in parents:
                raise ValueError(f"目录联接循环: {folder}")
            parents = parents | {real}
        with os.scandir(folder) as entries:
            for item in entries:
                name = prefix + item.name
                if item.name.lower() in exclude or name.lower() in exclude:
                    continue
                if not follow_links and (item.is_symlink() or (os.name == "nt" and
                        item.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)):
                    continue
                if item.is_dir():
                    yield from visit(Path(item.path), name + "/", parents)
                else:
                    yield name, Path(item.path)

    yield from visit(root, "", set())


def sha256_stream(source, output=None):
    digest = hashlib.sha256()
    while chunk := source.read(BLOCK_SIZE):
        digest.update(chunk)
        if output is not None:
            output.write(chunk)
    return digest.hexdigest()


def write_entry(archive, relative, source, *, digest, store=False):
    # 大权重与已压缩资源直接存储。摘要取自实际写入归档的字节，避免重新读源文件。
    archive.compression = ZIP_STORED if store or source.suffix.lower() in STORED else ZIP_DEFLATED
    with source.open("rb") as stream, archive.open(relative, "w", force_zip64=True) as output:
        if digest:
            return sha256_stream(stream, output)
        shutil.copyfileobj(stream, output, BLOCK_SIZE)


def checked_entries(archive, *, runtime=False):
    """Windows 解包时大小写与两种路径分隔符等价。禁止越界路径、链接和同名覆盖。"""
    seen = set()
    for info in archive.infolist():
        name = info.filename.replace("\\", "/")
        parts = name.rstrip("/").split("/")
        if (stat.S_ISLNK(info.external_attr >> 16) or "\0" in info.orig_filename
                or any(not p or ":" in p or p.endswith((".", " ")) for p in parts)):
            raise ValueError(f"无效的 ZIP 路径或链接: {name}")
        if runtime and name.lower() not in ("runtime/", "runtime/media/", "runtime/models/"):
            if not re.fullmatch(rf"runtime/(media/{MEDIA_DIR}/.*|models/[^/]+\.gguf)", name, re.I):
                raise ValueError(f"离线运行库路径无效: {name}")
        if name.endswith("/"):
            continue
        key = name.lower()
        if key in seen:
            raise ValueError(f"ZIP 路径重复: {name}")
        seen.add(key)
        yield name, info


@contextmanager
def new_zip(path):
    # 只有归档和清单都写入并关闭成功才保留输出，失败时只移除本次独占创建的文件。
    with ExitStack() as rollback:
        with ZipFile(path, "x", compresslevel=1) as archive:
            rollback.callback(path.unlink)
            yield archive, rollback
        rollback.pop_all()


def payload(args):
    if args.inventory.exists() or args.archive.resolve() == args.inventory.resolve():
        raise FileExistsError(args.inventory)
    folders = [p for p in args.media.iterdir() if re.fullmatch(MEDIA_DIR, p.name, re.I) and p.is_dir()]
    if args.tracking:
        if not args.tracking.name.lower().startswith("upstream-"):
            raise ValueError("跟踪模型目录须位于 upstream-* 下。")
        folders.append(args.tracking)
    files = {f"runtime/models/{p.name}": p for p in args.models.iterdir() if p.suffix.lower() == ".gguf"}
    seen = {name.lower() for name in files}
    for folder in folders:
        for name, file in tree_files(folder, follow_links=True):
            relative = f"runtime/media/{folder.name}/{name}"
            if relative.lower() in seen:
                raise ValueError(f"Duplicate tracking path: {relative}")
            seen.add(relative.lower())
            files[relative] = file
    if not files:
        raise ValueError("The detached runtime is empty.")
    with new_zip(args.archive) as (archive, rollback):
        inventory = []
        for name, file in sorted(files.items()):
            digest = write_entry(archive, name, file, digest=True)
            inventory.append({"path": name, "sha256": digest.upper()})
        with args.inventory.open("x", encoding="utf-8") as output:
            rollback.callback(args.inventory.unlink)
            json.dump(inventory, output, ensure_ascii=False, indent=2)
            output.write("\n")


def verify_payload(args):
    inventory = json.loads(args.inventory.read_text(encoding="utf-8-sig"))
    expected = {item["path"]: item["sha256"] for item in inventory}
    if not expected or len(expected) != len(inventory):
        raise ValueError("离线运行库清单为空或含重复路径。")
    with ZipFile(args.archive) as archive:
        for name, info in checked_entries(archive, runtime=True):
            digest = expected.pop(name, None)
            if not isinstance(digest, str):
                raise ValueError(f"离线运行库清单缺少摘要: {name}")
            with archive.open(info) as stream:
                if sha256_stream(stream) != digest.lower():
                    raise ValueError(f"离线运行库 SHA-256 与清单不符: {name}")
    if expected:
        raise ValueError(f"离线运行库缺少文件: {next(iter(expected))}")


def package(args):
    if args.bundle.resolve() in args.archive.resolve().parents:
        raise ValueError("离线压缩包不能写入待打包目录。")
    with new_zip(args.archive) as (archive, _):
        for name, file in sorted(tree_files(args.bundle)):
            write_entry(archive, "AeLocalizer-CEP/" + name, file, digest=False, store=True)


def main():
    parser = argparse.ArgumentParser()
    subcommands = parser.add_subparsers(required=True)
    for name, action, paths in (
        ("payload", payload, ("archive", "inventory", "media", "models")),
        ("verify-payload", verify_payload, ("archive", "inventory")),
        ("package", package, ("archive", "bundle")),
    ):
        command = subcommands.add_parser(name)
        command.set_defaults(run=action)
        for path in paths:
            command.add_argument("--" + path, type=Path, required=True)
        if action is payload:
            command.add_argument("--tracking", type=Path)
    args = parser.parse_args()
    args.run(args)


if __name__ == "__main__":
    main()
