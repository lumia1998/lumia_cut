"""Local shot detection, separation and retrieval for user-selected media."""

from pathlib import Path
import wave
import re
import numpy as np
from .models import MANIFEST, ROOT, pool

SECOND = 120000


def cached(value, suffix):
    path = Path(value).resolve(strict=True)
    projects = (ROOT / "projects").resolve()
    if (
        not path.is_relative_to(projects)
        or "cache" not in path.relative_to(projects).parts
        or path.suffix != suffix
    ):
        raise ValueError("分析输入必须位于工程缓存目录")
    return path


def session(job, key, file):
    import onnxruntime as ort
    from .inference import onnx_providers

    def load(folder):
        settings = ort.SessionOptions()
        settings.intra_op_num_threads = 6
        providers = onnx_providers()
        # The pinned HTDemucs graph fails at ConvTranspose on DirectML.
        if key == "demucs":
            providers = [p for p in providers if p != "DmlExecutionProvider"]
        if "DmlExecutionProvider" in providers:
            settings.enable_mem_pattern = False
            settings.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        return ort.InferenceSession(str(folder / file), settings, providers=providers)

    return pool.load(key, load, lambda v, s: job.report(v * 0.3, s), job.check)


def shots(job, payload):
    path = cached(payload["path"], ".rgb")
    if path.stat().st_size > 256 * 1024 * 1024:
        raise ValueError("镜头分析片段过长")
    frames = np.fromfile(path, dtype=np.uint8).reshape(-1, 27, 48, 3)
    if len(frames) < 2:
        return dict(cuts=[], transitions=[])
    model = session(job, "transnet", "transnetv2.onnx")
    # Each 100-frame window has 25 context frames on both sides.
    padded = np.pad(frames, ((25, 75), (0, 0), (0, 0), (0, 0)), mode="edge")
    cuts, transitions = [], []
    for offset in range(0, len(frames), 50):
        job.yield_voice()
        job.report(0.3 + 0.69 * offset / len(frames), "检测镜头边界")
        single, many = model.run(
            None, {"input": padded[None, offset : offset + 100].astype(np.float32)}
        )
        for scores, points in [(single, cuts), (many, transitions)]:
            for i in np.flatnonzero(scores[0, 25:75, 0] > 0.5):
                index = offset + int(i) + 1
                at = index * SECOND // 25
                if index < len(frames) and (
                    not points or at - points[-1] >= SECOND // 5
                ):
                    points.append(at)
    return dict(cuts=cuts[:1000], transitions=transitions[:1000])


def read_pcm(path, rate, channels, max_seconds):
    with wave.open(str(path), "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (
            rate,
            channels,
            2,
        ):
            raise ValueError("音频采样格式错误")
        data = wav.readframes(rate * max_seconds)
    samples = (
        np.frombuffer(data, dtype="<i2").astype(np.float32).reshape(-1, channels).T
        / 32768
    )
    if not samples.size:
        raise ValueError("音频为空")
    return samples


def separate(job, payload):
    path = cached(payload["path"], ".wav")
    samples = read_pcm(path, 44100, 2, 16)
    model = session(job, "demucs", "htdemucs.onnx")
    length = samples.shape[1]
    window = 343980
    overlap = 22050
    result = np.zeros((4, 2, length), dtype="float32")
    weights = np.zeros(length, dtype="float32")
    for start in range(0, length, window - overlap):
        job.yield_voice()
        job.report(0.3 + 0.65 * start / length, "分离人声、鼓、贝斯和其他音轨")
        end = min(start + window, length)
        part = np.pad(samples[:, start:end], ((0, 0), (0, window - end + start)))
        stems = model.run(None, {"mix": part[None]})[0][0, :, :, : end - start]
        weight = np.ones(end - start, dtype="float32")
        if start:
            weight[:overlap] = np.linspace(0, 1, min(overlap, len(weight)))
        if end < length:
            weight[-overlap:] = np.linspace(1, 0, overlap)
        result[:, :, start:end] += stems * weight
        weights[start:end] += weight
        if end == length:
            break
    names = ["drums", "bass", "other", "vocals"]
    for name, stem in zip(names, result):
        job.check()
        with wave.open(str(path.parent / (name + ".wav")), "wb") as wav:
            wav.setparams((2, 2, 44100, 0, "NONE", "not compressed"))
            samples = np.clip(stem / weights, -1, 1).T
            wav.writeframes((samples * 32767).astype("<i2").tobytes())
    return {"stems": names}


