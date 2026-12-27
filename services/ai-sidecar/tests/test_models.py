import hashlib
from io import BytesIO

import pytest

from app import main, models


@pytest.fixture
def weights(tmp_path, monkeypatch):
    record = dict(size=5, sha256=hashlib.sha256(b'valid').hexdigest())
    files = {'onnx/model.onnx': record}
    monkeypatch.setattr(models, 'MANIFEST', {'test': dict(revision='1', files=files)})
    monkeypatch.setattr(models, 'ROOT', tmp_path / 'profile')
    folder = models.model_directory() / 'test' / '1' / 'onnx'
    folder.mkdir(parents=True)
    path = folder / 'model.onnx'
    path.write_bytes(b'valid')
    return path


def test_move_and_clear_only_managed_files(weights, tmp_path):
    partial = weights.with_suffix('.onnx.part')
    partial.write_bytes(b'va')
    extra = weights.parent / 'notes.txt'
    extra.write_text('keep')
    target = tmp_path / 'other' / 'models'
    existing = target / weights.relative_to(models.model_directory())
    existing.parent.mkdir(parents=True)
    existing.write_bytes(b'valid')
    job = main.Job(main.Payload(type='move-models', path=str(target)))
    main.execute(job)
    assert job.data['status'] == 'succeeded'
    assert models.model_directory() == target.resolve()
    assert models.inventory()[0]['integrity'] == 'valid'
    assert not weights.exists() and not partial.exists()
    assert existing.with_suffix('.onnx.part').read_bytes() == b'va'
    note = target / 'readme.txt'
    note.write_text('keep')
    main.execute(main.Job(main.Payload(type='clear-models')))
    assert not existing.exists() and not existing.with_suffix('.onnx.part').exists()
    assert note.read_text() == extra.read_text() == 'keep'


def test_conflict_and_cancel_keep_the_current_directory(weights, tmp_path):
    source = models.model_directory()
    target = tmp_path / 'elsewhere'
    other = target / weights.relative_to(source)
    other.parent.mkdir(parents=True)
    other.write_bytes(b'other')
    job = main.Job(main.Payload(type='move-models', path=str(target)))
    main.execute(job)
    assert job.data['status'] == 'failed'
    assert models.model_directory() == source
    assert weights.read_bytes() == b'valid' and other.read_bytes() == b'other'
    other.unlink()
    job = main.Job(main.Payload(type='move-models', path=str(target)))
    report = job.report

    def cancel_copy(progress, stage):
        if progress > 0:
            job.cancel.set()
        report(progress, stage)

    job.report = cancel_copy
    main.execute(job)
    assert job.data['status'] == 'cancelled'
    assert models.model_directory() == source
    assert weights.read_bytes() == b'valid'
    assert not list(other.parent.iterdir())
    with pytest.raises(ValueError, match='互不包含'):
        models.move_models(source / 'nested', job)


def test_verify_rejects_wrong_digest_even_when_size_matches(weights):
    weights.write_bytes(b'wrong')
    job = main.Job(main.Payload(type='verify-model', name='test'))
    main.execute(job)
    assert job.data['status'] == 'failed'
    assert models.inventory()[0]['integrity'] == 'corrupt'
    assert not models.inventory()[0]['ready']


def test_download_continues_after_partial_file(weights, monkeypatch):
    weights.unlink()
    partial = weights.with_suffix('.onnx.part')
    partial.write_bytes(b'va')
    assert models.inventory()[0]['downloaded'] == 2

    def resume(request, timeout):
        assert request.get_header('Range') == 'bytes=2-'
        response = BytesIO(b'lid')
        response.status = 206
        response.headers = {'Content-Range': 'bytes 2-4/5'}
        return response

    for key in ('LUMIA_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(models.urllib.request, 'urlopen', resume)
    models.fetch('https://example.test/model', weights, models.MANIFEST['test']['files']['onnx/model.onnx'],
                 lambda *_: None, lambda: None)
    assert not partial.exists()
    assert weights.read_bytes() == b'valid'
    assert models.inventory()[0]['integrity'] == 'valid'
