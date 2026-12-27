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

let pending = Promise.resolve()
let reportFailure: (error: unknown) => void

export function restoreQueue({ project, queue }: OpenedProject, report: (error: unknown) => void) {
  reportFailure = report
  pending = Promise.resolve()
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
  const { projectId, folder, items, paused, options } = useExportQueue.getState()
  // Main serializes these atomic writes. Leave out high-frequency encoder events.
  pending = window.lumia.saveExportQueue({
    projectId, folder, paused, options,
    items: items.map(({ id, sceneId, sceneName, status, error, output }) => ({
      id, sceneId, sceneName, status, error, output,
    })),
  })
  void pending.catch(reportFailure)
}

export async function flushQueue() {
  try {
    await pending
  } catch {
    persist()
    await pending
  }
}

export function setQueue(update: Partial<QueueState> | ((state: QueueState) => Partial<QueueState>)) {
  const state = useExportQueue.getState()
  const changes = typeof update === 'function' ? update(state) : update
  // A number input may temporarily contain an empty or out-of-range value.
  if (changes.options && !exportOptions.safeParse(changes.options).success) return
  useExportQueue.setState(changes)
  if (changes.items || changes.paused !== undefined || changes.options || changes.folder !== undefined) persist()
}
