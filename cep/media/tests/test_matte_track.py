"""Bidirectional tracking of real RGBA files, with and without color segmentation."""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from matte_region import region_path
from matte_track import track


class TrackTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        self.size = np.array([208, 144])
        self.corners = np.array([[80, 58], [92, 58], [92, 84], [80, 84]])
        self.request = dict(directory=folder.name, width=208, height=144, index=2, start=0, end=4,
                            path=(self.corners / self.size).tolist(), polygon=True)

    def save(self, index, image):
        ok, data = cv.imencode(".png", image)
        self.assertTrue(ok)
        (self.directory / f"frame-{index+1:08d}.png").write_bytes(data.tobytes())

    @staticmethod
    def blank():
        return np.zeros((144, 208, 4), dtype=np.uint8)

    def moving(self, index, growth=0):
        x = 80 + (index - 2) * 12
        y = 58 + (index - 2) * 3
        image = self.blank()
        image[y:y + 26, x:x + 12 + growth] = [138, 155, 200, 255]
        return image

    def test_motion_in_both_directions_keeps_the_reference_and_does_not_modify_source(self):
        for index in range(5):
            self.save(index, self.moving(index))
        before = {p: p.read_bytes() for p in self.directory.iterdir()}
        events = []
        result = track(self.request, events.append)
        self.assertEqual(result["stops"], [])
        self.assertEqual(result["frames"][2]["path"], self.request["path"])
        self.assertEqual([f["index"] for f in result["frames"]], list(range(5)))
        for f in result["frames"]:
            expected = self.corners + np.array([12, 3]) * (f["index"] - 2)
            np.testing.assert_allclose(np.array(f["path"]) * self.size, expected, rtol=0, atol=.05)
        self.assertEqual(events[-1]["done"], 5)
        self.assertEqual({p: p.read_bytes() for p in self.directory.iterdir()}, before)

    def test_autodetected_seed_resegments_the_growing_patch(self):
        for index in range(1, 5):
            self.save(index, self.moving(index, 2 * (index - 2)))
        point = [86 / 208, 70 / 144]
        seed = region_path(self.moving(2), point)
        result = track(dict(self.request, point=point, start=1, path=seed, tolerance=40))
        self.assertEqual([f["index"] for f in result["frames"]], [1, 2, 3, 4])
        self.assertEqual(result["stops"], [])
        widths = []
        for f in result["frames"]:
            self.assertEqual(len(f["path"]), len(seed))
            widths.append(np.ptp(np.array(f["path"])[:, 0]) * 208)
        self.assertGreater(widths[-1] - widths[0], 5)

    def test_thin_slit_moves_until_it_disappears(self):
        background = np.random.default_rng(124).integers(10, 25, self.blank().shape, dtype=np.uint8)
        background[:, :, 3] = 255
        for width in (1, 2):
            with self.subTest(width=width):
                for index in range(5):
                    image = background.copy()
                    x = 80 + (index - 2) * 5
                    if 1 <= index <= 3:
                        image[59:77, x:x + width] = [145, 157, 183, 255]
                    if index == 2:
                        point = [80.5 / 208, 67.5 / 144]
                        seed = region_path(image, point)
                    self.save(index, image)
                result = track(dict(self.request, point=point, path=seed))
                self.assertEqual([f["index"] for f in result["frames"]], [1, 2, 3])
                self.assertEqual([s["index"] for s in result["stops"]], [0, 4])
                for frame in result["frames"]:
                    expected = np.array(seed) * self.size + [(frame["index"] - 2) * 5, 0]
                    np.testing.assert_allclose(np.array(frame["path"]) * self.size, expected, rtol=0, atol=.05)

    def test_transparent_frame_and_unrelated_cut_stop_each_direction(self):
        self.save(2, self.moving(2))
        self.save(1, self.moving(1))
        self.save(0, self.blank())
        noise = np.random.default_rng(182).integers(0, 255, self.blank().shape, dtype=np.uint8)
        noise[:, :, 3] = 255
        self.save(3, noise)
        result = track(self.request)
        self.assertEqual([f["index"] for f in result["frames"]], [1, 2])
        self.assertEqual(result["stops"], [{"index": 0, "reason": "empty"}, {"index": 3, "reason": "uncertain"}])

    def test_occlusion_on_stationary_textured_background_is_not_valid_motion(self):
        rng = np.random.default_rng(13)
        background = rng.integers(0, 255, self.blank().shape, dtype=np.uint8)
        background[:, :, 3] = 255
        painted = background.copy()
        painted[58:84, 80:92] = (65, 73, 146, 255)
        self.save(2, painted)
        self.save(3, background)
        result = track(dict(self.request, start=2))
        self.assertEqual([f["index"] for f in result["frames"]], [2])
        self.assertEqual(result["stops"], [{"index": 3, "reason": "uncertain"}])

    def test_identical_candidates_stop_instead_of_switching_subjects(self):
        self.save(2, self.moving(2))
        self.save(3, np.maximum(self.moving(0), self.moving(4)))
        result = track(dict(self.request, start=2))
        self.assertEqual([f["index"] for f in result["frames"]], [2])
        self.assertEqual(result["stops"], [{"index": 3, "reason": "uncertain"}])

    def test_missing_rgba_and_invalid_reference_are_errors(self):
        self.save(2, self.blank())
        with self.assertRaisesRegex(ValueError, "透明"):
            track(self.request)
        self.save(2, self.moving(2))
        self.save(1, self.blank()[:, :, :3])
        with self.assertRaisesRegex(ValueError, "第 2 帧"):
            track(self.request)
        with self.assertRaises(FileNotFoundError):
            track(dict(self.request, start=2))


if __name__ == "__main__":
    unittest.main()
