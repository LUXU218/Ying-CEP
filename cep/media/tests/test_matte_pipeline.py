"""Check seed ordering, bounded PNG I/O and numerical equivalence independently of model files."""

from contextlib import redirect_stdout
import importlib.util
from io import StringIO
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import cv2
import numpy as np
from PIL import Image

MEDIA = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MEDIA))
import matte_postprocess as post
import track_subject_matanyone as tracker


class PipelineTests(unittest.TestCase):
    def run_cli(self, alphas, *flags):
        spec = importlib.util.spec_from_file_location("matte_cli", MEDIA / "matte_onnx.py")
        cli = importlib.util.module_from_spec(spec)
        runtime = Mock()
        runtime.get_available_providers.return_value = ["DmlExecutionProvider", "CPUExecutionProvider"]
        with patch.dict(sys.modules, onnxruntime=runtime):
            spec.loader.exec_module(cli)
        session = runtime.InferenceSession.return_value
        session.get_providers.return_value = runtime.get_available_providers.return_value
        session.get_inputs.return_value = [SimpleNamespace(shape=[1, 3, 16, 16], name="image", type="tensor(float)")]
        session.run.return_value = [np.full((1, 1, 16, 16), 12, dtype=np.float32)]
        paths = [Path(f"frame-{i+1:08d}.png") for i in range(len(alphas))]
        outputs = {}

        def read(path):
            return Image.new("RGBA", (16, 16), (20, 80, 200, alphas[paths.index(path)]))

        def save(path, rgb, alpha, **options):
            self.assertEqual(options["compress_level"], 1)
            outputs[path.name] = int(alpha[0, 0])

        args = ["matte_onnx.py", "birefnet", "weight", ".", ".", *flags]
        log = StringIO()
        with patch.object(sys, "argv", args), patch.object(Path, "glob", return_value=paths), \
                patch.object(Image, "open", side_effect=read), patch.object(post, "save_rgba", side_effect=save), \
                redirect_stdout(log):
            cli.main()
        runtime.InferenceSession.assert_called_once()
        options = runtime.InferenceSession.call_args.kwargs["sess_options"]
        self.assertFalse(options.enable_mem_pattern)
        self.assertTrue(options.enable_mem_reuse)
        self.assertIs(options.graph_optimization_level, runtime.GraphOptimizationLevel.ORT_ENABLE_ALL)
        return session.run.call_count, outputs, log.getvalue().splitlines()

    def test_independent_candidates_preserve_single_seed_tta_and_alpha_statistics(self):
        runs, outputs, lines = self.run_cli([255, 0, 64], "--seed-candidates", "1,2,0")
        self.assertEqual(runs, 6)
        self.assertEqual([line for line in lines if line.startswith("seed_")], [
            "seed_candidate=1", "seed_pixels=0 seed_peak=0",
            "seed_candidate=2", "seed_pixels=0 seed_peak=64",
            "seed_candidate=0", "seed_pixels=256 seed_peak=255",
        ])
        self.assertEqual(outputs, {"frame-00000001.png": 255, "frame-00000002.png": 0, "frame-00000003.png": 64})
        self.assertEqual(lines[-1], "progress=3/3")
        self.assertEqual(self.run_cli([64], "--seed-only"), (
            2, {"frame-00000001.png": 64}, ["seed_pixels=0 seed_peak=64", "progress=1/1"]))
        self.assertEqual(self.run_cli([0, 64, 255], "--seed-only")[0], 3)

    def test_fade_in_can_stop_at_a_soft_peak_or_require_solid_pixels(self):
        for stop, expected in (("peak", 2), ("pixels", 3)):
            runs, outputs, lines = self.run_cli([37, 38, 128, 255], "--seed-candidates", "--seed-stop", stop)
            self.assertEqual(runs, 2 * expected)
            self.assertEqual(len(outputs), expected)
            self.assertEqual(lines[-1], f"progress={expected}/{expected}")

    def test_prefetch_is_ordered_and_propagates_decode_errors(self):
        with post.prefetch_frames([3, 2, 1, 0], lambda i: 6 // i) as frames:
            self.assertEqual([next(frames) for _ in range(3)], [2, 3, 6])
            with self.assertRaises(ZeroDivisionError):
                next(frames)

    def test_last_png_error_prevents_success(self):
        with patch.object(post, "save_rgba", side_effect=OSError("disk full")):
            with self.assertRaisesRegex(OSError, "disk full"):
                with post.PngWriter(1) as writer:
                    writer.submit("alpha.png", None, None)
            self.assertEqual(writer.written, 0)

    def test_subpixel_shift_and_feather_preserve_the_original_float32_filter_order(self):
        alpha = np.random.default_rng(45).integers(0, 256, (81, 153), dtype=np.uint8)
        original = alpha.copy()
        for shift in (-3, -1.25, -0.6, 0, .35, 1.75, 3):
            op = cv2.erode if shift < 0 else cv2.dilate
            lo, hi = int(abs(shift)), int(np.ceil(abs(shift)))
            frac = abs(shift) - lo

            def plane(radius):
                size = 2 * radius + 1
                kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (size, size))
                return op(alpha, kernel).astype(np.float32) / 255.0

            expected = plane(lo) * (1 - frac) + plane(hi) * frac
            if shift:
                expected = cv2.GaussianBlur(expected, (0, 0), .45, borderType=cv2.BORDER_REPLICATE)
            expected = cv2.GaussianBlur(expected, (0, 0), 1.3, borderType=cv2.BORDER_REPLICATE)
            actual = post.refine_alpha(alpha, edge_shift=shift, feather=2, clean_mist=False)
            np.testing.assert_array_equal(actual, expected)
        np.testing.assert_array_equal(alpha, original)

    def test_cross_frame_best_matches_are_symmetric_and_include_empty_frames(self):
        tracker.np = np
        frames = {}
        for i in (0, 1, 2, 3):
            alpha = np.zeros((90, 160), np.uint8)
            if i != 3:
                shift = 5 if i == 1 else 0
                alpha[11:63, 40+shift:78+shift] = 255
                alpha[15:39, 120:138] = 255
            frames[i] = tracker._extract_logical_clusters(alpha, None, cv2)
        with patch.object(tracker, "_cluster_match", wraps=tracker._cluster_match) as match:
            tracker._temporal_support(frames)
            self.assertEqual(match.call_count, 6)
        for index, clusters in frames.items():
            for cluster in clusters:
                scores = [max((tracker._cluster_match(cluster, c) for c in other), default=0)
                          for j, other in frames.items() if j != index]
                self.assertAlmostEqual(cluster["temporal_support"], float(np.mean(scores)), places=14)


if __name__ == "__main__":
    unittest.main()
