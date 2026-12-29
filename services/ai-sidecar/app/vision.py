import json
import subprocess
import tempfile
from collections.abc import Iterable
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage
from .models import ROOT
from .matting import video_matting

SECOND = 120000


def _run_ffmpeg(ffmpeg_path: str, args: list[str], check_fn):
    check_fn()
    proc = subprocess.Popen(
        [ffmpeg_path, '-nostdin', '-hide_banner', '-nostats', '-y', *args],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    try:
        while True:
            check_fn()
            try:
                _, stderr = proc.communicate(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                continue
    except Exception:
        proc.kill()
        proc.communicate()
        raise
    if proc.returncode != 0:
        raise RuntimeError(stderr.decode('utf8', 'replace')[-1000:] or f'ffmpeg failed ({proc.returncode})')


def _extract_frames(ffmpeg_path: str, video_path: Path, out_dir: Path, start_sec: float, dur_sec: float, fps: float, width: int, check_fn) -> list[Path]:
    args = [
        '-v', 'error',
        '-ss', f'{max(0.0, start_sec):.6f}',
        '-t', f'{dur_sec:.6f}',
        '-i', str(video_path),
        '-vf', f'fps={fps:.8f}:start_time=0:round=up:eof_action=pass,scale={width}:-2:flags=bilinear',
        '-q:v', '4',
        str(out_dir / 'frame_%05d.jpg'),
    ]
    _run_ffmpeg(ffmpeg_path, args, check_fn)
    return sorted(out_dir.glob('frame_*.jpg'))


def _salience_center_x(rgb: np.ndarray, prev_gray: np.ndarray | None) -> tuple[float, np.ndarray]:
    """Compute dominant subject horizontal center in [0, 1] using gradient, skin tone, and motion cues."""
    arr = rgb.astype(np.float32) / 255.0
    gray = 0.299 * arr[:, :, 0] + 0.587 * arr[:, :, 1] + 0.114 * arr[:, :, 2]

    # 1. Edge / detail energy (Sobel magnitude)
    gx = ndimage.sobel(gray, axis=1)
    gy = ndimage.sobel(gray, axis=0)
    edges = np.hypot(gx, gy)

    # 2. Skin-tone / portrait prior (YCbCr skin range — lightweight & lighting tolerant)
    r, g, b = arr[:, :, 0], arr[:, :, 1], arr[:, :, 2]
    cb = 0.5 - 0.168736 * r - 0.331264 * g + 0.5 * b
    cr = 0.5 + 0.5 * r - 0.418688 * g - 0.081312 * b
    skin = ((cb >= 0.30) & (cb <= 0.49) & (cr >= 0.52) & (cr <= 0.68) & (gray > 0.18)).astype(np.float32)
    skin = ndimage.gaussian_filter(skin, sigma=4)

    # 3. Motion energy when previous frame exists
    motion = np.abs(gray - prev_gray) if prev_gray is not None and prev_gray.shape == gray.shape else np.zeros_like(gray)
    motion = ndimage.gaussian_filter(motion, sigma=3)

    # Mild vertical portrait weight (people/subjects usually sit in upper-middle 15%..80%)
    h, w = gray.shape
    vy = np.exp(-0.5 * ((np.linspace(0, 1, h) - 0.44) / 0.32) ** 2)[:, None]
    score = (edges * 0.45 + skin * 1.4 + motion * 1.2) * vy
    col_energy = score.sum(axis=0)
    total = float(col_energy.sum())
    if total < 1e-5:
        return 0.5, gray
    xs = np.linspace(0.0, 1.0, w, dtype=np.float32)
    cx = float((col_energy * xs).sum() / total)
    return max(0.08, min(0.92, cx)), gray


def _pan_keys(offsets: np.ndarray, cuts: list[int]) -> list[int]:
    """Keep jump boundaries first, then refine the largest visible interpolation errors."""
    anchors = {0, len(offsets) - 1}
    for cut in sorted(cuts, key=lambda i: abs(offsets[i] - offsets[i - 1]), reverse=True):
        if len(anchors) == 128:
            break
        pair = {cut - 1, cut}
        if len(anchors | pair) <= 128:
            anchors.update(pair)
    while len(anchors) < 64:
        selected = sorted(anchors)
        worst, candidate = 0.02, None
        for left, right in zip(selected, selected[1:]):
            if right <= left + 1:
                continue
            line = np.linspace(offsets[left], offsets[right], right - left + 1)
            error = np.abs(offsets[left:right + 1] - line)
            peak = int(error.argmax())
            if error[peak] > worst:
                worst, candidate = error[peak], left + peak
        if candidate is None:
            break
        anchors.add(candidate)
    return sorted(anchors)


def compute_reframe_trajectory(frames_rgb: Iterable[np.ndarray], src_aspect: float, dst_aspect: float,
                               sample_fps: float, duration_ticks: int) -> list[dict]:
    vertical = src_aspect < dst_aspect
    scale = min(4.0, max(src_aspect / dst_aspect, dst_aspect / src_aspect))
    positions, cuts = [], []
    previous = last_frame = None
    for i, frame in enumerate(frames_rgb):
        if round(i * SECOND / sample_fps) >= duration_ticks:
            break
        rgb = frame.transpose(1, 0, 2) if vertical else frame
        # Ignore motion across hard cuts. A moving foreground alone rarely changes most pixels.
        if last_frame is not None and np.mean(np.abs(rgb.astype(np.int16) - last_frame)) > 46:
            cuts.append(i)
            previous = None
        center, previous = _salience_center_x(rgb, previous)
        positions.append((0.5 - center) * scale)
        last_frame = rgb
    if not positions:
        return []

    limit = (scale - 1) / 2
    offsets = np.clip(positions, -limit, limit)
    for start, end in zip([0, *cuts], [*cuts, len(offsets)]):
        shot = offsets[start:end]
        # Keep a fixed crop for small movements and use future samples only within this shot.
        if np.ptp(shot) <= 0.12:
            shot[:] = np.median(shot)
        else:
            shot[:] = ndimage.gaussian_filter1d(shot, sigma=min(1.5, sample_fps * 0.25), mode='nearest')
    selected = _pan_keys(offsets, cuts)
    jumps = {cut - 1 for cut in cuts if cut in selected}
    keys = []
    for i in selected:
        pose = dict(x=0.0, y=0.0, scale=round(scale, 5), rotation=0.0, opacity=1.0)
        pose['y' if vertical else 'x'] = round(float(offsets[i]), 5)
        keys.append(dict(at=round(i * SECOND / sample_fps), pose=pose, easing='hold' if i in jumps else 'linear'))
    return keys


def auto_reframe(job, payload):
    video_path = Path(payload['path']).resolve(strict=True)
    ffmpeg_path = payload.get('ffmpeg') or 'ffmpeg'
    params = json.loads(payload.get('text') or '{}')
    start_sec = float(params.get('startSec', 0.0))
    dur_sec = float(params.get('durationSec', 5.0))
    if dur_sec <= 0:
        raise ValueError('请选择有效的转比例区间')
    src_w = max(1, int(params.get('srcWidth', 1920)))
    src_h = max(1, int(params.get('srcHeight', 1080)))
    dst_w = max(1, int(params.get('dstWidth', 1080)))
    dst_h = max(1, int(params.get('dstHeight', 1920)))
    sample_fps = min(4.0, 1800 / dur_sec)

    job.report(0.1, '抽取画面分析主体位置')
    with tempfile.TemporaryDirectory(prefix='lumia-reframe-') as tmp:
        width = max(16, round(256 * min(1, src_w / src_h)))
        files = _extract_frames(ffmpeg_path, video_path, Path(tmp), start_sec, dur_sec, sample_fps, width, job.check)
        if not files:
            raise ValueError('未能从视频中读取画面帧')
        def frames():
            for idx, fp in enumerate(files):
                job.report(0.2 + 0.6 * idx / len(files), f'分析主体显著区 {idx + 1}/{len(files)}')
                with Image.open(fp) as im:
                    yield np.array(im.convert('RGB'))
        kfs = compute_reframe_trajectory(frames(), src_w / src_h, dst_w / dst_h, sample_fps, round(dur_sec * SECOND))
    return {'keyframes': kfs}


def _smooth_len(n: int) -> int:
    """Return smallest 2^a * 3^b * 5^c >= n for fast NumPy pocketfft."""
    if n <= 8:
        return n
    best = 1 << (n - 1).bit_length()
    p5 = 1
    while p5 < best:
        p35 = p5
        while p35 < best:
            v = p35
            while v < n:
                v <<= 1
            if v < best:
                best = v
            p35 *= 3
        p5 *= 5
    return best


def _ncc_score_map(region: np.ndarray, t_zero: np.ndarray, t_norm: float) -> np.ndarray:
    """Compute exact zero-mean normalized cross-correlation for all valid (dy, dx) positions."""
    th, tw = t_zero.shape
    h, w = region.shape
    ry, rx = h - th + 1, w - tw + 1
    n = float(th * tw)

    # 2D integral images in float64 give exact local sums and sums of squares in O(H*W).
    ii = np.zeros((h + 1, w + 1), dtype=np.float64)
    ii2 = np.zeros((h + 1, w + 1), dtype=np.float64)
    ii[1:, 1:] = region
    np.square(ii[1:, 1:], out=ii2[1:, 1:])
    np.cumsum(ii, axis=0, out=ii)
    np.cumsum(ii, axis=1, out=ii)
    np.cumsum(ii2, axis=0, out=ii2)
    np.cumsum(ii2, axis=1, out=ii2)

    sum_c = ii[th:, tw:] - ii[:-th, tw:] - ii[th:, :-tw] + ii[:-th, :-tw]
    sum_c2 = ii2[th:, tw:] - ii2[:-th, tw:] - ii2[th:, :-tw] + ii2[:-th, :-tw]
    var_sum = np.maximum(0.0, sum_c2 - (sum_c * sum_c) / n)
    denom = np.sqrt(var_sum) * t_norm

    # Since sum(t_zero) == 0, sum((C - mean(C)) * t_zero) == sum(C * t_zero) computed via FFT.
    fh = _smooth_len(h)
    fw = _smooth_len(w)
    dot_full = np.fft.irfft2(
        np.fft.rfft2(region, s=(fh, fw)) * np.fft.rfft2(t_zero[::-1, ::-1], s=(fh, fw)),
        s=(fh, fw),
    )
    dot = dot_full[th - 1 : th - 1 + ry, tw - 1 : tw - 1 + rx]
    return np.where(denom > 1e-5, dot / np.where(denom > 1e-5, denom, 1.0), -1.0)


def track_template_frames(frames_gray: list[np.ndarray], box: dict, sample_fps: float, duration_ticks: int) -> list[dict]:
    """Track a normalized box {x, y, w, h} across grayscale frames using zero-mean NCC."""
    if not frames_gray:
        return []
    h, w = frames_gray[0].shape
    bw = max(12, min(w // 2, round(float(box.get('w', 0.16)) * w)))
    bh = max(12, min(h // 2, round(float(box.get('h', 0.16)) * h)))
    cx = max(bw // 2, min(w - bw // 2 - 1, round((float(box.get('x', 0.42)) + float(box.get('w', 0.16)) / 2) * w)))
    cy = max(bh // 2, min(h - bh // 2 - 1, round((float(box.get('y', 0.42)) + float(box.get('h', 0.16)) / 2) * h)))

    def crop_patch(img, x0, y0):
        x1, y1 = max(0, x0 - bw // 2), max(0, y0 - bh // 2)
        x2, y2 = min(w, x1 + bw), min(h, y1 + bh)
        patch = img[y1:y2, x1:x2].astype(np.float32)
        return patch

    template = crop_patch(frames_gray[0], cx, cy)
    th, tw = template.shape
    t_zero = template - template.mean()
    t_norm = float(np.linalg.norm(t_zero)) + 1e-6

    xs, ys = [cx / w], [cy / h]
    search_r = max(18, min(56, max(bw, bh)))
    cur_x, cur_y = cx, cy

    for img in frames_gray[1:]:
        sx1 = max(0, cur_x - tw // 2 - search_r)
        sy1 = max(0, cur_y - th // 2 - search_r)
        sx2 = min(w, cur_x + tw // 2 + search_r + 1)
        sy2 = min(h, cur_y + th // 2 + search_r + 1)
        region = img[sy1:sy2, sx1:sx2].astype(np.float32)
        if region.shape[0] < th or region.shape[1] < tw:
            xs.append(cur_x / w)
            ys.append(cur_y / h)
            continue

        scores = _ncc_score_map(region, t_zero, t_norm)
        ry, rx = scores.shape
        # Preserve exact coarse stride-2 + local ±2 pixel refinement and row-major tie-breaking.
        coarse = scores[::2, ::2]
        c_idx = int(np.argmax(coarse))
        c_cols = coarse.shape[1]
        best_dy = (c_idx // c_cols) * 2
        best_dx = (c_idx % c_cols) * 2
        best_score = float(coarse.flat[c_idx])

        fy1, fy2 = max(0, best_dy - 2), min(ry, best_dy + 3)
        fx1, fx2 = max(0, best_dx - 2), min(rx, best_dx + 3)
        fine = scores[fy1:fy2, fx1:fx2]
        f_idx = int(np.argmax(fine))
        f_score = float(fine.flat[f_idx])
        if f_score > best_score:
            f_cols = fine.shape[1]
            best_score = f_score
            best_dy = fy1 + (f_idx // f_cols)
            best_dx = fx1 + (f_idx % f_cols)

        if best_score > 0.35:
            cur_x = sx1 + best_dx + tw // 2
            cur_y = sy1 + best_dy + th // 2
            # Gentle template adaptation to handle slight scale/lighting drift
            matched = region[best_dy : best_dy + th, best_dx : best_dx + tw]
            template = template * 0.88 + matched * 0.12
            t_zero = template - template.mean()
            t_norm = float(np.linalg.norm(t_zero)) + 1e-6

        xs.append(cur_x / w)
        ys.append(cur_y / h)

    arr_x = ndimage.gaussian_filter1d(np.array(xs, dtype=np.float32), sigma=1.1, mode='nearest') if len(xs) >= 3 else np.array(xs)
    arr_y = ndimage.gaussian_filter1d(np.array(ys, dtype=np.float32), sigma=1.1, mode='nearest') if len(ys) >= 3 else np.array(ys)

    step_ticks = max(1, round(SECOND / sample_fps))
    keyframes = []
    for i in range(len(arr_x)):
        at = i * step_ticks
        if at >= duration_ticks:
            break
        nx = round(float(np.clip(arr_x[i] - 0.5, -0.95, 0.95)), 4)
        ny = round(float(np.clip(arr_y[i] - 0.5, -0.95, 0.95)), 4)
        if keyframes and i < len(arr_x) - 1:
            if abs(nx - keyframes[-1]['pose']['x']) < 0.008 and abs(ny - keyframes[-1]['pose']['y']) < 0.008:
                continue
        keyframes.append(
            dict(
                at=int(at),
                pose=dict(x=nx, y=ny, scale=1.0, rotation=0.0, opacity=1.0),
                easing='linear',
            )
        )
    if len(keyframes) > 96:
        indices = np.linspace(0, len(keyframes) - 1, 96, dtype=int)
        keyframes = [keyframes[i] for i in indices]
    return keyframes


def track_object(job, payload):
    video_path = Path(payload['path']).resolve(strict=True)
    ffmpeg_path = payload.get('ffmpeg') or 'ffmpeg'
    params = json.loads(payload.get('text') or '{}')
    start_sec = float(params.get('startSec', 0.0))
    dur_sec = min(30.0, float(params.get('durationSec', 5.0)))
    if dur_sec <= 0:
        raise ValueError('请选择有效的追踪区间')
    box = params.get('box') or {'x': 0.4, 'y': 0.4, 'w': 0.2, 'h': 0.2}
    sample_fps = 5.0

    job.report(0.1, '抽取追踪分析帧')
    with tempfile.TemporaryDirectory(prefix='lumia-track-') as tmp:
        files = _extract_frames(ffmpeg_path, video_path, Path(tmp), start_sec, dur_sec, sample_fps, 240, job.check)
        if not files:
            raise ValueError('未能从视频中抽取帧')
        frames = []
        for idx, fp in enumerate(files):
            job.report(0.15 + 0.45 * (idx / max(1, len(files))), f'读取帧 {idx + 1}/{len(files)}')
            with Image.open(fp) as im:
                frames.append(np.array(im.convert('L'), dtype=np.float32) / 255.0)
    job.report(0.7, '计算目标运动轨迹')
    kfs = track_template_frames(frames, box, sample_fps, round(dur_sec * SECOND))
    return {'keyframes': kfs}


def inpaint_array(rgb: np.ndarray, mask_bool: np.ndarray, iterations: int = 45) -> np.ndarray:
    """Multi-scale harmonic diffusion inpainting for clean watermark/blemish removal without heavy dependencies."""
    out = rgb.astype(np.float32).copy()
    if not np.any(mask_bool):
        return rgb.copy()
    # Initialize masked pixels with local blurred boundary average for faster convergence
    known = (~mask_bool).astype(np.float32)
    for c in range(3):
        ch = out[:, :, c]
        denom = ndimage.gaussian_filter(known, sigma=6.0) + 1e-5
        filled = ndimage.gaussian_filter(ch * known, sigma=6.0) / denom
        ch[mask_bool] = filled[mask_bool]
        # Iterative harmonic smoothing inside the mask
        kernel = np.array([[0.05, 0.2, 0.05], [0.2, 0.0, 0.2], [0.05, 0.2, 0.05]], dtype=np.float32)
        for _ in range(iterations):
            smoothed = ndimage.convolve(ch, kernel, mode='nearest')
            ch[mask_bool] = smoothed[mask_bool]
        out[:, :, c] = ch
    return np.clip(out, 0, 255).astype(np.uint8)


def inpaint_frame(job, payload):
    src = Path(payload['path']).resolve(strict=True)
    dst = Path(payload['output']).resolve()
    root = (ROOT / 'projects').resolve()
    if not dst.is_relative_to(root) or dst.suffix != '.png':
        raise ValueError('修复输出路径无效')
    params = json.loads(payload.get('text') or '{}')
    box = params.get('box') or {'x': 0.78, 'y': 0.04, 'w': 0.18, 'h': 0.08}
    job.report(0.2, '读取图像并构建修复掩码')
    with Image.open(src) as im:
        rgb = np.array(im.convert('RGB'))
    h, w, _ = rgb.shape
    mask = np.zeros((h, w), dtype=bool)
    x1 = max(0, int(float(box['x']) * w))
    y1 = max(0, int(float(box['y']) * h))
    x2 = min(w, max(x1 + 2, int((float(box['x']) + float(box['w'])) * w)))
    y2 = min(h, max(y1 + 2, int((float(box['y']) + float(box['h'])) * h)))
    mask[y1:y2, x1:x2] = True
    job.report(0.5, '谐波扩散修复消除区域')
    repaired = inpaint_array(rgb, mask, iterations=60)
    dst.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(repaired).save(dst, format='PNG')
    return {'output': str(dst)}


def dispatch_vision(job, payload):
    kind = payload['type']
    if kind == 'auto-reframe':
        return auto_reframe(job, payload)
    if kind == 'track-object':
        return track_object(job, payload)
    if kind == 'video-matting':
        return video_matting(job, payload)
    if kind == 'inpaint-frame':
        return inpaint_frame(job, payload)
    raise ValueError('不支持的视觉任务: ' + kind)
