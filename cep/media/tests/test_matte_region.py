"""Point selection on previously matted PNGs."""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import cv2 as cv
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from matte_region import RegionError, detect, region_path


class RegionTests(unittest.TestCase):
    def setUp(self):
        self.image = np.zeros((180, 320, 4), np.uint8)
        self.image[58:86, 105:119] = [139, 155, 198, 255]
        self.point = [111.5 / 320, 69.5 / 180]

    def test_only_the_connected_patch_is_selected(self):
        self.image[50:160, 119:240] = [167, 184, 235, 255]
        self.image[45:80, 101:105] = [26, 18, 22, 255]
        self.image[58:86, 90:101] = [139, 155, 198, 255]
        before = self.image.copy()
        path = region_path(self.image, self.point)
        self.assertTrue(3 <= len(path) <= 64)
        self.assertTrue(all(0 <= v <= 1 for pair in path for v in pair))
        poly = (np.array(path) * [320, 180]).astype(np.float32)
        for point in [(111, 69), (106, 60), (117, 84)]:
            self.assertGreater(cv.pointPolygonTest(poly, point, False), 0)
        for point in [(95, 70), (103, 70), (121, 70)]:
            self.assertLess(cv.pointPolygonTest(poly, point, False), 0)
        np.testing.assert_array_equal(self.image, before)

    def test_antialiased_slit_narrower_than_the_sampling_window(self):
        self.image[:] = [12, 13, 20, 255]
        for y in range(56, 80):
            x = 104 + (y - 56) // 3
            opacity = [76, 128, 105][y % 3]
            self.image[y, x, :3] += opacity
            if (y - 56) % 3 == 2:
                self.image[y, x + 1, :3] += 62
        path = region_path(self.image, [108.5 / 320, 69.5 / 180])
        poly = (np.array(path) * [320, 180]).astype(np.float32)
        self.assertTrue(3 <= len(path) <= 64)
        for y in range(56, 80):
            x = 104.5 + (y - 56) // 3
            self.assertGreater(cv.pointPolygonTest(poly, (x, y + 0.5), False), 0)
            self.assertLess(cv.pointPolygonTest(poly, (x - 1, y + 0.5), False), 0)

    def test_narrow_bridge_into_a_broad_surface_is_rejected(self):
        self.image[:] = [10, 10, 10, 255]
        self.image[66:76, 111] = [155, 155, 155, 255]
        self.image[76:93, 105:122] = [142, 142, 142, 255]
        with self.assertRaises(RegionError):
            region_path(self.image, self.point)

    def test_tolerance_controls_expansion_across_similar_colors(self):
        self.image[58:86, 119:130] = [149, 165, 208, 255]
        small = region_path(self.image, self.point, 5)
        wide = region_path(self.image, self.point, 40)
        self.assertLess(max(x for x, y in small) * 320, 120)
        self.assertGreater(max(x for x, y in wide) * 320, 129)

    def test_does_not_select_a_transparent_click_or_oversized_region(self):
        with self.assertRaisesRegex(RegionError, "透明"):
            region_path(self.image, [0, 0])
        self.image[:, :] = [137, 165, 204, 255]
        with self.assertRaisesRegex(RegionError, "过大"):
            region_path(self.image, self.point)

    def test_does_not_cut_a_long_thin_region_at_the_search_boundary(self):
        self.image[66:72, 119:180] = [139, 155, 198, 255]
        with self.assertRaisesRegex(RegionError, "过大"):
            region_path(self.image, self.point)

    def test_does_not_erase_an_enclosed_visible_detail(self):
        self.image[74:78, 110:115] = [18, 21, 27, 255]
        with self.assertRaisesRegex(RegionError, "独立细节"):
            region_path(self.image, self.point)

    def test_zero_based_frame_index_and_image_size(self):
        with TemporaryDirectory(prefix="选区测试") as directory:
            ok, data = cv.imencode(".png", self.image)
            self.assertTrue(ok)
            (Path(directory) / "frame-00000002.png").write_bytes(data.tobytes())
            request = dict(directory=directory, index=1, point=self.point, width=320, height=180)
            self.assertEqual(detect(request)["path"], region_path(self.image, self.point))
            with self.assertRaisesRegex(RegionError, "尺寸"):
                detect(dict(request, width=321))
            with self.assertRaisesRegex(RegionError, "帧号"):
                detect(dict(request, index=-1))


if __name__ == "__main__":
    unittest.main()
