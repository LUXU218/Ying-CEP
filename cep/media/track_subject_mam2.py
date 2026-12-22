"""Matte an image or video with pinned MAM2 using BiRefBox auto-guidance or user box/points + decontamination."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from matte_postprocess import (
    PipelinedWindow,
    PngWriter,
    active_alpha_bbox,
    guide_alpha_edges,
    apply_matte_postprocess,
    prefetch_frames,
    protect_trimap,
    select_birefnet_prompt,
    read_rgba,
)


FRAME_NAME = re.compile(r"frame-\d{8}\.png")


def read_arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("weight", "matte_weight", "config", "input", "output", "subject_alpha"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--frame-index", type=int, default=0)
    parser.add_argument("--prompt-json", type=Path, default=None)
    parser.add_argument("--no-decontaminate", action="store_true")
    parser.add_argument("--edge-shift", type=float, default=0.0)
    parser.add_argument("--feather", type=float, default=0.0)
    return parser.parse_args()


def setup_paths(config):
    # Preserve the path through the installed model junction so the shared packages stay discoverable.
    source = config.absolute().parents[1]
    payload = source.parent
    media = payload.parent
    sys.path[:0] = [str(source), *(str(payload / "deps" / name) for name in ("vision", "image", "adapter"))]
    sys.path.extend(
        str(media / name)
        for name in (
            "upstream-sam2/python-deps",
            "upstream-separation/python-deps-mdxc",
        )
    )


def detect_clip_active_bbox(frames, prompts=()):
    """Cover the clip's visible pixels and all foreground prompts in full-frame coordinates."""
    import numpy as np
    from PIL import Image

    if not frames:
        return None
    # A pan can reach its furthest extent between keyframes. Check every
    # candidate crop, returning immediately on ordinary opaque footage.
    union = None
    full_w = full_h = 0
    for frame in frames:
        with Image.open(frame) as im:
            full_w, full_h = im.size
            if "A" not in im.getbands():
                return None
            sa = np.asarray(im.getchannel("A"), dtype=np.uint8)
            bbox = active_alpha_bbox(sa, min_saving_ratio=0.88)
            if bbox is None:
                return None
            if union is None:
                union = list(bbox)
            else:
                union[0] = min(union[0], bbox[0])
                union[1] = min(union[1], bbox[1])
                union[2] = max(union[2], bbox[2])
                union[3] = max(union[3], bbox[3])
    if union is None:
        return None
    x0, y0, x1, y1 = union
    for prompt in prompts:
        if "box" in prompt:
            left, top, right, bottom = prompt["box"]
            x0, y0 = min(x0, math.floor(left)), min(y0, math.floor(top))
            x1, y1 = max(x1, math.ceil(right)), max(y1, math.ceil(bottom))
        for (x, y), label in zip(prompt.get("points", []), prompt.get("labels", []), strict=True):
            if label == 1:
                x0, y0 = min(x0, int(x)), min(y0, int(y))
                x1, y1 = max(x1, int(x) + 1), max(y1, int(y) + 1)
    if ((x1 - x0) * (y1 - y0)) / float(max(1, full_w * full_h)) >= 0.88:
        return None
    return (x0, y0, x1, y1)


def _crop_prompt(prompt, bbox):
    x0, y0, x1, y1 = bbox
    mapped = {"object_id": prompt["object_id"], "frame_index": prompt["frame_index"]}
    if "box" in prompt:
        left, top, right, bottom = prompt["box"]
        left, top = max(left, x0), max(top, y0)
        right, bottom = min(right, x1), min(bottom, y1)
        if left < right and top < bottom:
            mapped["box"] = [left - x0, top - y0, right - x0, bottom - y0]

    # A projected exclusion would pin an unrelated edge pixel to zero alpha.
    points, labels = [], []
    for (x, y), label in zip(prompt.get("points", []), prompt.get("labels", []), strict=True):
        if x0 <= x < x1 and y0 <= y < y1:
            points.append([x - x0, y - y0])
            labels.append(label)
    if points:
        mapped.update(points=points, labels=labels)
    return mapped if points or "box" in mapped else None


