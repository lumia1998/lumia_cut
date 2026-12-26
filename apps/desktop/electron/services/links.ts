import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { copyFile, stat } from 'node:fs/promises'
import { z } from 'zod'
import { SECOND, sourceUrl, type PlaylistEntry } from '@lumia/core-schema'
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
    private proxy?: () => string | undefined,
  ) {}

  private async run(
    dir: string,
    url: string,
    cookie: string | undefined,
    args: string[],
    signal: AbortSignal,
    allowPlaylist = false,
  ) {
    const link = sourceUrl.parse(url)
    if (this.running) throw Error('已有链接任务正在运行')
    this.running = true
    try {
      if (cookie) {
        if ((await stat(cookie)).size > 8 * 1024 * 1024) throw Error('Cookies 文件过大')
        await copyFile(cookie, join(dir, 'cookies.txt'))
      }
      const proxyUrl = this.proxy?.()?.trim()
      // Allow current or newer yt-dlp versions without hard-crashing when users update yt-dlp
      const runner =
        'import sys,yt_dlp,yt_dlp.version; min_ver=sys.argv.pop(1); ' +
        'sys.stderr.write("yt-dlp "+yt_dlp.version.__version__+" (lock "+min_ver+")\\n") if yt_dlp.version.__version__!=min_ver else None; ' +
        'yt_dlp.main()'
      const params = [
        '-I',
        '-X',
        'utf8',
        '-c',
        runner,
        lock.version,
        '--ignore-config',
        ...(allowPlaylist ? [] : ['--no-playlist']),
        '--no-warnings',
        '--no-progress',
        '--no-cache-dir',
        '--socket-timeout',
        '15',
        '--retries',
        '2',
        '--extractor-retries',
        '2',
        '--concurrent-fragments',
        '2',
        '--ffmpeg-location',
        this.ffmpeg,
        ...(proxyUrl ? ['--proxy', proxyUrl] : []),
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
        }, 180000)
        signal.addEventListener('abort', stop, { once: true })
        proc.stdout.setEncoding('utf8').on('data', (chunk) => {
          if (out.length > 8000000) {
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
            ? '该链接需要登录（可勾选 cookies.txt）'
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

  async playlist(
    dir: string,
    url: string,
    cookie: string | undefined,
    signal: AbortSignal,
  ): Promise<PlaylistEntry[]> {
    const raw = await this.run(
      dir,
      url,
      cookie,
      ['--flat-playlist', '--playlist-end', '15', '--dump-single-json'],
      signal,
      true,
    )
    const parsed = JSON.parse(raw.trim()) as {
      entries?: { title?: string; url?: string; webpage_url?: string; id?: string; duration?: number }[]
      title?: string
      webpage_url?: string
      duration?: number
    }
    if (!Array.isArray(parsed.entries) || !parsed.entries.length) {
      return parsed.webpage_url
        ? [{ title: parsed.title || '视频', url: parsed.webpage_url, duration: parsed.duration }]
        : []
    }
    return parsed.entries
      .map((entry) => {
        const entryUrl = entry.webpage_url || entry.url || ''
        if (!/^https?:\/\//i.test(entryUrl)) return null
        return {
          title: (entry.title || entry.id || '视频').slice(0, 180),
          url: entryUrl,
          duration: typeof entry.duration === 'number' ? entry.duration : undefined,
        }
      })
      .filter((e): e is NonNullable<typeof e> => e !== null)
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
    maxSeconds = 35,
  ) {
    const span = section(start, end, duration)
    if (span.until <= span.from || span.until - span.from > maxSeconds * SECOND) throw Error('下载区间无效')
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
        maxSeconds > 60 ? '600M' : '200M',
        '-f',
        'b[height<=720][ext=mp4]/bv[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=1080]/bv[height<=1080]+ba/b[height<=480]',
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
