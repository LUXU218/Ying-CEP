"""Stage sparse interaction frames before dense SAM2/MEMatte or MatAnyone rendering."""

from contextlib import contextmanager
from inspect import signature

import numpy as np


def read_source(path):
    from PIL import Image
    with Image.open(path) as frame:
        # Paletted PNGs may carry transparency without an explicit alpha channel.
        if frame.mode != "RGBA":
            frame = frame.convert("RGBA")
        return frame.convert("RGB"), frame.getchannel("A")


def normalized_rgb(rgb, size, resample):
    import torch
    pixels = torch.from_numpy(np.array(rgb.resize((size, size), resample))).float()
    mean = torch.tensor([.485, .456, .406])
    std = torch.tensor([.229, .224, .225])
    return pixels.div_(255).sub_(mean).div_(std).permute(2, 0, 1)


def anchor_prompt(prompts):
    for item in prompts:
        if "box" in item or "mask" in item:
            return item
    for item in prompts:
        if 1 in item.get("labels", []):
            return item
    raise ValueError("A foreground point, box or mask is required.")


def checked_frame_index(index, total_frames):
    if type(index) is not int or not 0 <= index < total_frames:
        raise ValueError(f"Frame {index} outside sequence of {total_frames} frames.")
    return index


def _point_regions(shape, prompt):
    h, w = shape
    radius = max(8, round(min(h, w) * .08))
    axis = np.arange(-radius, radius + 1)
    taper = 1 - (np.hypot(axis[:, None], axis) / radius) ** 2
    for (px, py), label in zip(prompt["points"], prompt["labels"], strict=True):
        x, y = min(w-1, max(0, round(px))), min(h-1, max(0, round(py)))
        x0, y0 = max(0, x-radius), max(0, y-radius)
        x1, y1 = min(w, x+radius+1), min(h, y+radius+1)
        patch = taper[y0-y+radius:y1-y+radius, x0-x+radius:x1-x+radius]
        yield np.s_[y0:y1, x0:x1], (y-y0, x-x0), patch, bool(label)


def _connected(support, center):
    # The CPU SAM2 runtime includes SciPy but does not ship OpenCV.
    from scipy.ndimage import label
    support[center] = True
    components, _ = label(support, structure=np.ones((3, 3), bool))
    return components == components[center]


def local_correction(previous, candidate, prompt):
    """Only the clicked pixel is unconditional. Preserve soft edges outside model-supported changes."""
    binary = previous.dtype == np.bool_
    merged = previous.copy()
    for region, center, taper, keep in _point_regions(previous.shape, prompt):
        prior = previous[region]
        foreground = prior if binary else prior >= 128
        change = (foreground != keep) & (candidate[region] == keep) & (taper >= 0)
        connected = _connected(change, center)
        if binary:
            value = taper >= .5 if keep else taper <= .5
        else:
            # Reduce the update on translucent edges, except for the explicit click.
            prior = prior.astype(np.float32) / 255
            weight = np.maximum(0, taper) * (.25 + .75 * np.abs(2 * prior - 1))
            blended = prior + weight * (float(keep) - prior)
            blended[center] = float(keep)
            value = np.rint(blended * 255).astype(np.uint8)
        np.copyto(merged[region], value, where=connected)
    return merged


def manual_protection(alpha, prompt):
    """Pin click centers and protect connected foreground/background without hardening the perimeter."""
    if not prompt or not prompt.get("points"):
        return alpha, None
    corrected = alpha.copy()
    protected = np.zeros(alpha.shape, bool)
    for region, center, taper, keep in _point_regions(alpha.shape, prompt):
        patch = corrected[region]
        patch[center] = 255 if keep else 0
        matches = (patch >= 128) == keep
        protected[region] |= _connected(matches & (taper >= 0), center)
    return corrected, protected


def push_guided(window, index, rgb, alpha, source, prompt):
    alpha, protected = manual_protection(alpha, prompt)
    window.push(index, rgb, alpha, (source, protected), protected)


def mask_array(logits):
    return (logits[0, 0] > 0).cpu().numpy()


@contextmanager
def prompt_storage(state):
    """Keep sparse prompt masks on the compute device until SAM2 finishes combining them."""
    if not state.get("offload_state_to_cpu"):
        yield
        return
    # SAM2 copies logits to storage asynchronously, then immediately resizes them.
    # A CPU resize can read the previous selection before the GPU copy completes.
    storage = state["storage_device"]
    state["storage_device"] = state["device"]
    try:
        yield
    finally:
        state["storage_device"] = storage


def propagate(predictor, state, start, reverse=False, stop=None):
    """Evict only ordinary frame records beyond SAM2's memory and object-pointer horizon."""
    span = max(predictor.num_maskmem * predictor.memory_temporal_stride_for_eval,
               predictor.max_obj_ptrs_in_encoder)
    propagate_frames = predictor.propagate_in_video
    options = {"show_progress": False} if "show_progress" in signature(propagate_frames).parameters else {}
    for prediction in propagate_frames(
        state, start_frame_idx=start, reverse=reverse, **options,
        max_frame_num_to_track=None if stop is None else abs(start-stop),
    ):
        stale = prediction[0] + (span if reverse else -span)
        state["output_dict_per_obj"][0]["non_cond_frame_outputs"].pop(stale, None)
        yield prediction


def stage_prompts(predictor, state, prompts, anchor):
    """Propagate to each edit first so SAM2 sees prior logits when decoding the clicks."""
    predictor.add_all_frames_to_correct_as_cond = True
    predictor.max_cond_frames_in_attn = 4
    start = anchor["frame_index"]
    edits = {p["frame_index"]: p for p in prompts if p is not anchor}
    if len(edits) != len(prompts)-1 or start in edits:
        raise ValueError("Each annotation must target a distinct frame within the clip.")
    masks = {}
    for reverse in (False, True):
        indices = [i for i in edits if (i < start) == reverse]
        if not indices:
            continue
        stop = min(indices) if reverse else max(indices)
        for i, _, logits, *_ in propagate(predictor, state, start, reverse, stop):
            if i not in edits:
                continue
            prompt = edits[i]
            # A box is an explicit full selection. Points refine the tracked mask.
            with prompt_storage(state):
                _, _, proposed = predictor.add_new_points_or_box(
                    state, i, 1, points=prompt.get("points"), labels=prompt.get("labels"),
                    box=prompt.get("box"), clear_old_points="box" in prompt)
                mask = mask_array(proposed)
                if "box" not in prompt:
                    mask = local_correction(mask_array(logits), mask, prompt)
                    predictor.add_new_mask(state, i, 1, mask)
            # Commit before the generator advances, otherwise the next edit sees
            # the uncorrected prediction and can undo an earlier annotation.
            predictor.propagate_in_video_preflight(state)
            masks[i] = mask
            print(f"matte_correction={i} pixels={np.count_nonzero(mask)}", flush=True)
    if masks.keys() != edits.keys():
        raise ValueError(f"Propagation missed annotation frames: {sorted(edits.keys() - masks.keys())}")
    if edits:
        state["output_dict_per_obj"][0]["non_cond_frame_outputs"].clear()
    return masks
