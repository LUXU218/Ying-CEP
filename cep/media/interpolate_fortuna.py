import argparse
from fractions import Fraction
from pathlib import Path
import sys


# The embedded interpreter omits the script directory from sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))
from interpolate_rife import (
    Precision, compute_frame_schedule, configure_cuda, iter_frame_schedule, parse_span_spec,
    process_sequence, read_spans as read_manifest, upload,
)


def load_runtime():
    try:
        import numpy as np
        from PIL import Image
        import torch
        from torch.nn import functional as F
    except (ImportError, OSError) as error:
        print(f"interpolation_unavailable=PG104 runtime load failed: {error}", file=sys.stderr, flush=True)
        raise SystemExit(1) from error
    return np, Image, torch, F


def interpolate(rt, args, spans):
    _, _, torch, _ = rt

    total = sum(span["count"] for span in spans)
    configure_cuda(torch, total)
    precision = Precision(torch, True)
    # The staged Union source uses the upstream PyTorch softsplat implementation on CUDA.
    sys.path.insert(0, str(args.source.resolve()))
    try:
        from model import MetricNet, softsplat_torch, warplayer
        from model.GMFSS_infer_u import Model
    except FileNotFoundError:
        raise
    except (ImportError, OSError) as error:
        print(f"interpolation_unavailable=PG104 model import failed: {error}", file=sys.stderr, flush=True)
        raise SystemExit(1) from error

    with torch.inference_mode():
        model = Model()
        model.load_model(str(args.weights.resolve()), -1)
        model.eval()
        model.device()
        print("initialization=1", flush=True)
        print("interpolation_backend=cuda", flush=True)

        completed = generated = 0
        peak_mib = torch.cuda.max_memory_allocated() / (1024 ** 2)
        for index, span in enumerate(spans, start=1):
            torch.cuda.reset_peak_memory_stats()
            destination = span["output"]
            destination.mkdir(parents=True, exist_ok=True)
            span_generated = interpolate_span(rt, args, model, span, completed, total, precision)
            span_peak_mib = torch.cuda.max_memory_allocated() / (1024 ** 2)
            print(f"span {index}/{len(spans)} generated {span_generated}/{span['count']} frames, "
                  f"peak allocated CUDA memory {span_peak_mib:.0f} MiB", flush=True)
            completed += span["count"]
            generated += span_generated
            peak_mib = max(peak_mib, span_peak_mib)
            MetricNet.backwarp_tenGrid.clear()
            warplayer.backwarp_tenGrid.clear()
            softsplat_torch.grid_cache.clear()
            softsplat_torch.batch_cache.clear()

        print(f"PG104 generated {generated}/{total} frames, peak allocated CUDA memory {peak_mib:.0f} MiB", flush=True)


def interpolate_span(rt, args, model, span, completed, total, precision):
    _, Image, torch, F = rt
    frames = span["frames"]
    destination_dir = span["output"]
    count = span["count"]
    positions = span["positions"]
    source_frames = span["source_frames"]
    step = args.step or span["step"]
    schedule = iter_frame_schedule(
        count, len(frames),
        positions=positions,
        source_frames=source_frames,
        target_start=span["target_start"],
        source_start=span["source_start"],
        step=step,
    )
    with Image.open(frames[0]) as first:
        width, height = first.size
    size = width, height
    high_resolution = width * height > 1920 * 1080
    scale = args.flow_scale
    if scale is None:
        # Upstream's UHD mode runs the flow estimation at half resolution.
        scale = 0.5 if high_resolution else 1.0
    block = max(64, int(64 / scale))
    aligned_size = tuple((length + block - 1) // block * block for length in (height, width))

    fusion_precision = "FP16 autocast" if precision.half else "FP32"
    print(f"GMFSS Fortuna Union PG104 | PyTorch {torch.__version__} | CUDA {torch.version.cuda} | "
          f"{torch.cuda.get_device_name()} | {width}x{height} | flow scale {scale:g} | "
          f"fusion {fusion_precision}", flush=True)
    previous_index = -1
    pair = None
    device = torch.device("cuda")
    fusion_forward = model.fusionnet.forward
    fusion_half = torch.autocast("cuda", dtype=torch.float16)(fusion_forward)

    def prepare(pixels):
        if pixels.shape[:2] != (height, width):
            raise ValueError(f"Frame has unexpected dimensions, expected {size}")
        tensor = upload(pixels, device)
        if tensor.shape[-2:] == aligned_size:
            return tensor
        return F.interpolate(tensor, aligned_size, mode="bilinear", align_corners=False)

    def predict(left_index, left, right, timestep):
        nonlocal previous_index, pair
        if left_index != previous_index:
            pair = None
            pair = model.reuse(left, right, scale)
            previous_index = left_index

        def forward(half):
            # Only GridNet uses autocast. GMFlow, metric weights, warps and softsplat stay in FP32.
            model.fusionnet.forward = fusion_half if half else fusion_forward
            return model.inference(left, right, pair, timestep)

        def to_pixels(value):
            result = F.interpolate(value.float(), (height, width), mode="bilinear", align_corners=False)
            return result[0].permute(1, 2, 0).mul_(255).byte().contiguous().cpu().numpy()

        return precision.run(forward, to_pixels)

    try:
        return process_sequence(frames, destination_dir, schedule, completed, total, device, prepare, predict,
                                link_inputs=span["shared_input"], count=count)
    finally:
        model.fusionnet.forward = fusion_forward


def read_spans(args, parser):
    single = (args.input, args.output, args.count)
    if args.spans is None:
        if any(value is None for value in single):
            parser.error("Supply either --spans or all of --input, --output and --count.")
        return [parse_span_spec({"input": args.input, "output": args.output, "count": args.count}, parser)]
    if any(value is not None for value in single):
        parser.error("--spans cannot be combined with --input, --output or --count.")
    return read_manifest(args.spans, parser)


def main():
    parser = argparse.ArgumentParser(description="Interpolate PNG frames with GMFSS Fortuna Union PG104 on CUDA")
    parser.add_argument("--input", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--count", type=int)
    parser.add_argument("--spans", type=Path, help="JSON manifest of input, output and frame count for each span")
    parser.add_argument("--weights", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--step", type=Fraction, help="Source frames per output frame")
    parser.add_argument("--flow-scale", type=float, choices=(0.25, 0.5, 1.0))
    args = parser.parse_args()
    if args.step is not None and args.step <= 0:
        parser.error("Frame step must be positive.")
    spans = read_spans(args, parser)
    rt = load_runtime()
    _, _, torch, _ = rt
    if not torch.cuda.is_available():
        print("interpolation_unavailable=PG104 requires CUDA-enabled PyTorch and an NVIDIA GPU.",
              file=sys.stderr, flush=True)
        return 1
    try:
        interpolate(rt, args, spans)
    except torch.cuda.OutOfMemoryError:
        print("interpolation_unavailable=PG104 ran out of CUDA memory.", file=sys.stderr, flush=True)
        return 1
    except RuntimeError as error:
        message = str(error).lower()
        if ("no kernel image is available for execution" not in message
                and "cuda driver version is insufficient" not in message):
            raise
        print("interpolation_unavailable=PG104 CUDA runtime is incompatible with this GPU or driver.",
              file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
