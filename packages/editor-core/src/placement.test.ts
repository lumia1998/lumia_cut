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
  makeTrack,
  remove,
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
