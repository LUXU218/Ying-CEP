"""Pixel, order and file checks for the shared matting pipeline. Requires NumPy, Pillow and OpenCV."""

import contextlib
import errno
import io
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from matte_postprocess import (
    MatteWindow,
    active_alpha_bbox,
    apply_source_alpha,
    clean_alpha_mist,
    fill_interior_pinholes,
    guide_alpha_edges,
    stabilize_video_alphas,
)
from track_subject_mam2 import prepare_frames


class MatteTests(unittest.TestCase):
    def test_bbox_handles_empty_full_and_disjoint_regions(self):
        alpha = np.zeros((90, 130), dtype=np.uint8)
        self.assertIsNone(active_alpha_bbox(alpha))
        alpha[22, 11] = 1
        alpha[72, 88] = 255
        self.assertEqual(active_alpha_bbox(alpha), (11, 22, 89, 73))
        alpha.fill(255)
        self.assertIsNone(active_alpha_bbox(alpha))

    def test_source_guidance_restores_aligned_edges_without_inventing_opacity(self):
        expected = np.zeros((64, 80), np.uint8)
        expected[:, 40:] = 255
        rgb = np.repeat(expected[:, :, None], 3, axis=2)
        soft = expected.copy()
        soft[:, 38:42] = [30, 90, 165, 225]
        result = guide_alpha_edges(rgb, soft)
        self.assertLess(np.abs(result.astype(int) - expected).sum(), np.abs(soft.astype(int) - expected).sum())
        np.testing.assert_array_equal(result[:, :38], expected[:, :38])
        np.testing.assert_array_equal(result[:, 42:], expected[:, 42:])
        np.testing.assert_array_equal(guide_alpha_edges(np.zeros_like(rgb), soft), soft)
        np.testing.assert_array_equal(guide_alpha_edges(rgb, np.full_like(soft, 84)), np.full_like(soft, 84))

    def test_original_opacity_is_applied_once(self):
        mask = np.array([[255, 128, 128, 75]], dtype=np.uint8)
        source = np.array([[255, 127, 128, 0]], dtype=np.uint8)
        np.testing.assert_array_equal(apply_source_alpha(mask, source), [[255, 64, 64, 0]])
        np.testing.assert_array_equal(apply_source_alpha(mask, None), mask)

    def test_tiny_specks_and_interior_holes_keep_distinct_thresholds(self):
        alpha = np.zeros((160, 160), dtype=np.float32)
        alpha[18:142, 18:142] = 1
        alpha[2:4, 2:4] = 0.2
        alpha[7:9, 7:9] = 1
        alpha[72:75, 72:75] = 0
        alpha[20:23, 72:75] = 0
        clean = clean_alpha_mist(alpha)
        self.assertEqual(clean[2, 2], 0)
        self.assertEqual(clean[7, 7], 1)
        filled = fill_interior_pinholes(clean, np.zeros((160, 160, 3), dtype=np.uint8))
        self.assertEqual(filled[73, 73], 1)
        self.assertEqual(filled[21, 73], 0)
        self.assertEqual(filled[0, 0], 0)
        self.assertEqual(clean[73, 73], 0)

    def test_smoothing_keeps_motion_and_never_mutates_input(self):
        # The first two pixels need a fully opaque two-pixel neighborhood to isolate motion rejection.
        still = np.zeros((1, 5, 3), dtype=np.uint8)
        motion = still.copy()
        motion[0, 1] = 255
        opaque = np.array([[255, 255, 255, 255, 90]], dtype=np.uint8)
        dropout = np.array([[0, 0, 0, 0, 90]], dtype=np.uint8)
        result = stabilize_video_alphas([still, motion, still], [opaque, dropout, opaque])
        np.testing.assert_array_equal(result[1], [[255, 0, 0, 0, 90]])
        np.testing.assert_array_equal(dropout, [[0, 0, 0, 0, 90]])

    @patch("matte_postprocess._get_cv2", return_value=None)
    def test_unaligned_same_color_strand_survives_between_transparent_frames(self, _cv2):
        rgb = np.full((24, 24, 3), 120, dtype=np.uint8)
        empty = np.zeros(rgb.shape[:2], dtype=np.uint8)
        strand = empty.copy()
        strand[6:18, 12] = 255
        result = stabilize_video_alphas([rgb] * 3, [empty, strand, empty])
        self.assertTrue(np.all(result[1][6:18, 12] >= 250))

    @patch("matte_postprocess._get_cv2", return_value=None)
    def test_unaligned_dropout_repair_respects_five_pixel_neighborhood(self, _cv2):
        rgb = np.zeros((24, 24, 3), dtype=np.uint8)
        opaque = np.full(rgb.shape[:2], 255, dtype=np.uint8)
        edge = opaque.copy()
        edge[10, 10] = 0
        dropout = opaque.copy()
        dropout[12, 12:14] = 0
        for before, after in [(edge, opaque), (opaque, edge)]:
            result = stabilize_video_alphas([rgb] * 3, [before, dropout, after])
            np.testing.assert_array_equal(result[1][12, 12:14], [0, 255])

    def test_window_writes_endpoints_once_and_resets_on_reverse_seek(self):
        rgb = np.zeros((1, 1, 3), dtype=np.uint8)
        # Translucent neighbors blend instead of filling a hole. A difference of 128
        # has weight 0.42 * exp(-128 / 48), giving 7 for 128/0/128 and 125 for 0/128/128.
        for indices, expected in (
            ([0], [128]),
            ([0, 1], [128, 128]),
            ([3, 4, 5, 2, 1, 0], [128, 7, 128, 128, 7, 128]),
            ([3, 4, 5, 6, 2, 1, 0], [128, 7, 125, 128, 128, 7, 128]),
        ):
            saved = []
            window = MatteWindow(lambda idx, frame, mask, extra, output=saved: output.append((idx, mask.item(), extra)))
            for index in indices:
                opacity = 0 if index in (1, 4) and len(indices) > 2 else 128
                window.push(index, rgb, np.array([[opacity]], dtype=np.uint8), str(index))
            window.finish()
            self.assertEqual(saved, [(i, value, str(i)) for i, value in zip(indices, expected, strict=True)])

    def test_repaired_hole_does_not_feed_back_into_next_blend(self):
        rgb = np.zeros((1, 1, 3), dtype=np.uint8)
        # The original 0/255/200 blend yields 248. Reusing the repaired 255 would give 250.
        masks = [np.array([[value]], dtype=np.uint8) for value in (255, 0, 255, 200)]
        result = stabilize_video_alphas([rgb] * 4, masks)
        np.testing.assert_array_equal([frame.item() for frame in result], [255, 255, 248, 200])

    def test_frame_preparation_never_renames_sources_on_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            src = root / "frame-00000001.png"
            src.write_bytes(b"original")
            target = root / "numbered"
            target.mkdir()
            with self.assertRaises(FileNotFoundError):
                prepare_frames([src, root / "missing.png"], target, None)
            self.assertEqual(src.read_bytes(), b"original")
            self.assertTrue(src.samefile(target / "00000000.png"))

    def test_crop_and_filesystems_without_hard_links(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            src = root / "frame-00000001.png"
            Image.new("RGBA", (80, 60), (7, 8, 9, 100)).save(src)
            copied = root / "00000000.png"
            messages = io.StringIO()
            with patch.object(Path, "hardlink_to", side_effect=OSError(errno.ENOTSUP, "unsupported")):
                with contextlib.redirect_stderr(messages):
                    prepare_frames([src], root, None)
            self.assertIn("unsupported", messages.getvalue())
            self.assertEqual(copied.read_bytes(), src.read_bytes())
            copied.unlink()
            prepare_frames([src], root, (20, 5, 60, 30))
            with Image.open(copied) as image:
                self.assertEqual(image.size, (40, 25))
                self.assertEqual(image.getpixel((0, 0)), (7, 8, 9))


if __name__ == "__main__":
    unittest.main()
