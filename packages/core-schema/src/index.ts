import { z } from 'zod'
import { speedCurve, averageSpeed } from './warp'
export * from './warp'
import { transitionType, filterPreset, projectFont, soundId, styleDecision, styleTuning, type StyleTuning } from './style'
export * from './style'
import { frame, projectRate, rate, SECOND, ticks } from './time'
export * from './time'
import { studioCommand, type StudioCommand, type StudioEvent } from './studio'
export * from './studio'
export * from './recipe'
import { portrait, videoEffect, type FacePoint, type CubeLut, type StickerHint } from './visual'
export * from './visual'
import { validTextRanges } from './textRanges'
export * from './textRanges'

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
const title = z.string().trim().min(1).max(260)
export const size = z.union([z.literal(720), z.literal(1080), z.literal(2160)])
export const proxySize = z.union([z.literal(720), z.literal(1080), z.literal(540)])
export type ProxySize = z.infer<typeof proxySize>

export const canvas = z.union([
  z.strictObject({ width: z.literal(1280), height: z.literal(720) }),
  z.strictObject({ width: z.literal(1920), height: z.literal(1080) }),
  z.strictObject({ width: z.literal(3840), height: z.literal(2160) }),
  z.strictObject({ width: z.literal(720), height: z.literal(1280) }),
  z.strictObject({ width: z.literal(1080), height: z.literal(1920) }),
  z.strictObject({ width: z.literal(2160), height: z.literal(3840) }),
  z.strictObject({ width: z.literal(1080), height: z.literal(1080) }),
  z.strictObject({ width: z.literal(1440), height: z.literal(1080) }),
])
export type CanvasSize = z.infer<typeof canvas>

export const canvasPresets = [
  { key: '16:9-1080', label: '16:9 横屏 1080p', ratio: '16:9' as const, width: 1920 as const, height: 1080 as const },
  { key: '16:9-4k', label: '16:9 横屏 4K', ratio: '16:9' as const, width: 3840 as const, height: 2160 as const },
  { key: '16:9-720', label: '16:9 横屏 720p', ratio: '16:9' as const, width: 1280 as const, height: 720 as const },
  { key: '9:16-1080', label: '9:16 竖屏 1080p (抖音/小红书)', ratio: '9:16' as const, width: 1080 as const, height: 1920 as const },
  { key: '9:16-4k', label: '9:16 竖屏 4K', ratio: '9:16' as const, width: 2160 as const, height: 3840 as const },
  { key: '9:16-720', label: '9:16 竖屏 720p', ratio: '9:16' as const, width: 720 as const, height: 1280 as const },
  { key: '1:1-1080', label: '1:1 方形 1080×1080', ratio: '1:1' as const, width: 1080 as const, height: 1080 as const },
  { key: '4:3-1080', label: '4:3 经典 1440×1080', ratio: '4:3' as const, width: 1440 as const, height: 1080 as const },
] as const

export function outputDimensions(c: CanvasSize, resolution: z.infer<typeof size>): { width: number; height: number } {
  if (c.height > c.width) {
    // Portrait (9:16): resolution specifies short side (width: 720 / 1080 / 2160)
    const width = resolution
    const height = Math.round((width * c.height) / c.width / 2) * 2
    return { width, height }
  }
  if (c.width === c.height) return { width: resolution, height: resolution }
  const height = resolution
  const width = Math.round((height * c.width) / c.height / 2) * 2
  return { width, height }
}

const path = z
  .string()
  .min(1)
  .max(32767)
  .refine((p) => !p.includes('\0'))
export const mouthRate = 25
const mouthSequence = z.string().min(1).max(86400 * mouthRate).regex(/^[0-4]+$/)
export const asset = z.strictObject({
  id,
  name: title,
  kind: z.enum(['image', 'audio', 'video']),
  sourcePath: path,
  durationTicks: ticks.positive(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  fps: rate.optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  hasAudio: z.boolean(),
  proxyPath: path.optional(),
  thumbnail: path.optional(),
  waveform: z.array(z.number().min(0).max(1)).max(2048).optional(),
  // Source-time SAPI mouth poses. A dot leaves the frame to the energy detector.
  visemes: z.string().min(1).max(86400 * mouthRate).regex(/^[0-4.]+$/).optional(),
  compoundSceneId: id.optional(),
  origin: z.strictObject({
    provider: z.string().max(80),
    author: z.string().max(512).optional(),
    license: z.string().max(512),
    url: z.string().max(2048).optional(),
    model: z.string().max(512).optional(),
    redistribution: z.enum(['allowed', 'private', 'review']),
  }).optional(),
})
export type MediaAsset = z.infer<typeof asset>

const timedText = z.strictObject({ start: ticks, end: ticks, text: z.string().min(1).max(1000) })
const token = timedText.refine((t) => t.end > t.start)
export const speech = z.strictObject({
  language: z.string().max(12),
  source: z.string().max(120),
  segments: z.array(
    timedText.extend({ words: z.array(token), speaker: z.string().optional() }).refine((t) => t.end > t.start),
  ),
})
export const annotation = z.strictObject({
  summary: z.string().max(5000),
  tags: z.array(z.string().max(100)).max(100),
  chapters: z.array(z.strictObject({ at: ticks, title: z.string().max(300) })),
  source: title,
})
export const transcript = speech.extend({ assetId: id, analysis: annotation.optional() })
export type Transcript = z.infer<typeof transcript>
export const voice = z.strictObject({
  text: z.string(),
  language: z.string(),
  emotion: z.string(),
  event: z.string(),
})
export const language = z.enum(['auto', 'zh', 'en'])

export const workshopChatContext = z.strictObject({
  skillId: id.optional(),
  referenceId: id.optional(),
  evidenceId: id.optional(),
})
export type WorkshopChatContext = z.infer<typeof workshopChatContext>

export const chatTurn = z.strictObject({
  role: z.enum(['user', 'assistant']),
  text: z.string().min(1).max(4000),
})
export type ChatTurn = z.infer<typeof chatTurn>

export const aiInput = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('voice'),
    pcm: z.instanceof(Uint8Array).refine((a) => a.length > 0 && a.length <= 1920000),
  }),
  z.strictObject({ type: z.literal('transcribe'), assetId: id, language }),
  z.strictObject({ type: z.literal('analyze'), assetId: id, text: z.string().min(1).max(500000) }),
  z.strictObject({
    type: z.literal('chat'),
    text: z.string().min(1).max(8192),
    history: z.array(chatTurn).max(20).optional(),
    image: z.string().max(500000).startsWith('data:image/jpeg;base64,').optional(),
    scope: z.enum(['editor', 'workshop']).optional(),
    workshop: workshopChatContext.optional(),
  }),
])
export type AiInput = z.infer<typeof aiInput>

export const aiResult = z.union([voice, speech, annotation, z.strictObject({ answer: z.string() })])
export const aiJob = z.strictObject({
  id,
  kind: z.enum(['voice', 'transcribe', 'analyze', 'chat']),
  status: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
  stage: z.string(),
  progress: z.number().min(0).max(1),
  message: z.string().optional(),
  partial: z.string().optional(),
  trace: z.array(z.string().max(240)).max(24).optional(),
  result: aiResult.optional(),
  citations: z.array(z.string().max(220)).max(8).optional(),
})
export type AiJob = z.infer<typeof aiJob>
export const editorContext = z.strictObject({ selected: z.array(id), tick: ticks })

export const apiProtocol = z.enum(['auto', 'responses', 'chat-completions', 'messages', 'gemini-v1beta'])
export type ApiProtocol = z.infer<typeof apiProtocol>
export const imageApiProtocol = z.enum(['auto', 'images-generations', 'gemini-v1beta'])
export type ImageApiProtocol = z.infer<typeof imageApiProtocol>

export const discoveredModelSource = z.strictObject({
  kind: z.literal('magpie'),
  providerId: z.string().min(1).max(256),
  label: z.string().min(1).max(4096),
  discoveredName: z.string().min(1).max(1024).optional(),
})
export type DiscoveredModelSource = z.infer<typeof discoveredModelSource>

