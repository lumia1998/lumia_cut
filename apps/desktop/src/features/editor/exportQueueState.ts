import { create } from 'zustand'
import { exportOptions, type ExportQueue, type OpenedProject } from '@lumia/core-schema'
import { scenesOf } from '@lumia/editor-core'

export type ExportQueueItem = ExportQueue['items'][number] & {
  progress: number
  stage?: string
  jobId?: string
}

interface QueueState extends Omit<ExportQueue, 'items'> {
  items: ExportQueueItem[]
  running: boolean
}

export const useExportQueue = create<QueueState>(() => ({
  projectId: '',
  folder: '',
  items: [],
  running: false,
  paused: false,
  options: {
    codec: 'h264',
    resolution: 1080,
    fps: { num: 60, den: 1 },
    bitrate: 16,
    audio: true,
    hardware: true,
  },
}))

function newSession(report: (error: unknown) => void) {
  return {
    report,
    lifetime: new AbortController(),
    pending: Promise.resolve(),
    active: undefined as AbortController | undefined,
    run: undefined as Promise<void> | undefined,
  }
}

export let queueSession = newSession(() => {})

export function restoreQueue({ project, queue }: OpenedProject, report: (error: unknown) => void) {
  queueSession.lifetime.abort()
  queueSession.active?.abort()
  queueSession = newSession(report)
  if (queue?.projectId !== project.id) queue = undefined
  const names = new Map(scenesOf(project).map((scene) => [scene.id, scene.name]))
  const items = (queue?.items ?? []).map((entry): ExportQueueItem => {
    if (entry.status === 'succeeded') return { ...entry, progress: 1 }
    const sceneName = names.get(entry.sceneId)
    if (!sceneName) return { ...entry, status: 'failed', progress: 0, error: '场景已不存在' }
    if (entry.status === 'running') {
      return { ...entry, sceneName, status: 'failed', progress: 0, error: '上次导出中断，请检查输出目录后重试' }
    }
    return { ...entry, sceneName, progress: 0 }
  })
  const initial = useExportQueue.getInitialState()
  useExportQueue.setState({
    ...initial,
    projectId: project.id,
    folder: queue?.folder ?? '',
    options: queue?.options ?? { ...initial.options, fps: project.fps },
    paused: !!queue?.paused || !!queue?.items.some((item) => item.status === 'running'),
    items,
  })
}

function persist() {
  const session = queueSession
  const { projectId, folder, items, paused, options } = useExportQueue.getState()
  // Main serializes these atomic writes. Leave out high-frequency encoder events.
  async function save() {
    await window.lumia.saveExportQueue({
      projectId, folder, paused, options,
      items: items.map(({ id, sceneId, sceneName, status, startedAt, error, output }) => ({
        id, sceneId, sceneName, status, startedAt, error, output,
      })),
    })
  }
  const pending = save()
  session.pending = pending
  void pending.catch((error) => {
    if (session === queueSession && pending === session.pending) session.report(error)
  })
}

export async function flushQueue() {
  const session = queueSession
  let retried = false
  while (session === queueSession) {
    const writing = session.pending
    try {
      await writing
      if (session === queueSession && writing === session.pending) return
    } catch (error) {
      if (session !== queueSession || writing !== session.pending) continue
      if (retried) throw error
      retried = true
      persist()
    }
  }
  throw Error('工程已切换，请重新打开原工程')
}

export async function stopQueue() {
  const session = queueSession
  if (useExportQueue.getState().running) {
    setQueue({ paused: true })
    if (session.active) {
      session.active.abort()
      await session.run
    }
  }
  await flushQueue()
}

export function setQueue(update: Partial<QueueState> | ((state: QueueState) => Partial<QueueState>)) {
  const state = useExportQueue.getState()
  const changes = typeof update === 'function' ? update(state) : update
  // A number input may temporarily contain an empty or out-of-range value.
  if (changes.options && !exportOptions.safeParse(changes.options).success) return
  useExportQueue.setState(changes)
  if (changes.items || changes.paused !== undefined || changes.options || changes.folder !== undefined) persist()
}
