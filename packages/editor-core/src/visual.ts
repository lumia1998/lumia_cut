import {
  SECOND, frame, isGpuTransition, lanes, pose,
  type Clip, type ClipTransition, type EffectClip, type FacePoint, type PictureClip, type Project,
  type TimelineOperation, type Track, type VideoEffectType,
} from '@lumia/core-schema'
import { isDraft } from 'immer'
import { clipsInRange, insert, replace, sortedClips, type DropSpot } from './index'
import { linearKeyValue, sourceTick, transformAt } from './motion'

export function insertEffect(
  project: Project, type: VideoEffectType, at: number, length: number, spot?: DropSpot,
) {
  const ops = insert(project, 'effect', at, spot, length)
  const last = ops.at(-1)
  if (last?.type !== 'insert' || last.clip.kind !== 'effect') throw Error('无法添加画面特效')
  last.clip.fx.type = type
  return ops
}

function indexEffects(tracks: Project['tracks']) {
  const above = new Map<string, number>()
  const effects: Track[] = []
  for (const track of lanes(tracks)) {
    if (!track.hidden && track.kind === 'effect') effects.push(track)
    above.set(track.id, effects.length)
  }
  return { above, effects }
}

const effectIndexes = new WeakMap<Project['tracks'], ReturnType<typeof indexEffects>>()

export function pictureEffects(p: Project, clip: PictureClip): EffectClip[] {
  const { tracks } = p
  let index = effectIndexes.get(tracks)
  if (!index) {
    index = indexEffects(tracks)
    if (!isDraft(tracks) && Object.isFrozen(tracks)) effectIndexes.set(tracks, index)
  }
  const result: EffectClip[] = []
  for (let i = index.above.get(clip.trackId) ?? 0; i < index.effects.length; i++) {
    for (const fx of clipsInRange(index.effects[i].clips, clip.start, clip.end)) {
      if (fx.kind === 'effect') result.push(fx)
    }
  }
  return result
}

export function needsShader(clip: PictureClip, effects: EffectClip[]) {
  return Boolean(effects.length || clip.portrait || clip.filter || clip.chromaKey?.enabled ||
    (clip.mask && clip.mask.shape !== 'none') || isGpuTransition(clip.transitionIn?.type) ||
    isGpuTransition(clip.transitionOut?.type))
}

export function transitionPreview(clip: Clip, tick: number): {
  opacityFactor: number
  offsetXPercent: number
  scaleFactor: number
  wipe?: string
  flashColor?: string
  flashOpacity?: number
} {
  let opacityFactor = 1
  let offsetXPercent = 0
  let scaleFactor = 1
  let wipe: string | undefined
  let flashColor: string | undefined
  let flashOpacity = 0
  const applyTr = (tr: ClipTransition, progress: number) => {
    const p = Math.max(0, Math.min(1, progress))
    switch (tr.type) {
      case 'crossfade':
        opacityFactor *= p
        break
      case 'fade-black':
        flashColor = '#000'
        flashOpacity = Math.max(flashOpacity, 1 - p)
        break
      case 'fade-white':
        flashColor = '#fff'
        flashOpacity = Math.max(flashOpacity, 1 - p)
        break
      case 'slide-left':
        offsetXPercent += (1 - p) * 100
        opacityFactor *= p
        break
      case 'wipe-left':
        wipe = 'inset(0 0 0 ' + (1 - p) * 100 + '%)'
        break
      case 'wipe-right':
        wipe = 'inset(0 ' + (1 - p) * 100 + '% 0 0)'
        break
      case 'zoom':
        scaleFactor *= 1 + (1 - p) * 0.35
        opacityFactor *= p
        break
      case 'glitch':
        opacityFactor *= p
        offsetXPercent += Math.sin(p * 42) * (1 - p) * 3
        break
    }
  }
  if ('transitionIn' in clip && clip.transitionIn && tick - clip.start < clip.transitionIn.durationTicks) {
    applyTr(clip.transitionIn, (tick - clip.start) / Math.min((clip.end - clip.start) * 0.48, clip.transitionIn.durationTicks))
  }
  if ('transitionOut' in clip && clip.transitionOut && clip.end - tick < clip.transitionOut.durationTicks) {
    applyTr(clip.transitionOut, (clip.end - tick) / Math.min((clip.end - clip.start) * 0.48, clip.transitionOut.durationTicks))
  }
  return { opacityFactor, offsetXPercent, scaleFactor, flashColor, flashOpacity, wipe }
}

// Hold the outgoing picture under an adjacent entrance. Audio and timeline edits stay on the cut.
export function visualLayers(track: Track) {
  const clips = sortedClips(track.clips)
  return clips.map((clip, i) => {
    const next = clips[i + 1]
    if ((clip.kind === 'video' || clip.kind === 'image') && next?.start === clip.end &&
        (next.kind === 'video' || next.kind === 'image') && next.transitionIn?.bridge) {
      const hold = Math.min(next.transitionIn.durationTicks, Math.ceil((next.end - next.start) * .48))
      return { clip: { ...clip, transitionOut: undefined }, hold }
    }
    return { clip, hold: 0 }
  })
}

