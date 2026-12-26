import { produce } from 'immer'
export * from './assistant'
export * from './motion'
import {
  SECOND,
  allClips,
  frame,
  initialTransform,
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
  type TimelineOperation as Op,
  type Track,
} from '@lumia/core-schema'

export const uid = () => crypto.randomUUID()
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
    case 'track': {
      const lane = required(list.find((t) => t.id === op.id))
      lane[op.field] = op.value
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
    case 'removeAsset': {
      required(p.assets.find((a) => a.id === op.id))
      p.assets = p.assets.filter((a) => a.id !== op.id)
      p.transcripts = p.transcripts.filter((t) => t.assetId !== op.id)
      const stripTrack = (t: Track) => {
        t.clips = t.clips.filter((c) => !('assetId' in c && c.assetId === op.id))
      }
      lanes(p.tracks).forEach(stripTrack)
      for (const s of p.otherScenes) {
        lanes(s.tracks).forEach(stripTrack)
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

export function apply(p: Project, input: PatchProposal): Project {
  const change = proposal.parse(input)
  if (change.baseRevision !== p.revision) throw new Error('版本冲突，请重新生成修改')
  const updated = produce(p, (draft) => {
    change.operations.forEach((op) => execute(draft, op))
    if (change.operations.some((op) => op.type === 'remove' || op.type === 'replace')) {
      draft.tracks.audio = draft.tracks.audio.filter((t) => t.clips.length || t.locked)
      draft.tracks.overlay = draft.tracks.overlay.filter((t) => t.clips.length || t.locked)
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
  const fits = (lane: Track) =>
    lane.kind === type &&
    !lane.locked &&
    lane.clips.every((c) => c.id === movingId || c.end <= start || c.start >= end)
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
  const defaultRow = type === 'text' ? 0 : rows.filter((t) => t.kind === 'text').length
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
  source: MediaAsset | 'text' | 'shape',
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
  if (source === 'text') {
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
  const span = Math.max(step, snapFrame(Math.round((c.out - c.in) / clamped), p.fps))
  const updated: Clip = {
    ...c,
    end: c.start + span,
    speed: clamped === 1 ? undefined : clamped,
    reversed: reversed ?? c.reversed,
  }
  return dropClip(p, updated, { trackId: c.trackId })
}

export type SubtitleStylePatch = Partial<
  Pick<
    Extract<Clip, { kind: 'text' }>,
    | 'fontFamily'
    | 'fontSize'
    | 'bold'
    | 'color'
    | 'hexColor'
    | 'strokeColor'
    | 'strokeWidth'
    | 'shadowColor'
    | 'shadowBlur'
    | 'backgroundColor'
    | 'align'
  >
>

export function batchSubtitleStyle(p: Project, style: SubtitleStylePatch, captionsOnly = true): Op[] {
  const texts = allClips(p.tracks).filter(
    (c): c is Extract<Clip, { kind: 'text' }> => c.kind === 'text' && (!captionsOnly || !!c.caption),
  )
  return texts.map((clip) => replace({ ...clip, ...style }))
}

export function cut(c: Clip, at: number, side: 'left' | 'right' | 'split'): Op[] {
  if (at <= c.start || at >= c.end) return []
  const spd = 'speed' in c && c.speed ? c.speed : 1
  const point =
    spd === 1
      ? c.in + at - c.start
      : Math.max(c.in + 1, Math.min(c.out - 1, c.in + Math.round((at - c.start) * spd)))
  const left = { ...c, out: point, end: at }
  if (left.kind === 'text' && left.effect) {
    left.effect = { ...left.effect, sourceDuration: Math.max(left.effect.sourceDuration ?? 0, c.out) }
  }
  const right = { ...c, in: point, start: at }
  if (side === 'left') return [replace(right)]
  if (side === 'right') return [replace(left)]
  return [replace(left), { type: 'insert', clip: { ...right, id: uid() } }]
}

export function remove(p: Project, selected: string[]): Op[] {
  const ops: Op[] = selected.map((id) => ({ type: 'remove', id }))
  if (p.settings.ripple) {
    for (const lane of lanes(p.tracks)) {
      let offset = 0
      for (const c of lane.clips) {
        if (selected.includes(c.id)) offset += c.end - c.start
        else if (offset) ops.push(replace({ ...c, start: c.start - offset, end: c.end - offset }))
      }
    }
  }
  return ops
}

export function duplicate(p: Project, selected: string[]): Op[] {
  const items = allClips(p.tracks).filter((c) => selected.includes(c.id))
  const offset = Math.max(...items.map((c) => c.end)) - Math.min(...items.map((c) => c.start))
  const ops: Op[] = []
  for (const lane of lanes(p.tracks)) {
    const copies = items.filter((c) => c.trackId === lane.id)
    if (!copies.length) continue
    editable(lane)
    let trackId = lane.id
    if (copies.some((c) => lane.clips.some((o) => o.start < c.end + offset && o.end > c.start + offset))) {
      const track = makeTrack(lane.kind)
      ops.push({ type: 'addTrack', track })
      trackId = track.id
    }
    for (const c of copies) {
      ops.push({
        type: 'insert',
        clip: { ...c, trackId, id: uid(), start: c.start + offset, end: c.end + offset },
      })
    }
  }
  return ops
}

export function drag(
  p: Project,
  ids: string[],
  primary: Clip,
  edge: 'move' | 'start' | 'end',
  delta: number,
  tolerance: number,
  cursor: number,
  target?: string,
): Clip[] {
  const items = allClips(p.tracks)
  const group = edge === 'move' ? items.filter((c) => ids.includes(c.id)) : [primary]
  const anchors = [
    0,
    cursor,
    ...p.bookmarks.map((b) => b.at),
    ...items.filter((c) => !group.includes(c) && c.id !== primary.id).flatMap((c) => [c.start, c.end]),
  ]
  let shift = delta
  let distance = tolerance
  if (p.settings.snapping) {
    for (const point of edge === 'move' ? [primary.start, primary.end] : [primary[edge]]) {
      for (const anchor of anchors) {
        const gap = anchor - (point + delta)
        if (Math.abs(gap) < distance) {
          distance = Math.abs(gap)
          shift = delta + gap
        }
      }
    }
  }
  const step = frame(p.fps)
  shift = Math.round(shift / step) * step
  if (edge === 'move') {
    shift = Math.max(shift, -Math.min(...group.map((c) => c.start)))
    return group.map((c) => ({
      ...c,
      start: c.start + shift,
      end: c.end + shift,
      trackId: group.length === 1 && target ? target : c.trackId,
    }))
  }
  const c = primary
  const spd = 'speed' in c && c.speed ? c.speed : 1
  if (edge === 'start') {
    const minBySource = -Math.floor(c.in / spd)
    shift = Math.max(-c.start, minBySource, Math.min(shift, c.end - c.start - step))
    const sourceShift = spd === 1 ? shift : Math.round(shift * spd)
    return [{ ...c, start: c.start + shift, in: Math.max(0, c.in + sourceShift) }]
  }
  const sourceLimit =
    c.kind === 'video' || c.kind === 'audio'
      ? required(p.assets.find((a) => a.id === c.assetId)).durationTicks - c.out
      : c.kind === 'text' && c.effect
        ? SECOND * 60 - c.out
        : Infinity
  const limit = Number.isFinite(sourceLimit) ? Math.floor(sourceLimit / spd) : Infinity
  shift = Math.min(Math.floor(limit / step) * step, Math.max(shift, c.start + step - c.end))
  const sourceShift = spd === 1 ? shift : Math.round(shift * spd)
  return [{ ...c, end: c.end + shift, out: c.out + sourceShift }]
}
