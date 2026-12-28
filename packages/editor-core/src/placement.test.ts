import { expect, test } from 'vitest'
import { SECOND, allClips, migrateProject, type MediaAsset } from '@lumia/core-schema'
import {
  createProject,
  dropAssets,
  insert,
  apply,
  dropClip,
  patch,
  History,
  drag,
  linkClips,
  makeTrack,
  magneticRemove,
  remove,
  replace,
  timelineRows,
  uid,
} from './index'

function asset(kind: MediaAsset['kind']): MediaAsset {
  return {
    id: uid(),
    kind,
    sourcePath: 'test',
    name: kind,
    hash: '0'.repeat(64),
    durationTicks: SECOND,
    hasAudio: kind === 'audio',
  }
}
const video = asset('video'),
  image = asset('image'),
  audio = asset('audio')
const p = { ...createProject(), assets: [video, image, audio] }
const full = apply(p, patch(p, '批量拖入', dropAssets(p, [image, video, audio], 0, { boundary: 1 })))

test('mixed image and video share one lane and audio starts below at the same timestamp', () => {
  expect(timelineRows(full.tracks)).toHaveLength(2)
  expect(full.tracks.main.clips.map((c) => [c.kind, c.start])).toEqual([
    ['image', 0],
    ['video', SECOND],
  ])
  expect(full.tracks.audio[0].clips[0].start).toBe(0)
  expect(full.tracks.overlay).toHaveLength(0)
})
test('drop on a collision creates a new lane and undo removes it atomically', () => {
  const h = new History(full)
  const next = h.commit(patch(full, '碰撞', insert(full, image, 0, { trackId: full.tracks.main.id })))
  expect(next.tracks.overlay).toHaveLength(1)
  expect(next.tracks.main).toEqual(full.tracks.main)
  expect(h.undo().tracks).toEqual(full.tracks)
  expect(h.redo().tracks).toEqual(next.tracks)
})
test('blank space and boundaries create tracks in visual order and release empty ones', () => {
  const first = apply(full, patch(full, '新建', insert(full, video, 0, { boundary: 0 })))
  const second = apply(first, patch(first, '插入', insert(first, image, 0, { boundary: 1 })))
  expect(timelineRows(second.tracks).map((l) => l.clips[0].kind)).toEqual([
    'video',
    'image',
    'image',
    'audio',
  ])
  const item = second.tracks.overlay[0].clips[0]
  const moved = apply(
    second,
    patch(
      second,
      '移动',
      dropClip(second, { ...item, start: SECOND * 2, end: SECOND * 3 }, { trackId: full.tracks.main.id }),
    ),
  )
  expect(moved.tracks.overlay).toHaveLength(1)
  expect(moved.tracks.main.clips[2].id).toBe(item.id)
  const empty = apply(
    moved,
    patch(
      moved,
      '删除',
      remove(
        moved,
        allClips(moved.tracks).map((c) => c.id),
      ),
    ),
  )
  expect(timelineRows(empty.tracks)).toHaveLength(1)
})
test('empty track removal rejects main, populated, locked and stale targets', () => {
  const locked = { ...makeTrack('text'), keepEmpty: true, locked: true }
  const project = apply(full, patch(full, '新建轨道', [{ type: 'addTrack', track: locked }]))
  const erase = (id: string) => apply(project, patch(project, '删除空轨道', [{ type: 'removeEmptyTrack', id }]))
  expect(() => erase(project.tracks.main.id)).toThrow(/主轨道/)
  expect(() => erase(project.tracks.audio[0].id)).toThrow(/空轨道/)
  expect(() => erase(locked.id)).toThrow(/锁定/)
  expect(() => erase(uid())).toThrow(/不存在/)
})
test('locked target cannot be overwritten, empty space starts a separate lane', () => {
  const locked = apply(
    full,
    patch(full, '锁定', [{ type: 'track', id: full.tracks.main.id, field: 'locked', value: true }]),
  )
  expect(() => insert(locked, image, 0, { trackId: full.tracks.main.id })).toThrow(/锁定/)
  expect(insert(locked, image, 0, { boundary: 0 })[0].type).toBe('addTrack')
})
test('drag rejects a locked destination even when only one selected clip is movable', () => {
  const locked = { ...makeTrack('video'), locked: true }
  const project = apply(full, patch(full, '锁轨', [
    { type: 'addTrack', track: locked },
    { type: 'track', id: full.tracks.audio[0].id, field: 'locked', value: true },
  ]))
  const clip = project.tracks.main.clips[0]
  const ids = [clip.id, project.tracks.audio[0].clips[0].id]
  expect(drag(project, ids, clip, 'move', 2 * SECOND, 0, 0, locked.id)).toEqual([])
  expect(drag(project, ids, clip, 'move', 2 * SECOND, 0, 0)).toEqual([
    { ...clip, start: 2 * SECOND, end: 3 * SECOND },
  ])
})
test('multi-selection does not report a snap beyond the earliest clip position', () => {
  const [left, right] = full.tracks.main.clips
  const snaps: number[] = []
  const moved = drag(full, [left.id, right.id], right, 'move', -SECOND, 1000, 0, undefined, (at) => snaps.push(at))
  expect(moved).toEqual([left, right])
  expect(snaps).toEqual([])
})
test('moving linked audio carries the main clip, its magnetic attachments and their linked clips once', () => {
  const [picture, second] = full.tracks.main.clips
  const sound = full.tracks.audio[0].clips[0]
  const withText = apply(full, patch(full, '字幕', [
    { type: 'settings', settings: { ...full.settings, magnetic: true } },
    ...insert(full, 'text', 0, undefined, SECOND),
  ]))
  const text = withText.tracks.overlay[0].clips[0]
  const linked = apply(withText, patch(withText, '联动', [
    ...linkClips(withText, [picture.id, sound.id]),
    ...linkClips(withText, [text.id, second.id]),
  ]))
  const primary = linked.tracks.audio[0].clips[0]
  const moved = drag(linked, [sound.id], primary, 'move', SECOND, 0, 0)
  const after = apply(linked, patch(linked, '移动', moved.map(replace)))
  expect(allClips(after.tracks)).toEqual(
    allClips(linked.tracks).map((c) => ({ ...c, start: c.start + SECOND, end: c.end + SECOND })),
  )

  const locked = apply(linked, patch(linked, '锁定字幕', [
    { type: 'track', id: text.trackId, field: 'locked', value: true },
  ]))
  const partial = drag(locked, [sound.id, text.id], primary, 'move', 2 * SECOND, 0, 0)
  expect(partial.map((c) => c.id)).toEqual([picture.id, sound.id])
})
test('disjoint magnetic deletions keep overlapping displaced clips on separate tracks', () => {
  let project = apply(full, patch(full, '第三段', insert(full, video, 2 * SECOND)))
  for (const start of [0, 1.5, 3]) {
    project = apply(project, patch(project, '字幕', insert(project, 'text', start * SECOND, undefined, 1.5 * SECOND)))
  }
  const [first, , third] = project.tracks.main.clips
  const after = apply(project, patch(project, '磁吸删除', magneticRemove(project, [first.id, third.id])))
  const starts = after.tracks.overlay.flatMap((t) => t.clips.map((c) => c.start))
  expect(starts.sort((a, b) => a - b)).toEqual([0, SECOND / 2, SECOND])
})
test('v1 image and audio tracks keep clip identity across all scenes', () => {
  const old = {
    ...full,
    schemaVersion: 1,
    tracks: {
      ...full.tracks,
      main: { ...full.tracks.main, clips: [] },
      overlay: [
        {
          ...full.tracks.main,
          kind: 'image',
          id: 'imgTrack',
          clips: [{ ...full.tracks.main.clips[0], trackId: 'imgTrack' }],
        },
      ],
    },
  }
  const migrated = migrateProject(old)
  expect(migrated.tracks.overlay[0].kind).toEqual('video')
  expect(migrated.tracks.overlay[0].clips).toEqual(old.tracks.overlay[0].clips)
  expect(migrated.tracks.audio).toEqual(old.tracks.audio)
  expect(migrated.schemaVersion).toBe(9)
  expect(migrateProject({ ...migrated, schemaVersion: 8 }).tracks).toEqual(migrated.tracks)
  expect(migrateProject({ ...migrated, schemaVersion: 7 }).tracks).toEqual(migrated.tracks)
  expect(migrateProject({ ...migrated, schemaVersion: 6 }).tracks).toEqual(migrated.tracks)
  expect(migrateProject({ ...migrated, schemaVersion: 5 }).tracks).toEqual(migrated.tracks)
  expect(migrateProject({...migrated,schemaVersion:4}).tracks).toEqual(migrated.tracks)
  expect(migrateProject({...migrated,schemaVersion:3}).tracks).toEqual(migrated.tracks)
  expect(migrateProject({...migrated,schemaVersion:2}).transcripts).toEqual([])
})
