import { freeze, isDraft, produce } from 'immer'
export * from './assistant'
export * from './motion'
export * from './distill'
export * from './stylePlan'
export * from './retime'
export * from './visual'
export * from './bounds'
export * from './packaging'
export * from './production'
import { followMedia } from './retime'
import { fitLocalCurves, linearKeyValue, maskKeyAt, sourceBoundary } from './motion'
import {
  SECOND,
  allClips,
  bubbleCatalog,
  duration,
  frame,
  initialTransform,
  isSubtitle,
  lanes,
  project,
  proposal,
  snapFrame,
  schemaVersion,
  trackKind,
  type CanvasSize,
  type Clip,
  type Kind,
  type MediaAsset,
  type PatchProposal,
  type Project,
  type SceneTracks,
  type TextClip,
  type TextStyle,
  type TimelineOperation as Op,
  type Track,
} from '@lumia/core-schema'

export const uid = () => crypto.randomUUID()

// IPC returns plain objects. Adopt the same immutable boundary as Immer commits.
export function freezeProject(p: Project) {
  return freeze(p, true)
}

function derived<K extends object, V>(build: (key: K) => V) {
  const cache = new WeakMap<K, V>()
  return (key: K): V => {
    if (isDraft(key) || !Object.isFrozen(key)) return build(key)
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    const value = build(key)
    cache.set(key, value)
    return value
  }
}

export const assetById = derived((assets: MediaAsset[]): ReadonlyMap<string, MediaAsset> =>
  new Map(assets.map((asset) => [asset.id, asset])),
)

export const clipById = derived((tracks: SceneTracks): ReadonlyMap<string, Clip> => {
  const clips = new Map<string, Clip>()
  for (const lane of lanes(tracks)) for (const clip of lane.clips) clips.set(clip.id, clip)
  return clips
})

const trackView = derived((clips: Clip[]) => {
  // Older projects validate against a sorted copy but keep their original order.
  const ordered = clips.every((clip, i) => !i || clips[i - 1].start <= clip.start)
  const sorted = ordered ? clips : [...clips].sort((a, b) => a.start - b.start)
  const order = ordered ? undefined : new Map(clips.map((clip, i) => [clip, i]))
  return { sorted, order }
})

export function sortedClips(clips: Clip[]): readonly Clip[] {
  return trackView(clips).sorted
}

export const timelineDuration = derived((tracks: SceneTracks) => {
  if (!Object.isFrozen(tracks)) return duration(tracks)
  let end = 0
  for (const lane of lanes(tracks)) end = Math.max(end, sortedClips(lane.clips).at(-1)?.end ?? 0)
  return end
})

function lowerBound<T>(items: readonly T[], before: (item: T) => boolean) {
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (before(items[mid])) lo = mid + 1
    else hi = mid
  }
  return lo
}

// Project tracks never overlap. Keep the caller's coordinate conversion for exact pixel boundaries.
export function clipsInRange(clips: Clip[], from: number, to: number, position = (tick: number) => tick) {
  if (!Object.isFrozen(clips)) {
    return clips.filter((clip) => position(clip.end) > from && position(clip.start) < to)
  }
  const { sorted, order } = trackView(clips)
  const first = lowerBound(sorted, (clip) => position(clip.end) <= from)
  const result: Clip[] = []
  for (let i = first; i < sorted.length && position(sorted[i].start) < to; i++) result.push(sorted[i])
  if (order) result.sort((a, b) => order.get(a)! - order.get(b)!)
  return result
}

export function makeTrack(kind: Kind): Track {
  return { id: uid(), kind: trackKind(kind), clips: [], locked: false, hidden: false, muted: false }
}

function emptyTracks(): SceneTracks {
  return { main: makeTrack('video'), overlay: [], audio: [] }
}

export function createProject(name = '未命名项目', canvas: CanvasSize = { width: 1920, height: 1080 }): Project {
  return {
    schemaVersion,
    id: uid(),
    name,
    revision: 0,
    canvas,
    fps: { num: 60, den: 1 },
    settings: { snapping: true, ripple: false, proxy: 1080 },
    assets: [],
    transcripts: [],
    sceneId: uid(),
    sceneName: '主场景',
    tracks: emptyTracks(),
    bookmarks: [],
    otherScenes: [],
  }
}

export function patch(p: Project, intent: string, operations: Op[]): PatchProposal {
  return {
    id: uid(),
    baseRevision: p.revision,
    actor: 'user',
    intent,
    summary: intent,
    createdAt: new Date().toISOString(),
    operations,
  }
}