export const discoveredModel = z.strictObject({
  id: z.string().min(1).max(512),
  displayName: z.string().max(1024).optional(),
  ownedBy: z.string().max(256).optional(),
  magpieLabel: z.string().max(4096).optional(),
  discoveredSource: discoveredModelSource.optional(),
  opaqueModelId: z.literal(true).optional(),
  kind: z.enum(['chat', 'image', 'video', 'audio', 'embedding', 'other']).optional(),
  outputModalities: z.array(z.string().max(40)).max(16).optional(),
  pricing: z
    .strictObject({
      prompt: z.string().max(64).optional(),
      completion: z.string().max(64).optional(),
    })
    .optional(),
  supportedReasoningLevels: z.array(z.string().max(40)).max(16).optional(),
  defaultReasoningLevel: z.string().max(40).optional(),
  recommendedProtocol: z.enum(['responses', 'chat-completions', 'messages', 'gemini-v1beta']).optional(),
})
export type DiscoveredModel = z.infer<typeof discoveredModel>

export const assistantSettings = z.strictObject({
  provider: z.enum(['local', 'ollama', 'magpie', 'openai', 'gemini', 'anthropic']),
  protocol: apiProtocol.optional(),
  model: z.string().max(512),
  endpoint: z.string().max(500),
  reasoningLevel: z.string().max(40).optional(),
  routeProtocols: z.record(z.string(), apiProtocol).optional(),
  shareTranscript: z.boolean(),
  shareSkill: z.boolean().optional(),
  shareFrames: z.boolean().optional(),
  mcp: z.boolean(),
  hotkey: z.enum(['F8', 'F9', 'F10']),
  maxSeconds: z.int().min(3).max(60),
  imageProvider: z.enum(['gemini', 'openai', 'magpie']).optional(),
  imageProtocol: imageApiProtocol.optional(),
  imageModel: z.string().max(512).optional(),
  imageEndpoint: z.string().max(500).optional(),
  imageTransparent: z.boolean().optional(),
  hfMirror: z.string().max(300).optional(),
  mattingDevice: z.union([z.literal('auto'), z.int().min(0).max(63)]).optional(),
  proxyUrl: z.string().max(300).optional(),
  hindsightUrl: z.string().max(300).optional(),
})
export type AssistantSettings = z.infer<typeof assistantSettings>

export const assetService = z.enum(['freesound', 'pixabay', 'pexels'])
export type OnlineMedia = { id: string; title: string; author: string; license: string; url: string }
export interface ProviderProbe {
  ok: boolean
  name?: string
  endpoint: string
  models: string[]
  discovered?: DiscoveredModel[]
  imageModels?: DiscoveredModel[]
  speechModels?: DiscoveredModel[]
  speechError?: string
  imageError?: string
  isMagpie?: boolean
  magpieEmpty?: boolean
  message?: string
}
export interface ProjectSummary {
  id: string
  name: string
  revision: number
  updatedAt: string
  canvas: CanvasSize
  current: boolean
}
export interface BuiltinSfxItem {
  id: string
  name: string
  category: string
  durationSeconds: number
  license: 'CC0-1.0'
}
export interface FontInfo {
  id: string
  family: string
  label: string
  license: string
  licenseFile?: string
  bundled: boolean
}
export interface ModelProgress {
  stage: string
  progress: number
}
export interface AiStatus {
  state: 'offline' | 'ready' | 'starting'
  models: { name: string; ready: boolean; bytes: number; downloaded?: number; integrity?: 'valid' | 'corrupt' | 'unchecked' }[]
  modelDirectory?: string
  devices?: { id: number; name: string; vram: number }[]
  modelTask?: ModelProgress
  settings: AssistantSettings
  configured: string[]
  mcpPort?: number
  magpie?: ProviderProbe
  magpieImage?: ProviderProbe
}

export const transform = z.strictObject({
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  scale: z.number().min(0.05).max(4),
  rotation: z.number().min(-360).max(360),
  opacity: z.number().min(0).max(1),
  volume: z.number().min(0).max(2),
})
export const initialTransform = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, volume: 1 }
export const palette = z.enum(['white', 'blue', 'amber', 'green', 'red', 'violet', 'black'])
export const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/)
export const easing = z.enum(['linear', 'ease-in', 'ease-out', 'ease-in-out', 'hold', 'bezier'])
export const pose = transform.omit({ volume: true })
export const poseChannel = pose.keyof()
export type PoseChannel = z.infer<typeof poseChannel>
const unit = z.number().min(0).max(1)
const keyframeCurve = z.strictObject({
  easing,
  handles: z.tuple([unit, unit]).optional(),
})
export const keyframe = z.strictObject({
  at: ticks,
  pose,
  ...keyframeCurve.shape,
  channels: z.array(poseChannel).min(1).max(5).optional(),
  // Legacy and grouped points use the shared curve. Each override is a complete curve.
  channelCurves: z.partialRecord(poseChannel, keyframeCurve).optional(),
}).refine(
  ({ channels, channelCurves }) =>
    !channels || !channelCurves || poseChannel.options.every((ch) => !channelCurves[ch] || channels.includes(ch)),
  '关键帧曲线必须属于已打点的属性',
)
export const keyframes = z
  .array(keyframe)
  .max(128)
  .refine((a) => a.every((key, i) => !i || key.at > a[i - 1].at), '关键帧必须按时间递增')
export type Keyframe = z.infer<typeof keyframe>

export type TransitionType = z.infer<typeof transitionType>
export const transitionCatalog: Record<TransitionType, { label: string; defaultDuration: number }> = {
  crossfade: { label: '叠化', defaultDuration: Math.round(0.4 * SECOND) },
  'fade-black': { label: '黑场过渡', defaultDuration: Math.round(0.45 * SECOND) },
  'fade-white': { label: '闪白转场', defaultDuration: Math.round(0.3 * SECOND) },
  'wipe-left': { label: '左擦除', defaultDuration: Math.round(0.4 * SECOND) },
  'wipe-right': { label: '右擦除', defaultDuration: Math.round(0.4 * SECOND) },
  'slide-left': { label: '推拉滑入', defaultDuration: Math.round(0.35 * SECOND) },
  zoom: { label: '缩放冲击', defaultDuration: Math.round(0.3 * SECOND) },
  glitch: { label: '故障闪烁', defaultDuration: Math.round(0.25 * SECOND) },
  iris: { label: '圆形开幕', defaultDuration: 66000 },
  diagonal: { label: '斜切擦除', defaultDuration: 54000 },
  whip: { label: '甩镜横移', defaultDuration: 48000 },
  'spin-zoom': { label: '旋转拉近', defaultDuration: 72000 },
  pixelate: { label: '像素溶解', defaultDuration: 60000 },
  'flash-blur': { label: '虚焦闪光', defaultDuration: 54000 },
  blinds: { label: '百叶窗', defaultDuration: 66000 },
  wave: { label: '波纹转场', defaultDuration: 72000 },
}
export const clipTransition = z.strictObject({
  type: transitionType,
  bridge: z.boolean().optional(),
  durationTicks: ticks.positive().max(3 * SECOND),
})
export type ClipTransition = z.infer<typeof clipTransition>

export type FilterPreset = z.infer<typeof filterPreset>
export const filterCatalog: Record<
  FilterPreset,
  { label: string; brightness: number; contrast: number; saturation: number; temperature: number; vignette: number }
