import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { copyFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { SECOND, sourceUrl } from '@lumia/core-schema'
import { seconds } from './media'
import lock from '../../../../vendor/yt-dlp.json'

export function danmakuHeat(xml: string, duration: number) {
  const bins = new Map<number, number>()
  for (const match of xml.matchAll(/<d\s+p="(\d+(?:\.\d+)?),/g)) {
    const at = Number(match[1])
    if (at >= duration) continue
    const bucket = Math.floor(at / 3) * 3
    bins.set(bucket, (bins.get(bucket) ?? 0) + 1)
  }
  const peak = Math.max(1, ...bins.values())
  return [...bins].map(([start_time, count]) => ({
    start_time,
    end_time: Math.min(duration, start_time + 3),
    value: count / peak,
    reason: '弹幕热度',
  }))
}

async function comments(url: string, duration: number, signal: AbortSignal) {
  if (!/^https:\/\/comment\.bilibili\.com\/\d+\.xml$/.test(url)) return []
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
  })
  if (!response.ok || !response.body) return []
  const reader = response.body.getReader()
  const data: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 4 * 1024 * 1024) return []
      data.push(Buffer.from(value))
    }
    return danmakuHeat(Buffer.concat(data).toString(), duration)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export function section(start: number, end: number, duration: number) {
  const from = Math.max(0, start - 2 * SECOND)
  const until = Math.min(duration, end + 2 * SECOND)
  return { from, until, range: '*' + seconds(from) + '-' + seconds(until), trim: start - from }
}
export class Links {
  private running = false
  constructor(
    private python: () => string,
    private ffmpeg: string,
  ) {}
  private async run(
    dir: string,
    url: string,
    cookie: string | undefined,
    args: string[],
    signal: AbortSignal,
  ) {
    const link = sourceUrl.parse(url)
    if (this.running) throw Error('已有链接任务正在运行')
    this.running = true
    try {
      if (cookie) {
        if ((await stat(cookie)).size > 8 * 1024 * 1024) throw Error('Cookies 文件过大')
        await copyFile(cookie, join(dir, 'cookies.txt'))
      }
      const params = [
        '-I',
        '-X',
        'utf8',
        '-c',
        'import sys,yt_dlp,yt_dlp.version; expected=sys.argv.pop(1);sys.exit(2) if yt_dlp.version.__version__!=expected else yt_dlp.main()',
        lock.version,
        '--ignore-config',
        '--no-playlist',
        '--no-warnings',
        '--no-progress',
        '--no-cache-dir',
        '--socket-timeout',
        '12',
        '--retries',
        '1',
        '--extractor-retries',
        '1',
        '--concurrent-fragments',
        '1',
        '--ffmpeg-location',
        this.ffmpeg,
        ...(cookie ? ['--cookies', 'cookies.txt'] : []),
        ...args,
        '--',
        link,
      ]
      signal.throwIfAborted()
      const binary = this.python()
      return await new Promise<string>((res, rej) => {
        const proc = spawn(binary, params, {
          cwd: dir,
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let out = '',
          stderr = '',
          failure = ''
        const stop = () => {
          if (!proc.pid || proc.exitCode !== null) return
          if (process.platform === 'win32')
            spawn('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], {
              windowsHide: true,
              stdio: 'ignore',
            }).on('error', () => proc.kill())
          else proc.kill()
        }
        const timeout = setTimeout(() => {
          failure = '链接任务超时'
          stop()
        }, 120000)
        signal.addEventListener('abort', stop, { once: true })
        proc.stdout.setEncoding('utf8').on('data', (chunk) => {
          if (out.length > 4000000) {
            failure = '元数据过大'
            stop()
          } else out += chunk
        })
        proc.stderr.setEncoding('utf8').on('data', (chunk) => {
          stderr = (stderr + chunk).slice(-2000)
        })
        proc.on('error', () => {
          failure = '无法启动 yt-dlp'
        })
        proc.on('close', (code) => {
          clearTimeout(timeout)
          signal.removeEventListener('abort', stop)
          if (signal.aborted) return rej(Error('已取消'))
          if (code === 0 && !failure) return res(out)
          const reason = /sign in|login|cookie/i.test(stderr)
            ? '该链接需要登录'
            : /private|unavailable/i.test(stderr)
              ? '视频不可用'
              : '链接提取失败'
          rej(Error((failure || reason) + '，请检查链接或使用本地导入'))
        })
      })
    } finally {
      this.running = false
    }
  }
  async metadata(
    dir: string,
    url: string,
    cookie: string | undefined,
    signal: AbortSignal,
    withHeat = true,
  ) {
    const isBili = withHeat && /(^|\.)(bilibili\.com|b23\.tv)$/i.test(new URL(url).hostname)
    const read = (danmaku: boolean) =>
      this.run(
        dir,
        url,
        cookie,
        [
          '--simulate',
          '--skip-download',
          ...(danmaku ? ['--write-subs', '--sub-langs', 'danmaku'] : []),
          '--print',
          '%(.{title,duration,heatmap,extractor_key,subtitles.danmaku.0.url})j',
        ],
        signal,
      )
    const data = await read(isBili).catch((error) => {
      if (!isBili || signal.aborted) throw error
      return read(false)
    })
    const parsed = z
      .object({
        title: z.string(),
        duration: z.number().positive().max(86400),
        extractor_key: z.string().optional(),
        'subtitles.danmaku.0.url': z.string().nullish(),
        heatmap: z
          .array(z.object({ start_time: z.number(), end_time: z.number(), value: z.number() }))
          .nullish(),
      })
      .parse(JSON.parse(data.trim()))
    const commentUrl = parsed['subtitles.danmaku.0.url']
    const heat = parsed.heatmap ?? []
    if (isBili && commentUrl) {
      const density = await comments(commentUrl, parsed.duration, signal).catch(() => {
        signal.throwIfAborted()
        return []
      })
      heat.push(...density)
    }
    return {
      name: parsed.title.slice(0, 180),
      duration: Math.round(parsed.duration * SECOND),
      platform: parsed.extractor_key ?? '网络视频',
      heat,
    }
  }
  async download(
    dir: string,
    url: string,
    cookie: string | undefined,
    start: number,
    end: number,
    duration: number,
    signal: AbortSignal,
  ) {
    const span = section(start, end, duration)
    if (span.until <= span.from || span.until - span.from > 35 * SECOND) throw Error('下载区间无效')
    const file = join(dir, 'partial.mp4')
    await this.run(
      dir,
      url,
      cookie,
      [
        '--no-simulate',
        '--quiet',
        '--download-sections',
        span.range,
        '--force-keyframes-at-cuts',
        '--max-filesize',
        '150M',
        '-f',
        'b[height<=480][ext=mp4]/bv[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=720]/bv[height<=720]+ba',
        '--merge-output-format',
        'mp4',
        '-o',
        'partial.mp4',
      ],
      signal,
    )
    if (!(await stat(file)).size) throw Error('下载片段为空，请使用本地导入')
    return { file, trim: span.trim }
  }
}