function required<T>(item: T | undefined): T {
  if (!item) throw new Error('目标不存在')
  return item
}
function editable(lane: Track) {
  if (lane.locked) throw new Error('轨道已锁定')
  return lane
}
function execute(p: Project, op: Op) {
  const list = lanes(p.tracks)
  switch (op.type) {
    case 'builtinSound':
      throw Error('请先加载内置音效')
    case 'generateSticker':
      throw Error('请先生成贴纸素材')
    case 'addTrack':
      if (op.track.clips.length) throw new Error('请先创建空轨道')
      if (op.index !== undefined) {
        const group = op.track.kind === 'audio' ? p.tracks.audio : p.tracks.overlay
        if (op.index > group.length) throw new Error('插入位置已变化')
        group.splice(op.index, 0, { ...op.track, clips: [] })
      } else if (op.track.kind === 'audio') p.tracks.audio.push(op.track)
      else if (op.track.kind === 'text') p.tracks.overlay.push(op.track)
      else {
        const firstText = p.tracks.overlay.findIndex((lane) => lane.kind === 'text')
        p.tracks.overlay.splice(firstText < 0 ? p.tracks.overlay.length : firstText, 0, op.track)
      }
      break
    case 'removeEmptyTrack': {
      const lane = editable(required(list.find((t) => t.id === op.id)))
      if (lane.id === p.tracks.main.id) throw Error('主轨道必须保留')
      if (lane.clips.length) throw Error('仅可删除空轨道')
      const group = lane.kind === 'audio' ? p.tracks.audio : p.tracks.overlay
      group.splice(group.indexOf(lane), 1)
      break
    }
    case 'track': {
      const lane = required(list.find((t) => t.id === op.id))
      lane[op.field] = op.value
      break
    }
    case 'mix': {
      const track = required(list.find((lane) => lane.id === op.id))
      Object.assign(track, { gain: op.gain, pan: op.pan, solo: op.solo })
      break
    }
    case 'remove':
    case 'replace':
    case 'insert': {
      if (op.type !== 'insert') {
        const id = op.type === 'remove' ? op.id : op.clip.id
        const lane = editable(required(list.find((t) => t.clips.some((c) => c.id === id))))
        lane.clips = lane.clips.filter((c) => c.id !== id)
      }
      if (op.type !== 'remove') {
        const lane = editable(required(list.find((t) => t.id === op.clip.trackId)))
        lane.clips.push(op.clip)
        lane.clips.sort((a, b) => a.start - b.start)
      }
      break
    }
    case 'transcript':
      p.transcripts = p.transcripts.filter((t) => t.assetId !== op.record.assetId)
      p.transcripts.push(op.record)
      break
    case 'addAsset':
      p.assets.push(op.asset)
      break
    case 'addScene':
      p.otherScenes.push(op.scene)
      break
    case 'refreshCompound': {
      if (op.asset.compoundSceneId !== p.sceneId) throw Error('请在复合片段子场景内更新')
      const previous = p.assets.filter((asset) => asset.compoundSceneId === p.sceneId)
      const ids = new Set(previous.map((asset) => asset.id))
      for (const scene of p.otherScenes) {
        for (const lane of lanes(scene.tracks)) {
          for (const clip of lane.clips) {
            if (clip.kind !== 'video' || !ids.has(clip.assetId)) continue
            editable(lane)
            const source = required(previous.find((asset) => asset.id === clip.assetId))
            if (Math.abs(source.durationTicks - clip.out) < frame(p.fps)) {
              clip.out = op.asset.durationTicks
              clip.end = clip.start + Math.round((clip.out - clip.in) / (clip.speed ?? 1))
            }
            clip.assetId = op.asset.id
          }
        }
      }
      p.assets.push(op.asset)
      break
    }
    case 'relink': {
      const old = required(p.assets.find((asset) => asset.id === op.id))
      if (old.hash !== op.asset.hash || old.kind !== op.asset.kind) throw Error('文件与原素材不符')
      p.assets = p.assets.map((item) => item.id === op.id ? op.asset : item)
      for (const record of p.transcripts) if (record.assetId === op.id) record.assetId = op.asset.id
      for (const scene of [p, ...p.otherScenes]) {
        for (const clip of allClips(scene.tracks)) {
          if ('assetId' in clip && clip.assetId === op.id) clip.assetId = op.asset.id
          if (clip.kind === 'text' && clip.caption?.assetId === op.id) clip.caption.assetId = op.asset.id
          if (clip.kind === 'text' && clip.bubble?.template === 'image' && clip.bubble.assetId === op.id)
            clip.bubble.assetId = op.asset.id
          if (clip.kind === 'shape' && clip.presenter?.customAssetId === op.id)
            clip.presenter.customAssetId = op.asset.id
        }
      }
      break
    }
    case 'removeAsset': {
      required(p.assets.find((a) => a.id === op.id))
      p.assets = p.assets.filter((a) => a.id !== op.id)
      p.transcripts = p.transcripts.filter((t) => t.assetId !== op.id)
      for (const scene of [p, ...p.otherScenes]) {
        for (const lane of lanes(scene.tracks)) {
          lane.clips = lane.clips.filter((clip) => {
            if ('assetId' in clip && clip.assetId === op.id) {
              editable(lane)
              return false
            }
            if (clip.kind === 'text' && clip.caption?.assetId === op.id) {
              editable(lane)
              clip.subtitle = true
              delete clip.caption
            }
            if (clip.kind === 'text' && clip.bubble?.template === 'image' && clip.bubble.assetId === op.id) {
              editable(lane)
              delete clip.bubble
            }
            if (clip.kind === 'shape' && clip.presenter?.customAssetId === op.id) {
              editable(lane)
              delete clip.presenter.customAssetId
            }
            return true
          })
        }
      }
      break
    }
    case 'rename':
      p.name = op.name
      break
    case 'format':
      p.canvas = op.canvas
      p.fps = op.fps
      break
    case 'settings':
      p.settings = op.settings
      break
    case 'bookmark': {
      const index = p.bookmarks.findIndex((b) => b.id === op.bookmark.id)
      if (index < 0) p.bookmarks.push(op.bookmark)
      else p.bookmarks[index] = op.bookmark
      break
    }
    case 'unmark':
      required(p.bookmarks.find((b) => b.id === op.id))
      p.bookmarks = p.bookmarks.filter((b) => b.id !== op.id)
      break
    case 'renameScene': {
      if (p.sceneId === op.id) p.sceneName = op.name
      else {
        const target = required(p.otherScenes.find((s) => s.id === op.id))
        target.name = op.name
      }
      break
    }
    case 'deleteScene': {
      if (p.assets.some((asset) => asset.compoundSceneId === op.id))
        throw Error('此场景仍关联复合片段，请先移除对应素材')
      if (!p.otherScenes.length) throw new Error('至少保留一个场景')
      if (p.sceneId === op.id) {
        const next = p.otherScenes.shift()!
        p.sceneId = next.id
        p.sceneName = next.name
        p.tracks = next.tracks
        p.bookmarks = next.bookmarks
      } else {
        required(p.otherScenes.find((s) => s.id === op.id))
        p.otherScenes = p.otherScenes.filter((s) => s.id !== op.id)
      }
      break
    }
    case 'switchScene':
    case 'importScene':
    case 'newScene': {
      const next =
        op.type === 'importScene'
          ? op.scene
          : op.type === 'switchScene'
            ? required(p.otherScenes.find((s) => s.id === op.id))
            : { id: op.id, name: op.name, tracks: emptyTracks(), bookmarks: [] }
      if (op.type === 'switchScene') p.otherScenes = p.otherScenes.filter((s) => s.id !== op.id)
      p.otherScenes.push({ id: p.sceneId, name: p.sceneName, tracks: p.tracks, bookmarks: p.bookmarks })
      p.sceneId = next.id
      p.sceneName = next.name
      p.tracks = next.tracks
      p.bookmarks = next.bookmarks
    }
  }
}

