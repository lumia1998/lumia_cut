import { z } from 'zod'
import { gpuTransitions, videoEffectType } from './visual'

export const approvedFont = z.enum(['OPPO Sans', 'Noto Sans CJK SC', 'Noto Serif CJK SC', 'Smiley Sans', 'LXGW WenKai'])
export const projectFont = z.string().trim().min(1).max(120).transform((family) =>
  approvedFont.safeParse(family).success ? family : 'OPPO Sans',
)
export const transitionType = z.enum([
  'crossfade', 'fade-black', 'fade-white', 'wipe-left', 'wipe-right', 'slide-left', 'zoom', 'glitch',
  ...gpuTransitions,
])
export const filterPreset = z.enum(['none', 'cinematic', 'vivid', 'warm', 'cool', 'bw', 'vintage', 'cyber'])
export const soundId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)

export const styleTrigger = z.enum([
  'opening',
  'shot',
  'emphasis',
  'sentence',
  'interval',
  'topic_shift',
  'punchline_pause',
  'jargon_dense',
  'keyword_number',
  'action_end',
  'beat_peak',
])
export type StyleTrigger = z.infer<typeof styleTrigger>

export const styleTriggerLabels: Record<StyleTrigger, string> = {
  opening: '开场引入',
  shot: '镜头切换',
  emphasis: '重音/观点强调',
  sentence: '新句/句末边界',
  interval: '节奏间隔',
  topic_shift: '段落变化/时间跳跃',
  punchline_pause: '反转前/笑点后静音',
  jargon_dense: '专业概念/信息过密',
  keyword_number: '关键词/数字/情绪词',
  action_end: '句尾/动作结束硬切',
  beat_peak: '音乐重拍/声音峰值',
}

const styleHex = z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/)

export const styleAction = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('transition'),
    preset: transitionType,
    durationMs: z.number().min(50).max(3000),
    context: z.string().max(120).optional(),
  }),
  z.strictObject({
    type: z.literal('color'),
    preset: filterPreset,
    brightness: z.number().min(-0.5).max(0.5).optional(),
    contrast: z.number().min(0.2).max(2.5).optional(),
    saturation: z.number().min(0).max(2.5).optional(),
    temperature: z.number().min(-0.5).max(0.5).optional(),
    tint: z.number().min(-0.5).max(0.5).optional(),
    vignette: z.number().min(0).max(1).optional(),
  }),
  z.strictObject({
    type: z.literal('zoom'),
    scale: z.number().min(1).max(2),
    scaleFrom: z.number().min(0.8).max(2).optional(),
    durationMs: z.number().min(80).max(3000),
    easing: z.enum(['linear', 'ease-in', 'ease-out', 'ease-in-out']).optional(),
  }),
  z.strictObject({
    type: z.literal('cameraMove'),
    move: z.enum(['push', 'pull', 'left', 'right', 'up', 'down', 'punch', 'tilt']),
    strength: z.number().min(0.1).max(2).default(0.85),
  }),
  z.strictObject({
    type: z.literal('videoEffect'),
    effect: videoEffectType,
    intensity: z.number().min(0).max(1).default(0.55),
    speed: z.number().min(0.1).max(4).default(1),
    durationMs: z.number().min(200).max(10000).default(1600),
  }),
  z.strictObject({
    type: z.literal('speedRamp'),
    speeds: z.array(z.number().min(0.25).max(6)).min(2).max(8),
  }),
  z.strictObject({
    type: z.literal('sound'),
    asset: soundId,
    gainDb: z.number().min(-48).max(0),
    offsetMs: z.number().min(-1500).max(1500),
  }),
  z.strictObject({
    type: z.literal('caption'),
    size: z.number().int().min(12).max(240),
    highlight: z.boolean(),
    emphasisScale: z.number().min(1).max(1.8).optional(),
    hexColor: styleHex.optional(),
    keywordColor: styleHex.optional(),
    strokeColor: styleHex.optional(),
    strokeWidth: z.number().min(0).max(24).optional(),
    backgroundColor: styleHex.optional(),
    y: z.number().min(-0.5).max(0.5).optional(),
    bubble: z.string().max(40).optional(),
    fxTemplate: z.string().max(40).optional(),
  }),
  z.strictObject({
    type: z.literal('cut'),
    intervalSeconds: z.number().min(0.4).max(120),
    snapToBoundary: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('pause'),
    mode: z.enum(['before_twist', 'after_punchline']).default('before_twist'),
    durationMs: z.number().min(120).max(2500),
    muteAudio: z.boolean().default(true),
  }),
  z.strictObject({
    type: z.literal('broll'),
    durationMs: z.number().min(600).max(8000),
    reason: z.string().max(120).optional(),
  }),
  z.strictObject({
    type: z.literal('hold'),
    durationMs: z.number().min(800).max(10000),
    reason: z.string().max(120).optional(),
  }),
])

