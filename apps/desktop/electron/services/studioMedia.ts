import { createHash, randomUUID } from 'node:crypto'
import { scanStyle, scanCuts, samplingWindows } from './styleScan'
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import {
  SECOND,
  evidence,
  semanticHit,
  speech,
  ticks,
  type MediaAsset,
  type Reference,
  type StudioCommand,
  type TechniqueAnnotation,
  type Transcript,
} from '@lumia/core-schema'
import { checksum, type MediaTools } from './tools'
import { inputFile, seconds, withTemp, importOne, waveform, type Progress } from './media'
import { Links } from './links'
import type { Sidecar } from './sidecar'
import { archiveEntry, Skills } from './skills'
import type { Online } from './online'
import { vlmAnalysisResult } from './agent'

interface Heat {
  start_time: number
  end_time: number
  value: number
  reason?: string
}
interface Video extends Reference {
  file?: string
  platform: string
  cookie?: string
  heat: Heat[]
  audio: boolean
  assetId?: string
}
export type Task = { signal: AbortSignal; report: Progress }
const step =
  (task: Task, from: number, to: number): Progress =>
  (value, stage) =>
    task.report(from + (to - from) * value, stage)
export function highlights(
  duration: number,
  heat: Heat[],
  cuts: number[],
  transcript?: Transcript,
  peaks?: number[],
  offset = 0,
  span = duration,
) {
  const last = Math.max(0, duration - 5 * SECOND)
  const candidates: { at: number; reason: string; score: number }[] = []
  const add = (at: number, score: number, reason: string) => {
    const start = Math.round(Math.min(last, Math.max(0, at - 2 * SECOND)))
    const existing = candidates.find((c) => Math.abs(c.at - start) < 2 * SECOND)
    if (!existing) candidates.push({ at: start, score, reason })
    else if (!existing.reason.includes(reason)) {
      existing.score += score
      existing.reason += ' / ' + reason
    }
  }
  for (const h of [...heat].sort((a, b) => b.value - a.value).slice(0, 30))
    add(h.start_time * SECOND, 3 * h.value, h.reason ?? '观看热度')
  for (const s of transcript?.segments ?? [])
    add(
      s.start,
      Math.min(2, (s.text.length * SECOND) / (s.end - s.start) / 5) + Number(/[!！?？哈]/.test(s.text)),
      '语音峰值',
    )
  for (const c of cuts) add(c, 1.5, '镜头切换')
  if (peaks)
    peaks
      .map((v, i) => ({ v, i }))
      .sort((a, b) => b.v - a.v)
      .slice(0, 24)
      .filter((s) => s.v > 0.02)
      .forEach(({ i, v }) => add(offset + (i * span) / peaks.length, v, '音量峰值'))
  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((c) => ({ at: c.at, reason: c.reason }))
}
const shotResult = z.object({ cuts: z.array(ticks), transitions: z.array(ticks) })
const stems = ['drums', 'bass', 'other', 'vocals'] as const
export class StudioMedia {
  private videos = new Map<string, Video>()
  private previews = new Map<string, string>()
  private generated = new Set<string>()
  private links: Links
  private fullDownloads = new Set<string>()
  constructor(
    readonly skills: Skills,
    readonly tools: MediaTools,
    readonly ai: Sidecar,
    readonly directory: () => string,
    readonly media: Map<string, MediaAsset>,
    readonly transcripts: () => Transcript[],
    readonly online?: Online,
    node?: string,
  ) {
    this.links = new Links(
      () => ai.python(),
      tools.folder,
      () => online?.settings.proxyUrl,
      node,
    )
  }
  get cache() {
    return join(this.directory(), 'cache')
  }
  getFile(key: string) {
    return this.previews.get(key)
  }
  getReference(id: string): Reference | undefined {
    const v = this.videos.get(id)
    if (!v) return undefined
    return {
      id: v.id,
      name: v.name,
      offset: v.offset,
      duration: v.duration,
      preview: v.preview,
      url: v.url,
      candidates: v.candidates,
    }
  }
  async close() {
    this.previews.clear()
    this.videos.clear()
    await Promise.allSettled([...this.generated].map((path) => rm(path, { force: true })))
    this.generated.clear()
  }
  private previewFile(name: string) {
    const path = join(this.cache, name)
    this.generated.add(path)
    return path
  }
  private register(file: string) {
    const key = randomUUID()
    this.previews.set(key, file)
    return key
  }
  private async clip(input: string, output: string, at: number, length: number, signal: AbortSignal, cwd = this.cache) {
    await this.tools.ffmpeg(
      [
        '-v',
        'error',
        '-ss',
        seconds(at),
        ...inputFile(input),
        '-t',
        seconds(length),
        '-map',
        '0:V:0',
        '-map',
        '0:a:0?',
        '-vf',
        "scale='min(iw,960)':'min(ih,540)':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30,setsar=1",
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '19',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '30',
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
        output,
      ],
      { signal, cwd, timeout: 180000 },
    )
    const meta = await this.tools.probe(output, signal)
    const video = meta.streams.find((s) => s.codec_type === 'video')
    if (!video || Number(video.duration) < length / SECOND - 0.08)
      throw Error('源片段长度不足，请调整区间或改用本地文件')
    return meta.streams.some((s) => s.codec_type === 'audio')
  }
  private remember(v: Video): Reference {
    this.videos.set(v.id, v)
    return {
      id: v.id,
      name: v.name,
      offset: v.offset,
      duration: v.duration,
      preview: v.preview,
      url: v.url,
      candidates: v.candidates,
    }
  }
  async playlist(url: string, cookie: string | undefined, task: Task) {
    return withTemp(this.cache, async (dir) => {
      task.report(0.15, '读取作者/合集视频列表')
      return this.links.playlist(dir, url, cookie, task.signal)
    })
  }
  async local(file: string, task: Task, asset?: MediaAsset) {
    const { signal, report } = task
    report(0.05, '读取本地视频')
    const data = await this.tools.probe(file, signal)
    const video = data.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
    const duration = Math.round((Number(video?.duration) || Number(data.format.duration)) * SECOND)
    if (!video || !Number.isFinite(duration) || duration < 5 * SECOND) throw Error('请选择至少 5 秒的视频')
    const id = randomUUID()
    let preview = asset?.proxyPath
    if (!preview || !(await stat(preview).catch(() => null))) {
      if (
        data.format.format_name.includes('mp4') &&
        video.codec_name === 'h264' &&
        file.toLowerCase().endsWith('.mp4') &&
        (video.height ?? 0) <= 1080
      )
        preview = file
      else {
        report(0.18, '生成低清预览')
        preview = this.previewFile(id + '.mp4')
        await this.clip(file, preview, 0, duration, signal)
      }
    }
    const transcript = this.transcripts().find((t) => t.assetId === asset?.id)
    return this.remember({
      id,
      name: asset?.name ?? file.split(/[\\/]/).pop()!,
      assetId: asset?.id,
      platform: '本地',
      file,
      preview: this.register(preview),
      duration,
      offset: 0,
      heat: [],
      audio: data.streams.some((s) => s.codec_type === 'audio'),
      candidates: highlights(duration, [], [], transcript, asset?.waveform),
    })
  }
  async link(url: string, cookie: string | undefined, at: number, task: Task) {
    const { signal, report } = task
    return withTemp(this.cache, async (dir) => {
      report(0.05, '读取链接信息')
      const meta = await this.links.metadata(dir, url, cookie, signal)
      if (meta.duration < 5 * SECOND) throw Error('视频短于 5 秒')
      const offset = Math.min(Math.max(0, meta.duration - 5 * SECOND), at)
      const end = Math.min(meta.duration, offset + 15 * SECOND)
      const id = randomUUID()
      report(0.25, '下载预览区间')
      const download = await this.links.download(dir, url, cookie, offset, end, meta.duration, signal)
      const preview = this.previewFile(id + '.mp4')
      report(0.82, '精确裁切预览')
      const audio = await this.clip(download.file, preview, download.trim, end - offset, signal)
      return this.remember({
        ...meta,
        id,
        url,
        cookie,
        audio,
        offset,
        preview: this.register(preview),
        candidates: highlights(meta.duration, meta.heat, []),
      })
    })
  }
  async capture(command: Extract<StudioCommand, { action: 'capture' }>, task: Task) {
    const { signal, report } = task
    const video = this.videos.get(command.referenceId)
    const { startTicks, endTicks, skillId, revision, title, tags, note, annotations } = command
    if (!video || endTicks > video.duration) throw Error('参考视频或区间无效')
    const id = randomUUID()
    return withTemp(this.cache, async (dir) => {
      report(0.1, '准备片段')
      const source = video.file
        ? { file: video.file, trim: startTicks }
        : await this.links.download(
            dir,
            video.url!,
            video.cookie,
            startTicks,
            endTicks,
            video.duration,
            signal,
          )
      const clip = join(dir, 'clip.mp4')
      report(0.35, '精确裁切凭证')
      const hasAudio = await this.clip(source.file, clip, source.trim, endTicks - startTicks, signal)
      const previewClipPath = 'clips/' + id + '.mp4'
      const item = evidence.parse({
        schemaVersion: 1,
        id,
        title,
        tags,
        source: {
          platform: video.platform,
          url: video.url,
          localPath: previewClipPath,
          startTicks,
          endTicks,
        },
        notes: { userNote: note, aiObservation: '', updatedAt: new Date().toISOString() },
        previewClipPath,
        analysisPath: 'evidences/' + id + '.md',
        extractedAssets: { sfx: [], fx: [], stickers: [] },
        contentHash: await checksum(clip, signal),
        sourceGroup: createHash('sha256').update(video.url ?? video.file!).digest('hex'),
        annotations: annotations ?? [],
      })
      if (hasAudio) {
        const path = 'sfx/' + id + '-original.wav'
        await this.tools.ffmpeg(
          ['-v', 'error', ...inputFile(clip), '-vn', '-ar', '44100', '-ac', '2', join(dir, 'original.wav')],
          { signal },
        )
        item.extractedAssets.sfx.push(path)
      }
      report(0.85, '写入凭证')
      const skill = await this.skills.update(skillId, revision, async (items, target) => {
        signal.throwIfAborted()
        await copyFile(clip, archiveEntry(target, previewClipPath))
        if (hasAudio)
          await copyFile(join(dir, 'original.wav'), archiveEntry(target, item.extractedAssets.sfx[0]))
        items.push(item)
      })
      return { skill, item }
    })
  }
  async learn(command: Extract<StudioCommand, { action: 'learn' }>, task: Task) {
    const video = this.videos.get(command.referenceId)
    if (!video) throw Error('请先加载参考视频')
    let skill = await this.skills.load(command.skillId)
    if (skill.manifest.revision !== command.revision) throw Error('技能已更新，请重新选择')
    task.report(0.02, '扫描镜头并选择有代表性的片段')
    const cuts = video.file ? await scanCuts(this.tools, video.file, task.signal) : []
    const candidates = [...video.candidates.map((entry) => entry.at), ...cuts.map((at) => Math.max(0, at - 2 * SECOND))]
    const windows = samplingWindows(video.duration, candidates, command.count)
    const sourceGroup = createHash('sha256').update(video.url ?? video.file!).digest('hex')
    const notices = new Set<string>()
    let completed = 0
    for (const [index, range] of windows.entries()) {
      task.signal.throwIfAborted()
      const subtask: Task = {
        signal: task.signal,
        report: (value, stage) => task.report((index + value) / windows.length, (index + 1) + '/' + windows.length + ' ' + stage),
      }
      try {
        const existing = skill.index.find((entry) => entry.sourceGroup === sourceGroup &&
          entry.source.startTicks === range.startTicks && entry.source.endTicks === range.endTicks && entry.previewClipPath)
        let evidenceId = existing?.id
        if (!evidenceId) {
          const saved = await this.capture({
            action: 'capture', referenceId: video.id, skillId: command.skillId,
            revision: skill.manifest.revision, ...range, tags: [], note: '',
            title: video.name.slice(0, 145) + ' / ' + (range.startTicks / SECOND).toFixed(1) + 's',
          }, { ...subtask, report: step(subtask, 0, 0.5) })
          skill = saved.skill
          evidenceId = saved.item.id
        }
        const result = await this.analysis(command.skillId, evidenceId, skill.manifest.revision,
          { ...subtask, report: step(subtask, 0.5, 1) }, 'quick')
        skill = result.skill
        if (result.notice) notices.add(result.notice)
        completed++
      } catch (error) {
        task.signal.throwIfAborted()
        notices.add(String(error).slice(0, 120))
        break
      }
    }
    return { skill, notice: ['已分析 ' + completed + ' 段', ...notices].join('。') }
  }
  async importFull(
    project: string,
    url: string,
    cookie: string | undefined,
    proxy: import('@lumia/core-schema').ProxySize,
    task: Task,
  ) {
    if (cookie && (await stat(cookie)).size > 8 * 1024 * 1024) throw Error('Cookies 文件过大')
    const scope = cookie ? await checksum(cookie, task.signal) : ''
    // Leave space for yt-dlp's fragment names under Windows' working directory limit.
    const key = createHash('sha256').update(JSON.stringify([url, scope])).digest('hex').slice(0, 24)
    const dir = join(project, 'cache', 'downloads', key)
    if (this.fullDownloads.has(dir)) throw Error('此视频正在导入')
    this.fullDownloads.add(dir)
    try {
      await mkdir(dir, { recursive: true })
      task.report(0, '检查整段视频与续传进度')
      const input = await this.links.downloadFull(dir, url, cookie, task.signal, step(task, 0, 0.74))
      const output = join(project, 'media', randomUUID() + '.mp4')
      const asset = await importOne(this.tools, project, input.file, proxy, task.signal, step(task, 0.75, 1))
      task.signal.throwIfAborted()
      if (asset.kind !== 'video' || (input.duration && asset.durationTicks / SECOND + 2 < input.duration)) {
        await rm(input.file, { force: true })
        throw Error('视频不完整，请重新下载')
      }
      if (project !== this.directory()) throw Error('工程已更换，返回原工程后可继续导入')
      await mkdir(join(project, 'media'), { recursive: true })
      await rename(input.file, output)
      if (asset.proxyPath === input.file) asset.proxyPath = output
      asset.sourcePath = output
      asset.name = input.name
      await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
      return asset
    } finally {
      this.fullDownloads.delete(dir)
    }
  }
  async importRange(
    project: string,
    url: string,
    cookie: string | undefined,
    from: number,
    end: number,
    proxy: import('@lumia/core-schema').ProxySize,
    task: Task,
  ) {
    return withTemp(join(project, 'cache'), async (dir) => {
      task.report(0.05, '读取视频信息')
      const meta = await this.links.metadata(dir, url, cookie, task.signal, false)
      if (end > meta.duration) throw Error('区间超出视频长度，请调整起点或时长')
      task.report(0.2, '下载选定区间')
      const input = await this.links.download(dir, url, cookie, from, end, meta.duration, task.signal, 610)
      if (project !== this.directory()) throw Error('当前工程已更换')
      const output = join(project, 'media', randomUUID() + '.mp4')
      try {
        await this.clip(input.file, output, input.trim, end - from, task.signal, dir)
        const asset = await importOne(
          this.tools,
          project,
          output,
          proxy,
          task.signal,
          step(task, 0.6, 1),
        )
        if (project !== this.directory()) throw Error('当前工程已更换')
        asset.name = meta.name + ' ' + (from / SECOND).toFixed(1) + 's.mp4'
        return asset
      } catch (error) {
        await rm(output, { force: true })
        throw error
      }
    })
  }
  private async sampleFrames(
    file: string,
    dir: string,
    lengthTicks: number,
    cuts: number[],
    signal: AbortSignal,
  ): Promise<{ timestamps: number[]; images: string[] }> {
    const durationSec = Math.max(1, lengthTicks / SECOND)
    const points = new Set<number>()
    const count = Math.min(6, Math.max(4, Math.round(durationSec / 2)))
    for (let i = 0; i < count; i++) {
      points.add(Math.round(((i + 0.5) * durationSec * 100) / count) / 100)
    }
    for (const cut of cuts.slice(0, 4)) {
      for (const offset of [-0.1, 0, 0.1])
        points.add(Math.min(durationSec - 0.05, Math.max(0.05, Math.round((cut / SECOND + offset) * 100) / 100)))
    }
    const timestamps = [...points].sort((a, b) => a - b)
    const captured: number[] = []
    const images: string[] = []
    for (let i = 0; i < timestamps.length; i++) {
      const out = join(dir, 'vlm-' + i + '.jpg')
      await this.tools.ffmpeg(
        [
          '-v',
          'error',
          '-ss',
          timestamps[i].toFixed(3),
          ...inputFile(file),
          '-frames:v',
          '1',
          '-vf',
          "scale='min(iw,640)':'min(ih,640)':force_original_aspect_ratio=decrease",
          '-q:v',
          '5',
          out,
        ],
        { signal },
      )
      const buf = await readFile(out).catch(() => null)
      if (buf?.length) {
        images.push('data:image/jpeg;base64,' + buf.toString('base64'))
        captured.push(timestamps[i])
      }
    }
    return { timestamps: captured, images }
  }
  private async shots(file: string, dir: string, signal: AbortSignal, report: Progress, at = 0, max = 15) {
    const path = join(dir, 'shots.rgb')
    await this.tools.ffmpeg(
      [
        '-v',
        'error',
        '-ss',
        seconds(at),
        ...inputFile(file),
        '-t',
        String(max),
        '-an',
        '-vf',
        'fps=25,scale=48:27',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        path,
      ],
      { signal },
    )
    const result = await this.ai.process({ type: 'analyze-shot', path }, signal, report)
    return shotResult.parse(result)
  }
  private async transcript(
    file: string,
    dir: string,
    length: number,
    signal: AbortSignal,
    report: Progress,
  ) {
    const path = join(dir, 'speech.wav')
    await this.tools.ffmpeg(
      ['-v', 'error', ...inputFile(file), '-t', seconds(length), '-vn', '-ar', '16000', '-ac', '1', path],
      { signal },
    )
    try {
      return speech.parse(
        await this.ai.process(
          { type: 'transcribe', path, language: 'auto', duration: length },
          signal,
          report,
        ),
      )
    } catch (error) {
      if (String(error).includes('未检测到可转写的语音')) return
      throw error
    }
  }
  async recommend(id: string, task: Task) {
    const source = this.videos.get(id)
    if (!source?.preview) throw Error('请先载入视频')
    const file = this.previews.get(source.preview)!
    const media = source.assetId ? this.media.get(source.assetId) : undefined
    const existing = this.transcripts().find((t) => t.assetId === source.assetId)
    const cuts: number[] = []
    const warnings: string[] = []
    let useShots = true
    let useSpeech = !existing && source.audio
    const transcript: Transcript = existing ?? {
      assetId: id,
      source: 'WhisperX',
      language: 'auto',
      segments: [],
    }
    return withTemp(this.cache, async (dir) => {
      const span = source.file ? source.duration : Math.min(source.duration - source.offset, 15 * SECOND)
      const chunks = Math.ceil(span / (60 * SECOND))
      for (let i = 0; i < chunks; i++) {
        const offset = i * 60 * SECOND
        const length = Math.min(60 * SECOND, span - offset)
        if (useShots)
          try {
            const result = await this.shots(
              file,
              dir,
              task.signal,
              step(task, i / chunks, (i + 0.5) / chunks),
              offset,
              length / SECOND,
            )
            cuts.push(...result.cuts.map((c) => c + offset + source.offset))
          } catch (error) {
            task.signal.throwIfAborted()
            warnings.push('镜头分析不可用，' + String(error).slice(0, 70))
            useShots = false
          }
        if (useSpeech)
          try {
            const part = join(dir, 'portion.wav')
            await this.tools.ffmpeg(
              [
                '-v',
                'error',
                '-ss',
                seconds(offset),
                ...inputFile(file),
                '-t',
                seconds(length),
                '-vn',
                '-ar',
                '16000',
                '-ac',
                '1',
                part,
              ],
              { signal: task.signal },
            )
            const speechPart = await this.transcript(
              part,
              dir,
              length,
              task.signal,
              step(task, (i + 0.5) / chunks, (i + 1) / chunks),
            )
            for (const s of speechPart?.segments ?? [])
              transcript.segments.push({
                ...s,
                start: s.start + offset + source.offset,
                end: s.end + offset + source.offset,
              })
          } catch (error) {
            task.signal.throwIfAborted()
            warnings.push('转写不可用，' + String(error).slice(0, 70))
            useSpeech = false
          }
        if (!useSpeech && !useShots) break
      }
      let peaks = media?.waveform
      if (!peaks && source.audio) {
        try {
          peaks = await waveform(this.tools, file, span / SECOND, task.signal)
        } catch {
          task.signal.throwIfAborted()
          warnings.push('无法提取波形')
        }
      }
      return {
        candidates: highlights(source.duration, source.heat, cuts, transcript, peaks, source.offset, span),
        notice: warnings.join('。'),
      }
    })
  }
  async analysis(
    skillId: string,
    id: string,
    revision: number,
    task: Task,
    mode: 'all' | 'local' | 'vlm' | 'quick' = 'all',
  ) {
    const { signal, report } = task
    const item = await this.skills.get(skillId, id)
    if (!item.previewClipPath) throw Error('纯配方凭证没有本地视频切片，可直接手动编辑技巧标注')
    const clip = archiveEntry(this.skills.dir(skillId), item.previewClipPath)
    return withTemp(this.cache, async (dir) => {
      const warnings: string[] = []
      const optional = async <T>(label: string, run: () => Promise<T>) => {
        try {
          return await run()
        } catch (error) {
          signal.throwIfAborted()
          warnings.push(label + '失败，' + String(error).slice(0, 85))
        }
      }
      const length = item.source.endTicks - item.source.startTicks
      const hasAudio = item.extractedAssets.sfx.some((file) => file.endsWith('-original.wav'))
      const tags = [...item.tags]
      const observation: string[] = []
      let separated = false

      if (mode === 'vlm' && !this.online?.settings.shareFrames) throw Error('请先在 AI 设置中允许发送参考画面')
      report(0.02, '分析切点、闪光和音画节奏')
      const scan = await scanStyle(this.tools, clip, length, hasAudio, signal)
      const preserved = item.annotations.filter((entry) => entry.source !== 'ai')
      if (mode !== 'vlm') {
        item.cuts = scan.cuts
        item.transitions = scan.transitions
        item.annotations = [...preserved, ...scan.annotations].slice(0, 200)
        observation.push('逐帧检测到 ' + scan.cuts.length + ' 个切点、' + scan.onsets.length + ' 个声音峰值')
      }
      if (mode === 'all' || mode === 'local') {
        const results = await optional('镜头分析', () => this.shots(clip, dir, signal, step(task, 0, 0.18)))
        if (results) {
          item.cuts = results.cuts.filter((tick) => tick > 0 && tick < length)
          item.transitions = results.transitions.filter((tick) => tick > 0 && tick < length)
          observation.push(
            'TransNetV2 检测到 ' + item.cuts.length + ' 个切点、' + item.transitions.length + ' 处转场候选',
          )
          const pace = (item.cuts.length * SECOND) / length >= 0.5 ? '快速切换' : '长镜头'
          if (!tags.includes(pace) && tags.length < 50) tags.push(pace)
        }
        if (hasAudio) {
          const transcript = await optional('语音转写', () =>
            this.transcript(clip, dir, length, signal, step(task, 0.18, 0.35)),
          )
          if (transcript) {
            item.speech = transcript.segments
              .map((s) => s.text)
              .join(' ')
              .slice(0, 8000)
            const summary = await optional('内容摘要', () =>
              this.ai.process(
                { type: 'analyze', text: transcript.segments.map((s) => s.start + ' ' + s.text).join('\n') },
                signal,
                step(task, 0.35, 0.48),
              ),
            )
            if (summary) {
              observation.push('Qwen / ' + summary.summary)
              for (const tag of summary.tags)
                if (tag && tags.length < 50 && !tags.includes(tag)) tags.push(tag)
            }
          }
          const original = join(dir, 'mix.wav')
          await copyFile(archiveEntry(this.skills.dir(skillId), 'sfx/' + id + '-original.wav'), original)
          separated = !!(await optional('音轨分离', () =>
            this.ai.process({ type: 'separate-audio', path: original }, signal, step(task, 0.48, 0.7)),
          ))
          if (separated) {
            item.extractedAssets.sfx = ['original', ...stems].map((name) => 'sfx/' + id + '-' + name + '.wav')
            observation.push('Demucs 已分离四条音轨')
          }
          await optional('声音索引', async () => {
            await this.index(original, id, item.title, task, skillId, 'sfx/' + id + '-original.wav', 0.7)
            item.embeddingModel = 'laion/clap-htsat-unfused'
          })
        }
      }

      // Parallel VLM Multimodal Style Distillation (uses configured Magpie/Gemini/OpenAI/Anthropic/Ollama vision model)
      if (mode !== 'local') {
        if (this.online?.canUseRemoteLlm() && this.online.settings.shareFrames) {
          await optional('AI 视觉风格蒸馏', async () => {
            report(0.76, '抽取关键帧进行视觉风格分析')
            const { timestamps, images } = await this.sampleFrames(clip, dir, length, item.cuts, signal)
            if (!images.length) throw Error('未能抽取关键帧')
            report(0.82, '调用视觉模型提取剪辑技巧')
            const prompt =
              '你是一名顶级视频剪辑师与审美拆解专家。以下是来自一段 ' +
              (length / SECOND).toFixed(1) +
              ' 秒参考视频的关键帧（时间点：' +
              timestamps.map((t) => t + 's').join(', ') +
              '；已检测到切点：' +
              item.cuts.map((c) => (c / SECOND).toFixed(2) + 's').join(', ') +
              '；像素实测色彩参考：' + JSON.stringify(scan.colorFingerprint) +
              '；声音峰值秒数：' + scan.onsets.map((tick) => (tick / SECOND).toFixed(2)).join(',') +
              '；口播文字：' +
              (this.online!.settings.shareTranscript ? item.speech : '未提供') +
              '）。\n' +
              '请严格输出一个 JSON 对象（不要用 Markdown 代码块包裹），包含：\n' +
              '{\n' +
              '  "visualSummary": "用中文总结画面节奏、转场、运镜、画面特效、文字排版、调色和音效配合规律",\n' +
              '  "tags": ["关键词1","关键词2"],\n' +
              '  "colorGrade": {"preset":"none|cinematic|vivid|warm|cool|bw|vintage|cyber","brightness":0,"contrast":1.08,"saturation":1.05,"temperature":0.06,"vignette":0.1},\n' +
              '  "captionStyle": {"size":62,"hexColor":"#FFFFFF","keywordColor":"#FFE600","strokeColor":"#000000","strokeWidth":4,"y":0.34,"bubble":"可选气泡模板名","fxTemplate":"可选花字动效如pop/slide/bounce","highlight":true},\n' +
              '  "techniques": [{"atSeconds":1.5,"category":"cut|transition|motion|text|sfx|color|pacing|other","technique":"具体技巧名","params":{"effectType":"可选:bloom/prism/leak/sparkle/snow/rain/film/scan/mosaic/mirror/ripple/swirl/shake/impact/radial/split","cameraMove":"可选:push/pull/left/right/up/down/punch/tilt","preset":"可选转场或滤镜名","speeds":"可选变速曲线如1,2,0.7,1","intensity":0.6,"durationMs":300,"offsetMs":-60},"note":"简明可执行说明"}]\n' +
              '}\n' +
              '注意：colorGrade、captionStyle 和 params 中只填写你从画面中真实观察到的字段，不要编造未出现的特效。'
            if (!this.online!.settings.shareFrames) throw Error('已关闭参考画面共享')
            const raw = await this.online!.complete(
              '仅输出合法 JSON，不要附带额外解释。',
              prompt,
              signal,
              images,
            )
            const jsonText = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)
            const parsed = vlmAnalysisResult.parse(JSON.parse(jsonText))
            item.visualSummary = parsed.visualSummary
            for (const tag of parsed.tags)
              if (tag && tags.length < 50 && !tags.includes(tag)) tags.push(tag)
            // Keep all manual & agent annotations intact; replace only previous 'ai' annotations
            const aiAnns: TechniqueAnnotation[] = parsed.techniques
              .filter((entry) => entry.atSeconds <= length / SECOND && (entry.endSeconds ?? entry.atSeconds) >= entry.atSeconds)
              .map((t) => ({
                id: randomUUID(),
                atTicks: Math.min(length, Math.max(0, Math.round(t.atSeconds * SECOND))),
                ...(t.endSeconds !== undefined
                  ? { endTicks: Math.min(length, Math.max(0, Math.round(t.endSeconds * SECOND))) }
                  : {}),
                category: t.category,
                technique: t.technique,
                ...(t.params && Object.keys(t.params).length ? { params: t.params } : {}),
                note: t.note,
                source: 'ai',
              }))
            if (parsed.colorGrade && Object.keys(parsed.colorGrade).length) {
              const colorParams: Record<string, string | number | boolean> = {}
              for (const [k, v] of Object.entries(parsed.colorGrade)) {
                if (v !== undefined) colorParams[k] = v
              }
              if (Object.keys(colorParams).length) {
                aiAnns.push({
                  id: randomUUID(),
                  atTicks: 0,
                  category: 'color',
                  technique: '视觉实测调色',
                  params: colorParams,
                  note: 'VLM 视觉直出调色指纹',
                  source: 'ai',
                })
              }
            }
            if (parsed.captionStyle && Object.keys(parsed.captionStyle).length) {
              const capParams: Record<string, string | number | boolean> = {}
              for (const [k, v] of Object.entries(parsed.captionStyle)) {
                if (v !== undefined) capParams[k] = v
              }
              if (Object.keys(capParams).length) {
                aiAnns.push({
                  id: randomUUID(),
                  atTicks: 0,
                  category: 'text',
                  technique: '视觉实测字幕样式',
                  params: capParams,
                  note: 'VLM 视觉直出字幕排版与色彩样式',
                  source: 'ai',
                })
              }
            }
            item.annotations = [...preserved, ...aiAnns, ...scan.annotations.filter((local) =>
              !aiAnns.some((entry) => entry.category === local.category && Math.abs(entry.atTicks - local.atTicks) < SECOND / 5)
            )].slice(0, 200)
            observation.push('视觉蒸馏提取 ' + aiAnns.length + ' 条结构化技巧')
          })
        } else if (mode === 'vlm') {
          throw Error('请先在 AI 设置中配置支持视觉的模型（如 Magpie / Gemini / OpenAI / Anthropic）')
        }
      }

      item.tags = tags
      if (observation.length) item.notes.aiObservation = observation.join('。')
      item.notes.updatedAt = new Date().toISOString()
      report(0.98, '更新凭证索引')
      const skill = await this.skills.update(skillId, revision, async (items, target) => {
        if (separated)
          for (const name of stems) {
            const dest = archiveEntry(target, 'sfx/' + id + '-' + name + '.wav')
            await rm(dest, { force: true })
            await copyFile(join(dir, name + '.wav'), dest)
          }
        const idx = items.findIndex((i) => i.id === id)
        if (idx < 0) throw Error('找不到凭证')
        items[idx] = evidence.parse(item)
        signal.throwIfAborted()
      })
      return { item, skill, notice: warnings.length ? '凭证已保存。' + warnings.join('。') : undefined }
    })
  }
  async audioOnly(source: MediaAsset, task: Task) {
    const target = join(this.directory(), 'media', randomUUID() + '.wav')
    task.report(0.05, '提取视频音轨')
    try {
      await this.tools.ffmpeg(
        [
          '-v',
          'error',
          ...inputFile(source.sourcePath),
          '-vn',
          '-map',
          '0:a:0',
          '-ar',
          '48000',
          '-ac',
          '2',
          target,
        ],
        { signal: task.signal },
      )
      const audio = await importOne(
        this.tools,
        this.directory(),
        target,
        1080,
        task.signal,
        step(task, 0.35, 1),
      )
      audio.name = source.name + ' / 音轨'
      return audio
    } catch (error) {
      await rm(target, { force: true })
      throw error
    }
  }
  async index(input: string, id: string, name: string, task: Task, skill = '', file = '', start = 0) {
    return withTemp(this.cache, async (dir) => {
      const path = join(dir, 'index.wav')
      await this.tools.ffmpeg(
        ['-v', 'error', ...inputFile(input), '-vn', '-ar', '48000', '-ac', '1', path],
        { signal: task.signal },
      )
      await this.ai.process(
        { type: 'semantic-index', path, item: id, name: name.slice(0, 180), skill, file },
        task.signal,
        step(task, start, 0.98),
      )
    })
  }
  async search(query: string, task: Task) {
    const { hits } = await this.ai.process(
      { type: 'semantic-search', text: query },
      task.signal,
      task.report,
    )
    const skills = await this.skills.list()
    return semanticHit
      .array()
      .parse(hits)
      .filter((hit) =>
        hit.skillId
          ? skills.some((s) => s.id === hit.skillId && s.evidenceIds.includes(hit.id))
          : this.media.has(hit.id),
      )
      .slice(0, 12)
  }
  async frame(input: string, at: number, cutout: boolean, task: Task) {
    await mkdir(this.cache, { recursive: true })
    const key = randomUUID()
    const file = this.previewFile(key + '.png')
    task.report(0.1, '读取封面画面')
    await this.tools.ffmpeg(
      [
        '-v',
        'error',
        '-ss',
        seconds(at),
        ...inputFile(input),
        '-frames:v',
        '1',
        '-vf',
        "scale='min(iw,2560)':'min(ih,2560)':force_original_aspect_ratio=decrease",
        file,
      ],
      { signal: task.signal },
    )
    if (!(await stat(file).catch(() => null))) throw Error('该时间点没有可用画面')
    if (cutout) {
      const output = join(this.directory(), 'media', '封面主体-' + key + '.png')
      await this.ai.process({ type: 'cutout', path: file, output }, task.signal, task.report)
      await rename(output, file)
    }
    return this.register(file)
  }
}