type ClipOp = Extract<Op, { type: 'remove' | 'insert' | 'replace' }>

function batchClips(p: Project, ops: ClipOp[]) {
  const tracks = new Map<string, Track>()
  const owners = new Map<string, Track>()
  for (const lane of lanes(p.tracks)) {
    if (tracks.has(lane.id)) return false
    tracks.set(lane.id, lane)
    for (const clip of lane.clips) {
      if (owners.has(clip.id)) return false
      owners.set(clip.id, lane)
    }
  }
  const seen = new Set<string>()
  const dirty = new Map<Track, Clip[]>()
  const removed = new Set<string>()
  // Check in execution order, without mutating the draft until the whole run is independent.
  for (const op of ops) {
    const id = op.type === 'remove' ? op.id : op.clip.id
    if (seen.has(id) || (op.type === 'insert' && owners.has(id))) return false
    seen.add(id)
    if (op.type !== 'insert') {
      const lane = editable(required(owners.get(id)))
      removed.add(id)
      if (!dirty.has(lane)) dirty.set(lane, [])
    }
    if (op.type !== 'remove') {
      const lane = editable(required(tracks.get(op.clip.trackId)))
      const additions = dirty.get(lane) ?? []
      additions.push(op.clip)
      dirty.set(lane, additions)
    }
  }
  for (const [lane, additions] of dirty) {
    const kept = lane.clips.filter((clip) => !removed.has(clip.id))
    lane.clips = additions.length ? kept.concat(additions).sort((a, b) => a.start - b.start) : kept
  }
  return true
}

function executeAll(p: Project, operations: Op[]) {
  const pending: ClipOp[] = []
  const flush = () => {
    if (pending.length < 2 || !batchClips(p, pending)) {
      for (const op of pending) execute(p, op)
    }
    pending.length = 0
  }
  for (const op of operations) {
    if (op.type === 'insert' || op.type === 'remove' || op.type === 'replace') pending.push(op)
    else {
      flush()
      execute(p, op)
    }
  }
  flush()
}

export function apply(p: Project, input: PatchProposal): Project {
  const change = proposal.parse(input)
  if (change.projectId && change.projectId !== p.id) throw Error('工程已切换')
  if (change.baseRevision !== p.revision) throw new Error('版本冲突，请重新生成修改')
  const updated = produce(p, (draft) => {
    executeAll(draft, change.operations)
    if (change.operations.some((op) => op.type === 'remove' || op.type === 'replace')) {
      draft.tracks.audio = draft.tracks.audio.filter((t) => t.clips.length || t.locked || t.keepEmpty)
      draft.tracks.overlay = draft.tracks.overlay.filter((t) => t.clips.length || t.locked || t.keepEmpty)
    }
    draft.revision++
  })
  const result = project.safeParse(updated)
  if (!result.success) throw new Error(result.error.issues[0].message)
  return updated
}

type Entry = { before: Project; after: Project; source: PatchProposal; group?: string }
export class History {
  private past: Entry[] = []
  private future: Entry[] = []
  constructor(public current: Project) {}
  get canUndo() {
    return this.past.length > 0
  }
  get canRedo() {
    return this.future.length > 0
  }
  commit(change: PatchProposal, group?: string) {
    const after = apply(this.current, change)
    const last = this.past[this.past.length - 1]
    if (group && last?.group === group) {
      last.after = after
      last.source = change
    } else {
      this.past.push({ before: this.current, after, source: change, group })
      if (this.past.length > 100) this.past.shift()
    }
    this.future = []
    return (this.current = after)
  }
  undo() {
    const entry = this.past.pop()
    if (entry) {
      this.future.push(entry)
      this.current = { ...entry.before, revision: this.current.revision + 1 }
    }
    return this.current
  }
  redo() {
    const entry = this.future.pop()
    if (entry) {
      this.past.push(entry)
      this.current = { ...entry.after, revision: this.current.revision + 1 }
    }
    return this.current
  }
}

export interface DropSpot {
  trackId?: string
  boundary?: number
}

export function timelineRows(tracks: SceneTracks) {
  return [...tracks.overlay].reverse().concat(tracks.main, tracks.audio)
}

export function dropPosition(
  p: Project,
  kind: Kind,
  start: number,
  end: number,
  spot: DropSpot = {},
  movingId?: string,
) {
  const rows = timelineRows(p.tracks)
  const type = trackKind(kind)
  const main = p.tracks.overlay.length
  const fits = (lane: Track) => {
    if (lane.kind !== type || lane.locked) return false
    // dropAssets also calls this while building a mutable, partially applied draft.
    if (!Object.isFrozen(lane.clips))
      return lane.clips.every((c) => c.id === movingId || c.end <= start || c.start >= end)
    const clips = sortedClips(lane.clips)
    let i = lowerBound(clips, (clip) => clip.end <= start)
    if (clips[i]?.id === movingId) i++
    return !clips[i] || clips[i].start >= end
  }
  const target = rows.findIndex((t) => t.id === spot.trackId)
  const preferred = rows[target]
  if (preferred && fits(preferred)) return { lane: preferred, row: target }
  if (preferred?.locked && preferred.kind === type) throw Error('轨道已锁定')
  if (spot.boundary === undefined && !preferred) {
    const empty = lanes(p.tracks).find(fits)
    if (empty) return { lane: empty, row: rows.indexOf(empty) }
  }
  // Reuse the initial empty picture lane for the first picture, wherever it was dropped.
  if (
    type === 'video' &&
    !p.tracks.main.clips.length &&
    fits(p.tracks.main) &&
    !p.tracks.overlay.some((l) => l.kind === 'video')
  ) {
    return { lane: p.tracks.main, row: main }
  }
  if (type === 'audio') {
    const boundary = spot.boundary ?? (target > main ? target + 1 : rows.length)
    const row = Math.max(main + 1, Math.min(rows.length, boundary))
    return { row, index: row - main - 1 }
  }
  const defaultRow = type === 'text' ? 0 :
    rows.filter((t) => t.kind === 'text' || (type !== 'effect' && t.kind === 'effect')).length
  const row = Math.max(
    0,
    Math.min(main, spot.boundary ?? (target >= 0 && target <= main ? target : defaultRow)),
  )
  return { row, index: main - row }
}

