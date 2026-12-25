import { z } from 'zod'

export const SECOND = 120_000
export const ticks = z
  .int()
  .min(0)
  .max(SECOND * 86400)
export type Ticks = z.infer<typeof ticks>
export const rate = z.strictObject({ num: z.int().positive(), den: z.int().positive() })
export type FrameRate = z.infer<typeof rate>
export const rates = [
  { num: 24000, den: 1001 },
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30000, den: 1001 },
  { num: 30, den: 1 },
  { num: 60000, den: 1001 },
  { num: 60, den: 1 },
]
export const projectRate = rate.refine((value) =>
  rates.some((fps) => fps.num === value.num && fps.den === value.den),
)
export function frame(fps: FrameRate): Ticks {
  const duration = (SECOND * fps.den) / fps.num
  if (!Number.isSafeInteger(duration) || duration <= 0) throw new Error('不支持该帧率')
  return duration
}

export function snapFrame(value: number, fps: FrameRate) {
  const interval = frame(fps)
  return Math.max(0, Math.round(value / interval) * interval)
}

export function timecode(value: Ticks, fps: FrameRate) {
  const index = Math.floor(value / frame(fps))
  const nominal = Math.round(fps.num / fps.den)
  const seconds = Math.floor(index / nominal)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, index % nominal]
    .map((part) => String(part).padStart(2, '0'))
    .join(':')
}
