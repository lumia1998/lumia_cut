from io import BytesIO
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from PIL import Image

from app.matting import _check_space, _encode, _portrait_mask, _repair_dropout, input_size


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
