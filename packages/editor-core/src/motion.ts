import { pose, type Clip, type Keyframe } from '@lumia/core-schema'

export function sourceTick(c: Clip, at: number) {
  return c.in + Math.min(c.end - c.start - 1, Math.max(0, at - c.start))
}
function ease(x: number, curve: Keyframe['easing']) {
  switch (curve) {
    case 'ease-in':
      return x * x
    case 'ease-out':
      return x * (2 - x)
    case 'ease-in-out':
      return x * x * (3 - 2 * x)
    case 'hold':
      return 0
    default:
      return x
  }
}
export function transformAt(c: Clip, at: number) {
  const keys = c.keyframes
  if (!keys?.length) return c.transform
  const t = sourceTick(c, at)
  const index = keys.findIndex((k) => k.at > t)
  if (index <= 0) return { ...c.transform, ...keys[index === 0 ? 0 : keys.length - 1].pose }
  const a = keys[index - 1],
    b = keys[index]
  const u = ease((t - a.at) / (b.at - a.at), a.easing)
  const result = { ...c.transform }
  for (const k of pose.keyof().options) result[k] = a.pose[k] + (b.pose[k] - a.pose[k]) * u
  return result
}
export function setKey(c: Clip, at: number, value: Clip['transform'], curve?: Keyframe['easing']): Clip {
  const time = sourceTick(c, at)
  const old = c.keyframes ?? []
  const next: Keyframe = {
    at: time,
    pose: pose.strip().parse(value),
    easing: curve ?? old.find((k) => k.at === time)?.easing ?? 'ease-out',
  }
  return { ...c, keyframes: [...old.filter((k) => k.at !== time), next].sort((a, b) => a.at - b.at) }
}
export function updateTransform(c: Clip, at: number, value: Clip['transform']): Clip {
  if (!c.keyframes?.length) return { ...c, transform: value }
  const current = transformAt(c, at)
  const poseChanged = pose.keyof().options.some((k) => current[k] !== value[k])
  const next = poseChanged ? setKey(c, at, value) : c
  return { ...next, transform: { ...next.transform, volume: value.volume } }
}
/** The filter expression uses the same source clock and easing polynomials as transformAt. */
export function expression(c: Clip, key: keyof Keyframe['pose'], clock: string) {
  const keys = c.keyframes
  if (!keys?.length) return String(c.transform[key])
  if (keys.every((k) => k.pose[key] === keys[0].pose[key])) return String(keys[0].pose[key])
  const t = '(' + clock + '+' + c.in + ')'
  let result = String(keys[keys.length - 1].pose[key])
  for (let i = keys.length - 2; i >= 0; i--) {
    const a = keys[i],
      b = keys[i + 1]
    const x = '((' + t + '-' + a.at + ')/' + (b.at - a.at) + ')'
    const u = {
      linear: x,
      'ease-in': x + '*' + x,
      'ease-out': x + '*(2-' + x + ')',
      'ease-in-out': x + '*' + x + '*(3-2*' + x + ')',
      hold: '0',
    }[a.easing]
    const value = '(' + a.pose[key] + '+(' + (b.pose[key] - a.pose[key]) + ')*' + u + ')'
    result = 'if(lt(' + t + ',' + b.at + '),' + value + ',' + result + ')'
  }
  return 'if(lt(' + t + ',' + keys[0].at + '),' + keys[0].pose[key] + ',' + result + ')'
}
