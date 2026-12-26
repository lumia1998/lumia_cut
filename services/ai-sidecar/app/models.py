import hashlib
import json
import os
from pathlib import Path
import threading
import time
import urllib.request

MANIFEST = json.loads((Path(__file__).parents[1] / 'models.lock.json').read_text('utf8'))
ROOT = Path(os.environ.get('LUMIA_ROOT', Path.home() / 'AppData/Roaming/LumiaCut/lumiacut'))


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
    if path.is_file() and path.stat().st_size == total and digest(path) == record['sha256']:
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
            if start == total and digest(partial) == record['sha256']:
                partial.replace(path)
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
                if digest(partial) != record['sha256']:
                    partial.unlink()
                    raise ValueError('模型哈希校验失败 ' + path.name)
                partial.replace(path)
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
    location = ROOT / 'models' / key / meta['revision']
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
    result = []
    for key, entry in MANIFEST.items():
        directory = ROOT / 'models' / key / entry['revision']
        ready = all(
            (directory / name).is_file() and (directory / name).stat().st_size == info['size']
            for name, info in entry['files'].items()
        )
        result.append(
            dict(
                name=key,
                ready=ready,
                revision=entry['revision'],
                bytes=sum(f['size'] for f in entry['files'].values()),
            )
        )
    return result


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
