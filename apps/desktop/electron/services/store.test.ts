import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, open, rm, writeFile, readdir, readFile, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { addAdjustmentLayer, apply, createProject, insert, instantiateTemplate, patch, saveSceneTemplate, uid } from '@lumia/editor-core'
import { allClips, clipFilter, type ExportQueue, type Project, type SceneTracks, type StorageCategory } from '@lumia/core-schema'
import { readCube } from './lut'
import { Store, atomic } from './store'
import * as tools from './tools'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), readFile: vi.fn(fs.readFile), rename: vi.fn(fs.rename), rm: vi.fn(fs.rm) }
})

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

async function projectFiles() {
  const root = await mkdtemp(join(tmpdir(), 'lumia-save-'))
  const store = new Store(root)
  const { project } = await store.load()
  const dir = store.directory
  return {
    root, store, project, dir,
    file: join(dir, 'project.json'),
    snapshots: join(dir, 'snapshots'),
    checkpoint: join(dir, 'recovery.json'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

async function cacheFixture() {
  const fixture = await projectFiles()
  const { dir } = fixture
  const candidates = { proxies: [] as string[], thumbnails: [] as string[], renders: [], models: [] }
  async function preview(name: string) {
    const hash = createHash('sha256').update(name).digest('hex')
    const proxyPath = join(dir, 'proxy', hash + '-720.mp4')
    const thumbnail = join(dir, 'cache', hash + '.jpg')
    await writeFile(proxyPath, 'proxy')
    await writeFile(thumbnail, 'thumb')
    candidates.proxies.push(proxyPath)
    candidates.thumbnails.push(thumbnail)
    return {
      id: name, name, hash, kind: 'video' as const, durationTicks: 1, hasAudio: false,
      sourcePath: join(dir, 'media', name + '.mp4'), proxyPath, thumbnail,
    }
  }
  return { ...fixture, candidates, preview }
}

test('cache cleanup keeps offline previews in history and pending recovery after reopening', async ({ onTestFinished }) => {
  const { root, store, project, preview, candidates, cleanup } = await cacheFixture()
  onTestFinished(cleanup)
  const historical = await preview('history')
  const pending = await preview('pending')
  const online = await preview('online')
  await writeFile(online.sourcePath, online.name)
  await store.save({ ...project, revision: 1, assets: [historical] }, false)
  await store.save({ ...project, revision: 2, assets: [online] }, false)
  await store.checkpoint({ ...project, revision: 3, assets: [pending] })
  const reopened = new Store(root)
  const current = await reopened.load()
  const scan = (...clean: StorageCategory[]) =>
    reopened.cacheStats(current.project.assets, candidates, new Set(clean), () => {})
  const before = await scan()
  expect(before.proxies).toMatchObject({ count: 3, removable: 1 })
  expect(before.thumbnails).toMatchObject({ count: 3, removable: 1 })
  const after = await scan('proxies', 'thumbnails')
  expect(after.proxies).toMatchObject({ count: 2, removable: 0 })
  expect(after.thumbnails).toMatchObject({ count: 2, removable: 0 })
  for (const item of [historical, pending]) {
    expect(await readFile(item.proxyPath, 'utf8')).toBe('proxy')
    expect(await readFile(item.thumbnail, 'utf8')).toBe('thumb')
  }
  await expect(readFile(online.proxyPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(online.thumbnail)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('cache cleanup preserves shared previews, replaced originals and sources stored in cache', async ({ onTestFinished }) => {
  const { store, project, preview, candidates, dir, cleanup } = await cacheFixture()
  onTestFinished(cleanup)
  const previous = await preview('shared')
  await store.save({ ...project, revision: 1, assets: [previous] }, false)
  const relinked = { ...previous, sourcePath: join(dir, 'media', 'new.mp4') }
  await writeFile(relinked.sourcePath, previous.name)
  await store.save({ ...project, revision: 2, assets: [relinked] }, false)
  const replaced = await preview('changed')
  await writeFile(replaced.sourcePath, 'another file')
  const source = await preview('source')
  const offline = await preview('offline')
  const active = [relinked, replaced, offline, { ...source, sourcePath: source.proxyPath, thumbnail: undefined }]
  const after = await store.cacheStats(active, candidates, new Set(['proxies', 'thumbnails']), () => {})
  expect(after.proxies).toMatchObject({ count: 4, removable: 0 })
  expect(after.thumbnails).toMatchObject({ count: 3, removable: 0 })
  await expect(readFile(source.thumbnail)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(source.proxyPath, 'utf8')).toBe('proxy')
})

test('cache cleanup stops before deletion when a snapshot cannot be read', async ({ onTestFinished }) => {
  const { store, project, preview, candidates, snapshots, cleanup } = await cacheFixture()
  onTestFinished(cleanup)
  const item = await preview('only')
  await store.save({ ...project, revision: 1, assets: [item] }, false)
  await store.save({ ...project, revision: 2 }, false)
  const file = join(snapshots, '0000000000000001.json')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(readFile).mockImplementation(async (path, options) => {
    if (path === file) throw Object.assign(Error('locked'), { code: 'EACCES' })
    return fs.readFile(path, options)
  })
  try {
    await expect(store.cacheStats([], candidates, new Set(['proxies']), () => {})).rejects.toMatchObject({ code: 'EACCES' })
  } finally {
    vi.mocked(readFile).mockReset()
  }
  expect(await readFile(item.proxyPath, 'utf8')).toBe('proxy')
})

test('cache cleanup rechecks the original before deleting the remaining preview', async ({ onTestFinished }) => {
  const { store, preview, candidates, cleanup } = await cacheFixture()
  onTestFinished(cleanup)
  const item = await preview('online')
  await writeFile(item.sourcePath, item.name)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rm).mockImplementationOnce(async (file, options) => {
    await fs.rm(file, options)
    await rename(item.sourcePath, item.sourcePath + '.moved')
  })
  const after = await store.cacheStats([item], candidates, new Set(['proxies', 'thumbnails']), () => {})
  expect(after.proxies.count).toBe(0)
  expect(after.thumbnails).toMatchObject({ count: 1, removable: 0 })
  expect(await readFile(item.thumbnail, 'utf8')).toBe('thumb')
})

test.for(['current', 'other'])(
  'cache cleanup detects a checkpoint saved by the %s session during source verification',
  async (session, { onTestFinished }) => {
    const { root, store, project, preview, candidates, cleanup } = await cacheFixture()
    onTestFinished(cleanup)
    const writer = session === 'current' ? store : new Store(root)
    if (writer !== store) await writer.load()
    const item = await preview('online')
    await writeFile(item.sourcePath, item.name)
    const pending = await preview('pending')
    const verify = vi.spyOn(tools, 'checksum').mockImplementationOnce(async () => {
      await writer.checkpoint({ ...project, revision: 1, assets: [pending] })
      return item.hash
    })
    onTestFinished(() => { verify.mockRestore() })
    await store.cacheStats([item], candidates, new Set(), () => {})
    expect(verify).not.toHaveBeenCalled()
    await expect(store.cacheStats([item], candidates, new Set(['proxies']), () => {})).rejects.toThrow(/已更新/)
    expect(await readFile(pending.proxyPath, 'utf8')).toBe('proxy')
  },
)

function runningQueue(project: Project): ExportQueue {
  return {
    projectId: project.id, folder: 'exports', paused: false,
    items: [{ id: 'entry', sceneId: project.sceneId, sceneName: project.sceneName, status: 'running' }],
    options: { resolution: 720, fps: project.fps, bitrate: 12, hardware: true, audio: true },
  }
}

test('a delivered file survives renderer restart, delayed pause writes and a project switch', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const other = await store.createNew()
  await store.saveExportQueue(runningQueue(other))
  await store.completeExport(project.id, 'entry', project.sceneId, 'exports/file.mp4')
  expect((await store.loadExportQueue())?.items[0].status).toBe('running')
  await store.switchTo(project.id)
  await store.saveExportQueue({ ...queue, paused: true })
  const reopened = new Store(root)
  await reopened.load()
  expect(await reopened.loadExportQueue()).toMatchObject({
    paused: true, items: [{ status: 'succeeded', output: 'exports/file.mp4' }],
  })
  await reopened.saveExportQueue({ ...queue, items: [] })
  expect((await reopened.loadExportQueue())?.items).toEqual([])
})

test('damaged queue data is backed up before saving the replacement', async ({ onTestFinished }) => {
  const { store, project, dir, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const broken = Buffer.from([123, 0xff, 100])
  await writeFile(join(dir, 'export-queue.json'), broken)
  await expect(store.loadExportQueue()).rejects.toThrow()
  await store.saveExportQueue(runningQueue(project))
  const backup = (await readdir(dir)).find((name) => name.startsWith('export-queue.json.') && name.endsWith('.bak'))
  expect(backup).toBeDefined()
  expect(await readFile(join(dir, backup!))).toEqual(broken)
})

test('an unavailable queue cannot be cleared by a renderer that never loaded it', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const reopened = new Store(root)
  await reopened.load()
  vi.mocked(readFile).mockRejectedValueOnce(Object.assign(Error('locked'), { code: 'EACCES' }))
  await expect(reopened.loadExportQueue()).rejects.toThrow('locked')
  await expect(reopened.saveExportQueue({ ...queue, items: [] })).rejects.toThrow(/重新打开/)
  expect(await reopened.loadExportQueue()).toEqual(queue)
  await reopened.saveExportQueue({ ...queue, items: [] })
  expect((await reopened.loadExportQueue())?.items).toEqual([])
})

test('older queue state cannot erase new tasks added since loading', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const other = new Store(root)
  await other.load()
  await other.loadExportQueue()
  const added = { ...queue.items[0], id: 'second', status: 'queued' as const }
  const edited = { ...queue, items: [...queue.items, added] }
  await other.saveExportQueue(edited)
  await expect(store.saveExportQueue({ ...queue, items: [] })).rejects.toThrow(/重新打开/)
  expect(await store.loadExportQueue()).toEqual(edited)
  vi.mocked(readFile).mockRejectedValueOnce(Object.assign(Error('locked'), { code: 'EACCES' }))
  await expect(store.loadExportQueue(false)).rejects.toThrow('locked')
  await store.saveExportQueue({ ...edited, paused: true })
  expect((await store.loadExportQueue())?.paused).toBe(true)
})

test('starting a scene cannot bind an old render to a replacement task with the same scene and folder', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const other = new Store(root)
  await other.load()
  const replacement = { ...queue, items: [{ ...queue.items[0], id: 'new-task' }] }
  await other.saveExportQueue(replacement)
  await expect(store.loadExportQueue(false)).rejects.toThrow(/重新打开/)
  await expect(store.saveExportQueue(queue)).rejects.toThrow(/重新打开/)
  expect(await store.loadExportQueue()).toEqual(replacement)
})

test('only one initial queue can be saved when two sessions opened an empty draft', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const other = new Store(root)
  await other.load()
  const queue = runningQueue(project)
  const first = store.saveExportQueue(queue)
  const late = other.saveExportQueue({ ...queue, items: [] })
  await expect(first).resolves.toBeUndefined()
  await expect(late).rejects.toThrow(/重新打开/)
  expect(await store.loadExportQueue()).toEqual(queue)
})

test('two simultaneous writers cannot both commit changes based on the same queue', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const other = new Store(root)
  await other.load()
  for (let i = 0; i < 8; i++) {
    await other.loadExportQueue()
    const versions = [{ ...queue, folder: 'one' + i }, { ...queue, folder: 'two' + i }]
    const results = await Promise.allSettled([store.saveExportQueue(versions[0]), other.saveExportQueue(versions[1])])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const winner = results.findIndex((result) => result.status === 'fulfilled')
    expect(await store.loadExportQueue()).toEqual(versions[winner])
  }
})

test('simultaneous saves from the same starting revision keep the winning snapshot and primary together', async ({ onTestFinished }) => {
  const { root, store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const other = new Store(root)
  await other.load()
  const versions = ['本地修改', '并发修改'].map((name) => ({ ...project, revision: 1, name }))
  const results = await Promise.allSettled([store.save(versions[0], true), other.save(versions[1], true)])
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
  const winner = results.findIndex((result) => result.status === 'fulfilled')
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(versions[winner])
  expect(JSON.parse(await readFile(join(snapshots, '0000000000000001.json'), 'utf8'))).toEqual(versions[winner])
})

test('a reused item ID cannot transfer a published file to another scene', async ({ onTestFinished }) => {
  const { store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const replacement = { ...queue.items[0], sceneId: 'other-scene' }
  await store.saveExportQueue({ ...queue, items: [replacement] })
  await expect(store.completeExport(project.id, 'entry', project.sceneId, 'exports/file.mp4')).rejects.toThrow()
  expect((await store.loadExportQueue())?.items).toEqual([replacement])
})

test('a delivery can mark its item without accepting a new queue on behalf of an older renderer', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const queue = runningQueue(project)
  await store.saveExportQueue(queue)
  const other = new Store(root)
  await other.load()
  await other.loadExportQueue()
  const added = { ...queue.items[0], id: 'added', status: 'queued' as const }
  await other.saveExportQueue({ ...queue, items: [...queue.items, added] })
  await store.completeExport(project.id, 'entry', project.sceneId, 'exports/output.mp4')
  await expect(store.saveExportQueue({ ...queue, paused: true })).rejects.toThrow(/重新打开/)
  expect((await store.loadExportQueue())?.items).toMatchObject([{ status: 'succeeded' }, added])
  await store.saveExportQueue({ ...queue, items: [{ ...queue.items[0], status: 'cancelled' }, added] })
  expect((await store.loadExportQueue())?.items[0].status).toBe('succeeded')
})

test('malformed checkpoint bytes are preserved while a recoverable non-current draft stays listed', async ({ onTestFinished }) => {
  const { dir, store, project, file, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await store.createNew('当前工程')
  await writeFile(file, '{')
  await writeFile(checkpoint, '{"project":')
  expect((await store.listProjects()).map((p) => p.id)).toContain(project.id)
  const result = await store.switchTo(project.id)
  expect(result.warning).toMatch(/检查点.*快照/s)
  const files = await readdir(dir)
  for (const [name, content] of [['project.json', '{'], ['recovery.json', '{"project":']]) {
    const backup = files.find((entry) => entry.startsWith(name + '.') && entry.endsWith('.bak'))
    expect(await readFile(join(dir, backup!), 'utf8')).toBe(content)
  }
})

test('a stale write with the same revision cannot replace saved edits or their backup', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const edit = { ...project, revision: 1, name: '保留这份' }
  await store.save(edit, false)
  await store.save(structuredClone(edit), true)
  await expect(store.save({ ...edit, name: '过期写入' }, false)).rejects.toThrow(/过期/)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(edit)
  expect(JSON.parse(await readFile(join(snapshots, '0000000000000001.json'), 'utf8'))).toEqual(edit)
})

test('an out-of-date session cannot replace a newer primary, checkpoint or snapshot', async ({ onTestFinished }) => {
  const { root, store, project, file, checkpoint, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const concurrent = new Store(root)
  await concurrent.load()
  const next = { ...project, revision: 1, name: '另一会话保存的修改' }
  await concurrent.save(next, true)
  await concurrent.checkpoint({ ...next, revision: 2 })
  const stale = { ...project, revision: 3, name: '旧会话' }
  await expect(store.save(stale, true)).rejects.toThrow(/重新打开/)
  await expect(store.checkpoint(stale)).rejects.toThrow(/重新打开/)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(next)
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project.name).toBe(next.name)
  expect(await readdir(snapshots)).not.toContain('0000000000000003.json')
})

test('a different primary installed during snapshot creation survives the final rename', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const external = JSON.stringify({ ...project, name: '同步来的版本', revision: 5 })
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    await fs.rename(from, to)
    await writeFile(file, external)
  })
  await expect(store.save({ ...project, revision: 1 }, false)).rejects.toThrow(/重新打开/)
  expect(await readFile(file, 'utf8')).toBe(external)
  expect(await readdir(snapshots)).toEqual(['0000000000000000.json'])
})

