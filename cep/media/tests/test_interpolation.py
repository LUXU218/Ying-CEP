"""CPU-only checks for frame scheduling, bounded I/O and CUDA precision recovery."""

from contextlib import redirect_stderr, redirect_stdout
from fractions import Fraction
from io import StringIO
from pathlib import Path
import sys
from threading import Event, current_thread
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import interpolate_fortuna as fortuna
import interpolate_rife as rife


class PrecisionTest(unittest.TestCase):
    def setUp(self):
        self.torch = Mock()
        self.torch.cuda.get_device_capability.return_value = (8, 9)
        self.torch.OutOfMemoryError = type("OutOfMemoryError", (RuntimeError,), {})
        self.torch.isfinite.return_value.all.return_value.to.return_value.item.side_effect = lambda: self.finite
        self.finite = True

    def test_supported_half_and_cpu(self):
        rife.configure_cuda(self.torch, 200)
        self.assertIs(self.torch.backends.cuda.matmul.allow_tf32, True)
        self.assertIs(self.torch.backends.cudnn.allow_tf32, True)
        self.assertIs(self.torch.backends.cudnn.benchmark, True)
        rife.configure_cuda(self.torch, 2)
        self.assertIs(self.torch.backends.cudnn.benchmark, False)
        for cuda in [True, False]:
            forward = Mock(return_value=SimpleNamespace(is_cuda=cuda))
            self.assertIs(rife.Precision(self.torch, cuda).run(forward, lambda x: x), forward.return_value)
            forward.assert_called_once_with(cuda)

    def test_failed_frame_is_retried_and_stays_fp32(self):
        for failure in [RuntimeError("operation not implemented for Half"), self.torch.OutOfMemoryError(), None]:
            policy = rife.Precision(self.torch, True)
            calls = []

            def forward(half):
                calls.append(half)
                if failure and half:
                    raise failure
                self.finite = not half
                return SimpleNamespace(is_cuda=True)

            with redirect_stderr(StringIO()) as log:
                policy.run(forward, lambda x: x)
                policy.run(forward, lambda x: x)
            self.assertIn("FP16 -> FP32", log.getvalue())
            self.assertEqual(calls, [True, False, False])
        self.assertEqual(self.torch.cuda.empty_cache.call_count, 3)

    def test_real_error_and_bad_fp32_propagate(self):
        with self.assertRaisesRegex(RuntimeError, "shape"):
            rife.Precision(self.torch, True).run(Mock(side_effect=RuntimeError("shape mismatch")), lambda x: x)
        self.finite = False
        with redirect_stderr(StringIO()), self.assertRaises(FloatingPointError):
            rife.Precision(self.torch, True).run(lambda half: SimpleNamespace(is_cuda=True), lambda x: x)

    def test_flow_scale_respects_memory_and_resolution(self):
        self.assertEqual(rife.rife_scale(3840, 2160, 3 * 2 ** 30), 0.5)
        self.assertEqual(rife.rife_scale(3840, 2160, 8 * 2 ** 30), 1)
        self.assertEqual(rife.rife_scale(1920, 1080, 1024 ** 3), 0.5)
        self.assertEqual(rife.rife_scale(640, 360, 1024 ** 3), 1)


class PipelineTest(unittest.TestCase):
    def test_ordered_progress_and_pair_reuse(self):
        for engine in (rife, fortuna):
            schedule = engine.iter_frame_schedule(10, 3, [0, 2, 4], 5)
            decoded, saved, predictions = [], {}, []
            written = Event()
            caller = current_thread()

            def decode(path, pin):
                self.assertIsNot(current_thread(), caller)
                self.assertTrue(pin)
                decoded.append(path)
                return path

            def predict(index, left, right, time):
                self.assertIs(current_thread(), caller)
                predictions.append((left, right, time))
                return (index, time)

            def copy(source, target):
                if target.name == "frame-00000001.png":
                    self.assertTrue(written.wait(3))
                saved[target.name] = source

            def write(rgb, target):
                self.assertIsNot(current_thread(), caller)
                saved[target.name] = rgb
                written.set()

            def report(line, flush):
                self.assertTrue(flush)
                self.assertIn(f"frame-{len(reports) + 1:08d}.png", saved)
                reports.append(line)

            reports = []
            with patch.object(rife, "decode_rgb", decode), patch.object(rife, "save_png", write), \
                    patch.object(rife.shutil, "copyfile", copy), patch.object(rife.os, "cpu_count", return_value=2), \
                    patch.object(rife, "print", report, create=True):
                count = rife.process_sequence(["a", "b", "c"], Path("out"), schedule, 4, 14,
                                              SimpleNamespace(type="cuda"), lambda x: x, predict)
            self.assertEqual(count, 6)
            self.assertEqual(decoded, ["a", "b", "c"])
            self.assertEqual(predictions, [(l, r, t) for l, r in [("a", "b"), ("b", "c")] for t in (0.25, 0.5, 0.75)])
            self.assertEqual(reports, [f"progress={i}/14" for i in range(5, 15)])
            self.assertEqual([saved[f"frame-{n:08d}.png"] for n in [1, 5, 9, 10]], ["a", "b", "c", "c"])

    def test_copy_only_holds_do_not_decode_or_infer(self):
        forbidden = Mock(side_effect=AssertionError("unexpected decode or inference"))
        with patch.object(rife, "decode_rgb", forbidden), patch.object(rife.shutil, "copyfile") as copy, \
                redirect_stdout(StringIO()) as progress:
            rife.process_sequence(["only"], Path("out"), rife.iter_frame_schedule(9, 1), 0, 9,
                                  SimpleNamespace(type="cpu"), forbidden, forbidden)
        self.assertEqual(copy.call_count, 9)
        self.assertEqual(progress.getvalue().splitlines()[-1], "progress=9/9")
        forbidden.assert_not_called()

    def test_writer_failure_never_reports_or_submits_the_rest_of_the_clip(self):
        schedule = ((0, Fraction(1, 2)) for _ in range(100))
        predict = Mock(return_value=1)
        with patch.object(rife, "decode_rgb", return_value=1), patch.object(rife.os, "cpu_count", return_value=2), \
                patch.object(rife, "save_png", side_effect=OSError("disk full")), redirect_stdout(StringIO()) as out:
            with self.assertRaisesRegex(OSError, "disk full"):
                rife.process_sequence(["a", "b"], Path("out"), schedule, 0, 100,
                                      SimpleNamespace(type="cpu"), lambda x: x, predict)
        self.assertEqual(out.getvalue(), "")
        self.assertLessEqual(predict.call_count, 3)


if __name__ == "__main__":
    unittest.main()
