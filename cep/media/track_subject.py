"""Propagate user-selected subject prompts (single/multi-frame box/points) with SAM 2.1 + decontamination."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
import sys
from pathlib import Path


def arguments():
    parser = argparse.ArgumentParser()
    for name in ("weight", "input", "output"):
        parser.add_argument(name, type=Path)
    parser.add_argument("x", type=float, nargs="?")
    parser.add_argument("y", type=float, nargs="?")
    parser.add_argument("--prompt-json", type=Path)
    parser.add_argument("--no-decontaminate", action="store_true")
    parser.add_argument("--edge-shift", type=float, default=0.0)
    parser.add_argument("--feather", type=float, default=0.0)
    return parser.parse_args()


def load_prompts(args, width, height, total_frames):
    from track_subject_mam2 import build_manual_prompts, _map_prompt_entry
    if args.prompt_json is not None:
        return build_manual_prompts(args.prompt_json, width, height, total_frames, None)
    if args.x is None or args.y is None:
        raise ValueError("Either x y or --prompt-json is required.")
    entry = {"points": [[args.x, args.y]], "labels": [1]}
    return [_map_prompt_entry(entry, width, height, total_frames, None)]


def remove_unselected_haze(alpha):
    """Keep soft SAM edges connected to a positive logit, excluding isolated background responses."""
    import numpy as np
    from scipy.ndimage import label
    components, count = label(alpha >= 7, structure=np.ones((3, 3), bool))
    keep = np.zeros(count + 1, dtype=bool)
    keep[components[alpha >= 128]] = True
    return np.where(keep[components], alpha, np.uint8(0))


def mask_alpha(logits):
    """Map SAM logits to 8-bit opacity in one scratch plane, preserving model state."""
    import numpy as np
    alpha = logits * -1.4
    np.clip(alpha, -20, 20, out=alpha)
    np.exp(alpha, out=alpha)
    alpha += 1
    np.reciprocal(alpha, out=alpha)
    alpha *= 255
    return alpha.round(out=alpha).astype(np.uint8)


def read_sam_frame(path):
    from PIL import Image
    with Image.open(path) as image:
        # Most video frames are opaque RGB. Keep the decoded PIL image for both SAM and compositing.
        if image.mode == "RGB" and "transparency" not in image.info:
            image.load()
            return image, None
        if image.mode != "RGBA":
            image = image.convert("RGBA")
        return image.convert("RGB"), image.getchannel("A")


def main():
    args = arguments()
    model_root = args.weight.parent
    # The shared interpreter only finds Pillow after adding the pinned matte dependencies.
    sys.path[:0] = [str(Path(__file__).resolve().parent), str(model_root), str(model_root / "python-deps")]
    sys.path.append(str(model_root.parent / "upstream-matte" / "python-deps"))

    import numpy as np
    import torch
    from PIL import Image
    from matte_guidance import anchor_prompt, normalized_rgb, propagate, push_guided, stage_prompts
    from matte_postprocess import PipelinedWindow, PngWriter, apply_matte_postprocess, guide_alpha_edges
    from track_subject_mam2 import FRAME_NAME
    from sam2 import sam2_video_predictor
    from sam2.build_sam import build_sam2_video_predictor

    files = sorted(file for file in args.input.iterdir() if FRAME_NAME.fullmatch(file.name))
    if not files:
        raise ValueError("The selected range has no video frames.")
    with Image.open(files[0]) as first:
        width, height = first.size
    total = len(files)
    prompts = load_prompts(args, width, height, total)
    anchor = anchor_prompt(prompts)
    start = anchor["frame_index"]
    by_frame = {p["frame_index"]: p for p in prompts}

    @lru_cache(maxsize=1)
    def frame(index):
        return reader.submit(read_sam_frame, files[index])

    class VideoFrames:
        def __init__(self, size):
            self.size = size

        def __len__(self):
            return total

        def __getitem__(self, index):
            return normalized_rgb(frame(index).result()[0], self.size, Image.Resampling.LANCZOS)

    def load_frames(*, image_size, **_options):
        return VideoFrames(image_size), height, width

    torch.set_num_threads(min(4, torch.get_num_threads()))
    with torch.inference_mode(), ThreadPoolExecutor(max_workers=1) as reader:
        predictor = build_sam2_video_predictor(
            "configs/sam2.1/sam2.1_hiera_t.yaml", str(args.weight), device="cpu", apply_postprocessing=False
        )
        load_upstream = sam2_video_predictor.load_video_frames
        sam2_video_predictor.load_video_frames = load_frames
        try:
            state = predictor.init_state(str(args.input), offload_video_to_cpu=True, offload_state_to_cpu=True)
        finally:
            sam2_video_predictor.load_video_frames = load_upstream

        predictor.add_new_points_or_box(
            state, start, 1, points=anchor.get("points"), labels=anchor.get("labels"), box=anchor.get("box"))
        stage_prompts(predictor, state, prompts, anchor)

        def save_frame(idx, rgb, alpha, extra):
            source, protected = extra
            out_rgb, out_a = apply_matte_postprocess(
                rgb, alpha, source, decontaminate=not args.no_decontaminate,
                edge_shift=args.edge_shift, feather=args.feather, clean_mist=True, protected=protected)
            writer.submit(args.output / files[idx].name, out_rgb, out_a)

        with PngWriter(total) as writer, PipelinedWindow(save_frame) as window:
            for reverse in (False, True) if start else (False,):
                expected = start - 1 if reverse else start
                for idx, _, masks in propagate(predictor, state, start, reverse):
                    if reverse and idx == start:
                        continue
                    if idx != expected:
                        raise ValueError(f"SAM returned frame {idx}, expected {expected}.")
                    image, opacity = frame(idx).result()
                    # Sparse prompts can seek arbitrarily. Prefetch one neighbor only in the dense pass.
                    expected += -1 if reverse else 1
                    if 0 <= expected < total:
                        frame(expected)
                    rgb = np.asarray(image)
                    source = np.asarray(opacity) if opacity is not None else None
                    alpha = remove_unselected_haze(mask_alpha(masks[0, 0].numpy()))
                    push_guided(window, idx, rgb, guide_alpha_edges(rgb, alpha), source, by_frame.get(idx))


if __name__ == "__main__":
    main()