function destination(
  p: Project,
  kind: Kind,
  start: number,
  end: number,
  spot?: DropSpot,
  movingId?: string,
) {
  const position = dropPosition(p, kind, start, end, spot, movingId)
  const ops: Op[] = []
  const lane = position.lane ?? makeTrack(kind)
  if (!position.lane) ops.push({ type: 'addTrack', track: lane, index: position.index })
  return { ops, lane }
}

export function dropClip(p: Project, clip: Clip, spot: DropSpot): Op[] {
  const { ops, lane } = destination(p, clip.kind, clip.start, clip.end, spot, clip.id)
  return [...ops, replace({ ...clip, trackId: lane.id })]
}

export function insert(
  p: Project,
  source: MediaAsset | 'text' | 'shape' | 'effect',
  at: number,
  spot?: DropSpot,
  lengthTicks?: number,
): Op[] {
  const kind = typeof source === 'string' ? source : source.kind
  const length = lengthTicks ?? (typeof source === 'string' ? 3 * SECOND : source.durationTicks)
  const interval = frame(p.fps)
  const span = Math.max(interval, Math.floor(length / interval) * interval)
  const start = snapFrame(at, p.fps)
  const end = start + span
  const { ops, lane } = destination(p, kind, start, end, spot)
  const base = {
    id: uid(),
    trackId: lane.id,
    start,
    end,
    in: 0,
    out: span,
    transform: { ...initialTransform },
  }
  let item: Clip
  if (source === 'effect') {
    item = { ...base, kind: 'effect', fx: { type: 'bloom', intensity: 0.65, speed: 1, fade: 0 } }
  } else if (source === 'text') {
    item = {
      ...base,
      version: 1,
      kind: 'text',
      text: '输入文字',
      fontSize: 80,
      bold: true,
      color: 'white',
      align: 'center',
    }
  } else if (source === 'shape') {
    item = { ...base, version: 1, kind: 'shape', shape: 'rectangle', color: 'blue' }
  } else {
    item = { ...base, kind: source.kind, assetId: source.id }
  }
  return [...ops, { type: 'insert', clip: item }]
}

export function dropAssets(p: Project, assets: MediaAsset[], at: number, spot: DropSpot): Op[] {
  const ops: Op[] = []
  const cursors = new Map<Kind, { at: number; spot: DropSpot }>()
  // Files of the same kind follow each other. Audio and pictures share the drop time.
  produce(p, (draft) => {
    for (const asset of assets) {
      const kind = trackKind(asset.kind)
      const cursor = cursors.get(kind) ?? { at, spot }
      const changes = insert(draft, asset, cursor.at, cursor.spot)
      for (const op of changes) {
        execute(draft, op)
        if (op.type === 'insert') cursors.set(kind, { at: op.clip.end, spot: { trackId: op.clip.trackId } })
      }
      ops.push(...changes)
    }
  })
  return ops
}

export function replace(clip: Clip): Op {
  return { type: 'replace', clip }
}

export function setClipSpeed(p: Project, c: Clip, speed: number, reversed?: boolean): Op[] {
  if (c.kind !== 'video' && c.kind !== 'audio') throw Error('仅视频或音频支持变速')
  const clamped = Math.max(0.1, Math.min(8, Math.round(speed * 100) / 100))
  const step = frame(p.fps)
  const span = clamped === 1 ? c.out - c.in : Math.max(step, snapFrame(Math.round((c.out - c.in) / clamped), p.fps))
  const updated: Clip = {
    ...fitLocalCurves(c, span, p.fps),
    end: c.start + span,
    speed: clamped === 1 ? undefined : clamped,
    speedCurve: undefined,
    reversed: reversed ?? c.reversed,
  }
  return [...dropClip(p, updated, { trackId: c.trackId }), ...followMedia(p, c, [updated])]
}

export type SubtitleStylePatch = Partial<TextStyle>

export function bubbleStyle(bubble: NonNullable<TextClip['bubble']>): SubtitleStylePatch {
  return {
    bubble,
    hexColor: bubble.template === 'image' ? '#191620' : bubbleCatalog[bubble.template].ink,
    backgroundColor: undefined,
    gradientColor: undefined,
    strokeWidth: 0,
    shadowBlur: 0,
  }
}

export function subtitleStyle(clip: TextStyle): TextStyle {
  return {
    fontFamily: clip.fontFamily,
    fontSize: clip.fontSize,
    bold: clip.bold,
    color: clip.color,
    hexColor: clip.hexColor,
    strokeColor: clip.strokeColor,
    strokeWidth: clip.strokeWidth,
    shadowColor: clip.shadowColor,
    shadowBlur: clip.shadowBlur,
    backgroundColor: clip.backgroundColor,
    bubble: clip.bubble,
    gradientColor: clip.gradientColor,
    keywords: clip.keywords,
    letterSpacing: clip.letterSpacing,
    lineHeight: clip.lineHeight,
    align: clip.align,
  }
}

export function editableTexts(p: Project, captionsOnly = true) {
  return p.tracks.overlay.flatMap((track) => track.locked ? [] : track.clips).filter(
    (c): c is TextClip => c.kind === 'text' && (!captionsOnly || isSubtitle(c)),
  )
}

export function batchSubtitleStyle(p: Project, style: SubtitleStylePatch, captionsOnly = true): Op[] {
  return editableTexts(p, captionsOnly).map((clip) => replace({ ...clip, ...style }))
}