export const ruleTiming = z.strictObject({
  offsetMs: z.number().min(-3000).max(3000).default(0),
  durationMs: z.number().min(40).max(10000).default(240),
})
export type RuleTiming = z.infer<typeof ruleTiming>

export const styleRule = z.strictObject({
  id: soundId.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  trigger: styleTrigger,
  triggerContext: z.string().max(240).optional(),
  action: styleAction,
  timing: ruleTiming.optional(),
  exclude: z.array(z.string().max(120)).max(16).optional(),
  relativeAt: z.number().min(0).max(1).optional(),
  evidenceIds: z.array(soundId).max(500),
  sourceCount: z.int().nonnegative().optional(),
  confidence: z.number().min(0).max(1),
  stability: z.enum(['stable', 'emerging', 'weak']).optional(),
  cooldownMs: z.number().min(0).max(120000),
  maxPerMinute: z.int().min(1).max(150),
  enabled: z.boolean().default(true),
})
export type StyleRule = z.infer<typeof styleRule>
export type StyleAction = z.infer<typeof styleAction>

export const styleTuning = z.strictObject({
  intensity: z.number().min(0).max(100).default(75),
  pacing: z.enum(['relaxed', 'balanced', 'tight']).default('balanced'),
  transitionFreq: z.number().min(0).max(100).default(60),
  sfxDensity: z.number().min(0).max(100).default(55),
  subtitleEmphasis: z.boolean().default(true),
  subtitleIntensity: z.number().min(0).max(100).default(70),
  cameraZoom: z.boolean().default(true),
  zoomAmplitude: z.number().min(1).max(1.4).default(1.16),
  preserveNaturalPauses: z.boolean().default(true),
  preserveOriginalColor: z.boolean().default(false),
})
export type StyleTuning = z.infer<typeof styleTuning>
export const defaultStyleTuning: StyleTuning = styleTuning.parse({})

export const ruleConflict = z.strictObject({
  ruleA: z.string().max(120),
  ruleB: z.string().max(120),
  reason: z.string().max(240),
})
export type RuleConflict = z.infer<typeof ruleConflict>

export const learningQuality = z.strictObject({
  analyzedVideos: z.int().nonnegative(),
  effectiveSeconds: z.number().nonnegative(),
  confirmedTechniques: z.int().nonnegative(),
  crossVideoRecurring: z.int().nonnegative(),
  weakEvidenceRules: z.array(z.string().max(120)).max(64),
  conflictingRules: z.array(ruleConflict).max(32),
  stabilityScore: z.number().min(0).max(1),
  executableRatio: z.number().min(0).max(1),
  holdoutValidated: z.boolean(),
})
export type LearningQuality = z.infer<typeof learningQuality>

export const styleDecision = z.strictObject({
  id: soundId,
  at: z.int().nonnegative(),
  ruleId: z.string().max(80),
  ruleName: z.string().max(120),
  actionType: z.string().max(40),
  summary: z.string().max(240),
  reason: z.string().max(300),
  evidenceIds: z.array(soundId).max(32),
  clipId: soundId.optional(),
})
export type StyleDecision = z.infer<typeof styleDecision>

export const profile = z.strictObject({
  sources: z.int().nonnegative(),
  samples: z.int().nonnegative(),
  seconds: z.number().nonnegative(),
  cutsPerMinute: z.number().nonnegative(),
  meanShot: z.number().nonnegative(),
  manualCount: z.int().nonnegative(),
  rules: z.array(styleRule).max(64),
  quality: learningQuality.optional(),
})
export type StyleProfile = z.infer<typeof profile>
