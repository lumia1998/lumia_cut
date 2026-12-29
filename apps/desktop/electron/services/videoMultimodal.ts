import { randomUUID } from 'node:crypto'
import { copyFile, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { SECOND, type Reference, type TechniqueCategory } from '@lumia/core-schema'
import type { MediaTools } from './tools'
import { inputFile, type Progress } from './media'
import type { InlineMedia } from './agent'
import { vlmAnalysisResult } from './agent'
import type { Online } from './online'

const MAX_INLINE_VIDEO_BYTES = 12 * 1024 * 1024 // ~16 MB base64, safe for Gemini / Magpie gateways
const MIN_CLIP_TICKS = 5 * SECOND
const MAX_CLIP_TICKS = 15 * SECOND

const vlmParamValue = z.union([z.string().max(120), z.number(), z.boolean()])

export const aestheticHighlightItem = z.object({
  startSeconds: z.number().min(0),
  endSeconds: z.number().min(0).optional(),
  title: z.string().trim().min(1).max(80).default('AI 审美高光'),
  reason: z.string().trim().min(1).max(60),
  aestheticNote: z.string().trim().max(400).default(''),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
  techniques: z
    .array(
      z.object({
        atSeconds: z.number().min(0),
        endSeconds: z.number().min(0).optional(),
        category: z.enum(['cut', 'transition', 'motion', 'text', 'sfx', 'color', 'pacing', 'other'] as [
          TechniqueCategory,
          ...TechniqueCategory[],
        ]),
        technique: z.string().trim().min(1).max(120),
        params: z.record(z.string(), vlmParamValue).optional(),
        note: z.string().max(400).default(''),
      }),
    )
    .max(12)
    .default([]),
})

export const aestheticVideoPlan = z.object({
  overallAesthetic: z.string().trim().max(3000).default(''),
  styleTags: z.array(z.string().trim().min(1).max(40)).max(16).default([]),
  highlights: z.array(aestheticHighlightItem).max(12).default([]),
})

export type AestheticHighlight = z.infer<typeof aestheticHighlightItem>
export type AestheticVideoPlan = z.infer<typeof aestheticVideoPlan>

export interface CalibratedHighlight {
  at: number
  end: number
  title: string
  reason: string
  note: string
  tags: string[]
  techniques: AestheticHighlight['techniques']
  source: 'ai'
}

export interface MultimodalVideoResult {
  mode: 'native-video' | 'storyboard'
  includedAudio: boolean
  plan: AestheticVideoPlan
  highlights: CalibratedHighlight[]
  candidates: Reference['candidates']
  notice?: string
}

export function extractJsonObject(raw: string): unknown {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw Error('模型未返回有效 JSON 结构')
  return JSON.parse(raw.slice(start, end + 1))
}

export function videoEncodingProfile(durationSec: number, purpose: 'overview' | 'clip' = 'overview') {
  if (purpose === 'clip') {
    // 5-15s evidence clip distillation needs crisp 720p text/subtitles and 4fps transition visibility.
    return { maxSide: 1280, fps: 4, crf: 23, audioBitrate: '64k' }
  }
  if (durationSec <= 30) return { maxSide: 960, fps: 2, crf: 25, audioBitrate: '64k' }
  if (durationSec <= 150) return { maxSide: 720, fps: 1.5, crf: 27, audioBitrate: '48k' }
  if (durationSec <= 480) return { maxSide: 640, fps: 0.75, crf: 28, audioBitrate: '32k' }
  return { maxSide: 540, fps: 0.5, crf: 29, audioBitrate: '24k' }
}

export async function prepareNativeVideoPayload(
  tools: MediaTools,
  file: string,
  durationSec: number,
  dir: string,
  signal: AbortSignal,
  hasAudio: boolean,
  maxBytes = MAX_INLINE_VIDEO_BYTES,
  purpose: 'overview' | 'clip' = 'overview',
): Promise<{ media: InlineMedia; fps: number; maxSide: number; bytes: number } | null> {
  // Over 20 minutes, switch cleanly to full-video timestamped storyboards rather than truncating the tail.
  if (durationSec > 1200) return null
  const safeSpan = Math.max(1, durationSec)
  const profile = videoEncodingProfile(safeSpan, purpose)
  const out = join(dir, 'vlm-video.mp4')
  const scale = `fps=${profile.fps},scale='min(iw,${profile.maxSide})':'min(ih,${profile.maxSide})':force_original_aspect_ratio=decrease:force_divisible_by=2`
  await tools.ffmpeg(
    [
      '-v',
      'error',
      ...inputFile(file),
      '-t',
      safeSpan.toFixed(2),
      '-vf',
      scale,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      String(profile.crf),
      '-pix_fmt',
      'yuv420p',
      ...(hasAudio ? ['-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', profile.audioBitrate] : ['-an']),
      '-movflags',
      '+faststart',
      out,
    ],
    { signal, cwd: dir, timeout: 120000 },
  )
  const info = await stat(out).catch(() => null)
  if (!info?.isFile() || info.size === 0 || info.size > maxBytes) return null
  const buf = await readFile(out)
  return {
    media: { mimeType: 'video/mp4', data: buf.toString('base64') },
    fps: profile.fps,
    maxSide: profile.maxSide,
    bytes: buf.length,
  }
}

export async function buildTimestampedStoryboards(
  tools: MediaTools,
  file: string,
  durationSec: number,
  dir: string,
  signal: AbortSignal,
  options: {
    maxSheets?: number
    cols?: number
    rows?: number
    cellWidth?: number
    cellHeight?: number
    jpegQuality?: number
    offsetSec?: number
    fontPath?: string
  } = {},
): Promise<{ images: string[]; fps: number; totalFrames: number }> {
  const cols = options.cols ?? 3
  const rows = options.rows ?? 3
  const maxSheets = options.maxSheets ?? (durationSec <= 25 ? 2 : durationSec <= 120 ? 3 : durationSec <= 360 ? 4 : 5)
  const cellWidth = options.cellWidth ?? 480
  const cellHeight = options.cellHeight ?? 270
  const jpegQuality = options.jpegQuality ?? 3
  const maxFrames = cols * rows * maxSheets
  const safeDuration = Math.max(1, durationSec)
  const targetFrames = Math.min(maxFrames, Math.max(6, Math.round(safeDuration <= 20 ? safeDuration * 1.2 : maxFrames)))
  // Evenly span the entire video duration (including 30-60+ min videos) without resampling PTS drift.
  const fps = Math.max(1 / 3600, Math.min(3, targetFrames / safeDuration))
  const stepSec = 1 / fps
  const selectThreshold = Math.max(0.001, stepSec - 0.0005)
  const offsetSec = options.offsetSec ?? 0

  let fontFilter = ''
  if (options.fontPath && (await stat(options.fontPath).catch(() => null))?.isFile()) {
    const localFont = join(dir, 'sb-font.ttf')
    await copyFile(options.fontPath, localFont)
    const timeExpr =
      offsetSec > 0
        ? `%{eif\\:trunc(t+${offsetSec.toFixed(2)})\\:d}.%{eif\\:mod(trunc((t+${offsetSec.toFixed(2)})*10)\\,10)\\:d}s`
        : `%{eif\\:trunc(t)\\:d}.%{eif\\:mod(trunc(t*10)\\,10)\\:d}s`
    const fontSize = cellWidth >= 600 ? 20 : 17
    fontFilter = `,drawtext=fontfile=sb-font.ttf:text='${timeExpr}':x=w-tw-8:y=h-th-6:fontsize=${fontSize}:fontcolor=white:box=1:boxcolor=black@0.78:boxborderw=4`
  }

  // Use select (instead of fps) so original frame PTS `t` is preserved verbatim into drawtext!
  const vf =
    `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${selectThreshold.toFixed(4)})',` +
    `scale=${cellWidth}:${cellHeight}:force_original_aspect_ratio=decrease,` +
    `pad=${cellWidth}:${cellHeight}:(ow-iw)/2:(oh-ih)/2:black` +
    fontFilter +
    `,tile=${cols}x${rows}`

  const prefix = 'sb-' + randomUUID().slice(0, 6) + '-'
  const pattern = join(dir, `${prefix}%02d.jpg`)
  await tools.ffmpeg(
    [
      '-v',
      'error',
      ...inputFile(file),
      '-vf',
      vf,
      '-fps_mode',
      'passthrough',
      '-q:v',
      String(jpegQuality),
      '-frames:v',
      String(maxSheets),
      pattern,
    ],
    { signal, cwd: dir, timeout: 120000 },
  )

  const files = (await readdir(dir))
    .filter((name) => name.startsWith(prefix) && name.endsWith('.jpg'))
    .sort()
    .slice(0, maxSheets)
  const images: string[] = []
  for (const name of files) {
    const buf = await readFile(join(dir, name)).catch(() => null)
    if (buf?.length) images.push('data:image/jpeg;base64,' + buf.toString('base64'))
  }
  return { images, fps, totalFrames: Math.min(maxFrames, Math.ceil(safeDuration * fps)) }
}

function nearestCut(targetTicks: number, cuts: number[], toleranceTicks = Math.round(0.45 * SECOND)) {
  let best = targetTicks
  let bestDist = toleranceTicks + 1
  for (const cut of cuts) {
    const dist = Math.abs(cut - targetTicks)
    if (dist < bestDist) {
      bestDist = dist
      best = cut
    }
  }
  return best
}

export function snapHighlightsToCuts(
  items: AestheticHighlight[],
  cuts: number[],
  durationTicks: number,
  offsetTicks = 0,
  spanTicks = durationTicks - offsetTicks,
  limit = 6,
): CalibratedHighlight[] {
  const minBound = Math.max(0, offsetTicks)
  const maxBound = Math.min(durationTicks, offsetTicks + spanTicks)
  const available = maxBound - minBound
  if (available < MIN_CLIP_TICKS) return []

  const results: CalibratedHighlight[] = []
  for (const item of items) {
    const rawStart = Math.round(item.startSeconds * SECOND)
    const rawEnd =
      item.endSeconds !== undefined && item.endSeconds > item.startSeconds
        ? Math.round(item.endSeconds * SECOND)
        : rawStart + 8 * SECOND
    const desiredLen = Math.min(MAX_CLIP_TICKS, Math.max(MIN_CLIP_TICKS, rawEnd - rawStart))

    let start = Math.min(maxBound - MIN_CLIP_TICKS, Math.max(minBound, rawStart))
    if (cuts.length) {
      const snappedStart = nearestCut(start, cuts)
      if (snappedStart >= minBound && snappedStart <= maxBound - MIN_CLIP_TICKS) start = snappedStart
    }
    let end = Math.min(maxBound, start + desiredLen)
    if (cuts.length) {
      const snappedEnd = nearestCut(end, cuts)
      if (snappedEnd - start >= MIN_CLIP_TICKS && snappedEnd - start <= MAX_CLIP_TICKS && snappedEnd <= maxBound) {
        end = snappedEnd
      }
    }
    if (end - start < MIN_CLIP_TICKS) {
      start = Math.max(minBound, end - MIN_CLIP_TICKS)
    }
    if (results.some((existing) => Math.abs(existing.at - start) < Math.round(2.5 * SECOND))) continue
    results.push({
      at: start,
      end,
      title: item.title.slice(0, 80),
      reason: item.reason.slice(0, 60),
      note: item.aestheticNote.slice(0, 400),
      tags: item.tags,
      techniques: item.techniques,
      source: 'ai',
    })
    if (results.length >= limit) break
  }
  return results
}

export async function analyzeVideoAesthetics(params: {
  tools: MediaTools
  online: Online
  file: string
  durationTicks: number
  offsetTicks: number
  spanTicks: number
  hasAudio: boolean
  cuts: number[]
  speechSummary?: string
  dir: string
  signal: AbortSignal
  report: Progress
  fontPath?: string
  maxHighlights?: number
  guard?: () => void
}): Promise<MultimodalVideoResult> {
  const {
    tools,
    online,
    file,
    durationTicks,
    offsetTicks,
    spanTicks,
    hasAudio,
    cuts,
    speechSummary,
    dir,
    signal,
    report,
    fontPath,
    maxHighlights = 6,
  } = params
  const spanSec = Math.max(1, spanTicks / SECOND)
  const offsetSec = offsetTicks / SECOND
  const cutHint = cuts.length
    ? cuts
        .slice(0, 48)
        .map((c) => (c / SECOND).toFixed(2) + 's')
        .join(', ')
    : '未提供'

  const guard = params.guard ?? online.contextGuard()
  const includeAudio = hasAudio && online.settings.shareTranscript
  const assertShareContext = () => {
    guard()
    if (!online.settings.shareFrames) throw Error('已关闭参考画面共享，请重新发送')
    if (includeAudio && !online.settings.shareTranscript) throw Error('逐字稿与视频音轨共享权限已变更，请重新发送')
  }

  const basePrompt = (modeDesc: string) => {
    assertShareContext()
    const allowedSpeech = online.settings.shareTranscript && speechSummary ? speechSummary : undefined
    return (
      `你是一位拥有高级电影感与商业成片审美的顶级视频剪辑总监。下面提供了一段 ${spanSec.toFixed(1)} 秒视频（时间范围 ${offsetSec.toFixed(1)}s ~ ${(offsetSec + spanSec).toFixed(1)}s，载体：${modeDesc}）。\n` +
      `请完全基于你自己的**画面构图审美、叙事张力、节奏起承转合、运镜与转场巧思、情绪留白、字幕/视觉设计与音画配合**，挑出最值得剪辑师学习的 ${Math.min(maxHighlights, Math.max(2, Math.round(spanSec / 12)))}~${maxHighlights} 段高光示范区间（每段 5~15 秒）。\n` +
      `不要追求“最吵闹”或迎合弹幕，哪怕是安静的高级留白、精准匹配剪辑（Match Cut）、克制而有力的黄金开场钩子、巧妙的构图/配色转折都应当优先入选。\n` +
      `参考锚点（仅用于帮助你对齐精确秒数，切勿机械按切点选段）：\n` +
      `- 本地实测镜头切点：${cutHint}\n` +
      (allowedSpeech ? `- 口播/字幕参考：${allowedSpeech.slice(0, 2000)}\n` : '') +
      `请严格只输出一个合法 JSON 对象（不要用 Markdown 代码块包裹）：\n` +
      `{\n` +
      `  "overallAesthetic": "用中文精炼总结整片的视觉审美、剪辑节奏规律、镜头语言、色调氛围和音画关系",\n` +
      `  "styleTags": ["风格标签1", "风格标签2"],\n` +
      `  "highlights": [\n` +
      `    {\n` +
      `      "startSeconds": ${offsetSec.toFixed(1)},\n` +
      `      "endSeconds": ${Math.min(offsetSec + spanSec, offsetSec + 8).toFixed(1)},\n` +
      `      "title": "简短片段名（如：黄金开场反差钩子）",\n` +
      `      "reason": "6~14字审美标签（如：构图留白·情绪推进 / 匹配剪辑·鼓点转场）",\n` +
      `      "aestheticNote": "具体说明这段为何高级、剪辑师应如何复刻其节奏/构图/转场/音画技巧",\n` +
      `      "tags": ["标签1", "标签2"],\n` +
      `      "techniques": [{"atSeconds": 0.5, "category": "cut|transition|motion|text|sfx|color|pacing|other", "technique": "具体技法", "note": "可执行说明"}]\n` +
      `    }\n` +
      `  ]\n` +
      `}\n` +
      `要求：startSeconds / endSeconds 必须落在 ${offsetSec.toFixed(1)} ~ ${(offsetSec + spanSec).toFixed(1)} 之间且每段时长 5~15 秒；techniques[].atSeconds 为相对于该段 startSeconds 的偏移秒数（0 ~ 片段时长）；所有描述必须基于你真实看到/听到的内容，禁止编造未出现的画面或特效。`
    )
  }

  const systemPrompt = '你是顶级影视剪辑总监与视觉审美分析专家。仅输出合法 JSON，不附带额外解释。'
  assertShareContext()
  let plan: AestheticVideoPlan | undefined
  let calibrated: CalibratedHighlight[] = []
  let mode: 'native-video' | 'storyboard' = 'storyboard'
  let fallbackNotice: string | undefined

  if (online.supportsNativeVideo()) {
    assertShareContext()
    report(0.18, includeAudio ? '压缩轻量音视频代理（直传多模态模型）' : '压缩轻量无声视频代理（直传多模态模型）')
    const payload = await prepareNativeVideoPayload(tools, file, spanSec, dir, signal, includeAudio).catch((error) => {
      signal.throwIfAborted()
      assertShareContext()
      fallbackNotice = '轻量视频编码失败，已切换故事板分析（' + String(error).slice(0, 60) + '）'
      return null
    })
    if (payload) {
      assertShareContext()
      report(0.45, `调用 ${online.settings.model} 原生${includeAudio ? '音视频' : '视频'}审美分析`)
      try {
        const promptText = basePrompt(
          `完整轻量视频（${payload.maxSide}p / ${payload.fps}fps${includeAudio ? ' + 音频' : '，无音轨'}）`,
        )
        const raw = await online.complete(systemPrompt, promptText, signal, undefined, [payload.media])
        assertShareContext()
        const parsed = aestheticVideoPlan.parse(extractJsonObject(raw))
        const snapped = snapHighlightsToCuts(parsed.highlights, cuts, durationTicks, offsetTicks, spanTicks, maxHighlights)
        if (!snapped.length) throw Error('原生视频未返回有效高光区间')
        plan = parsed
        calibrated = snapped
        mode = 'native-video'
      } catch {
        signal.throwIfAborted()
        assertShareContext()
        fallbackNotice = '当前网关/模型未返回有效原生视频分析，已自动回退为带时间戳故事板分析'
      }
    } else if (!fallbackNotice) {
      fallbackNotice = '视频时长或体积超过内联上限，已自动切换为全片带时间戳故事板分析'
    }
  }

  if (!plan) {
    assertShareContext()
    report(0.32, '生成整片高清带时间戳 3×3 故事板拼图')
    const board = await buildTimestampedStoryboards(tools, file, spanSec, dir, signal, {
      offsetSec,
      fontPath,
    })
    if (!board.images.length) throw Error('未能从视频生成故事板画面')
    assertShareContext()
    report(0.58, `调用 ${online.settings.model} 审阅全片故事板（${board.images.length} 张高清拼图）`)
    const promptText = basePrompt(
      `${board.images.length} 张 3×3 高清故事板拼图（每格 480×270），每格右下角标有精确秒数，从左到右、从上到下按时间排列`,
    )
    const raw = await online.complete(systemPrompt, promptText, signal, board.images)
    assertShareContext()
    report(0.88, '校准 AI 审美高光时间点')
    plan = aestheticVideoPlan.parse(extractJsonObject(raw))
    calibrated = snapHighlightsToCuts(plan.highlights, cuts, durationTicks, offsetTicks, spanTicks, maxHighlights)
    mode = 'storyboard'
  } else {
    report(0.88, '校准 AI 审美高光时间点')
  }

  const candidates: Reference['candidates'] = calibrated.map((item) => ({
    at: item.at,
    end: item.end,
    reason: item.reason,
    note: item.note || item.title,
    source: 'ai',
  }))

  return {
    mode,
    includedAudio: mode === 'native-video' ? includeAudio : false,
    plan,
    highlights: calibrated,
    candidates,
    notice: fallbackNotice,
  }
}

export async function analyzeClipWithMultimodal(params: {
  tools: MediaTools
  online: Online
  clipFile: string
  lengthTicks: number
  hasAudio: boolean
  cuts: number[]
  onsets: number[]
  colorFingerprint: unknown
  speech: string
  dir: string
  signal: AbortSignal
  report: Progress
  fontPath?: string
  guard?: () => void
}): Promise<{ parsed: z.infer<typeof vlmAnalysisResult>; mode: 'native-video' | 'storyboard'; includedAudio: boolean }> {
  const {
    tools,
    online,
    clipFile,
    lengthTicks,
    hasAudio,
    cuts,
    onsets,
    colorFingerprint,
    speech,
    dir,
    signal,
    report,
    fontPath,
  } = params
  const durationSec = Math.max(1, lengthTicks / SECOND)
  const guard = params.guard ?? online.contextGuard()
  const includeAudio = hasAudio && online.settings.shareTranscript
  const assertShareContext = () => {
    guard()
    if (!online.settings.shareFrames) throw Error('已关闭参考画面共享，请重新发送')
    if (includeAudio && !online.settings.shareTranscript) throw Error('逐字稿与视频音轨共享权限已变更，请重新发送')
  }
  const promptFor = (carrier: string) => {
    assertShareContext()
    return (
      '你是一名顶级视频剪辑师与审美拆解专家。以下是来自一段 ' +
      durationSec.toFixed(1) +
      ' 秒参考视频片段的多模态内容（载体：' +
      carrier +
      '；已检测到精确切点：' +
      (cuts.length ? cuts.map((c) => (c / SECOND).toFixed(2) + 's').join(', ') : '无') +
      '；像素实测色彩参考：' +
      JSON.stringify(colorFingerprint) +
      '；声音瞬态峰值秒数：' +
      (onsets.length ? onsets.map((tick) => (tick / SECOND).toFixed(2)).join(', ') : '无') +
      '；口播文字：' +
      (online.settings.shareTranscript ? speech || '无' : '未提供') +
      '）。\n' +
      '请结合你自己的画面审美、节奏感与音画关系，重点拆解可直接复用到其他视频的剪辑技巧（例如具体转场样式如渐变/闪白/推拉配什么类型的音效、字幕与花字的配色/描边/动效、运镜与调色规律），严格输出一个合法 JSON 对象（不要用 Markdown 代码块包裹）：\n' +
      '{\n' +
      '  "visualSummary": "用中文总结这段片段的审美亮点、镜头构图、节奏、转场、运镜、画面特效、文字排版、调色与音画配合规律",\n' +
      '  "tags": ["关键词1","关键词2"],\n' +
      '  "colorGrade": {"preset":"none|cinematic|vivid|warm|cool|bw|vintage|cyber","brightness":0,"contrast":1.08,"saturation":1.05,"temperature":0.06,"vignette":0.1},\n' +
      '  "captionStyle": {"size":62,"hexColor":"#FFFFFF","keywordColor":"#FFE600","strokeColor":"#000000","strokeWidth":4,"y":0.34,"bubble":"可选气泡模板名","fxTemplate":"可选花字动效如pop/slide/bounce","highlight":true},\n' +
      '  "techniques": [{"atSeconds":1.5,"category":"cut|transition|motion|text|sfx|color|pacing|other","technique":"具体技巧名","params":{"effectType":"可选:bloom/prism/leak/sparkle/snow/rain/film/scan/mosaic/mirror/ripple/swirl/shake/impact/radial/split","cameraMove":"可选:push/pull/left/right/up/down/punch/tilt","preset":"可选转场或滤镜名","speeds":"可选变速曲线如1,2,0.7,1","intensity":0.6,"durationMs":300,"offsetMs":-60},"note":"简明可执行说明"}]\n' +
      '}\n' +
      '注意：colorGrade、captionStyle 和 params 中只填写你真实观察到的字段，不要编造未出现的特效。'
    )
  }

  const systemPrompt = '仅输出合法 JSON，不要附带额外解释。'
  assertShareContext()
  let parsed: z.infer<typeof vlmAnalysisResult> | undefined
  let mode: 'native-video' | 'storyboard' = 'storyboard'

  if (online.supportsNativeVideo()) {
    assertShareContext()
    report(0.76, includeAudio ? '打包 720p 高清片段音视频直传多模态模型' : '打包 720p 高清无声片段直传多模态模型')
    const payload = await prepareNativeVideoPayload(
      tools,
      clipFile,
      durationSec,
      dir,
      signal,
      includeAudio,
      MAX_INLINE_VIDEO_BYTES,
      'clip',
    ).catch(() => {
      signal.throwIfAborted()
      assertShareContext()
      return null
    })
    if (payload) {
      assertShareContext()
      report(0.82, '调用视觉模型原生解析高清剪辑技巧')
      try {
        const promptText = promptFor(
          `高清原生视频片段（${payload.maxSide}p / ${payload.fps}fps${includeAudio ? ' + 音轨' : '，无音轨'}）`,
        )
        const raw = await online.complete(systemPrompt, promptText, signal, undefined, [payload.media])
        assertShareContext()
        parsed = vlmAnalysisResult.parse(extractJsonObject(raw))
        mode = 'native-video'
      } catch {
        signal.throwIfAborted()
        assertShareContext()
      }
    }
  }

  if (!parsed) {
    assertShareContext()
    report(0.76, '生成高清 2×2 带时间戳故事板进行视觉蒸馏')
    const board = await buildTimestampedStoryboards(tools, clipFile, durationSec, dir, signal, {
      maxSheets: 3,
      cols: 2,
      rows: 2,
      cellWidth: 640,
      cellHeight: 360,
      jpegQuality: 2,
      fontPath,
    })
    if (!board.images.length) throw Error('未能抽取参考画面')
    assertShareContext()
    report(0.82, '调用视觉模型提取剪辑技巧与字幕/转场样式')
    const promptText = promptFor(
      `高清 2×2 带时间戳故事板（${board.images.length} 张，每格 640×360，按时间从左到右、从上到下排列）`,
    )
    const raw = await online.complete(systemPrompt, promptText, signal, board.images)
    assertShareContext()
    parsed = vlmAnalysisResult.parse(extractJsonObject(raw))
    mode = 'storyboard'
  }

  return { parsed, mode, includedAudio: mode === 'native-video' ? includeAudio : false }
}
