import json
import subprocess
import tempfile
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage
from .models import ROOT, pool

SECOND = 120000


def _run_ffmpeg(ffmpeg_path: str, args: list[str], check_fn):
    check_fn()
    proc = subprocess.Popen(
        [ffmpeg_path, '-nostdin', '-hide_banner', '-nostats', '-y', *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
    )
    while proc.poll() is None:
        try:
            check_fn()
        except Exception:
            proc.kill()
            raise
        try:
            proc.wait(timeout=0.2)
        except subprocess.TimeoutExpired:
            pass
    _, stderr = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(stderr.decode('utf8', 'replace')[-1000:] or f'ffmpeg failed ({proc.returncode})')


def _extract_frames(ffmpeg_path: str, video_path: Path, out_dir: Path, start_sec: float, dur_sec: float, fps: float, width: int, check_fn) -> list[Path]:
    args = [
        '-v', 'error',
        '-ss', f'{max(0.0, start_sec):.3f}',
        '-t', f'{max(0.2, dur_sec):.3f}',
        '-i', str(video_path),
        '-vf', f'fps={fps:.3f},scale={width}:-2:flags=bilinear',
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


def compute_reframe_trajectory(frames_rgb: list[np.ndarray], src_aspect: float, dst_aspect: float, sample_fps: float, duration_ticks: int) -> list[dict]:
    """Pure numpy/scipy subject trajectory estimator producing smooth LumiaCut keyframes."""
    if not frames_rgb:
        return []
    raw_cx = []
    prev = None
    for rgb in frames_rgb:
        cx, prev = _salience_center_x(rgb, prev)
        raw_cx.append(cx)
    arr = np.array(raw_cx, dtype=np.float32)
    if len(arr) >= 3:
        smooth = ndimage.gaussian_filter1d(arr, sigma=min(2.5, max(0.8, len(arr) / 6.0)), mode='nearest')
    else:
        smooth = arr

    # Compute cover scale required to fill destination aspect ratio (e.g. 16:9 -> 9:16 needs scale ~ 3.16 or 1.78 depending on object-fit)
    cover_scale = max(1.0, min(3.8, src_aspect / max(0.1, dst_aspect))) if src_aspect > dst_aspect else 1.0
    max_pan = max(0.0, (cover_scale - 1.0) * 0.45)

    keyframes = []
    step_ticks = max(1, round(SECOND / sample_fps))
    for i, cx in enumerate(smooth):
        at = min(max(0, duration_ticks - 1), i * step_ticks)
        # Shift layer opposite to subject offset from center so subject stays centered in portrait frame
        offset_x = float(np.clip((0.5 - cx) * cover_scale, -max_pan, max_pan))
        if keyframes and i < len(smooth) - 1:
            if abs(offset_x - keyframes[-1]['pose']['x']) < 0.015 and at - keyframes[-1]['at'] < SECOND:
                continue
        keyframes.append(
            dict(
                at=int(at),
                pose=dict(x=round(offset_x, 4), y=0.0, scale=round(cover_scale, 3), rotation=0.0, opacity=1.0),
                easing='ease-in-out',
            )
        )
    if len(keyframes) > 64:
        stride = max(1, len(keyframes) // 64)
        keyframes = keyframes[::stride]
    return keyframes


def auto_reframe(job, payload):
    video_path = Path(payload['path']).resolve(strict=True)
    ffmpeg_path = payload.get('ffmpeg') or 'ffmpeg'
    params = json.loads(payload.get('text') or '{}')
    start_sec = float(params.get('startSec', 0.0))
    dur_sec = max(0.5, float(params.get('durationSec', 5.0)))
    src_w = max(1, int(params.get('srcWidth', 1920)))
    src_h = max(1, int(params.get('srcHeight', 1080)))
    dst_w = max(1, int(params.get('dstWidth', 1080)))
    dst_h = max(1, int(params.get('dstHeight', 1920)))
    sample_fps = 2.0

    job.report(0.1, '抽取画面分析主体位置')
    with tempfile.TemporaryDirectory(prefix='lumia-reframe-') as tmp:
        files = _extract_frames(ffmpeg_path, video_path, Path(tmp), start_sec, dur_sec, sample_fps, 256, job.check)
        if not files:
            raise ValueError('未能从视频中读取画面帧')
        frames = []
        for idx, fp in enumerate(files):
            job.report(0.2 + 0.6 * (idx / max(1, len(files))), f'分析主体显著区 {idx + 1}/{len(files)}')
            with Image.open(fp) as im:
                frames.append(np.array(im.convert('RGB')))
    job.report(0.88, '生成平滑追踪关键帧')
    kfs = compute_reframe_trajectory(frames, src_w / src_h, dst_w / dst_h, sample_fps, round(dur_sec * SECOND))
    return {'keyframes': kfs}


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

        # Stride-2 coarse search then pixel refine around best match (very fast in pure numpy!)
        best_score = -1e9
        best_dx, best_dy = 0, 0
        ry, rx = region.shape[0] - th + 1, region.shape[1] - tw + 1
        for dy in range(0, ry, 2):
            for dx in range(0, rx, 2):
                cand = region[dy : dy + th, dx : dx + tw]
                cz = cand - cand.mean()
                denom = float(np.linalg.norm(cz)) * t_norm
                score = float((cz * t_zero).sum() / denom) if denom > 1e-5 else -1.0
                if score > best_score:
                    best_score = score
                    best_dx, best_dy = dx, dy
        for dy in range(max(0, best_dy - 2), min(ry, best_dy + 3)):
            for dx in range(max(0, best_dx - 2), min(rx, best_dx + 3)):
                cand = region[dy : dy + th, dx : dx + tw]
                cz = cand - cand.mean()
                denom = float(np.linalg.norm(cz)) * t_norm
                score = float((cz * t_zero).sum() / denom) if denom > 1e-5 else -1.0
                if score > best_score:
                    best_score = score
                    best_dx, best_dy = dx, dy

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
        at = min(max(0, duration_ticks - 1), i * step_ticks)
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
        stride = max(1, len(keyframes) // 96)
        keyframes = keyframes[::stride]
    return keyframes


def track_object(job, payload):
    video_path = Path(payload['path']).resolve(strict=True)
    ffmpeg_path = payload.get('ffmpeg') or 'ffmpeg'
    params = json.loads(payload.get('text') or '{}')
    start_sec = float(params.get('startSec', 0.0))
    dur_sec = max(0.4, min(30.0, float(params.get('durationSec', 5.0))))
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


def video_matting(job, payload):
    """Dynamic video subject matting using BiRefNet ONNX + temporal alpha smoothing -> ProRes 4444 alpha MOV."""
    import onnxruntime as ort
    from .inference import onnx_providers

    video_path = Path(payload['path']).resolve(strict=True)
    output_path = Path(payload['output']).resolve()
    root = (ROOT / 'projects').resolve()
    if not output_path.is_relative_to(root) or output_path.suffix != '.mov':
        raise ValueError('动态抠像输出路径无效')
    ffmpeg_path = payload.get('ffmpeg') or 'ffmpeg'
    params = json.loads(payload.get('text') or '{}')
    start_sec = float(params.get('startSec', 0.0))
    dur_sec = max(0.4, min(15.0, float(params.get('durationSec', 5.0))))
    fps = float(params.get('fps', 24.0))

    def factory(folder):
        cfg = ort.SessionOptions()
        cfg.intra_op_num_threads = 6
        return ort.InferenceSession(str(folder / 'onnx/model.onnx'), cfg, providers=onnx_providers())

    model = pool.load('birefnet', factory, lambda p, s: job.report(p * 0.25, s), job.check)
    input_name = model.get_inputs()[0].name

    with tempfile.TemporaryDirectory(prefix='lumia-matting-') as tmp:
        tmp_dir = Path(tmp)
        in_dir = tmp_dir / 'in'
        out_dir = tmp_dir / 'out'
        in_dir.mkdir()
        out_dir.mkdir()
        job.report(0.28, '提取视频帧进行逐帧人像抠像')
        _run_ffmpeg(
            ffmpeg_path,
            [
                '-v', 'error',
                '-ss', f'{max(0.0, start_sec):.3f}',
                '-t', f'{dur_sec:.3f}',
                '-i', str(video_path),
                '-vf', f'fps={fps:.3f},scale=min(1280\\,iw):-2',
                str(in_dir / 'f_%05d.png'),
            ],
            job.check,
        )
        frames = sorted(in_dir.glob('f_*.png'))
        if not frames:
            raise ValueError('未能提取视频帧')

        prev_mask = None
        for idx, fp in enumerate(frames):
            job.report(0.32 + 0.56 * (idx / len(frames)), f'动态抠像 {idx + 1}/{len(frames)}')
            with Image.open(fp) as im:
                rgb_im = im.convert('RGB')
            arr = np.array(rgb_im.resize((1024, 1024), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
            tensor = ((arr - [0.485, 0.456, 0.406]) / [0.229, 0.224, 0.225]).astype(np.float32).transpose(2, 0, 1)[None]
            mask = model.run(None, {input_name: tensor})[0].squeeze()
            if mask.min() < 0 or mask.max() > 1:
                mask = 1.0 / (1.0 + np.exp(-np.clip(mask, -40.0, 40.0)))
            # Temporal exponential smoothing prevents edge jitter between consecutive frames
            if prev_mask is not None and prev_mask.shape == mask.shape:
                mask = mask * 0.78 + prev_mask * 0.22
            prev_mask = mask
            alpha = Image.fromarray((np.clip(mask, 0, 1) * 255).astype(np.uint8)).resize(rgb_im.size, Image.Resampling.LANCZOS)
            rgba = rgb_im.copy()
            rgba.putalpha(alpha)
            rgba.save(out_dir / f'f_{idx + 1:05d}.png', format='PNG', compress_level=1)

        job.report(0.9, '封装透明背景 ProRes 4444 视频')
        output_path.parent.mkdir(parents=True, exist_ok=True)
        _run_ffmpeg(
            ffmpeg_path,
            [
                '-v', 'error',
                '-framerate', f'{fps:.3f}',
                '-i', str(out_dir / 'f_%05d.png'),
                '-c:v', 'prores_ks',
                '-profile:v', '4',
                '-pix_fmt', 'yuva444p10le',
                str(output_path),
            ],
            job.check,
        )
    return {'output': str(output_path)}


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