def _map_prompt_entry(entry, full_w, full_h, total_frames, crop_bbox):
    from matte_guidance import checked_frame_index
    frame_index = checked_frame_index(entry.get("frame_index", 0), total_frames)
    prompt = {"object_id": 1, "frame_index": frame_index}
    box = entry.get("box")
    if box is not None:
        x1, y1, x2, y2 = [float(v) for v in box]
        prompt["box"] = [x1 * full_w, y1 * full_h, x2 * full_w, y2 * full_h]

    points = entry.get("points")
    labels = entry.get("labels")
    if points:
        # The panel accepts 1.0 for the last pixel of the original frame.
        def pixel(value, size):
            value = float(value)
            return size - 1.0 if value == 1.0 else value * size

        prompt["points"] = [[pixel(x, full_w), pixel(y, full_h)] for x, y in points]
        prompt["labels"] = [int(v) for v in labels]

    mapped = _crop_prompt(prompt, crop_bbox or (0, 0, full_w, full_h))
    if mapped is None and crop_bbox is None:
        raise ValueError("Manual prompt requires at least a box or points.")
    return mapped


def crop_manual_prompts(prompts, crop_bbox):
    if crop_bbox is None:
        return prompts, None
    cropped = [item for prompt in prompts if (item := _crop_prompt(prompt, crop_bbox)) is not None]
    if not cropped:
        print("All manual prompts outside crop; using full frames.", file=sys.stderr, flush=True)
        return prompts, None
    return cropped, crop_bbox


def build_manual_prompts(prompt_path, full_w, full_h, total_frames, crop_bbox):
    data = json.loads(prompt_path.read_text(encoding="utf-8"))
    if isinstance(data.get("frames"), list) and data["frames"]:
        entries = data["frames"]
    else:
        entries = [data]
    prompts = [_map_prompt_entry(entry, full_w, full_h, total_frames, None) for entry in entries]
    prompts.sort(key=lambda item: item["frame_index"])
    return crop_manual_prompts(prompts, crop_bbox)[0]


def prepare_frames(frames, directory, crop_bbox):
    """MAM2 requires consecutive numeric names. Keep the originals available for retries."""
    from PIL import Image

    if crop_bbox is not None:
        def read_crop(source):
            with Image.open(source) as image:
                return image.crop(crop_bbox).convert("RGB")

        with prefetch_frames(frames, read_crop) as crops:
            for index, crop in enumerate(crops):
                crop.save(directory / f"{index:08d}.png", compress_level=1)
        return

    use_links = True
    for index, source in enumerate(frames):
        target = directory / f"{index:08d}.png"
        if use_links:
            try:
                target.hardlink_to(source)
                continue
            except OSError as error:
                if error.errno not in (errno.EXDEV, errno.ENOTSUP, errno.ENOSYS) and getattr(error, "winerror", None) not in (1, 17, 50):
                    raise
                print(f"Hard links unavailable, copying MAM2 frames: {error}", file=sys.stderr, flush=True)
                use_links = False
        shutil.copyfile(source, target)


