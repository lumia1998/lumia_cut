"""Track the primary visible face in source coordinates, without retaining video frames."""
import json
import subprocess
from pathlib import Path

import numpy as np

from .models import pool
from .vision import SECOND

SIZE = 640


def load_detector(folder):
    import onnxruntime as ort
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    return ort.InferenceSession(str(folder / 'face_detection_yunet_2023mar.onnx'), options,
                                providers=['CPUExecutionProvider'])


def detect(model, bgr, width, height, previous):
    tensor = bgr.transpose(2, 0, 1)[None].astype(np.float32)
    result = model.run(None, {model.get_inputs()[0].name: tensor})
    outputs = {spec.name: values[0] for spec, values in zip(model.get_outputs(), result)}
    best = None
    best_rank = 0
    for stride in (8, 16, 32):
        cls = outputs[f'cls_{stride}'][:, 0]
        obj = outputs[f'obj_{stride}'][:, 0]
        scores = np.sqrt(np.clip(cls * obj, 0, 1))
        for i in np.flatnonzero(scores >= 0.7):
            dx, dy, log_w, log_h = outputs[f'bbox_{stride}'][i]
            row, col = divmod(int(i), SIZE // stride)
            x = ((col + dx) * stride - (SIZE - width) // 2) / width
            y = ((row + dy) * stride - (SIZE - height) // 2) / height
            w = min(1.0, np.exp(log_w) * stride / width)
            h = min(1.0, np.exp(log_h) * stride / height)
            if not (0 < x < 1 and 0 < y < 1 and w > 0 and h > 0):
                continue
            rank = scores[i] ** 2 * np.sqrt(w * h)
            if previous is not None:
                distance = np.hypot(previous[0] - x, previous[1] - y)
                rank *= 1 + 3 * np.exp(-distance * 12)
            if rank > best_rank:
                best_rank = rank
                best = (np.array([x, y, w, h]), float(scores[i]))
    return best


def track_face(job, payload):
    params = json.loads(payload['text'])
    path = Path(payload['path']).resolve(strict=True)
    start, duration = params['start'], params['duration']
    fps = min(6, 35998 * SECOND / max(1, duration))
    model = pool.load('yunet', load_detector, lambda p, s: job.report(p * .08, s), job.check)
    ratio = SIZE / max(params['width'], params['height'])
    width = max(1, round(params['width'] * ratio))
    height = max(1, round(params['height'] * ratio))
    filters = [f'scale={width}:{height}', 'format=bgr24', f'pad={SIZE}:{SIZE}:(ow-iw)/2:(oh-ih)/2']
    args = [payload['ffmpeg'], '-nostdin', '-v', 'error', '-protocol_whitelist', 'file']
    if not params['still']:
        args.extend(['-ss', str(start / SECOND), '-t', str(duration / SECOND)])
        filters.insert(0, f'fps={fps}:round=up')
    args.extend(['-i', str(path), '-vf', ','.join(filters), '-an', '-f', 'rawvideo', 'pipe:1'])
    points = []
    previous = None
    step = SECOND / fps
    frame_size = SIZE * SIZE * 3
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)) as process:
        try:
            while data := process.stdout.read(frame_size):
                job.check()
                if len(data) != frame_size:
                    raise ValueError('人脸追踪帧不完整')
                at = round(len(points) * step)
                if at >= duration:
                    continue
                job.report(.08 + .9 * at / duration, f'人脸追踪 {at / SECOND:.1f} 秒')
                box = detect(model, np.frombuffer(data, np.uint8).reshape(SIZE, SIZE, 3), width, height, previous)
                if box is None:
                    previous = None
                    values, confidence = np.zeros(4), 0.0
                else:
                    values, confidence = box
                    if previous is not None and np.linalg.norm(previous[:2] - values[:2]) < .12:
                        values = previous * .36 + values * .64
                    previous = values
                x, y, w, h = (round(float(v), 6) for v in values)
                points.append(dict(at=start + at, x=x, y=y, w=w, h=h, confidence=round(confidence, 4)))
            if process.wait():
                raise RuntimeError('无法解码人脸追踪素材')
        finally:
            if process.poll() is None:
                process.kill()
    if not points:
        raise ValueError('未读取到有效画面')
    return points
