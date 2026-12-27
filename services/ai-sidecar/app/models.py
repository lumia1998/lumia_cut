import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
import urllib.request

MANIFEST = json.loads((Path(__file__).parents[1] / 'models.lock.json').read_text('utf8'))
ROOT = Path(os.environ.get('LUMIA_ROOT', Path.home() / 'AppData/Roaming/LumiaCut/lumiacut'))
_checked = {}


def _file_signature(stat, record):
    return stat.st_mtime_ns, stat.st_ino, record['sha256']


def model_directory():
    config = ROOT / 'model-directory.json'
    if not config.exists():
        return ROOT / 'models'
    path = Path(json.loads(config.read_text('utf8'))['directory'])
    if not path.is_absolute():
        raise ValueError('本地模型目录设置无效')
    return path


def file_state(path, record, verify=False):
    try:
        stat = path.stat()
    except FileNotFoundError:
        return 'missing'
    if stat.st_size != record['size']:
        return 'corrupt'
    signature = _file_signature(stat, record)
    if verify:
        _checked[path] = (signature, 'valid' if digest(path) == record['sha256'] else 'corrupt')
    saved = _checked.get(path)
    return saved[1] if saved and saved[0] == signature else 'unchecked'


def hf_base_url():
    mirror = (
        os.environ.get('LUMIA_HF_MIRROR', '').strip()
        or os.environ.get('HF_ENDPOINT', '').strip()
        or 'https://huggingface.co'
    )
    return mirror.rstrip('/')


def build_opener():
    proxy = (
        os.environ.get('LUMIA_PROXY', '').strip()
        or os.environ.get('HTTPS_PROXY', '').strip()
        or os.environ.get('HTTP_PROXY', '').strip()
    )
    if proxy:
        return urllib.request.build_opener(urllib.request.ProxyHandler({'http': proxy, 'https': proxy}))
    return urllib.request.build_opener()


def digest(path):
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def fetch(url, path, record, report, check):
    partial = path.with_suffix(path.suffix + '.part')
    total = record['size']
    if file_state(path, record, True) == 'valid':
        return
    proxy = (
        os.environ.get('LUMIA_PROXY', '').strip()
        or os.environ.get('HTTPS_PROXY', '').strip()
        or os.environ.get('HTTP_PROXY', '').strip()
    )
    opener = build_opener() if proxy else None
    failures = 0
    while failures < 6:
        check()
        start = partial.stat().st_size if partial.exists() else 0
        if start >= total:
            if start == total and file_state(partial, record, True) == 'valid':
                partial.replace(path)
                _checked[path] = _checked.pop(partial)
                return
            partial.unlink()
            start = 0
        try:
            req = urllib.request.Request(url, headers={'Range': f'bytes={start}-', 'User-Agent': 'LumiaCut/0.3'})
            ctx = opener.open(req, timeout=35) if opener else urllib.request.urlopen(req, timeout=35)
            with ctx as response:
                if response.status == 200:
                    start = 0
                elif not response.headers.get('Content-Range', '').startswith(f'bytes {start}-'):
                    raise ValueError('模型范围校验失败')
                with partial.open('ab' if start else 'wb') as f:
                    while chunk := response.read(256 * 1024):
                        check()
                        if f.tell() + len(chunk) > total:
                            raise ValueError('模型文件超出预期大小')
                        f.write(chunk)
                        report(f.tell())
            if partial.stat().st_size == total:
                if file_state(partial, record, True) != 'valid':
                    partial.unlink()
                    raise ValueError('模型哈希校验失败 ' + path.name)
                partial.replace(path)
                _checked[path] = _checked.pop(partial)
                return
        except (OSError, EOFError) as error:
            if failures == 5:
                raise RuntimeError('下载中断（可在 AI 设置配置国内镜像如 https://hf-mirror.com 后重试） ' + path.name) from error
        if partial.exists() and partial.stat().st_size > start:
            failures = 0
        else:
            failures += 1
            time.sleep(0.4 * failures)
    raise RuntimeError('模型下载未完成 ' + path.name)


def prepare(key, report=lambda *_: None, check=lambda: None):
    meta = MANIFEST[key]
    location = model_directory() / key / meta['revision']
    location.mkdir(parents=True, exist_ok=True)
    total = sum(row['size'] for row in meta['files'].values())
    completed = 0
    base = hf_base_url()
    for name, record in meta['files'].items():
        check()
        dest = location / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        url = f"{base}/{meta['repo']}/resolve/{meta['revision']}/{name}"
        report(completed / total, '校验 ' + key)
        fetch(url, dest, record, lambda size: report((completed + size) / total, '下载 ' + key), check)
        completed += record['size']
    return location


def inventory():
    root = model_directory()
    result = []
    for key, entry in MANIFEST.items():
        directory = root / key / entry['revision']
        states = set()
        downloaded = 0
        for name, record in entry['files'].items():
            path = directory / name
            state = file_state(path, record)
            states.add(state)
            if state in ('unchecked', 'valid'):
                downloaded += record['size']
            else:
                try:
                    downloaded += min(record['size'], path.with_suffix(path.suffix + '.part').stat().st_size)
                except FileNotFoundError:
                    pass
        result.append(dict(
            name=key, ready=states <= {'unchecked', 'valid'}, revision=entry['revision'],
            bytes=sum(f['size'] for f in entry['files'].values()), downloaded=downloaded,
            integrity='corrupt' if 'corrupt' in states else 'valid' if states == {'valid'} else 'unchecked',
        ))
    return result