> = {
  none: { label: '原色', brightness: 0, contrast: 1, saturation: 1, temperature: 0, vignette: 0 },
  cinematic: { label: '电影青橙', brightness: -0.02, contrast: 1.14, saturation: 0.92, temperature: 0.08, vignette: 0.25 },
  vivid: { label: '鲜艳通透', brightness: 0.03, contrast: 1.1, saturation: 1.32, temperature: 0.02, vignette: 0 },
  warm: { label: '暖阳 Vlog', brightness: 0.04, contrast: 1.05, saturation: 1.1, temperature: 0.22, vignette: 0.1 },
  cool: { label: '冷调科技', brightness: 0, contrast: 1.08, saturation: 0.95, temperature: -0.22, vignette: 0.15 },
  bw: { label: '高反差黑白', brightness: 0, contrast: 1.25, saturation: 0, temperature: 0, vignette: 0.3 },
  vintage: { label: '复古胶片', brightness: 0.02, contrast: 0.94, saturation: 0.78, temperature: 0.18, vignette: 0.35 },
  cyber: { label: '赛博霓虹', brightness: -0.03, contrast: 1.22, saturation: 1.4, temperature: -0.14, vignette: 0.28 },
}
const colorCurve = z.tuple([unit, unit, unit, unit, unit])
export const colorGrade = z.strictObject({
  channel: z.enum(['all', 'red', 'yellow', 'green', 'cyan', 'blue', 'magenta']),
  hue: z.number().min(-180).max(180),
  saturation: z.number().min(-1).max(1),
  lightness: z.number().min(-1).max(1),
})
export type ColorGrade = z.infer<typeof colorGrade>
export const clipFilter = z.strictObject({
  hsl: z.array(colorGrade).max(7).optional(),
  curves: z.partialRecord(z.enum(['master', 'red', 'green', 'blue']), colorCurve).optional(),
  preset: filterPreset.default('none'),
  brightness: z.number().min(-0.5).max(0.5).default(0),
  contrast: z.number().min(0.2).max(2.5).default(1),
  saturation: z.number().min(0).max(2.5).default(1),
  temperature: z.number().min(-0.5).max(0.5).default(0),
  vignette: z.number().min(0).max(1).default(0),
  highlights: z.number().min(-0.5).max(0.5).optional(),
  shadows: z.number().min(-0.5).max(0.5).optional(),
  tint: z.number().min(-0.5).max(0.5).optional(),
  sharpen: z.number().min(0).max(1).optional(),
  fade: z.number().min(0).max(1).optional(),
  grain: z.number().min(0).max(1).optional(),
  lutPath: path.optional(),
  lutName: z.string().max(255).optional(),
})
export type ClipFilter = z.infer<typeof clipFilter>
export function presetFilter(preset: FilterPreset): ClipFilter | undefined {
  if (preset === 'none') return undefined
  const { brightness, contrast, saturation, temperature, vignette } = filterCatalog[preset]
  return { preset, brightness, contrast, saturation, temperature, vignette }
}

export const clipCrop = z
  .strictObject({
    top: z.number().min(0).max(0.49).default(0),
    right: z.number().min(0).max(0.49).default(0),
    bottom: z.number().min(0).max(0.49).default(0),
    left: z.number().min(0).max(0.49).default(0),
  })
  .refine((c) => c.top + c.bottom < 0.95 && c.left + c.right < 0.95, '裁剪区域无效')
export type ClipCrop = z.infer<typeof clipCrop>

export const blendMode = z.enum([
  'normal',
  'screen',
  'multiply',
  'overlay',
  'lighten',
  'darken',
  'hard-light',
  'soft-light',
  'color-dodge',
  'difference',
])
export type BlendMode = z.infer<typeof blendMode>

export const voicePreset = z.enum([
  'none',
  'enhance',
  'deep',
  'chipmunk',
  'robot',
  'echo',
  'telephone',
  'radio',
])
export type VoicePreset = z.infer<typeof voicePreset>

export const channelFill = z.enum(['stereo', 'left', 'right', 'mono'])
export type ChannelFill = z.infer<typeof channelFill>

export const clipAudioFx = z.strictObject({
  eq: z.tuple([z.number(), z.number(), z.number()]).refine((bands) => bands.every((gain) => Math.abs(gain) <= 18)).optional(),
  compression: z.number().min(1).max(16).optional(),
  limiter: z.number().min(-18).max(0).optional(),
  denoise: z.boolean().optional(),
  denoiseStrength: z.number().min(0.1).max(1).optional(),
  loudnorm: z.boolean().optional(),
  voice: voicePreset.optional(),
  channelFill: channelFill.optional(),
})
export type ClipAudioFx = z.infer<typeof clipAudioFx>

export const clipEnhance = z.strictObject({
  stabilize: z.enum(['none', 'low', 'medium', 'high']).optional(),
  deflicker: z.boolean().optional(),
  motionBlur: z.boolean().optional(),
  slowMoInterpolate: z.boolean().optional(),
  delogo: z
    .strictObject({
      x: z.number().min(0).max(0.95),
      y: z.number().min(0).max(0.95),
      w: z.number().min(0.02).max(1),
      h: z.number().min(0.02).max(1),
    })
    .optional(),
})
export type ClipEnhance = z.infer<typeof clipEnhance>

export const canvasBg = z.strictObject({
  mode: z.enum(['black', 'color', 'blur', 'extend']),
  color: hexColor.optional(),
  blur: z.number().min(5).max(60).optional(),
})
export type CanvasBg = z.infer<typeof canvasBg>

export const maskShape = z.enum(['none', 'circle', 'rect', 'rounded', 'linear', 'diamond', 'mirror', 'pen'])
export const maskCombine = z.enum(['add', 'subtract', 'intersect'])
export type MaskCombine = z.infer<typeof maskCombine>
const maskPoints = z.array(z.tuple([unit, unit])).min(3).max(64)
const maskKey = z.strictObject({
  at: ticks, centerX: unit, centerY: unit, angle: z.number().min(-180).max(180),
  radius: z.number().min(0.05).max(1), feather: z.number().min(0).max(0.5), aspect: z.number().min(0.1).max(3),
  points: maskPoints.optional(),
})
export type MaskKey = z.infer<typeof maskKey>
export type MaskShape = z.infer<typeof maskShape>
const maskLayerShape = {
  points: maskPoints.optional(),
  keys: z.array(maskKey).max(64).refine((keys) => keys.every((key, index) => !index || key.at > keys[index - 1].at)).optional(),
  shape: maskShape,
  radius: z.number().min(0.05).max(1).default(0.85),
  feather: z.number().min(0).max(0.5).default(0.05),
  invert: z.boolean().optional(),
  centerX: z.number().min(0).max(1).optional(),
  centerY: z.number().min(0).max(1).optional(),
  angle: z.number().min(-180).max(180).optional(),
  aspect: z.number().min(0.1).max(3).optional(),
}
export const maskLayer = z.strictObject({
  ...maskLayerShape,
  combine: maskCombine.default('add'),
})
export type MaskLayer = z.infer<typeof maskLayer>
export const clipMask = z.strictObject({
  ...maskLayerShape,
  layers: z.array(maskLayer).max(4).optional(),
})
export type ClipMask = z.infer<typeof clipMask>

export const clipChromaKey = z.strictObject({
  enabled: z.boolean(),
  color: hexColor,
  similarity: z.number().min(0.01).max(0.7).default(0.22),
  blend: z.number().min(0).max(0.5).default(0.08),
})
export type ClipChromaKey = z.infer<typeof clipChromaKey>

export const audioFade = z.strictObject({
  fadeIn: ticks.max(10 * SECOND).default(0),
  fadeOut: ticks.max(10 * SECOND).default(0),
})
export type AudioFade = z.infer<typeof audioFade>

export const fxCatalog = {
  pop: { label: '弹出', version: 1, duration: 54000 },
  slide: { label: '滑入', version: 1, duration: 60000 },
  pulse: { label: '强调', version: 1, duration: 72000 },
  zoom: { label: '推进', version: 1, duration: 84000 },
  rise: { label: '跃入', version: 1, duration: 60000 },
  spin: { label: '旋入', version: 1, duration: 66000 },
  bounce: { label: '落下', version: 1, duration: 84000 },
  swing: { label: '摇摆', version: 1, duration: 96000 },
  stretch: { label: '拉伸', version: 1, duration: 48000 },
  flip: { label: '翻页', version: 1, duration: 60000 },
  focus: { label: '聚焦', version: 1, duration: 72000 },
  stamp: { label: '盖章', version: 1, duration: 42000 },
  wipe: { label: '展开', version: 1, duration: 78000 },
  dash: { label: '疾驰', version: 1, duration: 54000 },
} as const
export const fxTemplate = z.enum(Object.keys(fxCatalog) as (keyof typeof fxCatalog)[])
export const effect = z.strictObject({
  version: z.literal(1),
  template: fxTemplate,
  seed: z.int().nonnegative(),
  sourceDuration: ticks.positive().max(7200000).optional(),
  enter: ticks.positive().max(360000).optional(),
  exit: ticks.max(360000).optional(),
  strength: z.number().min(0.1).max(2).optional(),
})
export type Effect = z.infer<typeof effect>
export const selectionRegion = z.strictObject({
  tick: ticks,
  ids: z.array(id),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().positive().max(1),
  height: z.number().positive().max(1),
  thumbnail: z.string().max(500000).startsWith('data:image/jpeg;base64,'),
})
export type SelectionRegion = z.infer<typeof selectionRegion>