// Terms are literal text. The longest match at a given position wins.
export function keywordRanges(clip: TextClip) {
  const ranges: { from: number; to: number }[] = []
  if (!clip.keywords) return ranges
  const terms = [...clip.keywords.terms].sort((a, b) => b.length - a.length)
  let from = 0
  while (from < clip.text.length) {
    const match = terms.find((term) => clip.text.startsWith(term, from))
    if (!match) {
      from++
      continue
    }
    const to = from + match.length
    ranges.push({ from, to })
    from = to
  }
  return ranges
}

// Volume keys are ordered by the project schema and measured from the clip's timeline start.
export function volumeFactorAt(keys: { at: number; value: number }[] | undefined, local: number): number {
  return linearKeyValue(keys, local, 1)
}

function trimLocalKeys<T extends { at: number }>(keys: T[], start: number, end: number, sample: (at: number) => T) {
  const first = keys[0]
  const last = keys[keys.length - 1]
  if (end < first.at || start > last.at) return [{ ...sample(start), at: 0 }]
  const kept = keys.filter((key) => key.at >= start && key.at <= end)
  if (first.at < start && kept[0]?.at !== start) kept.unshift(sample(start))
  if (last.at > end && kept.at(-1)?.at !== end) kept.push(sample(end))
  return kept.map((key) => ({ ...key, at: key.at - start }))
}

export function trimClipKeys<T extends Clip>(clip: T, originalStart: number): T {
  const start = clip.start - originalStart
  const end = clip.end - originalStart
  if ('volumeKeys' in clip && clip.volumeKeys?.length) {
    const keys = clip.volumeKeys
    const volumeKeys = trimLocalKeys(keys, start, end, (at) => ({ at, value: volumeFactorAt(keys, at) }))
    clip = { ...clip, volumeKeys }
  }
  if ('mask' in clip && clip.mask) {
    const mask = clip.mask
    const nextKeys = mask.keys?.length
      ? trimLocalKeys(mask.keys, start, end, (at) => maskKeyAt(mask, at))
      : mask.keys
    const nextLayers = mask.layers?.some((layer) => layer.keys?.length)
      ? mask.layers.map((layer) =>
          layer.keys?.length
            ? { ...layer, keys: trimLocalKeys(layer.keys, start, end, (at) => maskKeyAt(layer, at)) }
            : layer,
        )
      : mask.layers
    if (nextKeys !== mask.keys || nextLayers !== mask.layers) {
      return { ...clip, mask: { ...mask, keys: nextKeys, layers: nextLayers } }
    }
  }
  return clip
}

export function cut(c: Clip, at: number, side: 'left' | 'right' | 'split'): Op[] {
  if (at <= c.start || at >= c.end) return []
  const point = Math.max(c.in + 1, Math.min(c.out - 1, sourceBoundary(c, at)))
  const reversed = 'reversed' in c && c.reversed
  const left = { ...c, ...(reversed ? { in: point } : { out: point }), end: at }
  if (left.kind === 'text' && left.effect) {
    left.effect = { ...left.effect, sourceDuration: Math.max(left.effect.sourceDuration ?? 0, c.out) }
  }
  const right = { ...c, ...(reversed ? { out: point } : { in: point }), start: at }
  if ('speedCurve' in c && c.speedCurve && left.kind !== 'text' && right.kind !== 'text') {
    const { from, to } = c.speedCurve
    const boundary = from + (to - from) * (at - c.start) / (c.end - c.start)
    Object.assign(left, { speedCurve: { ...c.speedCurve, to: boundary } })
    Object.assign(right, { speedCurve: { ...c.speedCurve, from: boundary } })
  }
  if (side === 'split' && left.kind !== 'audio' && right.kind !== 'audio' && left.kind !== 'effect' && right.kind !== 'effect') {
    delete left.transitionOut
    delete right.transitionIn
  }
  if (side === 'left') return [replace(trimClipKeys(right, c.start))]
  if (side === 'right') return [replace(trimClipKeys(left, c.start))]
  if ('audioFade' in left && left.audioFade) left.audioFade = { ...left.audioFade, fadeOut: 0 }
  if ('audioFade' in right && right.audioFade) right.audioFade = { ...right.audioFade, fadeIn: 0 }
  return [
    replace(trimClipKeys(left, c.start)),
    { type: 'insert', clip: trimClipKeys({ ...right, id: uid() }, c.start) },
  ]
}

function attachmentHost(hosts: readonly Clip[], clip: Clip, tolerance: number) {
  if (clip.unlinked) return
  const host = hosts[lowerBound(hosts, (item) => item.end <= clip.start)]
  if (host && clip.start >= host.start && clip.end <= host.end + tolerance) return host
}

/**
 * Finds unlocked non-main clips anchored to the given main-track clips
 * (starting inside a host main clip and not spanning past it, unless marked `unlinked`).
 */
export function attachedClips(p: Project, mainClips: Clip[]): Clip[] {
  const hosts = mainClips.filter((c) => c.trackId === p.tracks.main.id).sort((a, b) => a.start - b.start)
  if (!hosts.length) return []
  const tol = frame(p.fps)
  const secondary = [...p.tracks.overlay, ...p.tracks.audio].filter((lane) => !lane.locked)
  const result: Clip[] = []
  for (const lane of secondary) {
    for (const c of lane.clips) {
      if (attachmentHost(hosts, c, tol)) result.push(c)
    }
  }
  return result
}

export function setClipUnlinked(clip: Clip, unlinked: boolean): Op {
  const next = { ...clip }
  if (unlinked) next.unlinked = true
  else delete next.unlinked
  return replace(next)
}

type Span = Pick<Clip, 'start' | 'end'>

