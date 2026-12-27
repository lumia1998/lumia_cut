import time
import wave
from types import SimpleNamespace
from fastapi.testclient import TestClient
import pytest
from app import main
from app.inference import convert, reconcile_chinese

def test_chinese_alignment_preserves_boundaries_numbers_and_negation():
    assert reconcile_chinese('开放时间早上9点 顺下5点。','开饭时间早上9点至下午5点。').replace(' ','')=='开放时间早上9点至下午5点。'
    for alternative in ['明天上午12点出发','明天上午不能去出发','完全无关']:
        assert reconcile_chinese('明天上午可出发',alternative)=='明天上午可出发'


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(main,'TOKEN','test-token')
    with TestClient(main.app,headers={'Authorization':'Bearer test-token','Origin':main.ORIGIN}) as api:
        yield api


def test_scope(client):
    assert client.get('/health').json()['status']=='ok'
    assert client.get('/health',headers={'origin':'https://example.com'}).status_code==403
    assert client.get('/models',headers={'authorization':'Bearer other'}).status_code==403
    assert client.post('/jobs',json={'type':'invalid'}).status_code==422
    assert client.get('/jobs/missing').status_code==404


def test_queue_progress_cancel_and_retry(client,monkeypatch):
    from app import inference
    def fake(job, _):
        job.report(.5,'working')
        for _ in range(80):
            job.check()
            time.sleep(.005)
        return dict(answer='ok')
    monkeypatch.setattr(inference,'run',fake)
    def start():
        return '/jobs/'+client.post('/jobs',json={'type':'chat','text':'test'}).json()['id']
    key=start()
    for _ in range(100):
        if client.get(key).json()['progress']==.5:break
        time.sleep(.01)
    assert client.get(key).json()['stage']=='working'
    client.post(key+'/cancel')
    retry=start()
    for _ in range(100):
        if client.get(retry).json()['status']=='succeeded':break
        time.sleep(.01)
    assert client.get(key).json()['status']=='cancelled'
    assert client.get(retry).json()['result']['answer']=='ok'


def test_ranges():
    data=convert([dict(start=0,end=1,text='好',chars=[dict(char='好',start=.2,end=.7)])],120000,200000)
    assert data[0]['words']==[{'text':'好','start':144000,'end':200000}]


def test_long_transcription_path_writes_and_reuses_checkpoint(tmp_path, monkeypatch):
    from app import inference, models

    root = tmp_path / ('深层工程' * max(1, (181 - len(str(tmp_path))) // 4))
    audio = root / 'projects' / 'demo' / 'cache' / 'clip.wav'
    audio.parent.mkdir(parents=True)
    with wave.open(str(audio), 'wb') as wav:
        wav.setparams((1, 2, inference.RATE, 0, 'NONE', ''))
        wav.writeframes(b'\x40\x10' * inference.RATE)

    monkeypatch.setattr(inference, 'ROOT', root)
    monkeypatch.setattr(models, 'inventory', lambda: [{'name': 'sensevoice', 'ready': True}])
    segment = SimpleNamespace(start=0, end=1, text='你好', words=[])
    model = SimpleNamespace(transcribe=lambda *a, **kw: ([segment], SimpleNamespace(language='zh')))
    monkeypatch.setattr(inference.pool, 'load', lambda *a: model)
    monkeypatch.setattr(inference, 'align', lambda job, samples, parts, *args: parts)
    payload = dict(type='transcribe', path=str(audio), duration=inference.SECOND, language='zh')
    result = inference.transcribe(main.Job(main.Payload(**payload)), payload)
    assert result['segments'][0]['text'] == '你好'

    key = f'asr-v4-{models.digest(audio)}-zh-dual-{inference.SECOND}'
    assert len(str(root / 'assets-cache' / key / '0.json')) > 260
    cache = inference.transcription_cache(key)
    try:
        assert [file.name for file in cache.iterdir()] == ['0.json']
        monkeypatch.setattr(inference.pool, 'load', lambda *a: pytest.fail('Should use cached transcript'))
        assert inference.transcribe(main.Job(main.Payload(**payload)), payload) == result
    finally:
        (cache / '0.json').unlink(missing_ok=True)
        cache.rmdir()


def test_bad_model_never_activated(tmp_path):
    from app.models import fetch
    source=tmp_path/'bad'
    source.write_bytes(b'bad')
    dest=tmp_path/'weight'
    with pytest.raises(ValueError):
        fetch(source.as_uri(),dest,dict(size=3,sha256='0'*64),lambda _:None,lambda:None)
    assert not dest.exists()
