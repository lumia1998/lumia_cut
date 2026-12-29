"""Streaming portrait matting on a single DXGI adapter using DirectML."""
import ctypes as ct
from ctypes import wintypes
from contextlib import contextmanager
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from threading import Event, Thread
import time
import uuid

import numpy as np
from PIL import Image, ImageChops, ImageFilter

from .models import ROOT, pool, prepare


class AdapterDesc(ct.Structure):
    _fields_ = [
        ('name', ct.c_wchar * 128), ('vendor', wintypes.UINT), ('device', wintypes.UINT),
        ('subsystem', wintypes.UINT), ('revision', wintypes.UINT),
        ('vram', ct.c_size_t), ('system', ct.c_size_t), ('shared', ct.c_size_t),
        ('luid', ct.c_uint64), ('flags', wintypes.UINT),
    ]


def _method(obj, slot, *args):
    table = ct.cast(obj, ct.POINTER(ct.POINTER(ct.c_void_p)))[0]
    return ct.WINFUNCTYPE(ct.c_long, ct.c_void_p, *args)(table[slot])


class OpenAdapter(ct.Structure):
    _fields_ = [('luid', ct.c_uint64), ('handle', wintypes.UINT)]


class AdapterQuery(ct.Structure):
    _fields_ = [
        ('handle', wintypes.UINT), ('kind', wintypes.UINT),
        ('data', ct.c_void_p), ('size', wintypes.UINT),
    ]


def _supports_render(luid):
    # Indirect display drivers can mirror the physical GPU's name and VRAM in DXGI.
    gdi = ct.WinDLL('gdi32')
    adapter = OpenAdapter(luid)
    if gdi.D3DKMTOpenAdapterFromLuid(ct.byref(adapter)) != 0:
        return True  # Let DirectML probe devices when WDDM cannot report capabilities.
    try:
        flags = wintypes.UINT()
        query = AdapterQuery(adapter.handle, 15, ct.addressof(flags), ct.sizeof(flags))  # KMTQAITYPE_ADAPTERTYPE
        if gdi.D3DKMTQueryAdapterInfo(ct.byref(query)) != 0:
            return True
        return bool(flags.value & 1)  # RenderSupported
    finally:
        gdi.D3DKMTCloseAdapter(ct.byref(wintypes.UINT(adapter.handle)))


def _adapters():
    # DirectML device_id uses DXGI enumeration order, including gaps for software devices.
    factory = ct.c_void_p()
    guid = uuid.UUID('770aae78-f26f-4dba-a829-253c83d1b387').bytes_le
    ct.OleDLL('dxgi.dll').CreateDXGIFactory1(guid, ct.byref(factory))
    try:
        enum = _method(factory, 12, wintypes.UINT, ct.POINTER(ct.c_void_p))  # EnumAdapters1
        for index in range(64):
            adapter = ct.c_void_p()
            if enum(factory, index, ct.byref(adapter)) < 0:
                return
            try:
                info = AdapterDesc()
                get_desc = _method(adapter, 10, ct.POINTER(AdapterDesc))  # GetDesc1
                if get_desc(adapter, ct.byref(info)) >= 0 and not info.flags & 2 and _supports_render(info.luid):
                    yield dict(id=index, name=info.name, vram=info.vram, luid=info.luid)
            finally:
                _method(adapter, 2)(adapter)
    finally:
        _method(factory, 2)(factory)


_DEVICES_CACHE: tuple[float, list[dict]] | None = None
_DEVICES_TTL = 30.0


def devices(refresh: bool = False):
    global _DEVICES_CACHE
    if os.name != 'nt':
        return []
    now = time.monotonic()
    if not refresh and _DEVICES_CACHE and now - _DEVICES_CACHE[0] < _DEVICES_TTL:
        return [dict(item) for item in _DEVICES_CACHE[1]]
    result: list[dict] = []
    try:
        import onnxruntime as ort
        if 'DmlExecutionProvider' in ort.get_available_providers():
            result = sorted(_adapters(), key=lambda entry: -entry['vram'])
    except (ImportError, OSError):
        pass
    _DEVICES_CACHE = (now, result)
    return [dict(item) for item in result]


