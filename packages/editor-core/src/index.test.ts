import { expect, test } from 'vitest'
import { allClips, migrateProject, SECOND } from '@lumia/core-schema'
import { createProject, apply, patch, insert, replace, History, cut, duplicate, remove, drag, uid } from './index'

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
