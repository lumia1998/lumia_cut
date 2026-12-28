from contextlib import nullcontext
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from PIL import Image

from app import matting
from app.main import Cancelled, Job, Payload
from app.matting import (
    _check_space, _encode, _portrait_mask, _read_frame, _refine_edges, _refinement,
    _repair_dropout, _stabilize, input_size,
)


def test_matting_space_checks_the_complete_selection_on_the_project_disk(monkeypatch, tmp_path):
    usage = Mock(return_value=SimpleNamespace(free=400 * 1024 ** 2))
    monkeypatch.setattr('app.matting.shutil.disk_usage', usage)
    _check_space(tmp_path, (1280, 720), 15 * 24)
    with pytest.raises(ValueError, match='工程盘空间不足'):
        _check_space(tmp_path, (1280, 720), 60 * 24)
    usage.assert_called_with(tmp_path)


def test_portrait_inference_size_keeps_directml_alignment_in_both_orientations():
    assert input_size(768, 432) == (768, 448)
    assert input_size(720, 1280) == (448, 768)
    assert input_size(640, 640) == (512, 512)


def test_mirrored_check_removes_disputed_floor_but_keeps_small_subjects():
    floor = np.zeros((1, 1, 100, 100), dtype=np.float32)
    floor[:, :, 80:, 10:40] = 1
    subject = np.zeros_like(floor)
    subject[:, :, 94:, 15:25] = 1
    centered = np.roll(subject, -42, axis=2)
    session = Mock()
    session.run.side_effect = [[mask] for mask in (floor, subject[..., ::-1], subject, subject[..., ::-1], centered)]
    tensor = np.arange(30000, dtype=np.float32).reshape(1, 3, 100, 100)
    job = Mock()
    assert not _portrait_mask(job, session, 'rgb', tensor).any()
    np.testing.assert_array_equal(session.run.call_args.args[1]['rgb'], tensor[..., ::-1])
    np.testing.assert_array_equal(_portrait_mask(job, session, 'rgb', tensor), subject[0, 0])
    np.testing.assert_array_equal(_portrait_mask(job, session, 'rgb', tensor), centered[0, 0])
    assert session.run.call_count == 5
    assert job.check.call_count == 2


def test_mirror_recovers_an_interrupted_contour_without_adding_the_adjacent_wall():
    primary = np.zeros((1, 1, 100, 100), dtype=np.float32)
    primary[:, :, 20:90, 30:80] = 1
    primary[:, :, 45:50, 30:35] = 0
    mirror = primary.copy()
    mirror[:, :, 30:60, 5:40] = 1
    session = Mock()
    session.run.side_effect = [[primary], [mirror[..., ::-1]]]
    repaired = _portrait_mask(Mock(), session, 'rgb', np.zeros((1, 3, 100, 100)))
    assert repaired[47, 34] > 0.9
    assert repaired[:, :25].max() == 0
    assert np.all(repaired >= primary[0, 0])


def test_temporal_repair_respects_local_motion_and_does_not_extend_the_silhouette():
    rgb = np.zeros((100, 100, 3), dtype=np.float32)
    current = np.zeros((100, 100), dtype=np.float32)
    current[20:90, 30:80] = 1
    current[41:51, 43:53] = 0
    previous = np.ones_like(current)
    moving = rgb.copy()
    moving[46:, :, 2] = 75
    repaired = _repair_dropout(current, moving, [(previous, rgb), (current, moving)])
    assert repaired[44, 48] > 0.9
    assert repaired[47, 48] == 0
    assert repaired[0, 0] == 0
    assert current[44, 48] == 0
    assert not _repair_dropout(np.zeros_like(current), rgb, [(previous, rgb)]).any()


def test_alpha_smooths_small_changes_but_resets_on_motion_and_hard_cuts():
    # The first pixel leaves the foreground, while the other stays on a soft edge.
    masks = [[1.0, 0.5], [0.0, 0.4], [0.0, 0.5]]
    session = Mock()
    session.get_inputs.return_value = [SimpleNamespace(name='rgb')]
    session.run.side_effect = [[np.array([[[row]]], dtype=np.float32)] for row in masks]
    source = BytesIO(b'P6\n2 1\n255\n' + bytes([33] * 6) + b'P6\n2 1\n255\n' + bytes([210] * 6))
    sink = BytesIO()
    first = Image.new('RGB', (2, 1), (32, 32, 32))
    count = _encode(Mock(), source, sink, first, session, (2, 1), 3, 'test', lambda: '')
    alpha = np.frombuffer(sink.getvalue(), dtype=np.uint8).reshape(count, 2, 4)[:, :, 3]
    assert count == 3
    assert alpha[1, 0] == 0
    assert 102 < alpha[1, 1] < 127
    assert alpha[2].tolist() == [0, 127]


