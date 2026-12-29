import { createHash, randomUUID } from 'node:crypto'
import { scanStyle, scanCuts, samplingWindows } from './styleScan'
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises'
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
import {
  analyzeClipWithMultimodal,
  analyzeVideoAesthetics,
  type MultimodalVideoResult,
} from './videoMultimodal'

interface Video extends Reference {
  file?: string
  previewDuration?: number
  platform: string
  cookie?: string
  cookieKey?: string
  audio: boolean
  assetId?: string
  aestheticPlan?: MultimodalVideoResult
  aestheticPlanKey?: string
}
export type Task = { signal: AbortSignal; report: Progress }
const step =
  (task: Task, from: number, to: number): Progress =>
  (value, stage) =>
    task.report(from + (to - from) * value, stage)
export function highlights(
  duration: number,
  cuts: number[],
  transcript?: Transcript,
  peaks?: number[],
  offset = 0,
  span = duration,
): Reference['candidates'] {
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
  for (const s of transcript?.segments ?? [])
    add(
      s.start,
      Math.min(2, (s.text.length * SECOND) / Math.max(1, s.end - s.start) / 5) +
        Number(/[!！?？]/.test(s.text)),
      '语音重点',
    )
  for (const c of cuts) add(c, 1.5, '镜头切换')
  if (peaks)
    peaks
      .map((v, i) => ({ v, i }))
      .sort((a, b) => b.v - a.v)
      .slice(0, 24)
      .filter((s) => s.v > 0.02)
      .forEach(({ i, v }) => add(offset + (i * span) / peaks.length, v, '音量动态'))
  return candidates
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((c) => ({ at: c.at, reason: c.reason, source: 'local' as const }))
}
const shotResult = z.object({ cuts: z.array(ticks), transitions: z.array(ticks) })
const stems = ['drums', 'bass', 'other', 'vocals'] as const
export class StudioMedia {
  private videos = new Map<string, Video>()
  private previews = new Map<string, string>()
  private generated = new Set<string>()
  private fullLinkCache = new Map<
    string,
    { file: string; audio: boolean; playable: boolean; name: string; duration: number; platform: string }
  >()
  private pendingFullLinks = new Map<
    string,
    Promise<{ file: string; audio: boolean; playable: boolean; duration: number }>
  >()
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
    private readonly fontPath?: string,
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
      full: v.full,
      candidates: v.candidates,
    }
  }
  async close() {
    this.previews.clear()
    this.videos.clear()
    this.fullLinkCache.clear()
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
    await mkdir(cwd, { recursive: true })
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
        "scale='if(gte(iw,ih),min(iw,1280),min(iw,720))':'if(gte(iw,ih),min(ih,720),min(ih,1280))':force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30,setsar=1",
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '20',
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
      full: v.full,
      candidates: v.candidates,
    }
  }
  private async linkCacheKey(url: string, cookie: string | undefined, signal: AbortSignal) {
    const scope = cookie ? await checksum(cookie, signal).catch(() => cookie) : ''
    return `${url}\0${scope}`
  }
  private planCacheKey(file: string, offsetTicks: number, spanTicks: number) {
    return JSON.stringify([
      file,
      offsetTicks,
      spanTicks,
      this.online?.settings.provider ?? '',
      this.online?.settings.model ?? '',
      Boolean(this.online?.settings.shareTranscript),
    ])
  }
  private async ensureFullReference(
    source: Video,
    task: Task,
  ): Promise<{ file: string; upgraded: boolean; warning?: string }> {
    if (source.file && (await stat(source.file).catch(() => null))?.isFile()) {
      return { file: source.file, upgraded: false }
    }
    const fallbackPreview = source.preview ? this.previews.get(source.preview) : undefined
    // If an online clip is already <= 15s and loaded from 0s, the preview IS the full video.
    if (source.url && source.offset === 0 && source.duration <= 15 * SECOND && fallbackPreview) {
      source.file = fallbackPreview
      source.full = true
      source.previewDuration = source.duration
      return { file: fallbackPreview, upgraded: true }
    }
    if (!source.url) {
      if (!fallbackPreview) throw Error('参考视频文件不可用')
      return { file: fallbackPreview, upgraded: false }
    }
    const key = source.cookieKey ?? (await this.linkCacheKey(source.url, source.cookie, task.signal))
    source.cookieKey = key
    const applyLoaded = (entry: { file: string; audio: boolean; playable: boolean; duration: number }) => {
      source.file = entry.file
      source.audio = entry.audio
      source.duration = entry.duration
      source.aestheticPlan = undefined
      source.aestheticPlanKey = undefined
      if (entry.playable) {
        source.preview = this.register(entry.file)
        source.offset = 0
        source.previewDuration = entry.duration
        source.full = true
      }
      return { file: entry.file, upgraded: true }
    }
    const cached = this.fullLinkCache.get(key)
    if (cached && (await stat(cached.file).catch(() => null))?.isFile()) {
      return applyLoaded(cached)
    }
    const inflight = this.pendingFullLinks.get(key)
    if (inflight) {
      try {
        return applyLoaded(await inflight)
      } catch (error) {
        task.signal.throwIfAborted()
        if (!fallbackPreview) throw error
        return {
          file: fallbackPreview,
          upgraded: false,
          warning: 'yt-dlp 完整视频下载失败，已改用当前 15 秒预览分析（' + String(error).slice(0, 70) + '）',
        }
      }
    }
    // Keep 720p for crisp subtitles/text & high-clarity 5-15s evidence clips; only step down to 480p past 30 min.
    const maxHeight = source.duration <= 1800 * SECOND ? 720 : 480
    const job = (async () => {
      task.report(0.02, `使用 yt-dlp 下载完整参考视频（≤${maxHeight}p）`)
      return withTemp(this.cache, async (dir) => {
        const res = await this.links.downloadFull(
          dir,
          source.url!,
          source.cookie,
          task.signal,
          step(task, 0.05, 0.88),
          { maxHeight, label: '下载完整参考视频' },
        )
        task.report(0.92, '校验完整参考视频')
        // Probe and validate INSIDE temp dir before moving to persistent cache so failures never leak files.
        const probe = await this.tools.probe(res.file, task.signal)
        const videoStream = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
        const hasAudio = probe.streams.some((s) => s.codec_type === 'audio')
        const probedDuration = Math.round((Number(videoStream?.duration) || Number(probe.format.duration)) * SECOND)
        if (!videoStream || !Number.isFinite(probedDuration) || probedDuration < 5 * SECOND) {
          throw Error('下载的文件缺少有效视频流')
        }
        const expectedDuration =
          res.duration && Number.isFinite(res.duration) && res.duration > 0
            ? Math.round(res.duration * SECOND)
            : source.duration
        const tolerance = Math.min(5 * SECOND, Math.max(2 * SECOND, Math.round(expectedDuration * 0.005)))
        if (expectedDuration > 15 * SECOND && probedDuration + tolerance < expectedDuration) {
          throw Error('下载的完整视频时长不完整')
        }
        const playable = ['h264', 'vp9', 'av1'].includes(videoStream.codec_name ?? '')
        const dest = join(this.cache, source.id + '-full.mp4')
        await mkdir(this.cache, { recursive: true })
        await rename(res.file, dest).catch(async () => {
          await copyFile(res.file, dest)
        })
        this.generated.add(dest)
        const entry = {
          file: dest,
          audio: hasAudio,
          playable,
          name: source.name,
          duration: probedDuration,
          platform: source.platform,
        }
        this.fullLinkCache.set(key, entry)
        return entry
      })
    })()
    this.pendingFullLinks.set(key, job)
    try {
      const entry = await job
      return applyLoaded(entry)
    } catch (error) {
      task.signal.throwIfAborted()
      if (!fallbackPreview) throw error
      return {
        file: fallbackPreview,
        upgraded: false,
        warning: 'yt-dlp 完整视频下载失败，已改用当前 15 秒预览分析（' + String(error).slice(0, 70) + '）',
      }
    } finally {
      if (this.pendingFullLinks.get(key) === job) this.pendingFullLinks.delete(key)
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
      previewDuration: duration,
      duration,
      offset: 0,
      full: true,
      audio: data.streams.some((s) => s.codec_type === 'audio'),
      candidates: highlights(duration, [], transcript, asset?.waveform),
    })
  }
  async link(url: string, cookie: string | undefined, at: number, task: Task) {
    const { signal, report } = task
    const key = await this.linkCacheKey(url, cookie, signal)
    const matching = [...this.videos.values()].filter(
      (v) => v.cookieKey === key || (!v.cookieKey && v.url === url && v.cookie === cookie),
    )
    const cached = this.fullLinkCache.get(key)
    if (cached && (await stat(cached.file).catch(() => null))?.isFile()) {
      const id = randomUUID()
      const fullPlanKey = this.planCacheKey(cached.file, 0, cached.duration)
      const reusable = [...matching]
        .reverse()
        .find((v) => v.aestheticPlan && v.aestheticPlanKey === fullPlanKey)
      if (cached.playable) {
        report(0.5, '复用已下载完整参考视频')
        return this.remember({
          id,
          name: cached.name,
          duration: cached.duration,
          platform: cached.platform,
          url,
          cookie,
          cookieKey: key,
          file: cached.file,
          audio: cached.audio,
          offset: 0,
          previewDuration: cached.duration,
          full: true,
          preview: this.register(cached.file),
          candidates: reusable ? reusable.candidates : [],
          aestheticPlan: reusable ? reusable.aestheticPlan : undefined,
          aestheticPlanKey: reusable ? reusable.aestheticPlanKey : undefined,
        })
      }
      // Cached full video codec isn't directly playable in Chromium: slice a playable H.264 proxy at requested offset!
      const offset = Math.min(Math.max(0, cached.duration - 5 * SECOND), Math.max(0, at))
      const end = Math.min(cached.duration, offset + 15 * SECOND)
      const preview = this.previewFile(id + '.mp4')
      report(0.45, '从已缓存全片生成可播放预览区间')
      await this.clip(cached.file, preview, offset, end - offset, signal)
      return this.remember({
        id,
        name: cached.name,
        duration: cached.duration,
        platform: cached.platform,
        url,
        cookie,
        cookieKey: key,
        file: cached.file,
        audio: cached.audio,
        offset,
        previewDuration: end - offset,
        full: false,
        preview: this.register(preview),
        candidates: reusable ? reusable.candidates : [],
        aestheticPlan: reusable ? reusable.aestheticPlan : undefined,
        aestheticPlanKey: reusable ? reusable.aestheticPlanKey : undefined,
      })
    }
    return withTemp(this.cache, async (dir) => {
      report(0.05, '读取链接信息')
      const meta = await this.links.metadata(dir, url, cookie, signal)
      if (meta.duration < 5 * SECOND) throw Error('视频短于 5 秒')
      const offset = Math.min(Math.max(0, meta.duration - 5 * SECOND), Math.max(0, at))
      const end = Math.min(meta.duration, offset + 15 * SECOND)
      const id = randomUUID()
      report(0.25, '下载预览区间')
      const download = await this.links.download(dir, url, cookie, offset, end, meta.duration, signal)
      const preview = this.previewFile(id + '.mp4')
      report(0.82, '精确裁切预览')
      const audio = await this.clip(download.file, preview, download.trim, end - offset, signal)
      const coversWhole = offset === 0 && meta.duration <= 15 * SECOND
      const previewSpan = end - offset
      const previewPlanMatch = [...matching].reverse().find((v) => {
        if (!v.aestheticPlan || !v.aestheticPlanKey || v.offset !== offset) return false
        const oldFile = v.file ?? (v.preview ? this.previews.get(v.preview) : undefined)
        return Boolean(oldFile && v.aestheticPlanKey === this.planCacheKey(oldFile, offset, previewSpan))
      })
      return this.remember({
        ...meta,
        id,
        url,
        cookie,
        cookieKey: key,
        audio,
        offset,
        previewDuration: previewSpan,
        full: coversWhole,
        ...(coversWhole ? { file: preview } : {}),
        preview: this.register(preview),
        candidates: previewPlanMatch ? previewPlanMatch.candidates : [],
        aestheticPlan: previewPlanMatch ? previewPlanMatch.aestheticPlan : undefined,
        aestheticPlanKey: previewPlanMatch ? this.planCacheKey(preview, offset, previewSpan) : undefined,
      })
    })
  }
  async capture(
    command: Extract<StudioCommand, { action: 'capture' }>,
    task: Task,
    externalGuard?: () => void,
  ) {
    const { signal, report } = task
    const video = this.videos.get(command.referenceId)
    const { startTicks, endTicks, skillId, revision, title, tags, note, annotations } = command
    if (!video || endTicks > video.duration) throw Error('参考视频或区间无效')
    const id = randomUUID()
    return withTemp(this.cache, async (dir) => {
      externalGuard?.()
      report(0.1, '准备片段')
      const previewFile = video.preview ? this.previews.get(video.preview) : undefined
      const previewEnd = video.offset + (video.previewDuration ?? Math.min(video.duration - video.offset, 15 * SECOND))
      const coveredByPreview =
        Boolean(previewFile) &&
        startTicks >= video.offset &&
        endTicks <= previewEnd &&
        Boolean((await stat(previewFile!).catch(() => null))?.isFile())
      const source = video.file
        ? { file: video.file, trim: startTicks }
        : coveredByPreview
          ? { file: previewFile!, trim: startTicks - video.offset }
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
      externalGuard?.()
      const skill = await this.skills.update(
        skillId,
        revision,
        async (items, target) => {
          signal.throwIfAborted()
          externalGuard?.()
          await copyFile(clip, archiveEntry(target, previewClipPath))
          if (hasAudio)
            await copyFile(join(dir, 'original.wav'), archiveEntry(target, item.extractedAssets.sfx[0]))
          items.push(item)
        },
        undefined,
        undefined,
        externalGuard,
      )
      return { skill, item }
    })
  }
  async learn(command: Extract<StudioCommand, { action: 'learn' }>, task: Task) {
    const video = this.videos.get(command.referenceId)
    if (!video) throw Error('请先加载参考视频')
    let skill = await this.skills.load(command.skillId)
    if (skill.manifest.revision !== command.revision) throw Error('技能已更新，请重新选择')
    // Capture a single unified sharing/context guard at entry across full download, temp dirs, analysis, and per-clip distillation.
    const usesRemoteAi = Boolean(this.online?.canUseRemoteLlm() && this.online.settings.shareFrames)
    const aiGuard = usesRemoteAi ? this.online!.contextGuard() : undefined
    task.report(0.02, '准备完整参考视频并分析整片审美')
    const notices = new Set<string>()
    if (!video.file && video.url) {
      const prepared = await this.ensureFullReference(video, {
        signal: task.signal,
        report: step(task, 0.02, 0.22),
      })
      if (prepared.warning) notices.add(prepared.warning)
    }
    aiGuard?.()
    const cuts = video.file ? await scanCuts(this.tools, video.file, task.signal).catch(() => []) : []
    const learnFile = video.file ?? (video.preview ? this.previews.get(video.preview) : undefined)
    const learnOffset = video.file ? 0 : video.offset
    const learnSpan = video.file
      ? video.duration
      : Math.min(video.duration - video.offset, video.previewDuration ?? 15 * SECOND)
    const expectedPlanKey = learnFile ? this.planCacheKey(learnFile, learnOffset, learnSpan) : undefined
    let aiPlan =
      expectedPlanKey && video.aestheticPlanKey === expectedPlanKey ? video.aestheticPlan : undefined
    const clearStaleAiCandidates = () => {
      video.aestheticPlan = undefined
      video.aestheticPlanKey = undefined
      video.candidates = video.candidates.filter((c) => c.source !== 'ai')
    }
    if ((video.aestheticPlanKey && video.aestheticPlanKey !== expectedPlanKey) || !usesRemoteAi) {
      clearStaleAiCandidates()
      aiPlan = undefined
    }

    if (!aiPlan && usesRemoteAi && this.online && learnFile) {
      try {
        aiGuard?.()
        const existingTranscript = this.transcripts().find((t) => t.assetId === video.assetId)
        const speechSummary =
          this.online.settings.shareTranscript && existingTranscript?.segments.length
            ? existingTranscript.segments
                .map((s) => `${(s.start / SECOND).toFixed(1)}s ${s.text}`)
                .join('\n')
            : undefined
        aiPlan = await withTemp(this.cache, (dir) => {
          aiGuard?.()
          return analyzeVideoAesthetics({
            tools: this.tools,
            online: this.online!,
            file: learnFile,
            durationTicks: video.duration,
            offsetTicks: learnOffset,
            spanTicks: learnSpan,
            hasAudio: video.audio,
            cuts,
            speechSummary,
            dir,
            signal: task.signal,
            report: step(task, 0.22, 0.42),
            fontPath: this.fontPath,
            maxHighlights: Math.max(command.count, 4),
            guard: aiGuard,
          })
        })
        aiGuard?.()
        if (aiPlan.candidates.length) {
          video.aestheticPlan = aiPlan
          video.aestheticPlanKey = expectedPlanKey
          video.candidates = aiPlan.candidates
        } else {
          clearStaleAiCandidates()
        }
        if (aiPlan.notice) notices.add(aiPlan.notice)
      } catch (error) {
        task.signal.throwIfAborted()
        // If sharing/context permissions changed mid-run, abort the entire learn task immediately.
        aiGuard?.()
        clearStaleAiCandidates()
        notices.add('AI 全片审美选段失败，已按本地切点兜底（' + String(error).slice(0, 75) + '）')
      }
    }

    const aiTargets = (aiPlan?.highlights ?? []).slice(0, command.count)
    const windows = aiTargets.length
      ? aiTargets.map((item) => ({
          startTicks: item.at,
          endTicks: item.end,
          title: item.title,
          note: item.note,
          tags: item.tags,
          techniques: item.techniques,
        }))
      : samplingWindows(
          learnSpan,
          [...video.candidates.map((entry) => entry.at), ...cuts.map((at) => Math.max(0, at - 2 * SECOND))]
            .filter((pt) => pt >= learnOffset && pt < learnOffset + learnSpan)
            .map((pt) => pt - learnOffset),
          command.count,
        ).map((range) => ({
          startTicks: range.startTicks + learnOffset,
          endTicks: range.endTicks + learnOffset,
          title: video.name.slice(0, 145) + ' / ' + ((range.startTicks + learnOffset) / SECOND).toFixed(1) + 's',
          note: '',
          tags: [] as string[],
          techniques: [] as NonNullable<MultimodalVideoResult['highlights'][number]['techniques']>,
        }))

    const sourceGroup = createHash('sha256').update(video.url ?? video.file!).digest('hex')
    let completed = 0
    for (const [index, range] of windows.entries()) {
      task.signal.throwIfAborted()
      aiGuard?.()
      const base = aiPlan ? 0.3 : 0.05
      const spanProg = 1 - base
      const subtask: Task = {
        signal: task.signal,
        report: (value, stage) =>
          task.report(base + (spanProg * (index + value)) / windows.length, (index + 1) + '/' + windows.length + ' ' + stage),
      }
      try {
        const existing = skill.index.find(
          (entry) =>
            entry.sourceGroup === sourceGroup &&
            entry.source.startTicks === range.startTicks &&
            entry.source.endTicks === range.endTicks &&
            entry.previewClipPath,
        )
        let evidenceId = existing?.id
        if (!evidenceId) {
          const clipLen = range.endTicks - range.startTicks
          const seededAnns: TechniqueAnnotation[] = range.techniques
            .map((t) => {
              let atTicks = Math.round(t.atSeconds * SECOND)
              let endTicks =
                t.endSeconds !== undefined && t.endSeconds >= t.atSeconds
                  ? Math.round(t.endSeconds * SECOND)
                  : undefined
              if (atTicks > clipLen && atTicks >= range.startTicks && atTicks <= range.endTicks) {
                atTicks -= range.startTicks
                if (endTicks !== undefined && endTicks >= range.startTicks) endTicks -= range.startTicks
              }
              return { t, atTicks, endTicks }
            })
            .filter(({ atTicks }) => atTicks >= 0 && atTicks <= clipLen)
            .map(({ t, atTicks, endTicks }) => ({
              id: randomUUID(),
              atTicks: Math.min(clipLen, Math.max(0, atTicks)),
              ...(endTicks !== undefined && endTicks >= atTicks
                ? { endTicks: Math.min(clipLen, Math.max(atTicks, endTicks)) }
                : {}),
              category: t.category,
              technique: t.technique,
              ...(t.params && Object.keys(t.params).length ? { params: t.params } : {}),
              note: t.note,
              source: 'ai' as const,
            }))
          const saved = await this.capture(
            {
              action: 'capture',
              referenceId: video.id,
              skillId: command.skillId,
              revision: skill.manifest.revision,
              startTicks: range.startTicks,
              endTicks: range.endTicks,
              tags: range.tags,
              note: range.note,
              title: range.title.slice(0, 180),
              ...(seededAnns.length ? { annotations: seededAnns } : {}),
            },
            { ...subtask, report: step(subtask, 0, 0.45) },
            aiGuard,
          )
          skill = saved.skill
          evidenceId = saved.item.id
        }
        const result = await this.analysis(
          command.skillId,
          evidenceId,
          skill.manifest.revision,
          { ...subtask, report: step(subtask, 0.45, 1) },
          'quick',
          aiGuard,
        )
        aiGuard?.()
        skill = result.skill
        if (result.notice) notices.add(result.notice)
        completed++
      } catch (error) {
        task.signal.throwIfAborted()
        aiGuard?.()
        notices.add(String(error).slice(0, 120))
        break
      }
    }
    const modeTag =
      aiPlan?.mode === 'native-video'
        ? aiPlan.includedAudio
          ? '（AI 原生音视频选段）'
          : '（AI 原生视频选段，无音轨）'
        : aiPlan?.mode === 'storyboard'
          ? '（AI 故事板审美选段）'
          : ''
    return {
      skill,
      completed,
      reference: this.getReference(video.id),
      candidates: video.candidates,
      notice:
        completed > 0
          ? ['已提炼 ' + completed + ' 段' + modeTag, ...notices].join('。')
          : ['未能提炼任何片段', ...notices].join('。'),
    }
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
      const meta = await this.links.metadata(dir, url, cookie, task.signal)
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
    const media = source.assetId ? this.media.get(source.assetId) : undefined
    const existing = this.transcripts().find((t) => t.assetId === source.assetId)
    const usesRemoteAi = Boolean(this.online?.canUseRemoteLlm() && this.online.settings.shareFrames)
    const aiGuard = usesRemoteAi ? this.online!.contextGuard() : undefined
    const warnings: string[] = []
    let downloadedFull = false
    if (!source.file && source.url) {
      const prepared = await this.ensureFullReference(source, {
        signal: task.signal,
        report: step(task, 0, 0.35),
      })
      downloadedFull = prepared.upgraded
      if (prepared.warning) warnings.push(prepared.warning)
    }
    aiGuard?.()
    const file = source.file ?? this.previews.get(source.preview)!
    const span = source.file
      ? source.duration
      : Math.min(source.duration - source.offset, source.previewDuration ?? 15 * SECOND)
    const offsetTicks = source.file ? 0 : source.offset
    const baseProg = downloadedFull ? 0.35 : 0

    return withTemp(this.cache, async (dir) => {
      aiGuard?.()
      // Fast local shot cuts serve as precise timestamp anchors (does not require Python sidecar).
      task.report(baseProg + 0.04, '扫描全片镜头切点作为时间锚点')
      const fastCuts = await scanCuts(this.tools, file, task.signal).catch(() => [])
      const cuts = fastCuts.map((c) => c + offsetTicks)

      if (usesRemoteAi && this.online) {
        try {
          aiGuard?.()
          const speechSummary =
            this.online.settings.shareTranscript && existing?.segments.length
              ? existing.segments.map((s) => `${(s.start / SECOND).toFixed(1)}s ${s.text}`).join('\n')
              : undefined
          const ai = await analyzeVideoAesthetics({
            tools: this.tools,
            online: this.online,
            file,
            durationTicks: source.duration,
            offsetTicks,
            spanTicks: span,
            hasAudio: source.audio,
            cuts,
            speechSummary,
            dir,
            signal: task.signal,
            report: step(task, baseProg + 0.08, 0.96),
            fontPath: this.fontPath,
            maxHighlights: 6,
            guard: aiGuard,
          })
          aiGuard?.()
          if (ai.candidates.length) {
            source.aestheticPlan = ai
            source.aestheticPlanKey = this.planCacheKey(file, offsetTicks, span)
            source.candidates = ai.candidates
            const scopeLabel = offsetTicks === 0 && span >= source.duration - SECOND ? '全片' : '当前预览区间'
            const notes: string[] = [
              ai.mode === 'native-video'
                ? `已由 ${this.online.settings.model} 原生${ai.includedAudio ? '音视频' : '视频（无音轨）'}完成${scopeLabel}审美选段`
                : `已由 ${this.online.settings.model} 审阅带时间戳故事板完成${scopeLabel}审美选段`,
            ]
            if (ai.notice) notes.push(ai.notice)
            if (warnings.length) notes.push(...warnings)
            return {
              reference: this.getReference(source.id),
              candidates: ai.candidates,
              notice: notes.join('。'),
            }
          }
          warnings.push('AI 未返回有效高光区间，已回退本地切点与声音信号')
        } catch (error) {
          task.signal.throwIfAborted()
          aiGuard?.()
          warnings.push('多模态 AI 审美分析失败，已回退本地信号（' + String(error).slice(0, 80) + '）')
        }
      } else {
        warnings.push(
          '未配置多模态模型或未开启画面共享，当前按本地切点与声音兜底；在 AI 设置选择 Magpie (GPT / Gemini) 并允许发送参考画面即可启用 AI 审美选段',
        )
      }

      // Offline / fallback: invalidate stale AI plan and score local shot boundaries + speech + audio dynamics.
      source.aestheticPlan = undefined
      source.aestheticPlanKey = undefined
      const localCuts = [...cuts]
      let useShots = !localCuts.length
      let useSpeech = !existing && source.audio
      const transcript: Transcript = existing ?? {
        assetId: id,
        source: 'WhisperX',
        language: 'auto',
        segments: [],
      }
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
            localCuts.push(...result.cuts.map((c) => c + offset + offsetTicks))
          } catch {
            task.signal.throwIfAborted()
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
                start: s.start + offset + offsetTicks,
                end: s.end + offset + offsetTicks,
              })
          } catch {
            task.signal.throwIfAborted()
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
        }
      }
      const fallback = highlights(source.duration, localCuts, transcript, peaks, offsetTicks, span)
      source.candidates = fallback
      return {
        reference: this.getReference(source.id),
        candidates: fallback,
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
    externalGuard?: () => void,
  ) {
    const { signal, report } = task
    const item = await this.skills.get(skillId, id)
    if (!item.previewClipPath) throw Error('纯配方凭证没有本地视频切片，可直接手动编辑技巧标注')
    const clip = archiveEntry(this.skills.dir(skillId), item.previewClipPath)
    const aiGuard =
      externalGuard ??
      (mode !== 'local' && this.online?.canUseRemoteLlm() && this.online.settings.shareFrames
        ? this.online.contextGuard()
        : undefined)
    return withTemp(this.cache, async (dir) => {
      const warnings: string[] = []
      const optional = async <T>(label: string, run: () => Promise<T>, checkAiGuard = false) => {
        try {
          return await run()
        } catch (error) {
          signal.throwIfAborted()
          if (checkAiGuard) aiGuard?.()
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
      aiGuard?.()
      const preserved = item.annotations.filter((entry) => entry.source !== 'ai')
      const previousAi = item.annotations.filter((entry) => entry.source === 'ai')
      if (mode !== 'vlm') {
        item.cuts = scan.cuts
        item.transitions = scan.transitions
        item.annotations = [
          ...preserved,
          ...previousAi,
          ...scan.annotations.filter(
            (local) =>
              !previousAi.some(
                (entry) => entry.category === local.category && Math.abs(entry.atTicks - local.atTicks) < SECOND / 5,
              ),
          ),
        ].slice(0, 200)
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

      // Parallel VLM Multimodal Style Distillation (Magpie Gemini native video+audio / Magpie GPT timestamped storyboard)
      if (mode !== 'local') {
        if (this.online?.canUseRemoteLlm() && (this.online.settings.shareFrames || aiGuard)) {
          await optional(
            'AI 多模态审美蒸馏',
            async () => {
              aiGuard?.()
              if (!this.online!.settings.shareFrames) throw Error('已关闭参考画面共享')
              const { parsed, mode: carrierMode, includedAudio } = await analyzeClipWithMultimodal({
                tools: this.tools,
                online: this.online!,
                clipFile: clip,
                lengthTicks: length,
                hasAudio,
                cuts: item.cuts,
                onsets: scan.onsets,
                colorFingerprint: scan.colorFingerprint,
                speech: item.speech,
                dir,
                signal,
                report,
                fontPath: this.fontPath,
                guard: aiGuard,
              })
              aiGuard?.()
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
              item.annotations = [
                ...preserved,
                ...aiAnns,
                ...scan.annotations.filter(
                  (local) =>
                    !aiAnns.some(
                      (entry) => entry.category === local.category && Math.abs(entry.atTicks - local.atTicks) < SECOND / 5,
                    ),
                ),
              ].slice(0, 200)
              observation.push(
                (carrierMode === 'native-video'
                  ? includedAudio
                    ? '原生音视频'
                    : '原生视频（无音轨）'
                  : '故事板视觉') +
                  '蒸馏提取 ' +
                  aiAnns.length +
                  ' 条结构化技巧',
              )
            },
            true,
          )
        } else if (mode === 'vlm') {
          throw Error('请先在 AI 设置中配置支持视觉的模型（如 Magpie / Gemini / OpenAI / Anthropic）')
        }
      }

      aiGuard?.()
      item.tags = tags
      if (observation.length) item.notes.aiObservation = observation.join('。')
      item.notes.updatedAt = new Date().toISOString()
      report(0.98, '更新凭证索引')
      const skill = await this.skills.update(
        skillId,
        revision,
        async (items, target) => {
          aiGuard?.()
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
        },
        undefined,
        undefined,
        aiGuard,
      )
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
