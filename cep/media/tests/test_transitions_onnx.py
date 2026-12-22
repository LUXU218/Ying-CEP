"""Verify TransNetV2 stream boundaries without requiring installed model weights."""

import io
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from detect_transitions_onnx import infer_stream


class ShortPipe(io.BytesIO):
    def readinto(self, target):
        return super().readinto(target[:17])


class TransitionTests(unittest.TestCase):
    def test_overlapping_windows_preserve_exact_context_and_tail(self):
        for length in (0, 1, 24, 25, 49, 50, 51, 74, 75, 76, 99, 100, 101, 124, 125, 126):
            with self.subTest(length=length):
                frames = np.arange(length * 18, dtype=np.uint8).reshape(length, 2, 3, 3)
                starts = []

                def infer(_, feed):
                    start = len(starts) * 50
                    indices = np.clip(np.arange(start - 25, start + 75), 0, length - 1)
                    np.testing.assert_array_equal(feed["rgb"][0], frames[indices])
                    return [np.arange(100, dtype=np.float32) / 100]

                def emit(start, single, many):
                    starts.append(start)
                    take = min(50, length - start)
                    np.testing.assert_array_equal(single, np.arange(25, 25 + take, dtype=np.float32) / 100)
                    np.testing.assert_array_equal(many, single)

                result = infer_stream(Mock(run=infer), "rgb", False, True, ShortPipe(frames.tobytes()), 3, 2,
                                      emit_chunk=emit)
                self.assertEqual(result, (length, [], []))
                self.assertEqual(starts, list(range(0, length, 50)))

    def test_transposed_float_window_and_two_outputs(self):
        frames = np.arange(101 * 18, dtype=np.uint8).reshape(101, 2, 3, 3)

        def infer(_, feed):
            data = feed["rgb"]
            self.assertEqual(data.dtype, np.float32)
            self.assertEqual(data.shape, (1, 100, 3, 2, 3))
            self.assertTrue(data.flags.c_contiguous)
            return [data[0, :, 1, 0, 2] / 256, data[0, :, 2, 1, 0] / 256]

        count, single, many = infer_stream(Mock(run=infer), "rgb", True, False, io.BytesIO(frames.tobytes()), 3, 2)
        self.assertEqual(count, len(frames))
        self.assertEqual(single, [round(int(v) / 256, 4) for v in frames[:, 0, 1, 2]])
        self.assertEqual(many, [round(int(v) / 256, 4) for v in frames[:, 1, 2, 0]])

    def test_truncated_frame_and_invalid_outputs_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "Truncated RGB24"):
            infer_stream(Mock(), "rgb", False, True, ShortPipe(bytes(7)), 1, 1)
        for invalid in (np.inf, -np.inf, np.nan):
            output = np.zeros(100)
            output[0] = invalid
            session = Mock()
            session.run.return_value = [np.zeros(100), output]
            with self.assertRaisesRegex(ValueError, "non-finite"):
                infer_stream(session, "rgb", False, True, io.BytesIO(bytes(3)), 1, 1)


if __name__ == "__main__":
    unittest.main()