def test_refinement_bounds_and_legacy_call_are_pixel_identical():
    assert _refinement({}) == _refinement(dict(edgeShift=0, feather=0, despill=0, stability=0))
    assert _refinement(dict(edgeShift=-8)).edge_shift == -8
    assert _refinement(dict(edgeShift=8, feather=8, despill=100, stability=100)).feather == 8
    for invalid in (None, [], dict(device='cpu'), dict(edgeShift=True), dict(edgeShift=-8.1),
                    dict(feather=8.01), dict(despill=-1), dict(stability=101), dict(feather='2'),
                    dict(stability=float('nan')), dict(despill=float('inf'))):
        with pytest.raises(ValueError, match='细修参数'):
            _refinement(invalid)

    def render(**options):
        session = Mock()
        session.get_inputs.return_value = [SimpleNamespace(name='rgb')]
        session.run.return_value = [np.array([[[[0, 0.5, 1]]]], dtype=np.float32)]
        first = Image.new('RGB', (3, 1), (16, 80, 240))
        sink = BytesIO()
        _encode(Mock(), BytesIO(), sink, first, session, first.size, 1, '', lambda: '', **options)
        return list(sink.getvalue())

    assert render() == render(refinement=_refinement({})) == [16, 80, 240, 0, 16, 80, 240, 127, 16, 80, 240, 255]


def test_offset_and_feather_use_output_pixels_and_respect_source_opacity():
    alpha = Image.new('L', (41, 9))
    alpha.paste(255, (11, 0, 30, 9))

    def matte(limit=None, **options):
        image = Image.new('RGB', alpha.size, 'red')
        _refine_edges(Mock(), image, alpha, _refinement(options), limit)
        return np.asarray(image)[4, :, 3]

    assert np.flatnonzero(matte(edgeShift=-8)).tolist() == list(range(19, 22))
    assert np.flatnonzero(matte(edgeShift=8)).tolist() == list(range(3, 38))
    assert matte(edgeShift=0.5)[9:12].tolist() == [0, 127, 255]
    assert matte(edgeShift=-0.5)[10:13].tolist() == [0, 127, 255]
    soft = matte(feather=1.5)
    assert 0 == soft[0] < soft[10] < soft[11] < soft[20] == 255
    limit = Image.new('L', alpha.size, 255)
    limit.paste(0, (0, 0, 12, 9))
    limit.paste(64, (12, 0, 15, 9))
    capped = matte(limit, edgeShift=8, feather=2)
    assert not capped[:12].any()
    assert capped[12:15].tolist() == [64, 64, 64]


def test_despill_samples_only_the_foreground_and_preserves_alpha():
    rgb = Image.new('RGB', (13, 5), 'blue')
    rgb.paste((255, 0, 0), (0, 0, 6, 5))
    rgb.paste((0, 255, 0), (6, 0, 7, 5))
    alpha = Image.new('L', rgb.size)
    alpha.paste(255, (0, 0, 6, 5))
    alpha.paste(128, (6, 0, 7, 5))

    def colour(strength):
        image = rgb.copy()
        _refine_edges(Mock(), image, alpha, _refinement(dict(despill=strength)))
        assert image.getchannel('A').tobytes() == alpha.tobytes()
        assert image.getpixel((5, 2))[:3] == (255, 0, 0)
        assert image.getpixel((7, 2))[:3] == (0, 0, 255)
        return image.getpixel((6, 2))[:3]

    assert colour(0) == (0, 255, 0)
    np.testing.assert_allclose(colour(100), (255, 0, 0), atol=1)
    red, green, blue = colour(50)
    assert 126 <= red <= 129 and 126 <= green <= 129 and blue == 0
    alpha.paste(0, (0, 0, 6, 5))
    assert colour(100) == (0, 255, 0)


