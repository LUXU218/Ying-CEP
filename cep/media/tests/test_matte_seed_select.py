"""Unit tests for automatic multi-frame anchor selection and dark-frame assist in track_subject_matanyone."""

from pathlib import Path
import sys
import unittest

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import track_subject_matanyone as v2


class AutoSeedSelectionTests(unittest.TestCase):
    def setUp(self):
        v2.np = np
        v2.cv2 = cv2

    @staticmethod
    def _rect_alpha(h, w, y0, y1, x0, x1, val=255):
        a = np.zeros((h, w), dtype=np.uint8)
        a[y0:y1, x0:x1] = val
        return a

    def test_keeps_frame_zero_when_first_frame_subject_is_complete(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)
        # Frame 0 already has a solid 25% subject; later frame has 28% (should stay at anchor 0)
        alphas = {
            "f0": self._rect_alpha(100, 100, 20, 70, 25, 75),
            "f4": self._rect_alpha(100, 100, 18, 72, 24, 76),
            "f8": self._rect_alpha(100, 100, 18, 72, 24, 76),
            "f12": self._rect_alpha(100, 100, 20, 70, 25, 75),
            "f15": self._rect_alpha(100, 100, 20, 70, 25, 75),
        }
        calls = []

        def read_fn(name):
            return (bright, None)

        def predict_fn(rgb, src):
            calls.append(len(calls))
            idx = [0, 4, 8, 12, 15][len(calls) - 1]
            return alphas[f"f{idx}"]

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertEqual(anchor, 0)
        self.assertIn(0, masks)
        self.assertEqual(meta["candidates"], 5)

    def test_switches_to_mid_frame_when_first_frame_is_tiny_fragment(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 130, dtype=np.uint8)
        # Frame 0 only has 3% foot fragment; Frame 8 has complete 24% character
        frame_map = {
            0: self._rect_alpha(100, 100, 80, 95, 40, 60),
            4: self._rect_alpha(100, 100, 50, 95, 35, 65),
            8: self._rect_alpha(100, 100, 20, 80, 30, 70),
            12: self._rect_alpha(100, 100, 30, 80, 32, 68),
            15: self._rect_alpha(100, 100, 40, 85, 35, 65),
        }
        seq = [0, 4, 8, 12, 15]
        step = {"i": 0}

        def read_fn(name):
            return (bright, None)

        def predict_fn(rgb, src):
            idx = seq[step["i"]]
            step["i"] += 1
            return frame_map[idx]

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertEqual(anchor, 8)
        self.assertIn(8, masks)
        self.assertGreater(meta["fg_ratio"], 0.20)

    def test_penalizes_full_frame_spill_and_picks_coherent_subject(self):
        frames = [f"f{i}" for i in range(8)]
        bright = np.full((100, 100, 3), 120, dtype=np.uint8)
        # Frame 0 falsely marks 95% of frame as foreground; Frame 4 has clean 20% subject
        frame_map = {
            0: self._rect_alpha(100, 100, 0, 98, 0, 97),
            2: self._rect_alpha(100, 100, 0, 95, 0, 95),
            4: self._rect_alpha(100, 100, 25, 75, 30, 70),
            6: self._rect_alpha(100, 100, 25, 75, 30, 70),
            7: self._rect_alpha(100, 100, 25, 75, 30, 70),
        }
        seq = [0, 2, 4, 6, 7]
        step = {"i": 0}

        anchor, masks, _ = v2.select_auto_seed_frame(
            frames,
            lambda _: (bright, None),
            lambda rgb, src: frame_map[seq[step.__setitem__("i", step["i"] + 1) or step["i"] - 1]],
            cv2_mod=cv2,
        )
        self.assertEqual(anchor, 4)
        self.assertIn(4, masks)

    def test_dark_frame_assist_recovers_missing_subject_without_touching_bright_frames(self):
        dark_rgb = np.full((100, 100, 3), 18, dtype=np.uint8)
        bright_rgb = np.full((100, 100, 3), 130, dtype=np.uint8)
        self.assertIsNotNone(v2._enhance_dark_frame_for_hr(dark_rgb))
        self.assertIsNone(v2._enhance_dark_frame_for_hr(bright_rgb))

        # On dark frame, raw input predicts tiny 2% patch while lifted input finds 22% full subject
        def fake_predict(rgb, src):
            if float(rgb.mean()) > 40.0:
                return self._rect_alpha(100, 100, 20, 75, 30, 70)
            return self._rect_alpha(100, 100, 80, 90, 40, 60)

        anchor, masks, meta = v2.select_auto_seed_frame(["only"], lambda _: (dark_rgb, None), fake_predict, cv2_mod=cv2)
        self.assertEqual(anchor, 0)
        self.assertTrue(meta["dark_lifted"])
        self.assertGreater(meta["fg_ratio"], 0.20)

    def test_empty_video_returns_empty_masks(self):
        bright = np.full((64, 64, 3), 120, dtype=np.uint8)
        zero = np.zeros((64, 64), dtype=np.uint8)
        anchor, masks, _ = v2.select_auto_seed_frame(["f0", "f1", "f2"], lambda _: (bright, None), lambda r, s: zero, cv2_mod=cv2)
        self.assertEqual(anchor, 0)
        self.assertEqual(masks, {})

    def test_single_pixel_noise_on_primary_does_not_block_fallback_search(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)
        noise = np.zeros((100, 100), dtype=np.uint8)
        noise[0, 0] = 255
        full_subject = self._rect_alpha(100, 100, 20, 80, 20, 80)  # 36% coherent subject on fallback f1
        zero = np.zeros((100, 100), dtype=np.uint8)

        def read_fn(name):
            idx = int(name[1:])
            tag = bright.copy()
            tag[0, 0, 0] = idx
            return (tag, None)

        def predict_fn(rgb, src):
            idx = int(rgb[0, 0, 0])
            if idx == 0:
                return noise
            if idx == 1:
                return full_subject
            return zero

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertEqual(anchor, 1)
        self.assertIn(1, masks)
        self.assertGreater(meta["score"], 0.90)

    def test_full_frame_spill_on_primary_does_not_block_fallback_search(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)
        spill = np.full((100, 100), 255, dtype=np.uint8)
        full_subject = self._rect_alpha(100, 100, 20, 80, 20, 80)
        zero = np.zeros((100, 100), dtype=np.uint8)

        def read_fn(name):
            idx = int(name[1:])
            tag = bright.copy()
            tag[0, 0, 0] = idx
            return (tag, None)

        def predict_fn(rgb, src):
            idx = int(rgb[0, 0, 0])
            if idx == 0:
                return spill
            if idx == 1:
                return full_subject
            return zero

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertEqual(anchor, 1)
        self.assertIn(1, masks)
        self.assertGreater(meta["score"], 0.90)

    def test_near_transparent_source_alpha_does_not_beat_visible_frame(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)
        subject = self._rect_alpha(100, 100, 20, 80, 20, 80)

        def read_fn(name):
            idx = int(name[1:])
            src = np.full((100, 100), 1 if idx == 0 else 255, dtype=np.uint8)
            return (bright, src)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, lambda rgb, src: subject, cv2_mod=cv2)
        self.assertEqual(anchor, 4)
        self.assertIn(4, masks)
        self.assertGreater(meta["score"], 0.90)

    def test_dark_frame_detection_ignores_transparent_black_canvas_padding(self):
        # 90% black transparent canvas + 10% bright visible subject should NOT trigger dark gamma lift
        rgb = np.zeros((100, 100, 3), dtype=np.uint8)
        src = np.zeros((100, 100), dtype=np.uint8)
        rgb[35:65, 35:65] = 160
        src[35:65, 35:65] = 255
        self.assertIsNone(v2._enhance_dark_frame_for_hr(rgb, source=src))

        # Whereas a truly dark visible subject inside transparent padding SHOULD trigger dark lift
        rgb_dark = np.zeros((100, 100, 3), dtype=np.uint8)
        rgb_dark[35:65, 35:65] = 18
        self.assertIsNotNone(v2._enhance_dark_frame_for_hr(rgb_dark, source=src))

    def test_prunes_transient_passerby_and_selects_unoccluded_protagonist_frame(self):
        # Simulate Shorekeeper-like multi-person scene:
        # Protagonist stays at center x=42..62, y=20..88 across all 5 sampled frames (f0,f4,f8,f12,f15).
        # F0 & F4: foreground passerby fused on left (x=28..44) + distant left bystander (x=2..14)
        # F8: passerby partially fused (x=30..44) + distant left bystander (x=2..14)
        # F12 & F15: protagonist clean & isolated at center; F12 has tiny corner bystander at top-right (x=88..98, y=2..18)
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 150, dtype=np.uint8)

        def make_mask(idx):
            m = self._rect_alpha(100, 100, 20, 88, 42, 62)  # persistent protagonist (13.6%)
            if idx in (0, 4):
                m[18:90, 26:44] = 255  # foreground passerby fused to protagonist
                m[30:75, 2:14] = 255   # left bystander
            elif idx == 8:
                m[22:88, 30:44] = 255  # passerby still touching protagonist
                m[32:70, 2:12] = 255   # left bystander
            elif idx == 12:
                m[2:16, 88:98] = 255   # tiny far corner bystander (1.4%)
            return m

        def read_fn(name):
            idx = int(name[1:])
            tag = bright.copy()
            tag[0, 0, 0] = idx
            return (tag, None)

        anchor, masks, meta = v2.select_auto_seed_frame(
            frames, read_fn, lambda rgb, src: make_mask(int(rgb[0, 0, 0])), cv2_mod=cv2
        )
        # Must pick an unoccluded protagonist frame (12 or 15), never fused frame 0/4/8
        self.assertIn(anchor, (12, 15))
        chosen_mask = masks[anchor]
        # Protagonist core preserved, transient passerby regions completely removed
        self.assertGreater(int(np.count_nonzero(chosen_mask[25:80, 45:60] >= 128)), 600)
        self.assertEqual(int(np.count_nonzero(chosen_mask[30:75, 2:14] >= 128)), 0)
        self.assertEqual(int(np.count_nonzero(chosen_mask[2:16, 88:98] >= 128)), 0)

    def test_preserves_persistent_co_protagonists_and_nearby_ribbons(self):
        # Two protagonists stay present in ALL sampled frames, plus a small detached ribbon near protagonist 1
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)
        m = np.zeros((100, 100), dtype=np.uint8)
        m[20:80, 18:40] = 255   # protagonist 1 (left)
        m[22:78, 60:82] = 255   # protagonist 2 (right, persistent across all frames)
        m[24:34, 42:46] = 255   # detached ribbon right next to protagonist 1

        anchor, masks, meta = v2.select_auto_seed_frame(
            frames, lambda _: (bright, None), lambda rgb, src: m.copy(), cv2_mod=cv2
        )
        self.assertEqual(anchor, 0)
        self.assertFalse(meta["pruned"])
        out = masks[anchor]
        self.assertGreater(int(np.count_nonzero(out[20:80, 18:40] >= 128)), 1000)
        self.assertGreater(int(np.count_nonzero(out[22:78, 60:82] >= 128)), 1000)
        self.assertGreater(int(np.count_nonzero(out[24:34, 42:46] >= 128)), 25)

    def test_two_stage_scan_refines_selected_anchor_at_full_resolution(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 130, dtype=np.uint8)
        calls = []

        def predict_fn(rgb, src, max_side=None):
            idx = int(rgb[0, 0, 0])
            size = 1024 if max_side == 1024 else 2048
            predict_fn.last_size = size
            calls.append((idx, size))
            if idx == 8:
                return self._rect_alpha(100, 100, 20, 80, 25, 75)
            return self._rect_alpha(100, 100, 85, 95, 45, 55)

        predict_fn.last_size = None
        predict_fn.supports_max_side = True

        def read_fn(name):
            idx = int(name[1:])
            tag = bright.copy()
            tag[0, 0, 0] = idx
            return (tag, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertEqual(anchor, 8)
        self.assertEqual(meta["hr_size"], 2048)
        # 5 scan calls at 1024 + exactly 1 full-res refinement call at 2048 for chosen frame 8
        self.assertEqual(len(calls), 6)
        self.assertTrue(all(sz == 1024 for _, sz in calls[:5]))
        self.assertEqual(calls[5], (8, 2048))

    def test_two_stage_refinement_prunes_newly_detected_corner_bystander_at_2048(self):
        # At 1024 scan, f12 only sees clean center protagonist; at 2048 refine, a tiny corner bystander head appears.
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 145, dtype=np.uint8)

        def predict_fn(rgb, src, max_side=None):
            idx = int(rgb[0, 0, 0])
            predict_fn.last_size = 1024 if max_side == 1024 else 2048
            m = self._rect_alpha(100, 100, 20, 88, 42, 62)
            if idx in (0, 4, 8):
                m[18:88, 26:44] = 255  # passerby fused
                m[30:72, 2:14] = 255   # left bystander
            elif idx == 12 and max_side is None:
                m[2:14, 88:98] = 255   # newly detected corner head only at 2048px
            return m

        predict_fn.last_size = None
        predict_fn.supports_max_side = True

        def read_fn(name):
            idx = int(name[1:])
            tag = bright.copy()
            tag[0, 0, 0] = idx
            return (tag, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertIn(anchor, (12, 15))
        self.assertEqual(int(np.count_nonzero(masks[anchor][2:14, 88:98] >= 128)), 0)
        self.assertGreater(int(np.count_nonzero(masks[anchor][25:80, 45:60] >= 128)), 600)

    def test_preferred_anchor_frame_locks_preview_selection(self):
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)
        subject = self._rect_alpha(100, 100, 20, 80, 25, 75)
        anchor, masks, meta = v2.select_auto_seed_frame(
            frames, lambda _: (bright, None), lambda r, s: subject, cv2_mod=cv2, preferred_anchor=6
        )
        self.assertEqual(anchor, 6)
        self.assertIn(6, masks)
        self.assertEqual(meta["selected"], 6)

    def test_split_video_shots_detects_hard_cut_without_false_splits(self):
        # Shot 1 (0..5): warm orange indoor scene; Shot 2 (6..11): cool blue night scene
        shot1 = np.zeros((72, 128, 3), dtype=np.uint8)
        shot1[..., 0] = 220
        shot1[..., 1] = 120
        shot1[..., 2] = 30
        shot2 = np.zeros((72, 128, 3), dtype=np.uint8)
        shot2[..., 0] = 25
        shot2[..., 1] = 60
        shot2[..., 2] = 215
        frames = [f"f{i}" for i in range(12)]
        shots = v2.split_video_shots(frames, lambda name: (shot1 if int(name[1:]) < 6 else shot2, None), cv2_mod=cv2)
        self.assertEqual(shots, [(0, 6), (6, 12)])

        # Continuous pan / brightness drift in single scene must remain a single shot
        def read_single(name):
            i = int(name[1:])
            img = shot1.copy()
            img[:, : min(128, i * 6), 1] = 160
            return (img, None)

        single = v2.split_video_shots(frames, read_single, cv2_mod=cv2)
        self.assertEqual(single, [(0, 12)])

    def test_split_video_shots_catches_grayscale_brightness_cut_and_ignores_hidden_transparent_rgb(self):
        # Codex R5 P2-14 repro 1: same-hue dark gray (30) -> bright gray (210) hard cut MUST be detected
        dark_gray = np.full((72, 128, 3), 30, dtype=np.uint8)
        bright_gray = np.full((72, 128, 3), 210, dtype=np.uint8)
        frames = [f"f{i}" for i in range(12)]
        shots_gray = v2.split_video_shots(
            frames, lambda name: (dark_gray if int(name[1:]) < 6 else bright_gray, None), cv2_mod=cv2
        )
        self.assertEqual(shots_gray, [(0, 6), (6, 12)])

        # Codex R5 P2-14 repro 2: hidden RGB change strictly inside transparent pixels (source==0) MUST NOT cut
        src = np.zeros((72, 128), dtype=np.uint8)
        src[10:62, 40:88] = 255  # visible center subject stays identical
        hidden_a = np.full((72, 128, 3), (220, 40, 20), dtype=np.uint8)
        hidden_a[10:62, 40:88] = (120, 120, 120)
        hidden_b = np.full((72, 128, 3), (20, 40, 230), dtype=np.uint8)
        hidden_b[10:62, 40:88] = (120, 120, 120)
        shots_alpha = v2.split_video_shots(
            frames, lambda name: (hidden_a if int(name[1:]) < 6 else hidden_b, src), cv2_mod=cv2
        )
        self.assertEqual(shots_alpha, [(0, 12)])

    def test_two_stage_2048_empty_failure_falls_back_to_next_valid_candidate(self):
        # Codex R5 P2-12 repro: top 1024 candidate returns empty at 2048 -> must fall back to next valid candidate
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 130, dtype=np.uint8)

        def predict_fn(rgb, src, max_side=None):
            idx = int(rgb[0, 0, 0])
            predict_fn.last_size = 1024 if max_side == 1024 else 2048
            if idx == 8:
                if max_side == 1024:
                    return self._rect_alpha(100, 100, 15, 85, 20, 80)  # looks best at 1024
                return np.zeros((100, 100), dtype=np.uint8)  # collapses at 2048
            return self._rect_alpha(100, 100, 20, 75, 25, 75)

        predict_fn.last_size = None
        predict_fn.supports_max_side = True

        def read_fn(name):
            img = bright.copy()
            img[0, 0, 0] = int(name[1:])
            return (img, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertNotEqual(anchor, 8)
        self.assertIn(anchor, masks)
        self.assertGreater(int(np.count_nonzero(masks[anchor] >= 128)), 1000)
        self.assertGreater(meta["score"], 0.5)

    def test_all_full_frame_spill_candidates_are_rejected(self):
        # Codex R5 P2-13 repro: every candidate is 100% white spill -> must return empty instead of propagating spill
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 130, dtype=np.uint8)
        full_white = np.full((100, 100), 255, dtype=np.uint8)
        anchor, masks, meta = v2.select_auto_seed_frame(
            frames, lambda _: (bright, None), lambda r, s: full_white.copy(), cv2_mod=cv2
        )
        self.assertEqual(masks, {})
        self.assertEqual(meta["score"], 0.0)

    def test_pruning_preserves_distant_faint_translucent_ribbons(self):
        # Codex R5 P2-15 repro: faint translucent ribbon (alpha=60) far from main body must survive passerby pruning
        alpha = np.zeros((100, 100), dtype=np.uint8)
        alpha[20:80, 42:62] = 255   # kept protagonist
        alpha[25:75, 2:16] = 255    # dropped left passerby
        alpha[10:25, 80:95] = 72    # distant faint translucent ribbon/effect (0 < alpha < 128)
        keep_thumb = np.zeros((50, 50), dtype=bool)
        keep_thumb[10:40, 21:31] = True
        drop_thumb = np.zeros((50, 50), dtype=bool)
        drop_thumb[12:38, 1:8] = True
        filtered, pruned = v2._apply_kept_instance_mask(alpha, keep_thumb, drop_thumb, cv2)
        self.assertTrue(pruned)
        self.assertEqual(int(np.count_nonzero(filtered[25:75, 2:16] >= 128)), 0)
        self.assertEqual(int(filtered[15, 85]), 72)

    def test_single_cluster_fused_spill_switches_to_high_purity_clean_frame(self):
        # Reproduces uclip_01_closeup: f00/f04 have fused background spill (64% fg, purity ~0.64),
        # while f08/f12/f15 are clean protagonist only (38% fg, purity ~0.98).
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)

        def predict_fn(rgb, src):
            idx = int(rgb[0, 0, 0])
            m = self._rect_alpha(100, 100, 10, 95, 20, 62)  # ~36% persistent subject
            if idx in (0, 4):
                m[10:95, 62:96] = 255  # fused transient spill -> ~65% single cluster
            return m

        def read_fn(name):
            img = bright.copy()
            img[0, 0, 0] = int(name[1:])
            return (img, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertIn(anchor, (8, 12, 15))
        self.assertLess(meta["fg_ratio"], 0.45)

    def test_multi_shot_plan_honors_anchor_frame_in_its_shot_and_distinguishes_blank_vs_failed_shots(self):
        # 3 shots: [0..5] valid with explicit anchor_frame=3, [6..11] genuinely black blank shot, [12..17] valid auto
        frames = [f"f{i}" for i in range(18)]
        shots = [(0, 6), (6, 12), (12, 18)]
        bright = np.full((80, 80, 3), 140, dtype=np.uint8)
        black = np.zeros((80, 80, 3), dtype=np.uint8)
        subject = self._rect_alpha(80, 80, 15, 65, 20, 60)

        def read_with_blank(name):
            idx = int(name[1:])
            if 6 <= idx < 12:
                return (black, None)
            img = bright.copy()
            img[0, 0, 0] = idx
            return (img, None)

        def predict_with_blank(rgb, src):
            if float(rgb.mean()) < 10.0:
                return np.zeros((80, 80), dtype=np.uint8)
            return subject.copy()

        plans, first_valid, failed = v2.plan_multi_shot_seeds(
            frames, shots, read_with_blank, predict_with_blank, cv2_mod=cv2, anchor_frame=3
        )
        self.assertEqual(failed, [])
        self.assertEqual(first_valid["global_anchor"], 3)
        self.assertEqual(plans[0]["local_anchor"], 3)
        self.assertEqual(plans[1]["status"], "blank")
        self.assertEqual(plans[2]["status"], "ok")
        self.assertIsNotNone(plans[0]["seed_compressed"])

        # Non-blank shot returning empty masks MUST be reported in failed_shots (never silent transparent delivery!)
        def read_visible(name):
            img = bright.copy()
            img[0, 0, 0] = int(name[1:])
            return (img, None)

        def predict_shot2_fails(rgb, src):
            idx = int(rgb[0, 0, 0])
            if 6 <= idx < 12:
                return np.zeros((80, 80), dtype=np.uint8)
            return subject.copy()

        plans_fail, _, failed_shots = v2.plan_multi_shot_seeds(
            frames, shots, read_visible, predict_shot2_fails, cv2_mod=cv2, anchor_frame=3
        )
        self.assertEqual(failed_shots, [(1, 6, 12)])
        self.assertEqual(plans_fail[1]["status"], "failed")

    def test_prunes_large_low_persistence_side_passerby_over_half_body_fragment(self):
        # Regression reproducing clip_pv_shore:
        # f00/f04/f08 only detect a small ~4.5% upper-body torso at center;
        # f12 detects full ~8% center protagonist PLUS an equally large (~8.2%) distant low-persistence passerby on right.
        # Must select f12 and prune the right passerby rather than settling for the 4.5% half-body fragment.
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 160, 3), 140, dtype=np.uint8)

        def predict_fn(rgb, src):
            idx = int(rgb[0, 0, 0])
            m = np.zeros((100, 160), dtype=np.uint8)
            if idx == 0:
                m[20:52, 78:98] = 255  # ~4.0% upper-body fragment (camera panning left)
            elif idx == 4:
                m[20:54, 70:90] = 255  # ~4.2% upper-body fragment
            elif idx == 8:
                m[19:54, 60:80] = 255  # ~4.4% upper-body fragment
            elif idx == 12:
                m[18:94, 58:84] = 255  # ~12.3% full protagonist
                m[5:72, 130:154] = 255  # ~10.0% distant transient right passerby
            else:
                # f15: protagonist fused with huge left foreground passerby + distant right passerby
                m[12:98, 22:84] = 255
                m[8:90, 124:152] = 255
            return m

        def read_fn(name):
            img = bright.copy()
            img[0, 0, 0] = int(name[1:])
            return (img, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertEqual(anchor, 12)
        self.assertTrue(meta["pruned"])
        chosen = masks[anchor]
        self.assertGreater(int(np.count_nonzero(chosen[20:92, 62:82] >= 128)), 1000)
        self.assertEqual(int(np.count_nonzero(chosen[5:72, 130:154] >= 128)), 0)

    def test_single_cluster_fused_crossing_passerby_switches_to_clean_frame(self):
        # Regression reproducing r4_04_passerby_cross:
        # Single merged cluster on f00/f04/f08 (~30% fg, purity ~0.55) when passerby crosses protagonist;
        # f12/f15 are clean protagonist only (~18% fg, purity ~0.85). Must switch away from f00 to f12/f15.
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 145, dtype=np.uint8)

        def predict_fn(rgb, src):
            idx = int(rgb[0, 0, 0])
            m = self._rect_alpha(100, 100, 14, 90, 42, 66)  # ~18.2% persistent protagonist
            if idx == 0:
                m[18:90, 32:44] = 255  # slight passerby overlap (~26.8%)
            elif idx in (4, 8):
                m[14:90, 20:44] = 255  # full fused crossing passerby (~36.4%)
            return m

        def read_fn(name):
            img = bright.copy()
            img[0, 0, 0] = int(name[1:])
            return (img, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertIn(anchor, (12, 15))
        self.assertLess(meta["fg_ratio"], 0.22)

    def test_two_stage_2048_purity_collapse_falls_back_to_cleaner_candidate(self):
        # At 1024 scan, f08 looks clean (8% fg, high purity), but at 2048 refine f08 balloons to 28%
        # with fused passersby (purity collapses). Must try next candidate f12 which stays clean at 2048.
        frames = [f"f{i}" for i in range(16)]
        bright = np.full((100, 100, 3), 140, dtype=np.uint8)

        def predict_fn(rgb, src, max_side=None):
            idx = int(rgb[0, 0, 0])
            predict_fn.last_size = 1024 if max_side == 1024 else 2048
            m = self._rect_alpha(100, 100, 20, 82, 42, 58)  # ~9.9% persistent protagonist
            if idx in (0, 4):
                m[20:82, 24:44] = 255
                m[30:75, 2:14] = 255
            elif idx == 8 and max_side is None:
                # 2048px unexpectedly balloons into huge fused crowd
                m[10:95, 10:85] = 255
            elif idx == 12:
                m[20:82, 42:58] = 255
                if max_side == 1024:
                    m[5:18, 86:98] = 255  # tiny corner passerby makes f08 slightly outrank f12 at 1024
            return m

        predict_fn.last_size = None
        predict_fn.supports_max_side = True

        def read_fn(name):
            img = bright.copy()
            img[0, 0, 0] = int(name[1:])
            return (img, None)

        anchor, masks, meta = v2.select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=cv2)
        self.assertIn(anchor, (12, 15))
        self.assertLess(meta["fg_ratio"], 0.14)


if __name__ == "__main__":
    unittest.main()
