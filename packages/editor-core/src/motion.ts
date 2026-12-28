import {
  elapsedFraction, frame, integratedSpeed, pose, poseChannel, snapFrame, sourceFraction,
  type Clip, type ClipCrop, type ClipMask, type FrameRate, type Keyframe, type MaskKey, type MaskLayer, type PoseChannel,
} from '@lumia/core-schema'

type MaskLike = Pick<
  ClipMask,
  'shape' | 'centerX' | 'centerY' | 'angle' | 'radius' | 'feather' | 'aspect' | 'invert' | 'points' | 'keys'
>

function lerpPoints(
  a: [number, number][] | undefined,
  b: [number, number][] | undefined,
  u: number,
): [number, number][] | undefined {
  if (!a?.length) return b ? b.map(([x, y]) => [x, y]) : undefined
  if (!b?.length) return a.map(([x, y]) => [x, y])
  if (a.length !== b.length) return (u < 0.5 ? a : b).map(([x, y]) => [x, y])
  return a.map(([ax, ay], i) => [ax + (b[i][0] - ax) * u, ay + (b[i][1] - ay) * u])
}

// Mask keys use elapsed timeline time, independent of source speed and direction.
export function maskKeyAt(mask: MaskLike, at: number): MaskKey {
  const keys = mask.keys
  if (!keys?.length) {
    const { centerX = .5, centerY = .5, angle = 0, radius, feather, aspect = 1, points } = mask
    return { at, centerX, centerY, angle, radius, feather, aspect, ...(points ? { points: points.map(([x, y]) => [x, y]) } : {}) }
  }
  if (at <= keys[0].at) {
    const k = keys[0]
    const pts = k.points ?? mask.points
    return { ...k, at, ...(pts ? { points: pts.map(([x, y]) => [x, y]) } : {}) }
  }
  const i = keys.findIndex((key) => key.at > at)
  if (i < 0) {
    const k = keys[keys.length - 1]
    const pts = k.points ?? mask.points
    return { ...k, at, ...(pts ? { points: pts.map(([x, y]) => [x, y]) } : {}) }
  }
  const a = keys[i - 1]
  const b = keys[i]
  const u = (at - a.at) / (b.at - a.at)
  const lerp = (x: number, y: number) => x + (y - x) * u
  const points = lerpPoints(a.points ?? mask.points, b.points ?? mask.points, u)
  return {
    at, centerX: lerp(a.centerX, b.centerX), centerY: lerp(a.centerY, b.centerY),
    angle: lerp(a.angle, b.angle), radius: lerp(a.radius, b.radius),
    feather: lerp(a.feather, b.feather), aspect: lerp(a.aspect, b.aspect),
    ...(points ? { points } : {}),
  }
}

function resolveMaskShape<T extends MaskLike>(mask: T, localTick: number): T {
  if (!mask.keys?.length) return mask
  const key = maskKeyAt(mask, localTick)
  if (mask.shape === 'pen') {
    return { ...mask, feather: key.feather, points: key.points ?? mask.points }
  }
  const { centerX, centerY, angle, radius, feather, aspect } = key
  return { ...mask, centerX, centerY, angle, radius, feather, aspect }
}

export function resolveMaskAt(mask: ClipMask | undefined, localTick: number): ClipMask | undefined {
  if (!mask || mask.shape === 'none') return undefined
  const base = resolveMaskShape(mask, localTick)
  if (!mask.layers?.length) return base
  const layers: MaskLayer[] = mask.layers
    .filter((layer) => layer.shape !== 'none')
    .map((layer) => resolveMaskShape(layer, localTick))
  return { ...base, layers: layers.length ? layers : undefined }
}

type Dimensions = { width: number; height: number }

export function cropWindow(crop?: ClipCrop) {
  const { left = 0, top = 0, right = 0, bottom = 0 } = crop ?? {}
  return { left, top, width: 1 - left - right, height: 1 - top - bottom }
}

export function pictureLayout(source: Dimensions, canvas: Dimensions, crop?: ClipCrop) {
  const visible = cropWindow(crop)
  const w = source.width * visible.width
  const h = source.height * visible.height
  const factor = Math.min(canvas.width / w, canvas.height / h)
  return { width: w * factor, height: h * factor }
}

