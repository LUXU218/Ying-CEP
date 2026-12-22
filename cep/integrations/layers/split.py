"""Separate a still image and inpaint its occluded background with local ONNX models."""
import argparse
from pathlib import Path
import sys

import numpy as np
import onnxruntime as ort
from PIL import Image, ImageFilter, ImageOps

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "media"))
from matte_onnx import predict_alpha_array
from matte_postprocess import apply_matte_postprocess, apply_source_alpha


def model(file):
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    return ort.InferenceSession(str(file), options, providers=["CPUExecutionProvider"])


def repair_mask(alpha, margin):
    # A binary dilation is a nonzero count in a sliding square.
    # Two prefix-sum passes avoid scanning 65 x 65 pixels per sample at radius 32.
    active = np.asarray(alpha) > 12
    if margin:
        span = 2 * margin + 1
        for _ in range(2):
            summed = np.pad(active, ((0, 0), (margin + 1, margin))).cumsum(axis=1, dtype=np.uint32)
            active = (summed[:, span:] != summed[:, :-span]).T
    return Image.fromarray(active.astype(np.uint8) * 255)


def inpaint(source, alpha, weight, margin):
    # A slightly wider hole covers the fringe. Composite only inside it so that
    # resizing to LaMa's 512-pixel input cannot soften the rest of the image.
    mask = repair_mask(alpha, margin)
    bounds = mask.getbbox()
    if not bounds or mask.getextrema()[0] == 255:
        raise ValueError("补图需要同时包含选区和剩余背景。")
    x0, y0, x1, y1 = bounds
    w, h = source.size
    extent = int(max(x1 - x0, y1 - y0) * 1.55) + 8
    left = max(0, min(w - extent, (x0 + x1 - extent) // 2))
    top = max(0, min(h - extent, (y0 + y1 - extent) // 2))
    crop = (left, top, min(w, left + extent), min(h, top + extent))
    patch = source.crop(crop).convert("RGB")
    part = mask.crop(crop)
    size = max(patch.size)
    pad = ((0, size - patch.height), (0, size - patch.width))
    # Reflect the mask together with the image, including objects touching an edge.
    image = Image.fromarray(np.pad(np.asarray(patch), pad + ((0, 0),), mode="reflect"))
    region = Image.fromarray(np.pad(np.asarray(part), pad, mode="reflect"))
    x = np.asarray(image.resize((512, 512), Image.Resampling.LANCZOS), np.float32) / 255
    m = np.asarray(region.resize((512, 512), Image.Resampling.BOX), np.float32) > 0
    out = model(weight).run(None, {"image": np.ascontiguousarray(x.transpose(2, 0, 1)[None]),
                                   "mask": m[None, None].astype(np.float32)})[0]
    if out.shape != (1, 3, 512, 512) or not np.isfinite(out).all():
        raise ValueError("补图模型没有返回有效的 RGB 画面。")
    painted = Image.fromarray(out[0].transpose(1, 2, 0).round().clip(0, 255).astype(np.uint8))
    painted = painted.resize((size, size), Image.Resampling.LANCZOS).crop((0, 0, *patch.size))
    background = source.copy()
    blend = Image.fromarray(np.minimum(np.asarray(part), np.asarray(part.filter(ImageFilter.GaussianBlur(1)))))
    painted.putalpha(source.getchannel("A").crop(crop))
    background.paste(painted, (left, top), blend)
    return background, mask


def split(args):
    with Image.open(args.source) as image:
        if getattr(image, "n_frames", 1) != 1:
            raise ValueError("请选择静态图片，动画请先截取当前帧。")
        source = ImageOps.exif_transpose(image).convert("RGBA")
    rgb = np.asarray(source.convert("RGB"))
    opacity = np.asarray(source.getchannel("A"))
    if args.mask:
        with Image.open(args.mask) as selected:
            if selected.size != source.size:
                raise ValueError("选区与原图尺寸不同，不能直接合成。")
            alpha = np.asarray(selected.getchannel("A") if "A" in selected.getbands()
                               and selected.getchannel("A").getextrema()[0] < 255 else selected.convert("L"))
        # Preserve the user's exact mask, including brush strokes and intentional holes.
        front, alpha = rgb, apply_source_alpha(alpha, opacity)
    else:
        print("识别主体", flush=True)
        matte = predict_alpha_array(model(args.birefnet), "birefnet", rgb, opacity, use_tta=True)
        front, alpha = apply_matte_postprocess(rgb, matte, opacity)
    if not np.any(alpha > 12):
        raise ValueError("没有找到主体，请框选主体或在 PS 中指定选区。")
    mask = Image.fromarray(alpha)
    foreground = Image.fromarray(front)
    source.save(args.out / "original.png")
    # The RGB plate and editable mask remain separate in the PSD.
    foreground.save(args.out / "plate.png")
    foreground.putalpha(mask)
    foreground.save(args.out / "foreground.png")
    mask.save(args.out / "mask.png")
    if args.mode != "cutout":
        print("补全背景", flush=True)
        background, hole = inpaint(source, mask, args.lama, args.margin)
        background.save(args.out / "background.png")
        hole.save(args.out / "repair-mask.png")
    print("写入图层", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("mode", choices=["split", "cutout", "erase"])
    parser.add_argument("--mask", type=Path)
    parser.add_argument("--birefnet", type=Path)
    parser.add_argument("--lama", type=Path)
    parser.add_argument("--margin", type=int, choices=range(33), default=12)
    split(parser.parse_args())