const base = z.strictObject({
  linkId: id.optional(),
  unlinked: z.boolean().optional(),
  id,
  trackId: id,
  start: ticks,
  end: ticks,
  in: ticks,
  out: ticks,
  transform,
  keyframes: keyframes.optional(),
})
const visualExtra = {
  // The larger axis follows the existing scale channel, including its keyframes.
  stretch: z.strictObject({
    x: z.number().min(0.05 / 4).max(1),
    y: z.number().min(0.05 / 4).max(1),
    locked: z.boolean(),
  }).refine(({ x, y }) => Math.max(x, y) === 1).optional(),
  localGrade: z.boolean().optional(),
  transitionIn: clipTransition.optional(),
  transitionOut: clipTransition.optional(),
  filter: clipFilter.optional(),
  crop: clipCrop.optional(),
  blendMode: blendMode.optional(),
  mask: clipMask.optional(),
  chromaKey: clipChromaKey.optional(),
  flipH: z.boolean().optional(),
  flipV: z.boolean().optional(),
  enhance: clipEnhance.optional(),
}
const playbackExtra = {
  speedCurve: speedCurve.optional(),
  volumeKeys: z.array(z.strictObject({ at: ticks, value: z.number().min(0).max(2) })).max(512)
    .refine((keys) => keys.every((key, index) => !index || key.at > keys[index - 1].at)).optional(),
  speed: z.number().min(0.1).max(8).optional(),
  reversed: z.boolean().optional(),
  audioFade: audioFade.optional(),
  audioFx: clipAudioFx.optional(),
}

export const karaokeWord = z.strictObject({
  start: ticks,
  end: ticks,
  text: z.string().max(80),
})
export const wordModes = {
  classic: '逐字点亮', active: '跟读弹跳', type: '打字机', block: '荧光色块', underline: '跟读划线', focus: '聚焦当前词',
} as const
export const wordMode = z.enum(Object.keys(wordModes) as (keyof typeof wordModes)[])
export type WordMode = z.infer<typeof wordMode>
export const wordStyle = z.strictObject({ mode: wordMode, highlight: hexColor })
export type WordStyle = z.infer<typeof wordStyle>
export const clipKaraoke = z.strictObject({
  enabled: z.boolean(),
  mode: wordMode.optional(),
  highlightColor: hexColor.default('#FFE600'),
  words: z.array(karaokeWord).max(160),
})
export type ClipKaraoke = z.infer<typeof clipKaraoke>

export const bubbleTemplate = z.enum([
  'comic', 'chat', 'cloud', 'neon', 'memo', 'ticket', 'fox', 'plum', 'tape', 'terminal', 'pixel',
  'frame', 'stitch', 'warning', 'wave', 'frost', 'soda', 'seal',
])
export type BubbleTemplate = z.infer<typeof bubbleTemplate>
export const bubbleCatalog = {
  comic: { label: '漫画对白', sample: '真的假的', fill: '#fffdf3', accent: '#ffcd32', ink: '#191620' },
  chat: { label: '薄荷聊天', sample: '出发吧', fill: '#99f5cf', accent: '#2aa98a', ink: '#103e37' },
  cloud: { label: '心声云朵', sample: '想一想', fill: '#fff3f6', accent: '#f589ac', ink: '#82284d' },
  neon: { label: '霓虹弹窗', sample: '高能时刻', fill: '#21183c', accent: '#ad8cff', ink: '#ffffff' },
  memo: { label: '胶带便签', sample: '记下来', fill: '#fff2ac', accent: '#ff9071', ink: '#55382c' },
  ticket: { label: '蓝调票根', sample: '今日限定', fill: '#2452cc', accent: '#96deff', ink: '#ffffff' },
  fox: { label: '焦糖猫耳', sample: '喵呜', fill: '#ffba77', accent: '#af4327', ink: '#502516' },
  plum: { label: '樱色手帐', sample: '春天到', fill: '#ffe5ed', accent: '#d75982', ink: '#6c2346' },
  tape: { label: '胶片旁白', sample: '昨日重现', fill: '#222127', accent: '#eee8d9', ink: '#fffaf0' },
  terminal: { label: '终端消息', sample: '连接成功', fill: '#112a28', accent: '#57edbe', ink: '#c0ffdd' },
  pixel: { label: '像素弹框', sample: '新纪录', fill: '#7e5cca', accent: '#422977', ink: '#ffffff' },
  frame: { label: '取景器', sample: '捕捉瞬间', fill: '#0c1528ce', accent: '#5bddeb', ink: '#f0f9ff' },
  stitch: { label: '牛仔布贴', sample: '自由日', fill: '#365886', accent: '#d2e1fe', ink: '#f4f1e6' },
  warning: { label: '警戒线', sample: '请注意', fill: '#ffdc37', accent: '#221d31', ink: '#221d31' },
  wave: { label: '海盐波纹', sample: '去看海', fill: '#dcf8ff', accent: '#259ad3', ink: '#134563' },
  frost: { label: '极光玻璃', sample: '晚安', fill: '#443879da', accent: '#bcebf7', ink: '#ffffff' },
  soda: { label: '汽水泡泡', sample: '好清爽', fill: '#a8f5e3', accent: '#1686a3', ink: '#164653' },
  seal: { label: '朱砂印章', sample: '已收到', fill: '#ad2935', accent: '#ffdec1', ink: '#fff2da' },
} as const satisfies Record<BubbleTemplate, { label: string; sample: string; fill: string; accent: string; ink: string }>
export const textBubble = z.strictObject({
  template: bubbleTemplate,
  tail: z.enum(['left', 'right', 'none']).optional(),
  fill: hexColor.optional(),
  accent: hexColor.optional(),
})
export type TextBubble = z.infer<typeof textBubble>
export const keywordStyle = z.strictObject({
  terms: z.array(z.string().trim().min(1).max(80)).min(1).max(40),
  color: hexColor,
})
export function defaultTail(template: BubbleTemplate) {
  return ['memo', 'ticket', 'tape', 'frame', 'stitch', 'warning', 'seal', 'terminal'].includes(template) ? 'none' : 'left'
}

export const textStyle = z.strictObject({
  bubble: z.union([textBubble, z.strictObject({ template: z.literal('image'), assetId: id })]).optional(),
  gradientColor: hexColor.optional(),
  keywords: keywordStyle.optional(),
  fontFamily: projectFont.optional(),
  fontSize: z.int().min(12).max(240),
  bold: z.boolean(),
  color: palette,
  hexColor: hexColor.optional(),
  strokeColor: hexColor.optional(),
  strokeWidth: z.number().min(0).max(24).optional(),
  shadowColor: hexColor.optional(),
  shadowBlur: z.number().min(0).max(40).optional(),
  backgroundColor: hexColor.optional(),
  letterSpacing: z.number().min(-4).max(40).optional(),
  lineHeight: z.number().min(0.8).max(2.5).optional(),
  align: z.enum(['left', 'center', 'right']),
})
export type TextStyle = z.infer<typeof textStyle>

// Ranges belong to the actual text, never to a reusable style preset.
export const textRun = textStyle.pick({ fontFamily: true, fontSize: true, bold: true, hexColor: true })
  .partial().extend({ from: z.int().nonnegative(), to: z.int().positive() })
  .refine((run) => [run.fontFamily, run.fontSize, run.bold, run.hexColor].some((value) => value !== undefined))
export type TextRun = z.infer<typeof textRun>

export const savedTextStyle = z.strictObject({
  id,
  label: z.string().trim().min(1).max(40),
  style: textStyle,
  timing: wordStyle.optional(),
  imageHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})
export type SavedTextStyle = z.infer<typeof savedTextStyle>

export const presenterStyle = z.enum(['host', 'cat', 'robot'])
export type PresenterStyle = z.infer<typeof presenterStyle>
export const presenterExpression = z.enum(['neutral', 'happy', 'surprised', 'serious', 'wink'])
export type PresenterExpression = z.infer<typeof presenterExpression>
export const presenter = z.strictObject({
  style: presenterStyle,
  expression: presenterExpression.optional(),
  customAssetId: id.optional(),
  // Five articulation states, sampled from the speech track in source time.
  mouths: mouthSequence,
})
export function mouthAt(clip: Extract<Clip, { kind: 'shape' }>, tick: number) {
  return Number(clip.presenter?.mouths[Math.floor(tick * mouthRate / SECOND)] ?? '0')
}

