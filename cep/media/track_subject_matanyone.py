"""Local CUDA image matting and streaming video matting with sparse SAM2 edits."""

import argparse
import hashlib
import importlib
import math
import os
from pathlib import Path
import sys
import tempfile
import time
import zlib

sys.path.insert(0, str(Path(__file__).absolute().parent))


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("config", "input", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--video-weight", type=Path)
    parser.add_argument("--hr-weight", type=Path)
    parser.add_argument("--sam-weight", type=Path)
    parser.add_argument("--prompt-json", type=Path)
    parser.add_argument("--seed-alpha", type=Path)
    parser.add_argument("--frame-index", type=int, default=0)
    parser.add_argument("--anchor-frame", type=int, default=None)
    parser.add_argument("--no-shot-split", action="store_true")
    parser.add_argument("--no-decontaminate", action="store_true")
    parser.add_argument("--edge-shift", type=float, default=0)
    parser.add_argument("--feather", type=float, default=0)
    return parser.parse_args()


def read_frame(path):
    from matte_postprocess import read_rgba
    return read_rgba(path)


def hr_predictor(weight):
    from safetensors.torch import load_file
    sys.path[:0] = [str(weight.parent), str(weight.parent.parent)]
    network = importlib.import_module(weight.parent.name + ".birefnet")
    model = network.BiRefNet(bb_pretrained=False)
    model.load_state_dict(load_file(str(weight)))
    model.eval().half().cuda()
    mean = torch.tensor([.485, .456, .406], device="cuda").view(3, 1, 1)
    std = torch.tensor([.229, .224, .225], device="cuda").view(3, 1, 1)

    def predict(rgb, source, max_side=None):
        from matte_postprocess import active_alpha_bbox
        h, w = rgb.shape[:2]
        x, y, right, bottom = active_alpha_bbox(source) or (0, 0, w, h)
        crop = Image.fromarray(rgb[y:bottom, x:right])
        side = 2048 if torch.cuda.mem_get_info()[0] + torch.cuda.memory_reserved() > 7*2**30 else 1024
        if max_side is not None:
            side = min(side, int(max_side))
        for size in dict.fromkeys((side, 1024)):
            try:
                small = crop.resize((size, size), Image.Resampling.LANCZOS)
                tensor = torch.as_tensor(np.array(small), device="cuda").permute(2, 0, 1)
                tensor = tensor.float().div_(255).sub_(mean).div_(std).half()
                started = time.perf_counter()
                logits = model(tensor[None])[-1][0, 0].float()
                if not torch.isfinite(logits).all():
                    raise FloatingPointError("BiRefNet-HR produced non-finite logits.")
                soft = logits.sigmoid().cpu().numpy()
                predict.last_size = size
                print(f"matte_hr={size} ms={(time.perf_counter()-started)*1000:.1f}", flush=True)
                alpha = np.zeros((h, w), np.uint8)
                resized = cv2.resize(soft, (right-x, bottom-y))
                resized *= 255
                alpha[y:bottom, x:right] = np.rint(resized, out=resized)
                return alpha
            except torch.cuda.OutOfMemoryError:
                if size == 1024:
                    raise
                print("BiRefNet-HR GPU memory exhausted, retrying at 1024", file=sys.stderr, flush=True)
            torch.cuda.empty_cache()

    predict.last_size = None
    predict.supports_max_side = True
    return predict


def sam_seeds(args, frames, prompts, anchor):
    from mam2.config import load_config
    from mam2.models.build import build_predictor
    from matte_guidance import mask_array, prompt_storage, stage_prompts
    from track_subject_mam2 import prepare_frames
    config = load_config(args.config)
    predictor = build_predictor(config.model, str(args.sam_weight), config.lora, torch.device("cuda"))
    with tempfile.TemporaryDirectory(dir=args.input, prefix="sam-seed-") as tmp, \
            torch.autocast("cuda", dtype=torch.bfloat16):
        prepare_frames(frames, Path(tmp), None)
        state = predictor.init_state(tmp, offload_video_to_cpu=True, offload_state_to_cpu=True)
        try:
            index = anchor["frame_index"]
            with prompt_storage(state):
                _, _, logits = predictor.add_new_points_or_box(
                    state, index, 1, points=anchor.get("points"), labels=anchor.get("labels"), box=anchor.get("box"))
            masks = {index: mask_array(logits)}
            masks.update(stage_prompts(predictor, state, prompts, anchor))
            return {i: mask.astype(np.uint8)*255 for i, mask in masks.items()}
        finally:
            state["images"].close()
            predictor.reset_state(state)


def _visible_luma(rgb, source):
    visible = source > 0 if source is not None else None
    if visible is not None and not visible.any():
        return None
    luma = rgb[..., 0] * np.float32(.299)
    scratch = np.empty_like(luma)
    for channel, factor in ((1, .587), (2, .114)):
        np.multiply(rgb[..., channel], np.float32(factor), out=scratch)
        luma += scratch
    return luma if visible is None else luma[visible]


def _enhance_dark_frame_for_hr(rgb, source=None):
    """Return a gentle gamma-lifted copy ONLY for severely dark frames to assist HR semantic detection.

    When source alpha is present, luminance statistics are computed strictly over visible pixels
    (source > 0) so transparent canvas padding never skews dark-scene detection.
    Original RGB pixels are never altered for output compositing.
    """
    sample = _visible_luma(rgb, source)
    if sample is None:
        return None
    if float(sample.mean()) >= 36.0 or float(np.percentile(sample, 90)) >= 75.0:
        return None
    # All channels are bytes. A 256-entry table avoids three full-resolution float planes.
    curve = np.power(np.arange(256, dtype=np.float32) / 255, 0.52)
    return (curve * 255).round().astype(np.uint8)[rgb]


def _area_factor(fg_ratio):
    if fg_ratio <= 0.0:
        return 0.0
    if fg_ratio < 0.002:
        return 0.15 * (fg_ratio / 0.002)
    if fg_ratio < 0.16:
        return 0.15 + 0.85 * ((fg_ratio / 0.16) ** 0.65)
    if fg_ratio <= 0.62:
        return 1.0
    if fg_ratio <= 0.88:
        return max(0.20, 1.0 - (fg_ratio - 0.62) / 0.30)
    return 0.10


def _effective_alpha(alpha, source=None):
    from matte_postprocess import apply_source_alpha
    return apply_source_alpha(alpha, source)


def score_auto_seed_mask(alpha, cv2_mod=None, source=None):
    """Score an automatic alpha seed for completeness, coherence, and visible foreground confidence."""
    eff_alpha = _effective_alpha(alpha, source=source)
    fg_mask = eff_alpha >= 128
    fg_pixels = int(np.count_nonzero(fg_mask))
    total_pixels = max(1, int(eff_alpha.size))
    fg_ratio = fg_pixels / float(total_pixels)
    if fg_pixels == 0:
        return {"score": 0.0, "fg_ratio": 0.0, "coherence": 0.0, "confidence": 0.0, "fg_pixels": 0}

    area_factor = _area_factor(fg_ratio)
    coherence = 1.0
    mod = cv2_mod if cv2_mod is not None else globals().get("cv2")
    if mod is not None:
        _, _, stats, _ = mod.connectedComponentsWithStats(fg_mask.view(np.uint8), connectivity=8)
        areas = stats[1:, mod.CC_STAT_AREA]
        if areas.size:
            top2 = int(np.partition(areas, max(0, areas.size - 2))[-2:].sum()) / float(fg_pixels)
            tiny_thresh = max(16, int(total_pixels * 0.0008))
            tiny_count = int(np.count_nonzero(areas < tiny_thresh))
            speck_penalty = max(0.75, 1.0 - max(0, tiny_count - 6) * 0.02)
            coherence = top2 * speck_penalty

    confidence = float(eff_alpha[fg_mask].mean()) / 255.0
    score = float(area_factor * (0.45 + 0.55 * coherence) * (0.50 + 0.50 * confidence))
    return {
        "score": score,
        "fg_ratio": fg_ratio,
        "coherence": coherence,
        "confidence": confidence,
        "fg_pixels": fg_pixels,
    }


def _call_predict(predict, rgb, source, max_side=None):
    if max_side is not None and getattr(predict, "supports_max_side", False):
        alpha = predict(rgb, source, max_side=max_side)
    else:
        alpha = predict(rgb, source)
    return alpha, getattr(predict, "last_size", None)


def _predict_with_dark_assist(predict, rgb, source, cv2_mod=None, max_side=None):
    alpha, size_raw = _call_predict(predict, rgb, source, max_side=max_side)
    if source is not None:
        alpha = alpha.copy()
        alpha[source == 0] = 0
    raw_stats = score_auto_seed_mask(alpha, cv2_mod=cv2_mod, source=source)
    raw_stats["hr_size"] = size_raw
    lifted = _enhance_dark_frame_for_hr(rgb, source=source)
    if lifted is None:
        return alpha, raw_stats, False
    alpha_lift, size_lift = _call_predict(predict, lifted, source, max_side=max_side)
    if source is not None:
        alpha_lift = alpha_lift.copy()
        alpha_lift[source == 0] = 0
    lift_stats = score_auto_seed_mask(alpha_lift, cv2_mod=cv2_mod, source=source)
    lift_stats["hr_size"] = size_lift
    if lift_stats["fg_ratio"] <= 0.65 and lift_stats["score"] > raw_stats["score"] * 1.04:
        return alpha_lift, lift_stats, True
    return alpha, raw_stats, False


def _thumb_dims(h, w, long_side=160):
    scale = min(1.0, float(long_side) / float(max(1, h, w)))
    return max(16, int(round(w * scale))), max(16, int(round(h * scale)))


def _resize_thumb(arr, tw, th, cv2_mod=None):
    if arr.shape[1] == tw and arr.shape[0] == th:
        return arr.copy()
    if cv2_mod is not None:
        return cv2_mod.resize(arr, (tw, th), interpolation=cv2_mod.INTER_AREA)
    ys = np.linspace(0, arr.shape[0] - 1, th).round().astype(np.int32)
    xs = np.linspace(0, arr.shape[1] - 1, tw).round().astype(np.int32)
    return arr[np.ix_(ys, xs)]


def _extract_logical_clusters(eff_thumb, rgb_thumb, cv2_mod):
    """Group spatially close connected components (+/-6% padded bbox) into logical subject instances.

    Merging nearby components preserves detached hair strands, flowing ribbons, and limbs briefly
    split by occluders, while keeping spatially separated passersby as distinct instances.
    """
    th, tw = eff_thumb.shape[:2]
    total_px = float(max(1, th * tw))
    fg = (eff_thumb >= 128).astype(np.uint8)
    num, labels, stats, _ = cv2_mod.connectedComponentsWithStats(fg, connectivity=8)
    min_cc = max(4, int(round(total_px * 0.0003)))
    raw_ccs = []
    for lbl in range(1, num):
        area = int(stats[lbl, cv2_mod.CC_STAT_AREA])
        if area < min_cc:
            continue
        x = int(stats[lbl, cv2_mod.CC_STAT_LEFT])
        y = int(stats[lbl, cv2_mod.CC_STAT_TOP])
        w = int(stats[lbl, cv2_mod.CC_STAT_WIDTH])
        h = int(stats[lbl, cv2_mod.CC_STAT_HEIGHT])
        raw_ccs.append((lbl, x, y, x + w, y + h, area))
    if not raw_ccs:
        return []

    pad_x = max(4, int(round(tw * 0.06)))
    pad_y = max(4, int(round(th * 0.06)))
    m = len(raw_ccs)
    parent = list(range(m))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for a in range(m):
        _, ax0, ay0, ax1, ay1, _ = raw_ccs[a]
        for b in range(a + 1, m):
            _, bx0, by0, bx1, by1, _ = raw_ccs[b]
            if (ax0 - pad_x) <= bx1 and (bx0 - pad_x) <= ax1 and (ay0 - pad_y) <= by1 and (by0 - pad_y) <= ay1:
                union(a, b)

    groups = {}
    for idx in range(m):
        groups.setdefault(find(idx), []).append(raw_ccs[idx])

    hsv_thumb = None
    has_color = False
    if rgb_thumb is not None and rgb_thumb.ndim == 3 and rgb_thumb.shape[:2] == (th, tw):
        if float(rgb_thumb.std()) > 4.0:
            hsv_thumb = cv2_mod.cvtColor(rgb_thumb, cv2_mod.COLOR_RGB2HSV)
            has_color = True

    clusters = []
    for members in groups.values():
        mask = np.zeros((th, tw), dtype=bool)
        x0, y0, x1, y1 = tw, th, 0, 0
        for lbl, lx0, ly0, lx1, ly1, _ in members:
            mask |= (labels == lbl)
            x0 = min(x0, lx0)
            y0 = min(y0, ly0)
            x1 = max(x1, lx1)
            y1 = max(y1, ly1)
        px_count = int(np.count_nonzero(mask))
        if px_count < min_cc:
            continue
        ys, xs = np.nonzero(mask)
        cx = float(xs.mean()) / float(max(1, tw - 1))
        cy = float(ys.mean()) / float(max(1, th - 1))
        area_ratio = px_count / total_px
        edge_px = int(np.count_nonzero((xs < 2) | (xs >= tw - 2)))
        edge_touch = edge_px / float(px_count)
        center_weight = 0.55 + 0.45 * math.exp(-(((cx - 0.5) ** 2) / 0.18 + ((cy - 0.52) ** 2) / 0.25))
        hist = None
        if has_color:
            mask_u8 = mask.astype(np.uint8) * 255
            hs = cv2_mod.calcHist([hsv_thumb], [0, 1], mask_u8, [12, 8], [0, 180, 0, 256]).flatten()
            v = cv2_mod.calcHist([hsv_thumb], [2], mask_u8, [8], [0, 256]).flatten()
            vec = np.concatenate([hs, v]).astype(np.float32)
            norm = float(np.linalg.norm(vec))
            if norm > 1e-6:
                hist = vec / norm
        clusters.append({
            "mask": mask,
            "bits": int.from_bytes(np.packbits(mask), "little"),
            "pixels": px_count,
            "area_ratio": area_ratio,
            "cx": cx,
            "cy": cy,
            "bbox": (x0 / float(tw), y0 / float(th), x1 / float(tw), y1 / float(th)),
            "edge_touch": edge_touch,
            "center_weight": center_weight,
            "hist": hist,
            "has_color": hist is not None,
        })
    clusters.sort(key=lambda c: c["area_ratio"], reverse=True)
    return clusters


def _bbox_gap(b1, b2):
    dx = max(0.0, max(b1[0] - b2[2], b2[0] - b1[2]))
    dy = max(0.0, max(b1[1] - b2[3], b2[1] - b1[3]))
    return math.hypot(dx, dy)


def _cluster_match(c1, c2):
    inter = (c1["bits"] & c2["bits"]).bit_count()
    union = c1["pixels"] + c2["pixels"] - inter
    iou = inter / float(max(1, union))
    dist2 = (c1["cx"] - c2["cx"]) ** 2 + (c1["cy"] - c2["cy"]) ** 2
    spatial_prox = math.exp(-dist2 / (2.0 * 0.28 * 0.28))
    size_sim = min(c1["area_ratio"], c2["area_ratio"]) / max(c1["area_ratio"], c2["area_ratio"], 1e-6)
    if c1["has_color"] and c2["has_color"]:
        app_sim = max(0.0, float(np.dot(c1["hist"], c2["hist"])))
        sim = 0.42 * app_sim + 0.38 * spatial_prox + 0.20 * size_sim
    else:
        sim = 0.72 * spatial_prox + 0.28 * size_sim
    return max(iou, sim)


def _temporal_support(per_frame):
    """Accumulate each region's best match per other frame with linear working memory."""
    # Identical masks and normalized histograms give identical scores against
    # every other frame. Keep their multiplicity, including repeated stills.
    groups = {}
    for clusters in per_frame.values():
        key = tuple((cl["bits"], cl["hist"].tobytes() if cl["has_color"] else None) for cl in clusters)
        groups.setdefault(key, []).append(clusters)
    frames = list(groups.values())
    totals = [[0.0] * len(group[0]) for group in frames]
    for i, group in enumerate(frames):
        left = group[0]
        if len(group) > 1:
            for a, cl in enumerate(left):
                totals[i][a] += (len(group) - 1) * _cluster_match(cl, cl)
        for j in range(i + 1, len(frames)):
            other = frames[j]
            right = other[0]
            best_right = [0.0] * len(right)
            for a, cl in enumerate(left):
                best = 0.0
                for b, oc in enumerate(right):
                    score = _cluster_match(cl, oc)
                    if score > best:
                        best = score
                    if score > best_right[b]:
                        best_right[b] = score
                totals[i][a] += best * len(other)
            for b, best in enumerate(best_right):
                totals[j][b] += best * len(group)
        # Empty frames contribute zero but still count in the denominator.
        for clusters in group:
            for cl, total in zip(clusters, totals[i], strict=True):
                cl["temporal_support"] = total / (len(per_frame) - 1)


def _analyze_temporal_instances(candidates, cv2_mod):
    """Evaluate cross-frame subject persistence and identify transient passersby cleanly.

    Returns a dict keyed by frame index containing:
      - clean_score: score of the retained subject mask after transient passerby pruning
      - core_purity: fraction of retained pixels persistently present across sampled frames
      - dropped_count: number of spatially separated transient passerby clusters pruned
      - dropped_area_ratio: total normalized area removed as transient passersby
      - keep_thumb / drop_thumb: boolean thumbnail masks (or None if no pruning needed)
      - multi_instance_scene: True when the clip exhibits multi-instance or occlusion contamination
    """
    valid = [c for c in candidates if c["stats"]["fg_pixels"] > 0 and c["eff_thumb"] is not None]
    if cv2_mod is None or len(valid) < 2:
        return {}

    presence = np.zeros_like(valid[0]["eff_thumb"], dtype=np.float32)
    per_frame_clusters = {}
    for c in valid:
        presence += c["eff_thumb"] >= 128
        per_frame_clusters[c["idx"]] = _extract_logical_clusters(c["eff_thumb"], c["rgb_thumb"], cv2_mod)
    presence /= len(valid)
    _temporal_support(per_frame_clusters)

    # Compute cross-frame temporal support and pixel persistence for every logical cluster
    k_valid = len(valid)
    for c in valid:
        idx = c["idx"]
        for cl in per_frame_clusters[idx]:
            p_vals = presence[cl["mask"]]
            cl["pixel_persistence"] = float(p_vals.mean()) if p_vals.size else 0.0
            cl["inst_score"] = (
                _area_factor(cl["area_ratio"])
                * (0.30 + 0.70 * cl["temporal_support"])
                * cl["center_weight"]
                * (0.60 + 0.40 * cl["pixel_persistence"])
            )

    results = {}
    multi_cluster_frames = 0
    any_dropped = False
    purities = []

    for c in valid:
        idx = c["idx"]
        cls = per_frame_clusters[idx]
        if not cls:
            results[idx] = {
                "effective_score": c["stats"]["score"],
                "clean_score": c["stats"]["score"],
                "core_purity": 1.0,
                "dropped_count": 0,
                "dropped_area_ratio": 0.0,
                "kept_area_ratio": c["stats"]["fg_ratio"],
                "keep_thumb": None,
                "drop_thumb": None,
                "cluster_count": 0,
            }
            continue

        sig_clusters = [cl for cl in cls if cl["area_ratio"] >= 0.008]
        if len(sig_clusters) >= 2:
            multi_cluster_frames += 1

        ranked = sorted(cls, key=lambda x: x["inst_score"], reverse=True)
        primary = ranked[0]
        kept = [primary]
        dropped = []

        can_prune = (
            k_valid >= 3
            and len(ranked) >= 2
            and primary["area_ratio"] >= 0.015
            and primary["temporal_support"] >= 0.48
        )
        for sec in ranked[1:]:
            if not can_prune:
                kept.append(sec)
                continue
            gap = _bbox_gap(primary["bbox"], sec["bbox"])
            if gap <= 0.04:
                kept.append(sec)
                continue
            # Strictly prune only spatially separated transient passersby or distant corner bystanders;
            # persistent co-protagonists remain untouched.
            is_transient = (
                sec["pixel_persistence"] < 0.65
                and sec["temporal_support"] < primary["temporal_support"] * 0.85
                and (
                    sec["area_ratio"] < primary["area_ratio"] * 0.85
                    or (sec["pixel_persistence"] < 0.58 and sec["temporal_support"] < primary["temporal_support"] * 0.80)
                    or (
                        gap > 0.10
                        and sec["pixel_persistence"] < 0.45
                        and sec["pixel_persistence"] < primary["pixel_persistence"] * 0.72
                    )
                )
            )
            is_edge_bystander = (
                sec["area_ratio"] < primary["area_ratio"] * 0.25
                and sec["edge_touch"] > 0.10
                and sec["pixel_persistence"] < 0.58
                and gap > 0.08
            )
            is_far_small_bystander = (
                sec["area_ratio"] < primary["area_ratio"] * 0.22
                and sec["area_ratio"] < 0.025
                and gap > 0.16
                and sec["pixel_persistence"] < 0.70
            )
            if is_transient or is_edge_bystander or is_far_small_bystander:
                dropped.append(sec)
            else:
                kept.append(sec)

        keep_mask = np.zeros_like(primary["mask"], dtype=bool)
        for cl in kept:
            keep_mask |= cl["mask"]
        drop_mask = np.zeros_like(primary["mask"], dtype=bool)
        for cl in dropped:
            drop_mask |= cl["mask"]

        kept_area = float(np.count_nonzero(keep_mask)) / float(max(1, keep_mask.size))
        drop_area = float(np.count_nonzero(drop_mask)) / float(max(1, drop_mask.size))
        kept_p = presence[keep_mask]
        core_purity = float(np.mean(kept_p * kept_p)) if kept_p.size else 0.0
        purities.append((idx, core_purity, kept_area))

        if dropped:
            any_dropped = True
            clean_thumb = np.where(keep_mask, c["eff_thumb"], 0).astype(np.uint8)
            clean_stats = score_auto_seed_mask(clean_thumb, cv2_mod=cv2_mod, source=None)
            clean_score = clean_stats["score"]
        else:
            clean_score = c["stats"]["score"]

        results[idx] = {
            "effective_score": clean_score,
            "clean_score": clean_score,
            "core_purity": core_purity,
            "dropped_count": len(dropped),
            "dropped_area_ratio": drop_area,
            "kept_area_ratio": kept_area,
            "keep_thumb": keep_mask if dropped else None,
            "drop_thumb": drop_mask if dropped else None,
            "cluster_count": len(cls),
        }

    # Detect whether this clip has genuine multi-instance, transient passerby, or fused spill/occlusion
    # interference across frames. Single clean moving characters keep their original scores untouched.
    valid_purities = [(idx, p, a) for idx, p, a in purities if a >= 0.02]
    purity_vals = [p for _, p, _ in valid_purities]
    purity_spread = (max(purity_vals) - min(purity_vals)) if len(purity_vals) >= 2 else 0.0
    # A single-cluster clip exhibits fused background spill or a fused crossing passerby only when
    # the highest-purity frame already represents a full subject (>=12% area) while a lower-purity
    # frame expands significantly beyond it (>=26% area, >=1.32x area, and >=0.18 purity drop).
    best_p_entry = max(valid_purities, key=lambda t: t[1]) if len(valid_purities) >= 2 else None
    worst_p_entry = min(valid_purities, key=lambda t: t[1]) if len(valid_purities) >= 2 else None
    single_cluster_spill = (
        best_p_entry is not None
        and worst_p_entry is not None
        and best_p_entry[2] >= 0.12
        and worst_p_entry[2] >= 0.26
        and worst_p_entry[2] >= best_p_entry[2] * 1.32
        and (best_p_entry[1] - worst_p_entry[1]) >= 0.18
    )
    multi_instance_scene = (
        any_dropped
        or multi_cluster_frames >= 2
        or (purity_spread >= 0.14 and multi_cluster_frames >= 1)
        or single_cluster_spill
    )

    for idx, info in results.items():
        info["multi_instance_scene"] = multi_instance_scene
        if multi_instance_scene:
            # Favor unoccluded anchor frames where the primary subject has high cross-frame core purity
            # (squared persistence penalizes transient occluders or fused spill blobs) and low clutter.
            # Neutralize `_area_factor` only above 12% full-subject scale so an extra passerby cannot
            # beat a clean protagonist, while half-body fragments (<12%) never outscore a full subject.
            kept_area = info["kept_area_ratio"]
            clutter_ratio = min(1.0, info["dropped_area_ratio"] / max(kept_area, 0.05))
            info["effective_score"] = float(
                info["clean_score"]
                * (0.20 + 0.80 * info["core_purity"])
                * (1.0 - 0.05 * clutter_ratio)
            )
    return results


def _apply_kept_instance_mask(alpha, keep_thumb, drop_thumb, cv2_mod):
    """Prune only full-resolution regions belonging to dropped transient passersby in O(H*W).

    Retained subject components AND distant faint translucent wisps/ribbons outside the dropped
    passerby zone keep 100% of their original full-resolution alpha.
    """
    if keep_thumb is None or drop_thumb is None or cv2_mod is None:
        return alpha, False
    h, w = alpha.shape[:2]
    th, tw = keep_thumb.shape[:2]
    k_keep = max(3, int(round(0.025 * max(tw, th)))) | 1
    k_drop = max(3, int(round(0.015 * max(tw, th)))) | 1
    keep_dil = cv2_mod.dilate(keep_thumb.astype(np.uint8), np.ones((k_keep, k_keep), np.uint8))
    drop_dil = cv2_mod.dilate(drop_thumb.astype(np.uint8), np.ones((k_drop, k_drop), np.uint8))
    keep_zone = cv2_mod.resize(keep_dil, (w, h), interpolation=cv2_mod.INTER_NEAREST) > 0
    drop_zone = cv2_mod.resize(drop_dil, (w, h), interpolation=cv2_mod.INTER_NEAREST) > 0

    fg = (alpha >= 128).view(np.uint8)
    num, labels, _, _ = cv2_mod.connectedComponentsWithStats(fg, connectivity=8)
    if num <= 1:
        return alpha, False

    ov_keep = np.bincount(labels[keep_zone], minlength=num)
    ov_drop = np.bincount(labels[drop_zone], minlength=num)
    # Keep ties and unmarked components. Label zero is always background.
    lut = np.where(ov_drop > ov_keep, np.uint8(2), np.uint8(1))
    lut[0] = 0

    cls_map = lut[labels]
    kept_bin = (cls_map == 1).view(np.uint8)
    dropped_bin = (cls_map == 2).view(np.uint8)
    if not np.any(kept_bin):
        return alpha, False

    pad_keep = max(7, int(round(0.008 * max(h, w)))) | 1
    pad_drop = max(9, int(round(0.012 * max(h, w)))) | 1
    kept_guard = cv2_mod.dilate(kept_bin, cv2_mod.getStructuringElement(cv2_mod.MORPH_ELLIPSE, (pad_keep, pad_keep))) > 0
    if np.any(dropped_bin):
        drop_expand = cv2_mod.dilate(dropped_bin, cv2_mod.getStructuringElement(cv2_mod.MORPH_ELLIPSE, (pad_drop, pad_drop))) > 0
        remove_zone = (drop_expand | drop_zone) & (~kept_guard)
        # Ensure opaque dropped pixels themselves are always cleared even near a boundary
        remove_zone |= (dropped_bin > 0)
    else:
        remove_zone = drop_zone & (~kept_guard)

    if not np.any(remove_zone & (alpha > 0)):
        return alpha, False
    filtered = np.where(remove_zone, np.uint8(0), alpha)
    if not np.any(filtered >= 128):
        return alpha, False
    return filtered, True


def split_video_shots(frames, read_fn, cv2_mod=None, min_shot_len=3):
    """Detect hard scene cuts so multi-shot clips re-anchor per shot without cross-shot bleeding.

    Uses alpha-weighted visible RGB and 3D HSV (hue/saturation/value) histograms so same-hue
    brightness cuts are caught while hidden RGB behind transparent source pixels never causes
    false cuts. Single-shot clips return [(0, len(frames))].
    """
    n = len(frames)
    mod = cv2_mod if cv2_mod is not None else globals().get("cv2")
    if n < 2 * min_shot_len or mod is None:
        return [(0, n)]

    prev_vis = None
    prev_hist = None
    prev_luma = 0.0
    cuts = [0]
    from matte_postprocess import prefetch_frames
    with prefetch_frames(frames, read_fn) as decoded:
        for i, (rgb, source) in enumerate(decoded):
            small = mod.resize(rgb, (64, 36), interpolation=mod.INTER_AREA)
            small_f = small.astype(np.float32)
            if source is not None:
                src_small = mod.resize(source, (64, 36), interpolation=mod.INTER_AREA)
                vis_mask = (src_small > 0).astype(np.uint8) * 255
                vis_weight = src_small.astype(np.float32) / 255.0
                vis_rgb = small_f * vis_weight[..., None]
                vis_pixels = int(np.count_nonzero(vis_mask))
                if vis_pixels == 0:
                    prev_vis = vis_rgb
                    prev_hist = None
                    prev_luma = 0.0
                    continue
                cur_luma = float(vis_rgb.mean(axis=2)[src_small > 0].mean())
            else:
                vis_mask = None
                vis_rgb = small_f
                cur_luma = float(small_f.mean())

            hsv = mod.cvtColor(small, mod.COLOR_RGB2HSV)
            hist = mod.calcHist([hsv], [0, 1, 2], vis_mask, [8, 4, 8], [0, 180, 0, 256, 0, 256])
            mod.normalize(hist, hist, alpha=1.0, beta=0.0, norm_type=mod.NORM_L1)
            if prev_vis is not None and prev_hist is not None:
                corr = float(mod.compareHist(prev_hist, hist, mod.HISTCMP_CORREL))
                diff = float(np.abs(vis_rgb - prev_vis).mean())
                bright_enough = cur_luma > 15.0 or prev_luma > 15.0
                if bright_enough and corr < 0.25 and diff > 48.0 and (i - cuts[-1]) >= min_shot_len and (n - i) >= min_shot_len:
                    cuts.append(i)
            prev_vis = vis_rgb
            prev_hist = hist
            prev_luma = cur_luma
    cuts.append(n)
    return [(cuts[k], cuts[k + 1]) for k in range(len(cuts) - 1)]


MIN_RELIABLE_SEED_SCORE = 0.45
MAX_UNRELIABLE_SPILL_RATIO = 0.92


def _is_full_frame_spill(stats):
    return stats["score"] < MIN_RELIABLE_SEED_SCORE and stats["fg_ratio"] >= MAX_UNRELIABLE_SPILL_RATIO


def _shot_is_blank(sub_frames, read_fn):
    """Return True only when sampled frames in a shot are genuinely transparent or pure black."""
    m = len(sub_frames)
    if m == 0:
        return True
    indices = list(dict.fromkeys([0, m // 4, m // 2, (3 * m) // 4, m - 1]))
    for idx in indices:
        rgb, source = read_fn(sub_frames[idx])
        sample = _visible_luma(rgb, source)
        if sample is None:
            continue
        if float(sample.mean()) >= 8.0 or float(sample.std()) >= 4.0:
            return False
    return True


def select_auto_seed_frame(frames, read_fn, predict_fn, cv2_mod=None, preferred_anchor=None, scan_max_side=1024, exhaustive=False):
    """Select the cleanest, most persistent automatic anchor frame for bidirectional video matting.

    Uses cross-frame logical instance persistence to isolate the main subject from transient passersby,
    falls back across ranked candidates if full-resolution refinement collapses, rejects pure full-frame
    spill masks, and honors an optional verified preview anchor frame for preview/export consistency.
    """
    mod = cv2_mod if cv2_mod is not None else globals().get("cv2")
    n = len(frames)
    empty_meta = {
        "candidates": 0, "selected": 0, "score": 0.0, "fg_ratio": 0.0,
        "dark_lifted": False, "pruned": False, "dropped_instances": 0, "core_purity": 0.0, "hr_size": None,
    }
    if n == 0:
        return 0, {}, empty_meta
    if n == 1:
        rgb, source = read_fn(frames[0])
        if source is not None and not source.any():
            return 0, {}, {**empty_meta, "candidates": 1}
        alpha, stats, lifted = _predict_with_dark_assist(predict_fn, rgb, source, cv2_mod=mod, max_side=None)
        if stats["fg_pixels"] > 0 and not _is_full_frame_spill(stats):
            return 0, {0: alpha}, {
                "candidates": 1, "selected": 0, "score": stats["score"], "fg_ratio": stats["fg_ratio"],
                "dark_lifted": lifted, "pruned": False, "dropped_instances": 0, "core_purity": 1.0,
                "hr_size": stats.get("hr_size"),
            }
        return 0, {}, {
            **empty_meta, "candidates": 1, "fg_ratio": float(stats["fg_ratio"]),
            "dark_lifted": lifted, "hr_size": stats.get("hr_size"),
        }

    use_two_stage = bool(getattr(predict_fn, "supports_max_side", False) and scan_max_side)
    pref = preferred_anchor if (preferred_anchor is not None and 0 <= preferred_anchor < n) else None
    if exhaustive:
        base_primary = list(range(n))
        if pref is not None:
            base_primary = [pref] + base_primary
        primary = list(dict.fromkeys(base_primary))
        fallback = []
    else:
        base_primary = [0, n // 4, n // 2, (3 * n) // 4, n - 1]
        if pref is not None:
            base_primary = [pref] + base_primary
        primary = [i for i in dict.fromkeys(base_primary) if i < n]
        fallback = [i for i in dict.fromkeys([1, 2, 3]) if i < n and i not in primary]

    candidates = []
    best_raw_score = 0.0
    tw = th = None
    from matte_postprocess import prefetch_frames
    for batch in (primary, fallback):
        with prefetch_frames((frames[i] for i in batch), read_fn) as decoded:
            for i, (rgb, source) in zip(batch, decoded, strict=True):
                if source is not None and not source.any():
                    continue
                alpha, stats, lifted = _predict_with_dark_assist(
                    predict_fn, rgb, source, cv2_mod=mod, max_side=(scan_max_side if use_two_stage else None)
                )
                if stats["fg_pixels"] > 0:
                    if tw is None:
                        tw, th = _thumb_dims(alpha.shape[0], alpha.shape[1], long_side=160)
                    eff = _effective_alpha(alpha, source=source)
                    eff_thumb = _resize_thumb(eff, tw, th, cv2_mod=mod)
                    rgb_thumb = _resize_thumb(rgb, tw, th, cv2_mod=mod)
                    compressed = None if use_two_stage else zlib.compress(alpha.tobytes(), level=1)
                    candidates.append({
                        "idx": i,
                        "shape": alpha.shape,
                        "compressed": compressed,
                        "stats": stats,
                        "lifted": lifted,
                        "eff_thumb": eff_thumb,
                        "rgb_thumb": rgb_thumb,
                    })
                    if stats["score"] > best_raw_score:
                        best_raw_score = stats["score"]
        if best_raw_score >= MIN_RELIABLE_SEED_SCORE or not fallback:
            break

    if not candidates:
        return 0, {}, {**empty_meta, "candidates": len(primary) + len(fallback)}

    temporal = _analyze_temporal_instances(candidates, mod)
    for c in candidates:
        tinfo = temporal.get(c["idx"])
        c["effective_score"] = tinfo["effective_score"] if tinfo else c["stats"]["score"]
        c["clean_score"] = tinfo["clean_score"] if tinfo else c["stats"]["score"]
        c["tinfo"] = tinfo

    # Reject pure full-frame background spill when NO non-spill candidate exists anywhere.
    viable = [c for c in candidates if not _is_full_frame_spill(c["stats"]) or c["clean_score"] >= MIN_RELIABLE_SEED_SCORE]
    if not viable:
        return 0, {}, {**empty_meta, "candidates": len(candidates)}

    multi_scene = any(bool(c["tinfo"] and c["tinfo"]["multi_instance_scene"]) for c in viable)
    first = min(viable, key=lambda c: c["idx"])
    best = max(viable, key=lambda c: (c["effective_score"], -c["idx"]))

    chosen = None
    if pref is not None:
        pref_cand = next((c for c in viable if c["idx"] == pref), None)
        if pref_cand is not None and pref_cand["clean_score"] >= MIN_RELIABLE_SEED_SCORE:
            chosen = pref_cand

    if chosen is None:
        if multi_scene:
            choose_best = best["idx"] != first["idx"] and (
                best["effective_score"] >= first["effective_score"] * 1.06
                or (first["stats"]["fg_ratio"] < 0.05 and best["stats"]["fg_ratio"] >= first["stats"]["fg_ratio"] * 1.6 and best["effective_score"] > first["effective_score"])
            )
            chosen = best if choose_best else first
        else:
            choose_best = best["idx"] != first["idx"] and (
                best["effective_score"] >= first["effective_score"] * 1.15
                or (first["stats"]["fg_ratio"] < 0.05 and best["stats"]["fg_ratio"] >= first["stats"]["fg_ratio"] * 1.6 and best["effective_score"] > first["effective_score"])
            )
            chosen = best if choose_best else first

    ranked_fallbacks = sorted(
        [c for c in viable if c is not chosen],
        key=lambda c: (c["effective_score"], -c["idx"]),
        reverse=True,
    )
    refine_order = [chosen] + ranked_fallbacks

    best_degraded = None
    degraded_checks = 0
    for cand_pos, cand in enumerate(refine_order):
        idx = cand["idx"]
        lifted = cand["lifted"]
        hr_size = cand["stats"].get("hr_size")
        scan_tinfo = cand["tinfo"]
        tinfo = scan_tinfo
        if use_two_stage:
            rgb_sel, src_sel = read_fn(frames[idx])
            alpha, final_stats, lifted = _predict_with_dark_assist(predict_fn, rgb_sel, src_sel, cv2_mod=mod, max_side=None)
            hr_size = final_stats.get("hr_size")
            final_source = src_sel
            if final_stats["fg_pixels"] == 0 or _is_full_frame_spill(final_stats):
                continue
            # Re-run temporal instance analysis on a shallow copy with the full-res refined mask
            # so any newly detected distant transient bystander at 2048px is checked against persistence.
            if mod is not None and tw is not None and th is not None and len(candidates) >= 2:
                updated_cands = [
                    ({**c, "eff_thumb": _resize_thumb(_effective_alpha(alpha, source=src_sel), tw, th, cv2_mod=mod), "stats": final_stats}
                     if c["idx"] == idx else c)
                    for c in candidates
                ]
                temporal_refined = _analyze_temporal_instances(updated_cands, mod)
                if idx in temporal_refined:
                    tinfo = temporal_refined[idx]
        else:
            alpha = np.frombuffer(zlib.decompress(cand["compressed"]), dtype=np.uint8).reshape(cand["shape"]).copy()
            final_source = None
            final_stats = cand["stats"]

        pruned = False
        if tinfo and tinfo.get("keep_thumb") is not None and tinfo.get("drop_thumb") is not None:
            alpha, pruned = _apply_kept_instance_mask(alpha, tinfo["keep_thumb"], tinfo["drop_thumb"], mod)

        final_scored = score_auto_seed_mask(alpha, cv2_mod=mod, source=final_source) if (pruned or use_two_stage) else final_stats
        if final_scored["fg_pixels"] == 0 or _is_full_frame_spill(final_scored):
            continue
        reported_score = float(tinfo["effective_score"]) if (use_two_stage and tinfo and "effective_score" in tinfo) else float(final_scored["score"] if not tinfo else cand["effective_score"])
        if use_two_stage and not (tinfo and tinfo.get("multi_instance_scene")):
            reported_score = float(final_scored["score"])
        meta = {
            "candidates": len(candidates),
            "selected": idx,
            "score": reported_score,
            "fg_ratio": float(final_scored["fg_ratio"]),
            "dark_lifted": bool(lifted),
            "pruned": bool(pruned),
            "dropped_instances": int(tinfo["dropped_count"]) if (tinfo and pruned) else 0,
            "core_purity": float(tinfo["core_purity"]) if tinfo else 1.0,
            "hr_size": hr_size,
        }
        # Guard against two-stage 2048px refinement suddenly ballooning into fused passersby/spill
        # compared to the 1024px scan: check up to 1 backup candidate and return the cleaner result.
        if (
            use_two_stage
            and pref is None
            and scan_tinfo
            and tinfo
            and tinfo.get("multi_instance_scene")
            and degraded_checks < 1
            and cand_pos + 1 < len(refine_order)
            and float(final_scored["fg_ratio"]) >= max(0.12, float(scan_tinfo["kept_area_ratio"]) * 1.50)
            and float(tinfo["core_purity"]) < float(scan_tinfo["core_purity"]) * 0.82
        ):
            best_degraded = (idx, {idx: alpha}, meta)
            degraded_checks += 1
            continue
        if best_degraded is not None and best_degraded[2]["score"] > meta["score"]:
            return best_degraded
        return idx, {idx: alpha}, meta

    if best_degraded is not None:
        return best_degraded
    return 0, {}, {**empty_meta, "candidates": len(candidates)}


def _emit_seed_meta(meta, shot_index=None):
    prefix = f"shot:{shot_index} " if shot_index is not None else ""
    if meta.get("hr_size") is not None:
        print(f"matte_hr_selected={meta['hr_size']}", flush=True)
    print(
        f"matte_seed_select={prefix}candidates:{meta['candidates']} anchor:{meta['selected']} "
        f"score:{meta['score']:.3f} fg:{meta['fg_ratio']*100:.2f}% "
        f"dark_lifted:{int(meta['dark_lifted'])} pruned:{int(meta.get('pruned', False))} "
        f"purity:{meta.get('core_purity', 1.0):.2f}",
        flush=True,
    )


def plan_multi_shot_seeds(frames, shots, read_fn, predict_fn, cv2_mod=None, anchor_frame=None):
    """Select and compress per-shot automatic seeds, honoring anchor_frame strictly in its own shot.

    Blank/black shots are marked blank (matte_shot_empty). Non-blank shots that fail detection retry
    exhaustively across every frame in that shot; if still empty, returns failed_shots so callers
    fail loudly instead of silently delivering all-transparent video.
    """
    shot_plans = []
    first_valid = None
    failed_shots = []
    for s_idx, (s, e) in enumerate(shots):
        sub_frames = frames[s:e]
        local_pref = (anchor_frame - s) if (anchor_frame is not None and s <= anchor_frame < e) else None
        s_start, s_masks, s_meta = select_auto_seed_frame(
            sub_frames, read_fn, predict_fn, cv2_mod=cv2_mod, preferred_anchor=local_pref
        )
        if not s_masks or not np.any(s_masks[s_start] >= 128):
            if _shot_is_blank(sub_frames, read_fn):
                shot_plans.append({
                    "shot_index": s_idx, "start": s, "end": e, "status": "blank",
                    "local_anchor": None, "seed_compressed": None, "seed_shape": None, "meta": s_meta,
                })
                continue
            # Exhaustively search every frame in this non-blank shot before declaring failure
            s_start, s_masks, s_meta = select_auto_seed_frame(
                sub_frames, read_fn, predict_fn, cv2_mod=cv2_mod, preferred_anchor=local_pref, exhaustive=True
            )
            if not s_masks or not np.any(s_masks[s_start] >= 128):
                failed_shots.append((s_idx, s, e))
                shot_plans.append({
                    "shot_index": s_idx, "start": s, "end": e, "status": "failed",
                    "local_anchor": None, "seed_compressed": None, "seed_shape": None, "meta": s_meta,
                })
                continue
        seed = s_masks[s_start]
        if first_valid is None:
            first_valid = {
                "shot_index": s_idx,
                "global_anchor": s + s_start,
                "seed": seed,
                "meta": {**s_meta, "selected": s + s_start},
            }
        shot_plans.append({
            "shot_index": s_idx,
            "start": s,
            "end": e,
            "status": "ok",
            "local_anchor": s_start,
            "seed_compressed": zlib.compress(seed.tobytes(), level=1),
            "seed_shape": seed.shape,
            "meta": s_meta,
        })
    return shot_plans, first_valid, failed_shots


def seeds(args, frames, predictor=None):
    from matte_guidance import anchor_prompt, checked_frame_index
    from track_subject_mam2 import build_manual_prompts
    if args.prompt_json or args.seed_alpha:
        with Image.open(frames[0]) as first:
            w, h = first.size
    if args.prompt_json:
        prompts = build_manual_prompts(args.prompt_json, w, h, len(frames), None)
        anchor = anchor_prompt(prompts)
        return (anchor["frame_index"], sam_seeds(args, frames, prompts, anchor),
                {p["frame_index"]: p for p in prompts})
    if args.seed_alpha:
        checked_frame_index(args.frame_index, len(frames))
        with Image.open(args.seed_alpha) as image:
            if image.size != (w, h):
                raise ValueError("Seed mask size does not match the input.")
            return args.frame_index, {args.frame_index: np.array(image.getchannel("A"))}, {}
    predict = predictor if predictor is not None else hr_predictor(args.hr_weight)
    pref = args.anchor_frame
    if pref is not None:
        checked_frame_index(pref, len(frames))
    start, masks, meta = select_auto_seed_frame(frames, read_frame, predict, cv2_mod=cv2, preferred_anchor=pref)
    if masks:
        _emit_seed_meta(meta)
    return start, masks, {}


def video_model(weight):
    sys.path.insert(0, str(weight.parent))
    from matanyone.model.matanyone import MatAnyone
    from omegaconf import OmegaConf
    folder = weight.parent / "matanyone" / "config"
    cfg = OmegaConf.load(folder / "eval_matanyone_config.yaml")
    cfg.model = OmegaConf.load(folder / "model/base.yaml")
    # The checkpoint includes both encoders. Never ask torchvision for ImageNet weights.
    cfg.model.pretrained_resnet = False
    net = MatAnyone(cfg, single_object=True)
    net.load_state_dict(torch.load(weight, map_location="cpu", weights_only=True))
    return net.eval().cuda()


def render_video(net, frames, start, masks, prompts, cap, save):
    from matanyone.inference.inference_core import InferenceCore
    from matte_guidance import local_correction, push_guided
    from matte_postprocess import PipelinedWindow, guide_alpha_edges, prefetch_frames, protect_trimap
    h, w = masks[start].shape
    # Memory attention scales quadratically in the pixel count.
    scale = min(1., cap/max(h, w), (cap*cap*9/16/(h*w))**.5)
    size = (max(1, round(w*scale)), max(1, round(h*scale)))

    def encode(array):
        if scale < 1:
            array = cv2.resize(array, size, interpolation=cv2.INTER_AREA)
        return torch.as_tensor(array if array.flags.writeable else array.copy(), device="cuda").float()

    def decode(output):
        pred = output[1].float()
        if not torch.isfinite(pred).all():
            raise FloatingPointError("MatAnyone produced non-finite alpha.")
        alpha = pred.clamp(0, 1).mul_(255).round_().byte().cpu().numpy()
        return cv2.resize(alpha, (w, h)) if scale < 1 else alpha

    for step in (1, -1):
        if step == -1 and not start:
            break
        core = InferenceCore(net, device=torch.device("cuda"))
        indices = range(start, len(frames) if step == 1 else -1, step)
        with PipelinedWindow(save) as window, prefetch_frames(frames[i] for i in indices) as decoded:
            for i, (rgb, source) in zip(indices, decoded, strict=True):
                if rgb.shape[:2] != (h, w):
                    raise ValueError("Video dimensions changed within the sequence.")
                image = encode(rgb).permute(2, 0, 1).div_(255)
                if i == start:
                    core.step(image, encode(masks[i]), objects=[1])
                    for _ in range(5):
                        output = core.step(image, first_frame_pred=True)
                    if step == -1:
                        continue
                    alpha = decode(output)
                    alpha = protect_trimap(alpha, np.divide(masks[i], 255, dtype=np.float32))
                else:
                    alpha = decode(core.step(image))
                    if i in masks:
                        # A normal step retains existing working memory. first_frame_pred
                        # would clear it, losing appearance before the edit.
                        prompt = prompts[i]
                        mask = masks[i]
                        if "box" not in prompt:
                            mask = local_correction(alpha, mask >= 128, prompt)
                        core.step(image, encode(mask), objects=[1])
                        alpha = decode(core.step(image))
                        alpha = protect_trimap(alpha, np.divide(mask, 255, dtype=np.float32))
                if scale < 1:
                    alpha = guide_alpha_edges(rgb, alpha)
                push_guided(window, i, rgb, alpha, source, prompts.get(i))
        del core


def run(args):
    from track_subject_mam2 import FRAME_NAME
    from matte_postprocess import PngWriter, apply_matte_postprocess, prefetch_frames
    frames = sorted(p for p in args.input.iterdir() if FRAME_NAME.fullmatch(p.name))
    if not frames or any(args.output.glob("frame-*.png")):
        raise ValueError("Expected a PNG sequence and an empty output directory.")
    torch.backends.cudnn.benchmark = len(frames) >= 120

    def save(i, rgb, alpha, extra):
        source, protected = extra
        color, opacity = apply_matte_postprocess(
            rgb, alpha, source, protected=protected, clean_mist=False, decontaminate=not args.no_decontaminate,
            edge_shift=args.edge_shift, feather=args.feather)
        writer.submit(args.output / frames[i].name, color, opacity)

    if not args.video_weight:
        predict = hr_predictor(args.hr_weight)
        with PngWriter(len(frames)) as writer, prefetch_frames(frames) as decoded:
            for i, (rgb, source) in enumerate(decoded):
                alpha, stats, _ = _predict_with_dark_assist(predict, rgb, source, cv2_mod=cv2, max_side=None)
                if stats.get("hr_size") is not None:
                    print(f"matte_hr_selected={stats['hr_size']}", flush=True)
                save(i, rgb, alpha, (source, None))
        return 0

    auto_hr = (not args.prompt_json) and (not args.seed_alpha)
    if auto_hr and args.anchor_frame is not None:
        from matte_guidance import checked_frame_index
        checked_frame_index(args.anchor_frame, len(frames))
    shots = [(0, len(frames))]
    if auto_hr and (not args.no_shot_split):
        shots = split_video_shots(frames, read_frame, cv2_mod=cv2)

    if len(shots) == 1:
        start, masks, prompts = seeds(args, frames)
        if not masks or not np.any(masks[start] >= 128):
            print("matte_backend_unavailable=seed", file=sys.stderr, flush=True)
            return 1
        seed = masks[start]
        print(f"matte_seed={hashlib.sha256(seed.tobytes()).hexdigest()} {np.count_nonzero(seed>=128)}", flush=True)
        print(f"matte_anchor={start}", flush=True)
        shot_plans = None
    else:
        # Multi-shot automatic mode: anchor and reset MatAnyone memory independently per hard-cut shot,
        # preserving user preview anchor_frame strictly inside the shot that contains it.
        print(f"matte_shots={len(shots)} ranges={','.join(f'{s}-{e-1}' for s, e in shots)}", flush=True)
        predict = hr_predictor(args.hr_weight)
        shot_plans, first_valid, failed_shots = plan_multi_shot_seeds(
            frames, shots, read_frame, predict, cv2_mod=cv2, anchor_frame=args.anchor_frame
        )
        del predict
        for plan in shot_plans:
            s_idx, s, e = plan["shot_index"], plan["start"], plan["end"]
            if plan["status"] == "blank":
                print(f"matte_shot_empty={s_idx}:{s}-{e-1}", flush=True)
            elif plan["status"] == "failed":
                print(f"matte_shot_failed={s_idx}:{s}-{e-1}", file=sys.stderr, flush=True)
            else:
                sm = plan["meta"]
                print(
                    f"matte_shot_meta=shot:{s_idx} range:{s}-{e-1} anchor:{s + plan['local_anchor']} "
                    f"hr:{sm.get('hr_size') or 0} score:{sm['score']:.3f} fg:{sm['fg_ratio']*100:.2f}% "
                    f"dark_lifted:{int(sm['dark_lifted'])} pruned:{int(sm.get('pruned', False))} "
                    f"purity:{sm.get('core_purity', 1.0):.2f}",
                    flush=True,
                )
        if failed_shots or first_valid is None:
            print("matte_backend_unavailable=seed", file=sys.stderr, flush=True)
            return 1
        # Emit metadata from the same shot as the first valid seed.
        _emit_seed_meta(first_valid["meta"], shot_index=first_valid["shot_index"])
        first_anchor, first_seed = first_valid["global_anchor"], first_valid["seed"]
        print(f"matte_seed={hashlib.sha256(first_seed.tobytes()).hexdigest()} {np.count_nonzero(first_seed>=128)}", flush=True)
        print(f"matte_anchor={first_anchor}", flush=True)
    torch.cuda.empty_cache()
    net = video_model(args.video_weight)
    free = torch.cuda.mem_get_info()[0]
    for cap in ([1920, 1280, 960] if free > 7*2**30 else [1280, 960]):
        try:
            started = time.perf_counter()
            # All CPU and PNG workers must finish before deleting a failed attempt.
            with PngWriter(len(frames)) as writer, torch.autocast("cuda", dtype=torch.float16):
                if shot_plans is None:
                    render_video(net, frames, start, masks, prompts, cap, save)
                for plan in shot_plans or ():
                    s, e = plan["start"], plan["end"]
                    sub_frames = frames[s:e]
                    if plan["status"] == "blank":
                        with prefetch_frames(sub_frames) as decoded:
                            for local_i, (rgb, source) in enumerate(decoded):
                                save(s + local_i, rgb, np.zeros(rgb.shape[:2], dtype=np.uint8), (source, None))
                    else:
                        seed_arr = np.frombuffer(zlib.decompress(plan["seed_compressed"]), dtype=np.uint8).reshape(plan["seed_shape"]).copy()
                        render_video(
                            net, sub_frames, plan["local_anchor"], {plan["local_anchor"]: seed_arr}, {}, cap,
                            lambda local_i, rgb, alpha, extra, base=s: save(base + local_i, rgb, alpha, extra),
                        )
            print(f"matte_video={cap} seconds={time.perf_counter()-started:.3f}", flush=True)
            return 0
        except torch.cuda.OutOfMemoryError:
            if cap == 960:
                raise
            print(f"MatAnyone GPU memory exhausted at {cap}, reducing resolution", file=sys.stderr, flush=True)
            for frame in frames:
                (args.output / frame.name).unlink(missing_ok=True)
        torch.cuda.empty_cache()


def main():
    global torch, cv2, np, Image
    args = arguments()
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ.setdefault("CUDA_CACHE_DISABLE", "1")
    try:
        from track_subject_mam2 import setup_paths
        setup_paths(args.config)
        import torch
        import cv2
        import numpy as np
        from PIL import Image
        if not torch.cuda.is_available() or (args.prompt_json and not torch.cuda.is_bf16_supported()):
            print("matte_backend_unavailable=cuda", file=sys.stderr, flush=True)
            return 1
        torch.set_num_threads(min(torch.get_num_threads(), 4))
        cv2.setNumThreads(min(4, os.cpu_count() or 1))
        with torch.inference_mode():
            try:
                status = run(args)
            except torch.cuda.OutOfMemoryError as error:
                print(f"matte_backend_unavailable=memory: {error}", file=sys.stderr, flush=True)
                return 1
        print(f"matte_gpu_peak_mib={torch.cuda.max_memory_allocated()/2**20:.1f}", flush=True)
        return status
    except ImportError as error:
        print(f"matte_backend_unavailable=runtime: {error}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
