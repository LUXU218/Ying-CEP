"""Prepare the verified SAM 2.1 overlay for a frozen CEP Windows media runtime."""

import argparse
import hashlib
import json
import shutil
import stat
import tarfile
import zipfile
from pathlib import Path, PurePosixPath
from tempfile import TemporaryDirectory

REVISION = "2b90b9f5ceec907a1c18123530e92e794ad901a4"
WEIGHT = "sam2.1_hiera_tiny.pt"
ARTIFACTS = {
    "sam2-source.zip": ("https://codeload.github.com/facebookresearch/sam2/zip/" + REVISION,
                       "fe93082a71a885a427894b1eab76341768781b6b58a298a0717e03862097d137"),
    WEIGHT: ("https://huggingface.co/facebook/sam2.1-hiera-tiny/resolve/"
             "de431c4043854a71d8101e17995dfe596bf101a5/" + WEIGHT,
             "7402e0d864fa82708a20fbd15bc84245c2f26dff0eb43a4b5b93452deb34be69"),
    "hydra_core-1.3.2-py3-none-any.whl": ("https://pypi.org/project/hydra-core/1.3.2/",
                                        "fa0238a9e31df3373b35b0bfb672c34cc92718d21f81311d8996a16de1141d8b"),
    "omegaconf-2.3.0-py3-none-any.whl": ("https://pypi.org/project/omegaconf/2.3.0/",
                                        "7b4df175cdb08ba400f45cae3bdcae7ba8365db4d165fc65fd04b050ab63b46b"),
    "antlr4-python3-runtime-4.9.3.tar.gz": ("https://pypi.org/project/antlr4-python3-runtime/4.9.3/",
                                          "f224469b4168294902bb1efa80a8bf7855f24c99aef99cbefc1bcd3cce77881b"),
    "antlr4-LICENSE.txt": ("https://raw.githubusercontent.com/antlr/antlr4/4.9.3/LICENSE.txt",
                           "b1b379fcaf3219593a4c433feb1b35c780bed23fafaae440b1ae2771a9521e3a"),
    "iopath-0.1.10.tar.gz": ("https://pypi.org/project/iopath/0.1.10/",
                            "3311c16a4d9137223e20f141655759933e1eda24f8bff166af834af3c645ef01"),
    "portalocker-3.2.0-py3-none-any.whl": ("https://pypi.org/project/portalocker/3.2.0/",
                                         "3cdc5f565312224bc570c49337bd21428bba0ef363bbcf58b9ef4a9f11779968"),
    "pywin32-311-cp314-cp314-win_amd64.whl": ("https://pypi.org/project/pywin32/311/",
                                            "3aca44c046bd2ed8c90de9cb8427f581c479e594e99b5c0bb19b29c10fd6cb87"),
}


def sha256(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_stream(path, stream):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as output:
        shutil.copyfileobj(stream, output)


def sam_source(downloads, root):
    with zipfile.ZipFile(downloads / "sam2-source.zip") as archive:
        for entry in archive.infolist():
            name = PurePosixPath(*PurePosixPath(entry.filename).parts[1:])
            if entry.is_dir() or stat.S_ISLNK(entry.external_attr >> 16) or ".." in name.parts:
                continue
            if name.as_posix() == "LICENSE" or (name.is_relative_to("sam2") and name.suffix in {".py", ".yaml"}):
                with archive.open(entry) as file:
                    write_stream(root / name, file)


def dependencies(downloads, root):
    deps = root / "python-deps"
    for name in ARTIFACTS:
        if name.endswith("-py3-none-any.whl"):
            with zipfile.ZipFile(downloads / name) as archive:
                archive.extractall(deps)

    for filename, package, prefix in (("antlr4-python3-runtime-4.9.3.tar.gz", "antlr4", ("src",)),
                                      ("iopath-0.1.10.tar.gz", "iopath", ())):
        with tarfile.open(downloads / filename) as archive:
            for entry in archive:
                parts = PurePosixPath(entry.name).parts[1 + len(prefix):]
                if entry.isfile() and parts and parts[0] == package and ".." not in parts:
                    with archive.extractfile(entry) as file:
                        write_stream(deps.joinpath(*parts), file)
            if package == "iopath":
                with archive.extractfile("iopath-0.1.10/LICENSE") as file:
                    write_stream(root / "iopath-LICENSE.txt", file)
    shutil.copyfile(downloads / "antlr4-LICENSE.txt", root / "antlr4-LICENSE.txt")

    with zipfile.ZipFile(downloads / "pywin32-311-cp314-cp314-win_amd64.whl") as archive:
        for name in ("win32/_win32sysloader.pyd", "win32/win32file.pyd", "win32/lib/pywintypes.py",
                     "win32/lib/win32con.py", "win32/lib/winerror.py", "pywin32_system32/pywintypes314.dll"):
            with archive.open(name) as file:
                write_stream(deps / PurePosixPath(name).name, file)
        with archive.open("win32/license.txt") as file:
            write_stream(root / "pywin32-LICENSE.txt", file)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("downloads", "baseline", "overlay"):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    lock = json.loads((args.baseline / "models.lock.json").read_text(encoding="utf-8-sig"))
    models = lock["models"]
    separation = models["separation"]
    files = {name: digest for name, digest in separation["files"].items()
             if name.startswith(("upstream-separation/python/", "upstream-separation/python-deps-mdxc/"))}
    if separation["executable"] not in files:
        raise ValueError("Baseline models.lock.json must lock the shared Python executable.")
    files.update({name: digest for name, digest in models["modnet"]["files"].items()
                  if name.startswith(("upstream-matte/python-deps/PIL/", "upstream-matte/python-deps/pillow-"))})

    root = args.overlay / "upstream-sam2"
    if root.exists():
        raise FileExistsError(root)
    args.overlay.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.overlay) as temporary:
        staged = Path(temporary) / root.name
        staged.mkdir()
        shutil.copyfile(args.downloads / WEIGHT, staged / WEIGHT)
        # Hash the staged weight once. Verify all archives before opening any of them.
        sources = {}
        for name, (source, expected) in ARTIFACTS.items():
            digest = sha256((staged if name == WEIGHT else args.downloads) / name)
            if digest != expected:
                raise ValueError(f"SHA-256 mismatch: {name}")
            sources[name] = {"source": source, "sha256": digest}
        sam_source(args.downloads, staged)
        dependencies(args.downloads, staged)
        (staged / "sources.json").write_text(json.dumps(sources, indent=2) + "\n", encoding="utf-8")
        for file in sorted(staged.rglob("*")):
            if file.is_file():
                files[file.relative_to(temporary).as_posix()] = ARTIFACTS[WEIGHT][1] if file == staged / WEIGHT else sha256(file)
        models["sam2"] = {
            "version": "2.1 Hiera Tiny (" + REVISION + ")",
            "source": ARTIFACTS[WEIGHT][0], "license": "Apache-2.0",
            "executable": separation["executable"], "weight": f"{root.name}/{WEIGHT}", "files": files,
        }
        manifest = Path(temporary) / "models.lock.json"
        manifest.write_text(json.dumps(lock, indent=2) + "\n", encoding="utf-8")
        staged.rename(root)
        manifest.replace(args.overlay / manifest.name)


if __name__ == "__main__":
    main()