// Two pulled spans overlap iff they share at least one of their start times.
// Index just those points so even a legacy lane in arbitrary order can keep
// first-fit placement without scanning destinations or splicing sorted arrays.
function pullPlacement(ranges: Span[]) {
  ranges.sort((a, b) => a.start - b.start)
  if (ranges.every((range, i) => !i || ranges[i - 1].end <= range.start)) {
    return (_range: Span, blocked: boolean) => blocked ? 2n : 1n
  }

  // One bit per destination, including the original lane at bit 0. Each node
  // records the lanes covering any point in its interval and those covering all.
  const any = Array<bigint>(4 * ranges.length).fill(0n)
  const full = Array<bigint>(4 * ranges.length).fill(0n)
  function visit(range: Span, mark: bigint, node = 1, lo = 0, hi = ranges.length): bigint {
    const first = ranges[lo].start
    const last = ranges[hi - 1].start
    if (last < range.start || first >= range.end) return 0n
    if (mark) any[node] |= mark
    if (first >= range.start && last < range.end) {
      if (mark) full[node] |= mark
      return any[node]
    }
    const mid = (lo + hi) >>> 1
    return full[node] | visit(range, mark, node * 2, lo, mid) | visit(range, mark, node * 2 + 1, mid, hi)
  }
  return (range: Span, blocked: boolean) => {
    const occupied = visit(range, 0n) | (blocked ? 1n : 0n)
    const firstFree = (occupied + 1n) & ~occupied
    visit(range, firstFree)
    return firstFree
  }
}

function pullLane(
  lane: Track, removed: Set<string>, main: Clip[], prefix: number[], tolerance: number, ops: Op[],
) {
  const fixed: Span[] = []
  const moves: { clip: Clip; range: Span }[] = []
  for (const clip of lane.clips) {
    if (removed.has(clip.id)) continue
    const count = lowerBound(main, (item) => item.end <= clip.start)
    const next = main[count]
    // Spanning clips (e.g. a full-length BGM) stay in place.
    if (clip.unlinked || !count || (next && clip.end > next.end + tolerance)) {
      fixed.push(clip)
      continue
    }
    const start = Math.max(0, clip.start - prefix[count])
    moves.push({ clip, range: { start, end: start + (clip.end - clip.start) } })
  }
  if (!moves.length) return
  fixed.sort((a, b) => a.start - b.start)
  const place = pullPlacement(moves.map((move) => move.range))
  const destinations = new Map([[1n, lane.id]])
  for (const { clip, range } of moves) {
    const obstacle = fixed[lowerBound(fixed, (item) => item.end <= range.start)]
    const slot = place(range, !!obstacle && obstacle.start < range.end)
    let trackId = destinations.get(slot)
    if (!trackId) {
      const track = makeTrack(lane.kind)
      ops.push({ type: 'addTrack', track })
      trackId = track.id
      destinations.set(slot, trackId)
    }
    ops.push(replace({ ...clip, trackId, ...range }))
  }
}

export function remove(p: Project, selected: string[], forceRipple?: boolean, forceMagnetic?: boolean): Op[] {
  const lockedIds = new Set(
    lanes(p.tracks)
      .filter((lane) => lane.locked)
      .flatMap((lane) => lane.clips.map((c) => c.id)),
  )
  const removedSet = new Set(selected.filter((id) => !lockedIds.has(id)))
  if (!removedSet.size && selected.length) throw Error('轨道已锁定')
  const magnetic = forceMagnetic ?? Boolean(p.settings.magnetic)
  const removedMain =
    magnetic && !p.tracks.main.locked
      ? sortedClips(p.tracks.main.clips).filter((c) => removedSet.has(c.id))
      : []
  for (const clip of attachedClips(p, removedMain)) removedSet.add(clip.id)
  const prefix = [0]
  for (const clip of removedMain) prefix.push(prefix[prefix.length - 1] + (clip.end - clip.start))
  const ops: Op[] = [...removedSet].map((id) => ({ type: 'remove', id }))
  const doRipple = forceRipple ?? p.settings.ripple
  if (doRipple || removedMain.length) {
    for (const lane of lanes(p.tracks)) {
      if (lane.locked) continue
      const isMain = lane.id === p.tracks.main.id
      if (!isMain && removedMain.length) {
        pullLane(lane, removedSet, removedMain, prefix, frame(p.fps), ops)
        continue
      }
      if (!doRipple && !isMain) continue
      let offset = 0
      for (const c of lane.clips) {
        if (removedSet.has(c.id)) offset += c.end - c.start
        else if (offset) ops.push(replace({ ...c, start: c.start - offset, end: c.end - offset }))
      }
    }
  }
  return ops
}

export function rippleRemove(p: Project, selected: string[]): Op[] {
  return remove(p, selected, true)
}

export function magneticRemove(p: Project, selected: string[]): Op[] {
  return remove(p, selected, true, true)
}

export function linkClips(p: Project, selected: string[]): Op[] {
  const ids = new Set(selected)
  const clips = allClips(p.tracks).filter((c) => ids.has(c.id))
  if (clips.length < 2) throw Error('请先选中至少两个片段以建立联动')
  const shared = uid()
  return clips.map((c) => replace({ ...c, linkId: shared }))
}

export function unlinkClips(p: Project, selected: string[]): Op[] {
  const ids = new Set(selected)
  const clips = allClips(p.tracks).filter((c) => ids.has(c.id) && c.linkId)
  if (!clips.length) return []
  const groupIds = new Set(clips.map((c) => c.linkId!))
  return allClips(p.tracks)
    .filter((c) => c.linkId && groupIds.has(c.linkId))
    .map((c) => {
      const next = { ...c }
      delete next.linkId
      return replace(next)
    })
}

/**
 * Slip edit: shifts source in/out window while keeping timeline start/end fixed.
 */
export function slipEdit(p: Project, clip: Clip, deltaTicks: number): Op[] {
  if (clip.kind !== 'video' && clip.kind !== 'audio') throw Error('仅视频或音频支持滑移编辑')
  if ('speedCurve' in clip && clip.speedCurve) throw Error('曲线变速片段暂不支持滑移编辑')
  const asset = required(assetById(p.assets).get(clip.assetId))
  const step = frame(p.fps)
  const snapped = Math.round(deltaTicks / step) * step
  if (!snapped) return []
  const span = clip.out - clip.in
  const nextIn = Math.max(0, Math.min(asset.durationTicks - span, clip.in + snapped))
  if (nextIn === clip.in) return []
  return [replace({ ...clip, in: nextIn, out: nextIn + span })]
}

/**
 * Roll edit: moves the shared edit boundary between two adjacent clips on the same track,
 * keeping overall timeline length unchanged.
 */
