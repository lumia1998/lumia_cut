import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { copyFile, rm, stat } from 'node:fs/promises'
import { z } from 'zod'
import { SECOND, sourceUrl, type PlaylistEntry } from '@lumia/core-schema'
import { seconds, type Progress } from './media'
import lock from '../../../../vendor/yt-dlp.json'

function isYouTube(url: string) {
  return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(new URL(url).hostname)
}

export function linkFailure(stderr: string) {
  // An earlier warning may suggest cookies even when the actual failure is unrelated.
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const reason = lines.findLast((line) => /^ERROR:/i.test(line)) ?? lines.at(-1) ?? ''
  if (/confirm.*(?:bot|robot)|captcha|human verification|人机验证/i.test(reason)) return '站点要求人机验证，请在浏览器中查看该视频'
  if (/no supported javascript runtime|javascript runtime (?:unavailable|not found)|no javascript runtime/i.test(reason))
    return '缺少可用的 JavaScript 运行环境，请检查应用安装文件'
  if (/netscape|invalid cookie|cookie.*(?:format|parse)|failed to load cookies/i.test(reason)) return '无法读取 cookies.txt，请检查文件格式'
  if (/429|too many requests|rate.limit/i.test(reason)) return '站点请求过于频繁，请稍后重试'
  if (/timed? out|timeout|connection (?:reset|refused|aborted)|unable to connect|name resolution|failed to resolve|network is unreachable/i.test(reason))
    return '链接访问超时或网络不可达'
  if (/geo.restricted|not available in (?:your|this)|country|地区限制/i.test(reason)) return '该视频在当前地区不可用'
  if (/private video|members.only|premium.only|permission|付费|会员专享/i.test(reason)) return '该视频有访问权限限制'
  if (/403|forbidden/i.test(reason)) return '站点拒绝访问（HTTP 403）'
  if (/sign in|log[ -]?in required|requires? (?:a )?log[ -]?in|please log[ -]?in|authentication required|需要登录/i.test(reason))
    return '该链接需要登录（可勾选 cookies.txt）'
  if (/unavailable|removed|deleted|not available|404/i.test(reason)) return '视频不可用'
  return '链接提取失败'
}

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
    private node = 'node',
  ) {}

  private async run(
    dir: string,
    url: string,
    cookie: string | undefined,
    args: string[],
    signal: AbortSignal,
    allowPlaylist = false,
    downloadProgress?: Progress,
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
        ...(isYouTube(link) ? ['--js-runtimes', this.node === 'node' ? 'node' : 'node:' + this.node] : []),
        ...(allowPlaylist ? [] : ['--no-playlist']),
        '--no-warnings',
        ...(downloadProgress
          ? ['--progress', '--newline', '--progress-delta', '0.3', '--progress-template',
              'download:LUMIA %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s']
          : ['--no-progress']),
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
        // Long downloads use a stall timeout. Keep only the final metadata in memory.
        const processLine = (line: string) => {
          if (line.startsWith('LUMIA ')) {
            timeout.refresh()
            const [received, total, estimated] = line.slice(6).trim().split(/\s+/).map(Number)
            const bytes = total || estimated
            if (received > 0) downloadProgress?.(bytes ? Math.min(0.99, received / bytes) : 0,
              '下载完整视频 · ' + (received / 1048576).toFixed(1) + ' MiB')
          } else if (line.startsWith('RESULT ')) out = line.slice(7)
        }
        const lineReader = () => {
          let pending = ''
          return (chunk: string) => {
            const lines = (pending + chunk).split(/\r?\n/)
            pending = (lines.pop() ?? '').slice(-65536)
            for (const line of lines) processLine(line)
          }
        }
        const readOut = lineReader()
        const readErr = lineReader()
        signal.addEventListener('abort', stop, { once: true })
        proc.stdout.setEncoding('utf8').on('data', (chunk) => {
          if (downloadProgress) readOut(chunk)
          else if (out.length > 8000000) {
            failure = '元数据过大'
            stop()
          } else out += chunk
        })
        proc.stderr.setEncoding('utf8').on('data', (chunk) => {
          if (downloadProgress) readErr(chunk)
          stderr = (stderr + chunk).slice(-2000)
        })
        proc.once('error', () => {
          clearTimeout(timeout)
          signal.removeEventListener('abort', stop)
          rej(Error('无法启动 yt-dlp，请检查本地运行库和工程目录长度，或改用本地导入'))
        })
        proc.on('close', (code) => {
          clearTimeout(timeout)
          signal.removeEventListener('abort', stop)
          if (signal.aborted) return rej(Error('已取消'))
          if (code === 0 && !failure) return res(out)
          rej(Error((failure || linkFailure(stderr)) + '，也可使用本地导入'))
        })
      })
    } finally {
      if (cookie) await rm(join(dir, 'cookies.txt'), { force: true, maxRetries: 3 }).catch(() => {})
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

  async downloadFull(dir: string, url: string, cookie: string | undefined, signal: AbortSignal, report: Progress) {
    // YouTube may advertise an unavailable HLS rendition above working direct streams.
    // Check the selected streams and prefer resumable HTTPS at the same size and fps.
    const result = await this.run(dir, url, cookie, [
      '--no-simulate', '--quiet', '--continue', '--part', '--abort-on-unavailable-fragments',
      '--match-filter', '!is_live', '--print', 'after_move:RESULT %(.{title,duration})j',
      ...(isYouTube(url) ? ['--check-formats', '-S', 'lang,res,fps,hdr:12,proto,vcodec:h264'] : []),
      '-f', 'bv[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv+ba/b',
      '--merge-output-format', 'mp4', '--remux-video', 'mp4', '-o', 'video.%(ext)s',
    ], signal, false, report)
    if (!result) throw Error('无法下载完整视频，请检查链接是否为可用的录播视频')
    const meta = z.object({ title: z.string(), duration: z.number().nullish() }).parse(JSON.parse(result))
    const file = join(dir, 'video.mp4')
    if (!(await stat(file)).size) throw Error('下载的视频为空')
    return { file, name: meta.title.slice(0, 176) + '.mp4', duration: meta.duration }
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