def verify_model(key, job):
    meta = MANIFEST[key]
    directory = model_directory() / key / meta['revision']
    errors = []
    for index, (name, record) in enumerate(meta['files'].items()):
        job.report(index / len(meta['files']), f'校验 {key} · {name}')
        if file_state(directory / name, record, True) != 'valid':
            errors.append(name)
    if errors:
        raise ValueError('模型文件缺失或损坏，请修复 ' + ', '.join(errors))


def is_directory_link(path):
    return path.is_symlink() or path.resolve() != path.parent.resolve() / path.name


def managed_files(root):
    for key, entry in MANIFEST.items():
        for name, record in entry['files'].items():
            path = root / key / entry['revision'] / name
            for item in (path, path.with_suffix(path.suffix + '.part')):
                if item.is_file() and item.resolve() == root.resolve() / item.relative_to(root):
                    yield item, record if item == path else None


def move_models(destination, job):
    current = model_directory()
    source = current.resolve()
    target = Path(destination).resolve()
    if source == target:
        return
    if is_directory_link(current):
        raise ValueError('模型目录使用了链接，请先在原位置处理链接')
    if target.is_relative_to(source) or source.is_relative_to(target):
        raise ValueError('请选择与当前模型目录互不包含的目录')
    pool.unload()
    target.mkdir(parents=True, exist_ok=True)
    files = list(managed_files(source))
    total = sum(path.stat().st_size for path, _ in files)
    required = sum(path.stat().st_size for path, _ in files if not (target / path.relative_to(source)).exists())
    if shutil.disk_usage(target).free < required:
        raise ValueError('目标磁盘剩余空间不足')
    copied = 0
    originals = []
    # Never overwrite existing files. A cancelled copy can reuse verified files on retry.
    for path, record in files:
        relative = path.relative_to(source)
        dest = target / relative
        if dest.resolve() != dest:
            raise ValueError('模型目标目录内存在链接')
        dest.parent.mkdir(parents=True, exist_ok=True)
        job.report(copied / max(1, total), f'迁移 {relative.parts[0]} · {path.name}')
        original = digest(path)
        if dest.exists():
            if not dest.is_file() or digest(dest) != original:
                raise ValueError('目标目录存在不同版本的文件，请选择空目录 ' + path.name)
            copied += path.stat().st_size
        else:
            with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
                pending = Path(temp) / 'copy'
                with path.open('rb') as reader, pending.open('wb') as writer:
                    while chunk := reader.read(4 * 1024 * 1024):
                        writer.write(chunk)
                        copied += len(chunk)
                        job.report(copied / max(1, total), '迁移 ' + path.name)
                if digest(pending) != original:
                    raise ValueError('迁移校验失败 ' + path.name)
                pending.rename(dest)
        if record:
            state = 'valid' if original == record['sha256'] else 'corrupt'
            _checked[dest] = (_file_signature(dest.stat(), record), state)
        originals.append((path, dest, original))
    job.check()
    ROOT.mkdir(parents=True, exist_ok=True)
    config = ROOT / 'model-directory.json'
    temp = config.with_suffix('.tmp')
    try:
        temp.write_text(json.dumps(dict(directory=str(target))), 'utf8')
        temp.replace(config)
    finally:
        temp.unlink(missing_ok=True)
    for path, dest, original in originals:
        try:
            if digest(path) == original and digest(dest) == original:
                path.unlink()
                _checked.pop(path, None)
        except OSError:
            continue


def manage(job, payload):
    action = payload['type']
    key = payload['name']
    if action == 'move-models':
        move_models(payload['path'], job)
    elif action == 'clear-models':
        pool.unload()
        directory = model_directory()
        if is_directory_link(directory):
            raise ValueError('请在模型目录的原位置清理文件')
        for path, _ in managed_files(directory):
            job.check()
            path.unlink()
            _checked.pop(path, None)
    elif key not in MANIFEST:
        raise ValueError('未知模型')
    elif action == 'verify-model':
        verify_model(key, job)
    else:
        pool.models.pop(key, None)
        prepare(key, job.report, job.check)
    return {}



class ModelPool:
    def __init__(self):
        self.models = {}
        self.used = time.monotonic()
        self.lock = threading.Lock()

    def load(self, key, factory, report, check):
        if key not in self.models:
            path = prepare(key, report, check)
            check()
            report(1, '加载 ' + key)
            self.models[key] = factory(path)
        return self.models[key]

    def unload(self):
        import gc
        import sys

        self.models.clear()
        gc.collect()
        if 'torch' in sys.modules and sys.modules['torch'].cuda.is_available():
            sys.modules['torch'].cuda.empty_cache()


pool = ModelPool()

if __name__ == '__main__':
    import sys

    for name in sys.argv[1:]:
        print(name, prepare(name), flush=True)
