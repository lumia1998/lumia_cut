import { expect, test } from 'vitest'
import { allClips, migrateProject, SECOND } from '@lumia/core-schema'
import { createProject, apply, patch, insert, replace, History, cut, duplicate, remove, drag, uid, magneticRemove, setClipUnlinked } from './index'

const initial = createProject()
const start = apply(initial, patch(initial, '文字', insert(initial, 'text', 0)))
const first = allClips(start.tracks)[0]

test('conflicts and invalid batches roll back completely', () => {
  const history = new History(start)
  expect(() => history.commit(patch(initial, '旧版本', insert(initial, 'shape', 0)))).toThrow(/冲突/)
  expect(() =>
    history.commit(
      patch(start, '无效', [
        { type: 'rename', name: '改名' },
        { type: 'remove', id: 'absent' },
      ]),
    ),
  ).toThrow()
  expect(history.current).toEqual(start)
  expect(history.canUndo).toBe(false)
  for (const clip of [
    first,
    { ...first, id: uid() },
    { ...first, trackId: 'absent' },
    { ...first, out: 0 },
  ]) {
    expect(() => apply(start, patch(start, '检查', [{ type: 'insert', clip }]))).toThrow()
  }
})
test('split, duplicate, ripple, undo and redo maintain ranges', () => {
  const h = new History(start)
  h.commit(patch(start, '切', cut(first, SECOND, 'split')))
  const second = allClips(h.current.tracks)[1]
  expect(second.in).toBe(SECOND)
  h.commit(patch(h.current, '复制', duplicate(h.current, [second.id])))
  h.commit(patch(h.current, '涟漪', [{ type: 'settings', settings: { ...start.settings, ripple: true } }]))
  h.commit(patch(h.current, '删除', remove(h.current, [first.id])))
  expect(allClips(h.current.tracks).map((c) => c.start)).toEqual([0, SECOND * 2])
  const rev = h.current.revision
  expect(allClips(h.undo().tracks)).toHaveLength(3)
  expect(h.redo().revision).toBe(rev + 2)
})
test('snap, trim, track locks and scene isolation', () => {
  expect(drag(start, [first.id], first, 'move', SECOND + 10000, 12000, SECOND)[0].start).toBe(SECOND)
  expect(drag(start, [first.id], first, 'end', -SECOND, 0, 0)[0].out).toBe(SECOND * 2)
  const locked = apply(
    start,
    patch(start, '锁定', [{ type: 'track', id: first.trackId, field: 'locked', value: true }]),
  )
  expect(() => apply(locked, patch(locked, '删除', remove(locked, [first.id])))).toThrow(/锁定/)
  const next = apply(start, patch(start, '新建', [{ type: 'newScene', id: uid(), name: '二' }]))
  expect(allClips(next.tracks)).toHaveLength(0)
  expect(apply(next, patch(next, '切换', [{ type: 'switchScene', id: start.sceneId }])).tracks).toEqual(
    start.tracks,
  )
})
test('single scene migration and unknown schema', () => {
  const legacy = {
    ...start,
    schemaVersion: 0,
    sceneId: undefined,
    sceneName: undefined,
    otherScenes: undefined,
  }
  expect(migrateProject(legacy).tracks).toEqual(start.tracks)
  expect(() => migrateProject({ ...start, schemaVersion: 999 })).toThrow()
})
test('grouped commits coalesce slider drags into a single undo step', () => {
  const h = new History(start)
  for (const scale of [1.1, 1.25, 1.5]) {
    const clip = allClips(h.current.tracks)[0]
    h.commit(patch(h.current, '修改属性', [replace({ ...clip, transform: { ...clip.transform, scale } })]), 'drag-1')
  }
  expect(allClips(h.current.tracks)[0].transform.scale).toBe(1.5)
  expect(h.current.revision).toBe(start.revision + 3)
  h.undo()
  expect(allClips(h.current.tracks)[0].transform.scale).toBe(1)
  expect(h.canUndo).toBe(false)
  h.redo()
  expect(allClips(h.current.tracks)[0].transform.scale).toBe(1.5)
  const clip = allClips(h.current.tracks)[0]
  h.commit(patch(h.current, '修改属性', [replace({ ...clip, transform: { ...clip.transform, scale: 2 } })]), 'drag-2')
  h.undo()
  expect(allClips(h.current.tracks)[0].transform.scale).toBe(1.5)
})