export const clip = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('effect'), fx: videoEffect }),
  base.extend({ kind: z.literal('video'), assetId: id, portrait: portrait.optional(), ...visualExtra, ...playbackExtra }),
  base.extend({ kind: z.literal('audio'), assetId: id, sfx: z.boolean().optional(), ...playbackExtra }),
  base.extend({ kind: z.literal('image'), assetId: id, portrait: portrait.optional(), ...visualExtra }),
  base.extend({
    kind: z.literal('text'),
    effect: effect.optional(),
    caption: z.strictObject({ assetId: id, segment: z.int().nonnegative(), sourceTrackId: id.optional() }).optional(),
    subtitle: z.literal(true).optional(),
    karaoke: clipKaraoke.optional(),
    version: z.literal(1),
    text: z.string().max(500),
    textRuns: z.array(textRun).max(500).optional(),
    ...textStyle.shape,
    ...visualExtra,
  }).refine(validTextRanges, { path: ['textRuns'], message: '文字样式范围必须有序且位于完整字符边界' }),
  base.extend({
    kind: z.literal('shape'),
    presenter: presenter.optional(),
    adjustment: z.boolean().optional(),
    version: z.literal(1),
    shape: z.enum(['rectangle', 'ellipse']),
    color: palette,
    hexColor: hexColor.optional(),
    ...visualExtra,
  }),
])
export type Clip = z.infer<typeof clip>
export type PictureClip = Extract<Clip, { kind: 'image' | 'video' }>
export type EffectClip = Extract<Clip, { kind: 'effect' }>
export type TextClip = Extract<Clip, { kind: 'text' }>
export function isAdjustmentLayer(clip: Clip) {
  return clip.kind === 'shape' && clip.adjustment === true
}
export function isSubtitle(clip: Clip) {
  return clip.kind === 'text' && Boolean(clip.caption || clip.subtitle)
}
export function karaokeStops(clip: TextClip) {
  if (!clip.karaoke?.enabled) return []
  const stops = clip.karaoke.words.flatMap((word) => [word.start, word.end])
  return [...new Set(stops)].filter((at) => at > clip.in && at < clip.out).sort((a, b) => a - b)
}
export const kind = z.enum(['video', 'image', 'text', 'shape', 'audio', 'effect'])
export type Kind = z.infer<typeof kind>
export function trackKind(kind: Kind) {
  return kind === 'image' ? 'video' : kind
}
export const track = z.strictObject({
  gain: z.number().min(0).max(2).optional(),
  pan: z.number().min(-1).max(1).optional(),
  solo: z.boolean().optional(),
  id,
  kind,
  hidden: z.boolean(),
  muted: z.boolean(),
  locked: z.boolean(),
  keepEmpty: z.boolean().optional(),
  clips: z.array(clip),
})
export type Track = z.infer<typeof track>
export const tracks = z.strictObject({
  main: track,
  overlay: z.array(track),
  audio: z.array(track),
})
export type SceneTracks = z.infer<typeof tracks>
export const bookmark = z.strictObject({
  id,
  at: ticks,
  note: z.string().max(500),
  color: palette,
  duration: ticks.optional(),
})
export type Bookmark = z.infer<typeof bookmark>
export const scene = z.strictObject({ id, name: title, tracks, bookmarks: z.array(bookmark) })
export type Scene = z.infer<typeof scene>
export const sceneTemplate = z.strictObject({
  scene,
  sources: z.array(z.strictObject({ id, kind: asset.shape.kind, hash: asset.shape.hash.optional(), name: title })),
}).transform((template) => {
  // Early v9 templates stored the presenter reference without its image slot or hash.
  const ids = new Set(template.sources.map((slot) => slot.id))
  for (const clip of allClips(template.scene.tracks)) {
    if (clip.kind !== 'shape') continue
    const image = clip.presenter?.customAssetId
    if (!image || ids.has(image)) continue
    template.sources.push({ id: image, kind: 'image', name: '自定义角色 ' + (ids.size + 1) })
    ids.add(image)
  }
  return template
})
export type SceneTemplate = z.infer<typeof sceneTemplate>
export const storedTemplate = z.strictObject({
  id,
  savedAt: z.string().max(64),
  template: sceneTemplate,
})
export type StoredTemplate = z.infer<typeof storedTemplate>
const templateSelection = z.strictObject({ templateId: id, projectId: id })
export type TemplateSelection = z.infer<typeof templateSelection>
export const exchangeFormat = z.enum(['otio', 'fcpxml', 'jianying'])
export type ExchangeFormat = z.infer<typeof exchangeFormat>
export const timelinePreview = z.strictObject({
  token: id,
  format: exchangeFormat,
  name: title,
  fps: projectRate,
  canvas,
  trackCount: z.int().nonnegative(),
  clipCount: z.int().positive(),
  duration: ticks,
  sources: z.array(z.strictObject({ name: title, path, missing: z.boolean() })),
  warnings: z.array(z.string()),
})
export type TimelinePreview = z.infer<typeof timelinePreview>
export const importedTimeline = z.strictObject({
  scene,
  assets: z.array(asset),
  fps: projectRate,
  canvas,
  warnings: z.array(z.string()),
})
export type ImportedTimeline = z.infer<typeof importedTimeline>
export const settings = z.strictObject({
  snapping: z.boolean(),
  ripple: z.boolean(),
  magnetic: z.boolean().optional(),
  proxy: proxySize,
  background: canvasBg.optional(),
})
export const schemaVersion = 9
const document = z.strictObject({
  schemaVersion: z.literal(schemaVersion),
  id,
  name: title,
  revision: z.int().nonnegative(),
  canvas,
  fps: projectRate,
  assets: z.array(asset),
  transcripts: z.array(transcript).default([]),
  tracks,
  bookmarks: z.array(bookmark),
  settings,
  sceneId: id,
  sceneName: title,
  otherScenes: z.array(scene),
})
export type Project = z.infer<typeof document>

export function lanes(value: SceneTracks) {
  return [value.main, ...value.overlay, ...value.audio]
}
export function allClips(value: SceneTracks) {
  return lanes(value).flatMap((lane) => lane.clips)
}
export function duration(value: SceneTracks) {
  return allClips(value).reduce((end, item) => Math.max(end, item.end), 0)
}

function validateProject(p: Project, ctx: z.RefinementCtx) {
  const identifiers = new Set<string>()
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
  function unique(key: string) {
    if (identifiers.has(key)) fail('工程中存在重复 ID')
    identifiers.add(key)
  }
  const sources = new Map(p.assets.map((a) => [a.id, a]))
  p.assets.forEach((a) => unique(a.id))
  const indexed = new Set<string>()
  for (const record of p.transcripts) {
    const media = sources.get(record.assetId)
    if (!media || indexed.has(record.assetId)) fail('逐字稿来源无效')
    indexed.add(record.assetId)
    let previous = 0
    for (const part of record.segments) {
      if (
        part.start < previous ||
        part.end > (media?.durationTicks ?? 0) ||
        part.words.some((w) => w.start < part.start || w.end > part.end)
      )
        fail('逐字稿时间越界')
      previous = part.start
    }
  }
  for (const s of [{ id: p.sceneId, tracks: p.tracks, bookmarks: p.bookmarks }, ...p.otherScenes]) {
    unique(s.id)
    s.bookmarks.forEach((b) => unique(b.id))
    const { main, overlay, audio } = s.tracks
    if (
      main.kind !== 'video' ||
      overlay.some((t) => t.kind === 'audio' || t.kind === 'image') ||
      audio.some((t) => t.kind !== 'audio')
    ) {
      fail('轨道类型错误')
    }
    for (const lane of lanes(s.tracks)) {
      unique(lane.id)
      let end = 0
      for (const c of [...lane.clips].sort((a, b) => a.start - b.start)) {
        unique(c.id)
        if (c.kind === 'audio' && c.keyframes?.length) fail('音轨无法使用画面关键帧')
        if (c.kind === 'text' && c.effect && c.out > 7200000) fail('单个动效最长 60 秒')
        if (c.kind === 'text' && c.bubble?.template === 'image' && sources.get(c.bubble.assetId)?.kind !== 'image')
          fail('气泡底图需要工程中的图片素材')
        if (c.kind === 'shape' && c.presenter?.customAssetId && sources.get(c.presenter.customAssetId)?.kind !== 'image')
          fail('数字人自定义形象需要工程中的图片素材')
        if (lane.id !== c.trackId || lane.kind !== trackKind(c.kind)) fail('片段与轨道不匹配')
        const ramp = 'speedCurve' in c ? c.speedCurve : undefined
        const spd = ramp ? averageSpeed(ramp) : 'speed' in c && c.speed ? c.speed : 1
        const expectedSpan = spd === 1 ? c.out - c.in : Math.round((c.out - c.in) / spd)
        const tolerance = ramp ? frame(p.fps) + 12 : spd === 1 ? 0 : frame(p.fps)
        if (
          c.start < end ||
          c.end - c.start < frame(p.fps) ||
          c.out <= c.in ||
          Math.abs(c.end - c.start - expectedSpan) > tolerance
        ) {
          fail('片段重叠或时间范围无效')
        }
        if ('assetId' in c) {
          const source = sources.get(c.assetId)
          if (!source || source.kind !== c.kind || (c.kind !== 'image' && c.out > source.durationTicks)) {
            fail('素材丢失或超出源范围')
          }
        }
        end = c.end
      }
    }
  }
}
export const project = document.superRefine(validateProject)

