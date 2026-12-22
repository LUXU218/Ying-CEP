"""Run Practical-RIFE on the RGB PNG sequences exchanged with the media service."""

import argparse
import errno
from bisect import bisect_right
from fractions import Fraction
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import importlib
import json
import os
from pathlib import Path
import re
import shutil
import sys


def iter_frame_schedule(count, num_frames, positions=None, source_frames=None,
                        target_start=0, source_start=0, step=None):
    """流式生成每个输出帧对应的输入参考帧索引与插值比例 (left_index, timestep)。
    仅占 O(1) 额外内存，支持常规序列补帧、去重关键帧位置表保时长插帧以及全局精确帧率网格对齐。
    """
    if type(count) is not int or count < 1:
        raise ValueError("RIFE count must be a positive integer.")
    if type(num_frames) is not int or num_frames < 1:
        raise ValueError("RIFE input frame count must be a positive integer.")
    total_source = source_frames if source_frames is not None else num_frames
    if positions is not None:
        if len(positions) != num_frames:
            raise ValueError("RIFE positions length must match input frame count")
        if source_frames is None or source_frames <= positions[-1]:
            raise ValueError("RIFE source_frames must exceed the last position")
        pos_fractions = [Fraction(value) for value in positions]
    else:
        pos_fractions = None
    use_global = step is not None
    frame_step = Fraction(step) if use_global else Fraction(total_source, count)
    if frame_step <= 0:
        raise ValueError("RIFE frame step must be positive.")

    for index in range(count):
        if use_global:
            position = Fraction(target_start + index) * frame_step - Fraction(source_start)
            if position < 0:
                position = Fraction(0)
        else:
            position = Fraction(index) * frame_step
        if pos_fractions is not None:
            if position <= pos_fractions[0]:
                left_index = 0
                timestep = Fraction(0)
            elif position >= pos_fractions[-1]:
                left_index = num_frames - 1
                timestep = Fraction(0)
            else:
                left_index = bisect_right(pos_fractions, position) - 1
                span_gap = pos_fractions[left_index + 1] - pos_fractions[left_index]
                timestep = (position - pos_fractions[left_index]) / span_gap
        else:
            left_index = min(position.numerator // position.denominator, num_frames - 1)
            if left_index >= num_frames - 1:
                left_index = num_frames - 1
                timestep = Fraction(0)
            else:
                timestep = position - left_index
        yield left_index, timestep


def compute_frame_schedule(count, num_frames, positions=None, source_frames=None,
                           target_start=0, source_start=0, step=None):
    """兼容接口：返回完整帧调度列表，底层复用 iter_frame_schedule。"""
    return list(iter_frame_schedule(
        count, num_frames,
        positions=positions,
        source_frames=source_frames,
        target_start=target_start,
        source_start=source_start,
        step=step,
    ))


def load_model(weights, device):
    import torch

    sys.path.insert(0, str(weights.resolve()))
    try:
        from train_log.IFNet_HDv3 import IFNet
    except FileNotFoundError:
        raise
    except (ImportError, OSError):
        print("interpolation_unavailable=runtime_import", file=sys.stderr, flush=True)
        raise

    network = IFNet()
    checkpoint = torch.load(weights / "train_log" / "flownet.pkl", map_location="cpu", weights_only=True)
    # The official checkpoint includes two training modules absent from the inference network.
    state = {}
    for name, tensor in checkpoint.items():
        name = name.removeprefix("module.")
        if not name.startswith(("teacher.", "caltime.")):
            state[name] = tensor
    network.load_state_dict(state)
    return network.eval().to(device)


def configure_cuda(torch, count):
    # cuDNN profiles each convolution shape at first use. Short clips cannot amortize that search.
    torch.backends.cudnn.benchmark = count >= 120
    torch.backends.cudnn.allow_tf32 = True
    torch.backends.cuda.matmul.allow_tf32 = True


class Precision:
    """Keep the first failed CUDA frame and all later frames on the safe path."""

    def __init__(self, torch, cuda):
        self.torch = torch
        self.half = cuda and torch.cuda.get_device_capability() >= (7, 0)

    def run(self, forward, to_pixels):
        torch = self.torch

        def checked(half):
            value = forward(half)
            if not value.is_cuda:
                return to_pixels(value)
            # Both copies use the current CUDA stream. The blocking RGB read also completes the flag
            # transfer, so no CPU wait separates inference from resizing and quantization.
            finite = torch.isfinite(value).all().to("cpu", non_blocking=True)
            pixels = to_pixels(value)
            return pixels if finite.item() else None

        if self.half:
            try:
                pixels = checked(True)
                if pixels is not None:
                    return pixels
                reason = "non-finite output"
            except (RuntimeError, NotImplementedError) as error:
                detail = str(error).lower()
                if not (isinstance(error, (torch.OutOfMemoryError, NotImplementedError)) or
                        any(token in detail for token in ("half", "float16", "fp16", "autocast", "not supported",
                                                          "not_supported", "not implemented", "out of memory"))):
                    raise
                reason = str(error) or type(error).__name__
            # Leave the exception scope before retrying so its traceback no longer owns GPU buffers.
            self.half = False
            torch.backends.cudnn.benchmark = False
            torch.backends.cudnn.allow_tf32 = False
            torch.backends.cuda.matmul.allow_tf32 = False
            print(f"interpolation_fallback=FP16 -> FP32: {reason}", file=sys.stderr, flush=True)
            torch.cuda.empty_cache()
        pixels = checked(False)
        if pixels is None:
            raise FloatingPointError("Non-finite FP32 interpolation output")
        return pixels


def decode_rgb(path, pin):
    import numpy as np
    from PIL import Image
    import torch

    with Image.open(path) as image:
        pixels = torch.from_numpy(np.array(image if image.mode == "RGB" else image.convert("RGB")))
    if pin:
        pixels = pixels.pin_memory()
    return pixels


def upload(pixels, device):
    # Transfer bytes instead of float32. The pinned host allocation stays live until the copy completes.
    frame = pixels.to(device, non_blocking=pixels.is_pinned())
    return frame.permute(2, 0, 1).unsqueeze(0).float().div_(255)


def save_png(rgb, output):
    from PIL import Image
    Image.fromarray(rgb).save(output, format="PNG", compress_level=1)


def process_sequence(frames, output, schedule, completed, total, device, prepare, synthesize, *,
                     link_inputs=False, count=None):
    """Bound prefetch, GPU references and outstanding PNG writes independently."""
    cores = os.cpu_count() or 1
    workers = min(2 if cores <= 4 else 4, cores)
    reads = ThreadPoolExecutor(max_workers=1)
    writes = ThreadPoolExecutor(max_workers=workers)
    ahead, pending = deque(), deque()
    decoded, references = {}, {}
    pin = device.type == "cuda"
    expected = total - completed if count is None else count
    generated = written = 0

    def keep_frame(source, target):
        # Only the media job's immutable, temporary inputs may share storage.
        # Standalone exports remain independent of the user's originals.
        nonlocal link_inputs
        if link_inputs:
            try:
                os.link(source, target)
                return
            except OSError as error:
                if error.errno not in (errno.EXDEV, errno.ENOTSUP, errno.ENOSYS, errno.EMLINK, errno.EPERM) and \
                        getattr(error, "winerror", None) not in (1, 17, 50):
                    raise
                print(f"interpolation_fallback=copying reference PNGs: {error}", file=sys.stderr, flush=True)
                link_inputs = False
        shutil.copyfile(source, target)

    def read(path):
        nonlocal pin
        try:
            return decode_rgb(path, pin)
        except RuntimeError as error:
            if not pin or not any(word in str(error).lower() for word in ("pin", "memory", "cuda")):
                raise
            pin = False
            print(f"interpolation_fallback=pageable host memory: {error}", file=sys.stderr, flush=True)
            return decode_rgb(path, False)

    def finish():
        nonlocal written
        pending.popleft().result()
        written += 1
        print(f"progress={completed + written}/{total}", flush=True)

    try:
        # Only interpolated pairs need decoding. Even a long hold uses no GPU references of its own.
        timeline = enumerate(schedule)
        while True:
            while len(ahead) < 4:
                item = next(timeline, None)
                if item is None:
                    break
                ahead.append(item)
            if not ahead:
                break
            for _, (left, fraction) in ahead:
                if fraction and left + 1 < len(frames):
                    for key in (left, left + 1):
                        if key not in references and key not in decoded and len(decoded) < 3:
                            decoded[key] = reads.submit(read, frames[key])
            index, (left, fraction) = ahead.popleft()
            if index >= expected:
                raise ValueError(f"Interpolation exceeded the expected {expected} frames.")
            target = output / f"frame-{index + 1:08d}.png"
            if not fraction or left + 1 == len(frames):
                future = writes.submit(keep_frame, frames[left], target)
            else:
                for key in list(references):
                    if key < left:
                        del references[key]
                for key in (left, left + 1):
                    if key not in references:
                        references[key] = prepare(decoded.pop(key).result())
                rgb = synthesize(left, references[left], references[left + 1], float(fraction))
                future = writes.submit(save_png, rgb, target)
                generated += 1
            pending.append(future)
            # Announce only a consecutive prefix of completed files, even when saves finish out of order.
            while pending and (len(pending) >= workers + 1 or pending[0].done()):
                finish()
        while pending:
            finish()
        if written != expected:
            raise ValueError(f"Incomplete interpolation: wrote {written} of {expected} frames.")
        return generated
    finally:
        reads.shutdown(wait=True, cancel_futures=True)
        writes.shutdown(wait=True, cancel_futures=True)
        # A simultaneous disk failure must not be mistaken for a retryable GPU error.
        for future in (*pending, *decoded.values()):
            if not future.cancelled():
                future.result()


def rife_scale(width, height, free_bytes):
    pixels = width * height
    # Full-scale 4K inference peaks near 440 bytes/pixel on CUDA. Leave room for padding and cuDNN.
    # Half-scale flow saves memory but can miss fine motion, so keep full scale when it fits.
    return 0.5 if pixels >= 1920 * 1080 and free_bytes < pixels * 640 else 1.0


def predict_rife_half(network, left, right, fraction, scale):
    """Practical-RIFE 4.26 needs only the latest flow, mask and features during inference."""
    import torch
    from model.warplayer import warp

    time = torch.full_like(left[:, :1], fraction)
    blocks = (network.block0, network.block1, network.block2, network.block3, network.block4)
    with torch.autocast("cuda", dtype=torch.float16):
        f0, f1 = network.encode(left), network.encode(right)
        inputs = torch.cat((left, right, f0, f1, time), dim=1)
        flow, mask, features = blocks[0](inputs, None, scale=16 / scale)
        flow = flow.float()
        del inputs
        for block, level in zip(blocks[1:], (8, 4, 2, 1)):
            # Keep displacements and normalized sampling grids in FP32, including the feature warps.
            inputs = torch.cat((warp(left, flow[:, :2]), warp(right, flow[:, 2:]),
                                warp(f0, flow[:, :2]), warp(f1, flow[:, 2:]), time, mask, features), dim=1)
            del mask, features
            delta, mask, features = block(inputs, flow, scale=level / scale)
            flow.add_(delta)
            del inputs, delta
    mask = mask.float().sigmoid_()
    return warp(left, flow[:, :2]) * mask + warp(right, flow[:, 2:]) * (1 - mask)


def rife_predictor(network, device, precision, size):
    import torch
    from torch.nn import functional as F

    width, height = size
    cuda = device.type == "cuda"
    scale = 1.0
    if cuda:
        # Later spans can reuse cached allocator blocks. Counting only driver-free bytes would
        # reduce the flow scale after the first shot even without any new memory pressure.
        cached = torch.cuda.memory_reserved() - torch.cuda.memory_allocated()
        scale = rife_scale(width, height, torch.cuda.mem_get_info()[0] + cached)
    if scale < 1:
        print("interpolation_fallback=RIFE low GPU memory, using flow scale 0.5", file=sys.stderr, flush=True)
    print(f"RIFE {width}x{height} flow scale {scale:g} | {'FP16 autocast' if precision.half else 'FP32'}", flush=True)

    def align(tensor):
        h, w = tensor.shape[-2:]
        block = int(128 / scale)
        return F.pad(tensor, (0, -w % block, 0, -h % block)) if w % block or h % block else tensor

    def prepare(pixels):
        if pixels.shape[:2] != (height, width):
            raise ValueError("RIFE reference frames must have the same dimensions")
        return align(upload(pixels, device))

    def predict(index, left, right, fraction):
        nonlocal scale

        def forward(half):
            # Existing references may need extra padding after an OOM changed the flow scale.
            a, b = align(left), align(right)
            if half:
                result = predict_rife_half(network, a, b, fraction, scale)
            else:
                # Use the checkpoint's original forward pass for CPU and all precision retries.
                _, _, merged = network(torch.cat((a, b), dim=1), fraction,
                                       [level / scale for level in (16, 8, 4, 2, 1)])
                result = merged[-1]
            return result[0, :, :height, :width]

        def to_pixels(image):
            return image.permute(1, 2, 0).clamp(0, 1).mul_(255).round_().byte().contiguous().cpu().numpy()

        try:
            return precision.run(forward, to_pixels)
        except torch.cuda.OutOfMemoryError:
            if not cuda or scale != 1:
                raise
            scale = 0.5
            print("interpolation_fallback=RIFE out of memory, retrying at flow scale 0.5",
                  file=sys.stderr, flush=True)
        torch.cuda.empty_cache()
        return precision.run(forward, to_pixels)

    return prepare, predict


def run_sequence(network, device, source, output, count, positions=None, source_frames=None,
                 target_start=0, source_start=0, step=None, completed=0, total=None, precision=None,
                 frames=None, shared_input=False):
    from PIL import Image
    import torch

    if frames is None:
        frames = sequence_files(source)
    if not frames:
        raise ValueError("RIFE input sequence has no frames")
    output.mkdir(parents=True, exist_ok=True)
    schedule = iter_frame_schedule(
        count, len(frames),
        positions=positions, source_frames=source_frames,
        target_start=target_start, source_start=source_start, step=step,
    )
    with Image.open(frames[0]) as first:
        prepare, predict = rife_predictor(network, device, precision or Precision(torch, device.type == "cuda"), first.size)
    process_sequence(frames, output, schedule, completed, total or count, device, prepare, predict,
                     link_inputs=shared_input, count=count)


def sequence_files(directory):
    return sorted(path for path in directory.iterdir() if re.fullmatch(r"frame-\d{8}\.png", path.name, re.I))


def parse_span_spec(spec, parser, sequences=None):
    input_dir = spec["input"]
    output_dir = spec["output"]
    count = spec["count"]
    raw_positions = spec.get("positions")
    source_frames = spec.get("source_frames")
    target_start = spec.get("target_start", 0)
    source_start = spec.get("source_start", 0)
    step_num = spec.get("step_num")
    step_den = spec.get("step_den")

    if type(count) is not int or count < 1:
        parser.error("Frame count must be a positive integer.")
    if type(target_start) is not int or target_start < 0 or type(source_start) is not int or source_start < 0:
        parser.error("Span target_start and source_start must be non-negative integers.")
    if sequences is None:
        sequences = {}
    if input_dir not in sequences:
        if not input_dir.is_dir():
            parser.error(f"The input directory does not exist: {input_dir}")
        sequences[input_dir] = sequence_files(input_dir)
    frames = sequences[input_dir]
    # Older manifests use a separate, already filtered directory per shot.
    # A shared directory uses the original frame grid, before skipped frames are removed.
    shared = "input_count" in spec
    if shared:
        length = spec["input_count"]
        if type(length) is not int or length < 1 or source_start + length > len(frames):
            parser.error("Span range exceeds the input sequence.")
        frames = frames[source_start:source_start + length]
        if any(frame.name != f"frame-{i:08d}.png" for i, frame in enumerate(frames, source_start + 1)):
            parser.error("Shared input frames must be consecutive and start at one.")
        if any(output_dir.glob("frame-*.png")):
            parser.error("A shared input requires an empty output sequence.")
    if not frames:
        parser.error(f"The input directory contains no frame PNGs: {input_dir}")
    positions = None
    if raw_positions is not None:
        if (not isinstance(raw_positions, list) or not raw_positions or
                any(type(value) is not int or value < 0 for value in raw_positions) or
                any(raw_positions[i] >= raw_positions[i + 1] for i in range(len(raw_positions) - 1))):
            parser.error("Span positions must be strictly increasing non-negative integers matching frame count.")
        if type(source_frames) is not int or source_frames <= raw_positions[-1]:
            parser.error("Span source_frames must be an integer greater than the last position.")
        if shared:
            if source_frames != len(frames):
                parser.error("Span source_frames must match input_count.")
            frames = [frames[i] for i in raw_positions]
        elif len(raw_positions) != len(frames):
            parser.error("Span positions must match the input frame count.")
        positions = raw_positions
    elif source_frames is not None:
        parser.error("Span source_frames requires positions.")

    step = None
    if step_num is not None or step_den is not None:
        if type(step_num) is not int or step_num < 1 or type(step_den) is not int or step_den < 1:
            parser.error("Span step_num and step_den must be positive integers.")
        step = Fraction(step_num, step_den)

    return {
        "input": input_dir,
        "frames": frames,
        "shared_input": shared,
        "output": output_dir.resolve(),
        "count": count,
        "positions": positions,
        "source_frames": source_frames,
        "target_start": target_start,
        "source_start": source_start,
        "step": step,
    }


def read_spans(spans_path, parser):
    try:
        manifest = json.loads(spans_path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError) as error:
        parser.error(f"Could not read span manifest: {error}")
    if not isinstance(manifest, list) or not manifest:
        parser.error("The span manifest must be a non-empty array.")
    spans = []
    seen_outputs = set()
    sequences = {}
    for span in manifest:
        if not isinstance(span, dict) or not all(isinstance(span.get(key), str) for key in ("input", "output")):
            parser.error("Each span requires input and output directory paths and a frame count.")
        input_dir, output_dir = Path(span["input"]), Path(span["output"])
        if not input_dir.is_absolute() or not output_dir.is_absolute():
            parser.error("Span input and output directory paths must be absolute.")
        parsed = parse_span_spec({**span, "input": input_dir, "output": output_dir}, parser, sequences)
        if parsed["output"] in seen_outputs:
            parser.error("Each span requires a separate output directory.")
        seen_outputs.add(parsed["output"])
        spans.append(parsed)
    return spans


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--weights", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--pillow", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--input", type=Path)
    mode.add_argument("--spans", type=Path, help="JSON manifest of input, output and frame count for each span")
    mode.add_argument("--before", type=Path)
    parser.add_argument("--count", type=int)
    parser.add_argument("--positions", type=Path, help="JSON file with {positions, source_frames} keyframe schedule")
    parser.add_argument("--after", type=Path)
    parser.add_argument("--time", type=float)
    args = parser.parse_args()
    if args.input:
        if args.output is None or args.count is None or args.count < 1:
            parser.error("--input requires --output and a positive --count")
    if args.before:
        if args.output is None or args.after is None or args.time is None or not 0 < args.time < 1:
            parser.error("--before requires --output, --after and a --time between 0 and 1")
    if args.spans and (args.output is not None or args.count is not None or args.positions is not None):
        parser.error("--spans cannot be combined with --output, --count or --positions")

    positions = source_frames = None
    target_start = source_start = 0
    step = None
    spans = None
    if args.spans:
        spans = read_spans(args.spans, parser)
    elif args.positions is not None:
        if not args.input:
            parser.error("--positions can only be used with --input")
        try:
            schedule = json.loads(args.positions.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as error:
            parser.error(f"Could not read positions schedule: {error}")
        raw_positions = schedule.get("positions") if isinstance(schedule, dict) else None
        source_frames = schedule.get("source_frames") if isinstance(schedule, dict) else None
        if (not isinstance(raw_positions, list) or not raw_positions or
                any(type(v) is not int or v < 0 for v in raw_positions) or
                any(raw_positions[i] >= raw_positions[i + 1] for i in range(len(raw_positions) - 1)) or
                type(source_frames) is not int or source_frames <= raw_positions[-1]):
            parser.error("Invalid positions schedule.")
        positions = raw_positions
        target_start = schedule.get("target_start", 0)
        source_start = schedule.get("source_start", 0)
        if type(target_start) is not int or target_start < 0 or type(source_start) is not int or source_start < 0:
            parser.error("Invalid target_start / source_start in positions schedule.")
        step_num = schedule.get("step_num")
        step_den = schedule.get("step_den")
        if step_num is not None or step_den is not None:
            if type(step_num) is not int or step_num < 1 or type(step_den) is not int or step_den < 1:
                parser.error("Invalid step_num / step_den in positions schedule.")
            step = Fraction(step_num, step_den)

    if args.pillow:
        sys.path.append(str(args.pillow.resolve()))
    try:
        import torch
        importlib.import_module("numpy")
        importlib.import_module("PIL.Image")
    except (ImportError, OSError):
        print("interpolation_unavailable=runtime_import", file=sys.stderr, flush=True)
        raise

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"interpolation_backend={device.type}", flush=True)
    try:
        if device.type == "cpu":
            torch.set_num_threads(min(4, torch.get_num_threads()))
        else:
            configure_cuda(torch, sum(span["count"] for span in spans) if spans else args.count or 1)
        precision = Precision(torch, device.type == "cuda")
        with torch.inference_mode():
            network = load_model(args.weights, device)
            if spans is not None:
                total = sum(span["count"] for span in spans)
                completed = 0
                for span in spans:
                    run_sequence(
                        network, device, span["input"], span["output"], span["count"],
                        positions=span["positions"], source_frames=span["source_frames"],
                        target_start=span["target_start"], source_start=span["source_start"],
                        step=span["step"], completed=completed, total=total, precision=precision,
                        frames=span["frames"], shared_input=span["shared_input"],
                    )
                    completed += span["count"]
            elif args.input:
                run_sequence(
                    network, device, args.input, args.output, args.count,
                    positions=positions, source_frames=source_frames,
                    target_start=target_start, source_start=source_start, step=step, precision=precision,
                )
            else:
                before = decode_rgb(args.before, False)
                prepare, predict = rife_predictor(network, device, precision, (before.shape[1], before.shape[0]))
                save_png(predict(0, prepare(before), prepare(decode_rgb(args.after, False)), args.time), args.output)
    except torch.OutOfMemoryError:
        print("interpolation_unavailable=memory", file=sys.stderr, flush=True)
        raise
    except RuntimeError as error:
        detail = str(error).lower()
        if "defaultcpuallocator: not enough memory" in detail:
            print("interpolation_unavailable=memory", file=sys.stderr, flush=True)
        elif device.type == "cuda" and any(reason in detail for reason in (
            "no kernel image is available", "driver version is insufficient", "driver initialization failed"
        )):
            print("interpolation_unavailable=cuda_runtime", file=sys.stderr, flush=True)
        raise


if __name__ == "__main__":
    main()
