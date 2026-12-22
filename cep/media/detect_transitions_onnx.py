"""Stream RGB24 frames through TransNetV2 ONNX in overlapping 100-frame windows."""

import argparse
import json
import math
import os
import sys

import numpy as np


def _emit_unavailable(code, error):
    detail = str(error).replace("\r", " ").replace("\n", " ")[:240]
    print(f"transition_unavailable={code}:{detail}", file=sys.stderr, flush=True)


def _select_session(ort, weight_path, force_cpu=False):
    available = () if force_cpu else ort.get_available_providers()
    gpu = next((p for p in ("CUDAExecutionProvider", "DmlExecutionProvider") if p in available), None)
    cpu = "CPUExecutionProvider"
    options = ort.SessionOptions()
    options.enable_mem_pattern = gpu != "DmlExecutionProvider"
    options.intra_op_num_threads = max(1, min(4, (os.cpu_count() or 2) // 2))
    options.inter_op_num_threads = 1
    options.log_severity_level = 3

    if gpu:
        try:
            session = ort.InferenceSession(weight_path, sess_options=options, providers=[gpu, cpu])
        except Exception as exc:
            # Native execution providers expose separate exception classes for startup failures.
            print(f"transition_fallback={gpu} -> CPU: {exc}", file=sys.stderr, flush=True)
            return _select_session(ort, weight_path, force_cpu=True)
        if gpu in session.get_providers():
            return session, "CUDA" if gpu == "CUDAExecutionProvider" else "DML"
        print(f"transition_fallback={gpu} inactive -> CPU", file=sys.stderr, flush=True)
        return session, "CPU"
    return ort.InferenceSession(weight_path, sess_options=options, providers=[cpu]), "CPU"


def _inspect_input(session, width, height):
    inputs = session.get_inputs()
    if not inputs:
        raise ValueError("ONNX model has no inputs.")
    model_input = inputs[0]
    shape = model_input.shape
    if len(shape) != 5:
        raise ValueError(f"Expected 5D TransNetV2 input tensor, got shape {shape!r}.")
    h, w = shape[2:4]
    fixed = isinstance(h, int) and isinstance(w, int)
    if fixed and (h, w) not in ((height, width), (width, height)):
        raise ValueError(f"Unexpected spatial dimensions ({h}, {w}) for {width}x{height} input.")
    return model_input.name, fixed and h != height, model_input.type == "tensor(uint8)"


def _probabilities(output):
    values = np.asarray(output, dtype=np.float32).reshape(-1)
    if values.size != 100:
        raise ValueError(f"Unexpected TransNetV2 output length: {values.size}.")
    low, high = float(values.min()), float(values.max())
    if not math.isfinite(low) or not math.isfinite(high):
        raise ValueError("TransNetV2 produced non-finite probabilities.")
    # Classify logits from the entire window, then transform only the 50 retained predictions.
    center = values[25:75]
    if low < -1e-4 or high > 1.0 + 1e-4:
        return 1.0 / (1.0 + np.exp(-np.clip(center, -40.0, 40.0)))
    return np.clip(center, 0.0, 1.0) if low < 0 or high > 1 else center


def _read_frames(stream, frames):
    target = memoryview(frames).cast("B")
    used = 0
    while used < len(target):
        count = stream.readinto(target[used:])
        if not count:
            break
        used += count
    frame_bytes = frames.strides[0]
    count, remainder = divmod(used, frame_bytes)
    if remainder:
        raise ValueError(f"Truncated RGB24 frame on stdin: expected {frame_bytes} bytes, got {remainder}.")
    return count


def _rounded(values):
    return [round(v, 4) for v in values.tolist()]


def infer_stream(session, input_name, transpose_hw, is_uint8, stream, width, height, expected_frames=0, emit_chunk=None):
    """Read 75 frames initially and 50 per step, repeating edge frames for 25-frame context."""
    if width <= 0 or height <= 0:
        raise ValueError("RGB24 dimensions must be positive.")
    shape = (100, width, height, 3) if transpose_hw else (100, height, width, 3)
    tensor = np.empty(shape, dtype=np.uint8 if is_uint8 else np.float32)
    window = tensor.swapaxes(1, 2) if transpose_hw else tensor
    # Native RGB24 reads go straight into the model input. Convert other layouts only on arrival.
    rgb = None if is_uint8 and not transpose_hw else np.empty((75, height, width, 3), dtype=np.uint8)
    feed = {input_name: tensor[None]}
    single, many = [], []
    emitted = 0
    valid = 25
    while True:
        if rgb is None:
            valid += _read_frames(stream, window[valid:])
        else:
            count = _read_frames(stream, rgb[:100 - valid])
            window[valid:valid + count] = rgb[:count]
            valid += count
        if valid == 25:
            break
        if emitted == 0:
            window[:25] = window[25]
        if valid < 100:
            window[valid:] = window[valid - 1]
        outputs = session.run(None, feed)
        if not outputs:
            raise ValueError("ONNX model returned no outputs.")
        take = min(50, valid - 25)
        s = _probabilities(outputs[0])[:take]
        a = _probabilities(outputs[1])[:take] if len(outputs) > 1 else s
        if emit_chunk is None:
            single.extend(_rounded(s))
            many.extend(_rounded(a))
        else:
            emit_chunk(emitted, s, a)
        emitted += take
        if expected_frames > 0:
            print(f"progress={min(emitted, expected_frames)}/{expected_frames}", flush=True)
        if valid <= 75:
            break
        # Preserve just the overlap, excluding padding when the last read was short.
        window[:valid - 50] = window[50:valid]
        valid -= 50
    return emitted, single, many


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("weight")
    parser.add_argument("--width", type=int, default=48)
    parser.add_argument("--height", type=int, default=27)
    parser.add_argument("--expected-frames", type=int, default=0)
    parser.add_argument("--cpu", action="store_true")
    args = parser.parse_args()

    try:
        import onnxruntime as ort
    except (ImportError, OSError, RuntimeError) as exc:
        _emit_unavailable("runtime", exc)
        return 2

    try:
        session, backend = _select_session(ort, args.weight, force_cpu=args.cpu)
        layout = _inspect_input(session, args.width, args.height)
    except Exception as exc:
        _emit_unavailable("model", exc)
        return 3

    print(f"transition_backend={backend}", flush=True)

    def emit_chunk(start, single, many):
        payload = {"start": start, "single": _rounded(single), "all": _rounded(many)}
        print("transition_chunk=" + json.dumps(payload, separators=(",", ":")), flush=True)

    try:
        frames, _, _ = infer_stream(session, *layout, sys.stdin.buffer, args.width, args.height,
                                    args.expected_frames, emit_chunk)
    except Exception as exc:
        _emit_unavailable("inference", exc)
        return 4

    print("transition_done=" + json.dumps({"frames": frames, "backend": backend}, separators=(",", ":")), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