test('magnetic main-track delete and drag sync attached overlays while respecting unlinked clips', () => {
  const videoAsset = {
    id: uid(),
    name: 'v.mp4',
    kind: 'video' as const,
    sourcePath: 'v.mp4',
    durationTicks: 10 * SECOND,
    width: 1920,
    height: 1080,
    hash: 'a'.repeat(64),
    hasAudio: true,
  }
  const bgmAsset = {
    id: uid(),
    name: 'bgm.wav',
    kind: 'audio' as const,
    sourcePath: 'bgm.wav',
    durationTicks: 10 * SECOND,
    hash: 'b'.repeat(64),
    hasAudio: true,
  }
  let p = apply(initial, patch(initial, '导入', [
    { type: 'addAsset', asset: videoAsset },
    { type: 'addAsset', asset: bgmAsset },
    { type: 'settings', settings: { ...initial.settings, magnetic: true } },
  ]))
  p = apply(p, patch(p, '主轨1', insert(p, videoAsset, 0, undefined, 3 * SECOND)))
  p = apply(p, patch(p, '主轨2', insert(p, videoAsset, 3 * SECOND, undefined, 3 * SECOND)))
  p = apply(p, patch(p, '字幕1', insert(p, 'text', SECOND / 2, undefined, 2 * SECOND)))
  p = apply(p, patch(p, '字幕2', insert(p, 'text', 3 * SECOND + SECOND / 2, undefined, 2 * SECOND)))
  p = apply(p, patch(p, '独立字幕', insert(p, 'text', SECOND, { boundary: 0 }, SECOND)))
  p = apply(p, patch(p, '通篇BGM', insert(p, bgmAsset, 0, undefined, 8 * SECOND)))

  const [main1, main2] = p.tracks.main.clips
  const texts = p.tracks.overlay.flatMap((t) => t.clips)
  const sub1 = texts.find((c) => c.start === SECOND / 2)!
  const sub2 = texts.find((c) => c.start === 3 * SECOND + SECOND / 2)!
  const unlinkedSub = texts.find((c) => c.start === SECOND)!
  p = apply(p, patch(p, '取消联动', [setClipUnlinked(unlinkedSub, true)]))

  // Magnetic drag on main2 carries attached sub2 in lockstep
  const dragged = drag(p, [main2.id], main2, 'move', SECOND, 0, 0)
  expect(dragged.map((c) => c.id).sort()).toEqual([main2.id, sub2.id].sort())
  expect(dragged.find((c) => c.id === sub2.id)?.start).toBe(4 * SECOND + SECOND / 2)

  // Magnetic delete on main1 removes main1 + sub1, shifts main2 + sub2 left by 3s, keeps unlinkedSub and spanning BGM
  const after = apply(p, patch(p, '磁吸删除', magneticRemove(p, [main1.id])))
  const remaining = allClips(after.tracks)
  expect(remaining.some((c) => c.id === main1.id)).toBe(false)
  expect(remaining.some((c) => c.id === sub1.id)).toBe(false)
  expect(remaining.find((c) => c.id === main2.id)?.start).toBe(0)
  expect(remaining.find((c) => c.id === sub2.id)?.start).toBe(SECOND / 2)
  expect(remaining.find((c) => c.id === unlinkedSub.id)?.start).toBe(SECOND)
  expect(remaining.find((c) => c.kind === 'audio')?.start).toBe(0)
})