def test_stability_damps_jitter_but_releases_motion_cuts_and_empty_shots():
    rgb = np.full((16, 16, 3), 128, dtype=np.uint8)
    previous = np.full((16, 16), 0.5, dtype=np.float32)
    current = np.full_like(previous, 0.4)
    moving = rgb.copy()
    moving[2:4, 2:4] = 40
    history = [(previous, rgb)]
    legacy = _stabilize(current, moving, history.copy(), previous, 0)
    medium = _stabilize(current, moving, history.copy(), previous, 50)
    stable = _stabilize(current, moving, history, previous, 100)
    assert current[0, 0] < legacy[0, 0] < medium[0, 0] < stable[0, 0] < previous[0, 0]
    assert medium[2, 2] == stable[2, 2] == current[2, 2]
    for _ in range(50):
        stable = _stabilize(current, moving, history, stable, 100)
        assert len(history) == 2 and history[-1][0] is current
    cut = _stabilize(previous, np.zeros_like(rgb), history, stable, 100)
    assert len(history) == 1 and np.array_equal(cut, previous)
    for strength in (0, 100):
        faint = np.full_like(current, 0.1)
        history = [(faint, rgb)]
        blank = _stabilize(np.zeros_like(faint), rgb, history, faint, strength)
        assert not blank.any() and not history
        assert np.array_equal(_stabilize(faint, rgb, history, blank, strength), faint)


def test_transparent_source_skips_inference_and_breaks_history():
    session = Mock()
    session.get_inputs.return_value = [SimpleNamespace(name='rgb')]
    session.run.side_effect = [[np.full((1, 1, 1, 2), value, dtype=np.float32)] for value in (0.4, 0.5)]
    header = b'P7\nWIDTH 2\nHEIGHT 1\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n'
    source = BytesIO(header + bytes([64, 64, 64, 0] * 2) + header + bytes([64, 64, 64, 255] * 2))
    first = Image.new('RGBA', (2, 1), (64, 64, 64, 255))
    options = _refinement(dict(edgeShift=8, feather=8, despill=100, stability=100))
    sink = BytesIO()
    assert _encode(Mock(), source, sink, first, session, first.size, 3, '', lambda: '', refinement=options) == 3
    assert session.run.call_count == 2
    assert list(sink.getvalue()[3::4]) == [102, 102, 0, 0, 127, 127]
    for bad in (header.replace(b'WIDTH 2', b'WIDTH 1000000'), header.replace(b'DEPTH 4', b'DEPTH 3'), header + b'x'):
        with pytest.raises(ValueError):
            _read_frame(BytesIO(bad))


def test_hidden_rgb_cannot_steer_inference_or_spread_into_the_matte():
    image = Image.new('RGBA', (5, 1), (255, 0, 0, 255))
    image.putpixel((2, 0), (0, 255, 0, 0))
    image.putpixel((3, 0), (0, 0, 255, 74))
    session = Mock()
    session.get_inputs.return_value = [SimpleNamespace(name='rgb')]
    session.run.return_value = [np.ones((1, 1, 1, 5), dtype=np.float32)]
    sink = BytesIO()
    extra = _refinement(dict(edgeShift=2, despill=100))
    _encode(Mock(), BytesIO(), sink, image, session, image.size, 1, '', lambda: '', refinement=extra)
    tensor = session.run.call_args.args[1]['rgb']
    np.testing.assert_array_equal(tensor[0, :, 0, 2], [-1, -1, -1])
    assert list(sink.getvalue()[3::4]) == [255, 255, 0, 74, 255]


@pytest.mark.parametrize(('total', 'width', 'error'), [(1, 2, '帧数超出选区'), (2, 3, '帧尺寸发生变化')])
def test_rejects_invalid_frame_before_inference_or_raw_pipe_write(total, width, error):
    first = Image.new('RGB', (2, 1))
    source = BytesIO(f'P6\n{width} 1\n255\n'.encode() + bytes(width * 3))
    session = Mock()
    session.get_inputs.return_value = [SimpleNamespace(name='rgb')]
    session.run.return_value = [np.ones((1, 1, 1, 2), dtype=np.float32)]
    sink = BytesIO()
    with pytest.raises(ValueError, match=error):
        _encode(Mock(), source, sink, first, session, first.size, total, '', lambda: '')
    session.run.assert_called_once()
    assert sink.getvalue() == bytes([0, 0, 0, 255] * 2)


