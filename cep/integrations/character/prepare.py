"""Install the pinned Windows inference stack into the application's model directory."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed

HERE = Path(__file__).resolve().parent
CHUNK = 8 * 1024 * 1024
CURL = Path(os.environ['SystemRoot']) / 'System32' / 'curl.exe'


def manifest(name):
    return json.loads((HERE / (name + '.json')).read_text(encoding='utf-8'))


def verify(file, spec):
    if not file.is_file():
        return False
    if 'size' in spec and file.stat().st_size != spec['size']:
        return False
    with file.open('rb') as src:
        if 'sha256' in spec:
            return hashlib.file_digest(src, 'sha256').hexdigest() == spec['sha256']
        digest = hashlib.sha1(f"blob {spec['size']}\0".encode('ascii'))
        digest.update(src.read())
        return digest.hexdigest() == spec['gitBlob']


def fetch(url, file, start=None, end=None):
    file.parent.mkdir(parents=True, exist_ok=True)
    args = [str(CURL), '-q', '-fsSL', '--proto', '=https', '--proto-redir', '=https',
            '--connect-timeout', '20', '--speed-limit', '4096', '--speed-time', '60', '--retry', '2']
    if start is not None:
        if file.is_file() and file.stat().st_size == end - start:
            return
        args.extend(['--range', f'{start}-{end-1}', '--max-filesize', str(end - start)])
    try:
        subprocess.run([*args, url, '-o', str(file)], check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.CalledProcessError as error:
        raise IOError(f'下载 {file.name} 失败（curl {error.returncode}），重新启动任务可继续下载。') from error
    if start is not None and file.stat().st_size != end - start:
        raise IOError(f'分段下载不完整：{file.name}')


def get_files(root, records, workers):
    large = []
    tasks = []
    for spec in records:
        target = root / spec['file']
        if verify(target, spec):
            continue
        if target.exists():
            raise IOError(f'本地文件与固定版本校验值不符，请移走该文件后重试：{target}')
        staged = target.with_suffix(target.suffix + '.part')
        if spec.get('size', 0) <= CHUNK:
            tasks.append((spec, staged, None, None))
            continue
        large.append((spec, staged, target))
        pos = staged.stat().st_size if staged.exists() else 0
        for start in range(pos, spec['size'], CHUNK):
            chunk = staged.with_name(staged.name + f'.{start}')
            tasks.append((spec, chunk, start, min(start + CHUNK, spec['size'])))
    if tasks:
        print(f'下载并校验 {len(tasks)} 个文件或分段', flush=True)
    with ThreadPoolExecutor(max_workers=workers) as pool:
        jobs = {pool.submit(fetch, spec['url'], file, start, end): (spec, file, start)
                for spec, file, start, end in tasks}
        try:
            for n, future in enumerate(as_completed(jobs), 1):
                future.result()
                spec, file, start = jobs[future]
                if start is None:
                    if not verify(file, spec):
                        raise IOError(f'文件校验失败：{file.name}')
                    file.replace(root / spec['file'])
                if n % 5 == 0 or n == len(jobs):
                    print(f'下载进度 {n}/{len(jobs)}', flush=True)
        finally:
            for future in jobs:
                future.cancel()
    for spec, staged, target in large:
        with staged.open('ab') as dest:
            while dest.tell() < spec['size']:
                chunk = staged.with_name(staged.name + f'.{dest.tell()}')
                with chunk.open('rb') as src:
                    shutil.copyfileobj(src, dest, 1024 * 1024)
                dest.flush()
                chunk.unlink()
        if not verify(staged, spec):
            staged.unlink()
            raise IOError(f'模型校验失败：{spec["file"]}')
        staged.replace(target)
        print('已校验 ' + spec['file'], flush=True)


def install_python(root):
    specs = manifest('runtime')
    get_files(root, specs, 6)
    version = hashlib.sha256((HERE / 'runtime.json').read_bytes()).hexdigest()[:16]
    destination = root / ('python-' + version)
    if destination.is_dir():
        return destination
    print('展开 See-through 和推理依赖', flush=True)
    from tempfile import TemporaryDirectory
    with TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp) / 'lib'
        stage.mkdir()
        for spec in specs:
            name = spec['file']
            with zipfile.ZipFile(root / name) as archive:
                if name == 'source.zip':
                    for entry in archive.infolist():
                        parts = entry.filename.split('/', 1)
                        if len(parts) == 2 and (parts[1] == 'LICENSE' or
                                              parts[1].startswith(('common/', 'inference/scripts/'))):
                            entry.filename = parts[1]
                            archive.extract(entry, stage / 'see-through')
                else:
                    for entry in archive.infolist():
                        for group in ('.data/purelib/', '.data/platlib/'):
                            if group in entry.filename:
                                entry.filename = entry.filename.split(group, 1)[1]
                        archive.extract(entry, stage)
        stage.rename(destination)
    return destination


def activate(lib):
    common = lib / 'see-through' / 'common'
    scripts = lib / 'see-through' / 'inference' / 'scripts'
    sys.path[:0] = [str(lib), str(common), str(scripts)]
    os.chdir(common)
    import torch
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported(including_emulation=False):
        raise RuntimeError('角色分层需要支持 BF16 的 NVIDIA 显卡及可用的 CUDA 驱动。')
    print(f'显卡：{torch.cuda.get_device_name()}，可用显存 {torch.cuda.mem_get_info()[0] / 1024**3:.1f} GiB', flush=True)
    import inference_psd_blockswap
    import psd_tools
    print(f'已加载 See-through、Torch {torch.__version__} 和 PSD 组件 {psd_tools.__version__}', flush=True)
