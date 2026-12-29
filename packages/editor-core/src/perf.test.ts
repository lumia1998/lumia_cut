import { produce } from 'immer'
import { expect, test } from 'vitest'
import {
  SECOND, duration, frame, initialTransform, type Clip, type EffectClip, type TimelineOperation, type Track,
} from '@lumia/core-schema'
import {
  History, apply, assetById, attachedClips, clipById, clipsInRange, createProject, drag, dropPosition,
  freezeProject, magneticRemove, makeTrack, patch, pictureEffects, prepareDragSession, replace, rippleRemove,
  snapDrop, sortedClips, timelineDuration, uid,
} from './index'

function projectWithClips(count: number) {
  const p = createProject()
  const asset = {
    id: uid(), name: 'video', sourcePath: 'a.mp4', kind: 'video' as const, durationTicks: 10 * SECOND,
    width: 1920, height: 1080, hasAudio: true, hash: 'a'.repeat(64),
  }
  p.assets.push(asset)
  for (let i = 0; i < count; i++) {
    p.tracks.main.clips.push({
      id: uid(), trackId: p.tracks.main.id, kind: 'video', assetId: asset.id, transform: { ...initialTransform },
      in: 0, out: SECOND, start: i * SECOND, end: (i + 1) * SECOND,
    })
  }
  return p
}

test('indexes follow immutable references, never a mutable input or an Immer draft', () => {
  const p = projectWithClips(3)
  const clips = p.tracks.main.clips
  expect(timelineDuration(p.tracks)).toBe(3 * SECOND)
  const last = clips.pop()!
  expect(timelineDuration(p.tracks)).toBe(2 * SECOND)
  clips.reverse()
  freezeProject(p)
  expect(clipById(p.tracks)).toBe(clipById(p.tracks))
  expect(assetById(p.assets)).toBe(assetById(p.assets))
  expect(sortedClips(clips)).toBe(sortedClips(clips))
  const next = produce(p, (draft) => {
    expect(clipById(draft.tracks).has(last.id)).toBe(false)
    expect(timelineDuration(draft.tracks)).toBe(2 * SECOND)
    expect(assetById(draft.assets).size).toBe(1)
    draft.tracks.main.clips.push(last)
    draft.assets.push({ ...p.assets[0], id: uid() })
    expect(assetById(draft.assets).size).toBe(2)
    expect(clipById(draft.tracks).has(last.id)).toBe(true)
    expect(timelineDuration(draft.tracks)).toBe(3 * SECOND)
  })
  expect(timelineDuration(next.tracks)).toBe(duration(next.tracks))
  expect(clipById(p.tracks).has(last.id)).toBe(false)
})

test('range queries preserve raw lane order, open edges, fractional pixels and moving-clip exclusions', () => {
  const p = projectWithClips(8)
  const { main } = p.tracks
  main.clips.reverse()
  freezeProject(p)
  const pixel = (tick: number) => (tick / SECOND) * 71.3
  for (const [from, to] of [[0, 1], [1, 4], [2, 2], [1.5, 4.2], [8, 9], [-3, 0]]) {
    const expected = main.clips.filter((c) => pixel(c.end) > pixel(from * SECOND) && pixel(c.start) < pixel(to * SECOND))
    expect(clipsInRange(main.clips, pixel(from * SECOND), pixel(to * SECOND), pixel)).toEqual(expected)
  }
  const spot = { trackId: main.id }
  const moving = main.clips.at(-1)!.id
  expect(dropPosition(p, 'video', 0, SECOND, spot, moving).lane).toBe(main)
  expect(dropPosition(p, 'video', 0, SECOND + 1, spot, moving).lane).toBeUndefined()
})

