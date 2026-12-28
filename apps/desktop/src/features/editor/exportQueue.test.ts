import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { exportQueue, type Desktop, type Job, type OpenedProject } from '@lumia/core-schema'
import { createProject, patch, scenesOf } from '@lumia/editor-core'
import { renderLayers } from './graphics'
import {
  acceptAgent, acceptRecovery, add, changeHistory, commit, dismissRecovery, hydrateLoadedProject, importMedia,
  initialize, restoreSnapshot, saveNow, scene, set, state, switchProject,
} from './state'
import {
  cancelActiveQueueItem, enqueueScenes, latestCompletedExport, pauseQueue, removeQueueItem, retryFailedQueue, startExportQueue,
} from './exportQueue'
import { flushQueue, queueSession, setQueue, stopQueue, useExportQueue } from './exportQueueState'

vi.mock('./graphics', () => ({ renderLayers: vi.fn() }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const queue = useExportQueue.getState
const listeners = new Set<(job: Job) => void>()
const api = {
  importMedia: vi.fn<Desktop['importMedia']>(),
  save: vi.fn<Desktop['save']>(async () => {}),
  checkpoint: vi.fn<Desktop['checkpoint']>(async () => {}),
  discardRecovery: vi.fn(async () => {}),
  restoreRecovery: vi.fn<Desktop['restoreRecovery']>(),
  restoreSnapshot: vi.fn<Desktop['restoreSnapshot']>(),
  saveExportQueue: vi.fn<Desktop['saveExportQueue']>(async () => {}),
  exportFolder: vi.fn(async () => 'exports'),
  exportScene: vi.fn<Desktop['exportScene']>(async () => 'encoder'),
  cancel: vi.fn<Desktop['cancel']>(async () => {}),
  onJob(callback: (job: Job) => void) {
    listeners.add(callback)
    return () => listeners.delete(callback)
  },
}

function emit(id: string, status: Job['status'], output = id + '.mp4') {
  const job: Job = { id, status, kind: 'export', progress: 1, stage: '', output }
  set({ job })
  for (const listener of listeners) listener(job)
}

function rename(name: string) {
  expect(commit('重命名', [{ type: 'rename', name }])).toBe(true)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('window', { lumia: api, setTimeout })
  vi.mocked(renderLayers).mockResolvedValue([])
  hydrateLoadedProject({ project: createProject(), missing: [] })
  set({ message: undefined })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  listeners.clear()
})

test.each(['resolve', 'reject'] as const)('late save %s cannot settle a new project at the same revision', async (outcome) => {
  const first = deferred<void>()
  api.save.mockReturnValueOnce(first.promise)
  rename('旧工程')
  const saving = saveNow()
  await vi.advanceTimersByTimeAsync(0)
  hydrateLoadedProject({ project: createProject(), missing: [] })
  rename('新工程')
  if (outcome === 'reject') first.reject(Error('旧工程保存失败'))
  else first.resolve()
  expect(await saving).toBe(false)
  expect(state().save).toBe('待保存')
  expect(state().message).toBeUndefined()
  expect(await saveNow()).toBe(true)
  expect(api.save).toHaveBeenLastCalledWith(state().project, false)
})

test('saving before a project switch drains edits made during an outstanding write', async () => {
  const first = deferred<void>()
  api.save.mockReturnValueOnce(first.promise)
  rename('第一版')
  const saving = saveNow()
  await vi.advanceTimersByTimeAsync(0)
  rename('最后一版')
  first.resolve()
  expect(await saving).toBe(true)
  expect(api.save).toHaveBeenCalledTimes(2)
  expect(api.save).toHaveBeenLastCalledWith(state().project, false)
  expect(state().save).toBe('已保存')
})

test('an immediate save failure still tries a checkpoint and allows retry', async () => {
  api.save.mockRejectedValueOnce(Error('磁盘被占用'))
  rename('可恢复')
  expect(await saveNow()).toBe(false)
  expect(api.checkpoint).toHaveBeenCalledWith(state().project)
  expect(state().save).toBe('保存失败')
  expect(await saveNow()).toBe(true)
  expect(api.save).toHaveBeenLastCalledWith(state().project, true)
})

async function closeHandler(flushWorkspace: () => Promise<void>) {
  const closeReady = vi.fn<Desktop['closeReady']>(async () => {})
  const onClose = vi.fn<Desktop['onClose']>(() => () => {})
  const lumia = {
    ...api, closeReady, onClose,
    open: async () => ({ project: createProject(), missing: [] }),
    ready: async () => {},
  }
  vi.stubGlobal('window', { lumia, setTimeout, addEventListener: vi.fn() })
  vi.stubGlobal('document', { activeElement: null })
  vi.stubGlobal('HTMLElement', class {})
  await initialize(flushWorkspace)
  return { closeReady, close: onClose.mock.calls[0][0] }
}

test('a synchronous workspace failure during close still saves the project and reports failure', async () => {
  const { closeReady, close } = await closeHandler(() => { throw Error('工作区写入失败') })
  rename('关闭前的修改')
  await close()
  expect(api.save).toHaveBeenCalledWith(state().project, false)
  expect(closeReady).toHaveBeenCalledWith(false)
})

test('a late queue change while closing must finish before the final save acknowledgement', async () => {
  const workspace = deferred<void>()
  const writing = deferred<void>()
  const { closeReady, close } = await closeHandler(() => workspace.promise)
  const closing = close()
  await vi.advanceTimersByTimeAsync(0)
  api.saveExportQueue.mockReturnValueOnce(writing.promise)
  setQueue({ folder: 'last change' })
  workspace.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(closeReady).not.toHaveBeenCalled()
  rename('队列保存中的编辑')
  writing.resolve()
  await closing
  expect(api.save).toHaveBeenCalledWith(state().project, false)
  expect(closeReady).toHaveBeenCalledWith(true)
})

test('closing during recovery waits for the restored project before flushing and acknowledging', async () => {
  const flush = vi.fn(async () => state().project.name)
  const { closeReady, close } = await closeHandler(async () => { await flush() })
  const project = state().project
  const recovery = { savedAt: 'today', project: { ...project, name: '恢复稿', revision: 5 } }
  hydrateLoadedProject({ project, recovery, missing: [] })
  const incoming = deferred<OpenedProject>()
  api.restoreRecovery.mockReturnValueOnce(incoming.promise)
  const restoring = acceptRecovery()
  await vi.advanceTimersByTimeAsync(0)
  expect(state().restoring).toBe(true)
  const closing = close()
  await vi.advanceTimersByTimeAsync(0)
  expect(flush).not.toHaveBeenCalled()
  expect(closeReady).not.toHaveBeenCalled()
  incoming.resolve({ project: { ...recovery.project, revision: 6 }, missing: [] })
  await Promise.all([restoring, closing])
  expect(flush).toHaveResolvedWith('恢复稿')
  expect(api.save).not.toHaveBeenCalled()
  expect(closeReady).toHaveBeenCalledExactlyOnceWith(true)
})

test('snapshot restoration waits for the queue and cancels if the editor changes', async () => {
  const snapshot = '0000000000000000.json'
  set({ modal: 'storage', queueActive: true })
  await restoreSnapshot(snapshot)
  set({ queueActive: false })
  const writing = deferred<void>()
  api.saveExportQueue.mockReturnValueOnce(writing.promise)
  setQueue({ folder: 'pending' })
  const restoring = restoreSnapshot(snapshot)
  await vi.advanceTimersByTimeAsync(0)
  expect(api.restoreSnapshot).not.toHaveBeenCalled()
  rename('恢复过程中继续编辑')
  writing.resolve()
  await restoring
  expect(api.restoreSnapshot).not.toHaveBeenCalled()
  expect(api.save).toHaveBeenLastCalledWith(state().project, false)
})

test('failed discard retains recovery and a late restore cannot reopen the previous draft', async () => {
  const project = state().project
  const recovery = { savedAt: 'today', project: { ...project, revision: 5 } }
  hydrateLoadedProject({ project, recovery, missing: [] })
  api.discardRecovery.mockRejectedValueOnce(Error('恢复文件被占用'))
  await dismissRecovery()
  expect(state().recovery).toEqual(recovery)
  expect(state().message).toContain('被占用')
  const incoming = deferred<OpenedProject>()
  api.restoreRecovery.mockReturnValueOnce(incoming.promise)
  const restoring = acceptRecovery()
  await vi.advanceTimersByTimeAsync(0)
  expect(api.restoreRecovery).toHaveBeenCalledOnce()
  const other = createProject()
  hydrateLoadedProject({ project: other, missing: [] })
  incoming.resolve({ project: recovery.project, missing: [] })
  await restoring
  expect(state().project).toEqual(other)
})

test('recovery rechecks active imports after a queue flush and unlocks on failure', async () => {
  const project = state().project
  const recovery = { savedAt: 'today', project: { ...project, name: '恢复稿', revision: 5 } }
  hydrateLoadedProject({ project, recovery, missing: [] })
  const writing = deferred<void>()
  api.saveExportQueue.mockReturnValueOnce(writing.promise)
  setQueue({ folder: 'pending' })
  const restoring = acceptRecovery()
  await vi.advanceTimersByTimeAsync(0)
  set({ job: { id: 'import', kind: 'import', status: 'running', stage: '', progress: 0 } })
  writing.resolve()
  await restoring
  await acceptRecovery()
  expect(api.restoreRecovery).not.toHaveBeenCalled()
  expect(state().restoring).toBe(false)
  set({ job: undefined })
  api.restoreRecovery.mockRejectedValueOnce(Error('检查点暂时被占用'))
  await acceptRecovery()
  expect(state().restoring).toBe(false)
  expect(state().recovery).toEqual(recovery)
  expect(state().message).toContain('被占用')
  api.restoreRecovery.mockResolvedValueOnce({ project: recovery.project, missing: [] })
  await acceptRecovery()
  expect(state().restoring).toBe(false)
  expect(state().project.name).toBe('恢复稿')
})

test('a second restore or discard cannot race a recovery already in progress', async () => {
  const project = state().project
  const recovery = { savedAt: 'today', project: { ...project, name: '恢复稿', revision: 5 } }
  hydrateLoadedProject({ project, recovery, missing: [] })
  const incoming = deferred<OpenedProject>()
  api.restoreRecovery.mockReturnValue(incoming.promise)
  const restoring = acceptRecovery()
  await vi.advanceTimersByTimeAsync(0)
  const duplicate = acceptRecovery()
  await dismissRecovery()
  incoming.resolve({ project: { ...recovery.project, revision: 6 }, missing: [] })
  await Promise.all([restoring, duplicate])
  expect(api.restoreRecovery).toHaveBeenCalledOnce()
  expect(api.discardRecovery).not.toHaveBeenCalled()
  expect(api.save).not.toHaveBeenCalled()
  expect(state().project.name).toBe('恢复稿')
})

test('a late edit from the previous draft cannot overwrite distinct recovery content', async () => {
  const project = state().project
  const recovery = { savedAt: 'today', project: { ...project, name: '只在恢复稿中', revision: 5 } }
  hydrateLoadedProject({ project, recovery, missing: [] })
  const incoming = deferred<OpenedProject>()
  api.restoreRecovery.mockReturnValueOnce(incoming.promise)
  const restoring = acceptRecovery()
  await vi.advanceTimersByTimeAsync(0)
  expect(commit('过期的编辑', [{ type: 'rename', name: '旧稿' }])).toBe(false)
  await vi.advanceTimersByTimeAsync(2000)
  expect(api.save).not.toHaveBeenCalled()
  incoming.resolve({ project: { ...recovery.project, revision: 6 }, missing: [] })
  await restoring
  expect(state().project).toEqual({ ...recovery.project, revision: 6 })
  expect(api.save).not.toHaveBeenCalled()
  rename('更新的编辑')
  await saveNow()
  expect(state().project).toMatchObject({ name: '更新的编辑', revision: 7 })
  expect(api.save).toHaveBeenCalledExactlyOnceWith(state().project, false)
})

test('the snapshot and outstanding draft are submitted together, including on retry', async () => {
  set({ modal: 'storage' })
  rename('保留的编辑')
  const project = state().project
  const snapshot = '0000000000000000.json'
  api.restoreSnapshot.mockRejectedValueOnce(Error('磁盘空间不足'))
  await restoreSnapshot(snapshot)
  expect(api.restoreSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot, project)
  expect(state().project).toBe(project)
  expect(state().restoring).toBe(false)
  expect(state().save).toBe('保存失败')
  expect(api.checkpoint).toHaveBeenCalledExactlyOnceWith(project)
  const restored = { ...project, name: '最早的备份', revision: 10 }
  api.restoreSnapshot.mockResolvedValueOnce({ project: restored, missing: [] })
  await restoreSnapshot(snapshot)
  expect(api.restoreSnapshot).toHaveBeenLastCalledWith(snapshot, project)
  await vi.advanceTimersByTimeAsync(2000)
  expect(api.save).not.toHaveBeenCalled()
  expect(state().project).toBe(restored)
})

test('a failed switch blocks stale changes, undo and proposals only while the old draft is frozen', async () => {
  rename('切换前')
  await saveNow()
  const project = state().project
  const incoming = deferred<OpenedProject>()
  const switching = switchProject(() => incoming.promise)
  expect(commit('迟到的编辑', [{ type: 'rename', name: '旧稿' }])).toBe(false)
  changeHistory(true)
  expect(() => acceptAgent(patch(project, '改名', [{ type: 'rename', name: 'AI' }]))).toThrow(/工程正在/)
  expect(state().project).toBe(project)
  incoming.reject(Error('读取失败'))
  await expect(switching).rejects.toThrow('读取失败')
  rename('继续编辑')
  expect(state().project.name).toBe('继续编辑')
})

test('close waits for a project switch and blocks edits after the last save acknowledgement starts', async () => {
  const flush = vi.fn(async () => state().project.name)
  const { closeReady, close } = await closeHandler(async () => { await flush() })
  const acknowledged = deferred<void>()
  closeReady.mockReturnValueOnce(acknowledged.promise)
  const incoming = deferred<OpenedProject>()
  const switching = switchProject(() => incoming.promise)
  const closing = close()
  await vi.advanceTimersByTimeAsync(0)
  expect(flush).not.toHaveBeenCalled()
  const next = { ...createProject(), name: '新工程' }
  incoming.resolve({ project: next, missing: [] })
  await switching
  await vi.advanceTimersByTimeAsync(0)
  expect(flush).toHaveResolvedWith('新工程')
  expect(closeReady).toHaveBeenCalledExactlyOnceWith(true)
  expect(commit('迟到的编辑', [{ type: 'rename', name: '旧稿' }])).toBe(false)
  expect(state().project).toBe(next)
  acknowledged.resolve()
  await closing
})

test('a dropped image arriving before its job ID is placed on the timeline before close', async () => {
  const { closeReady, close } = await closeHandler(async () => {})
  const reply = deferred<string>()
  api.importMedia.mockReturnValueOnce(reply.promise)
  const pending = importMedia([], { at: 0, spot: {} })
  const job: Job = {
    id: 'import', kind: 'import', progress: 1, status: 'succeeded', stage: '',
    assets: [{
      id: 'frame', kind: 'image', name: 'image.png', sourcePath: 'image.png', hasAudio: false,
      hash: 'a'.repeat(64), width: 100, height: 100, durationTicks: 360000,
    }],
  }
  for (const listener of listeners) listener(job)
  const closing = close()
  await vi.advanceTimersByTimeAsync(0)
  expect(closeReady).not.toHaveBeenCalled()
  reply.resolve(job.id)
  await Promise.all([pending, closing])
  expect(state().project.tracks.main.clips).toMatchObject([{ assetId: 'frame' }])
  expect(api.save).toHaveBeenCalledExactlyOnceWith(state().project, true)
  expect(closeReady).toHaveBeenCalledExactlyOnceWith(true)
})

test('editing past an offered recovery reserves its revision for the snapshot', async () => {
  const project = state().project
  const recovery = { savedAt: 'today', project: { ...project, revision: 5 } }
  hydrateLoadedProject({ project, recovery, missing: [] })
  rename('新编辑')
  expect(state().project.revision).toBe(6)
  expect(state().recovery).toBeUndefined()
  await vi.advanceTimersByTimeAsync(600)
  expect(api.checkpoint).toHaveBeenCalledWith(state().project)
  rename('继续编辑')
  expect(state().project.revision).toBe(7)
})

test('a stale folder picker cannot start work in a reopened queue, even for the same project', async () => {
  const selection = deferred<string>()
  api.exportFolder.mockReturnValueOnce(selection.promise)
  const project = state().project
  enqueueScenes([project.sceneId])
  const old = startExportQueue()
  hydrateLoadedProject({ project, missing: [] })
  selection.resolve('previous')
  await old
  expect(queue().folder).toBe('')
  expect(state().queueActive).toBe(false)
  expect(api.exportScene).not.toHaveBeenCalled()
})

test('an in-flight layer render cannot fail or start items in another draft', async () => {
  const rendering = deferred<[]>()
  vi.mocked(renderLayers).mockReturnValueOnce(rendering.promise)
  enqueueScenes([state().project.sceneId])
  const old = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  expect(renderLayers).toHaveBeenCalledOnce()
  const project = createProject()
  hydrateLoadedProject({ project, missing: [] })
  enqueueScenes([project.sceneId])
  rendering.resolve([])
  await vi.advanceTimersByTimeAsync(0)
  emit('encoder', 'failed')
  await old
  expect(api.exportScene).not.toHaveBeenCalled()
  expect(queue().items[0].status).toBe('queued')
})

test('queue flush follows the latest pending write and never retries into a different project', async () => {
  const first = deferred<void>()
  const second = deferred<void>()
  api.saveExportQueue.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  setQueue({ folder: 'one' })
  const done = vi.fn()
  const flushing = flushQueue().then(done)
  setQueue({ folder: 'two' })
  first.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(done).not.toHaveBeenCalled()
  second.resolve()
  await flushing
  const old = deferred<void>()
  api.saveExportQueue.mockReturnValueOnce(old.promise)
  setQueue({ folder: 'three' })
  const stale = flushQueue()
  hydrateLoadedProject({ project: createProject(), missing: [] })
  old.reject(Error('旧队列写失败'))
  await expect(stale).rejects.toThrow(/切换/)
  expect(state().message).toBeUndefined()
  expect(api.saveExportQueue).toHaveBeenCalledTimes(3)
})

test('the encoder terminal event can precede both its ID and an unrelated job', async () => {
  enqueueScenes([state().project.sceneId])
  api.exportScene.mockImplementationOnce(async () => {
    emit('encoder', 'succeeded')
    emit('other', 'running')
    return 'encoder'
  })
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  emit('encoder', 'failed')
  await running
  expect(queue().items[0]).toMatchObject({ status: 'succeeded', output: 'encoder.mp4' })
  expect(listeners.size).toBe(0)
})

test('cancel before the job ID pauses the queue and cannot undo a completed delivery', async () => {
  const invoke = deferred<string>()
  api.exportScene.mockReturnValueOnce(invoke.promise)
  enqueueScenes([state().project.sceneId])
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  await cancelActiveQueueItem()
  retryFailedQueue()
  invoke.resolve('encoder')
  await vi.advanceTimersByTimeAsync(0)
  expect(api.cancel).toHaveBeenCalledWith('encoder')
  emit('encoder', 'succeeded')
  await running
  expect(queue().paused).toBe(true)
  expect(queue().items[0].status).toBe('succeeded')
  expect(listeners.size).toBe(0)
})

test.each(['succeeded', 'failed'] as const)('resuming after cancellation reports the cancelled item when the next job %s', async (status) => {
  const project = createProject()
  const second = scenesOf(createProject())[0]
  project.otherScenes.push(second)
  hydrateLoadedProject({ project, missing: [] })
  enqueueScenes([project.sceneId, second.id])
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  await cancelActiveQueueItem()
  emit('encoder', 'cancelled')
  await running
  const saved = api.saveExportQueue.mock.calls.at(-1)![0]
  hydrateLoadedProject({ project, queue: saved, missing: [] })
  const resumed = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  emit('encoder', status)
  await resumed
  expect(queue().items.map((item) => item.status)).toEqual(['cancelled', status])
  expect(state().message).toContain(status === 'succeeded' ? '成功 1 项，失败 0 项，取消 1 项' : '成功 0 项，失败 1 项，取消 1 项')
  expect(state().messageTone).toBe('error')
})

function enqueueTwoScenes() {
  add('text')
  const first = state().project.sceneId
  scene('new')
  add('text')
  const second = state().project.sceneId
  enqueueScenes([first, second])
  return [first, second]
}

function savedQueue() {
  const snapshot = api.saveExportQueue.mock.calls.at(-1)![0]
  return exportQueue.parse(JSON.parse(JSON.stringify(snapshot)))
}

async function retryFirstInNewFolder() {
  const [first, second] = enqueueTwoScenes()
  api.exportScene.mockRejectedValueOnce(Error('输出失败')).mockImplementationOnce(async () => {
    emit('original', 'succeeded', 'exports/B.mp4')
    return 'original'
  })
  await startExportQueue()
  expect(latestCompletedExport(queue().items)?.sceneId).toBe(second)
  hydrateLoadedProject({ project: state().project, missing: [], queue: savedQueue() })
  setQueue({ folder: 'review' })
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  return [first, second]
}

test('Open Folder follows the latest retry across restarts with the same clock reading', async () => {
  const now = Date.now()
  const [first, second] = await retryFirstInNewFolder()
  emit('encoder', 'succeeded', 'review/A.mp4')
  await queueSession.run
  const saved = savedQueue()
  expect(saved.items.map((item) => item.sceneId)).toEqual([first, second])
  expect(Date.now()).toBe(now)
  expect(saved.items[0].startedAt).toBeGreaterThan(saved.items[1].startedAt!)
  const latest = { id: saved.items[0].id, output: 'review/A.mp4' }
  expect(latestCompletedExport(queue().items)).toMatchObject(latest)
  hydrateLoadedProject({ project: state().project, missing: [], queue: saved })
  expect(latestCompletedExport(queue().items)).toMatchObject(latest)
  removeQueueItem(latest.id)
  expect(latestCompletedExport(queue().items)?.output).toBe('exports/B.mp4')
})

test('Open Folder can recover a published retry before the renderer receives its terminal event', async () => {
  await retryFirstInNewFolder()
  const running = queueSession.run
  const published = savedQueue()
  expect(published.items[0].status).toBe('running')
  // Store.completeExport publishes the path on the running entry before sending the job event.
  published.items[0].status = 'succeeded'
  published.items[0].output = 'review/A.mp4'
  hydrateLoadedProject({ project: state().project, missing: [], queue: published })
  await running
  expect(latestCompletedExport(queue().items)?.output).toBe('review/A.mp4')
})

test('legacy queues fall back to the last successful item with an output', () => {
  enqueueTwoScenes()
  const legacy = savedQueue()
  legacy.items[0].status = 'succeeded'
  legacy.items[0].output = 'A.mp4'
  legacy.items[1].status = 'succeeded'
  legacy.items[1].output = 'B.mp4'
  hydrateLoadedProject({ project: state().project, missing: [], queue: exportQueue.parse(legacy) })
  expect(latestCompletedExport(queue().items)?.output).toBe('B.mp4')
  legacy.items[1].status = 'failed'
  hydrateLoadedProject({ project: state().project, missing: [], queue: legacy })
  expect(latestCompletedExport(queue().items)?.output).toBe('A.mp4')
  legacy.items[1].status = 'succeeded'
  delete legacy.items[1].output
  hydrateLoadedProject({ project: state().project, missing: [], queue: legacy })
  expect(latestCompletedExport(queue().items)?.output).toBe('A.mp4')
  removeQueueItem(legacy.items[0].id)
  expect(latestCompletedExport(queue().items)).toBeUndefined()
})

test.each(['failed', 'cancelled'] as const)('pausing a retry keeps an unclaimed %s item retryable after reload', async (status) => {
  const [first, second] = enqueueTwoScenes()
  api.exportScene.mockRejectedValueOnce(Error('首项失败'))
  if (status === 'failed') api.exportScene.mockRejectedValueOnce(Error('第二项素材缺失'))
  else api.exportScene.mockImplementationOnce(async () => {
    emit('stop', 'cancelled')
    return 'stop'
  })
  await startExportQueue()
  const unclaimed = savedQueue().items[1]
  expect(unclaimed.status).toBe(status)
  const options = { ...queue().options, audio: false }
  setQueue({ folder: 'review', options })
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  const during = savedQueue()
  pauseQueue()
  emit('encoder', 'succeeded')
  await queueSession.run
  const saved = savedQueue()
  expect(during.items[1]).toEqual(unclaimed)
  expect(saved).toMatchObject({ paused: true, items: [{ status: 'succeeded' }, unclaimed] })
  hydrateLoadedProject({ project: state().project, missing: [], queue: saved })
  api.exportScene.mockImplementation(async (_, project) => {
    emit(project.sceneId, 'succeeded')
    return project.sceneId
  })
  retryFailedQueue()
  await queueSession.run
  expect(api.exportScene.mock.calls.map(([, p]) => p.sceneId)).toEqual([first, second, first, second])
  expect(api.exportScene).toHaveBeenLastCalledWith('review', expect.objectContaining({ sceneId: second }), options, [])
  expect(queue().items.map((item) => item.status)).toEqual(['succeeded', 'succeeded'])
})

test('Continue after cancelling a retry only exports ordinary queued scenes with the new settings', async () => {
  const [first, second] = enqueueTwoScenes()
  api.exportScene.mockRejectedValueOnce(Error('首项失败')).mockRejectedValueOnce(Error('素材缺失'))
  await startExportQueue()
  scene('new')
  add('text')
  const third = state().project.sceneId
  enqueueScenes([third])
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  await cancelActiveQueueItem()
  emit('encoder', 'cancelled')
  await queueSession.run
  hydrateLoadedProject({ project: state().project, missing: [], queue: savedQueue() })
  setQueue({ folder: 'other', options: { ...queue().options, audio: false } })
  api.exportScene.mockImplementation(async (_, project) => {
    emit(project.sceneId, 'succeeded')
    return project.sceneId
  })
  await startExportQueue()
  expect(api.exportScene.mock.calls.map(([, p]) => p.sceneId)).toEqual([first, second, first, third])
  expect(queue().items).toMatchObject([
    { status: 'cancelled' }, { status: 'failed', error: '素材缺失' }, { status: 'succeeded' },
  ])
  api.exportScene.mockRejectedValueOnce(Error('磁盘已满'))
  retryFailedQueue()
  await queueSession.run
  expect(api.exportScene.mock.calls.slice(4).map(([, p]) => p.sceneId)).toEqual([first, second])
  expect(queue().items[0]).toMatchObject({ status: 'failed', error: '磁盘已满' })
})

test.each(['failed', 'cancelled', 'interrupted'] as const)('retry after %s and reload leaves paused scenes for Continue', async (status) => {
  const [first, second] = enqueueTwoScenes()
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  if (status !== 'interrupted') {
    if (status === 'cancelled') await cancelActiveQueueItem()
    else pauseQueue()
    emit('encoder', status)
    await running
  }

  const saved = api.saveExportQueue.mock.calls.at(-1)![0]
  hydrateLoadedProject({ project: state().project, missing: [], queue: saved })
  await running
  setQueue({ folder: 'review', options: { ...saved.options, audio: false } })
  api.exportScene.mockImplementation(async (_, project) => {
    emit(project.sceneId, 'succeeded')
    return project.sceneId
  })
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  expect(api.exportScene.mock.calls.map(([folder, p, options]) => [folder, p.sceneId, options.audio])).toEqual([
    ['exports', first, true], ['review', first, false],
  ])
  expect(api.saveExportQueue.mock.calls.at(-1)![0]).toMatchObject({
    paused: true, items: [{ status: 'succeeded' }, saved.items[1]],
  })
  setQueue({ folder: saved.folder, options: saved.options })
  await startExportQueue()
  expect(api.exportScene).toHaveBeenCalledTimes(3)
  expect(api.exportScene).toHaveBeenLastCalledWith('exports', expect.objectContaining({ sceneId: second }), saved.options, [])
})

test('retry does not consume a new request for a previously delivered scene', async () => {
  const [delivered, failed] = enqueueTwoScenes()
  api.exportScene.mockImplementationOnce(async () => {
    emit('finished', 'succeeded')
    return 'finished'
  }).mockRejectedValueOnce(Error('输出目录不存在'))
  await startExportQueue()
  const original = queue().items[0]
  expect(enqueueScenes([delivered, delivered, failed])).toBe(1)
  api.exportScene.mockRejectedValueOnce(Error('磁盘空间不足'))
  retryFailedQueue()
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  expect(api.exportScene.mock.calls.map(([, project]) => project.sceneId)).toEqual([delivered, failed, failed])
  expect(queue().items).toMatchObject([original, { status: 'failed', error: '磁盘空间不足' }, { status: 'queued' }])
  expect(queue().running).toBe(false)
})

test('a project save failure before retry keeps the original failure available after reload', async () => {
  add('text')
  const project = state().project
  enqueueScenes([project.sceneId])
  api.exportScene.mockRejectedValueOnce(Error('输出目录不存在'))
  await startExportQueue()
  const failed = api.saveExportQueue.mock.calls.at(-1)![0].items[0]
  expect(failed).toMatchObject({ status: 'failed', error: '输出目录不存在' })
  rename('修改后重试')
  api.save.mockRejectedValueOnce(Error('工程保存失败'))
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  expect(api.exportScene).toHaveBeenCalledOnce()
  const saved = api.saveExportQueue.mock.calls.at(-1)![0]
  hydrateLoadedProject({ project, missing: [], queue: saved })
  expect(queue().items).toMatchObject([failed])
})

test('a cancellation from the job notification also gets a queue summary', async () => {
  enqueueScenes([state().project.sceneId])
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  emit('encoder', 'cancelled')
  await running
  expect(state().message).toContain('取消 1 项')
  expect(state().messageTone).toBe('error')
})

test('closing during encoding waits for cancellation and persists a resumable queue', async () => {
  enqueueScenes([state().project.sceneId])
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  const stopping = stopQueue()
  expect(api.cancel).toHaveBeenCalledWith('encoder')
  emit('encoder', 'cancelled')
  await Promise.all([running, stopping])
  expect(api.saveExportQueue.mock.calls.at(-1)?.[0]).toMatchObject({
    paused: true, items: [{ status: 'cancelled', output: undefined }],
  })
  expect(listeners.size).toBe(0)
  api.exportScene.mockImplementationOnce(async () => {
    emit('retry', 'succeeded')
    return 'retry'
  })
  retryFailedQueue()
  await vi.advanceTimersByTimeAsync(0)
  expect(queue().items[0]).toMatchObject({ status: 'succeeded', output: 'retry.mp4' })
  expect(state().message).toContain('导出队列全部完成')
  expect(state().messageTone).toBe('ok')
})

test('reopening during encoding cancels the old encoder and detaches its listener', async () => {
  enqueueScenes([state().project.sceneId])
  const running = startExportQueue()
  await vi.advanceTimersByTimeAsync(0)
  const foreign = queue()
  hydrateLoadedProject({ project: createProject(), queue: foreign, missing: [] })
  await running
  expect(api.cancel).toHaveBeenCalledWith('encoder')
  expect(listeners.size).toBe(0)
  expect(queue().items).toEqual([])
  expect(queue().folder).toBe('')
})

test('queue persistence failures block encoding and retain retryable state', async () => {
  api.saveExportQueue.mockImplementation(() => { throw Error('无法写入队列') })
  enqueueScenes([state().project.sceneId])
  await startExportQueue()
  expect(api.exportScene).not.toHaveBeenCalled()
  expect(queue().paused).toBe(true)
  expect(queue().items[0].status).toBe('failed')
  await expect(flushQueue()).rejects.toThrow(/无法写入队列/)
  api.saveExportQueue.mockResolvedValue()
  await flushQueue()
  expect(api.saveExportQueue.mock.calls.at(-1)?.[0].items[0].status).toBe('failed')
})
