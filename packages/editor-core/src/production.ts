import {
  SECOND, allClips, duration, frame, initialTransform, lanes, mouthRate, sceneTemplate, snapFrame,
  type Clip, type MediaAsset, type Project, type Scene, type SceneTemplate, type TimelineOperation,
} from '@lumia/core-schema'
import { makeTrack, uid } from './index'
import { editText } from './assistant'
import { sourceTick } from './motion'

export function scenesOf(p: Project): Scene[] {
  return [{ id: p.sceneId, name: p.sceneName, tracks: p.tracks, bookmarks: p.bookmarks }, ...p.otherScenes]
}

export function asSceneProject(p: Project, scene: Scene): Project {
  return { ...p, sceneId: scene.id, sceneName: scene.name, tracks: scene.tracks, bookmarks: scene.bookmarks, otherScenes: [] }
}

export function sceneAssetIds(tracks: Scene['tracks']) {
  const ids = new Set<string>()
  for (const clip of allClips(tracks)) {
    if ('assetId' in clip) ids.add(clip.assetId)
    if (clip.kind === 'text' && clip.bubble?.template === 'image') ids.add(clip.bubble.assetId)
    if (clip.kind === 'shape' && clip.presenter?.customAssetId) ids.add(clip.presenter.customAssetId)
  }
  return ids
}

export function saveSceneTemplate(p: Project, name: string): SceneTemplate {
  if (!duration(p.tracks)) throw Error('请先在时间线上添加片段')
  const scene = structuredClone(scenesOf(p)[0])
  scene.name = name.trim()
  const ids = sceneAssetIds(scene.tracks)
  for (const clip of allClips(scene.tracks)) {
    if (clip.kind === 'text' && clip.caption) {
      clip.subtitle = true
      delete clip.caption
    }
  }
  const sources = p.assets.filter((a) => ids.has(a.id)).map(({ id, kind, hash, name }) => ({ id, kind, hash, name }))
  return sceneTemplate.parse({ scene, sources })
}

export function defaultReplacements(
  template: SceneTemplate, assets: MediaAsset[], row = 0, explicit: Record<string, string> = {},
) {
  const required = new Map<string, number>()
  for (const clip of allClips(template.scene.tracks)) {
    if ('assetId' in clip && clip.kind !== 'image') {
      required.set(clip.assetId, Math.max(clip.out, required.get(clip.assetId) ?? 0))
    }
  }
  const result = { ...explicit }
  const used = new Set(Object.values(explicit))
  const slots = template.sources.filter((slot) => !Object.hasOwn(explicit, slot.id)).map((slot) => {
    const minimum = required.get(slot.id) ?? 0
    const candidates = assets.filter((a) => a.kind === slot.kind && a.durationTicks >= minimum)
    const match = candidates.findIndex((a) => slot.hash ? a.hash === slot.hash : a.id === slot.id)
    return { slot, candidates, match }
  })
  // Preserve originals on the first row. During rotation a long cut may have only
  // one eligible source, so reserve it before assigning shorter cuts.
  slots.sort((a, b) => {
    const originalFirst = Number(b.match >= 0) - Number(a.match >= 0)
    const fewestFirst = a.candidates.length - b.candidates.length
    return row === 0 ? originalFirst || fewestFirst : fewestFirst || originalFirst
  })
  for (const { slot, candidates, match } of slots) {
    if (!candidates.length) continue
    const start = (Math.max(match, 0) + row) % candidates.length
    let choice = candidates[start]
    for (let offset = 1; used.has(choice.id) && offset < candidates.length; offset++) {
      choice = candidates[(start + offset) % candidates.length]
    }
    result[slot.id] = choice.id
    used.add(choice.id)
  }
  return result
}