export function rollEdit(p: Project, left: Clip, right: Clip, deltaTicks: number): Op[] {
  if (left.trackId !== right.trackId || left.end !== right.start) throw Error('请选择同一轨道上紧密相邻的两个片段')
  const step = frame(p.fps)
  let shift = Math.round(deltaTicks / step) * step
  if (!shift) return []
  const leftSpd = 'speed' in left && left.speed ? left.speed : 1
  const rightSpd = 'speed' in right && right.speed ? right.speed : 1
  const minShift = Math.max(
    left.start + step - left.end,
    right.kind === 'video' || right.kind === 'audio' ? -Math.floor(right.in / rightSpd) : -Infinity,
  )
  const leftAsset = 'assetId' in left ? assetById(p.assets).get(left.assetId) : undefined
  const maxByLeftSource =
    (left.kind === 'video' || left.kind === 'audio') && leftAsset
      ? Math.floor((leftAsset.durationTicks - left.out) / leftSpd)
      : Infinity
  const maxShift = Math.min(right.end - step - right.start, maxByLeftSource)
  shift = Math.max(minShift, Math.min(maxShift, shift))
  shift = Math.round(shift / step) * step
  if (!shift) return []
  const nextLeft: Clip = {
    ...left,
    end: left.end + shift,
    out: left.out + (leftSpd === 1 ? shift : Math.round(shift * leftSpd)),
  }
  const nextRight: Clip = {
    ...right,
    start: right.start + shift,
    in: Math.max(0, right.in + (rightSpd === 1 ? shift : Math.round(shift * rightSpd))),
  }
  return [replace(trimClipKeys(nextLeft, left.start)), replace(trimClipKeys(nextRight, right.start))]
}

/**
 * Adds a full-frame adjustment layer (shape clip with adjustment: true) above main track.
 */
export function addAdjustmentLayer(p: Project, at: number, lengthTicks = 5 * SECOND): Op[] {
  const ops = insert(p, 'shape', at, { boundary: 0 }, lengthTicks)
  const last = ops.at(-1)
  if (last?.type === 'insert' && last.clip.kind === 'shape') {
    last.clip.adjustment = true
  }
  return ops
}

export function duplicate(p: Project, selected: string[]): Op[] {
  const ids = new Set(selected)
  const items = allClips(p.tracks).filter((c) => ids.has(c.id))
  if (!items.length) return []
  const offset = Math.max(...items.map((c) => c.end)) - Math.min(...items.map((c) => c.start))
  const linkMap = new Map<string, string>()
  const trackMap = new Map<string, string>()
  const ops: Op[] = []
  for (const lane of lanes(p.tracks)) {
    const copies = lane.clips.filter((c) => ids.has(c.id))
    if (!copies.length) continue
    editable(lane)
    let trackId = lane.id
    const ordered = sortedClips(lane.clips)
    const overlaps = copies.some((c) => {
      const obstacle = ordered[lowerBound(ordered, (other) => other.end <= c.start + offset)]
      return obstacle && obstacle.start < c.end + offset
    })
    if (overlaps) {
      const track = makeTrack(lane.kind)
      ops.push({ type: 'addTrack', track })
      trackId = track.id
    }
    trackMap.set(lane.id, trackId)
    for (const c of copies) {
      const cloned = structuredClone(c)
      if (cloned.linkId) {
        if (!linkMap.has(cloned.linkId)) linkMap.set(cloned.linkId, uid())
        cloned.linkId = linkMap.get(cloned.linkId)
      }
      ops.push({
        type: 'insert',
        clip: { ...cloned, trackId, id: uid(), start: cloned.start + offset, end: cloned.end + offset },
      })
    }
  }
  for (const op of ops) {
    if (op.type !== 'insert' || op.clip.kind !== 'text') continue
    const caption = op.clip.caption
    if (caption?.sourceTrackId) caption.sourceTrackId = trackMap.get(caption.sourceTrackId) ?? caption.sourceTrackId
  }
  return ops
}

function moveGroup(p: Project, movable: Clip[], ids: string[]) {
  const moving = new Set(ids)
  const links = new Map<string, Clip[]>()
  const attachments = new Map<string, Clip[]>()
  const main = p.tracks.main
  const hosts = p.settings.magnetic && !main.locked ? sortedClips(main.clips) : undefined
  const tolerance = frame(p.fps)
  const queue: Clip[] = []
  function add(map: Map<string, Clip[]>, id: string, clip: Clip) {
    const group = map.get(id) ?? []
    group.push(clip)
    map.set(id, group)
  }
  for (const clip of movable) {
    if (moving.has(clip.id)) queue.push(clip)
    if (clip.linkId) add(links, clip.linkId, clip)
    if (hosts && clip.trackId !== main.id) {
      const host = attachmentHost(hosts, clip, tolerance)
      if (host) add(attachments, host.id, clip)
    }
  }
  // Follow each link and attachment once, even when they form a cycle.
  function expand(map: Map<string, Clip[]>, id: string) {
    const children = map.get(id)
    if (!children) return
    map.delete(id)
    for (const child of children) {
      if (moving.has(child.id)) continue
      moving.add(child.id)
      queue.push(child)
    }
  }
  for (const clip of queue) {
    if (clip.linkId) expand(links, clip.linkId)
    expand(attachments, clip.id)
  }
  return movable.filter((clip) => moving.has(clip.id))
}

type Anchor = { at: number; order: number }

function snapAnchors(p: Project, excluded?: Set<string>) {
  const points = new Set([0])
  for (const bookmark of p.bookmarks) points.add(bookmark.at)
  for (const lane of lanes(p.tracks)) {
    for (const clip of lane.clips) {
      if (excluded?.has(clip.id)) continue
      points.add(clip.start)
      points.add(clip.end)
    }
  }
  // Reserve priority 1 for the live cursor. Duplicate times retain their earliest source.
  return Array.from(points, (at, i) => ({ at, order: i ? i + 1 : 0 })).sort((a, b) => a.at - b.at)
}

