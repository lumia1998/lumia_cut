import time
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


def test_bad_model_never_activated(tmp_path):
    from app.models import fetch
    source=tmp_path/'bad'
    source.write_bytes(b'bad')
    dest=tmp_path/'weight'
    with pytest.raises(ValueError):
        fetch(source.as_uri(),dest,dict(size=3,sha256='0'*64),lambda _:None,lambda:None)
    assert not dest.exists()