test('picture effects use only visible tracks above the picture and preserve effect order', () => {
  const p = projectWithClips(1)
  function effects() {
    const lane = makeTrack('effect')
    lane.clips = [3, 2, 1, 0].map((i): EffectClip => ({
      id: uid(), trackId: lane.id, kind: 'effect', transform: { ...initialTransform },
      start: i * SECOND, end: (i + 1) * SECOND, in: 0, out: SECOND,
      fx: { type: 'bloom', intensity: 0.65, speed: 1, fade: 0 },
    }))
    return lane
  }
  const video = makeTrack('video')
  const clip = p.tracks.main.clips[0]
  if (clip.kind !== 'video') throw Error('video fixture')
  const picture = { ...clip, id: uid(), trackId: video.id, start: SECOND, end: 3 * SECOND, out: 2 * SECOND }
  video.clips.push(picture)
  const above = effects()
  const hidden = { ...effects(), hidden: true }
  p.tracks.overlay.push(effects(), video, hidden, above)
  freezeProject(p)
  expect(pictureEffects(p, picture)).toEqual(above.clips.slice(1, 3))
  const next = produce(p, (draft) => {
    expect(pictureEffects(draft, picture)).toHaveLength(2)
    draft.tracks.overlay[2].hidden = false
    expect(pictureEffects(draft, picture)).toHaveLength(4)
  })
  expect(pictureEffects(next, picture)).toEqual([...hidden.clips.slice(1, 3), ...above.clips.slice(1, 3)])
})

test('mixed clip batches match sequential execution across tracks, repeated IDs and scene switches', () => {
  const p = projectWithClips(4)
  const [a, b, c, d] = p.tracks.main.clips
  const overlay = makeTrack('video')
  const added = { ...c, id: uid() }
  const sceneId = uid()
  const ops: TimelineOperation[] = [
    { type: 'addTrack', track: overlay },
    replace({ ...a, trackId: overlay.id }), { type: 'remove', id: c.id }, { type: 'insert', clip: added },
    replace({ ...b, trackId: overlay.id }),
    { type: 'newScene', name: 'scene', id: sceneId }, { type: 'switchScene', id: p.sceneId },
    { type: 'remove', id: d.id }, { type: 'insert', clip: d }, replace({ ...d, trackId: overlay.id }),
  ]
  // A rename is a barrier between clip operations and leaves the project name intact.
  const sequential = ops.flatMap((op) => [op, { type: 'rename' as const, name: p.name }])
  const result = apply(p, patch(p, 'batch', ops))
  const reference = apply(p, patch(p, 'sequential', sequential))
  expect(result.tracks).toEqual(reference.tracks)
  expect(result.otherScenes.map((scene) => scene.id)).toEqual([sceneId])
  expect(result.tracks.overlay[0].clips.map((clip) => clip.id)).toEqual([a.id, b.id, d.id])
})

test('a failed batch reports the first operation error and leaves history untouched', () => {
  const p = projectWithClips(2)
  const locked = makeTrack('video')
  locked.locked = true
  p.tracks.overlay.push(locked)
  const history = new History(p)
  const move = replace({ ...p.tracks.main.clips[0], trackId: locked.id })
  const missing = { type: 'remove' as const, id: 'missing' }
  expect(() => history.commit(patch(p, 'locked', [move, missing]))).toThrow('轨道已锁定')
  expect(() => history.commit(patch(p, 'missing', [missing, move]))).toThrow('目标不存在')
  expect(history.current).toBe(p)
  expect(history.canUndo).toBe(false)
})

test('ripple deletion compacts 1200 clips in one undoable edit', () => {
  const p = freezeProject(projectWithClips(1200))
  const history = new History(p)
  const removed = p.tracks.main.clips.filter((_, i) => i % 2 === 0).map((c) => c.id)
  const next = history.commit(patch(p, 'ripple', rippleRemove(p, removed)))
  expect(next.tracks.main.clips).toHaveLength(600)
  expect(next.tracks.main.clips.every((clip, i) => clip.start === i * SECOND && clip.id === p.tracks.main.clips[2 * i + 1].id)).toBe(true)
  expect(history.undo().tracks).toBe(p.tracks)
  expect(history.redo().tracks).toBe(next.tracks)
})