function closestAnchor(anchors: Anchor[], cursor: number, minimum: number, gap: (at: number) => number) {
  const i = lowerBound(anchors, (point) => point.at < minimum || gap(point.at) < 0)
  let best: Anchor | undefined
  let distance = Infinity
  for (const point of [anchors[i - 1], anchors[i], { at: cursor, order: 1 }]) {
    if (!point || point.at < minimum) continue
    const d = Math.abs(gap(point.at))
    if (!best || d < distance || (d === distance && point.order < best.order)) {
      best = point
      distance = d
    }
  }
  return best
}

const dropAnchors = derived((p: Project) => snapAnchors(p))

export function snapDrop(p: Project, at: number, span: number, cursor: number, tolerance: number) {
  const anchors = dropAnchors(p)
  let snapped: Anchor | undefined
  let start = at
  let distance = tolerance
  // Drop prioritizes anchor order before edge order, unlike dragging an existing clip.
  for (const offset of span ? [0, span] : [0]) {
    const point = closestAnchor(anchors, cursor, offset, (tick) => tick - offset - at)
    if (!point) continue
    const candidate = point.at - offset
    const d = Math.abs(at - candidate)
    if (d < distance || (d === distance && snapped && point.order < snapped.order)) {
      snapped = point
      start = candidate
      distance = d
    }
  }
  return { start, snapped: snapped?.at }
}

type DragEdge = 'move' | 'start' | 'end'

export function drag(
  p: Project,
  ids: string[],
  primary: Clip,
  edge: DragEdge,
  delta: number,
  tolerance: number,
  cursor: number,
  target?: string,
  onSnap?: (at: number) => void,
  disableSnap = false,
): Clip[] {
  const session = prepareDragSession(p, ids, primary, edge, cursor, disableSnap)
  return session(delta, tolerance, target, onSnap, disableSnap)
}

export function prepareDragSession(
  p: Project, ids: string[], primary: Clip, edge: DragEdge, cursor: number, deferSnap = false,
) {
  const tracks = lanes(p.tracks)
  const locked = new Set(tracks.filter((lane) => lane.locked).map((lane) => lane.id))
  if (locked.has(primary.trackId)) return () => []
  const group = edge === 'move'
    ? moveGroup(p, tracks.filter((lane) => !lane.locked).flatMap((lane) => lane.clips), ids)
    : [primary]
  const minShift = edge === 'move' ? -group.reduce((min, c) => Math.min(min, c.start), Infinity) : -Infinity
  const points = edge === 'move' ? [primary.start, primary.end] : [primary[edge]]
  const buildAnchors = () => snapAnchors(p, new Set([primary.id, ...group.map((clip) => clip.id)]))
  let anchors = p.settings.snapping && !deferSnap ? buildAnchors() : undefined
  const step = frame(p.fps)
  return (delta: number, tolerance: number, target?: string, onSnap?: (at: number) => void, disableSnap = false): Clip[] => {
    if (edge === 'move' && group.length === 1 && target && locked.has(target)) return []
    let shift = delta
    let distance = tolerance
    let snapped: number | undefined
    if (p.settings.snapping && !disableSnap) {
      anchors ??= buildAnchors()
      for (const point of points) {
        const value = point + delta
        const anchor = closestAnchor(anchors, cursor, point + minShift, (at) => at - value)
        if (!anchor) continue
        const gap = anchor.at - value
        if (Math.abs(gap) < distance) {
          distance = Math.abs(gap)
          shift = delta + gap
          snapped = anchor.at
        }
      }
    }
    shift = Math.round(shift / step) * step
    if (snapped !== undefined) onSnap?.(snapped)
    if (edge !== 'move') return trimEdge(p, primary, edge, step, shift)
    shift = Math.max(shift, minShift)
    return group.map((c) => ({
      ...c,
      start: c.start + shift,
      end: c.end + shift,
      trackId: group.length === 1 && target ? target : c.trackId,
    }))
  }
}

function trimEdge(p: Project, c: Clip, edge: 'start' | 'end', step: number, shift: number): Clip[] {
  if ('speedCurve' in c && c.speedCurve) {
    const at = edge === 'start' ? Math.min(c.end - step, c.start + shift) : Math.max(c.start + step, c.end + shift)
    const [trimmed] = cut(c, at, edge === 'start' ? 'left' : 'right')
    return trimmed?.type === 'replace' ? [trimmed.clip] : [c]
  }
  const spd = 'speed' in c && c.speed ? c.speed : 1
  if ((c.kind === 'video' || c.kind === 'audio') && c.reversed) {
    const total = required(assetById(p.assets).get(c.assetId)).durationTicks
    if (edge === 'start') {
      shift = Math.max(-c.start, -Math.floor((total - c.out) / spd), Math.min(shift, c.end - c.start - step))
      return [trimClipKeys({ ...c, start: c.start + shift, out: c.out - Math.round(shift * spd) }, c.start)]
    }
    shift = Math.min(Math.floor(c.in / spd), Math.max(shift, c.start + step - c.end))
    return [trimClipKeys({ ...c, end: c.end + shift, in: c.in - Math.round(shift * spd) }, c.start)]
  }
  if (edge === 'start') {
    const minBySource = -Math.floor(c.in / spd)
    shift = Math.max(-c.start, minBySource, Math.min(shift, c.end - c.start - step))
    const sourceShift = spd === 1 ? shift : Math.round(shift * spd)
    return [trimClipKeys({ ...c, start: c.start + shift, in: Math.max(0, c.in + sourceShift) }, c.start)]
  }
  const sourceLimit =
    c.kind === 'video' || c.kind === 'audio'
      ? required(assetById(p.assets).get(c.assetId)).durationTicks - c.out
      : c.kind === 'text' && c.effect
        ? SECOND * 60 - c.out
        : Infinity
  const limit = Number.isFinite(sourceLimit) ? Math.floor(sourceLimit / spd) : Infinity
  shift = Math.min(Math.floor(limit / step) * step, Math.max(shift, c.start + step - c.end))
  const sourceShift = spd === 1 ? shift : Math.round(shift * spd)
  return [trimClipKeys({ ...c, end: c.end + shift, out: c.out + sourceShift }, c.start)]
}
