import hashlib
import wave
from types import SimpleNamespace
import numpy as np
import pytest
from app import main, models, studio


def test_offline_weights_cache_and_partial_download(tmp_path, monkeypatch):
    content = b"local test model"
    file = "model.onnx"
    meta = {
        "repo": "owner/demo",
        "revision": "1",
        "files": {
            file: {"sha256": hashlib.sha256(content).hexdigest(), "size": len(content)}
        },
    }
    monkeypatch.setattr(models, "ROOT", tmp_path)
    monkeypatch.setattr(models, "MANIFEST", {"demo": meta})
    monkeypatch.setattr(models.time, "sleep", lambda seconds: None)

    def offline(*args, **kwargs):
        raise OSError("offline")

    monkeypatch.setattr(models.urllib.request, "urlopen", offline)
    assert not models.inventory()[0]["ready"]
    with pytest.raises(RuntimeError, match="下载中断"):
        models.prepare("demo")
    path = tmp_path / "models" / "demo" / "1" / file
    assert not path.exists()
    path.write_bytes(content)
    assert models.prepare("demo") == path.parent
    assert models.inventory()[0]["ready"]


def test_shot_windows_retain_original_times(tmp_path, monkeypatch):
    monkeypatch.setattr(studio, "ROOT", tmp_path)
    folder = tmp_path / "projects" / "abc" / "cache"
    folder.mkdir(parents=True)
    path = folder / "frames.rgb"
    np.zeros((103, 27, 48, 3), dtype=np.uint8).tofile(path)

    def infer(*args):
        single = np.zeros((1, 100, 1))
        single[0, 27, 0] = 0.95
        many = single.copy()
        many[0, 28:31, 0] = 0.9
        return single, many

    monkeypatch.setattr(studio, "session", lambda *args: SimpleNamespace(run=infer))
    result = studio.shots(
        main.Job(main.Payload(type="analyze-shot")), {"path": str(path)}
    )
    assert result["cuts"] == [3 * 4800, 53 * 4800]
    assert result["transitions"] == result["cuts"]


def test_studio_sources_stay_in_cache(tmp_path, monkeypatch):
    monkeypatch.setattr(studio, "ROOT", tmp_path)
    file = tmp_path / "test.wav"
    file.touch()
    with pytest.raises(ValueError, match="缓存目录"):
        studio.cached(file, ".wav")


def test_analysis_can_be_cancelled_before_inference():
    job = main.Job(main.Payload(type="separate-audio"))
    job.cancel.set()
    main.execute(job)
    assert job.data["status"] == "cancelled"
    assert job.payload is None


def test_index_reads_audio_past_two_minutes_in_bounded_windows(tmp_path):
    path = tmp_path / "test.wav"
    with wave.open(str(path), "wb") as file:
        file.setparams((1, 2, 48000, 0, "NONE", "not compressed"))
        file.writeframes(bytes(121 * 48000 * 2))
    windows = [
        (progress, len(samples)) for progress, samples in studio.audio_windows(path)
    ]
    assert len(windows) == 13
    assert windows[-1] == (1, 48000)
    assert max(size for _, size in windows) == 480000


def test_hf_mirror_env_and_onnx_providers(monkeypatch):
    from app import inference

    monkeypatch.setenv("LUMIA_HF_MIRROR", "https://hf-mirror.com/")
    assert models.hf_base_url() == "https://hf-mirror.com"
    monkeypatch.delenv("LUMIA_HF_MIRROR", raising=False)
    monkeypatch.delenv("HF_ENDPOINT", raising=False)
    assert models.hf_base_url() == "https://huggingface.co"
    providers = inference.onnx_providers()
    assert "CPUExecutionProvider" in providers


def test_exchange_reads_vertical_jianying_draft_and_skips_unsupported_tracks():
    import json
    from app import exchange

    draft = {
        "name": "竖屏草稿",
        "fps": 30,
        "canvas_config": {"width": 1080, "height": 1920},
        "materials": {
            "videos": [{"id": "v1", "path": "C:/clips/a.mp4"}],
            "audios": [],
        },
        "tracks": [
            {
                "type": "video",
                "attribute": 0,
                "segments": [
                    {
                        "material_id": "v1",
                        "speed": 1.5,
                        "reverse": True,
                        "volume": 0.8,
                        "target_timerange": {"start": 0, "duration": 2000000},
                        "source_timerange": {"start": 0, "duration": 3000000},
                    }
                ],
            },
            {
                "type": "text",
                "segments": [{"material_id": "t1"}],
            },
        ],
    }
    parsed = exchange.read_draft(json.dumps(draft))
    assert parsed["width"] == 1080
    assert parsed["height"] == 1920
    assert len(parsed["tracks"]) == 1
    assert parsed["tracks"][0]["clips"][0]["speed"] == 1.5
    assert parsed["tracks"][0]["clips"][0]["reversed"] is True
    assert any("text" in w for w in parsed["warnings"])
