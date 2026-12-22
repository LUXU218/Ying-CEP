"""Motion compensation, semantic boundaries and incremental point propagation."""

from io import BytesIO
import json
from pathlib import Path
from types import SimpleNamespace
import sys
import unittest
from unittest.mock import patch
import tempfile
from PIL import Image

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from matte_postprocess import MatteWindow, PipelinedWindow, apply_matte_postprocess, protect_trimap, stabilize_video_alphas
from matte_guidance import anchor_prompt, local_correction, manual_protection, push_guided, stage_prompts
from track_subject import load_prompts, remove_unselected_haze
from track_subject_mam2 import _map_prompt_entry, build_manual_prompts, crop_manual_prompts, detect_clip_active_bbox


def transparent_frame():
    image = Image.new("RGBA", (100, 100))
    image.paste((1, 2, 3, 255), (20, 20, 80, 80))
    frame = BytesIO()
    image.save(frame, format="PNG")
    frame.seek(0)
    return frame


def pan_clip(dx):
    rng = np.random.default_rng(71)
    frame = rng.integers(0, 255, (200, 384, 3), dtype=np.uint8)
    frame = cv2.GaussianBlur(frame, (5, 5), 0.8)
    frame[85:109, 174:198] = frame[30, 30]
    alpha = np.zeros(frame.shape[:2], np.uint8)
    alpha[40:160, 110:270] = 255
    for col in range(80, 110, 3):
        alpha[50:140, col] = 40 + (col-80)*6
    rgb = [np.roll(frame, i*dx, axis=1) for i in (-1, 0, 1)]
    alphas = [np.roll(alpha, i*dx, axis=1) for i in (-1, 0, 1)]
    alphas[1][89:105, 178:194] = 0
    return rgb, alphas, alpha