def main():
    args = read_arguments()
    setup_paths(args.config)
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ.setdefault("CUDA_CACHE_DISABLE", "1")

    try:
        import cv2
        import numpy as np
        import torch
        from PIL import Image
        from matte_guidance import anchor_prompt, checked_frame_index, prompt_storage, propagate, push_guided, stage_prompts
        from mam2.config import load_config
        from mam2.inference import MattingAnything2
    except (ImportError, OSError) as error:
        print(f"matte_backend_unavailable=runtime: {error}", file=sys.stderr, flush=True)
        return 1

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        print("matte_backend_unavailable=cuda", file=sys.stderr, flush=True)
        return 1

    frames = sorted(file for file in args.input.iterdir() if FRAME_NAME.fullmatch(file.name))
    if not frames:
        raise ValueError("The selected range has no video frames.")
    with Image.open(frames[0]) as image:
        full_w, full_h = image.size

    prompts = []
    if args.prompt_json is not None:
        prompts = build_manual_prompts(args.prompt_json, full_w, full_h, len(frames), None)
    crop_bbox = detect_clip_active_bbox(frames, prompts)
    if prompts:
        prompts, crop_bbox = crop_manual_prompts(prompts, crop_bbox)
    with tempfile.TemporaryDirectory(prefix="mam2-frames-", dir=args.input) as temporary:
        mam2_input = Path(temporary)
        prepare_frames(frames, mam2_input, crop_bbox)
        if crop_bbox is not None:
            cx0, cy0, cx1, cy1 = crop_bbox
            print(f"matte_crop={cx0},{cy0},{cx1},{cy1}", flush=True)

        if args.prompt_json is not None:
            frame_list = ",".join(str(p["frame_index"]) for p in prompts)
            print(f"matte_prompt=manual frame={frame_list}", flush=True)
        else:
            frame_index = checked_frame_index(args.frame_index, len(frames))
            with Image.open(args.subject_alpha) as image:
                if image.size != (full_w, full_h) or "A" not in image.getbands():
                    raise ValueError("The seed subject alpha must match the original frame.")
                seed_alpha = np.asarray(image.getchannel("A"), dtype=np.uint8)
            if crop_bbox is not None:
                seed_alpha = seed_alpha[cy0:cy1, cx0:cx1]
            seed_choice = select_birefnet_prompt(seed_alpha)
            if seed_choice is None:
                print("matte_backend_unavailable=seed", file=sys.stderr, flush=True)
                return 1
            if seed_choice["kind"] == "mask":
                mask = seed_choice["mask"]
                mask_path = args.subject_alpha.with_name("mam2-mask.png")
                Image.fromarray(mask).save(mask_path, compress_level=1)
                digest = hashlib.sha256(mask.tobytes()).hexdigest()
                prompts = [{"object_id": 1, "frame_index": frame_index, "mask": str(mask_path)}]
            else:
                box = seed_choice["box"]
                digest = hashlib.sha256(json.dumps(box).encode("utf-8")).hexdigest()
                prompts = [{"object_id": 1, "frame_index": frame_index, "box": box}]
            print(f"matte_seed={digest} {seed_choice['pixels']}", flush=True)

        config = load_config(args.config)
        config.checkpoints.main = str(args.weight.absolute())
        config.checkpoints.matter = str(args.matte_weight.absolute())
        # The pinned MAM2 runner uses runtime.precision for its CUDA autocast context.
        config.runtime.precision = "bfloat16"
        config.runtime.offload_video_to_cpu = True
        config.runtime.offload_state_to_cpu = True
        config.runtime.async_loading_frames = False
        config.inference.matter_resolution = None
        # Cap MEMatte long-edge on 4K–8K photos so ViT refinement fits GPU VRAM without downscaling 1080p.
        vram_gib = torch.cuda.mem_get_info()[0] / float(1024 ** 3)
        config.inference.matter_max_size = 2048 if vram_gib >= 7 else 1536 if vram_gib >= 5 else 1280
        config.output.save_masks = False
        config.output.save_trimaps = False
        torch.backends.cudnn.benchmark = len(frames) >= 120
        torch.set_num_threads(min(4, torch.get_num_threads()))
        cv2.setNumThreads(min(4, os.cpu_count() or 1))

        by_frame = {p["frame_index"]: p for p in prompts}

        def save_final_frame(index, rgb, alpha_u8, extra):
            source_alpha, protected = extra
            if crop_bbox is not None:
                full_rgb, source_alpha = source_alpha
                source_alpha = source_alpha[cy0:cy1, cx0:cx1]
            out_rgb, out_a = apply_matte_postprocess(
                rgb, alpha_u8, source_alpha,
                decontaminate=not args.no_decontaminate,
                edge_shift=args.edge_shift,
                feather=args.feather,
                clean_mist=False, protected=protected,
            )
            if crop_bbox is not None:
                # Preserve the RGB outside the crop, with zero opacity there.
                full_rgb = full_rgb.copy()
                full_rgb[cy0:cy1, cx0:cx1] = out_rgb
                full_a = np.zeros((full_h, full_w), dtype=np.uint8)
                full_a[cy0:cy1, cx0:cx1] = out_a
                out_rgb, out_a = full_rgb, full_a
            writer.submit(args.output / frames[index].name, out_rgb, out_a)

        anchor = anchor_prompt(prompts)

        class PngSequenceMatting(MattingAnything2):
            def _add_prompt(self, state, prompt):
                with prompt_storage(state):
                    return super()._add_prompt(state, prompt)

            def _propagate(self, state, initial):
                # run() has only submitted the principal anchor at this point.
                stage_prompts(self.predictor, state, prompts, anchor)
                start = anchor["frame_index"]
                for reverse in (False, True):
                    if reverse and not start:
                        break
                    expected = start - 1 if reverse else start
                    for index, obj_ids, masks, trimaps in propagate(self.predictor, state, start, reverse):
                        if reverse and index == start:
                            continue
                        if index != expected:
                            raise ValueError(f"MAM2 returned frame {index}, expected {expected}.")
                        expected += -1 if reverse else 1
                        # Decode the original during MEMatte refinement. The crop and
                        # full-frame compositor share this read, including on reverse passes.
                        self.original_index = index
                        self.original = reader.submit(read_rgba, frames[index])
                        self.semantic = (masks[0, 0].float().sigmoid().cpu().numpy(),
                                         trimaps[0].argmax(0).byte().cpu().numpy())
                        yield index, obj_ids, masks, trimaps

            def _save(self, path, alpha):
                if path.parent.name != "pha" or not re.fullmatch(r"[0-9]{8}\.png", path.name) or int(path.stem) >= len(frames):
                    raise ValueError(f"Unexpected MAM2 output: {path.name}")
                index = int(path.stem)
                if index != self.original_index:
                    raise ValueError(f"MAM2 returned frame {index} for source {self.original_index}.")
                rgb_crop, source_alpha = self.original.result()
                del self.original
                if crop_bbox is not None:
                    source_alpha = (rgb_crop, source_alpha)
                    rgb_crop = rgb_crop[cy0:cy1, cx0:cx1]
                if alpha.dtype != np.uint8 or alpha.shape != rgb_crop.shape[:2]:
                    raise ValueError(f"MAM2 alpha does not match the source frame: {path.name}")
                if max(alpha.shape) > cap:
                    alpha = guide_alpha_edges(rgb_crop, alpha)
                alpha = protect_trimap(alpha, *self.semantic)
                push_guided(window, index, rgb_crop, alpha, source_alpha, by_frame.get(index))

        read_opencv = cv2.imread
        if os.name == "nt":
            # Always use Unicode-safe OpenCV reader on Windows so non-ASCII folders/seeds never fail.
            def read_frame(path, mode=cv2.IMREAD_COLOR):
                return cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), mode)

            cv2.imread = read_frame

        try:
            model = PngSequenceMatting(config)
            print(f"matte_backend=cuda | torch {torch.__version__} | {torch.cuda.get_device_name()}", flush=True)
            retry_caps = [n for n in (2048, 1536, 1280, 960) if n <= config.inference.matter_max_size]
            for cap_idx, cap in enumerate(retry_caps):
                if cap_idx:
                    torch.cuda.empty_cache()
                print(f"matte_max_size={cap}", flush=True)
                try:
                    with torch.inference_mode(), ThreadPoolExecutor(max_workers=1) as reader, \
                            PngWriter(len(frames)) as writer, PipelinedWindow(save_final_frame) as window:
                        print(f"progress=0/{len(frames)}", flush=True)
                        model.run(
                            mam2_input,
                            args.output,
                            [anchor],
                            matter_max_size=cap,
                            show_progress=False,
                        )
                    break
                except torch.cuda.OutOfMemoryError:
                    for partial in args.output.glob("frame-*.png"):
                        partial.unlink(missing_ok=True)
                    if cap_idx + 1 >= len(retry_caps) or cap <= retry_caps[cap_idx + 1]:
                        raise
                    print(f"MAM2 OOM at matter_max_size={cap}, retrying at {retry_caps[cap_idx + 1]}", file=sys.stderr, flush=True)
            peak = torch.cuda.max_memory_allocated() / (1024 ** 2)
            print(f"MAM2 GPU peak allocated {peak:.1f} MiB", flush=True)
        except torch.cuda.OutOfMemoryError:
            print("matte_backend_unavailable=memory", file=sys.stderr, flush=True)
            return 1
        finally:
            cv2.imread = read_opencv
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
