"""Run a deployed ONNX matting model and write decontaminated straight-alpha RGBA PNGs."""

import argparse
import os
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from matte_postprocess import (
    PipelinedWindow, PngWriter, active_alpha_bbox, apply_matte_postprocess, apply_source_alpha, prefetch_frames,
)


def create_session(weight):
    available = ort.get_available_providers()
    cuda = "CUDAExecutionProvider" in available
    dml = not cuda and "DmlExecutionProvider" in available
    options = ort.SessionOptions()
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.inter_op_num_threads = 1
    options.intra_op_num_threads = min(4 if cuda or dml else 8, max(1, (os.cpu_count() or 2) // 2))
    options.enable_cpu_mem_arena = True
    options.enable_mem_reuse = True
    # DirectML requires sequential execution without memory patterns.
    options.enable_mem_pattern = not dml
    providers = ["CPUExecutionProvider"]
    if cuda:
        providers.insert(0, ("CUDAExecutionProvider", {
            "arena_extend_strategy": "kSameAsRequested", "cudnn_conv_algo_search": "HEURISTIC",
        }))
    elif dml:
        providers.insert(0, "DmlExecutionProvider")
    session = ort.InferenceSession(weight, sess_options=options, providers=providers)
    if (cuda or dml) and session.get_providers()[0] == "CPUExecutionProvider":
        print("GPU execution provider unavailable, using CPU for matting.", file=sys.stderr, flush=True)
    return session


def dimension(value, fallback):
    return value if isinstance(value, int) and value > 0 else fallback


def model_size(shape, image, mode):
    width, height = image.size
    if mode == "modnet":
        resize = max(width, height) < 512 or min(width, height) > 512
        ratio = 512 / min(width, height) if resize else 1
        width = max(32, int(width * ratio) // 32 * 32)
        height = max(32, int(height * ratio) // 32 * 32)
    else:
        width = height = 1024
    return dimension(shape[-1], width), dimension(shape[-2], height)


class AlphaPredictor:
    """One reusable NCHW input per inference loop, including mirrored predictions."""

    def __init__(self, session, mode):
        self.session = session
        self.mode = mode
        self.input = session.get_inputs()[0]
        if len(self.input.shape) != 4:
            raise ValueError("Expected a single NCHW image input.")
        self.dtype = np.float16 if self.input.type == "tensor(float16)" else np.float32
        self.rgb = None
        if mode == "modnet":
            self.mean = self.std = np.float32(0.5)
        else:
            self.mean = np.array([0.485, 0.456, 0.406], dtype=np.float32)[:, None, None]
            self.std = np.array([0.229, 0.224, 0.225], dtype=np.float32)[:, None, None]

    def predict_single(self, image):
        width, height = model_size(self.input.shape, image, self.mode)
        if self.rgb is None or self.rgb.shape[2:] != (height, width):
            self.rgb = np.empty((1, 3, height, width), dtype=np.float32)
        rgb = self.rgb
        resized = image.resize((width, height), Image.Resampling.LANCZOS)
        rgb[0] = np.asarray(resized).transpose(2, 0, 1)
        rgb /= 255.0
        rgb -= self.mean
        rgb /= self.std
        tensor = rgb.astype(self.dtype, copy=False)
        matte = self.session.run(None, {self.input.name: tensor})[-1].squeeze()
        if matte.ndim != 2 or not np.isfinite(matte).all():
            raise ValueError("The matting model returned an invalid alpha mask.")
        if self.mode == "birefnet":
            matte = np.clip(matte.astype(np.float32, copy=False), -40, 40)
            np.negative(matte, out=matte)
            np.exp(matte, out=matte)
            matte += 1
            np.reciprocal(matte, out=matte)
        else:
            matte = np.clip(matte, 0, 1)
        matte *= 255
        alpha = Image.fromarray(np.rint(matte, out=matte).astype(np.uint8))
        return np.asarray(alpha.resize(image.size, Image.Resampling.BILINEAR), dtype=np.uint8)

    def predict(self, rgb_u8, source_alpha_u8=None, use_tta=False):
        bbox = active_alpha_bbox(source_alpha_u8)
        if bbox is not None:
            x0, y0, x1, y1 = bbox
            sub_img = Image.fromarray(rgb_u8[y0:y1, x0:x1])
        else:
            sub_img = Image.fromarray(rgb_u8)

        pred_u8 = self.predict_single(sub_img)
        if use_tta:
            flipped = sub_img.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
            pred_flip = self.predict_single(flipped)[:, ::-1]
            pred = np.add(pred_u8, pred_flip, dtype=np.float32)
            pred *= 0.5
            pred_u8 = np.rint(pred, out=pred).astype(np.uint8)

        if bbox is None:
            return pred_u8
        full = np.zeros(rgb_u8.shape[:2], dtype=np.uint8)
        full[y0:y1, x0:x1] = pred_u8
        return full


def predict_alpha_array(session, mode, rgb_u8, source_alpha_u8=None, use_tta=False):
    return AlphaPredictor(session, mode).predict(rgb_u8, source_alpha_u8, use_tta)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["modnet", "birefnet"])
    parser.add_argument("weight")
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--opencv-path", type=Path)
    parser.add_argument("--seed-only", action="store_true")
    parser.add_argument("--seed-candidates", nargs="?", const="all", metavar="INDICES",
                        help="Evaluate independent seeds in order (comma-separated zero-based indices, default all).")
    parser.add_argument("--seed-stop", choices=("all", "pixels", "peak"), default="all",
                        help="Stop at the first nonempty mask (pixels) or peak >= 38 (peak).")
    parser.add_argument("--no-decontaminate", action="store_true")
    parser.add_argument("--edge-shift", type=float, default=0.0)
    parser.add_argument("--feather", type=float, default=0.0)
    args = parser.parse_args()

    if args.opencv_path:
        sys.path.insert(0, str(args.opencv_path))
        import cv2
        cv2.setNumThreads(min(4, os.cpu_count() or 1))

    frames = sorted(args.input.glob("frame-*.png"))
    if not frames:
        raise ValueError("No input PNG frames for matting.")
    candidates = args.seed_candidates is not None
    indices = range(len(frames))
    if candidates and args.seed_candidates != "all":
        try:
            indices = [int(value) for value in args.seed_candidates.split(",")]
        except ValueError:
            parser.error("Seed indices must be comma-separated integers.")
        if len(set(indices)) != len(indices) or any(i < 0 or i >= len(frames) for i in indices):
            parser.error("Seed indices must be unique and within the input sequence.")
    if not candidates and args.seed_stop != "all":
        parser.error("--seed-stop requires --seed-candidates.")
    total = len(indices)
    use_tta = args.mode == "birefnet" and (candidates or total <= 2)
    predictor = AlphaPredictor(create_session(args.weight), args.mode)

    def save_entry(index, rgb_u8, alpha_u8, source_alpha_u8):
        if args.seed_only or candidates:
            out_a = apply_source_alpha(alpha_u8, source_alpha_u8)
            out_rgb = rgb_u8
        else:
            out_rgb, out_a = apply_matte_postprocess(
                rgb_u8,
                alpha_u8,
                source_alpha_u8,
                decontaminate=not args.no_decontaminate,
                edge_shift=args.edge_shift,
                feather=args.feather,
                # Preserve continuous BiRefNet alpha, including very faint strands.
                clean_mist=args.mode == "modnet",
            )
        writer.submit(args.output / frames[index].name, out_rgb, out_a)
        if candidates or total == 1:
            pixels = int(np.count_nonzero(out_a >= 128))
            peak = int(out_a.max()) if out_a.size else 0
            if candidates:
                print(f"seed_candidate={index}", flush=True)
            print(f"seed_pixels={pixels} seed_peak={peak}", flush=True)
            return (args.seed_stop == "pixels" and pixels > 0) or (args.seed_stop == "peak" and peak >= 38)

    # Seeds are independent stills. Temporal interpolation would change both their masks and statistics.
    with PngWriter(total) as writer, PipelinedWindow(save_entry) as window, \
            prefetch_frames(frames[i] for i in indices) as decoded:
        for count, (index, (rgb_u8, source_alpha_u8)) in enumerate(zip(indices, decoded, strict=True), 1):
            alpha_u8 = predictor.predict(rgb_u8, source_alpha_u8, use_tta=use_tta)
            if args.seed_only or candidates:
                if save_entry(index, rgb_u8, alpha_u8, source_alpha_u8):
                    writer.total = count
                    break
            else:
                window.push(index, rgb_u8, alpha_u8, source_alpha_u8)


if __name__ == "__main__":
    main()