// Tracks contain non-overlapping clips. Only the preceding clip can extend
// into the current one, for the duration of a bridged entrance.
export function activeLayers<T extends { clip: { start: number; end: number }; hold: number }>(
  sorted: T[], tick: number,
): T[] {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (sorted[mid].clip.start <= tick) lo = mid + 1
    else hi = mid
  }
  const current = sorted[lo - 1]
  if (!current || tick >= current.clip.end) return []
  const previous = sorted[lo - 2]
  if (previous && tick < previous.clip.end + previous.hold) return [previous, current]
  return [current]
}

export function faceAt(points: FacePoint[], at: number): FacePoint | undefined {
  if (!points.length) return
  let lo = 0
  let hi = points.length - 1
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (points[mid].at < at) lo = mid + 1
    else hi = mid
  }
  const b = points[lo]
  if (!lo || at >= b.at) return b
  const a = points[lo - 1]
  const t = (at - a.at) / (b.at - a.at)
  if (!a.confidence || !b.confidence || Math.abs(a.x - b.x) > 0.3) return t < 0.5 ? a : b
  return { at, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t,
    w: a.w + (b.w - a.w) * t, h: a.h + (b.h - a.h) * t, confidence: a.confidence }
}

export const cameraMoves = {
  push: '缓慢推进', pull: '缓慢拉远', left: '向左横移', right: '向右横移',
  up: '向上摇镜', down: '向下摇镜', punch: '冲击回弹', tilt: '倾斜回正',
} as const
export type CameraMove = keyof typeof cameraMoves

export function cameraMotion(project: Project, clip: PictureClip, move: CameraMove, strength: number): TimelineOperation {
  const step = frame(project.fps)
  const duration = clip.end - clip.start
  if (duration < step * 2) throw Error('运镜至少需要两帧')
  const base = pose.strip().parse(clip.transform)
  const point = (ratio: number, zoom: number, dx = 0, dy = 0, rotation = 0) => ({
    at: sourceTick(clip, clip.start + Math.round((duration - step) * ratio)),
    easing: 'ease-in-out' as const,
    pose: {
      ...base,
      x: Math.max(-2, Math.min(2, base.x + dx * strength)),
      y: Math.max(-2, Math.min(2, base.y + dy * strength)),
      scale: Math.min(4, base.scale * (1 + zoom * strength)),
      rotation: Math.max(-360, Math.min(360, base.rotation + rotation * strength)),
    },
  })
  const moves = {
    push: [point(0, 0), point(1, 0.28)],
    pull: [point(0, 0.28), point(1, 0)],
    left: [point(0, 0.28, 0.12), point(1, 0.28, -0.12)],
    right: [point(0, 0.28, -0.12), point(1, 0.28, 0.12)],
    up: [point(0, 0.28, 0, 0.12), point(1, 0.28, 0, -0.12)],
    down: [point(0, 0.28, 0, -0.12), point(1, 0.28, 0, 0.12)],
    punch: [point(0, 0), point(0.18, 0.35), point(0.42, 0.12), point(1, 0.18)],
    tilt: [point(0, 0.4, 0, 0, -11), point(1, 0)],
  }
  const sorted = moves[move].sort((a, b) => a.at - b.at)
  const keyframes = sorted.filter((key, i) => !i || key.at !== sorted[i - 1].at)
  if (keyframes.length < 2) throw Error('源区间过短，无法设置运镜')
  return replace({ ...clip, keyframes })
}

export function effectStrength(effect: EffectClip, tick: number) {
  const fade = Math.min(effect.fx.fade, (effect.end - effect.start) / 2)
  const envelope = fade > 0 ? Math.min(1, (tick - effect.start) / fade, (effect.end - tick) / fade) : 1
  const intensity = linearKeyValue(effect.fx.intensityKeys, sourceTick(effect, tick), effect.fx.intensity)
  return intensity * transformAt(effect, tick).opacity * Math.max(0, envelope)
}

export function effectSeconds(clip: EffectClip, tick: number) {
  const time = sourceTick(clip, tick)
  const keys = clip.fx.speedKeys
  if (!keys?.length) return time * clip.fx.speed / SECOND
  // Integrate the speed curve from source zero so a split or a seek keeps the same phase.
  let elapsed = 0
  let previous = { at: 0, value: keys[0].value }
  for (const key of keys) {
    if (time <= previous.at) break
    const duration = Math.min(time, key.at) - previous.at
    if (duration > 0) {
      const endSpeed = previous.value + (key.value - previous.value) * duration / (key.at - previous.at)
      elapsed += duration * (previous.value + endSpeed) / 2
    }
    previous = key
  }
  return (elapsed + Math.max(0, time - previous.at) * previous.value) / SECOND
}
