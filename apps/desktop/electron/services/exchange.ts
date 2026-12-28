import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { stat, rename } from 'node:fs/promises'
import { dialog, type BrowserWindow } from 'electron'
import { z } from 'zod'
import {
  canvas,
  duration,
  lanes,
  initialTransform,
  transform,
  ticks,
  rates,
  importedTimeline,
  timelinePreview,
  project,
  type CanvasSize,
  type Project,
  type MediaAsset,
  type ExchangeFormat,
  type TimelinePreview,
  type ProxySize,
} from '@lumia/core-schema'
import { makeTrack, createProject } from '@lumia/editor-core'
import { importOne, withTemp, formats } from './media'
import type { MediaTools } from './tools'
import type { Task } from './studioMedia'

const parsed = z.object({
  name: z.string().nullish(),
  rate: z.number().positive(),
  width: z.number().positive().optional(),
  height: z.number().positive(),
  warnings: z.array(z.string()).default([]),
  marks: z.array(z.object({ at: ticks, duration: ticks, note: z.string().max(500) })),
  tracks: z
    .array(
      z.object({
        kind: z.enum(['video', 'audio']),
        muted: z.boolean().default(false),
        hidden: z.boolean().default(false),
        clips: z
          .array(
            z.object({
              path: z.string().min(1).max(32767),
              start: ticks,
              duration: ticks.positive(),
              in: ticks,
              speed: z.number().min(0.1).max(8).optional(),
              reversed: z.boolean().optional(),
              transform: transform.partial().default({}),
            }),
          )
          .max(10000),
      }),
    )
    .max(200),
})
interface Host {
  window: () => BrowserWindow
  directory: () => string
  tools: MediaTools
  files: Map<string, MediaAsset>
  ai: { python(): string; dir: string }
}
async function available(path: string) {
  return (await stat(path).catch(() => null))?.isFile() ?? false
}
function matchCanvas(width: number | undefined, height: number): CanvasSize {
  const w = width ?? Math.round((height * 16) / 9)
  const exact = canvas.safeParse({ width: w, height })
  if (exact.success) return exact.data
  if (height > w) {
    if (w >= 2000) return { width: 2160, height: 3840 }
    if (w >= 1000) return { width: 1080, height: 1920 }
    return { width: 720, height: 1280 }
  }
  if (Math.abs(w - height) < 20) return { width: 1080, height: 1080 }
  if (Math.abs(w / height - 4 / 3) < 0.08) return { width: 1440, height: 1080 }
  if (height >= 2000) return { width: 3840, height: 2160 }
  if (height >= 1000) return { width: 1920, height: 1080 }
  return { width: 1280, height: 720 }
}