test('a failed primary rename rolls back its own snapshot and keeps the pending edit', async ({ onTestFinished }) => {
  const { store, project, file, dir, snapshots, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const edit = { ...project, revision: 1, name: '新修改' }
  await store.checkpoint(edit)
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename).mockImplementationOnce(fs.rename).mockRejectedValueOnce(Object.assign(Error('full'), { code: 'ENOSPC' }))
  await expect(store.save(edit, false)).rejects.toThrow('full')
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(project)
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(edit)
  expect(await readdir(snapshots)).toEqual(['0000000000000000.json'])
  expect((await readdir(dir)).filter((entry) => entry.endsWith('.tmp'))).toEqual([])
  await store.save(edit, true)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(edit)
})

test('a locked snapshot rollback preserves a newer replacement and the primary write error', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const snapshot = join(snapshots, '0000000000000001.json')
  const replacement = JSON.stringify({ ...project, revision: 1, name: '同步后的版本' })
  await writeFile(snapshot, JSON.stringify({ ...project, revision: 1, name: '原快照' }))
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  vi.mocked(rename)
    .mockImplementationOnce(fs.rename) // Previous snapshot backup
    .mockImplementationOnce(fs.rename) // New snapshot
    .mockRejectedValueOnce(Object.assign(Error('disk full'), { code: 'ENOSPC' }))
    .mockImplementationOnce(async () => {
      await writeFile(snapshot, replacement)
      throw Object.assign(Error('locked'), { code: 'EBUSY' })
    })
  await expect(store.save({ ...project, revision: 1 }, false)).rejects.toThrow('disk full')
  expect(await readFile(snapshot, 'utf8')).toBe(replacement)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(project)
})