export function migrateProject(value: unknown): Project {
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 0) {
    return migrateProject({
      ...value,
      schemaVersion: 1,
      sceneId: 'first',
      sceneName: '主场景',
      otherScenes: [],
    })
  }
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1) {
    const old = document.extend({ schemaVersion: z.literal(1) }).parse(value)
    for (const scene of [old, ...old.otherScenes]) {
      for (const lane of scene.tracks.overlay) lane.kind = trackKind(lane.kind)
      scene.tracks.overlay = scene.tracks.overlay.filter((lane) => lane.clips.length || lane.locked)
      scene.tracks.audio = scene.tracks.audio.filter((lane) => lane.clips.length || lane.locked)
    }
    return project.parse({ ...old, schemaVersion })
  }
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 2) {
    return project.parse({ ...value, schemaVersion, transcripts: [] })
  }
  if (
    value &&
    typeof value === 'object' &&
    'schemaVersion' in value &&
    (value.schemaVersion === 3 || value.schemaVersion === 4 || value.schemaVersion === 5 ||
      value.schemaVersion === 6 || value.schemaVersion === 7 || value.schemaVersion === 8)
  ) {
    return project.parse({ ...value, schemaVersion })
  }
  return project.parse(value)
}

export const operation = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('builtinSound'), soundId, at: ticks, gainDb: z.number().min(-48).max(0) }),
  z.strictObject({
    type: z.literal('generateSticker'),
    placement: z.strictObject({ duration: ticks.positive(), x: z.number().min(-1).max(1),
      y: z.number().min(-1).max(1), scale: z.number().min(.05).max(1) }).optional(),
    prompt: z.string().trim().min(1).max(2000),
    provider: z.enum(['openai', 'gemini', 'magpie']),
    model: z.string().max(512).optional(),
    at: ticks,
    transparent: z.boolean().optional(),
    blendMode: blendMode.optional(),
  }),
  z.strictObject({ type: z.literal('insert'), clip }),
  z.strictObject({ type: z.literal('replace'), clip }),
  z.strictObject({ type: z.literal('remove'), id }),
  z.strictObject({ type: z.literal('addAsset'), asset }),
  z.strictObject({ type: z.literal('removeAsset'), id }),
  z.strictObject({ type: z.literal('relink'), id, asset }),
  z.strictObject({ type: z.literal('transcript'), record: transcript }),
  z.strictObject({ type: z.literal('addTrack'), track, index: z.int().nonnegative().optional() }),
  z.strictObject({ type: z.literal('removeEmptyTrack'), id }),
  z.strictObject({ type: z.literal('mix'), id, gain: z.number().min(0).max(2), pan: z.number().min(-1).max(1), solo: z.boolean() }),
  z.strictObject({
    type: z.literal('track'),
    id,
    field: z.enum(['locked', 'muted', 'hidden']),
    value: z.boolean(),
  }),
  z.strictObject({ type: z.literal('bookmark'), bookmark }),
  z.strictObject({ type: z.literal('unmark'), id }),
  z.strictObject({ type: z.literal('settings'), settings }),
  z.strictObject({ type: z.literal('rename'), name: title }),
  z.strictObject({ type: z.literal('format'), canvas, fps: projectRate }),
  z.strictObject({ type: z.literal('newScene'), id, name: title }),
  z.strictObject({ type: z.literal('renameScene'), id, name: title }),
  z.strictObject({ type: z.literal('deleteScene'), id }),
  z.strictObject({ type: z.literal('importScene'), scene }),
  z.strictObject({ type: z.literal('addScene'), scene }),
  z.strictObject({ type: z.literal('refreshCompound'), asset }),
  z.strictObject({ type: z.literal('switchScene'), id }),
])
export type TimelineOperation = z.infer<typeof operation>
export const proposal = z.strictObject({
  id,
  baseRevision: z.int().nonnegative(),
  actor: z.enum(['user', 'agent', 'system']),
  intent: title,
  summary: title,
  createdAt: z.iso.datetime(),
  operations: z.array(operation).min(1),
  atomic: z.boolean().optional(),
  projectId: id.optional(),
  citations: z.array(z.string().max(256)).max(500).optional(),
  decisions: z.array(styleDecision).max(500).optional(),
})
export type PatchProposal = z.infer<typeof proposal>
export const exportOptions = z.strictObject({
  codec: z.enum(['h264', 'hevc', 'av1']).optional(),
  bitDepth: z.union([z.literal(8), z.literal(10)]).optional(),
  resolution: size,
  fps: projectRate,
  bitrate: z.int().min(1).max(100),
  audio: z.boolean(),
  hardware: z.boolean(),
}).refine((o) => o.bitDepth !== 10 || o.codec === 'hevc' || o.codec === 'av1', {
  message: '10 位输出需要 HEVC 或 AV1', path: ['bitDepth'],
})
export type ExportOptions = z.infer<typeof exportOptions>
export const still = z.strictObject({
  id,
  png: z.instanceof(Uint8Array).refine((a) => a.byteLength <= 16_777_216),
  states: z.array(z.strictObject({
    at: ticks,
    png: z.instanceof(Uint8Array).refine((data) => data.byteLength <= 16_777_216),
  })).max(320).optional(),
})
export type Still = z.infer<typeof still>
export const job = z.strictObject({
  id,
  projectId: id.optional(),
  restoredIds: z.array(id).optional(),
  kind: z.enum(['import', 'export']),
  status: z.enum(['queued', 'running', 'cancelled', 'succeeded', 'failed']),
  stage: z.string(),
  progress: z.number().min(0).max(1),
  message: z.string().optional(),
  assets: z.array(asset).optional(),
  output: path.optional(),
  encoder: z.string().optional(),
  warnings: z.array(z.string()).optional(),
})
export type Job = z.infer<typeof job>

// Persist only resumable state. Encoder IDs and progress belong to one process.
const queueEntry = z.strictObject({
  id,
  sceneId: id,
  sceneName: title,
  status: job.shape.status,
  startedAt: z.int().nonnegative().optional(),
  output: path.optional(),
  error: z.string().optional(),
})
export const exportQueue = z.strictObject({
  projectId: id,
  folder: z.union([z.literal(''), path]),
  paused: z.boolean(),
  options: exportOptions,
  items: z.array(queueEntry),
}).refine((queue) => new Set(queue.items.map((item) => item.id)).size === queue.items.length)
export type ExportQueue = z.infer<typeof exportQueue>

export interface OpenedProject {
  project: Project
  warning?: string
  missing: string[]
  recovery?: RecoveryInfo
  queue?: ExportQueue
}

export const storageCategory = z.enum(['proxies', 'thumbnails', 'renders', 'models'])
export type StorageCategory = z.infer<typeof storageCategory>
export type StorageStats = Record<StorageCategory, { count: number; bytes: number; removable: number }>
export interface SnapshotInfo {
  name: string
  revision: number
  updatedAt: string
}
export interface RecoveryInfo {
  project: Project
  savedAt: string
}

const serviceName = z.enum(['openai', 'anthropic', 'gemini', 'magpie', 'freesound', 'pixabay', 'pexels'])
export type ServiceName = z.infer<typeof serviceName>

const videoMattingOptions = z.strictObject({
  edgeShift: z.number().min(-8).max(8).optional(),
  feather: z.number().min(0).max(8).optional(),
  despill: z.number().min(0).max(100).optional(),
  stability: z.number().min(0).max(100).optional(),
})
export type VideoMattingOptions = z.infer<typeof videoMattingOptions>

