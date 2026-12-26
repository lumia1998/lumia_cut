import { elapsedFraction, integratedSpeed, pose, sourceFraction, type Clip, type Keyframe } from '@lumia/core-schema'

export function sourceBoundary(clip: Clip, at: number) {
  const speed = 'speed' in clip ? clip.speed ?? 1 : 1
  const span = clip.out - clip.in
  const elapsed = Math.max(0, at - clip.start)
  const offset = at >= clip.end ? span : 'speedCurve' in clip && clip.speedCurve
    ? Math.round(span * sourceFraction(clip.speedCurve, elapsed / (clip.end - clip.start)))
    : Math.min(span, Math.round(elapsed * speed))
  return 'reversed' in clip && clip.reversed ? clip.out - offset : clip.in + offset
}
export function timelineTick(clip: Clip, source: number) {
  const speed = 'speed' in clip ? clip.speed ?? 1 : 1
  const delta = 'reversed' in clip && clip.reversed ? clip.out - source : source - clip.in
  if ('speedCurve' in clip && clip.speedCurve)
    return clip.start + Math.round((clip.end - clip.start) * elapsedFraction(clip.speedCurve, delta / (clip.out - clip.in)))
  return Math.min(clip.end, clip.start + Math.max(0, Math.round(delta / speed)))
}
export function sourceTick(c: Clip, at: number) {
  const boundary = sourceBoundary(c, at)
  if ('reversed' in c && c.reversed) return Math.max(c.in, boundary - 1)
  return Math.min(c.out - 1, boundary)
}
export function easedProgress(x: number, key: Pick<Keyframe, 'easing' | 'handles'>) {
  switch (key.easing) {
    case 'bezier': {
      const [first, second] = key.handles ?? [0, 1]
      return 3 * x * (1 - x) ** 2 * first + 3 * x ** 2 * (1 - x) * second + x ** 3
    }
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
  const u = easedProgress((t - a.at) / (b.at - a.at), a)
  const result = { ...c.transform }
  for (const k of pose.keyof().options) result[k] = a.pose[k] + (b.pose[k] - a.pose[k]) * u
  return result
}
export function setKey(c: Clip, at: number, value: Clip['transform'], curve?: Keyframe['easing']): Clip {
  const time = sourceTick(c, at)
  const old = c.keyframes ?? []
  const next: Keyframe = {
    ...old.find((key) => key.at === time),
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
export function sourceExpression(clip: Clip, clock: string) {
  const speed = 'speed' in clip ? clip.speed ?? 1 : 1
  let offset = '(' + clock + ')*' + speed
  if ('speedCurve' in clip && clip.speedCurve) {
    const { speeds, from, to } = clip.speedCurve
    const count = speeds.length - 1
    const position = '(' + from + '+(' + clock + ')*' + (to - from) / (clip.end - clip.start) + ')'
    const initial = integratedSpeed(speeds, from)
    const area = integratedSpeed(speeds, to) - initial
    let sum = '0'
    for (let key = 0; key < count; key++) {
      const local = 'clip(' + position + '*' + count + '-' + key + ',0,1)'
      sum += '+' + speeds[key] + '*' + local + '+(' + (speeds[key + 1] - speeds[key]) + ')*pow(' + local + ',3)*(1-0.5*' + local + ')'
    }
    offset = '((' + sum + ')/' + count + '-' + initial + ')*' + (clip.out - clip.in) / area
  }
  const delta = 'round(' + offset + ')'
  return 'reversed' in clip && clip.reversed ? '(' + (clip.out - 1) + '-' + delta + ')' : '(' + delta + '+' + clip.in + ')'
}
export function expression(c: Clip, key: keyof Keyframe['pose'], clock: string) {
  const keys = c.keyframes
  if (!keys?.length) return String(c.transform[key])
  if (keys.every((k) => k.pose[key] === keys[0].pose[key])) return String(keys[0].pose[key])
  const t = sourceExpression(c, clock)
  let result = String(keys[keys.length - 1].pose[key])
  for (let i = keys.length - 2; i >= 0; i--) {
    const a = keys[i],
      b = keys[i + 1]
    const x = '((' + t + '-' + a.at + ')/' + (b.at - a.at) + ')'
    const u = {
      bezier: '(3*' + x + '*pow(1-' + x + ',2)*' + (a.handles?.[0] ?? 0) + '+3*pow(' + x + ',2)*(1-' + x + ')*' + (a.handles?.[1] ?? 1) + '+pow(' + x + ',3))',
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
