import hmac
import os
import queue
import socket
import threading
import time
import uuid
from contextlib import asynccontextmanager
from typing import Literal
from fastapi import FastAPI,Request,HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from .models import inventory, pool, manage, model_directory

TOKEN=os.environ.get('LUMIA_TOKEN','')
ORIGIN='lumia://desktop'
PRIORITY={'voice':0,'transcribe':2,'chat':1,'analyze':3,'cutout':1}
PRIORITY.update({'analyze-shot':3,'separate-audio':3,'semantic-index':3,'semantic-search':2})
PRIORITY.update({'auto-reframe':2,'track-object':2,'video-matting':3,'inpaint-frame':2,'track-face':2})
MODEL_TASKS = ('prepare-model', 'verify-model', 'move-models', 'clear-models')
PRIORITY.update(dict.fromkeys(MODEL_TASKS, 2))
pending=queue.PriorityQueue(maxsize=32)
jobs={}


class Payload(BaseModel):
    model_config=ConfigDict(extra='forbid')
    type:Literal['voice','transcribe','analyze','chat','cutout','analyze-shot','separate-audio','semantic-index','semantic-search','auto-reframe','track-object','video-matting','inpaint-frame','track-face','prepare-model','verify-model','move-models','clear-models']
    item:str=Field(default='',max_length=80)
    name:str=Field(default='',max_length=180)
    skill:str=Field(default='',max_length=80)
    file:str=Field(default='',max_length=180)
    output:str=Field(default='',max_length=32767)
    ffmpeg:str=Field(default='',max_length=32767)
    pcm:str=Field(default='',max_length=2560000)
    path:str=Field(default='',max_length=32767)
    duration:int=Field(default=0,ge=0,le=10368000000)
    language:Literal['auto','zh','en']='auto'
    text:str=Field(default='',max_length=500000)


class Cancelled(Exception):
    pass


class Job:
    def __init__(self,payload):
        self.id=uuid.uuid4().hex
        self.payload=payload
        self.cancel=threading.Event()
        self.data=dict(id=self.id,kind=payload.type,status='queued',stage='等待中',progress=0)
        self.finished=0

    def check(self):
        if self.cancel.is_set():
            raise Cancelled()

    def report(self,progress,stage):
        self.check()
        self.data.update(progress=min(0.99,progress),stage=stage)

    def yield_voice(self):
        while not pending.empty():
            with pending.mutex:
                if not pending.queue or pending.queue[0][0]!=0:
                    return
            execute(pending.get_nowait()[2])
            pending.task_done()


def execute(job):
    try:
        job.check()
        job.data.update(status='running',stage='正在处理')
        if job.payload.type in MODEL_TASKS:
            result = manage(job, job.payload.model_dump())
        else:
            from .inference import run
            result=run(job,job.payload.model_dump())
            job.check()
        job.data.update(status='succeeded',progress=1,stage='已完成',result=result)
    except Cancelled:
        job.data.update(status='cancelled',stage='已取消')
    except Exception as error:
        job.data.update(status='failed',stage='处理失败',message=str(error)[:550] or type(error).__name__)
    finally:
        job.payload=None
        job.finished=pool.used=time.monotonic()


def worker(stop):
    while not stop.is_set():
        try:
            entry=pending.get(timeout=.5)
        except queue.Empty:
            if pool.models and time.monotonic()-pool.used>=60:
                pool.unload()
            continue
        with pool.lock:
            execute(entry[2])
        pending.task_done()


@asynccontextmanager
async def lifetime(app):
    stop=threading.Event()
    threading.Thread(target=worker,args=(stop,),daemon=True).start()
    yield
    stop.set()


app=FastAPI(lifespan=lifetime,docs_url=None,redoc_url=None,openapi_url=None)


@app.middleware('http')
async def auth(request:Request,call_next):
    valid=TOKEN and hmac.compare_digest(request.headers.get('authorization','').encode(),('Bearer '+TOKEN).encode())
    if not valid or request.headers.get('origin')!=ORIGIN:
        return JSONResponse({'detail':'unauthorized'},403)
    if int(request.headers.get('content-length','0'))>3000000:
        return JSONResponse({'detail':'请求过大'},413)
    return await call_next(request)


@app.get('/health')
async def health():
    return dict(status='ok',pid=os.getpid(),loaded=list(pool.models))


@app.get('/models')
async def models():
    return inventory()


@app.get('/runtime')
def runtime():
    from .matting import devices
    return dict(modelDirectory=str(model_directory()), devices=devices(), models=inventory())


class DownloadSettings(BaseModel):
    model_config = ConfigDict(extra='forbid')
    mirror: str = Field(max_length=300)
    proxy: str = Field(max_length=300)


@app.post('/download-settings')
async def configure_downloads(settings: DownloadSettings):
    os.environ['LUMIA_HF_MIRROR'] = settings.mirror
    os.environ['LUMIA_PROXY'] = settings.proxy
    return {'ok': True}


@app.post('/jobs')
@app.post('/voice/command')
@app.post('/transcribe')
@app.post('/cutout')
@app.post('/analyze-shot')
@app.post('/separate-audio')
@app.post('/semantic-index')
@app.post('/semantic-search')
async def submit(payload:Payload,request:Request):
    required = 'voice' if request.url.path=='/voice/command' else request.url.path.lstrip('/')
    if required=='jobs':
        required=None
    if required and required!=payload.type:
        raise HTTPException(422,'任务类型不匹配')
    if pending.full():
        raise HTTPException(429,'队列已满')
    for key,value in list(jobs.items()):
        if value.finished and time.monotonic()-value.finished>300:
            del jobs[key]
    job=Job(payload)
    jobs[job.id]=job
    pending.put_nowait((PRIORITY[payload.type],time.monotonic_ns(),job))
    return {'id':job.id}


def get_job(key):
    if key not in jobs:
        raise HTTPException(404,'找不到任务')
    return jobs[key]


@app.get('/jobs/{key}')
async def status(key:str):
    return get_job(key).data.copy()


@app.post('/jobs/{key}/cancel')
async def cancel(key:str):
    job=get_job(key)
    if not job.finished:
        job.cancel.set()
        if job.data['status']=='queued':
            job.data.update(status='cancelled',stage='已取消')
    return job.data.copy()


def serve():
    import uvicorn
    if not TOKEN:
        raise SystemExit('需要 LUMIA_TOKEN')
    sock=socket.socket()
    sock.bind(('127.0.0.1',0))
    print('PORT='+str(sock.getsockname()[1]),flush=True)
    if os.environ.get('LUMIA_PARENT'):
        def watch():
            import multiprocessing.connection
            from multiprocessing.reduction import _winapi
            handle=_winapi.OpenProcess(_winapi.SYNCHRONIZE,False,int(os.environ['LUMIA_PARENT']))
            multiprocessing.connection.wait([handle])
            os._exit(0)
        threading.Thread(target=watch,daemon=True).start()
    server=uvicorn.Server(uvicorn.Config(app,host='127.0.0.1',log_level='warning',access_log=False))
    server.run(sockets=[sock])


if __name__=='__main__':
    serve()