export const memoryFilter = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('project'), projectId: id }),
  z.strictObject({ scope: z.literal('creator') }),
  z.strictObject({ scope: z.literal('all') }),
])
export type MemoryFilter = z.infer<typeof memoryFilter>
const memoryTarget = {
  filter: memoryFilter,
  bank: z.string().min(1).max(512),
  id: z.string().min(1).max(80),
  version: z.string().regex(/^[0-9a-f]{64}$/),
}
export const memoryChange = z.discriminatedUnion('action', [
  z.strictObject({ ...memoryTarget, action: z.literal('edit'), content: z.string().trim().min(1).max(2000) }),
  z.strictObject({ ...memoryTarget, action: z.literal('pin'), pinned: z.boolean() }),
  z.strictObject({ ...memoryTarget, action: z.literal('delete') }),
])
export type MemoryChange = z.infer<typeof memoryChange>
export interface MemorySnapshot {
  count: number
  isolated: number
  entries: {
    id: string
    bank: string
    version: string
    content: string
    updatedAt: string
    pinned: boolean
  }[]
}

export const maxVoiceoverSeconds = 30 * 60
export const request = {
  localVoices: z.tuple([]),
  speechMouths: z.tuple([id]),
  cacheInfo: z.tuple([z.union([z.boolean(), z.array(storageCategory)])]),
  relinkFolder: z.tuple([project]),
  checkpoint: z.tuple([project]),
  restoreRecovery: z.tuple([id, z.int().nonnegative()]),
  discardRecovery: z.tuple([]),
  snapshots: z.tuple([]),
  restoreSnapshot: z.tuple([z.string().regex(/^[0-9]{16}\.json$/), project.optional()]),
  diskSpace: z.tuple([path.optional()]),
  exportFolder: z.tuple([]),
  exportScene: z.tuple([path, project, exportOptions, z.array(still)]),
  saveExportQueue: z.tuple([exportQueue]),
  loadTemplates: z.tuple([z.union([z.literal('catalog'), templateSelection]).optional()]),
  saveTemplates: z.tuple([z.array(storedTemplate).max(40), z.literal('migrate').optional()]),
  revealExport: z.tuple([id.optional()]),
  compound: z.tuple([project, z.array(still)]),
  planStyle: z.tuple([project, id, z.array(id), z.number().min(0.5).max(1.5), styleTuning.optional()]),
  exportTimeline: z.tuple([id, project, exchangeFormat]),
  studio: z.tuple([id, studioCommand]),
  studioFile: z.tuple([id, path, z.enum(['reference', 'cover'])]),
  stopStudio: z.tuple([id]),
  alpha: z.tuple([project, id, ticks, z.enum(['mov', 'png']), still]),
  sticker: z.tuple([proxySize]),
  ai: z.tuple([aiInput]),
  stopAi: z.tuple([id]),
  aiStatus: z.tuple([z.boolean()]),
  memoryInspect: z.tuple([memoryFilter.optional(), z.int().nonnegative().optional()]),
  memoryChange: z.tuple([memoryChange]),
  memoryClear: z.tuple([]),
  memoryFeedback: z.tuple([
    z.strictObject({
      projectId: id.optional(),
      summary: z.string().trim().min(1).max(400),
      outcome: z.enum(['accepted', 'partial', 'rejected', 'reverted']),
      detail: z.string().max(1000).optional(),
      entities: z.array(z.string().max(120)).max(24).optional(),
    }),
  ]),
  manageModel: z.tuple([z.enum(['prepare-model', 'verify-model', 'move-models']), z.string().max(80)]),
  stopModel: z.tuple([]),
  subtitles: z.tuple([z.enum(['srt', 'ass']), project, id]),
  preferences: z.tuple([assistantSettings]),
  context: z.tuple([project, editorContext]),
  mcpPlayhead: z.tuple([id, z.int().nonnegative(), ticks]),
  serviceKey: z.tuple([serviceName]),
  setServiceKey: z.tuple([serviceName, z.string().max(4096)]),
  probeProvider: z.tuple([z.enum(['magpie', 'ollama', 'openai', 'gemini', 'anthropic']), z.string().max(500).optional()]),
  online: z.tuple([assetService, z.string().trim().min(1).max(120)]),
  cacheMedia: z.tuple([id, proxySize]),
  cutout: z.tuple([id, ticks, proxySize]),
  fx: z.tuple([clip, still, canvas.optional()]),
  releaseFx: z.tuple([id]),
  generateImage: z.tuple([
    z.enum(['openai', 'gemini', 'magpie']),
    z.string().trim().min(1).max(2000),
    proxySize,
    z
      .strictObject({
        transparent: z.boolean().optional(),
        backgroundMode: z.enum(['transparent', 'cutout', 'original']).optional(),
        model: z.string().max(512).optional(),
        protocol: imageApiProtocol.optional(),
      })
      .optional(),
  ]),
  thumbnail: z.tuple([
    z.strictObject({
      x: z.int(),
      y: z.int(),
      width: z.int().min(1).max(8192),
      height: z.int().min(1).max(8192),
    }),
  ]),
  open: z.tuple([]),
  listProjects: z.tuple([]),
  createProject: z.tuple([title.optional(), canvas.optional()]),
  switchProject: z.tuple([id]),
  deleteProject: z.tuple([id]),
  builtinSfx: z.tuple([]),
  useBuiltinSfx: z.tuple([id, proxySize]),
  freezeFrame: z.tuple([id, ticks, proxySize]),
  pickLut: z.tuple([]),
  readLut: z.tuple([path]),
  trackFace: z.tuple([id, ticks, ticks]),
  suggestStickers: z.tuple([z.array(z.strictObject({ assetId: id, at: ticks })).min(1).max(12)]),
  pickSubtitles: z.tuple([]),
  detectScenes: z.tuple([id, z.number().min(0.1).max(0.8).optional()]),
  stabilizeAsset: z.tuple([id, z.enum(['low', 'medium', 'high']), proxySize]),
  translateSubtitles: z.tuple([z.array(z.string().max(600)).min(1).max(300), z.string().trim().min(1).max(40)]),
  smartRoughCut: z.tuple([transcript]),
  saveVoiceover: z.tuple([
    id,
    z.uuid(),
    z.instanceof(Uint8Array).refine((data) =>
      data.byteLength <= 48 * 1024 * 1024 &&
      data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3,
    ),
    proxySize,
  ]),
  finishVoiceover: z.tuple([z.uuid(), z.boolean()]),
  synthesizeSpeech: z.tuple([
    z.string().trim().min(1).max(4000),
    z.strictObject({
      provider: z.enum(['local', 'magpie', 'openai']),
      sourceClipId: id.optional(),
      voice: z.string().max(120).optional(),
      model: z.string().max(200).optional(),
      speed: z.number().min(0.5).max(2).optional(),
    }),
    proxySize,
  ]),
  generateStoryboard: z.tuple([z.string().trim().min(1).max(6000), z.string().max(2000).optional()]),
  autoReframe: z.tuple([id, ticks, ticks, canvas]),
  trackObject: z.tuple([
    id,
    ticks,
    ticks,
    z.strictObject({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      w: z.number().min(0.02).max(1),
      h: z.number().min(0.02).max(1),
    }),
  ]),
  videoMatting: z.tuple([id, ticks, ticks, proxySize, videoMattingOptions.optional()]),
  upscaleAsset: z.tuple([id, z.enum(['2x']), proxySize]),
  interpolateAsset: z.tuple([id, z.enum(['2x']), proxySize]),
  fonts: z.tuple([]),
  licenses: z.tuple([]),
  updateState: z.tuple([]),
  checkUpdate: z.tuple([]),
  downloadUpdate: z.tuple([]),
  cancelUpdate: z.tuple([]),
  installUpdate: z.tuple([]),
  openReleasePage: z.tuple([]),
  ready: z.tuple([]),
  save: z.tuple([project, z.boolean()]),
  importMedia: z.tuple([z.array(path).max(100), proxySize]),
  restoreMedia: z.tuple([z.array(id).min(1)]),
  relink: z.tuple([id, proxySize]),
  exportVideo: z.tuple([project, exportOptions, z.array(still)]),
  cancel: z.tuple([id]),
  closeReady: z.tuple([z.boolean(), z.string().max(128).optional()]),
  errors: z.tuple([]),
}

