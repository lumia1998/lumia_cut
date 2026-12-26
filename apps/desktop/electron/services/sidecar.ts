import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { aiJob, aiResult, type AiInput, type AiJob, type AiStatus, type MediaAsset } from '@lumia/core-schema'
import { inputFile, withTemp } from './media'
import type { MediaTools } from './tools'

export class Sidecar {
  private child?: ChildProcessWithoutNullStreams
  private address = ''
  private token = ''
  private boot?: Promise<void>
  private stopping = false
  private restarts = 0
  private active = new Map<string, AbortController>()
  constructor(
    readonly dir: string,
    readonly root: string,
    readonly emit: (job: AiJob) => void,
    readonly log: (error: unknown) => void,
    readonly extraEnv?: () => Record<string, string>,
  ) {}
  get state() {
    return this.address ? ('ready' as const) : this.boot ? ('starting' as const) : ('offline' as const)
  }
  private async request(path: string, body?: unknown, timeout = 15000) {
    if (!this.address) throw Error('本地 AI 服务已中断，请重试')
    const response = await fetch(this.address + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + this.token,
        Origin: 'lumia://desktop',
        'Content-Type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    })
    if (!response.ok) throw Error('本地 AI 请求失败 ' + response.status)
    return response.json()
  }
  async models(): Promise<AiStatus['models']> {
    if (this.stopping || !this.address) return []
    const address = this.address
    try {
      return await this.request('/models')
    } catch (error) {
      if (this.stopping || address !== this.address || this.child?.exitCode !== null) return []
      throw error
    }
  }
  async start() {
    if (this.boot) return this.boot
    if (this.address) return
    this.boot = this.spawnService().finally(() => {
      this.boot = undefined
    })
    return this.boot
  }
  python() {
    const python = join(this.dir, '.venv/Scripts/python.exe')
    const runtime = join(this.dir, 'runtime/python.exe')
    const custom = process.env.LUMIA_SIDECAR_PYTHON ?? ''
    const binary = [runtime, python, custom].find((p) => p && existsSync(p))
    if (!binary)
      throw Error(
        '请在项目根目录运行 pnpm sidecar:setup 安装本地 AI 依赖（打包版请放置 resources/ai-sidecar/runtime）',
      )
    return binary
  }
  private async spawnService() {
    const binary = this.python()
    this.token = randomBytes(32).toString('hex')
    const extra = this.extraEnv?.() ?? {}
    const child = spawn(binary, ['-u', '-m', 'app.main'], {
      cwd: this.dir,
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        ...extra,
        LUMIA_ROOT: this.root,
        LUMIA_TOKEN: this.token,
        LUMIA_PARENT: String(process.pid),
        PYTHONUTF8: '1',
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONNOUSERSITE: '1',
      },
    })
    this.child = child
    let logs = ''
    let ready = false
    child.stderr.on('data', (chunk) => {
      logs = (logs + String(chunk)).slice(-2500)
      if (process.env.LUMIA_TRACE === '1') console.error(String(chunk).slice(-600))
    })
    child.once('exit', () => {
      if (this.child !== child) return
      this.child = undefined
      this.address = ''
      if (!this.stopping && ready) {
        this.log('本地 AI 进程已退出')
        if (this.restarts++ < 3)
          setTimeout(() => {
            if (!this.stopping) this.start().catch(this.log)
          }, 500)
      }
    })
    try {
      const port = await new Promise<number>((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error('本地 AI 启动超时')), 25000)
        let output = ''
        child.stdout.on('data', (data) => {
          output = (output + String(data)).slice(-1024)
          const match = output.match(/PORT=(\d+)\r?\n/)
          if (match) {
            clearTimeout(timeout)
            resolve(Number(match[1]))
          }
        })
        child.once('exit', () => {
          clearTimeout(timeout)
          reject(Error('本地 AI 启动失败 ' + logs.slice(-350)))
        })
        child.once('error', (error) => {
          clearTimeout(timeout)
          reject(error)
        })
      })
      this.address = 'http://127.0.0.1:' + port
      for (let i = 0; i < 80; i++) {
        if (child.exitCode !== null) break
        const health = await this.request('/health', undefined, 1500).catch(() => null)
        if (health?.status === 'ok') {
          ready = true
          return
        }
        await wait(100)
      }
      throw Error('本地 AI 健康检查失败')
    } catch (error) {
      this.address = ''
      child.kill()
      throw error
    }
  }
  stop() {
    this.stopping = true
    this.active.forEach((controller) => controller.abort())
    this.child?.kill()
  }
  cancel(id: string) {
    this.active.get(id)?.abort()
  }
  async process(payload: Record<string, unknown>, signal: AbortSignal, report: (p: number, s: string) => void) {
    await this.start()
    signal.throwIfAborted()
    const { id } = await this.request('/jobs', payload)
    const endpoint = '/jobs/' + id
    const started = Date.now()
    try {
      while (Date.now() - started < 3600000) {
        signal.throwIfAborted()
        const job = await this.request(endpoint)
        if (job.status === 'succeeded') return job.result
        if (job.status === 'failed' || job.status === 'cancelled') throw Error(job.message || job.stage)
        report(job.progress, job.stage)
        await wait(250, undefined, { signal })
      }
      throw Error('本地分析超时')
    } finally {
      if (signal.aborted || Date.now() - started >= 3600000)
        await this.request(endpoint + '/cancel', {}).catch(() => {})
    }
  }
  submit(
    input: AiInput,
    tools: MediaTools,
    directory: string,
    source?: MediaAsset,
    remote?: (
      signal: AbortSignal,
      report: (progress: number, stage: string, extra?: { trace?: string[]; partial?: string }) => void,
    ) => Promise<AiJob['result']>,
    citations: string[] = [],
  ) {
    const id = randomUUID()
    const controller = new AbortController()
    this.active.set(id, controller)
    const signal = controller.signal
    const send = (status: AiJob['status'], stage: string, progress: number, extra: Partial<AiJob> = {}) =>
      this.emit({ id, kind: input.type, status, stage, progress, ...extra })
    const dispatch = async (payload: unknown) => {
      signal.throwIfAborted()
      await this.start()
      signal.throwIfAborted()
      const response = await this.request('/jobs', payload)
      const endpoint = '/jobs/' + response.id
      const address = this.address
      const started = Date.now()
      try {
        while (Date.now() - started < 12 * 3600000) {
          signal.throwIfAborted()
          if (this.address !== address) throw Error('本地 AI 服务已重启，请重新提交')
          const job = aiJob.parse(await this.request(endpoint))
          if (job.status === 'failed') throw Error(job.message || job.stage)
          if (job.status === 'succeeded') return aiResult.parse(job.result)
          if (job.status === 'cancelled') throw Error('已取消')
          send(job.status, job.stage, job.progress)
          await wait(input.type === 'voice' ? 60 : 300, undefined, { signal })
        }
        throw Error('AI 任务超时')
      } finally {
        if ((signal.aborted || Date.now() - started >= 12 * 3600000) && this.address === address)
          await this.request(endpoint + '/cancel', {}).catch(() => {})
      }
    }
    const work = async () => {
      send('running', remote ? '连接 AI Agent' : '准备本地服务', 0)
      if (remote) return remote(signal, (progress, stage, extra) => send('running', stage, progress, extra))
      if (input.type === 'voice')
        return dispatch({ type: 'voice', pcm: Buffer.from(input.pcm).toString('base64') })
      if (input.type === 'transcribe') {
        if (!source?.hasAudio) throw Error('所选素材没有音轨')
        await tools.verify()
        send('running', '提取音频', 0)
        return withTemp(join(directory, 'cache'), async (dir) => {
          const path = join(dir, 'speech.wav')
          await tools.ffmpeg(
            ['-v', 'error', ...inputFile(source.sourcePath), '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', path],
            { cwd: dir, signal },
          )
          return dispatch({
            type: 'transcribe',
            path,
            language: input.language,
            duration: source.durationTicks,
          })
        })
      }
      return dispatch({ type: input.type, text: input.text })
    }
    void work()
      .then((result) => {
        signal.throwIfAborted()
        this.restarts = 0
        send('succeeded', '完成', 1, { result, citations })
      })
      .catch((error) => {
        if (signal.aborted) send('cancelled', '已取消', 0)
        else {
          this.log(error)
          send('failed', '处理失败', 0, { message: String(error).slice(0, 450) })
        }
      })
      .finally(() => this.active.delete(id))
    return id
  }
}