def select_device(device_id):
    available = devices()
    if not available:
        raise RuntimeError('视频抠像需要 DirectML 和支持 DirectX 12 的显卡，请检查显卡驱动和本地 AI 运行库')
    if device_id == 'auto':
        return available[0]
    for device in available:
        if str(device['id']) == str(device_id):
            return device
    raise ValueError('选定的显卡不可用，请在 AI 设置中重新选择视频抠像显卡')


class CounterValue(ct.Structure):
    _fields_ = [('status', wintypes.DWORD), ('value', ct.c_double)]


class CounterItem(ct.Structure):
    _fields_ = [('name', wintypes.LPWSTR), ('sample', CounterValue)]


def _engine_usage(pdh, counter, prefix):
    size = wintypes.DWORD()
    count = wintypes.DWORD()
    args = counter, 0x200, ct.byref(size), ct.byref(count)  # PDH_FMT_DOUBLE
    pdh.PdhGetFormattedCounterArrayW(*args, None)
    if not size.value:
        return None
    buffer = ct.create_string_buffer(size.value)
    if pdh.PdhGetFormattedCounterArrayW(*args, buffer) != 0:
        return None
    items = ct.cast(buffer, ct.POINTER(CounterItem))[:count.value]
    # As in Task Manager, use the busiest engine, not the sum of parallel engines.
    return max((item.sample.value for item in items
                if item.sample.status in (0, 1) and item.name.startswith(prefix)), default=None)


@contextmanager
def gpu_usage(luid):
    query = ct.c_void_p()
    counter = ct.c_void_p()
    prefix = f'pid_{os.getpid()}_luid_0x{luid >> 32:08x}_0x{luid & 0xffffffff:08x}_'
    try:
        pdh = ct.WinDLL('pdh')
        enabled = (
            pdh.PdhOpenQueryW(None, 0, ct.byref(query)) == 0
            and pdh.PdhAddEnglishCounterW(query, r'\GPU Engine(*)\Utilization Percentage', 0, ct.byref(counter)) == 0
            and pdh.PdhCollectQueryData(query) == 0
        )
    except (AttributeError, OSError):
        enabled = False
    last = time.monotonic()
    label = 'GPU 采样中' if enabled else 'GPU 占用不可用'

    def sample():
        nonlocal last, label
        now = time.monotonic()
        if enabled and now - last >= 0.35:
            last = now
            usage = None
            if pdh.PdhCollectQueryData(query) == 0:
                usage = _engine_usage(pdh, counter, prefix)
            label = 'GPU 占用不可用' if usage is None else f'推理进程 GPU {usage:.0f}%'
        return label

    try:
        yield sample
    finally:
        if query.value:
            pdh.PdhCloseQuery(query)


def input_size(width, height):
    # Limit upscaling of wide shots. Excessive detail can split a face into
    # separate foreground and background regions in MODNet.
    scale = min(512 / min(width, height), 768 / max(width, height))
    return tuple(max(1, round(edge * scale / 32)) * 32 for edge in (width, height))


def create_session(folder, device, size):
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.enable_mem_pattern = False
    options.enable_cpu_mem_arena = False
    options.add_session_config_entry('session.disable_cpu_ep_fallback', '1')
    for key, value in zip(('batch_size', 'width', 'height'), (1, *size)):
        options.add_free_dimension_override_by_name(key, value)
    try:
        session = ort.InferenceSession(
            str(folder / 'onnx/model.onnx'), options,
            providers=[('DmlExecutionProvider', {'device_id': device['id']})],
        )
        session.disable_fallback()
        if session.get_providers()[0] != 'DmlExecutionProvider':
            raise RuntimeError('DirectML 未激活')
        return session
    except Exception as error:
        raise RuntimeError(f"无法在 {device['name']} 上启动 DirectML，请更新驱动或换用其他显卡。{error}") from error


def _stop_on_cancel(proc, cancelled, done):
    # The worker can be blocked inside a synchronous pipe read/write or flush.
    while not done.wait(0.1):
        if cancelled.is_set():
            if proc.poll() is None:
                proc.kill()
            return


