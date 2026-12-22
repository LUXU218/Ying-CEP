"""验证 modular_catalog.py 的分包归类、零重复/零遗漏、ZIP64 打包与清单一致性。"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import modular_catalog as mc


def write_bytes(root: Path, rel: str, content: bytes = b"payload") -> Path:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    return target


class ModularCatalogTests(unittest.TestCase):
    def _build_fixture_tree(self, base: Path) -> tuple[Path, Path, Path, Path]:
        core = base / "core"
        media = base / "media"
        models = base / "models"
        vc = base / "VC_redist.x64.exe"
        vc.write_bytes(b"MZ-vc-redist")

        # Core CEP files (including FFmpeg & excluded noise that must not leak into core)
        write_bytes(core, "CSXS/manifest.xml", b"<ExtensionManifest/>")
        write_bytes(core, "index.html", b"<!doctype html>")
        write_bytes(core, "local/index.cjs", b"module.exports = {};")
        write_bytes(core, "runtime/media/ffmpeg.exe", b"ffmpeg")
        write_bytes(core, "runtime/media/ffprobe.exe", b"ffprobe")
        write_bytes(core, "runtime/media/avcodec-62.dll", b"dll")
        # Should be filtered out from core-cep
        write_bytes(core, "runtime/media/asr/should-not-pack.gguf", b"ignored")
        write_bytes(core, "runtime/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf", b"ignored")
        write_bytes(core, "META-INF/signatures.xml", b"old-sig")

        # Media lock files & all model buckets
        write_bytes(media, "models.lock.json", b'{"models":{}}')
        write_bytes(media, "models.svfi.lock.json", b'{"schemaVersion":1,"models":{}}')
        write_bytes(media, "models.asr.lock.json", b'{"schemaVersion":1,"preferred":"qwen3Asr","models":{}}')
        write_bytes(media, "models.matte.lock.json", b'{"schemaVersion":1,"preferred":"mam2","models":{}}')
        write_bytes(media, "upstream-interpolation.inventory.json", b'{"files":{}}')
        write_bytes(media, "ffmpeg.exe", b"ffmpeg-in-media-ignored")

        write_bytes(media, "asr/audiocpp_cli.exe", b"asr-exe")
        write_bytes(media, "asr/qwen3-asr-0.6b-q8_0.gguf", b"asr-gguf")
        write_bytes(media, "asr/qwen3-forced-aligner-0.6b-q8_0.gguf", b"align-gguf")
        write_bytes(media, "upstream-whisper/cli/Release/whisper-cli.exe", b"whisper")

        write_bytes(media, "upstream-separation/python/python.exe", b"py-cpu")
        write_bytes(media, "upstream-separation/python-deps-mdxc/pkg/a.py", b"pkg")
        write_bytes(media, "upstream-separation/vocals_mel_band_roformer.ckpt", b"roformer-ckpt")
        write_bytes(media, "upstream-separation/vocals_mel_band_roformer.yaml", b"roformer-yaml")

        write_bytes(media, "upstream-matte/python/python.exe", b"py-matte")
        write_bytes(media, "upstream-matte/lama_fp32.onnx", b"lama")
        write_bytes(media, "upstream-matte/birefnet-lite-matting-512-fp16.ready.onnx", b"birefnet")
        write_bytes(media, "upstream-sam2/sam2.1_hiera_tiny.pt", b"sam2")
        write_bytes(media, "matte/weights/mam2_main.pt", b"mam2-main")
        write_bytes(media, "matte/weights/mam2_matter.pth", b"mam2-matter")

        write_bytes(media, "upstream-main/realesrgan/realesrgan-ncnn-vulkan.exe", b"esrgan")
        write_bytes(media, "upstream-rife/rife/rife-ncnn-vulkan.exe", b"rife-ncnn")
        write_bytes(media, "svfi/realcugan/realcugan-ncnn-vulkan.exe", b"cugan")
        write_bytes(media, "svfi/pg104/weights/fusionnet.pkl", b"pg104")
        write_bytes(media, "svfi/practical-rife-4.26/train_log/flownet.pkl", b"rife426")
        write_bytes(media, "svfi/upstream-interpolation/python/python.exe", b"py-cuda")

        # LLM models
        write_bytes(models, "llama/llama-server.exe", b"llama")
        write_bytes(models, "llama-vulkan/ggml-vulkan.dll", b"vulkan")
        write_bytes(models, "llm.lock.json", b'{"files":{}}')
        write_bytes(models, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf", b"qwen-4b")
        write_bytes(models, "Qwen-LICENSE", b"Apache-2.0")

        return core, media, models, vc

    def test_full_modular_build_and_zero_overlap(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            core, media, models, vc = self._build_fixture_tree(base)
            out = base / "dist"
            catalog = mc.build_catalog(
                version="12.16.0-test",
                output_dir=out,
                core_dir=core,
                core_zxp=None,
                media_dir=media,
                models_dir=models,
                mirrors=mc.parse_mirrors(["国内镜像=https://cn.example/cep/", "GitHub=https://gh.example/cep/"], "12.16.0-test"),
                vc_redist=vc,
                vc_version="14.44.35211.00",
                dry_run=False,
            )

            self.assertEqual(catalog["schemaVersion"], 1)
            self.assertEqual(len(catalog["packages"]), 13)
            self.assertIsNotNone(catalog["vcRedist"])
            self.assertTrue((out / "installer-catalog.json").is_file())
            self.assertTrue((out / "catalog-verification.json").is_file())

            by_id = {p["id"]: p for p in catalog["packages"]}
            # Confirm core excludes big models & keeps ffmpeg
            with ZipFile(out / "packages" / by_id["core-cep"]["filename"]) as zf:
                names = set(zf.namelist())
                self.assertIn("CSXS/manifest.xml", names)
                self.assertIn("runtime/media/ffmpeg.exe", names)
                self.assertNotIn("runtime/media/asr/should-not-pack.gguf", names)
                self.assertNotIn("runtime/models/Qwen3-4B-Instruct-2507-Q4_K_M.gguf", names)

            # Confirm zero overlap across mediaModelsRoot packages and sha256 matches
            seen_media: set[str] = set()
            for pkg in catalog["packages"]:
                archive = out / "packages" / pkg["filename"]
                self.assertEqual(mc.sha256_file(archive), pkg["sha256"])
                self.assertEqual(len(pkg["urls"]), 2)
                if pkg["target"] == "mediaModelsRoot":
                    with ZipFile(archive) as zf:
                        for name in zf.namelist():
                            self.assertNotIn(name, seen_media, f"Duplicate media path {name} in {pkg['id']}")
                            seen_media.add(name)

            self.assertIn("svfi/upstream-interpolation/python/python.exe", seen_media)
            self.assertIn("asr/qwen3-asr-0.6b-q8_0.gguf", seen_media)
            self.assertIn("matte/weights/mam2_main.pt", seen_media)
            self.assertIn("upstream-matte/lama_fp32.onnx", seen_media)
            self.assertIn("upstream-separation/vocals_mel_band_roformer.ckpt", seen_media)

    def test_matte_v2_packages_load_from_extracted_dependencies(self) -> None:
        lock = "models.matte-v2.lock.json"
        video = "matte-v2/matanyone/"
        hr = "matte-v2/birefnet-hr/"
        weights = [video + "matanyone.pth", hr + "model.safetensors"]
        self.assertEqual(mc.classify_media_file(lock), "runtime-media-locks")
        for name in weights:
            self.assertEqual(mc.classify_media_file(name), "pack-matte-cuda")

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            core, media, models, _ = self._build_fixture_tree(base)
            out = base / "dist"
            for name in [lock, *weights]:
                write_bytes(core, "runtime/media/" + name)
            exe = "svfi/upstream-interpolation/python/python.exe"
            config = "matte/source/configs/inference.yaml"
            manifest = "upstream-interpolation.inventory.json"
            runtime = "svfi/upstream-interpolation/python/torch.dll"
            digest = mc.sha256_file(write_bytes(media, runtime))
            write_bytes(media, manifest, json.dumps({"files": {runtime: digest}}).encode())
            write_bytes(media, config)

            def entry(weight, folder, sources):
                paths = [exe, config, manifest, weight]
                write_bytes(media, weight)
                for source in sources:
                    write_bytes(media, folder + source)
                    paths.append(folder + source)
                return dict(executable=exe, config=config, weight=weight, runtimeManifest=manifest,
                            source="fixture", license="fixture", version="1",
                            files={name: mc.sha256_file(media / name) for name in paths})

            video_entry = entry(weights[0], video, [
                "matanyone/inference/inference_core.py", "matanyone/model/matanyone.py",
                "matanyone/config/eval_matanyone_config.yaml", "matanyone/config/model/base.yaml", "imageio/__init__.py"])
            hr_entry = entry(weights[1], hr, ["birefnet.py", "BiRefNet_config.py", "kornia/__init__.py"])
            data = dict(schemaVersion=1, models=dict(matanyone=video_entry, birefnetHr=hr_entry))
            write_bytes(media, lock, json.dumps(data).encode())
            args = dict(version="test", output_dir=out, core_dir=core, core_zxp=None, media_dir=media,
                        models_dir=models, mirrors=[], vc_redist=None, vc_version=None)
            catalog = mc.build_catalog(**args)
            packages = {pkg["id"]: pkg for pkg in catalog["packages"]}
            with ZipFile(out / "packages" / packages["core-cep"]["filename"]) as archive:
                for name in [lock, *weights]:
                    self.assertNotIn("runtime/media/" + name, archive.namelist())
            installed = base / "installed"
            pending = {"pack-matte-cuda"}
            extracted = set()
            while pending:
                key = pending.pop()
                pkg = packages[key]
                with ZipFile(out / "packages" / pkg["filename"]) as archive:
                    archive.extractall(installed)
                extracted.add(key)
                pending.update(set(pkg["requires"]) - extracted)
            for name in [lock, *weights]:
                pkg = packages[mc.classify_media_file(name)]
                self.assertIn({"path": name, "sha256": mc.sha256_file(media / name)}, pkg["verifyFiles"])
            script = "console.log(JSON.stringify(require(process.argv[1]).createModels(process.argv[2]).features))"
            module = Path(__file__).resolve().parents[1] / "media/models.cjs"
            features = json.loads(subprocess.check_output(["node", "-e", script, module, installed]))
            for key in ("matanyone", "birefnetHr", "matteVideoFine", "matteSubject"):
                self.assertTrue(features[key]["available"], features[key])
            # 篡改权重内容而保持锁文件不变时，打包器必须直接拒绝（防止锁与权重脱节）
            write_bytes(media, weights[1], b"tampered-weights-content")
            with self.assertRaisesRegex(ValueError, "SHA-256.*model.safetensors"):
                mc.build_catalog(**args, dry_run=True)
            (media / weights[1]).unlink()
            with self.assertRaisesRegex(ValueError, "models.matte-v2.lock.json.*model.safetensors"):
                mc.build_catalog(**args, dry_run=True)

    def test_signed_core_rejects_bundled_matte_v2(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "core.zxp"
            with ZipFile(archive, "w") as zf:
                zf.writestr("runtime/media/matte-v2/matanyone/matanyone.pth", b"weights")
            with self.assertRaisesRegex(ValueError, "matte-v2"):
                mc.inspect_zxp(archive)

    def test_offline_catalog_does_not_invent_remote_model_urls(self) -> None:
        self.assertEqual(mc.parse_mirrors([], "12.22.2"), [])

    def test_core_cannot_hide_model_in_layer_helper(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "core.zxp"
            with ZipFile(archive, "w") as zf:
                zf.writestr("runtime/layers/lama_fp32.onnx", b"weights")
            with self.assertRaisesRegex(ValueError, "lama_fp32"):
                mc.inspect_zxp(archive)

    def test_transitions_pack_dependencies_and_install_combinations(self) -> None:
        lock = "models.transitions.lock.json"
        weight = "upstream-transnetv2/transnetv2.onnx"
        py_exe = "upstream-matte/python/python.exe"
        py_dep = "upstream-matte/python-deps/onnxruntime/__init__.py"
        self.assertEqual(mc.classify_media_file(lock), "runtime-media-locks")
        self.assertEqual(mc.classify_media_file(weight), "pack-transitions")
        self.assertEqual(mc.classify_media_file(py_exe), "runtime-onnx-cpu")
        self.assertEqual(mc.classify_media_file(py_dep), "runtime-onnx-cpu")
        self.assertEqual(
            mc.classify_media_file("upstream-matte/birefnet-lite-matting-512-fp16.ready.onnx"),
            "pack-matte-basic",
        )

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            core, media, models, _ = self._build_fixture_tree(base)
            out = base / "dist"
            write_bytes(core, "runtime/media/" + lock)
            write_bytes(core, "runtime/media/" + weight)
            write_bytes(media, weight, b"mock-transnetv2-onnx")
            write_bytes(media, "upstream-transnetv2/LICENSE", b"MIT")
            write_bytes(media, py_dep, b"# onnxruntime")
            t_files = [py_exe, py_dep, weight, "upstream-transnetv2/LICENSE"]
            lock_data = {
                "schemaVersion": 1,
                "models": {
                    "transnetv2": {
                        "version": "TransNetV2 ONNX (fixture)",
                        "source": "fixture",
                        "license": "MIT",
                        "executable": py_exe,
                        "weight": weight,
                        "files": {name: mc.sha256_file(media / name) for name in t_files},
                    }
                },
            }
            write_bytes(media, lock, json.dumps(lock_data).encode())

            args = dict(
                version="test",
                output_dir=out,
                core_dir=core,
                core_zxp=None,
                media_dir=media,
                models_dir=models,
                mirrors=[],
                vc_redist=None,
                vc_version=None,
            )
            catalog = mc.build_catalog(**args)
            packages = {pkg["id"]: pkg for pkg in catalog["packages"]}
            self.assertEqual(len(catalog["packages"]), 14)
            with ZipFile(out / "packages" / packages["core-cep"]["filename"]) as archive:
                self.assertNotIn("runtime/media/" + lock, archive.namelist())
                self.assertNotIn("runtime/media/" + weight, archive.namelist())

            def extract_with_deps(root_dir: Path, start_ids: set[str]) -> set[str]:
                pending = set(start_ids)
                extracted: set[str] = set()
                while pending:
                    key = pending.pop()
                    pkg = packages[key]
                    with ZipFile(out / "packages" / pkg["filename"]) as archive:
                        archive.extractall(root_dir)
                    extracted.add(key)
                    pending.update(set(pkg["requires"]) - extracted)
                return extracted

            module = Path(__file__).resolve().parents[1] / "media/models.cjs"
            probe_js = "console.log(JSON.stringify(require(process.argv[1]).createModels(process.argv[2]).features))"

            # 组合 1：仅安装基础增强（未装 TransNetV2），应正常回退且不报损坏
            dir_enhance_only = base / "inst-enhance-only"
            used1 = extract_with_deps(dir_enhance_only, {"pack-enhance-basic"})
            self.assertNotIn("pack-transitions", used1)
            feat1 = json.loads(subprocess.check_output(["node", "-e", probe_js, module, dir_enhance_only]))
            self.assertFalse(feat1["transnetv2"]["available"])
            self.assertFalse(feat1["transnetv2"].get("broken", False))

            # 组合 2：安装基础增强 + TransNetV2
            dir_both = base / "inst-enhance-transitions"
            extract_with_deps(dir_both, {"pack-enhance-basic", "pack-transitions"})
            feat2 = json.loads(subprocess.check_output(["node", "-e", probe_js, module, dir_both]))
            self.assertTrue(feat2["transnetv2"]["available"], feat2["transnetv2"])

            # 组合 3：仅安装 TransNetV2，不安装抠图模型（不拉取 pack-matte-basic / BiRefNet / SAM2）
            dir_trans_only = base / "inst-trans-only"
            used3 = extract_with_deps(dir_trans_only, {"pack-transitions"})
            self.assertIn("runtime-onnx-cpu", used3)
            self.assertNotIn("pack-matte-basic", used3)
            self.assertFalse((dir_trans_only / "upstream-sam2/sam2.1_hiera_tiny.pt").exists())
            feat3 = json.loads(subprocess.check_output(["node", "-e", probe_js, module, dir_trans_only]))
            self.assertTrue(feat3["transnetv2"]["available"], feat3["transnetv2"])

            # 组合 4：签名 ZXP 包含 upstream-transnetv2 时必须拒绝；篡改权重时 build_catalog 必须拒绝
            bad_zxp = base / "bad-trans.zxp"
            with ZipFile(bad_zxp, "w") as zf:
                zf.writestr("runtime/media/" + weight, b"weights")
            with self.assertRaisesRegex(ValueError, "upstream-transnetv2"):
                mc.inspect_zxp(bad_zxp)

            write_bytes(media, weight, b"tampered-transnetv2")
            with self.assertRaisesRegex(ValueError, "SHA-256.*transnetv2.onnx"):
                mc.build_catalog(**args, dry_run=True)

    def test_unknown_media_dir_fails_closed(self) -> None:
        with self.assertRaises(ValueError):
            mc.classify_media_file("unknown-folder/model.bin")

    def test_lock_errors_leave_published_files_untouched(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            core, media, models, vc = self._build_fixture_tree(base)
            out = base / "dist"
            old = write_bytes(out, "packages/aeloc-cep-test-core-cep.zip", b"previous")
            args = dict(version="test", output_dir=out, core_dir=core, core_zxp=None,
                        media_dir=media, models_dir=models, mirrors=[], vc_redist=vc, vc_version=None)
            for bad in (None, "malformed", {"sha256": "0" * 64}):
                lock = {"files": {r"llama\llama-server.exe": bad}}
                write_bytes(models, "llm.lock.json", json.dumps(lock).encode("utf-8-sig"))
                with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "SHA-256.*llama-server.exe"):
                    mc.build_catalog(**args)
                self.assertEqual(old.read_bytes(), b"previous")
                self.assertEqual(list((out / "packages").iterdir()), [old])
                self.assertFalse((out / "installer-catalog.json").exists())

    def test_output_cannot_repackage_inputs_or_overwrite_components(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            core, media, models, _ = self._build_fixture_tree(base)
            vc = write_bytes(base, "aeloc-cep-test-core-cep.zip", b"fake-vc")
            args = dict(version="test", core_dir=core, core_zxp=None, media_dir=media,
                        models_dir=models, mirrors=[], vc_version=None)
            for root in (core, models, media):
                with self.subTest(root=root), self.assertRaisesRegex(ValueError, "输出目录"):
                    mc.build_catalog(**args, output_dir=root / "dist", vc_redist=None)
            with self.assertRaisesRegex(ValueError, "运行库.*重名"):
                mc.build_catalog(**args, output_dir=base / "dist", vc_redist=vc)
            self.assertFalse((base / "dist").exists())

    def test_signed_core_windows_paths_and_model_boundaries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            zxp = Path(tmp) / "core.zxp"
            for name in ("../a", "C:/a", r"CSXS\MANIFEST.xml", "runtime/models/llama/server.exe",
                         "runtime/models/模型.GGUF", "Runtime/Media/MATTE-V2/weights.pt"):
                with ZipFile(zxp, "w") as zf:
                    zf.writestr("CSXS/manifest.xml", b"manifest")
                    zf.writestr(name, b"invalid")
                with self.subTest(name=name), self.assertRaises(ValueError):
                    mc.inspect_zxp(zxp)

    def test_signed_core_metadata_matches_archived_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            core, media, models, vc = self._build_fixture_tree(base)
            out, zxp = base / "分包 目录", base / "core.zxp"
            with ZipFile(zxp, "w") as zf:
                zf.write(core / "CSXS/manifest.xml", "CSXS/manifest.xml")
                zf.writestr("META-INF/signatures.xml", b"signature")
            catalog = mc.build_catalog(version="test", output_dir=out, core_dir=None, core_zxp=zxp,
                                       media_dir=media, models_dir=models, mirrors=[], vc_redist=vc, vc_version=None)
            self.assertEqual(catalog, json.loads((out / "installer-catalog.json").read_text(encoding="utf-8")))
            self.assertEqual(catalog["vcRedist"]["sha256"], mc.sha256_file(vc))
            for package in catalog["packages"]:
                path = out / "packages" / package["filename"]
                self.assertEqual(package["archiveBytes"], path.stat().st_size)
                self.assertNotIn("verifyHints", package)
                if package["id"] == "core-cep":
                    self.assertEqual(path.read_bytes(), zxp.read_bytes())
                    self.assertEqual(package["verifyFiles"], [
                        {"path": "CSXS/manifest.xml", "sha256": mc.sha256_file(core / "CSXS/manifest.xml")}])
                with ZipFile(path) as zf:
                    self.assertEqual(package["installedBytes"], sum(info.file_size for info in zf.infolist()))
                    self.assertEqual(package["fileCount"], len(zf.infolist()))

    def test_payload_streaming_and_prepared_inventory(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            args = Namespace(archive=base / "runtime.zip", inventory=base / "清单.json", tracking=None,
                             media=base / "media", models=base / "models")
            write_bytes(args.media, "upstream-main/中文.txt", b"data")
            write_bytes(args.media, "asr/speech.gguf", b"speech")
            write_bytes(args.models, "demo.gguf", b"weights")
            with patch.object(json, "dump", side_effect=OSError("disk full")), self.assertRaises(OSError):
                mc.archive.payload(args)
            self.assertFalse(args.archive.exists())
            self.assertFalse(args.inventory.exists())
            mc.archive.payload(args)
            mc.archive.verify_payload(args)
            with ZipFile(args.archive) as zf:
                self.assertEqual(zf.getinfo("runtime/models/demo.gguf").compress_type, ZIP_STORED)
                self.assertEqual(zf.read("runtime/media/asr/speech.gguf"), b"speech")
                self.assertEqual(zf.getinfo("runtime/media/upstream-main/中文.txt").compress_type, ZIP_DEFLATED)
            data = json.loads(args.inventory.read_text(encoding="utf-8"))
            for bad in (data[:1], data + data, data + [{"path": "missing", "sha256": "0" * 64}],
                        [{**data[0], "sha256": "0" * 64}, *data[1:]]):
                args.inventory.write_text(json.dumps(bad), encoding="utf-8-sig")
                with self.subTest(inventory=bad), self.assertRaises(ValueError):
                    mc.archive.verify_payload(args)
            args.inventory.write_text(json.dumps(data), encoding="utf-8-sig")
            with ZipFile(args.archive, "a") as zf:
                zf.writestr("host/", b"")
            with self.assertRaisesRegex(ValueError, "host"):
                mc.archive.verify_payload(args)

    def test_preview_and_package_specs_share_ids_and_dependency_graph(self) -> None:
        path = Path(__file__).with_name("installer-preview.json")
        preview = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(preview["schemaVersion"], 1)
        ids = [entry["id"] for entry in preview["packages"]]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertEqual(ids, list(mc.SPEC_BY_ID))
        for entry in preview["packages"]:
            self.assertFalse(entry["sha256"])
            for dep in entry["requires"] + entry["optionalCudaRequires"]:
                self.assertIn(dep, ids)
            self.assertNotIn(entry["id"], entry["requires"])


if __name__ == "__main__":
    unittest.main()
