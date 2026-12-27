import { averageSpeed, frame, lanes, SECOND, snapFrame, type Clip, type Project, type TimelineOperation } from '@lumia/core-schema'
import { replace, trimClipKeys, uid } from './index'
import { fitLocalCurves, sourceBoundary, timelineTick } from './motion'

type Playback = Extract<Clip, { kind: 'audio' | 'video' }>
export function followMedia(project: Project, original: Playback, parts: Playback[], ripple = false) {
  const changes: TimelineOperation[] = []
  const step = frame(project.fps)
  const end = parts.at(-1)?.end ?? original.start
  const delta = end - original.end
  const offsets = new Set<string>()
  if (ripple && delta) {
    const lane = lanes(project.tracks).find((track) => track.id === original.trackId)
    for (const clip of lane?.clips ?? []) {
      if (clip.start < original.end) continue
      changes.push(replace({ ...clip, start: clip.start + delta, end: clip.end + delta }))
      if ('assetId' in clip) offsets.add(clip.assetId)
    }
  }
  const pieces = [...parts].sort((left, right) => left.in - right.in)
  function position(time: number, rightEdge: boolean) {
    const source = sourceBoundary(original, time)
    const inside = pieces.find((piece) => source >= piece.in && source <= piece.out)
    if (inside) return timelineTick(inside, source)
    const next = pieces.find((piece) => piece.in > source)
    const prev = pieces.findLast((piece) => piece.out < source)
    const nearest = rightEdge ? prev ?? next : next ?? prev
    return nearest ? timelineTick(nearest, source) : original.start
  }
  for (const track of project.tracks.overlay) {
    for (const clip of track.clips) {
      if (clip.kind !== 'text' || !clip.caption) continue
      if (clip.caption.sourceTrackId && clip.caption.sourceTrackId !== original.trackId) continue
      if (clip.start >= original.end && offsets.has(clip.caption.assetId)) {
        changes.push(replace({ ...clip, start: clip.start + delta, end: clip.end + delta }))
        continue
      }
      if (clip.caption.assetId !== original.assetId || clip.start >= original.end || clip.end <= original.start) continue
      const from = position(clip.start, false)
      const to = position(clip.end, true)
      const start = Math.min(from, to)
      const finish = Math.max(from, to)
      if (finish - start < step) {
        changes.push({ type: 'remove', id: clip.id })
        continue
      }
      const karaoke = clip.karaoke && {
        ...clip.karaoke,
        words: clip.karaoke.words.map((word) => {
          const begin = position(clip.start + word.start - clip.in, false)
          const stop = position(clip.start + word.end - clip.in, true)
          return { ...word, start: Math.max(0, Math.min(begin, stop) - start), end: Math.min(finish, Math.max(begin, stop)) - start }
        }).filter((word) => word.end > word.start),
      }
      changes.push(replace({ ...clip, start, end: finish, in: 0, out: finish - start, karaoke }))
    }
  }
  return changes
}

export function speedRamp(project: Project, clip: Playback, speeds: number[], segmented = false): TimelineOperation[] {
  if (speeds.length < 2 || speeds.length > 12 || speeds.some((value) => !Number.isFinite(value) || value < 0.1 || value > 8))
    throw Error('请设置 2 至 12 个速度点，倍速范围为 0.1 至 8')
  const step = frame(project.fps)
  const length = clip.out - clip.in
  if (!segmented) {
    const speedCurve = { speeds, from: 0, to: 1 }
    const span = snapFrame(length / averageSpeed(speedCurve), project.fps)
    if (span < step) throw Error('变速后片段短于一帧')
    const updated = { ...fitLocalCurves(clip, span, project.fps), speed: undefined, speedCurve, end: clip.start + span }
    return [replace(updated), ...followMedia(project, clip, [updated], true)]
  }
  const count = Math.min(24, Math.floor(length / Math.max(step * Math.max(...speeds), SECOND * 0.15)))
  if (count < 2) throw Error('片段过短，请降低峰值速度')
  const parts: Playback[] = []
  let cursor = clip.start
  for (let index = 0; index < count; index++) {
    const position = (index + 0.5) * (speeds.length - 1) / count
    const key = Math.floor(position)
    const mix = position - key
    const rate = speeds[key] + (speeds[key + 1] - speeds[key]) * mix * mix * (3 - 2 * mix)
    const left = Math.round(length * index / count)
    const right = Math.round(length * (index + 1) / count)
    const span = Math.max(step, snapFrame((right - left) / rate, project.fps))
    const speed = Math.max(0.1, Math.min(8, (right - left) / span))
    const part: Playback = {
      ...clip, id: index === 0 ? clip.id : uid(), speed, speedCurve: undefined,
      in: clip.reversed ? clip.out - right : clip.in + left,
      out: clip.reversed ? clip.out - left : clip.in + right,
      start: cursor, end: cursor + span,
      audioFade: clip.audioFade && {
        fadeIn: index === 0 ? clip.audioFade.fadeIn : 0,
        fadeOut: index === count - 1 ? clip.audioFade.fadeOut : 0,
      },
    }
    if (part.kind === 'video') {
      if (index > 0) delete part.transitionIn
      if (index + 1 < count) delete part.transitionOut
    }
    parts.push(part)
    cursor += span
  }
  // Stretch the complete envelope once, then sample each cut. Restarting it on
  // each short part produces a visible jump and repeats volume changes.
  const fitted = fitLocalCurves(clip, cursor - clip.start, project.fps)
  for (const [index, part] of parts.entries()) {
    if (fitted.volumeKeys?.length) part.volumeKeys = fitted.volumeKeys
    if (fitted.kind === 'video' && fitted.mask?.keys?.length && part.kind === 'video') part.mask = fitted.mask
    parts[index] = trimClipKeys(part, clip.start)
  }
  return [
    replace(parts[0]),
    ...parts.slice(1).map((part): TimelineOperation => ({ type: 'insert', clip: part })),
    ...followMedia(project, clip, parts, true),
  ]
}