@contextmanager
def _ffmpeg(job, binary, args, directory, **pipes):
    job.check()
    cancelled = getattr(job, 'cancel', None)
    # File-backed diagnostics prevent a full stderr pipe blocking either transcode stage.
    with tempfile.TemporaryFile(dir=directory) as errors:
        proc = subprocess.Popen(
            [binary, '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', *args],
            stderr=errors, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0), **pipes,
        )
        done = Event()
        watcher = Thread(target=_stop_on_cancel, args=(proc, cancelled, done), daemon=True)
        try:
            if isinstance(cancelled, Event):
                watcher.start()
            try:
                yield proc
                if proc.stdin:
                    proc.stdin.close()
                proc.wait(timeout=30)
            except BrokenPipeError:
                proc.wait(timeout=5)
                if not proc.returncode:
                    raise
            if proc.returncode:
                errors.seek(max(0, errors.tell() - 1000))
                raise RuntimeError(errors.read().decode('utf8', 'replace') or '视频编解码失败')
        finally:
            done.set()
            if watcher.ident is not None:
                watcher.join()
            if proc.poll() is None:
                proc.kill()
            proc.wait()
            if proc.stdout:
                proc.stdout.close()
            if proc.stdin and not proc.stdin.closed:
                try:
                    proc.stdin.close()
                except BrokenPipeError:
                    pass
            job.check()


def _read_frame(stream):
    magic = stream.readline(16)
    if not magic:
        return None
    if magic.strip() == b'P7':
        # FFmpeg's RGBA PAM header is fixed. Bound all reads before allocating.
        header = dict(stream.readline(64).split() for _ in range(5))
        if (stream.readline(16).strip() != b'ENDHDR' or header.get(b'DEPTH') != b'4'
                or header.get(b'MAXVAL') != b'255' or header.get(b'TUPLTYPE') != b'RGB_ALPHA'):
            raise ValueError('无效的透明视频帧')
        width, height = int(header.get(b'WIDTH', 0)), int(header.get(b'HEIGHT', 0))
        mode = 'RGBA'
    elif magic.strip() == b'P6':
        width, height = map(int, stream.readline(64).split())
        if stream.readline(16).strip() != b'255':
            raise ValueError('无效的视频帧')
        mode = 'RGB'
    else:
        raise ValueError('无效的视频帧')
    if not (0 < width <= 1280 and 0 < height <= 1280):
        raise ValueError('无法读取视频帧尺寸')
    return Image.frombytes(mode, (width, height), stream.read(width * height * len(mode)))


def _contour_support(mask, *, temporal=False):
    # Allow a second opinion only inside a notch or close to the silhouette.
    # Matching colours in an earlier frame give extra evidence for filling
    # larger holes. Keep the mirror pass stricter to avoid picking up walls.
    radius = max(2, round(min(mask.shape) * (0.08 if temporal else 0.055)))
    alpha = Image.fromarray((np.clip(mask, 0, 1) * 255).astype(np.uint8))
    local = np.asarray(alpha.filter(ImageFilter.BoxBlur(radius)), dtype=np.float32)
    threshold = 0.18 if temporal else 0.35
    return np.clip((local / 255 - threshold) * 7, 0, 1)


