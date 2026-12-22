"""Regression checks for adaptive selection, SAM normalization and preview alpha."""

from base64 import b64decode
from io import BytesIO
from pathlib import Path
import sys
import unittest

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from matte_guidance import local_correction, prompt_storage
from matte_preview import selection_images
from matte_region import RegionError, region_path
from track_subject import mask_alpha


class MatteAssistTests(unittest.TestCase):
    def test_prompts_use_the_compute_device_and_restore_tracking_storage(self):
        state = dict(device="cuda:0", storage_device="cpu", offload_state_to_cpu=True)
        with prompt_storage(state):
            self.assertEqual(state["storage_device"], "cuda:0")
        self.assertEqual(state["storage_device"], "cpu")
        with self.assertRaisesRegex(ValueError, "invalid point"):
            with prompt_storage(state):
                raise ValueError("invalid point")
        self.assertEqual(state["storage_device"], "cpu")
        self.assertTrue(state["offload_state_to_cpu"])

    def test_non_offloaded_prompt_does_not_change_device_or_state(self):
        for device in ("cpu", "cuda:0"):
            state = dict(device=device, storage_device=device, offload_state_to_cpu=False)
            before = state.copy()
            with prompt_storage(state):
                self.assertEqual(state, before)
            self.assertEqual(state, before)

    def test_growth_continues_until_the_patch_closes_or_reaches_the_search_limit(self):
        image = np.zeros((480, 2100, 4), np.uint8)
        image[210:240, 995:1240] = [90, 110, 130, 255]
        point = [1000 / 2100, 225 / 480]
        path = region_path(image, point)
        self.assertGreater(max(x for x, _ in path) * 2100, 1239)
        image[210:240, 1240:1350] = [90, 110, 130, 255]
        with self.assertRaisesRegex(RegionError, "过大"):
            region_path(image, point)

    def test_semantic_corrections_clip_to_the_frame_and_pin_both_corners(self):
        mask = np.zeros((110, 110), bool)
        mask[-20:, -20:] = True
        prompt = dict(points=[[0, 0], [109, 109]], labels=[1, 0])
        result = local_correction(mask, ~mask, prompt)
        self.assertTrue(result[0, 0])
        self.assertFalse(result[-1, -1])
        np.testing.assert_array_equal(result[10:-10], mask[10:-10])
        self.assertFalse(mask[0, 0])
        self.assertTrue(mask[-1, -1])

    def test_logit_saturation_and_rounding_leave_model_state_unchanged(self):
        logits = np.linspace(-100, 100, 20001, dtype=np.float32)
        original = logits.copy()
        probability = 1 / (1 + np.exp(-np.clip(original * 1.4, -20, 20)))
        np.testing.assert_array_equal(mask_alpha(logits), np.rint(probability * 255).astype(np.uint8))
        np.testing.assert_array_equal(logits, original)

    def test_preview_outline_preserves_transparent_holes_and_subtle_source_alpha(self):
        mask = np.full((1, 7), 255, np.uint8)
        source = Image.fromarray(np.array([[0, 0, 0, 1, 0, 0, 0]], np.uint8))
        result = selection_images(mask, source)
        self.assertFalse(result["empty"])
        with Image.open(BytesIO(b64decode(result["alpha"].split(",")[1]))) as alpha:
            np.testing.assert_array_equal(np.asarray(alpha), np.asarray(source))
        source.putpixel((3, 0), 255)
        overlay = selection_images(mask, source)["overlay"]
        with Image.open(BytesIO(b64decode(overlay.split(",")[1]))) as image:
            self.assertEqual(image.getpixel((3, 0)), (255, 80, 215, 255))
            self.assertEqual(image.getpixel((1, 0)), (27, 8, 46, 255))
            self.assertEqual(image.getpixel((0, 0))[3], 0)
        mask[0, 3] = 0
        self.assertTrue(selection_images(mask, source)["empty"])
