import { z } from 'zod'

const fraction = z.number().min(0).max(1)
export const speedCurve = z.strictObject({
  speeds: z.array(z.number().min(0.1).max(8)).min(2).max(12),
  from: fraction,
  to: fraction,
}).refine((curve) => curve.to > curve.from, '变速区间无效')
export type SpeedCurve = z.infer<typeof speedCurve>

export function integratedSpeed(speeds: number[], position: number) {
  const count = speeds.length - 1
  const index = Math.min(count - 1, Math.floor(position * count))
  const local = position * count - index
  let area = 0
  for (let key = 0; key < index; key++) area += (speeds[key] + speeds[key + 1]) / 2
  const delta = speeds[index + 1] - speeds[index]
  return (area + speeds[index] * local + delta * local ** 3 * (1 - 0.5 * local)) / count
}
export function averageSpeed(curve: SpeedCurve) {
  return (integratedSpeed(curve.speeds, curve.to) - integratedSpeed(curve.speeds, curve.from)) / (curve.to - curve.from)
}
export function sourceFraction(curve: SpeedCurve, time: number) {
  const position = curve.from + time * (curve.to - curve.from)
  const initial = integratedSpeed(curve.speeds, curve.from)
  return (integratedSpeed(curve.speeds, position) - initial) / (integratedSpeed(curve.speeds, curve.to) - initial)
}
export function elapsedFraction(curve: SpeedCurve, source: number) {
  if (source <= 0 || source >= 1) return Math.max(0, Math.min(1, source))
  let low = 0
  let high = 1
  for (let iteration = 0; iteration < 36; iteration++) {
    const middle = (low + high) / 2
    if (sourceFraction(curve, middle) < source) low = middle
    else high = middle
  }
  return (low + high) / 2
}
export function instantaneousSpeed(curve: SpeedCurve, time: number) {
  const position = (curve.from + Math.max(0, Math.min(1, time)) * (curve.to - curve.from)) * (curve.speeds.length - 1)
  const index = Math.min(curve.speeds.length - 2, Math.floor(position))
  const blend = position - index
  return curve.speeds[index] + (curve.speeds[index + 1] - curve.speeds[index]) * blend ** 2 * (3 - 2 * blend)
}
