import type { ExportOptions, Job } from '@lumia/core-schema'
import { asSceneProject, scenesOf, uid } from '@lumia/editor-core'
import { renderLayers } from './graphics'
import { isBusy, notify, saveNow, set, state } from './state'
import { flushQueue, queueSession, setQueue, useExportQueue, type ExportQueueItem } from './exportQueueState'

const getQueue = useExportQueue.getState

export function latestCompletedExport(items: readonly ExportQueueItem[]) {
  let latest: ExportQueueItem | undefined
  for (const item of items) {
    if (item.status !== 'succeeded' || !item.output) continue
    // Equal or missing timestamps preserve the last-in-list fallback for old queues.
    if ((item.startedAt ?? -1) >= (latest?.startedAt ?? -1)) latest = item
  }
  return latest
}

function nextStartTime() {
  // Serial exports finish in start order, even if the clock repeats or moves backwards.
  const latest = latestCompletedExport(getQueue().items)
  return Math.max(Date.now(), (latest?.startedAt ?? -1) + 1)
}

function updateItem(id: string, changes: Partial<ExportQueueItem>) {
  const update = changes.status ? setQueue : useExportQueue.setState
  update((s) => ({
    items: s.items.map((item) => item.id === id ? { ...item, ...changes } : item),
  }))
}

async function runEncoder(id: string, signal: AbortSignal, start: () => Promise<string>) {
  const lifetime = queueSession.lifetime.signal
  let jobId: string | undefined
  let finish!: (job?: Job) => void
  const completion = new Promise<Job | undefined>((resolve) => { finish = resolve })
  const detach = () => finish()
  const cancel = () => {
    if (!jobId) return
    void window.lumia.cancel(jobId).catch((error) => {
      if (!lifetime.aborted) notify(error)
    })
  }
  // Completion can arrive before invoke returns the encoder ID.
  const early = new Map<string, Job>()
  const unsubscribe = window.lumia.onJob((job) => {
    if (job.kind !== 'export' || lifetime.aborted) return
    if (!jobId) {
      if (!isBusy(job)) early.set(job.id, job)
    } else if (job.id === jobId) {
      if (isBusy(job)) updateItem(id, { progress: job.progress, stage: job.stage })
      else finish(job)
    }
  })
  lifetime.addEventListener('abort', detach)
  try {
    jobId = await start()
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    if (lifetime.aborted) return
    updateItem(id, { jobId })
    const job = early.get(jobId) ?? await completion
    if (!job || lifetime.aborted) return
    updateItem(id, {
      status: job.status, progress: job.progress, jobId: undefined, stage: undefined,
      output: job.status === 'succeeded' ? job.output : undefined, error: job.message,
    })
  } finally {
    unsubscribe()
    signal.removeEventListener('abort', cancel)
    lifetime.removeEventListener('abort', detach)
  }
}

export function enqueueScenes(sceneIds: string[], options?: ExportOptions) {
  if (getQueue().running) return 0
  const project = state().project
  const all = scenesOf(project)
  const existing = getQueue().items
  const added: ExportQueueItem[] = []
  for (const id of new Set(sceneIds)) {
    const sc = all.find((s) => s.id === id)
    if (!sc) continue
    if (existing.some((it) => it.sceneId === id && it.status !== 'succeeded')) continue
    added.push({
      id: uid(),
      sceneId: sc.id,
      sceneName: sc.name,
      status: 'queued',
      progress: 0,
    })
  }
  setQueue((s) => ({
    items: [...s.items, ...added],
    ...(options ? { options } : {}),
  }))
  return added.length
}

export function removeQueueItem(id: string) {
  setQueue((s) => ({ items: s.items.filter((it) => it.id !== id || it.status === 'running') }))
}

export function clearFinishedQueue() {
  setQueue((s) => ({
    items: s.items.filter((it) => it.status !== 'succeeded'),
  }))
}

export function pauseQueue() {
  setQueue({ paused: true })
  notify('队列将在当前任务完成后暂停', 'ok')
}

export async function cancelActiveQueueItem() {
  setQueue({ paused: true })
  queueSession.active?.abort()
}

export function retryFailedQueue() {
  const retry = getQueue().items.filter((it) => it.status === 'failed' || it.status === 'cancelled')
  if (retry.length) void startQueue(new Set(retry.map((it) => it.id)))
}

export function startExportQueue() {
  return startQueue()
}

async function startQueue(retryIds?: Set<string>) {
  if (getQueue().running) return
  const session = queueSession
  session.run = runQueue(retryIds)
  await session.run
}

async function runQueue(retryIds?: Set<string>) {
  const session = queueSession
  let restorePause = !!retryIds && getQueue().paused
  setQueue({ running: true, paused: false })
  set({ queueActive: true })
  try {
    const folder = getQueue().folder || await window.lumia.exportFolder()
    if (!folder || session !== queueSession || getQueue().paused) return
    setQueue({ folder })
    if (!(await saveNow()) || session !== queueSession || getQueue().paused) return
    const { project } = state()
    const { options } = getQueue()
    const scenes = scenesOf(project)
    while (session === queueSession && !getQueue().paused) {
      const next = getQueue().items.find((it) => retryIds ? retryIds.has(it.id) : it.status === 'queued')
      if (!next) break
      // Claim once, leaving unstarted retries intact if this run stops early.
      retryIds?.delete(next.id)
      if (getQueue().projectId !== project.id || state().project.id !== project.id) {
        throw Error('请打开原工程后重试')
      }
      const sc = scenes.find((s) => s.id === next.sceneId)
      if (!sc) {
        updateItem(next.id, { status: 'failed', error: '场景已不存在' })
        continue
      }
      const sceneProj = asSceneProject(project, sc)
      const controller = new AbortController()
      session.active = controller
      updateItem(next.id, {
        status: 'running', progress: 0, stage: '渲染图层', startedAt: nextStartTime(),
        error: undefined, output: undefined,
      })
      try {
        await flushQueue()
        controller.signal.throwIfAborted()
        const layers = await renderLayers(sceneProj, controller.signal)
        controller.signal.throwIfAborted()
        await runEncoder(next.id, controller.signal, () => window.lumia.exportScene(folder, sceneProj, options, layers))
      } catch (err) {
        if (session !== queueSession) return
        if (controller.signal.aborted) updateItem(next.id, { status: 'cancelled', stage: undefined })
        else updateItem(next.id, { status: 'failed', stage: undefined, error: err instanceof Error ? err.message : String(err) })
      } finally {
        session.active = undefined
        if (session === queueSession) await flushQueue()
      }
    }
    if (session !== queueSession || getQueue().paused) return
    const items = getQueue().items
    // A retry can finish while unrelated scenes are still waiting for Continue.
    if (items.some((it) => it.status === 'queued')) return
    restorePause = false
    const succeeded = items.filter((it) => it.status === 'succeeded').length
    const failed = items.filter((it) => it.status === 'failed').length
    const cancelled = items.filter((it) => it.status === 'cancelled').length
    if (failed || cancelled) {
      notify(`导出队列结束：成功 ${succeeded} 项，失败 ${failed} 项，取消 ${cancelled} 项（可点击重试失败项）`, 'error')
    } else if (succeeded && succeeded === items.length) {
      notify(`导出队列全部完成（共 ${succeeded} 个场景）`, 'ok')
    }
  } catch (error) {
    if (session === queueSession) {
      setQueue({ paused: true })
      notify(error)
    }
  } finally {
    if (session === queueSession) {
      setQueue(restorePause && !getQueue().paused ? { running: false, paused: true } : { running: false })
      set({ queueActive: false })
    }
  }
}