test('magnetic closure follows links and attachments but respects locked and unlinked spans', () => {
  const p = projectWithClips(4)
  p.settings.magnetic = true
  const [a, b, c, d] = p.tracks.main.clips
  const overlay = makeTrack('video')
  const locked = makeTrack('video')
  locked.locked = true
  p.tracks.overlay.push(overlay, locked)
  const copy = (clip: Clip, lane: Track) => ({ ...clip, id: uid(), trackId: lane.id })
  const child = copy(a, overlay)
  const fixed = { ...copy(b, overlay), unlinked: true }
  const linked = copy(c, overlay)
  const follower = copy(d, overlay)
  overlay.clips.push(child, fixed, linked, follower)
  locked.clips.push(copy(a, locked))
  child.linkId = c.linkId = uid()
  linked.linkId = d.linkId = uid()
  freezeProject(p)
  expect(attachedClips(p, [a, b])).toEqual([child])
  const group = drag(p, [a.id], a, 'move', SECOND, 0, 0)
  expect(group.map((clip) => clip.id)).toEqual([a, c, d, child, linked, follower].map((clip) => clip.id))
  const result = apply(p, patch(p, 'magnetic', magneticRemove(p, [a.id])))
  const byId = clipById(result.tracks)
  expect(byId.has(child.id)).toBe(false)
  expect(byId.get(fixed.id)).toEqual(fixed)
  expect(byId.get(linked.id)?.trackId).not.toBe(overlay.id)
  expect(byId.get(follower.id)?.trackId).toBe(overlay.id)
  expect(byId.get(follower.id)?.start).toBe(2 * SECOND)
})

test('magnetic pulls preserve first-fit order across more than 32 overlapping destinations on an unsorted lane', () => {
  const p = projectWithClips(84)
  const step = frame(p.fps)
  const main = p.tracks.main.clips
  const lane = makeTrack('video')
  p.tracks.overlay.push(lane)
  for (const [i, clip] of main.entries()) {
    clip.start += i * step
    clip.end += i * step
  }
  const fixed = { ...main[0], trackId: lane.id, id: uid(), unlinked: true }
  const pulls = main.slice(0, -1).map((clip, i) => ({
    clip: { ...clip, trackId: lane.id, id: uid(), start: clip.end, end: clip.end + SECOND },
    start: i * step, end: i * step + SECOND,
  }))
  const order = [...pulls.filter((_, i) => i % 2), ...pulls.filter((_, i) => !(i % 2))]
  lane.clips = [fixed, ...order.map(({ clip }) => clip)]
  freezeProject(p)
  const ops = magneticRemove(p, main.map((clip) => clip.id))
  const destinations = [lane.id, ...ops.flatMap((op) => op.type === 'addTrack' ? [op.track.id] : [])]
  const next = apply(p, patch(p, 'pull', ops))
  const byId = clipById(next.tracks)
  const occupied: { start: number; end: number }[][] = [[fixed]]
  for (const { clip, start, end } of order) {
    let slot = occupied.findIndex((ranges) => ranges.every((r) => r.end <= start || r.start >= end))
    if (slot < 0) slot = occupied.push([]) - 1
    occupied[slot].push({ start, end })
    expect(byId.get(clip.id)).toMatchObject({ trackId: destinations[slot], start, end })
  }
  expect(destinations).toHaveLength(occupied.length)
  expect(destinations.length).toBeGreaterThan(32)
})

test('drag and drop preserve distinct tie orders, strict tolerance, snap bypass and minimum group shift', () => {
  const p = projectWithClips(2)
  const [left, primary] = p.tracks.main.clips
  const step = frame(p.fps)
  const target = 4 * SECOND
  const cursor = target + SECOND + step
  p.bookmarks.push({ id: uid(), at: target - step, color: 'blue', note: '' })
  freezeProject(p)
  const session = prepareDragSession(p, [primary.id], primary, 'move', cursor, true)
  const delta = target - primary.start
  const snaps: number[] = []
  const snap = (at: number) => snaps.push(at)
  expect(session(delta, step * 2, undefined, snap, true)[0].start).toBe(target)
  expect(session(delta, step, undefined, snap)[0].start).toBe(target)
  expect(snaps).toEqual([])
  expect(session(delta, step * 2, undefined, snap)[0].start).toBe(target - step)
  expect(snaps).toEqual([target - step])
  expect(snapDrop(p, target, SECOND, cursor, step * 2)).toEqual({ start: target + step, snapped: cursor })
  expect(snapDrop(p, target, SECOND, cursor, step)).toEqual({ start: target, snapped: undefined })
  const move = prepareDragSession(p, [left.id, primary.id], primary, 'move', SECOND - step)
  expect(move(-step, step * 2, undefined, snap)[0].start).toBe(0)
  expect(snaps).toEqual([target - step])
})
