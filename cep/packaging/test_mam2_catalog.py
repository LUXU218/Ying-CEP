"""核对 MAM2 的官方来源、依赖关系和随管理器发布的配置包。"""
import json
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

if __package__:
    from . import mam2_catalog as catalog
else:
    import mam2_catalog as catalog


class Mam2CatalogTests(unittest.TestCase):
    def setUp(self):
        self.files = {"matte/weights/" + item["filename"]: item["sha256"] for item in catalog.CHECKPOINTS}

    def test_official_weights_are_opt_in_and_pinned(self):
        items = catalog.checkpoints(self.files)
        self.assertEqual([p["filename"] for p in items], ["mam2_main.pt", "mam2_matter.pth"])
        prefix = ("https://huggingface.co/Chenyi007/Matting-Anything-2/resolve/"
                  "0e0a8d0d9034b00c4baca88f1a0bb1397e724905/")
        for spec in items:
            self.assertEqual(spec["urls"], [prefix + spec["filename"]])
            self.assertFalse(spec["defaultSelected"] or spec["required"])
            self.assertEqual(spec["verifyFiles"], [
                {"path": "matte/weights/" + spec["filename"], "sha256": spec["sha256"]}])
            self.assertEqual(spec["archiveBytes"], spec["installedBytes"])

    def test_each_weight_must_match_the_locked_version(self):
        for key in self.files:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "权重与发布者版本不符"):
                catalog.checkpoints({**self.files, key: "0" * 64})

    def test_modified_lock_is_rejected_before_building(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock = Path(tmp) / catalog.LOCK
            lock.write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "清单与已核验的运行库不匹配"):
                catalog.read_lock(lock)

    def test_manager_rejects_incomplete_dependencies_and_extra_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root, version = Path(tmp), "1.2.3"
            (root / "packages").mkdir()
            config = root / "packages" / f"aeloc-cep-{version}-pack-mam2.zip"
            with ZipFile(config, "x") as z:
                z.writestr(catalog.LOCK, b"{}")
                z.writestr("mam2_main.pt", b"unexpected")
            parts = []
            for number in range(1, catalog.PARTS + 1):
                filename = f"Ying-CEP-{version}-MAM2-Runtime-{number}.zip"
                parts.append({"id": f"runtime-mam2-{number}", "filename": filename,
                              "urls": [catalog.RELEASE + version + "/" + filename]})
            deps = parts + catalog.checkpoints(self.files)
            feature = {"id": "pack-mam2", "requires": [p["id"] for p in deps], "urls": [],
                       "filename": config.name, "sha256": catalog.mc.sha256_file(config),
                       "defaultSelected": False, "required": False}

            def verify(packages, reason):
                data = {"version": version, "mirrors": [], "packages": [feature, *packages]}
                (root / "installer-catalog.json").write_text(json.dumps(data), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, reason):
                    catalog.check_manager(root, version)

            verify(deps[1:], "管理器清单不匹配")
            verify(deps[:-1], "管理器清单不匹配")
            verify([{**parts[0], "urls": []}, *deps[1:]], "运行库下载地址不匹配")
            verify(deps, "只允许包含已核验的模型清单")