def test_directml_session_rejects_cpu_fallback(monkeypatch, tmp_path):
    monkeypatch.setattr(matting, 'devices', lambda: [])
    with pytest.raises(RuntimeError, match='DirectML'):
        matting.select_device('auto')
    ort = Mock()
    monkeypatch.setitem(sys.modules, 'onnxruntime', ort)
    session = ort.InferenceSession.return_value
    session.get_providers.return_value = ['CPUExecutionProvider']
    with pytest.raises(RuntimeError, match='DirectML 未激活'):
        matting.create_session(tmp_path, dict(id=3, name='GPU'), (32, 32))
    ort.SessionOptions.return_value.add_session_config_entry.assert_called_with('session.disable_cpu_ep_fallback', '1')
    assert ort.InferenceSession.call_args.kwargs['providers'] == [('DmlExecutionProvider', {'device_id': 3})]
    session.disable_fallback.assert_called_once()


def test_cancel_interrupts_blocked_ffmpeg_and_closes_pipe(monkeypatch, tmp_path):
    job = Job(Payload(type='video-matting'))
    killed = Event()
    proc = Mock(stdin=None, stdout=BytesIO(), returncode=-1)
    proc.poll.side_effect = lambda: -1 if killed.is_set() else None
    proc.kill.side_effect = killed.set
    monkeypatch.setattr(subprocess, 'Popen', Mock(return_value=proc))
    with pytest.raises(Cancelled):
        with matting._ffmpeg(job, 'ffmpeg', [], tmp_path, stdout=subprocess.PIPE):
            job.cancel.set()
            interrupted = killed.wait(2)
    assert interrupted
    proc.kill.assert_called_once()
    assert proc.stdout.closed and proc.wait.called
    assert not list(tmp_path.iterdir())


def test_webm_to_prores_keeps_empty_frames_and_cleans_up_cancelled_retry(monkeypatch, tmp_path):
    ffmpeg = Path(__file__).resolve().parents[3] / 'vendor/bin/ffmpeg.exe'
    if not ffmpeg.is_file():
        pytest.skip('Requires the bundled FFmpeg')

    def transcode(*args, data=None):
        return subprocess.run([str(ffmpeg), '-nostdin', '-v', 'error', *args], input=data,
                              stdout=subprocess.PIPE, check=True, timeout=15,
                              creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)).stdout

    source = tmp_path / 'alpha.webm'
    target = tmp_path / 'projects' / 'test' / 'matte.mov'
    frames = np.full((4, 48, 64, 4), 96, dtype=np.uint8)
    frames[:, :, :, 3] = np.array([255, 0, 128, 255])[:, None, None]
    transcode('-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', '64x48', '-r', '24', '-i', 'pipe:0',
              '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', str(source), data=frames.tobytes())
    params = dict(durationSec=4 / 24, webmCodec='vp9', refinement=dict(edgeShift=2, feather=1, despill=75, stability=80))
    payload = dict(type='video-matting', path=str(source), output=str(target), ffmpeg=str(ffmpeg), text=json.dumps(params))
    monkeypatch.setattr(matting, 'ROOT', tmp_path)
    monkeypatch.setattr(matting, 'pool', Mock())
    monkeypatch.setattr(matting, 'prepare', Mock(return_value=tmp_path))
    monkeypatch.setattr(matting, 'select_device', Mock(return_value=dict(name='GPU', luid=1)))
    monkeypatch.setattr(matting, 'gpu_usage', lambda _: nullcontext(lambda: ''))
    session = Mock()
    session.get_inputs.return_value = [SimpleNamespace(name='rgb')]
    width, height = input_size(64, 48)
    session.run.return_value = [np.ones((1, 1, height, width), dtype=np.float32)]
    monkeypatch.setattr(matting, 'create_session', Mock(return_value=session))
    result = matting.video_matting(Job(Payload(**payload)), payload)
    assert result['frames'] == 4 and session.run.call_count == 3
    raw = transcode('-i', str(target), '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1')
    alpha = np.frombuffer(raw, dtype=np.uint8).reshape(4, 48, 64, 4)[:, :, :, 3]
    assert not alpha[1].any() and alpha[0].min() == alpha[3].min() == 255
    assert 125 <= alpha[2].min() <= alpha[2].max() <= 132

    payload['output'] = str(target.with_name('retry.mov'))
    job = Job(Payload(**payload))

    def cancel_during_inference(*_):
        job.cancel.set()
        return session.run.return_value

    session.run.side_effect = cancel_during_inference
    with pytest.raises(Cancelled):
        matting.video_matting(job, payload)
    assert list(target.parent.iterdir()) == [target]
