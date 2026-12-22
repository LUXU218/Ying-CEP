"""Run the upstream See-through body, face and depth pipeline on one local still image."""
import gc
import json
import msvcrt
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
from prepare import activate, get_files, install_python, manifest


def export_layers(raw_psd, output, size):
    """Undo square letterboxing, preserving each layer's location on the original canvas."""
    from PIL import Image
    from psd_tools import PSDImage
    src = PSDImage.open(raw_psd)
    width, height = size
    side = max(size)
    scale = side / src.width
    px, py = (side - width) // 2, (side - height) // 2
    psd = PSDImage.new(mode='RGBA', size=size, depth=8)
    for layer in src:
        x, y, right, bottom = (round(v * scale) for v in layer.bbox)
        w, h = right - x, bottom - y
        if not w or not h:
            continue
        x -= px
        y -= py
        clip = (max(-x, 0), max(-y, 0), min(w, width - x), min(h, height - y))
        if clip[2] <= clip[0] or clip[3] <= clip[1]:
            continue
        image = layer.topil().convert('RGBA').resize((w, h), Image.Resampling.LANCZOS).crop(clip)
        bounds = image.getchannel('A').getbbox()
        if bounds:
            psd.create_pixel_layer(image.crop(bounds), name=layer.name,
                                   left=x + clip[0] + bounds[0], top=y + clip[1] + bounds[1])
    if len(psd) < 2:
        raise RuntimeError('未识别出足够的角色部件，请使用轮廓清晰的单角色图片。')
    psd.save(output)
    check = PSDImage.open(output)
    if check.size != size or len(check) != len(psd):
        raise IOError('分层 PSD 回读校验失败。')
    print(f'已写入 {len(psd)} 层，画布 {width} × {height}', flush=True)


def read_still(src, output=None):
    from PIL import Image, ImageOps, UnidentifiedImageError
    try:
        with Image.open(src) as image:
            if getattr(image, 'n_frames', 1) != 1 or getattr(image, 'is_animated', False):
                raise ValueError('不支持动画或多页图片，请先导出需要拆分的单帧。')
            if image.format not in {'PNG', 'JPEG', 'TIFF', 'WEBP', 'BMP', 'GIF'}:
                raise ValueError('不支持此图片格式，请使用 PNG、JPG、TIFF、WebP、BMP 或单帧 GIF。')
            if output is None:
                image.verify()
            else:
                frame = ImageOps.exif_transpose(image).convert('RGBA')
                frame.save(output)
                return frame.size
    except UnidentifiedImageError as error:
        raise ValueError('无法读取图片，请确认文件格式与内容。') from error


def decompose(root, src, destination):
    import torch
    from inference_psd_blockswap import (
        KDiffusionStableDiffusionXLPipelineBlockSwap, TransparentVAE, UNetFrameConditionModel,
        build_marigold_pipeline, further_extr, run_layerdiff, run_marigold,
    )
    from utils.torch_utils import seed_everything

    free = torch.cuda.mem_get_info()[0] / 1024**3
    if free < 6:
        raise RuntimeError('当前可用显存不足 6 GiB，请关闭其他 GPU 任务后重试。')
    resolution = 1280 if free >= 11 else 1024 if free >= 8 else 768
    with tempfile.TemporaryDirectory(dir=destination) as work:
        normalized = Path(work) / 'source.png'
        size = read_still(src, normalized)
        src = normalized
        seed_everything(42)
        print(f'使用分块显存调度，分层分辨率 {resolution}，开始身体与头部拆分', flush=True)
        base = str(root / 'layerdiff')
        pipeline = KDiffusionStableDiffusionXLPipelineBlockSwap.from_pretrained(
            base, trans_vae=TransparentVAE.from_pretrained(base, subfolder='trans_vae'),
            unet=UNetFrameConditionModel.from_pretrained(base, subfolder='unet', torch_dtype=torch.bfloat16),
            scheduler=None, local_files_only=True,
        )
        pipeline.enable_blockswap(device='cuda')
        pipeline.cache_tag_embeds()
        run_layerdiff(pipeline, str(src), work, 42, 30, resolution)
        del pipeline
        gc.collect()
        torch.cuda.empty_cache()
        print('估算各部件深度与遮挡顺序', flush=True)
        depth = build_marigold_pipeline(SimpleNamespace(
            quant_mode='none', cpu_offload=False, repo_id_depth=str(root / 'marigold')))
        run_marigold(depth, str(src), work, 42, 768)
        del depth
        gc.collect()
        torch.cuda.empty_cache()
        print('合成可编辑图层', flush=True)
        further_extr(str(Path(work) / src.stem), rotate=False, save_to_psd=True, tblr_split=False)
        candidate = Path(work) / 'published.psd'
        export_layers(Path(work) / (src.stem + '.psd'), candidate, size)
        candidate.rename(destination / 'layers.psd')


def main(root, command, output=None):
    with (root / 'operation.lock').open('a+b') as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as error:
            raise RuntimeError('另一个角色分层或下载任务仍在运行。') from error
        if output is not None:
            read_still(command)
        activate(install_python(root))
        if command == '--runtime':
            return
        models = manifest('models')
        required = sum(row['size'] for row in models if not (root / row['file']).is_file())
        if required:
            print('首次使用将下载并校验 See-through 模型，完整权重约 13.44 GB，支持续传。', flush=True)
            remaining = sum(f.stat().st_size for f in root.glob('*/*/*.part*'))
            if shutil.disk_usage(root).free < required - remaining + 512 * 1024**2:
                raise RuntimeError('模型盘剩余空间不足，首次安装请预留约 15 GB。')
        get_files(root, models, 6)
        (root / 'installed.json').write_text(json.dumps({'files': len(models)}), encoding='utf-8')
        if command == '--install':
            print('角色分层模型已安装并通过校验。', flush=True)
            return
        decompose(root, Path(command), Path(output))


if __name__ == '__main__':
    main(Path(sys.argv[1]), *sys.argv[2:])
