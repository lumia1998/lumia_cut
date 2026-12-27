import { z } from 'zod'
import { ticks } from './time'

export const videoEffects = {
  bloom: { label: '柔光辉映', group: '光影' },
  prism: { label: '棱镜色差', group: '光影' },
  leak: { label: '暖光漏光', group: '光影' },
  sparkle: { label: '星芒微尘', group: '光影' },
  snow: { label: '雪花飘落', group: '氛围' },
  rain: { label: '斜雨', group: '氛围' },
  film: { label: '老电影', group: '氛围' },
  scan: { label: '模拟电视', group: '氛围' },
  mosaic: { label: '像素马赛克', group: '扭曲' },
  mirror: { label: '镜像万花筒', group: '扭曲' },
  ripple: { label: '水波折射', group: '扭曲' },
  swirl: { label: '旋涡', group: '扭曲' },
  shake: { label: '手持抖动', group: '镜头' },
  impact: { label: '节奏冲击', group: '镜头' },
  radial: { label: '径向拉焦', group: '镜头' },
  split: { label: '四格分屏', group: '镜头' },
} as const
export const videoEffectType = z.enum(Object.keys(videoEffects) as (keyof typeof videoEffects)[])
export type VideoEffectType = z.infer<typeof videoEffectType>
const unit = z.number().min(0).max(1)
const speed = z.number().min(0.1).max(4)
function effectKeys(value: z.ZodNumber) {
  return z.array(z.strictObject({ at: ticks, value })).max(128).refine(
    (keys) => keys.every((key, i) => !i || key.at > keys[i - 1].at), '特效关键帧必须按时间递增',
  ).optional()
}
export const videoEffect = z.strictObject({
  type: videoEffectType,
  intensity: unit,
  speed,
  intensityKeys: effectKeys(unit),
  speedKeys: effectKeys(speed),
  fade: ticks.max(360000),
})
export type VideoEffect = z.infer<typeof videoEffect>

export const gpuTransitions = ['iris', 'diagonal', 'whip', 'spin-zoom', 'pixelate', 'flash-blur', 'blinds', 'wave'] as const
export function isGpuTransition(type?: string) {
  return gpuTransitions.some((transition) => transition === type)
}

const face = z.strictObject({ at: ticks, x: unit, y: unit, w: unit, h: unit, confidence: unit })
export const faceTrack = z.array(face).max(36000).refine(
  (points) => points.every((point, i) => !i || point.at > points[i - 1].at),
)
export type FacePoint = z.infer<typeof face>
export const stickerHint = z.strictObject({
  index: z.int().min(0).max(11), cue: z.enum(['wow', 'laugh', 'heart', 'tip', 'alert', 'question', 'party', 'travel']),
  subject: z.string().trim().min(1).max(90),
})
export type StickerHint = z.infer<typeof stickerHint>
export const portrait = z.strictObject({
  smooth: unit, light: unit, slim: unit,
  points: faceTrack,
})
export type Portrait = z.infer<typeof portrait>

export type CubeLut = { size: number; data: Float32Array; min: number[]; max: number[] }