def _portrait_mask(job, session, input_name, tensor):
    mask = session.run(None, {input_name: tensor})[0][0, 0]
    mass = float(mask.sum())
    sparse = mass <= mask.size * 0.1
    if mass == 0 or mass >= mask.size * 0.98 or min(mask.shape) < 32:
        return mask
    if sparse and mask[:mask.shape[0] * 2 // 3].sum() > mass * 0.02:
        return mask
    job.check()
    mirrored = np.ascontiguousarray(tensor[:, :, :, ::-1])
    reverse = session.run(None, {input_name: mirrored})[0][0, 0][:, ::-1]
    if not sparse:
        # A mirror pass recovers missed edges but can also include large
        # patches of background, e.g. a wall adjoining the side of a head.
        return np.maximum(mask, reverse * _contour_support(mask))
    common = np.minimum(mask, reverse)
    agreement = common.sum() / np.maximum(mask, reverse).sum()
    # Suppress thin, inconsistent border fragments. A subject entering
    # from below can be very small but consistent in both passes.
    if agreement < 0.3 and common[:int(mask.shape[0] * 0.85)].max(initial=0) < 0.5:
        return np.zeros_like(mask)
    return common


def _repair_dropout(mask, rgb, history):
    # Use only original predictions, never the repair itself as evidence.
    # A low-contrast object moving away must disappear after at most two frames.
    if not history or mask.max() < 0.5:
        return mask
    support = None
    result = mask
    for old_mask, old_rgb in history:
        y, x = np.nonzero((old_mask > 0.85) & (mask < 0.5))
        if not y.size:
            continue
        delta = np.max(np.abs(np.subtract(rgb[y, x], old_rgb[y, x], dtype=np.float32)), axis=1)
        if support is None:
            support = _contour_support(mask, temporal=True)
            result = mask.copy()
        confidence = np.clip((14 - delta) / 8, 0, 1) * support[y, x]
        result[y, x] = np.maximum(result[y, x], old_mask[y, x] * confidence)
    return result


@dataclass(frozen=True)
class _Refinement:
    edge_shift: float = 0
    feather: float = 0
    despill: float = 0
    stability: float = 0


def _refinement(values):
    if not isinstance(values, dict) or values.keys() - {'edgeShift', 'feather', 'despill', 'stability'}:
        raise ValueError('动态抠像细修参数无效')

    def number(key, low, high):
        value = values.get(key, 0)
        if type(value) not in (int, float) or not low <= value <= high:
            raise ValueError(f'动态抠像细修参数 {key} 无效')
        return value

    return _Refinement(number('edgeShift', -8, 8), number('feather', 0, 8),
                       number('despill', 0, 100), number('stability', 0, 100))


def _stabilize(prediction, rgb, history, previous_mask, strength):
    # Only model-resolution predictions enter history. An empty frame also
    # breaks the two-frame repair chain, even if the background did not move.
    if prediction.max() < 1 / 255:
        history.clear()
        return prediction
    mask = prediction
    if history:
        previous_rgb = history[-1][1]
        change = np.subtract(rgb[::8, ::8], previous_rgb[::8, ::8], dtype=np.int16)
        if np.mean(np.abs(change)) > 46:
            history.clear()
        else:
            mask = _repair_dropout(prediction, rgb, history)
            delta = previous_mask - mask
            distance = np.abs(delta)
            weight = 0.22 * np.maximum(0, 1 - 4 * distance)
            if strength:
                # Reject local motion even when most of the shot is static.
                change = np.abs(np.subtract(rgb, previous_rgb, dtype=np.int16)).max(axis=2)
                still = np.clip((18 - change.astype(np.float32)) / 12, 0, 1)
                weight += (strength / 200) * np.maximum(0, 1 - 2 * distance)
                weight *= still
                weight[(mask <= 0) | (mask >= 1)] = 0
            mask = mask + weight * delta
    if len(history) == 2:
        history.pop(0)
    history.append((prediction, rgb))
    return mask


def _shift_edge(alpha, shift):
    if not shift:
        return alpha
    combine = np.maximum if shift > 0 else np.minimum
    radius = abs(shift)
    pixels = np.asarray(alpha)
    # Alternate cross and square neighbourhoods for rounded corners. Only
    # byte planes are needed, independent of the requested radius.
    for step in range(math.ceil(radius)):
        previous = pixels
        pixels = previous.copy()
        combine(pixels[1:], previous[:-1], out=pixels[1:])
        combine(pixels[:-1], previous[1:], out=pixels[:-1])
        rows = pixels.copy() if step % 2 else previous
        combine(pixels[:, 1:], rows[:, :-1], out=pixels[:, 1:])
        combine(pixels[:, :-1], rows[:, 1:], out=pixels[:, :-1])
    shifted = Image.fromarray(pixels)
    if radius % 1:
        return Image.blend(Image.fromarray(previous), shifted, radius % 1)
    return shifted


def _despill(image, original, alpha, options):
    # Blur premultiplied foreground samples, then unpremultiply. Fade out
    # the correction where there is little support or very little opacity.
    core = original.point(lambda a: max(0, (a - 192) / 63) ** 2 * 255)
    image.putalpha(core)
    radius = 3 + max(0, options.edge_shift) + 2 * options.feather
    colour = image.convert('RGBa').filter(ImageFilter.BoxBlur(radius)).convert('RGBA')
    confidence = colour.getchannel('A').point(lambda a: min(255, 4 * a) * options.despill / 100)
    edge = original.point(lambda a: min(255, 2 * (255 - a)))
    edge = ImageChops.multiply(edge, alpha.point(lambda a: min(255, 16 * a)))
    image.paste(colour, mask=ImageChops.multiply(edge, confidence))


def _refine_edges(job, image, alpha, options, source_alpha=None):
    if source_alpha is not None:
        alpha = ImageChops.darker(alpha, source_alpha)
    if options.edge_shift or options.feather or options.despill:
        low, high = alpha.getextrema()
        if low == high:
            image.putalpha(alpha)
            return
        original = alpha
        alpha = _shift_edge(alpha, options.edge_shift)
        if options.feather:
            alpha = alpha.filter(ImageFilter.GaussianBlur(options.feather))
        if source_alpha is not None:
            alpha = ImageChops.darker(alpha, source_alpha)
        job.check()
        if options.despill and high > 192 and alpha.getbbox() is not None:
            _despill(image, original, alpha, options)
    image.putalpha(alpha)


def _check_space(directory, size, frames):
    # ProRes 4444 with alpha is variable bitrate. Reserve space for the MOV,
    # its preview proxy and final container metadata on the project volume.
    width, height = size
    required = width * height * frames + 32 * 1024 ** 2
    free = shutil.disk_usage(directory).free
    if free < required:
        raise ValueError(f'工程盘空间不足，动态抠像预计需要 {math.ceil(required / 1024 ** 2)} MiB，'
                         f'可用 {free // 1024 ** 2} MiB，请缩短选区或释放空间')


def _encode(job, source, sink, image, session, size, total, label, usage, directory=None, refinement=_Refinement()):
    input_name = session.get_inputs()[0].name
    output_size = image.size
    tensor = np.empty((1, 3, size[1], size[0]), dtype=np.float32)
    previous_mask = None
    history = []
    count = 0
    while image is not None:
        if count >= total:
            raise ValueError('动态抠像帧数超出选区')
        if image.size != output_size:
            raise ValueError('动态抠像选区内视频帧尺寸发生变化')
        if directory and count and count % 120 == 0:
            _check_space(directory, image.size, min(120, total - count))
        job.report(0.25 + 0.7 * min(count / total, 1), f'{label} · {usage()} · 动态抠像 {count + 1}/{total}')
        source_alpha = image.getchannel('A') if image.mode == 'RGBA' else None
        if source_alpha is not None and source_alpha.getextrema()[0] == 255:
            source_alpha = None
        if source_alpha is not None and source_alpha.getbbox() is None:
            history.clear()
            previous_mask = None
        else:
            resized = image.resize(size, Image.Resampling.BILINEAR)
            rgb = np.asarray(resized.convert('RGB'))
            if source_alpha is not None:
                # A same-size resize keeps hidden RGB, which could otherwise
                # influence MODNet and the motion estimate on adjacent edges.
                hidden = np.asarray(resized.getchannel('A')) == 0
                rgb = np.where(hidden[:, :, None], 0, rgb)
            tensor[0] = rgb.transpose(2, 0, 1)
            tensor /= 127.5
            tensor -= 1
            prediction = _portrait_mask(job, session, input_name, tensor)
            job.check()
            if source_alpha is not None:
                prediction = np.where(hidden, 0, prediction)
            previous_mask = _stabilize(prediction, rgb, history, previous_mask, refinement.stability)
            alpha = Image.fromarray((np.clip(previous_mask, 0, 1) * 255).astype('uint8'))
            _refine_edges(job, image, alpha.resize(image.size, Image.Resampling.BILINEAR), refinement, source_alpha)
        job.check()
        sink.write(image.tobytes())
        count += 1
        job.check()
        image = _read_frame(source)
    job.report(0.96, '封装透明背景 ProRes 4444 视频')
    return count


def video_matting(job, payload):
    source = Path(payload['path']).resolve(strict=True)
    target = Path(payload['output']).resolve()
    if not target.is_relative_to((ROOT / 'projects').resolve()) or target.suffix != '.mov' or target == source:
        raise ValueError('动态抠像输出路径无效')
    params = json.loads(payload.get('text') or '{}')
    if not isinstance(params, dict):
        raise ValueError('动态抠像参数无效')
    refinement = _refinement(params.get('refinement', {}))
    start = float(params.get('startSec', 0))
    duration = float(params.get('durationSec', 5))
    fps = float(params.get('fps', 24))
    if not all(map(math.isfinite, (start, duration, fps))) or start < 0 or duration <= 0 or not 1 <= fps <= 60:
        raise ValueError('动态抠像区间或帧率无效')
    total = max(1, int(fps * duration + 0.5))
    job.check()
    device = select_device(params.get('device', 'auto'))
    label = f"DirectML · {device['name']}"
    pool.unload()
    folder = prepare('modnet', lambda p, s: job.report(p * 0.2, s), job.check)
    binary = payload.get('ffmpeg') or 'ffmpeg'
    target.parent.mkdir(parents=True, exist_ok=True)
    # Keep the staging path shorter than the generated MOV, even in deep Windows profiles.
    temporary = target.with_name(f'.{uuid.uuid4().hex}.tmp.mov')
    # Native VP8/VP9 decoders discard the WebM alpha plane. Constrain the
    # libvpx override to tagged streams so ordinary clips use the old decoder.
    decoder_name = {'vp8': 'libvpx', 'vp9': 'libvpx-vp9'}.get(params.get('webmCodec'))
    decoder_args = ['-c:v:m:alpha_mode:1', decoder_name] if decoder_name else []
    decode = [
        '-ss', f'{start:.6f}', '-t', f'{duration:.6f}', '-threads:v', '4', *decoder_args,
        '-protocol_whitelist', 'file', '-i', str(source), '-map', '0:V:0', '-an', '-filter_threads', '4',
        '-vf', f'fps={fps:.3f}:start_time=0:eof_action=pass,'
               'scale=min(1280\\,iw):min(1280\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
        '-frames:v', str(total),
        '-f', 'image2pipe', '-c:v', 'pam', '-threads:v', '4', '-pix_fmt', 'rgba', 'pipe:1',
    ]
    try:
        job.report(0.21, '启动 ' + label)
        with _ffmpeg(job, binary, decode, target.parent, stdout=subprocess.PIPE) as decoder:
            first = _read_frame(decoder.stdout)
            job.check()
            if first is None:
                raise ValueError('未能提取视频帧')
            _check_space(target.parent, first.size, total)
            size = input_size(*first.size)
            session = create_session(folder, device, size)
            encode = [
                '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', f'{first.width}x{first.height}',
                '-r', f'{fps:.3f}', '-i', 'pipe:0', '-c:v', 'prores_ks', '-profile:v', '4',
                '-threads:v', '4', '-filter_threads', '4', '-pix_fmt', 'yuva444p10le', str(temporary),
            ]
            with gpu_usage(device['luid']) as usage, _ffmpeg(job, binary, encode, target.parent, stdin=subprocess.PIPE) as encoder:
                frames = _encode(job, decoder.stdout, encoder.stdin, first, session, size, total, label, usage,
                                 target.parent, refinement)
        job.check()
        if frames != total:
            raise ValueError(f'视频提前结束，只读取了 {frames}/{total} 帧，请检查源素材和抠像选区')
        temporary.replace(target)
        return dict(output=str(target), device=label, frames=frames)
    finally:
        temporary.unlink(missing_ok=True)
