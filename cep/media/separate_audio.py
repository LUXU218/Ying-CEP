"""Run the locked Mel-Band RoFormer model on CUDA or CPU."""

import argparse
import json
import os
import sys
from itertools import chain
from pathlib import Path
from time import perf_counter


def unavailable(device, reason, error=None):
    if error:
        print(error, file=sys.stderr)
    print(f"separation_{device}_unavailable={reason}", file=sys.stderr, flush=True)
    return 1


def load_checkpoint_weights(torch, model, path):
    saved = torch.load(str(path), map_location="cpu", weights_only=True, mmap=True)
    state = saved.get("state_dict", saved.get("model", saved))
    current = model.state_dict()
    # Assigning compatible tensors removes the extra copy while preserving mixed-dtype load semantics.
    compatible = all(state[name].dtype == tensor.dtype for name, tensor in current.items() if name in state)
    model.load_state_dict(state, strict=True, assign=compatible)


def predict_vocals(model, device, mix, config):
    import torch

    # MDXC uses 256 STFT frames below 10 s and aligns its final window to the clip end.
    frames = len(mix)
    inference = config["inference"]
    dim_t = 256 if frames < 10 * config["audio"]["sample_rate"] else inference["dim_t"]
    chunk = config["model"]["stft_hop_length"] * (dim_t - 1)
    tail = max(frames - chunk, 0)
    starts = (*range(0, tail, chunk // inference["num_overlap"]), tail)
    window = torch.hamming_window(chunk, periodic=False, dtype=torch.float64).float()
    # Only vocals need a full track. Both channels share one overlap counter.
    vocals = torch.zeros(2, frames)
    weights = torch.zeros(frames)
    audio = torch.from_numpy(mix.T)
    fft = config["model"]["stft_n_fft"]
    with torch.inference_mode():
        for index, start in enumerate(starts, 1):
            part = audio[:, start:start + chunk]
            length = part.shape[1]
            # Reflect padding in torch.stft requires more than half an FFT window.
            if length <= fft // 2:
                part = torch.nn.functional.pad(part, (0, fft - length))
            voice = model(part.unsqueeze(0).to(device))[0].cpu()
            if voice.shape != part.shape:
                raise ValueError(f"RoFormer returned {tuple(voice.shape)} for a {tuple(part.shape)} audio block.")
            vocals[:, start:start + length] += voice[:, :length] * window[:length]
            weights[start:start + length] += window[:length]
            print(f"progress={index}/{len(starts)}", flush=True)
    return vocals.div_(weights).numpy().T


def separate(model, device, config, source, output):
    import soundfile as sf
    from audio_separator.separator.audio_io import atomic_output_path
    from audio_separator.separator.uvr_lib_v5.spec_utils import normalize

    rate = config["audio"]["sample_rate"]
    if source.name.lower() in ("vocals.wav", "background.wav") and source.parent.resolve() == output.resolve():
        raise ValueError("A separated stem would overwrite the input audio.")
    with sf.SoundFile(str(source)) as audio:
        mix = audio.read(dtype="float32", always_2d=True)
        input_rate, subtype = audio.samplerate, audio.subtype
    if mix.shape[1] > 2:
        print(f"Downmixing {mix.shape[1]} channels to mono for RoFormer.", file=sys.stderr)
        mix = mix.mean(axis=1, keepdims=True)
    if input_rate != rate:
        import librosa
        mix = librosa.resample(mix.T, orig_sr=input_rate, target_sr=rate).T
    if mix.shape[1] == 1:
        mix = mix.repeat(2, axis=1)
    mix = normalize(mix)
    vocals = predict_vocals(model, device, mix, config)
    mix -= vocals
    output.mkdir(parents=True, exist_ok=True)
    for name, stem in (("vocals.wav", vocals), ("background.wav", mix)):
        with atomic_output_path(str(output / name), "soundfile") as temp:
            sf.write(temp, normalize(stem), rate, subtype=subtype)


def main():
    parser = argparse.ArgumentParser()
    for field in ("weight", "config"):
        parser.add_argument(field, type=Path)
    parser.add_argument("input", type=Path, nargs="?")
    parser.add_argument("output", type=Path, nargs="?")
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--device", choices=("cuda", "cpu", "auto"), default="cuda")
    args = parser.parse_args()
    if args.worker and (args.input or args.output) or not args.worker and not (args.input and args.output):
        parser.error("Use input and output for one task, or --worker to read tasks from stdin.")
    tasks = map(json.loads, sys.stdin) if args.worker else iter((vars(args),))
    try:
        first = next(tasks)
    except StopIteration:
        return 0
    started = perf_counter()
    os.environ.setdefault("CUDA_CACHE_DISABLE", "1")
    device_type = "cpu" if args.device == "cpu" else "cuda"
    # Load Torch from the selected interpreter before adding the shared audio dependencies.
    try:
        import torch
        torch_imported = perf_counter()
        if device_type == "cuda" and not torch.cuda.is_available():
            if args.device == "cuda":
                return unavailable("cuda", "device")
            device_type = "cpu"
        if device_type == "cuda":
            # The CPU only prepares chunks and accumulates the two audio channels.
            torch.set_num_threads(min(4, torch.get_num_threads()))
        sys.path.append(str(args.weight.parent / "python-deps-mdxc"))
        import yaml
        from audio_separator.separator.roformer.roformer_loader import RoformerLoader
    except (ImportError, OSError) as error:
        return unavailable(device_type, "runtime", error)

    try:
        imported = perf_counter()
        config = yaml.full_load(args.config.read_text(encoding="utf-8"))
        loader = RoformerLoader()
        params = loader.config_normalizer.normalize_config(config, "mel_band_roformer")
        if params["num_stems"] != 1 or config["training"]["target_instrument"].lower() != "vocals":
            raise ValueError("Expected a single-target vocal RoFormer checkpoint.")
        # A short clip may end between STFT hops. Preserve its last partial hop in the vocal stem.
        params["match_input_audio_length"] = True
        begin = perf_counter()
        model = loader._create_mel_band_roformer(params)
        created = perf_counter()
        load_checkpoint_weights(torch, model, args.weight)
        bound = perf_counter()
        model.to(device_type).eval()
        device = next(model.parameters()).device
        if device.type != device_type:
            return unavailable(device_type, "device")
        is_cuda = device_type == "cuda"
        backend = {"backend": device_type.upper(), "torch": torch.__version__}
        startup = {"setupSeconds": round(perf_counter() - started, 3),
                   "torchImportSeconds": round(torch_imported - started, 3),
                   "moduleImportSeconds": round(imported - torch_imported, 3),
                   "weightLoading": "mmap-single-upload" if is_cuda else "mmap-cpu",
                   "constructionSeconds": round(created - begin, 3), "weightBindingSeconds": round(bound - created, 3)}
        if is_cuda:
            startup["gpuUploadSeconds"] = round(perf_counter() - bound, 3)
            backend["gpu"] = torch.cuda.get_device_name(device)
        for index, task in enumerate(chain((first,), tasks)):
            if is_cuda and index:
                torch.cuda.reset_peak_memory_stats(device)
            print("separation_model=" + json.dumps(backend), flush=True)
            doing = perf_counter()
            separate(model, device, config, Path(task["input"]), Path(task["output"]))
            metrics = {"separationSeconds": round(perf_counter() - doing, 3),
                       **(startup if index == 0 else {"setupSeconds": 0, "weightLoading": "reused"})}
            if is_cuda:
                metrics["gpuPeakMiB"] = round(torch.cuda.max_memory_allocated(device) / 1024**2, 1)
                if args.worker:
                    torch.cuda.empty_cache()
            print("separation_metrics=" + json.dumps(metrics), flush=True)
            if args.worker:
                print("separation_done", flush=True)
    except ImportError as error:
        return unavailable(device_type, "runtime", error)
    except (MemoryError, torch.cuda.OutOfMemoryError) as error:
        return unavailable(device_type, "memory", error)
    except RuntimeError as error:
        if device_type == "cuda" and any(text in str(error).lower() for text in ("cuda error:", "cudnn_status_", "cublas_status_")):
            return unavailable("cuda", "runtime", error)
        raise

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