export function parseBatchCopy(slots: { id: string }[], line: string) {
  const cells = line.split('\t').map((value) => value.trim())
  const title = Array.from(cells.find(Boolean) ?? '').slice(0, 24).join('')
  if (!slots.length) return { title, texts: {} }
  if (cells.length > slots.length) throw Error(`文案有 ${cells.length} 列，模板只有 ${slots.length} 个文字变量`)
  if (cells.some((cell) => cell.length > 500)) throw Error('每个文字变量最多 500 字')
  const texts = Object.fromEntries(cells.map((value, i) => [slots[i].id, value]))
  return { title, texts }
}

export function instantiateTemplate(
  p: Project, template: SceneTemplate, replacements: Record<string, string>,
  texts: Record<string, string>, name: string, includeAssetNames = true,
): Scene {
  const scene = structuredClone(template.scene)
  scene.id = uid()
  scene.name = name.trim() || template.scene.name
  const assets = new Map<string, MediaAsset>()
  const links = new Map<string, string>()
  for (const slot of template.sources) {
    const asset = p.assets.find((a) => a.id === replacements[slot.id] && a.kind === slot.kind)
    if (!asset) throw Error('请为「' + (includeAssetNames ? slot.name : slot.id) + '」选择同类型素材')
    assets.set(slot.id, asset)
  }
  const source = (id: string) => {
    const media = assets.get(id)
    if (!media) throw Error('模板中的素材引用缺失')
    return media
  }
  for (const lane of lanes(scene.tracks)) {
    lane.id = uid()
    lane.clips = lane.clips.map((original) => {
      const clip = original.kind === 'text' ? editText(original, texts[original.id] ?? original.text) : original
      clip.id = uid()
      clip.trackId = lane.id
      if (clip.linkId) {
        if (!links.has(clip.linkId)) links.set(clip.linkId, uid())
        clip.linkId = links.get(clip.linkId)
      }
      if ('assetId' in clip) {
        const asset = source(clip.assetId)
        if (clip.kind !== 'image' && clip.out > asset.durationTicks)
          throw Error((includeAssetNames ? asset.name : asset.id) + ' 时长不足，源素材需要至少 ' + (clip.out / SECOND).toFixed(2) + ' 秒')
        if ((clip.kind === 'video' || clip.kind === 'image') &&
            template.sources.find((slot) => slot.id === clip.assetId)?.hash !== asset.hash) delete clip.portrait
        clip.assetId = asset.id
      }
      if (clip.kind === 'text' && clip.bubble?.template === 'image') clip.bubble.assetId = source(clip.bubble.assetId).id
      if (clip.kind === 'shape' && clip.presenter?.customAssetId)
        clip.presenter.customAssetId = source(clip.presenter.customAssetId).id
      return clip
    })
  }
  scene.bookmarks = scene.bookmarks.map((mark) => ({ ...mark, id: uid() }))
  return scene
}

export function mouthsForClip(mouths: string, clip: Extract<Clip, { kind: 'audio' | 'video' }>) {
  const step = SECOND / mouthRate
  const poses: string[] = []
  for (let at = clip.start; at < clip.end; at += step) {
    const index = Math.floor(sourceTick(clip, at) / step)
    poses.push(mouths[index] ?? '0')
  }
  return poses.join('')
}

export type Angle = { media: MediaAsset; offset: number }
export type SwitchPoint = { at: number; assetId: string }

// Compare normalized peaks on a common time grid. Silence and constant signals carry no sync information.
export function waveformOffset(reference: MediaAsset, other: MediaAsset): number | undefined {
  const a = reference.waveform, b = other.waveform
  if (!a?.length || !b?.length) return
  const step = Math.max(reference.durationTicks / a.length, other.durationTicks / b.length)
  const n = Math.floor(Math.min(reference.durationTicks, other.durationTicks) / step)
  if (n < 16) return
  let bestScore = .45
  let offset: number | undefined
  const bound = Math.floor(n / 2)
  for (let lag = -bound; lag <= bound; lag++) {
    let x = 0, y = 0, xx = 0, yy = 0, xy = 0, count = 0
    for (let i = Math.max(-lag, 0); i < Math.min(n, n - lag); i++) {
      const u = a[Math.floor(i * step * a.length / reference.durationTicks)]
      const v = b[Math.floor((i + lag) * step * b.length / other.durationTicks)]
      x += u; y += v; xx += u * u; yy += v * v; xy += u * v; count++
    }
    const variance = (count * xx - x * x) * (count * yy - y * y)
    if (variance < .000001) continue
    const score = (count * xy - x * y) / Math.sqrt(variance)
    if (score > bestScore) {
      bestScore = score
      offset = Math.round(lag * step)
    }
  }
  return offset
}