export function frameScale(picture: Dimensions, canvas: Dimensions, rotation: number, mode: 'fit' | 'fill') {
  const radians = rotation * Math.PI / 180
  const cos = Math.abs(Math.cos(radians))
  const sin = Math.abs(Math.sin(radians))
  // To fill, project the canvas corners back onto the picture's axes.
  const scale = mode === 'fill'
    ? Math.max((canvas.width * cos + canvas.height * sin) / picture.width,
        (canvas.width * sin + canvas.height * cos) / picture.height)
    : Math.min(canvas.width / (picture.width * cos + picture.height * sin),
        canvas.height / (picture.width * sin + picture.height * cos))
  return Math.round(scale * 1e8) / 1e8
}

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

export function remapKeyframes(source: Clip, target: Clip, fps: FrameRate) {
  return remapTimedKeys(source.keyframes ?? [], source, target, fps)
}

// Mask and volume curves follow elapsed edit time, even on reversed sources.
// A trim can add a sample at the exclusive end. Keep that endpoint for interpolation.
export function fitLocalCurves<T extends Clip>(clip: T, duration: number, fps: FrameRate): T {
  const original = clip.end - clip.start
  if (duration === original) return clip
  const step = frame(fps)
  const lastFrame = Math.floor((duration - 1) / step) * step
  function fit<K extends { at: number }>(keys: K[]) {
    const mapped = new Map<number, K>()
    for (const key of keys) {
      const at = key.at >= original ? duration : Math.min(lastFrame, snapFrame(duration * key.at / original, fps))
      mapped.set(at, { ...key, at })
    }
    return [...mapped.values()]
  }
  if ('volumeKeys' in clip && clip.volumeKeys?.length) clip = { ...clip, volumeKeys: fit(clip.volumeKeys) }
  if ('mask' in clip && clip.mask) {
    const nextKeys = clip.mask.keys?.length ? fit(clip.mask.keys) : clip.mask.keys
    const nextLayers = clip.mask.layers?.some((layer) => layer.keys?.length)
      ? clip.mask.layers.map((layer) => (layer.keys?.length ? { ...layer, keys: fit(layer.keys) } : layer))
      : clip.mask.layers
    if (nextKeys !== clip.mask.keys || nextLayers !== clip.mask.layers) {
      clip = { ...clip, mask: { ...clip.mask, keys: nextKeys, layers: nextLayers } }
    }
  }
  return clip
}

export function remapTimedKeys<T extends { at: number }>(keys: T[], source: Clip, target: Clip, fps: FrameRate) {
  const duration = target.end - target.start
  const step = frame(fps)
  const lastFrame = Math.floor((duration - 1) / step) * step
  const mapped = new Map<number, T>()
  for (const key of keys) {
    if (key.at < source.in || key.at >= source.out) continue
    // A reversed sample sits one tick before its playback boundary.
    const boundary = 'reversed' in source && source.reversed ? key.at + 1 : key.at
    const progress = (timelineTick(source, boundary) - source.start) / (source.end - source.start)
    const offset = Math.min(lastFrame, snapFrame(duration * progress, fps))
    const at = sourceTick(target, target.start + offset)
    mapped.set(at, { ...structuredClone(key), at })
  }
  return [...mapped.values()].sort((a, b) => a.at - b.at)
}

