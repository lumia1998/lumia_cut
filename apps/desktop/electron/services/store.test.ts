import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Store } from './store'

test('atomic saves, stale requests, retained snapshots and recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-store-'))
  try {
    const store = new Store(root)
    const { project } = await store.load()
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => store.save({ ...project, revision: i + 1 }, true)),
    )
    expect(await readdir(join(store.directory, 'snapshots'))).toHaveLength(12)
    await expect(store.save(project, false)).rejects.toThrow(/过期/)
    const file = join(store.directory, 'project.json')
    await writeFile(file, '{')
    const result = await new Store(root).load()
    expect(result.project.revision).toBe(15)
    expect(result.warning).toContain('快照')
    await writeFile(file, JSON.stringify({ ...project, schemaVersion: 999 }))
    await expect(new Store(root).load()).rejects.toThrow(/更高版本/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('multi-project draft box creates, lists, switches and deletes projects safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-projects-'))
  try {
    const store = new Store(root)
    const first = (await store.load()).project
    const second = await store.createNew('抖音竖屏项目', { width: 1080, height: 1920 })
    expect(second.canvas).toEqual({ width: 1080, height: 1920 })
    const list = await store.listProjects()
    expect(list).toHaveLength(2)
    expect(list.find((p) => p.id === second.id)?.current).toBe(true)
    await expect(store.deleteProject(second.id)).rejects.toThrow(/当前打开/)
    const switched = await store.switchTo(first.id)
    expect(switched.project.id).toBe(first.id)
    const afterDelete = await store.deleteProject(second.id)
    expect(afterDelete).toHaveLength(1)
    expect(afterDelete[0].id).toBe(first.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
