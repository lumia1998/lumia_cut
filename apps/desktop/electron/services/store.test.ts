import { mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { Store } from './store'

test('queue writes stay in order, reject stale projects and isolate corrupt data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-queue-'))
  try {
    const store = new Store(root)
    const { project } = await store.load()
    const queue = {
      projectId: project.id, folder: '', items: [], paused: false,
      options: { resolution: 720 as const, fps: project.fps, bitrate: 12, hardware: true, audio: true },
    }
    await Promise.all([store.saveExportQueue(queue), store.saveExportQueue({ ...queue, paused: true })])
    expect((await store.loadExportQueue())?.paused).toBe(true)
    const other = await store.createNew()
    await expect(store.saveExportQueue(queue)).rejects.toThrow(/工程已切换/)
    expect(await store.loadExportQueue()).toBeUndefined()
    const file = join(store.directory, 'export-queue.json')
    await writeFile(file, JSON.stringify(queue))
    await expect(store.loadExportQueue()).rejects.toThrow(/不匹配/)
    await writeFile(file, '{')
    await expect(store.loadExportQueue()).rejects.toThrow()
    expect((await store.load()).project.id).toBe(other.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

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

test('a delayed save or checkpoint cannot erase a newer recovery revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-checkpoint-'))
  try {
    const store = new Store(root)
    const { project } = await store.load()
    const latest = { ...project, revision: 3, name: '最新编辑' }
    await store.checkpoint(latest)
    await Promise.all([
      store.save({ ...project, revision: 1 }, false),
      store.checkpoint({ ...project, revision: 2 }),
    ])
    const reopened = new Store(root)
    expect((await reopened.load()).recovery?.project).toEqual(latest)
    await expect(reopened.restoreRecovery(project.id, 2)).rejects.toThrow(/检查点/)
    await expect(reopened.restoreRecovery('other', 3)).rejects.toThrow(/工程/)
    await reopened.restoreRecovery(project.id, 3)
    await reopened.checkpoint(latest)
    const result = await new Store(root).load()
    expect(result.project).toMatchObject({ name: '最新编辑', revision: 4 })
    expect(result.recovery).toBeUndefined()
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

test('parallel draft creation and switching keep each project in its own directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-switch-'))
  try {
    const store = new Store(root)
    const drafts = await Promise.allSettled([store.createNew('第一条'), store.createNew('第二条')])
    expect(drafts.map((draft) => draft.status)).toEqual(['fulfilled', 'fulfilled'])
    const [second, first] = await store.listProjects()
    expect([second.name, first.name]).toEqual(['第二条', '第一条'])
    expect((await new Store(root).load()).project.id).toBe(second.id)
    const [switchResult, deletion] = await Promise.allSettled([
      store.switchTo(first.id), store.deleteProject(first.id),
    ])
    expect(switchResult.status).toBe('fulfilled')
    expect(deletion.status).toBe('rejected')
    expect((await new Store(root).load()).project.name).toBe('第一条')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('restoring a snapshot supersedes a pending recovery checkpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-restore-'))
  try {
    const store = new Store(root)
    const { project } = await store.load()
    const [initial] = await store.listSnapshots()
    await store.checkpoint({ ...project, name: '旧检查点', revision: 15 })
    await store.restoreSnapshot(initial.name)
    const reopened = await new Store(root).load()
    expect(reopened.recovery).toBeUndefined()
    expect(reopened.project.revision).toBe(16)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