export function linearKeyValue(keys: { at: number; value: number }[] | undefined, time: number, fallback: number) {
  if (!keys?.length) return fallback
  if (time <= keys[0].at) return keys[0].value
  const index = keys.findIndex((key) => key.at > time)
  if (index < 0) return keys[keys.length - 1].value
  const a = keys[index - 1]
  const b = keys[index]
  return a.value + (b.value - a.value) * ((time - a.at) / (b.at - a.at))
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
export const poseChannels: readonly PoseChannel[] = poseChannel.options

export function keyHasChannel(key: Pick<Keyframe, 'channels'>, channel: PoseChannel): boolean {
  return !key.channels || key.channels.includes(channel)
}

export function channelKeyframes(c: Clip, channel: PoseChannel): Keyframe[] {
  return (c.keyframes ?? []).filter((key) => keyHasChannel(key, channel))
}

function normalizeChannels(channels: PoseChannel[] | undefined): PoseChannel[] | undefined {
  if (!channels?.length) return undefined
  const ordered = poseChannels.filter((ch) => channels.includes(ch))
  return ordered.length >= poseChannels.length ? undefined : ordered
}

export function transformAt(c: Clip, at: number) {
  const keys = c.keyframes
  if (!keys?.length) return c.transform
  const t = sourceTick(c, at)
  const result = { ...c.transform }
  for (const k of poseChannels) {
    const track = keys.filter((key) => keyHasChannel(key, k))
    if (!track.length) continue
    const index = track.findIndex((item) => item.at > t)
    if (index <= 0) {
      result[k] = track[index === 0 ? 0 : track.length - 1].pose[k]
      continue
    }
    const a = track[index - 1]
    const b = track[index]
    const u = easedProgress((t - a.at) / (b.at - a.at), a)
    result[k] = a.pose[k] + (b.pose[k] - a.pose[k]) * u
  }
  return result
}
export function setKey(c: Clip, at: number, value: Clip['transform'], curve?: Keyframe['easing']): Clip {
  const time = sourceTick(c, at)
  const old = c.keyframes ?? []
  const existing = old.find((key) => key.at === time)
  const next: Keyframe = {
    ...existing,
    at: time,
    pose: pose.strip().parse(value),
    easing: curve ?? existing?.easing ?? 'ease-out',
  }
  delete next.channels
  return { ...c, keyframes: [...old.filter((k) => k.at !== time), next].sort((a, b) => a.at - b.at) }
}
export function setPropertyKey(
  c: Clip,
  at: number,
  channels: PoseChannel[],
  value: Partial<Keyframe['pose']>,
  curve?: Keyframe['easing'],
  handles?: [number, number],
): Clip {
  const targetChannels = normalizeChannels(channels) ?? [...poseChannels]
  const time = sourceTick(c, at)
  const old = c.keyframes ?? []
  const existing = old.find((key) => key.at === time)
  const sampled = transformAt(c, at)
  const mergedPose = pose.strip().parse({
    ...sampled,
    ...(existing?.pose ?? {}),
    ...Object.fromEntries(targetChannels.filter((ch) => value[ch] !== undefined).map((ch) => [ch, value[ch]])),
  })
  const mergedChannels = existing && !existing.channels
    ? undefined
    : normalizeChannels([...(existing?.channels ?? []), ...targetChannels])
  const next: Keyframe = {
    ...existing,
    at: time,
    pose: mergedPose,
    easing: curve ?? existing?.easing ?? 'ease-out',
    ...(handles ? { handles } : {}),
  }
  if (mergedChannels) next.channels = mergedChannels
  else delete next.channels
  return { ...c, keyframes: [...old.filter((k) => k.at !== time), next].sort((a, b) => a.at - b.at) }
}
export function removePropertyKey(c: Clip, at: number, channels: PoseChannel[]): Clip {
  const time = sourceTick(c, at)
  const old = c.keyframes ?? []
  const existing = old.find((key) => key.at === time)
  if (!existing) return c
  const currentChannels = existing.channels ?? [...poseChannels]
  const remaining = currentChannels.filter((ch) => !channels.includes(ch))
  if (!remaining.length) {
    const rest = old.filter((k) => k.at !== time)
    return {
      ...c,
      keyframes: rest.length ? rest : undefined,
      transform: rest.length ? c.transform : transformAt(c, at),
    }
  }
  const normalized = normalizeChannels(remaining)
  const updated: Keyframe = { ...existing }
  if (normalized) updated.channels = normalized
  else delete updated.channels
  return { ...c, keyframes: old.map((k) => (k.at === time ? updated : k)) }
}
export function updateTransform(c: Clip, at: number, value: Clip['transform']): Clip {
  if (!c.keyframes?.length) return { ...c, transform: value }
  const current = transformAt(c, at)
  const changed = poseChannels.filter((k) => current[k] !== value[k])
  const next = changed.length ? setPropertyKey(c, at, changed, value) : c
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
  const keys = channelKeyframes(c, key)
  if (!keys.length) return String(c.transform[key])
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