class MotionTests(unittest.TestCase):
    def test_crop_drops_transparent_exclusion_without_pinning_the_subject_edge(self):
        entry = dict(points=[[.5, .5], [.1, .5]], labels=[1, 0])
        prompt = _map_prompt_entry(entry, 100, 100, 1, None)
        frame = transparent_frame()
        bbox = detect_clip_active_bbox([frame], [prompt])
        self.assertEqual(bbox, (20, 20, 80, 80))
        prompts, crop = crop_manual_prompts([prompt], bbox)
        self.assertEqual(crop, bbox)
        self.assertEqual(prompts, [_map_prompt_entry(entry, 100, 100, 1, bbox)])
        self.assertEqual(prompts[0]["points"], [[30, 30]])
        self.assertEqual(prompts[0]["labels"], [1])
        with Image.open(frame) as image:
            alpha = np.asarray(image.getchannel("A").crop(crop))
        corrected, protected = manual_protection(alpha, prompts[0])
        self.assertEqual(corrected[30, 0], 255)
        self.assertFalse(protected[30, 0])
        np.testing.assert_array_equal(corrected, alpha)

    def test_crop_expands_for_foreground_points_and_boxes_or_keeps_full_frame(self):
        point = _map_prompt_entry(dict(points=[[.1, .8]], labels=[1]), 100, 100, 2, None)
        box = _map_prompt_entry(dict(frame_index=1, box=[.3, .05, .9, .5]), 100, 100, 2, None)
        bbox = detect_clip_active_bbox([transparent_frame()], [point, box])
        self.assertEqual(bbox, (10, 5, 90, 81))
        prompts, crop = crop_manual_prompts([point, box], bbox)
        self.assertEqual(crop, bbox)
        self.assertEqual(prompts[0]["points"], [[0, 75]])
        self.assertEqual(prompts[0]["labels"], [1])
        self.assertEqual(prompts[1]["box"], [20, 0, 80, 45])
        wide = _map_prompt_entry(dict(box=[0, 0, 1, .88]), 100, 100, 1, None)
        self.assertIsNone(detect_clip_active_bbox([transparent_frame()], [wide]))
        corners = _map_prompt_entry(dict(points=[[0, 0], [.99, .99]], labels=[1, 1]), 100, 100, 1, None)
        self.assertIsNone(detect_clip_active_bbox([transparent_frame()], [corners]))

    def test_crop_keeps_frame_indices_and_filters_exclusions_with_their_labels(self):
        entries = [
            dict(frame_index=2, points=[[.1, .5], [.5, .5], [1, 1]], labels=[0, 1, 0]),
            dict(frame_index=1, points=[[.1, .5]], labels=[0]),
            dict(frame_index=0, box=[.2, .2, .8, .8], points=[[.1, .5]], labels=[0]),
        ]
        source = SimpleNamespace(read_text=lambda encoding: json.dumps({"frames": entries}))
        prompts = build_manual_prompts(source, 100, 100, 3, None)
        self.assertEqual(prompts[2]["points"][-1], [99, 99])
        bbox = detect_clip_active_bbox([transparent_frame() for _ in entries], prompts)
        cropped, crop = crop_manual_prompts(prompts, bbox)
        self.assertEqual(crop, (20, 20, 80, 80))
        self.assertEqual(cropped, [
            dict(object_id=1, frame_index=0, box=[0, 0, 60, 60]),
            dict(object_id=1, frame_index=2, points=[[30, 30]], labels=[1]),
        ])
        self.assertEqual(build_manual_prompts(source, 100, 100, 3, crop), cropped)
        alpha = np.full((60, 60), 255, np.uint8)
        corrected, protected = manual_protection(alpha, cropped[0])
        self.assertEqual(corrected[30, 0], 255)
        self.assertIsNone(protected)

    def test_crop_intersects_boxes_and_skips_only_empty_annotation_frames(self):
        bbox = (20, 20, 80, 80)
        self.assertIsNone(_map_prompt_entry(dict(box=[0, .2, .2, .6]), 100, 100, 1, bbox))
        crossing = _map_prompt_entry(dict(box=[.1, .3, .4, .9]), 100, 100, 1, bbox)
        self.assertEqual(crossing["box"], [0, 10, 20, 60])
        outside = _map_prompt_entry(dict(points=[[.8, .5], [.5, .8]], labels=[0, 0]), 100, 100, 2, None)
        inside = _map_prompt_entry(dict(frame_index=1, points=[[.2, .2]], labels=[1]), 100, 100, 2, None)
        prompts, crop = crop_manual_prompts([outside, inside], bbox)
        self.assertEqual(crop, bbox)
        self.assertEqual(prompts, [dict(object_id=1, frame_index=1, points=[[0, 0]], labels=[1])])
        self.assertEqual(crop_manual_prompts([outside], bbox), ([outside], None))

    def test_compatibility_prompts_use_foreground_anchor_and_reject_invalid_frames(self):
        with tempfile.TemporaryDirectory() as tmp:
            args = SimpleNamespace(prompt_json=Path(tmp) / "prompt.json")
            entries = [{"frame_index": 50, "points": [[.3, .5]], "labels": [0]},
                       {"frame_index": 70, "points": [[.5, .4]], "labels": [1]}]
            args.prompt_json.write_text(json.dumps({"frames": entries}))
            prompts = load_prompts(args, 1920, 1080, 120)
            self.assertEqual(anchor_prompt(prompts)["frame_index"], 70)
            self.assertEqual(prompts[0]["labels"], [0])
            self.assertEqual(prompts[0]["points"], [[576, 540]])
            for bad in (-1, 120, 190, 3.5):
                entries[1]["frame_index"] = bad
                args.prompt_json.write_text(json.dumps({"frames": entries}))
                with self.assertRaisesRegex(ValueError, "outside sequence"):
                    load_prompts(args, 1920, 1080, 120)

    def test_sam_unselected_region_does_not_leave_a_translucent_duplicate(self):
        alpha = np.array([[155, 71, 18, 3, 40, 75], [120, 23, 0, 0, 30, 10]], np.uint8)
        np.testing.assert_array_equal(remove_unselected_haze(alpha),
                                      [[155, 71, 18, 0, 0, 0], [120, 23, 0, 0, 0, 0]])

    def test_manual_exclusion_survives_window_motion_repair_and_feathering(self):
        rgb, alphas, _ = pan_clip(12)
        prompt = dict(points=[[186, 97], [35, 70]], labels=[0, 1])
        saved = {}
        window = MatteWindow(lambda i, frame, mask, extra: saved.update({i: (mask, extra)}))
        for i in range(3):
            push_guided(window, i, rgb[i], alphas[i], None, prompt if i == 1 else None)
        window.finish()
        mask, (_, protection) = saved[1]
        self.assertFalse(mask[89:105, 178:194].any())
        self.assertEqual(mask[70, 35], 255)
        self.assertEqual(alphas[1][70, 35], 0)
        source = np.full(mask.shape, 255, np.uint8)
        source[70, 35] = 123
        _, final = apply_matte_postprocess(rgb[1], mask, source, protected=protection,
                                           edge_shift=2, feather=2, decontaminate=False)
        self.assertFalse(final[89:105, 178:194].any())
        self.assertEqual(final[70, 35], 123)

    def test_protection_skips_blending_and_glitches_for_both_labels(self):
        # Each pair of flat 5x5 neighborhoods has a protected and an unprotected center.
        other = np.repeat(np.array([[255, 255, 115, 115, 0, 0]], np.uint8), 5, axis=1)
        other = np.repeat(other, 5, axis=0)
        rgb = np.zeros((*other.shape, 3), np.uint8)
        middle = other.copy()
        middle[2, 2::5] = [0, 0, 100, 100, 255, 255]
        original = middle.copy()
        protected = np.zeros_like(middle, dtype=bool)
        protected[2, 2::10] = True
        # Keep ordinary blending below half a level for 255 against 0, while 100 still moves toward 115.
        output = stabilize_video_alphas([rgb]*3, [other, middle, other], strength=0.15,
                                        protection_masks=[None, protected, None])
        expected = original.copy()
        expected[2, 2::5] = [0, 255, 100, 103, 255, 255]
        np.testing.assert_array_equal(output[1], expected)
        np.testing.assert_array_equal(middle, original)

    def test_exclusion_next_to_a_strand_never_carves_a_scaled_disk(self):
        for h in (1080, 2160):
            with self.subTest(height=h):
                alpha = np.full((h, h*16//9), 255, np.uint8)
                x, y = h, h//2
                alpha[:, x+2] = 155
                prompt = dict(points=[[x, y]], labels=[0])
                unchanged = alpha >= 128
                edited = local_correction(alpha, unchanged, prompt)
                self.assertEqual(edited[y, x], 0)
                self.assertEqual(np.count_nonzero(edited != alpha), 1)
                binary = local_correction(unchanged, unchanged, prompt)
                self.assertEqual(np.count_nonzero(binary != unchanged), 1)
                corrected, protection = manual_protection(alpha, prompt)
                np.testing.assert_array_equal(edited, corrected)
                self.assertFalse(protection[y, x+2])
                proposal = unchanged.copy()
                proposal[y, x:x+3] = False
                proposal[y, x+5] = False
                soft = local_correction(alpha, proposal, prompt)
                self.assertGreater(soft[y, x+2], 80)
                self.assertLess(soft[y, x+2], 155)
                self.assertEqual(soft[y, x+5], 255)

    def test_transparent_crop_includes_off_center_intermediate_frame(self):
        with tempfile.TemporaryDirectory() as tmp:
            frames = []
            for i, left in enumerate((20, 100, 20, 20, 20)):
                path = Path(tmp) / f"{i}.png"
                image = Image.new("RGBA", (150, 100))
                image.paste((1, 2, 3, 255), (left, 30, left+20, 70))
                image.save(path)
                frames.append(path)
            self.assertEqual(detect_clip_active_bbox(frames), (20, 30, 120, 70))

    def test_dropouts_on_camera_pan_and_strands(self):
        for dx in (4, 12, 30, -30):
            with self.subTest(dx=dx):
                rgb, alphas, expected = pan_clip(dx)
                actual = stabilize_video_alphas(rgb, alphas)[1]
                self.assertGreaterEqual(actual[89:105, 178:194].min(), 250)
                np.testing.assert_array_equal(actual[:, 80:110], expected[:, 80:110])
                self.assertEqual(np.count_nonzero(actual[expected == 0]), 0)
                self.assertFalse(alphas[1][89:105, 178:194].any())

    def test_new_soft_strand_is_not_removed_by_flat_neighbors(self):
        rgb, alphas, _ = pan_clip(12)
        alphas[1][65:130, 67] = 128
        actual = stabilize_video_alphas(rgb, alphas)[1]
        self.assertGreater(actual[65:130, 67].min(), 110)

    def test_new_soft_strand_survives_missing_flow_on_either_side(self):
        rgb = np.zeros((32, 32, 3), np.uint8)
        empty = np.zeros(rgb.shape[:2], np.uint8)
        middle = empty.copy()
        middle[4:28, 16] = 128
        flow = np.zeros((32, 32, 2), np.float32)
        aligned = (flow, flow)
        for left, right in ((None, None), (aligned, None), (None, aligned)):
            with self.subTest(left=left is not None, right=right is not None):
                with patch("matte_postprocess._flow_pair", side_effect=[left, right]):
                    actual = stabilize_video_alphas([rgb]*3, [empty, middle, empty])[1]
                self.assertGreater(actual[4:28, 16].min(), 110)
                self.assertLessEqual(actual[4:28, 16].max(), 128)

    def test_async_save_errors_reach_caller_even_on_last_frame(self):
        def fail(*frame):
            raise OSError("output unavailable")

        with self.assertRaisesRegex(OSError, "output unavailable"):
            with PipelinedWindow(fail) as window:
                window.push(0, None, None, None)

    def test_occlusion_overrides_neighbor_agreement(self):
        rgb, alphas, _ = pan_clip(12)
        rgb[1][89:105, 178:194] = (255, 0, 0)
        self.assertFalse(stabilize_video_alphas(rgb, alphas)[1][89:105, 178:194].any())

    def test_uncertain_hair_and_translucent_interior_remain_continuous(self):
        sam = np.zeros((120, 180), np.float32)
        sam[10:110, 10:170] = .999
        classes = (sam > .9).astype(np.uint8)*2
        classes[:, 5:28] = 1
        classes[60:90, 80:105] = 1
        alpha = np.zeros_like(classes)
        alpha[:, 5:28] = np.arange(23)*11
        alpha[60:90, 80:105] = 110
        result = protect_trimap(alpha, sam, classes)
        np.testing.assert_array_equal(result[classes != 2], alpha[classes != 2])
        self.assertEqual(result[50, 60], 255)
        self.assertEqual(result[10, 125], 0)

    def test_full_subject_survives_local_positive_and_negative_edits(self):
        class Mask(np.ndarray):
            def cpu(self):
                return self

            def numpy(self):
                return np.asarray(self)

        prior = np.zeros((120, 160), bool)
        prior[10:110, 20:140] = True
        prior[47:54, 67:74] = False
        prompts = [
            dict(frame_index=1, points=[[32, 77]], labels=[0]),
            dict(frame_index=3, box=[18, 8, 142, 112]),
            dict(frame_index=5, points=[[70, 50]], labels=[1]),
        ]
        log = []
        saved = {}

        class Predictor:
            num_maskmem = 7
            memory_temporal_stride_for_eval = 1
            max_obj_ptrs_in_encoder = 16

            def propagate_in_video(self, state, start_frame_idx, reverse, **kwargs):
                for i in range(start_frame_idx, 0 if reverse else 6, -1 if reverse else 1):
                    log.append(("track", i))
                    yield i, [1], prior[None, None].view(Mask), None

            def add_new_points_or_box(self, state, i, obj, clear_old_points, **kwargs):
                log.append(("edit", i, clear_old_points))
                proposal = np.zeros_like(prior)
                proposal[47:54, 67:74] = True
                return i, [1], proposal[None, None].view(Mask)

            def add_new_mask(self, state, i, obj, mask):
                saved[i] = mask

            def propagate_in_video_preflight(self, state):
                log.append(("commit",))

        state = {"output_dict_per_obj": {0: {"non_cond_frame_outputs": {}}}}
        stage_prompts(Predictor(), state, prompts, anchor_prompt(prompts))
        for i in (1, 5):
            self.assertLess(log.index(("track", i)), log.index(("edit", i, False)))
            self.assertTrue(saved[i][20:100, 105:130].all())
        self.assertTrue(saved[5][47:54, 67:74].all())
        self.assertFalse(saved[1][77, 32])
        self.assertEqual(log.count(("commit",)), 2)


if __name__ == "__main__":
    unittest.main()