def audio_windows(path):
    with wave.open(str(path), "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (
            48000,
            1,
            2,
        ):
            raise ValueError("索引音频采样格式错误")
        frames = wav.getnframes()
        if not frames:
            raise ValueError("音频为空")
        while wav.tell() < frames:
            data = wav.readframes(480000)
            if not data:
                raise ValueError("音频数据不完整")
            yield (
                wav.tell() / frames,
                np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768,
            )


def semantic(job, payload):
    import lancedb
    import torch
    from transformers import ClapModel, ClapProcessor
    from .inference import device

    directory = ROOT / "assets-cache" / "semantic" / MANIFEST["clap"]["revision"]
    directory.mkdir(parents=True, exist_ok=True)
    db = lancedb.connect(str(directory))
    table = db.open_table("sounds") if "sounds" in db.table_names() else None
    searching = payload["type"] == "semantic-search"
    if searching and table is None:
        return {"hits": []}

    def load(folder):
        processor = ClapProcessor.from_pretrained(str(folder), local_files_only=True)
        model = (
            ClapModel.from_pretrained(str(folder), local_files_only=True)
            .to(device())
            .eval()
        )
        return processor, model

    processor, model = pool.load(
        "clap", load, lambda v, s: job.report(v * 0.4, s), job.check
    )
    job.report(0.5, "计算音频语义向量" if not searching else "检索音效")
    with torch.inference_mode():
        if searching:
            text = payload["text"].strip()[:180]
            if not text:
                raise ValueError("请输入搜索词")
            aliases = {
                "掌声": "applause",
                "笑声": "laughter",
                "脚步": "footsteps",
                "雨声": "rain",
                "人声": "human speech",
                "鼓声": "drums",
                "爆炸": "explosion",
                "点击": "click",
                "风声": "wind",
                "欢呼": "cheering",
                "敲门": "knocking",
                "键盘": "typing keyboard",
            }
            for cn, en in aliases.items():
                text = text.replace(cn, " " + en + " ")
            inputs = processor(text=[text], return_tensors="pt", truncation=True).to(
                model.device
            )
            vector = model.get_text_features(**inputs)[0].cpu().numpy()
            data = table.search(vector).metric("cosine").limit(40).to_list()
            hits = []
            for row in data:
                entry = dict(
                    id=row["id"], name=row["name"], score=1 - float(row["_distance"])
                )
                if row["skill"]:
                    entry.update(skillId=row["skill"], file=row["file"])
                hits.append(entry)
            return {"hits": hits}
        path = cached(payload["path"], ".wav")
        total = 0
        vector = 0
        for progress, samples in audio_windows(path):
            job.yield_voice()
            job.report(0.5 + 0.45 * progress, "建立音频索引")
            inputs = processor(
                audio=samples, sampling_rate=48000, return_tensors="pt"
            ).to(model.device)
            vector = vector + model.get_audio_features(**inputs)[0].cpu().numpy() * len(
                samples
            )
            total += len(samples)
    vector = vector / total
    if not np.isfinite(vector).all():
        raise ValueError("音频向量无效")
    key = payload["item"]
    if not re.fullmatch("[a-zA-Z0-9_-]{1,80}", key):
        raise ValueError("素材 ID 无效")
    row = dict(
        key=payload["skill"] + ":" + key + ":" + payload["file"],
        id=key,
        name=payload["name"],
        skill=payload["skill"],
        file=payload["file"],
        vector=vector.tolist(),
    )
    job.check()
    if table is None:
        db.create_table("sounds", data=[row])
    else:
        table.merge_insert(
            "key"
        ).when_matched_update_all().when_not_matched_insert_all().execute([row])
    return {"indexed": key}


def dispatch(job, payload):
    if payload["type"] == "analyze-shot":
        return shots(job, payload)
    if payload["type"] == "separate-audio":
        return separate(job, payload)
    return semantic(job, payload)