test('a damaged snapshot is archived and cannot permanently block the next save', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const damaged = '0000000000000000.json'
  await writeFile(join(snapshots, damaged), '{')
  await store.save({ ...project, revision: 1 }, true)
  const backup = (await readdir(snapshots)).find((name) => name.startsWith(damaged + '.') && name.endsWith('.bak'))
  expect(await readFile(join(snapshots, backup!), 'utf8')).toBe('{')
  expect(JSON.parse(await readFile(file, 'utf8')).revision).toBe(1)
  expect((await store.listSnapshots()).map((s) => s.revision)).toEqual([1, 0])
})

test('snapshot failures leave the project and checkpoint available for a retry', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const edit = { ...project, revision: 1, name: '等待重试' }
  await store.checkpoint(edit)
  const blocked = join(snapshots, '0000000000000001.json')
  await mkdir(blocked)
  await expect(store.save(edit, false)).rejects.toThrow()
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(project)
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(edit)
  await rename(blocked, blocked + '.original')
  await store.save(edit, true)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(edit)
  await expect(readFile(checkpoint)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('failed primary replacement cannot publish an uncommitted snapshot', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await rename(file, file + '.original')
  await mkdir(file)
  const edit = { ...project, revision: 2 }
  await store.checkpoint(edit)
  await expect(store.save(edit, true)).rejects.toThrow()
  expect(await readdir(snapshots)).toEqual(['0000000000000000.json'])
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(edit)
})

test('snapshot recovery and rotation leave unrelated JSON files alone', async ({ onTestFinished }) => {
  const { root, store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const personal = join(snapshots, '0-notes.json')
  const other = join(snapshots, 'zzz.json')
  const unrelated = join(snapshots, '0000000000000999.json')
  await writeFile(personal, 'private notes')
  await writeFile(other, JSON.stringify({ ...project, name: '非备份', revision: 900 }))
  await writeFile(unrelated, JSON.stringify({ ...project, id: 'other', revision: 999 }))
  for (let revision = 1; revision <= 13; revision++) await store.save({ ...project, revision }, false)
  expect(await readFile(personal, 'utf8')).toBe('private notes')
  expect(JSON.parse(await readFile(unrelated, 'utf8')).id).toBe('other')
  expect((await store.listSnapshots()).map((s) => s.revision)).toEqual([13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2])
  await writeFile(file, '{')
  const restored = await new Store(root).load()
  expect(restored.project.revision).toBe(13)
})

test('ignoring a displayed checkpoint never discards later edits', async ({ onTestFinished }) => {
  const { root, store, project, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await store.checkpoint({ ...project, revision: 1, name: '上个会话' })
  const reopened = new Store(root)
  await reopened.load()
  const edit = { ...project, revision: 2, name: '当前编辑' }
  await reopened.checkpoint(edit)
  await reopened.discardRecovery()
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(edit)
  expect((await reopened.listSnapshots()).map((s) => s.revision)).toContain(1)
})

test('opening a newer primary preserves different older checkpoint bytes', async ({ onTestFinished }) => {
  const { root, store, project, dir, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await store.save({ ...project, revision: 8 }, false)
  const older = JSON.stringify({ ...project, revision: 3, name: '另一条编辑分支' })
  await writeFile(checkpoint, older)
  const reopened = new Store(root)
  expect((await reopened.load()).recovery).toBeUndefined()
  await reopened.checkpoint({ ...project, revision: 9 })
  const backup = (await readdir(dir)).find((entry) => entry.startsWith('recovery.json.') && entry.endsWith('.bak'))
  expect(backup).toBeDefined()
  expect(await readFile(join(dir, backup!), 'utf8')).toBe(older)
})

test('a locked identical checkpoint does not prevent reopening or replacing it after unlock', async ({ onTestFinished }) => {
  const { root, project, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await writeFile(checkpoint, JSON.stringify(project))
  vi.mocked(rm).mockRejectedValueOnce(Object.assign(Error('locked'), { code: 'EBUSY' }))
  const reopened = new Store(root)
  expect((await reopened.load()).project).toEqual(project)
  expect(JSON.parse(await readFile(checkpoint, 'utf8'))).toEqual(project)
  const next = { ...project, revision: 1 }
  await reopened.checkpoint(next)
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(next)
})

test('a replacement checkpoint with a lower revision survives a late discard or write', async ({ onTestFinished }) => {
  const { root, store, project, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await store.save({ ...project, revision: 4 }, false)
  await store.checkpoint({ ...project, revision: 5 })
  const reopened = new Store(root)
  await reopened.load()
  const different = JSON.stringify({ ...project, revision: 2, name: '从另一台电脑同步' })
  await writeFile(checkpoint, different)
  await expect(reopened.discardRecovery()).rejects.toThrow(/重新打开/)
  await expect(reopened.checkpoint({ ...project, revision: 6 })).rejects.toThrow(/重新打开/)
  expect(await readFile(checkpoint, 'utf8')).toBe(different)
})

test('archiving a damaged checkpoint stops if the file changes while Windows has it locked', async ({ onTestFinished }) => {
  const { root, project, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await writeFile(checkpoint, '{')
  const latest = { ...project, name: '同步的检查点', revision: 9 }
  vi.mocked(rename).mockImplementationOnce(async () => {
    await writeFile(checkpoint, JSON.stringify(latest))
    throw Object.assign(Error('locked'), { code: 'EBUSY' })
  })
  await expect(new Store(root).load()).rejects.toThrow(/检查点已更新/)
  expect((await new Store(root).load()).recovery?.project).toEqual(latest)
})

test('late lower or conflicting revisions cannot displace a reopened legacy checkpoint', async ({ onTestFinished }) => {
  const { root, project, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const latest = { ...project, revision: 8, name: '上次未保存' }
  await writeFile(checkpoint, JSON.stringify(latest))
  const reopened = new Store(root)
  expect((await reopened.load()).recovery?.project).toEqual(latest)
  await reopened.checkpoint({ ...project, revision: 2 })
  await reopened.save({ ...project, revision: 3 }, false)
  await expect(reopened.save({ ...project, revision: 8 }, false)).rejects.toThrow(/过期/)
  expect((await new Store(root).load()).recovery?.project).toEqual(latest)
})

test('a broken current pointer reopens an existing draft with a backup of the pointer', async ({ onTestFinished }) => {
  const { root, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await writeFile(join(root, 'current'), 'invalid/path')
  const opened = await new Store(root).load()
  expect(opened.project).toEqual(project)
  expect(opened.warning).toMatch(/工程/)
  expect(await readFile(join(root, 'current'), 'utf8')).toBe(project.id)
  const backup = (await readdir(root)).find((name) => name.startsWith('current.') && name.endsWith('.bak'))
  expect(await readFile(join(root, backup!), 'utf8')).toBe('invalid/path')
})

test('an entirely damaged last draft does not block access to other projects or change its files', async ({ onTestFinished }) => {
  const { root, store, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const damaged = await store.createNew('损坏的工程')
  const primary = join(store.directory, 'project.json')
  const snapshot = join(store.directory, 'snapshots', '0000000000000000.json')
  const checkpoint = join(store.directory, 'recovery.json')
  await writeFile(primary, '{')
  await writeFile(snapshot, 'not json')
  await writeFile(checkpoint, '{"project":')
  const opened = await new Store(root).load()
  expect(opened.project).toEqual(project)
  expect(opened.warning).toContain(damaged.id)
  expect(await readFile(join(root, 'current'), 'utf8')).toBe(project.id)
  expect(await readFile(primary, 'utf8')).toBe('{')
  expect(await readFile(snapshot, 'utf8')).toBe('not json')
  expect(await readFile(checkpoint, 'utf8')).toBe('{"project":')
  await expect(store.switchTo(damaged.id)).rejects.toThrow()
})

test('an incompatible last draft keeps its pointer even with another readable project', async ({ onTestFinished }) => {
  const { root, store, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const newer = await store.createNew('新版工程')
  await writeFile(join(store.directory, 'project.json'), JSON.stringify({ ...newer, schemaVersion: 999 }))
  await expect(new Store(root).load()).rejects.toThrow(/更高版本/)
  expect(await readFile(join(root, 'current'), 'utf8')).toBe(newer.id)
})

test('unreadable or newer checkpoints cannot be silently overwritten', async ({ onTestFinished }) => {
  const { root, project, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  await mkdir(checkpoint)
  await expect(new Store(root).load()).rejects.toThrow()
  await rename(checkpoint, checkpoint + '.unavailable')
  const newer = JSON.stringify({ project: { ...project, schemaVersion: 999, revision: 3 } })
  await writeFile(checkpoint, newer)
  await expect(new Store(root).load()).rejects.toThrow(/更高版本/)
  expect(await readFile(checkpoint, 'utf8')).toBe(newer)
})

test('only the selected non-current draft can be deleted and user files keep their paths', async ({ onTestFinished }) => {
  const { root, store, dir, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const userFile = join(dir, 'media', 'user.mp4')
  await writeFile(userFile, 'original')
  await expect(store.deleteProject(project.id.toUpperCase())).rejects.toThrow(/当前打开/)
  const other = await store.createNew()
  const unrelated = join(root, 'projects', 'personal')
  await mkdir(unrelated)
  await writeFile(join(unrelated, 'project.json'), JSON.stringify(project))
  await expect(store.deleteProject('personal')).rejects.toThrow()
  expect((await store.listProjects()).map((p) => p.id)).toEqual([other.id, project.id])
  await store.deleteProject(project.id)
  expect((await store.listProjects()).map((p) => p.id)).toEqual([other.id])
  expect(await readFile(userFile, 'utf8')).toBe('original')
  await expect(store.switchTo(project.id)).rejects.toThrow()
  await writeFile(join(root, 'current'), project.id)
  expect((await new Store(root).load()).project.id).toBe(other.id)
  expect(await readFile(userFile, 'utf8')).toBe('original')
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

async function seedSnapshotHistory(store: Store, project: Project, count: number) {
  for (let revision = 1; revision < count; revision++) {
    await store.save({ ...project, name: `已保存 ${revision}`, revision }, false)
  }
  const history = await store.listSnapshots()
  expect(history).toHaveLength(count)
  return history
}

test.for([11, 12])('restoring the oldest of %i snapshots retains edits made after listing', async (count, { onTestFinished }) => {
  const { root, store, project, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const oldest = (await seedSnapshotHistory(store, project, count)).at(-1)!
  const draft = { ...project, name: '列出快照后编辑', revision: count }
  const [restored] = await Promise.all([
    store.restoreSnapshot(oldest.name, draft),
    expect(store.save({ ...draft, revision: count + 2 }, false)).rejects.toThrow(/工程已切换/),
  ])
  expect(restored.project).toEqual({ ...project, revision: count + 1 })
  expect((await new Store(root).load()).project).toEqual(restored.project)
  const history = await store.listSnapshots()
  expect(history).toHaveLength(12)
  expect(history[1].revision).toBe(draft.revision)
  expect(JSON.parse(await readFile(join(snapshots, history[1].name), 'utf8'))).toEqual(draft)
})

test.for([1, 2])('snapshot restore can retry after primary write %i fails', async (failure, { onTestFinished }) => {
  const { store, project, file, snapshots, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const oldest = (await seedSnapshotHistory(store, project, 12)).at(-1)!
  const draft = { ...project, name: '恢复前的编辑', revision: 12 }
  await store.checkpoint(draft)
  const session = store.projectSession
  const previous = await readFile(file, 'utf8')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let writes = 0
  await vi.mocked(rename).withImplementation(async (from, to) => {
    if (to === file && ++writes === failure) throw Object.assign(Error('disk full'), { code: 'ENOSPC' })
    await fs.rename(from, to)
  }, async () => {
    await expect(store.restoreSnapshot(oldest.name, draft)).rejects.toThrow('disk full')
  })

  expect(store.projectSession).toBe(session)
  expect(JSON.parse(await readFile(join(snapshots, oldest.name), 'utf8'))).toEqual(project)
  expect(await readdir(snapshots)).not.toContain('0000000000000013.json')
  if (failure === 1) {
    expect(await readFile(file, 'utf8')).toBe(previous)
    expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(draft)
    expect(await store.listSnapshots()).toHaveLength(12)
  } else {
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(draft)
    expect(await store.listSnapshots()).toHaveLength(13)
  }

  const retryStart = vi.mocked(rename).mock.calls.length
  await store.restoreSnapshot(oldest.name, structuredClone(draft))
  const retryWrites = vi.mocked(rename).mock.calls.slice(retryStart).filter(([, to]) => to === file)
  expect(retryWrites).toHaveLength(failure === 1 ? 2 : 1)
  expect(store.projectSession).toBe(session + 1)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ ...project, revision: 13 })
  expect(JSON.parse(await readFile(join(snapshots, '0000000000000012.json'), 'utf8'))).toEqual(draft)
  expect(await store.listSnapshots()).toHaveLength(12)
  await expect(readFile(checkpoint)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('snapshot restore validates the selected file and next revision before saving a draft', async ({ onTestFinished }) => {
  const { store, project, file, snapshots, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const [target] = await store.listSnapshots()
  const draft = { ...project, revision: 1, name: '未保存' }
  await expect(store.restoreSnapshot(target.name, { ...draft, revision: Number.MAX_SAFE_INTEGER })).rejects.toThrow(/版本/)
  await writeFile(join(snapshots, target.name), JSON.stringify(draft))
  await expect(store.restoreSnapshot(target.name, draft)).rejects.toThrow(/快照已损坏/)
  await writeFile(join(snapshots, target.name), JSON.stringify({ ...project, schemaVersion: 999 }))
  await expect(store.restoreSnapshot(target.name, draft)).rejects.toThrow(/更高版本/)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(project)
  expect(await readdir(snapshots)).toEqual([target.name])
})

test('snapshot restore rejects stale, conflicting and wrong-session drafts', async ({ onTestFinished }) => {
  const { store, project, file, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const [target] = await store.listSnapshots()
  const saved = { ...project, revision: 1, name: '已保存' }
  const pending = { ...project, revision: 2, name: '检查点' }
  await store.save(saved, false)
  await store.checkpoint(pending)
  await expect(store.restoreSnapshot(target.name, project)).rejects.toThrow(/过期/)
  await expect(store.restoreSnapshot(target.name, { ...saved, name: '冲突' })).rejects.toThrow(/过期/)
  await expect(store.restoreSnapshot(target.name, { ...pending, name: '冲突' })).rejects.toThrow(/过期/)
  await expect(store.restoreSnapshot(target.name, { ...pending, id: uid() })).rejects.toThrow(/过期/)
  const switching = store.switchTo(project.id)
  const restoring = store.restoreSnapshot(target.name, pending)
  await switching
  await expect(restoring).rejects.toThrow(/工程已切换/)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(saved)
  expect(JSON.parse(await readFile(checkpoint, 'utf8')).project).toEqual(pending)
})

test('snapshot restore rechecks external changes between draft and restore commits', async ({ onTestFinished }) => {
  const { store, project, file, checkpoint, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  const [target] = await store.listSnapshots()
  const draft = { ...project, revision: 1, name: '未保存' }
  const external = JSON.stringify({ ...project, revision: 3, name: '外部检查点' })
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  await vi.mocked(rename).withImplementation(async (from, to) => {
    await fs.rename(from, to)
    if (to === file) await writeFile(checkpoint, external)
  }, async () => {
    await expect(store.restoreSnapshot(target.name, draft)).rejects.toThrow(/检查点已更新/)
  })
  await expect(store.restoreSnapshot(target.name, draft)).rejects.toThrow(/检查点已更新/)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(draft)
  expect(await readFile(checkpoint, 'utf8')).toBe(external)
})

test('atomic retries transient Windows rename locks and leaves no temporary files behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-atomic-'))
  try {
    const file = join(root, 'project.json')
    let failures = 0
    await atomic(file, '{"ok":true}', async (from, to) => {
      if (failures < 2) {
        failures++
        const err = Object.assign(new Error('busy'), { code: failures === 1 ? 'EBUSY' : 'EPERM' })
        throw err
      }
      await rename(from, to)
    })
    expect(failures).toBe(2)
    expect(await readFile(file, 'utf8')).toBe('{"ok":true}')
    expect(await readdir(root)).toEqual(['project.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.for(['EBUSY', 'ENOSPC'])('atomic saves protect a replacement temp file after %s', async (code, { onTestFinished }) => {
  const { file, project, cleanup } = await projectFiles()
  onTestFinished(cleanup)
  let replacement = ''
  const attempt = vi.fn<typeof rename>((from, to) => rename(from, to)).mockImplementationOnce(async (from) => {
    replacement = String(from)
    await rename(from, replacement + '.moved')
    await writeFile(replacement, 'personal')
    throw Object.assign(Error(code), { code })
  })
  await expect(atomic(file, 'modified', attempt)).rejects.toThrow()
  expect(attempt).toHaveBeenCalledTimes(1)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(project)
  expect(await readFile(replacement, 'utf8')).toBe('personal')
})

function templateEntry(name: string) {
  const empty = createProject('模板库测试')
  const scene = apply(empty, patch(empty, '文字', insert(empty, 'text', 0)))
  return { id: uid(), savedAt: new Date().toISOString(), template: saveSceneTemplate(scene, name) }
}

async function templateLibrary() {
  const root = await mkdtemp(join(tmpdir(), 'lumia-templates-'))
  return {
    root,
    file: join(root, 'templates.json'),
    snapshots: join(root, 'template-snapshots'),
    store: new Store(root),
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

const greenCube = 'LUT_3D_SIZE 2\n' + '0 1 0\n'.repeat(8)
const redCube = 'LUT_3D_SIZE 2\n' + '1 0 0\n'.repeat(8)

async function projectLut(directory: string, name = 'film.cube', data = greenCube) {
  const file = join(directory, 'luts', name)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, data)
  return file
}

function lutTemplate(lutPath: string) {
  const project = createProject()
  const ops = addAdjustmentLayer(project, 0)
  const layer = ops.at(-1)
  if (layer?.type !== 'insert' || layer.clip.kind !== 'shape') throw Error('adjustment expected')
  layer.clip.filter = clipFilter.parse({ lutPath, lutName: '绿色.cube', contrast: 1.2 })
  const scene = apply(project, patch(project, '调节图层', ops))
  return { id: uid(), savedAt: new Date().toISOString(), template: saveSceneTemplate(scene, '调色模板') }
}

function adjustmentFilter(tracks: SceneTracks) {
  const layer = allClips(tracks).find((clip) => clip.kind === 'shape')
  if (!layer?.filter) throw Error('filter expected')
  return layer.filter
}

test('template LUTs work in another project through UI and MCP and survive reopening the applied scene', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew('A')
  const source = await projectLut(store.directory)
  const entry = lutTemplate(source)
  await store.saveTemplates([entry])
  const library = await readFile(file)
  const target = await store.createNew('B')
  await expect(readCube(source, store.directory)).rejects.toThrow('当前工程')

  const [ui] = await store.loadTemplates()
  const scene = instantiateTemplate(target, ui.template, {}, {}, '套用模板')
  const filter = adjustmentFilter(scene.tracks)
  expect(filter).toMatchObject({ lutName: '绿色.cube', contrast: 1.2 })
  const local = filter.lutPath!
  expect((await readCube(local, store.directory)).size).toBe(2)
  expect(dirname(local)).toBe(join(store.directory, 'luts'))
  const selection = { templateId: entry.id, projectId: target.id }
  expect(await store.listTemplates(selection)).toEqual([ui])
  expect(await readFile(file)).toEqual(library)
  expect(adjustmentFilter(entry.template.scene.tracks).lutPath).toBe(source)

  await store.save(apply(target, patch(target, '套用模板', [{ type: 'importScene', scene }])), true)
  await store.saveTemplates([ui])
  await rm(source)
  const reopened = new Store(root)
  const { project } = await reopened.load()
  expect(adjustmentFilter(project.tracks).lutPath).toBe(local)
  expect((await readCube(local, reopened.directory)).data[1]).toBe(1)
  expect(await reopened.listTemplates(selection)).toEqual([ui])
  expect(await reopened.loadTemplates()).toEqual([ui])
  expect(await readdir(dirname(local))).toHaveLength(1)
})

test('catalog browsing stays read-only and template application resolves only the chosen LUT', async ({ onTestFinished }) => {
  const { root, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew('A')
  const green = lutTemplate(await projectLut(store.directory))
  const red = lutTemplate(await projectLut(store.directory, 'red.cube', redCube))
  const saved = await store.saveTemplates([green, red])
  expect(saved.missingLuts).toBe(0)
  expect(JSON.stringify(saved.catalog)).not.toContain('lutPath')
  const { id: projectId } = await store.createNew('B')
  const catalog = await store.loadTemplates('catalog')
  expect(catalog).toEqual(await store.listTemplates())
  expect(catalog.map((item) => item.id)).toEqual([green.id, red.id])
  expect(JSON.stringify(catalog)).not.toContain('lutPath')
  await store.saveTemplates([...catalog, templateEntry('新增')])
  const folder = join(store.directory, 'luts')
  await expect(readdir(folder)).rejects.toMatchObject({ code: 'ENOENT' })
  const selection = { templateId: red.id, projectId }
  const [applied] = await store.loadTemplates(selection)
  expect(applied.id).toBe(red.id)
  expect(await readFile(adjustmentFilter(applied.template.scene.tracks).lutPath!, 'utf8')).toBe(redCube)
  expect(await store.listTemplates(selection)).toEqual([applied])
  expect(await readdir(folder)).toHaveLength(1)
  const other = new Store(root)
  await other.saveTemplates([green, red])
  await expect(store.loadTemplates(selection)).rejects.toThrow('模板库有变化')
  const [resolved] = await store.listTemplates({ templateId: green.id, projectId })
  expect(await readFile(adjustmentFilter(resolved.template.scene.tracks).lutPath!, 'utf8')).toBe(greenCube)
  await store.createNew('C')
  await expect(store.listTemplates(selection)).rejects.toThrow('工程已切换')
  await expect(readdir(join(store.directory, 'luts'))).rejects.toMatchObject({ code: 'ENOENT' })
})

async function failLutWrite(folder: string, code: string) {
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const failure = Object.assign(Error(code), { code })
  vi.mocked(open).mockImplementation(async (path, flags, mode) => {
    const writing = flags === 'wx' && dirname(String(path)) === folder
    if (writing && code === 'EACCES') throw failure
    const handle = await fs.open(path, flags, mode)
    if (writing) vi.spyOn(handle, 'sync').mockRejectedValueOnce(failure)
    return handle
  })
}

test.for(['ENOSPC', 'EACCES'])('template LUT archive failure %s preserves the library and allows retry', async (code, { onTestFinished }) => {
  const { root, file, snapshots, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew()
  const previous = templateEntry('已保存模板')
  await store.saveTemplates([previous])
  const original = await readFile(file)
  const history = await readdir(snapshots)
  const source = await projectLut(store.directory)
  const next = [lutTemplate(source), previous]
  const archive = join(root, 'template-luts')
  await failLutWrite(archive, code)
  try {
    await expect(store.saveTemplates(next)).rejects.toThrow(new RegExp('LUT.*' + code))
  } finally {
    vi.mocked(open).mockReset()
  }
  expect(await readFile(file)).toEqual(original)
  expect(await readdir(snapshots)).toEqual(history)
  expect(await readdir(archive)).toEqual([])
  expect(await readFile(source, 'utf8')).toBe(greenCube)
  await store.saveTemplates(next)
  expect(await store.loadTemplates()).toHaveLength(2)
  expect(await readdir(archive)).toHaveLength(1)
})

test.for(['ENOSPC', 'EACCES'])('template LUT project copy failure %s blocks UI and MCP until retry', async (code, { onTestFinished }) => {
  const { file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew('A')
  const source = await projectLut(store.directory)
  const entry = lutTemplate(source)
  await store.saveTemplates([entry])
  const original = await readFile(file)
  await rm(source)
  const target = await store.createNew('B')
  const selection = { templateId: entry.id, projectId: target.id }
  const folder = join(store.directory, 'luts')
  await failLutWrite(folder, code)
  try {
    expect(await store.listTemplates()).toHaveLength(1)
    await expect(store.listTemplates(selection)).rejects.toThrow(/LUT.*重试/)
    await expect(store.loadTemplates()).rejects.toThrow(/LUT.*重试/)
  } finally {
    vi.mocked(open).mockReset()
  }
  expect(await readFile(file)).toEqual(original)
  expect(await readdir(folder)).toEqual([])
  await expect(store.saveTemplates([])).rejects.toThrow('重新加载')
  const [view] = await store.loadTemplates()
  const path = adjustmentFilter(view.template.scene.tracks).lutPath!
  expect((await readCube(path, store.directory)).data[1]).toBe(1)
  expect(await store.listTemplates(selection)).toEqual([view])
})

test('a missing LUT blocks new templates while legacy migration preserves the recoverable source', async ({ onTestFinished }) => {
  const { file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew()
  const source = join(store.directory, 'luts', 'film.cube')
  const entry = lutTemplate(source)
  await expect(store.saveTemplates([entry])).rejects.toThrow('LUT 文件缺失或损坏')
  await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' })
  const migrated = await store.saveTemplates([entry], 'migrate')
  expect(migrated.missingLuts).toBe(1)
  const [unavailable] = await store.loadTemplates()
  expect(migrated.catalog).toEqual([unavailable])
  expect(adjustmentFilter(unavailable.template.scene.tracks).lutPath).toBeUndefined()
  await expect(store.saveTemplates([], 'migrate')).rejects.toThrow('重新加载')
  await store.saveTemplates([templateEntry('新模板'), unavailable])
  await projectLut(store.directory)
  const [, recovered] = await store.loadTemplates()
  expect(adjustmentFilter(recovered.template.scene.tracks).lutPath).toBe(source)
  await store.saveTemplates([recovered])
  await rm(source)
  const [archived] = await store.loadTemplates()
  expect(await readFile(adjustmentFilter(archived.template.scene.tracks).lutPath!, 'utf8')).toBe(greenCube)
})

test('legacy LUTs migrate on save while missing and broken references survive an unrelated edit', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew('A')
  const source = await projectLut(store.directory)
  const broken = await projectLut(store.directory, 'broken.cube', 'LUT_3D_SIZE 2\n')
  const missing = join(store.directory, 'luts', 'missing.cube')
  const entries = [broken, source, missing, source].map(lutTemplate)
  const original = JSON.stringify(entries)
  await writeFile(file, original)
  await store.createNew('B')
  const listed = await store.listTemplates()
  const loaded = await store.loadTemplates()
  expect(loaded.map((entry) => entry.id)).toEqual(listed.map((entry) => entry.id))
  expect(JSON.stringify(listed)).not.toContain('lutPath')
  expect(await readFile(file, 'utf8')).toBe(original)
  const filters = loaded.map((entry) => adjustmentFilter(entry.template.scene.tracks))
  expect(filters[1].lutPath).toBe(filters[3].lutPath)
  expect(await readFile(filters[1].lutPath!, 'utf8')).toBe(greenCube)
  expect(await readdir(join(store.directory, 'luts'))).toHaveLength(1)
  for (const filter of [filters[0], filters[2]]) {
    expect(filter.lutPath).toBeUndefined()
    expect(filter.lutName).toBeUndefined()
    expect(filter.contrast).toBe(1.2)
  }

  loaded[0].template.scene.name = '改名'
  await store.saveTemplates([templateEntry('新增'), ...loaded])
  await writeFile(broken, redCube)
  await writeFile(missing, redCube)
  await rm(source)
  const reopened = new Store(root)
  await reopened.load()
  const recovered = (await reopened.loadTemplates()).slice(1)
  expect(recovered[0].template.scene.name).toBe('改名')
  for (const [i, item] of recovered.entries()) {
    const path = adjustmentFilter(item.template.scene.tracks).lutPath!
    expect((await readCube(path, reopened.directory)).data[1]).toBe(i % 2)
  }
})

test('template LUTs reject paths outside live Store projects, junctions and hard links', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const project = await store.createNew('A')
  const folder = store.directory
  const valid = await projectLut(folder)
  const other = new Store(join(root, 'other'))
  await other.createNew()
  const external = await projectLut(other.directory)
  const fake = await projectLut(join(root, 'projects', 'fake'))
  await writeFile(join(dirname(dirname(fake)), 'project.json'), JSON.stringify(project))
  const hard = join(folder, 'luts', 'linked.cube')
  await link(external, hard)
  const deleted = await store.createNew('删除')
  const hidden = await projectLut(store.directory)
  await store.createNew('链接')
  const junction = join(store.directory, 'luts')
  await symlink(dirname(external), junction, 'junction')
  await store.createNew('B')
  await store.deleteProject(deleted.id)
  const invalid = [
    external, fake, hard, hidden, join(junction, 'film.cube'), join(folder, 'luts', 'wrong.txt'),
    dirname(valid) + '/sub/../film.cube', valid + ':stream.cube', 'film.cube',
  ].map(lutTemplate)
  await writeFile(join(folder, 'luts', 'wrong.txt'), greenCube)
  await writeFile(file, JSON.stringify(invalid))
  const check = async () => {
    const entries = await store.loadTemplates()
    expect(entries).toHaveLength(invalid.length)
    for (const item of entries) expect(adjustmentFilter(item.template.scene.tracks).lutPath).toBeUndefined()
  }
  await check()
  await store.saveTemplates(invalid)
  await check()
  expect(await readdir(root)).not.toContain('template-luts')
  expect(await readdir(store.directory)).not.toContain('luts')
  expect(await readFile(external, 'utf8')).toBe(greenCube)
})

test('template LUTs reuse identical bytes and never overwrite conflicting archive or project files', async ({ onTestFinished }) => {
  const { root, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew('A')
  const source = await projectLut(store.directory)
  const duplicate = await projectLut(store.directory, 'duplicate.CUBE')
  const hash = createHash('sha256').update(greenCube).digest('hex')
  const archive = join(root, 'template-luts')
  const conflict = join(archive, hash + '.cube')
  await mkdir(archive)
  await writeFile(conflict, redCube)
  const entries = [source, duplicate].map(lutTemplate)
  await store.saveTemplates(entries)
  await store.saveTemplates(entries)
  const target = await store.createNew('B')
  const occupied = await projectLut(store.directory, hash + '.cube', redCube)
  const loaded = await store.loadTemplates()
  const paths = loaded.map((item) => adjustmentFilter(item.template.scene.tracks).lutPath!)
  expect(paths[0]).toBe(paths[1])
  expect(await readFile(paths[0], 'utf8')).toBe(greenCube)
  await store.saveTemplates(loaded)
  for (const item of loaded) {
    expect(await store.listTemplates({ templateId: item.id, projectId: target.id })).toEqual([item])
  }
  expect(await readdir(archive)).toHaveLength(2)
  expect(await readdir(dirname(occupied))).toHaveLength(2)
  expect(await readFile(conflict, 'utf8')).toBe(redCube)
  expect(await readFile(occupied, 'utf8')).toBe(redCube)
})

test('template LUTs isolate corrupted archives and a linked target directory cannot redirect a copy', async ({ onTestFinished }) => {
  const { root, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  await store.createNew('A')
  const entry = lutTemplate(await projectLut(store.directory))
  const plain = templateEntry('普通模板')
  await store.saveTemplates([entry, plain])
  const archive = join(root, 'template-luts')
  const saved = join(archive, (await readdir(archive))[0])
  await store.createNew('B')
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, join(store.directory, 'luts'), 'junction')
  await expect(store.loadTemplates()).rejects.toThrow(/LUT.*重试/)
  expect(await readdir(outside)).toEqual([])
  const target = await store.createNew('C')
  const selection = { templateId: entry.id, projectId: target.id }
  await writeFile(saved, redCube)
  await expect(store.listTemplates(selection)).rejects.toThrow('LUT 文件缺失或损坏')
  const [bad, good] = await store.loadTemplates()
  expect(good).toEqual(plain)
  expect(adjustmentFilter(bad.template.scene.tracks).lutPath).toBeUndefined()
  await store.saveTemplates([bad, good])
  await writeFile(saved, greenCube)
  const [repaired] = await store.listTemplates(selection)
  expect(await readFile(adjustmentFilter(repaired.template.scene.tracks).lutPath!, 'utf8')).toBe(greenCube)
})

test('templates distinguish first use and a deliberately cleared library from data loss', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const entry = templateEntry('标准模板')
  expect(await store.loadTemplates()).toEqual([])
  await store.saveTemplates([entry])
  expect(await new Store(root).loadTemplates()).toEqual([entry])
  const overflow = Array.from({ length: 41 }, (_, i) => ({ ...entry, id: `tpl_${i}` }))
  await expect(store.saveTemplates(overflow)).rejects.toThrow()
  await expect(store.saveTemplates([entry, entry])).rejects.toThrow(/重复/)
  expect(await store.loadTemplates()).toEqual([entry])
  await store.saveTemplates([])
  expect(await new Store(root).loadTemplates()).toEqual([])
  await writeFile(file, '{broken')
  await expect(new Store(root).loadTemplates()).rejects.toThrow(/模板库损坏/)
})

test('a missing closing bracket is recovered without modifying the source until a safe save', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const first = templateEntry('模板 A 引号 " }, { [ ]')
  const second = templateEntry('模板 B')
  const original = JSON.stringify([first]).slice(0, -1)
  await writeFile(file, original)
  await expect(store.saveTemplates([second])).rejects.toThrow(/重新加载/)
  const recovered = await store.loadTemplates()
  expect(recovered).toEqual([first])
  expect(await readFile(file, 'utf8')).toBe(original)
  await store.saveTemplates([second, ...recovered])
  const archives = (await readdir(root)).filter((name) => name.startsWith('templates-damaged-'))
  expect(archives).toHaveLength(1)
  expect(await readFile(join(root, archives[0]), 'utf8')).toBe(original)
  expect(await new Store(root).loadTemplates()).toEqual([second, first])
})

test('a partial library preserves live records and repairs only matching broken IDs before resaving', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const first = templateEntry('仍然有效')
  const damaged = templateEntry('历史版本')
  const last = templateEntry('新增的有效模板')
  await store.saveTemplates([first, damaged, templateEntry('已经删除')])
  const input = [first, { ...damaged, template: null }, null, last, last]
  await writeFile(file, JSON.stringify(input))
  const recovered = await store.loadTemplates()
  expect(recovered).toEqual([first, last, damaged])
  const next = [templateEntry('再保存'), ...recovered]
  await store.saveTemplates(next)
  const archive = (await readdir(root)).find((name) => name.startsWith('templates-damaged-'))!
  expect(JSON.parse(await readFile(join(root, archive), 'utf8'))).toEqual(input)
  expect(await new Store(root).loadTemplates()).toEqual(next)
})

test('a malformed middle entry leaves complete templates on both sides usable', async ({ onTestFinished }) => {
  const { file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const a = templateEntry('模板 A')
  const b = templateEntry('模板 B')
  await writeFile(file, '[' + JSON.stringify(a) + ',{"id":},' + JSON.stringify(b) + ']')
  expect(await store.loadTemplates()).toEqual([a, b])
  const truncated = Buffer.from('  [' + JSON.stringify(a) + ',{"id":"旧')
  await writeFile(file, truncated.subarray(0, -1))
  expect(await store.loadTemplates()).toEqual([a])
})

test('a partial write can cut off the ID of a later template in the latest snapshot', async ({ onTestFinished }) => {
  const { file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const entries = [templateEntry('首条模板'), templateEntry('尾部模板')]
  await store.saveTemplates(entries)
  const bytes = await readFile(file)
  await writeFile(file, bytes.subarray(0, bytes.indexOf(entries[1].id) + 3))
  expect(await store.loadTemplates()).toEqual(entries)
})

test('unrecoverable data and read errors block both loading and direct replacement', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const next = [templateEntry('新模板')]
  for (const bad of ['', '{broken', 'null', '{}', '[{"id":"bad"}]', '[']) {
    await writeFile(file, bad)
    await expect(store.loadTemplates()).rejects.toThrow(/模板库损坏/)
    await expect(store.saveTemplates(next)).rejects.toThrow(/模板库损坏/)
    expect(await readFile(file, 'utf8')).toBe(bad)
  }
  await rm(file)
  await mkdir(file)
  await expect(store.loadTemplates()).rejects.toThrow()
  await expect(store.saveTemplates(next)).rejects.toThrow()
  expect(await readdir(root)).toEqual(['templates.json'])
})

test('permission failures never trigger fallback to an older snapshot or permit a write', async ({ onTestFinished }) => {
  const { file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const first = templateEntry('原始模板')
  await store.saveTemplates([first])
  const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
  vi.mocked(readFile).mockRejectedValueOnce(denied)
  await expect(store.loadTemplates()).rejects.toMatchObject({ code: 'EACCES' })
  vi.mocked(readFile).mockRejectedValueOnce(denied)
  await expect(store.saveTemplates([])).rejects.toMatchObject({ code: 'EACCES' })
  await expect(store.saveTemplates([])).rejects.toThrow(/重新加载/)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([first])
  expect(await store.loadTemplates()).toEqual([first])
})

test('archiving the damaged original is required before replacing the library', async ({ onTestFinished }) => {
  const { root, file, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const entry = templateEntry('原始模板')
  await store.saveTemplates([entry])
  const damaged = Buffer.from([0xff, 0xfe, 0xff])
  await writeFile(file, damaged)
  expect(await store.loadTemplates()).toEqual([entry])
  const next = [templateEntry('新模板'), entry]
  await store.saveTemplates(next)
  const backup = (await readdir(root)).find((name) => name.startsWith('templates-damaged-'))!
  expect(await readFile(join(root, backup))).toEqual(damaged)
  await writeFile(file, damaged)
  expect(await store.loadTemplates()).toEqual(next)
  await rename(join(root, 'template-snapshots'), join(root, 'history'))
  await writeFile(join(root, 'template-snapshots'), 'unavailable')
  await expect(store.saveTemplates([])).rejects.toThrow()
  expect(await readFile(file)).toEqual(damaged)
})

test('template history tracks the latest save, skips corrupt snapshots and keeps twelve versions', async ({ onTestFinished }) => {
  const { root, file, snapshots, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const versions = Array.from({ length: 14 }, (_, i) => templateEntry('版本 ' + i))
  await Promise.all(versions.map((version) => store.saveTemplates([version])))
  const history = (await readdir(snapshots)).sort().reverse()
  expect(history).toHaveLength(12)
  await writeFile(file, '{broken')
  expect(await new Store(root).loadTemplates()).toEqual([versions[13]])
  await writeFile(join(snapshots, history[0]), '[null]')
  expect(await new Store(root).loadTemplates()).toEqual([versions[12]])
  await rm(file)
  expect(await new Store(root).loadTemplates()).toEqual([versions[12]])
})

test('a stale template editor cannot replace a changed library or a first-generation file without backing it up', async ({ onTestFinished }) => {
  const { file, snapshots, store, cleanup } = await templateLibrary()
  onTestFinished(cleanup)
  const first = templateEntry('磁盘上已有的旧版模板')
  expect(await store.loadTemplates()).toEqual([])
  await writeFile(file, JSON.stringify([first]))
  expect(await store.listTemplates()).toEqual([first])
  await expect(store.saveTemplates([])).rejects.toThrow(/重新加载/)
  expect(await store.loadTemplates()).toEqual([first])
  await store.saveTemplates([])
  const history = (await readdir(snapshots)).sort()
  expect(JSON.parse(await readFile(join(snapshots, history[0]), 'utf8'))).toEqual([first])
})