export class Exchange {
  private pending?: { preview: TimelinePreview; data: z.infer<typeof parsed>; paths: string[] }
  constructor(private host: Host) {}
  private convert(format: ExchangeFormat, path: string, task: Task, input?: unknown) {
    task.signal.throwIfAborted()
    const proc = spawn(
      this.host.ai.python(),
      [
        '-I',
        '-B',
        '-X',
        'utf8',
        join(this.host.ai.dir, 'app', 'exchange.py'),
        input ? 'write' : 'read',
        format,
        path,
      ],
      { windowsHide: true, timeout: 120000, signal: task.signal },
    )
    return new Promise<string>((accept, reject) => {
      let output = '',
        message = ''
      proc.stdout.setEncoding('utf8').on('data', (chunk) => {
        output += chunk
        if (output.length > 16000000) proc.kill()
      })
      proc.stderr.setEncoding('utf8').on('data', (chunk) => {
        message = (message + chunk).slice(-500)
      })
      proc.on('error', reject)
      proc.stdin.on('error', () => {})
      proc.on('close', (code) => (code === 0 ? accept(output) : reject(Error(message || '时间线转换失败'))))
      proc.stdin.end(JSON.stringify(input))
    })
  }
  async write(p: Project, format: ExchangeFormat, task: Task) {
    const assets = new Map(p.assets.map((a) => [a.id, a]))
    const warnings = new Set<string>()
    const tracks = lanes(p.tracks)
      .filter((l) => l.clips.length)
      .flatMap((l) => {
        if (l.kind !== 'video' && l.kind !== 'audio') {
          warnings.add('文字和图形轨道已略过')
          return []
        }
        if (format === 'jianying' && l.hidden) {
          warnings.add('隐藏轨道已略过')
          return []
        }
        const clips = l.clips
          .map((c) => {
            if (!('assetId' in c)) throw Error('无效的媒体片段')
            const a = assets.get(c.assetId)!
            if (
              c.keyframes?.length ||
              ('stretch' in c && c.stretch && c.stretch.x !== c.stretch.y) ||
              (format !== 'otio' && JSON.stringify(c.transform) !== JSON.stringify(initialTransform))
            )
              warnings.add('部分变换、音量或关键帧需在目标软件中调整')
            return {
              path: a.sourcePath,
              length: a.durationTicks,
              audio: a.hasAudio,
              start: c.start,
              in: c.in,
              duration: c.end - c.start,
              sourceDuration: c.out - c.in,
              speed: 'speed' in c && c.speed ? c.speed : 1,
              reversed: 'reversed' in c ? !!c.reversed : false,
              transform: c.transform,
            }
          })
          .sort((a, b) => a.start - b.start)
        return [{ kind: l.kind, muted: l.muted, hidden: l.hidden, clips }]
      })
    if (!tracks.length) throw Error('请添加视频、图片或音频片段')
    const data = {
      name: p.sceneName,
      rate: p.fps.num / p.fps.den,
      width: p.canvas.width,
      height: p.canvas.height,
      duration: duration(p.tracks),
      marks: p.bookmarks,
      tracks,
    }
    const window = this.host.window()
    const name = p.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80)
    let dest: string
    if (format === 'jianying') {
      const pick = await dialog.showOpenDialog(window, {
        title: '选择草稿父目录',
        properties: ['openDirectory'],
      })
      if (pick.canceled) return {}
      dest = join(pick.filePaths[0], name + '-' + randomUUID().slice(0, 8))
      if (p.bookmarks.length || p.fps.den !== 1) warnings.add('剪映草稿采用整数帧率，略过书签')
    } else {
      const pick = await dialog.showSaveDialog(window, {
        title: '导出时间线',
        defaultPath: name + '.' + format,
        filters: [{ name: format.toUpperCase(), extensions: [format] }],
      })
      if (pick.canceled || !pick.filePath) return {}
      dest = pick.filePath
      if (extname(dest).toLowerCase() !== '.' + format) throw Error('请检查文件扩展名')
    }
    task.report(0.4, '转换时间线')
    await withTemp(dirname(dest), async (temp) => {
      const file = join(temp, 'timeline.' + format)
      await this.convert(format, file, task, data)
      task.signal.throwIfAborted()
      await rename(file, dest)
    })
    return { output: dest, warnings: [...warnings] }
  }
  async read(task: Task) {
    const pick = await dialog.showOpenDialog(this.host.window(), {
      title: '导入时间线',
      properties: ['openFile'],
      filters: [{ name: '时间线或剪映明文草稿', extensions: ['otio', 'fcpxml', 'json'] }],
    })
    if (pick.canceled) return {}
    const file = pick.filePaths[0]
    if ((await stat(file)).size > 16000000) throw Error('时间线文件过大')
    const ext = extname(file).toLowerCase()
    const format = ext === '.otio' ? 'otio' : ext === '.fcpxml' ? 'fcpxml' : 'jianying'
    const data = parsed.parse(JSON.parse(await this.convert(format, file, task)))
    const clips = data.tracks.flatMap((l) => l.clips)
    if (!clips.length) throw Error('时间线为空')
    const paths = [...new Set(clips.map((c) => c.path))]
    if (paths.length > 500) throw Error('单次最多导入 500 个源文件')
    const sources = []
    for (const raw of paths) {
      const path = resolve(dirname(file), raw)
      const local =
        /^[a-z]:[\\/]/i.test(path) &&
        !raw.startsWith('/') &&
        !raw.includes('://') &&
        formats.includes(extname(path).slice(1).toLowerCase())
      sources.push({ path, name: basename(path), missing: !local || !(await available(path)) })
    }
    const fps =
      rates.find((r) => Math.abs(r.num / r.den - data.rate) < 0.05) ??
      rates.reduce((best, r) =>
        Math.abs(r.num / r.den - data.rate) < Math.abs(best.num / best.den - data.rate) ? r : best,
      )
    const matchedCanvas = matchCanvas(data.width, data.height)
    const warnings = [
      '仅导入普通媒体剪辑，外部特效和复杂调整需复核',
      ...data.warnings,
    ]
    const preview = timelinePreview.parse({
      token: randomUUID(),
      format,
      name: data.name || basename(file),
      fps,
      canvas: matchedCanvas,
      trackCount: data.tracks.length,
      clipCount: clips.length,
      duration: Math.max(...clips.map((c) => c.start + c.duration)),
      sources,
      warnings,
    })
    this.pending = { preview, data, paths }
    return { preview }
  }
  async load(token: string, task: Task, proxy?: ProxySize, index?: number) {
    const pending = this.pending
    if (!pending || pending.preview.token !== token) throw Error('请重新选择时间线')
    const { preview, data, paths } = pending
    if (index !== undefined) {
      if (!preview.sources[index]) throw Error('素材不存在')
      const pick = await dialog.showOpenDialog(this.host.window(), {
        title: '重新链接素材',
        properties: ['openFile'],
        filters: [{ name: '媒体', extensions: formats }],
      })
      if (!pick.canceled) {
        const path = pick.filePaths[0]
        preview.sources[index] = { path, name: basename(path), missing: !(await available(path)) }
      }
      return { preview }
    }
    if (!proxy || preview.sources.some((s) => s.missing)) throw Error('请重新链接缺失素材')
    await this.host.tools.verify()
    const p = createProject()
    p.sceneName = preview.name
    p.canvas = preview.canvas
    p.fps = preview.fps
    const media = new Map<string, MediaAsset>()
    for (const [i, s] of preview.sources.entries()) {
      const asset = await importOne(
        this.host.tools,
        this.host.directory(),
        s.path,
        proxy,
        task.signal,
        (v, label) => task.report((i + v) / paths.length, label),
      )
      media.set(paths[i], asset)
      p.assets.push(asset)
    }
    let main = true
    for (const lane of data.tracks) {
      if (!lane.clips.length) continue
      const track = makeTrack(lane.kind)
      track.hidden = lane.hidden
      track.muted = lane.muted
      for (const c of lane.clips) {
        const asset = media.get(c.path)!
        if ((asset.kind === 'audio') !== (lane.kind === 'audio'))
          throw Error('轨道与源文件类型不匹配，请检查 ' + asset.name)
        const spd = c.speed && c.speed !== 1 ? c.speed : undefined
        const sourceLen = spd ? Math.min(asset.durationTicks - c.in, Math.round(c.duration * spd)) : c.duration
        track.clips.push({
          kind: asset.kind,
          id: randomUUID(),
          trackId: track.id,
          assetId: asset.id,
          start: c.start,
          end: c.start + c.duration,
          in: c.in,
          out: Math.min(asset.kind === 'image' ? c.in + c.duration : asset.durationTicks, c.in + sourceLen),
          transform: { ...initialTransform, ...c.transform },
          ...(asset.kind !== 'image' && spd ? { speed: spd } : {}),
          ...(asset.kind !== 'image' && c.reversed ? { reversed: true } : {}),
        })
      }
      track.clips.sort((a, b) => a.start - b.start)
      if (lane.kind === 'audio') p.tracks.audio.push(track)
      else if (main) {
        p.tracks.main = track
        main = false
      } else p.tracks.overlay.push(track)
    }
    p.bookmarks = data.marks.map((mark) => ({ ...mark, id: randomUUID(), color: 'amber' }))
    project.parse(p)
    task.signal.throwIfAborted()
    const imported = importedTimeline.parse({
      scene: { id: p.sceneId, name: p.sceneName, tracks: p.tracks, bookmarks: p.bookmarks },
      assets: p.assets,
      fps: p.fps,
      canvas: p.canvas,
      warnings: preview.warnings,
    })
    for (const a of p.assets) this.host.files.set(a.id, a)
    return { imported }
  }
}
