"""Single-frame SAM2 previews. Retain image features, never previous click state."""

import base64
from contextlib import nullcontext
import io
import json
import os
from pathlib import Path
import sys


def png_uri(image):
    stream = io.BytesIO()
    image.save(stream, "PNG", compress_level=2)
    return "data:image/png;base64," + base64.b64encode(stream.getbuffer()).decode("ascii")


def selection_images(mask, source):
    import numpy as np
    from PIL import Image, ImageChops
    image = ImageChops.multiply(Image.fromarray(mask), source)
    empty = image.getbbox() is None
    image.thumbnail((1600, 1600), Image.Resampling.LANCZOS)

    # A square 5x5 min/max is separable. Sweep rows then columns without sorting 25 samples.
    def edge(pixels, op):
        for _ in range(2):
            result = pixels.copy()
            for offset in (1, 2):
                op(result[offset:], pixels[:-offset], out=result[offset:])
                op(result[:-offset], pixels[offset:], out=result[:-offset])
            pixels = result.T
        return Image.fromarray(pixels)

    pixels = np.asarray(image)
    inner, outer = edge(pixels, np.minimum), edge(pixels, np.maximum)
    tint = Image.new("RGBA", image.size, (0, 223, 193, 0))
    tint.putalpha(image.point(lambda x: round(x * .43)))
    tint.paste((27, 8, 46, 255), mask=ImageChops.subtract(outer, image))
    tint.paste((255, 80, 215, 255), mask=ImageChops.subtract(image, inner))
    return {"overlay": png_uri(tint), "alpha": png_uri(image), "empty": empty}


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", CUDA_CACHE_DISABLE="1")
    mam = sys.argv[1] == "mam2"
    weight = Path(sys.argv[2])
    if mam:
        config_path = Path(sys.argv[3])
        sys.path.insert(0, str(config_path.absolute().parents[2] / "deps" / "image"))
        from track_subject_mam2 import setup_paths
        setup_paths(config_path)
    else:
        root = weight.parent
        sys.path[:0] = [str(root), str(root / "python-deps")]
        sys.path.append(str(root.parent / "upstream-matte" / "python-deps"))

    import torch
    from PIL import Image
    from sam2 import sam2_video_predictor
    from matte_guidance import normalized_rgb, read_source
    from track_subject_mam2 import _map_prompt_entry

    torch.set_num_threads(min(4, torch.get_num_threads()))
    if mam:
        if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
            raise RuntimeError("MAM2 选区预览需要支持 BF16 的 CUDA 显卡，视频可改用 SAM 2.1 跟踪。")
        from mam2.config import load_config
        from mam2.models.build import build_predictor
        config = load_config(config_path)
        predictor = build_predictor(config.model, str(weight), config.lora, torch.device("cuda"))
    else:
        from sam2.build_sam import build_sam2_video_predictor
        predictor = build_sam2_video_predictor("configs/sam2.1/sam2.1_hiera_t.yaml", str(weight),
                                               device="cpu", apply_postprocessing=False)

    source = None
    resample = Image.Resampling.BICUBIC if mam else Image.Resampling.LANCZOS

    def load_single(*, video_path, image_size, **_options):
        nonlocal source
        rgb, source = read_source(video_path)
        return [normalized_rgb(rgb, image_size, resample)], rgb.height, rgb.width

    sam2_video_predictor.load_video_frames = load_single
    previous = None
    with torch.inference_mode(), (torch.autocast("cuda", dtype=torch.bfloat16) if mam else nullcontext()):
        for line in sys.stdin:
            request = json.loads(line)
            file = request["file"]
            key = (file, request["stamp"])
            if previous != key:
                # One frame has no tracking history to offload. Keep decoding and
                # resizing on the same device until the final mask is ready.
                state = predictor.init_state(file, offload_video_to_cpu=True, offload_state_to_cpu=False)
                previous = key
            result = {}
            if request.get("prompt"):
                prompt = _map_prompt_entry(request["prompt"], *source.size, 1, None)
                predictor.reset_state(state)
                _, _, masks = predictor.add_new_points_or_box(
                    state, 0, 1, points=prompt.get("points"), labels=prompt.get("labels"), box=prompt.get("box"))
                mask = masks[0, 0].gt(0).byte().mul_(255).cpu().numpy()
                result = selection_images(mask, source)
            print("matte_preview=" + json.dumps(result), flush=True)
            print("matte_preview_done", flush=True)


if __name__ == "__main__":
    main()