export function commonRange(p: Project, angles: Angle[]) {
  const step = frame(p.fps)
  const start = Math.ceil(Math.max(0, ...angles.map((a) => -a.offset)) / step) * step
  const end = Math.floor(Math.min(...angles.map((a) => a.media.durationTicks - a.offset)) / step) * step
  return { start, length: Math.max(0, end - start) }
}

export function multicamScene(
  p: Project,
  angles: Angle[],
  points: SwitchPoint[],
  sound?: MediaAsset,
  soundOffset = 0,
): Scene {
  if (angles.length < 2 || angles.some((a) => a.media.kind !== 'video')) throw Error('请选择至少两个视频机位')
  const range = commonRange(p, angles)
  const step = frame(p.fps)
  if (range.length < step) throw Error('机位之间没有共同的有效时间段')
  const main = makeTrack('video')
  const audio = makeTrack('audio')
  const master = angles[0]
  const switches = new Map<number, string>([[0, master.media.id]])
  for (const point of points) {
    const at = snapFrame(point.at, p.fps)
    if (at < range.length) switches.set(at, point.assetId)
  }
  const ordered = [...switches].sort((a, b) => a[0] - b[0]).filter(([, id], i, rows) => !i || rows[i - 1][1] !== id)
  for (const [i, [start, assetId]] of ordered.entries()) {
    const angle = angles.find((a) => a.media.id === assetId)
    if (!angle) throw Error('切换点引用了已移除的机位')
    const end = ordered[i + 1]?.[0] ?? range.length
    const from = range.start + angle.offset
    main.clips.push({ kind: 'video', id: uid(), trackId: main.id, assetId, start, end,
      in: from + start, out: from + end, transform: { ...initialTransform, volume: sound ? 0 : 1 } })
  }
  if (sound) {
    const from = range.start + soundOffset
    const span = Math.min(range.length, sound.durationTicks - from)
    if (sound.kind !== 'audio' || from < 0 || span < step) throw Error('主机位音轨过短')
    audio.clips.push({ kind: 'audio', id: uid(), trackId: audio.id, assetId: sound.id, start: 0,
      end: span, in: from, out: from + span, transform: { ...initialTransform } })
  }
  return { id: uid(), name: '多机位 · ' + master.media.name.slice(0, 100),
    tracks: { main, overlay: [], audio: sound ? [audio] : [] }, bookmarks: [] }
}

export function detachSound(p: Project, clip: Extract<Clip, { kind: 'video' }>, media: MediaAsset): TimelineOperation[] {
  if (media.kind !== 'audio' || media.durationTicks < clip.out) throw Error('音轨长度不足，无法覆盖所选片段')
  if (lanes(p.tracks).find((lane) => lane.id === clip.trackId)?.locked) throw Error('轨道已锁定')
  const lane = makeTrack('audio')
  const linkId = clip.linkId ?? uid()
  return [
    { type: 'addAsset', asset: media }, { type: 'addTrack', track: lane },
    { type: 'replace', clip: { ...clip, linkId, volumeKeys: undefined, transform: { ...clip.transform, volume: 0 } } },
    { type: 'insert', clip: { kind: 'audio', assetId: media.id, id: uid(), trackId: lane.id, linkId,
      start: clip.start, end: clip.end, in: clip.in, out: clip.out, speed: clip.speed, speedCurve: clip.speedCurve,
      reversed: clip.reversed, audioFade: clip.audioFade, audioFx: clip.audioFx, volumeKeys: clip.volumeKeys,
      transform: { ...initialTransform, volume: clip.transform.volume } } },
  ]
}
