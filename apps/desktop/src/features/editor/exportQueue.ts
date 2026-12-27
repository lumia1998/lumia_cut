import type { ExportOptions, Job } from '@lumia/core-schema'
import { asSceneProject, scenesOf, uid } from '@lumia/editor-core'
import { renderLayers } from './graphics'
import { isBusy, notify, saveNow, set, state } from './state'
import { flushQueue, setQueue, useExportQueue, type ExportQueueItem } from './exportQueueState'

const getQueue = useExportQueue.getState

let activeRender: AbortController | undefined

function updateItem(id: string, changes: Partial<ExportQueueItem>) {
  const update = changes.status ? setQueue : useExportQueue.setState
  update((s) => ({
    items: s.items.map((item) => item.id === id ? { ...item, ...changes } : item),
  }))
}

function waitForExport(id: string, jobId: string) {
  return new Promise<void>((resolve) => {
    const update = (job: Job) => {
      if (job.id !== jobId) return
      if (isBusy(job)) {
        updateItem(id, { progress: job.progress, stage: job.stage })
        return
      }
      unsubscribe()
      updateItem(id, { status: job.status, progress: job.progress, output: job.output, error: job.message })
      resolve()
    }
    const unsubscribe = window.lumia.onJob(update)
    // Main can report an early failure before the invoke response returns its job ID.
    const current = state().job
    if (current) update(current)
  })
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
  const active = getQueue().items.find((it) => it.status === 'running')
  setQueue({ paused: true })
  activeRender?.abort()
  if (active?.jobId) await window.lumia.cancel(active.jobId).catch(notify)
}

export function retryFailedQueue() {
  let retried = 0
  setQueue((s) => ({
    paused: false,
    items: s.items.map((it) => {
      if (it.status === 'failed' || it.status === 'cancelled') {
        retried++
        return { ...it, status: 'queued', progress: 0, error: undefined, stage: undefined, jobId: undefined }
      }
      return it
    }),
  }))
  if (retried > 0 && !getQueue().running) void startExportQueue()
}

export async function startExportQueue() {
  if (getQueue().running) return
  setQueue({ running: true, paused: false })
  set({ queueActive: true })
  try {
    const folder = getQueue().folder || await window.lumia.exportFolder()
    if (!folder) return
    setQueue({ folder })
    if (!(await saveNow())) return
    const { project } = state()
    const { options } = getQueue()
    const scenes = scenesOf(project)
    while (true) {
      if (getQueue().paused) break
      const next = getQueue().items.find((it) => it.status === 'queued')
      if (!next) break
      if (getQueue().projectId !== project.id || state().project.id !== project.id) {
        updateItem(next.id, { status: 'failed', error: '请打开原工程后重试' })
        continue
      }
      const sc = scenes.find((s) => s.id === next.sceneId)
      if (!sc) {
        updateItem(next.id, { status: 'failed', error: '场景已不存在' })
        continue
      }
      const sceneProj = asSceneProject(project, sc)
      const controller = new AbortController()
      activeRender = controller
      updateItem(next.id, { status: 'running', progress: 0, stage: '渲染图层', error: undefined })
      try {
        await flushQueue()
        controller.signal.throwIfAborted()
        const layers = await renderLayers(sceneProj, controller.signal)
        controller.signal.throwIfAborted()
        const jobId = await window.lumia.exportScene(folder, sceneProj, options, layers)
        updateItem(next.id, { jobId })
        const completion = waitForExport(next.id, jobId)
        if (controller.signal.aborted) await window.lumia.cancel(jobId).catch(notify)
        await completion
      } catch (err) {
        if (controller.signal.aborted) updateItem(next.id, { status: 'cancelled' })
        else updateItem(next.id, { status: 'failed', error: err instanceof Error ? err.message : String(err) })
      } finally {
        activeRender = undefined
        await flushQueue()
      }
    }
    const items = getQueue().items
    const succeeded = items.filter((it) => it.status === 'succeeded').length
    const failed = items.filter((it) => it.status === 'failed').length
    if (!getQueue().paused && (succeeded || failed)) {
      notify(
        failed
          ? `导出队列结束：成功 ${succeeded} 项，失败 ${failed} 项（可点击重试失败项）`
          : `导出队列全部完成（共 ${succeeded} 个场景）`,
        failed ? 'error' : 'ok',
      )
    }
  } catch (error) {
    notify(error)
  } finally {
    setQueue({ running: false })
    set({ queueActive: false })
  }
}
