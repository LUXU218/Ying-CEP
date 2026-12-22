"""Frame lifetime, scheduling and byte-for-byte matting checks without model weights."""

import argparse
from contextlib import nullcontext, redirect_stderr, redirect_stdout
import errno
import importlib.util
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import current_thread
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
from PIL import Image

MEDIA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MEDIA))
import interpolate_fortuna as fortuna
import interpolate_rife as rife
import matte_guidance
import matte_postprocess as post
import track_subject as sam
import track_subject_matanyone as video


class SharedInputs(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.frames = [self.root / f"frame-{i:08d}.png" for i in range(1, 9)]
        for index, path in enumerate(self.frames):
            Image.new("RGB", (8, 8), (index, 0, 0)).save(path)
        self.manifest = self.root / "shots.json"
        self.spec = dict(input=str(self.root), output=str(self.root / "out"), count=8,
                         input_count=4, source_start=4, target_start=8, step_num=1, step_den=2,
                         positions=[0, 2, 3], source_frames=4)

    def test_shots_share_a_single_directory_scan_and_filter_before_scheduling(self):
        self.manifest.write_text(json.dumps([
            dict(input=str(self.root), output=str(self.root / "first"), count=8, input_count=4), self.spec
        ]))
        parser = argparse.ArgumentParser()
        args = argparse.Namespace(input=None, output=None, count=None, spans=self.manifest)
        for load in (lambda: fortuna.read_spans(args, parser), lambda: rife.read_spans(self.manifest, parser)):
            with patch.object(rife, "sequence_files", wraps=rife.sequence_files) as scan:
                first, second = load()
                scan.assert_called_once_with(self.root)
            self.assertEqual(first["frames"], self.frames[:4])
            self.assertEqual(second["frames"], [self.frames[i] for i in (4, 6, 7)])
            self.assertEqual(second["positions"], [0, 2, 3])
            self.assertEqual(second["source_start"], 4)

    def test_missing_frames_and_out_of_shot_positions_cannot_shift_references(self):
        for change in (dict(source_start=5), dict(input_count=True), dict(positions=[0, 4]),
                       dict(positions=[0, 1], source_frames=3), dict(positions=[1, 0]), dict(positions=[False, 3])):
            self.manifest.write_text(json.dumps([{**self.spec, **change}]))
            with redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                rife.read_spans(self.manifest, argparse.ArgumentParser())
        self.frames[4].rename(self.root / "frame-00000009.png")
        self.manifest.write_text(json.dumps([self.spec]))
        with redirect_stderr(StringIO()), self.assertRaises(SystemExit):
            rife.read_spans(self.manifest, argparse.ArgumentParser())

    def hold(self, output):
        output.mkdir()
        return rife.process_sequence(self.frames, output, [(2, 0)] * 2, 0, 2, SimpleNamespace(type="cpu"),
                                     None, None, link_inputs=True)

    def test_held_frames_survive_unlinking_the_temporary_input(self):
        output = self.root / "linked"
        with redirect_stdout(StringIO()) as progress:
            self.assertEqual(self.hold(output), 0)
        self.assertEqual(progress.getvalue().splitlines(), ["progress=1/2", "progress=2/2"])
        self.assertTrue(self.frames[2].samefile(output / "frame-00000002.png"))
        expected = self.frames[2].read_bytes()
        self.frames[2].unlink()
        self.assertEqual((output / "frame-00000001.png").read_bytes(), expected)

    def test_link_fallback_logs_unsupported_filesystem_and_propagates_disk_errors(self):
        with patch.object(rife.os, "link", side_effect=OSError(errno.EXDEV, "different drives")), \
                redirect_stderr(StringIO()) as log, redirect_stdout(StringIO()):
            self.hold(self.root / "copied")
        self.assertIn("different drives", log.getvalue())
        self.assertEqual((self.root / "copied/frame-00000002.png").read_bytes(), self.frames[2].read_bytes())
        with patch.object(rife.os, "link", side_effect=OSError(errno.ENOSPC, "full")), \
                patch.object(rife.shutil, "copyfile") as copy, self.assertRaisesRegex(OSError, "full"):
            self.hold(self.root / "full")
        copy.assert_not_called()


class MatteIO(unittest.TestCase):
    def test_failed_or_incomplete_batches_never_report_a_full_sequence(self):
        with patch.object(post, "save_rgba"), redirect_stdout(StringIO()) as log:
            with self.assertRaisesRegex(ValueError, "Incomplete PNG"):
                with post.PngWriter(2) as writer:
                    writer.submit("first.png", None, None)
            self.assertEqual(log.getvalue().splitlines(), ["progress=1/2"])

        def save(path, *args, **kwargs):
            if path == "first.png":
                raise OSError("first write failed")

        with patch.object(post, "save_rgba", save), redirect_stdout(StringIO()) as log:
            with self.assertRaisesRegex(OSError, "first write failed"):
                with post.PngWriter(3) as writer:
                    for name in ["first.png", "second.png", "third.png"]:
                        writer.submit(name, None, None)
            self.assertEqual(log.getvalue(), "")

    def test_source_opacity_preserves_every_byte_combination_and_never_mutates_inputs(self):
        a, b = np.indices((256, 256), dtype=np.uint8)
        expected = np.rint(a.astype(np.float32) * (b.astype(np.float32) / 255)).astype(np.uint8)
        a.flags.writeable = b.flags.writeable = False
        with patch.object(video, "np", np, create=True):
            np.testing.assert_array_equal(video._effective_alpha(a, b), expected)
        rgb = np.zeros((256, 256, 3), np.uint8)
        color, opacity = post.apply_matte_postprocess(rgb, a, b, clean_mist=False, decontaminate=False)
        self.assertIs(color, rgb)
        np.testing.assert_array_equal(opacity, expected)

    def test_dark_assist_matches_the_float_curve_and_ignores_invisible_pixels(self):
        rgb = np.zeros((64, 64, 3), np.uint8)
        rgb.reshape(-1, 3)[:256] = np.arange(256, dtype=np.uint8)[:, None]
        source = np.full((64, 64), 255, np.uint8)
        source[:4] = 0
        with patch.object(video, "np", np, create=True):
            lifted = video._enhance_dark_frame_for_hr(rgb, source)
        expected = (np.power(rgb.astype(np.float32) / 255, .52) * 255).round().astype(np.uint8)
        np.testing.assert_array_equal(lifted, expected)

    def test_contiguous_model_input_is_reused_without_changing_normalization_or_logits(self):
        spec = importlib.util.spec_from_file_location("onnx_io", MEDIA / "matte_onnx.py")
        cli = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, onnxruntime=Mock()):
            spec.loader.exec_module(cli)
        rgb = np.random.default_rng(41).integers(0, 256, (32, 32, 3), np.uint8)
        for mode in ("modnet", "birefnet"):
            session = Mock()
            session.get_inputs.return_value = [SimpleNamespace(shape=(1, 3, 32, 32), type="tensor(float)", name="x")]
            raw = np.linspace(-12, 12, 1024, dtype=np.float32).reshape(1, 1, 32, 32)
            raw.flags.writeable = False
            session.run.return_value = [raw]
            predict = cli.AlphaPredictor(session, mode).predict
            for image in (rgb, rgb[:, ::-1]):
                actual = predict(image)
                tensor = session.run.call_args.args[1]["x"]
                self.assertTrue(tensor.flags.c_contiguous)
                expected = image.astype(np.float32) / 255
                matte = raw.squeeze()
                if mode == "modnet":
                    expected = (expected - .5) / .5
                else:
                    expected -= np.array([.485, .456, .406], np.float32)
                    expected /= np.array([.229, .224, .225], np.float32)
                    matte = 1 / (1 + np.exp(-matte))
                np.testing.assert_array_equal(tensor, expected.transpose(2, 0, 1)[None])
                np.testing.assert_array_equal(actual, (np.clip(matte, 0, 1) * 255).round().astype(np.uint8))
            self.assertIs(session.run.call_args_list[0].args[1]["x"], tensor)

    def test_sam_prefetch_reuses_predictor_reads_and_commits_forward_then_reverse(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        folder = Path(root.name)
        out = folder / "out"
        out.mkdir()
        paths = [folder / f"frame-{i:08d}.png" for i in range(1, 6)]
        for i, path in enumerate(paths):
            Image.new("RGB", (8, 8), (i, 35, 99)).save(path)
        loader = SimpleNamespace(load_video_frames=None)
        predictor = Mock()
        predictor.init_state.side_effect = lambda *a, **k: loader.load_video_frames(image_size=8)[0]
        torch = SimpleNamespace(get_num_threads=lambda: 2, set_num_threads=Mock(), inference_mode=nullcontext)
        modules = {"torch": torch, "sam2": SimpleNamespace(sam2_video_predictor=loader),
                   "sam2.build_sam": SimpleNamespace(build_sam2_video_predictor=lambda *a, **k: predictor)}
        caller = current_thread()
        reads = []
        original = sam.read_sam_frame

        def read(path):
            self.assertIsNot(current_thread(), caller)
            reads.append(path)
            return original(path)

        def propagate(model, frames, start, reverse):
            for i in (range(start, -1, -1) if reverse else range(start, len(paths))):
                if not (i == start and reverse):
                    self.assertEqual(frames[i].getpixel((0, 0))[0], i)
                yield i, None, {(0, 0): SimpleNamespace(numpy=lambda: np.full((8, 8), 10, np.float32))}

        args = ["track_subject.py", str(folder / "model.pt"), str(folder), str(out), "--no-decontaminate"]
        with patch.dict(sys.modules, modules), patch.object(sys, "argv", args), patch.object(sys, "path", sys.path.copy()), \
                patch.object(sam, "load_prompts", return_value=[dict(frame_index=2, box=[0, 0, 7, 7])]), \
                patch.object(matte_guidance, "normalized_rgb", side_effect=lambda image, *a: image), \
                patch.object(matte_guidance, "propagate", propagate), patch.object(sam, "read_sam_frame", read), \
                redirect_stdout(StringIO()) as log:
            sam.main()
        self.assertEqual(reads, [paths[i] for i in (2, 3, 4, 1, 0)])
        self.assertEqual(log.getvalue().splitlines(), [f"progress={i}/5" for i in range(1, 6)])
        for i, path in enumerate(paths):
            with Image.open(out / path.name) as result:
                self.assertEqual(result.getpixel((0, 0)), (i, 35, 99, 255))


class InterpolationFailure(unittest.TestCase):
    def test_short_schedule_cannot_be_reported_as_a_complete_shot(self):
        with patch.object(rife.shutil, "copyfile"), redirect_stdout(StringIO()) as log:
            with self.assertRaisesRegex(ValueError, "wrote 1 of 2"):
                rife.process_sequence(["a"], Path("out"), [(0, 0)], 3, 8,
                                      SimpleNamespace(type="cpu"), None, None, count=2)
        self.assertEqual(log.getvalue().splitlines(), ["progress=4/8"])

    def test_write_error_surfaces_even_if_prediction_raises_before_the_queue_drains(self):
        from threading import Event
        started = Event()
        release = Event()

        def copy(source, target):
            started.set()
            self.assertTrue(release.wait(3))
            raise OSError("disk full")

        def infer(*args):
            self.assertTrue(started.wait(3))
            release.set()
            raise RuntimeError("inference failed")

        with patch.object(rife.shutil, "copyfile", copy), patch.object(rife, "decode_rgb", return_value=1), \
                redirect_stdout(StringIO()) as log, self.assertRaisesRegex(OSError, "disk full") as caught:
            rife.process_sequence(["a", "b"], Path("out"), [(0, 0), (0, .5)], 0, 2,
                                  SimpleNamespace(type="cpu"), lambda value: value, infer)
        self.assertIsInstance(caught.exception.__context__, RuntimeError)
        self.assertEqual(log.getvalue(), "")