export interface UpdateState {
  status: 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error'
  currentVersion: string
  repo: string
  latestVersion?: string
  releaseName?: string
  releaseNotes?: string
  releaseUrl?: string
  assetName?: string
  assetSize?: number
  progress?: number
  downloadedBytes?: number
  totalBytes?: number
  installerPath?: string
  error?: string
  checkedAt?: string
}

export interface Desktop {
  compound(project: Project, layers: Still[]): Promise<string>
  planStyle(project: Project, skill: string, selected: string[], strength: number, tuning?: StyleTuning): Promise<PatchProposal>
  exportTimeline(id: string, project: Project, format: ExchangeFormat): Promise<void>
  studio(id: string, command: StudioCommand): Promise<void>
  studioFile(id: string, file: File, kind: 'reference' | 'cover'): Promise<void>
  stopStudio(id: string): Promise<void>
  onStudio(listener: (event: StudioEvent) => void): () => void
  alpha(project: Project, clipId: string, tick: number, format: 'mov' | 'png', layer: Still): Promise<string | null>
  sticker(height: ProxySize): Promise<string | null>
  ai(input: AiInput): Promise<string>
  stopAi(id: string): Promise<void>
  aiStatus(start: boolean): Promise<AiStatus>
  memoryFeedback(event: {
    projectId?: string
    summary: string
    outcome: 'accepted' | 'partial' | 'rejected' | 'reverted'
    detail?: string
    entities?: string[]
  }): Promise<void>
  onCaptureFrame(listener: (req: { requestId: string; at: number; project?: Project }) => void): () => void
  captureFrameReady(
    requestId: string,
    rect?: { x: number; y: number; width: number; height: number },
    error?: string,
  ): void
  onCaptureFrameDone(listener: (requestId: string) => void): () => void
  manageModel(action: 'prepare-model' | 'verify-model' | 'move-models', name: string): Promise<void>
  stopModel(): Promise<void>
  onModelProgress(listener: (value: ModelProgress | null) => void): () => void
  preferences(settings: AssistantSettings): Promise<AiStatus>
  subtitles(format: 'srt' | 'ass', project: Project, assetId: string): Promise<boolean>
  context(project: Project, context: z.infer<typeof editorContext>): Promise<void>
  mcpPlayhead(projectId: string, revision: number, tick: number): Promise<void>
  serviceKey(provider: ServiceName): Promise<void>
  setServiceKey(provider: ServiceName, key: string): Promise<AiStatus>
  probeProvider(
    provider: 'magpie' | 'ollama' | 'openai' | 'gemini' | 'anthropic',
    endpoint?: string,
  ): Promise<ProviderProbe>
  online(provider: z.infer<typeof assetService>, query: string): Promise<OnlineMedia[]>
  cacheMedia(id: string, height: ProxySize): Promise<string>
  cutout(id: string, tick: number, height: ProxySize): Promise<string>
  fx(clip: Clip, image: Still, size?: CanvasSize): Promise<string>
  releaseFx(id: string): Promise<void>
  generateImage(
    provider: 'openai' | 'gemini' | 'magpie',
    prompt: string,
    height: ProxySize,
    options?: {
      transparent?: boolean
      backgroundMode?: 'transparent' | 'cutout' | 'original'
      model?: string
      protocol?: ImageApiProtocol
    },
  ): Promise<string>
  thumbnail(rect: { x: number; y: number; width: number; height: number }): Promise<string>
  onAi(listener: (job: AiJob) => void): () => void
  onProposal(listener: (proposal: PatchProposal) => void): () => void
  onVoice(listener: (down: boolean) => void): () => void
  open(): Promise<OpenedProject>
  listProjects(): Promise<ProjectSummary[]>
  createProject(name?: string, size?: CanvasSize): Promise<OpenedProject>
  switchProject(id: string): Promise<OpenedProject>
  deleteProject(id: string): Promise<ProjectSummary[]>
  builtinSfx(): Promise<BuiltinSfxItem[]>
  useBuiltinSfx(id: string, height: ProxySize): Promise<MediaAsset>
  freezeFrame(assetId: string, tick: number, height: ProxySize): Promise<MediaAsset>
  pickLut(): Promise<{ path: string; name: string } | null>
  readLut(file: string): Promise<CubeLut>
  trackFace(assetId: string, start: number, end: number): Promise<FacePoint[]>
  suggestStickers(frames: { assetId: string; at: number }[]): Promise<StickerHint[]>
  pickSubtitles(): Promise<{ name: string; content: string } | null>
  detectScenes(assetId: string, threshold?: number): Promise<number[]>
  stabilizeAsset(assetId: string, level: 'low' | 'medium' | 'high', height: ProxySize): Promise<string>
  translateSubtitles(lines: string[], targetLanguage: string): Promise<string[]>
  smartRoughCut(transcript: Transcript): Promise<{ removeIndices: number[]; summary: string }>
  saveVoiceover(projectId: string, takeId: string, webm: Uint8Array, height: ProxySize): Promise<MediaAsset>
  finishVoiceover(takeId: string, committed: boolean): Promise<void>
  synthesizeSpeech(
    text: string,
    options: { provider: 'local' | 'magpie' | 'openai'; sourceClipId?: string; voice?: string; model?: string; speed?: number },
    height: ProxySize,
  ): Promise<MediaAsset>
  generateStoryboard(
    script: string,
    styleHint?: string,
  ): Promise<{
    scenes: { narration: string; visualPrompt: string; durationSeconds: number; transition?: TransitionType; filter?: FilterPreset }[]
  }>
  autoReframe(assetId: string, startTick: number, endTick: number, targetCanvas: CanvasSize): Promise<{ keyframes: Keyframe[] }>
  trackObject(
    assetId: string,
    startTick: number,
    endTick: number,
    box: { x: number; y: number; w: number; h: number },
  ): Promise<{ keyframes: Keyframe[] }>
  videoMatting(
    assetId: string,
    startTick: number,
    endTick: number,
    height: ProxySize,
    refinement?: VideoMattingOptions,
  ): Promise<string>
  upscaleAsset(assetId: string, scale: '2x', height: ProxySize): Promise<string>
  interpolateAsset(assetId: string, factor: '2x', height: ProxySize): Promise<string>
  fonts(): Promise<FontInfo[]>
  licenses(): Promise<{ title: string; license: string; text: string }[]>
  updateState(): Promise<UpdateState>
  checkUpdate(): Promise<UpdateState>
  downloadUpdate(): Promise<UpdateState>
  cancelUpdate(): Promise<UpdateState>
  installUpdate(): Promise<void>
  openReleasePage(): Promise<void>
  onUpdate(listener: (state: UpdateState) => void): () => void
  ready(): Promise<void>
  localVoices(): Promise<string[]>
  speechMouths(assetId: string): Promise<string>
  cacheInfo(clean: boolean | StorageCategory[]): Promise<StorageStats>
  relinkFolder(p: Project): Promise<{ id: string; asset: MediaAsset }[] | null>
  checkpoint(p: Project): Promise<void>
  restoreRecovery(projectId: string, revision: number): Promise<OpenedProject>
  discardRecovery(): Promise<void>
  snapshots(): Promise<SnapshotInfo[]>
  restoreSnapshot(name: string, draft?: Project): Promise<OpenedProject>
  diskSpace(folder?: string): Promise<{ freeBytes: number; path: string }>
  exportFolder(): Promise<string | null>
  exportScene(folder: string, project: Project, options: ExportOptions, layers: Still[]): Promise<string>
  saveExportQueue(queue: ExportQueue): Promise<void>
  loadTemplates(mode?: 'catalog' | TemplateSelection): Promise<StoredTemplate[]>
  saveTemplates(templates: StoredTemplate[], mode?: 'migrate'): Promise<{ catalog: StoredTemplate[]; missingLuts: number }>
  revealExport(itemId?: string): Promise<void>
  save(p: Project, important: boolean): Promise<void>
  importMedia(files: File[], height: ProxySize): Promise<string | null>
  restoreMedia(ids: string[]): Promise<string>
  relink(id: string, height: ProxySize): Promise<MediaAsset | null>
  exportVideo(p: Project, settings: ExportOptions, layers: Still[]): Promise<string | null>
  cancel(id: string): Promise<void>
  errors(): Promise<string[]>
  onJob(listener: (event: Job) => void): () => void
  onClose(listener: (token?: string) => void): () => void
  closeReady(ok: boolean, token?: string): Promise<void>
}
