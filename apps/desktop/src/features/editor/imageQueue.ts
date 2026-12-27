import { create } from 'zustand'
import { uid } from '@lumia/editor-core'
import { notify, registerGeneratedImageJob, state } from './state'

export type ImageBgMode = 'transparent' | 'cutout' | 'original'
export type ImageDestination = 'timeline' | 'library'
export type ImageProvider = 'openai' | 'gemini' | 'magpie'

export interface ImageTaskItem {
  id: string
  projectId: string
  sceneId: string
  at: number
  prompt: string
  provider: ImageProvider
  model?: string
  backgroundMode: ImageBgMode
  destination: ImageDestination
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'retained'
  error?: string
  size?: string
}

interface PersistedImagePrefs {
  provider?: ImageProvider
  model?: string
  backgroundMode?: ImageBgMode
  destination?: ImageDestination
  history?: string[]
  favorites?: string[]
}

const STORAGE_KEY = 'lumiacut.imageStudio.v1'

function loadPrefs(): PersistedImagePrefs {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as PersistedImagePrefs
    return {
      provider: parsed.provider,
      model: typeof parsed.model === 'string' ? parsed.model : '',
      backgroundMode: parsed.backgroundMode ?? 'transparent',
      destination: parsed.destination ?? 'timeline',
      history: Array.isArray(parsed.history) ? parsed.history.filter((s): s is string => typeof s === 'string').slice(0, 20) : [],
      favorites: Array.isArray(parsed.favorites) ? parsed.favorites.filter((s): s is string => typeof s === 'string').slice(0, 30) : [],
    }
  } catch {
    return { model: '', backgroundMode: 'transparent', destination: 'timeline', history: [], favorites: [] }
  }
}

function savePrefs(s: ImageStudioStore) {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        provider: s.provider,
        model: s.model,
        backgroundMode: s.backgroundMode,
        destination: s.destination,
        history: s.history.slice(0, 20),
        favorites: s.favorites.slice(0, 30),
      }),
    )
  } catch {
    // ignore storage errors
  }
}

interface ImageStudioStore {
  provider?: ImageProvider
  model: string
  backgroundMode: ImageBgMode
  destination: ImageDestination
  history: string[]
  favorites: string[]
  tasks: ImageTaskItem[]
  running: boolean
}

const initial = loadPrefs()

export const useImageStudio = create<ImageStudioStore>(() => ({
  provider: initial.provider,
  model: initial.model ?? '',
  backgroundMode: initial.backgroundMode ?? 'transparent',
  destination: initial.destination ?? 'timeline',
  history: initial.history ?? [],
  favorites: initial.favorites ?? [],
  tasks: [],
  running: false,
}))

export function setImagePref(patch: Partial<Pick<ImageStudioStore, 'provider' | 'model' | 'backgroundMode' | 'destination'>>) {
  useImageStudio.setState((s) => {
    const next = { ...s, ...patch }
    savePrefs(next)
    return next
  })
}

export function rememberPrompt(prompt: string) {
  const trimmed = prompt.trim()
  if (!trimmed) return
  useImageStudio.setState((s) => {
    const next = { ...s, history: [trimmed, ...s.history.filter((item) => item !== trimmed)].slice(0, 20) }
    savePrefs(next)
    return next
  })
}

export function toggleFavoritePrompt(prompt: string) {
  const trimmed = prompt.trim()
  if (!trimmed) return
  useImageStudio.setState((s) => {
    const exists = s.favorites.includes(trimmed)
    const favorites = exists ? s.favorites.filter((item) => item !== trimmed) : [trimmed, ...s.favorites].slice(0, 30)
    const next = { ...s, favorites }
    savePrefs(next)
    return next
  })
}

export function inCurrentScene(task: ImageTaskItem) {
  const { project } = state()
  return task.projectId === project.id && task.sceneId === project.sceneId
}

export function clearFinishedImageTasks() {
  useImageStudio.setState((s) => ({
    tasks: s.tasks.filter((t) => !inCurrentScene(t) || (t.status !== 'succeeded' && t.status !== 'retained')),
  }))
}

async function runImageQueue() {
  if (useImageStudio.getState().running) return
  useImageStudio.setState({ running: true })
  try {
    while (true) {
      const next = useImageStudio.getState().tasks.find((t) => t.status === 'queued')
      if (!next) break
      useImageStudio.setState((s) => ({
        tasks: s.tasks.map((t) => (t.id === next.id ? { ...t, status: 'running', error: undefined } : t)),
      }))
      try {
        if (!inCurrentScene(next)) throw Error('工程或场景已切换，剩余生图任务已停止，可返回原场景手动重试')
        const { project } = state()
        const request = window.lumia.generateImage(
          next.provider,
          next.prompt,
          project.settings.proxy,
          {
            transparent: next.backgroundMode === 'transparent',
            backgroundMode: next.backgroundMode,
            ...(next.model ? { model: next.model } : {}),
          },
        )
        const outcome = await registerGeneratedImageJob(request, project, next.at, next.destination)
        useImageStudio.setState((s) => ({
          tasks: s.tasks.map((t) =>
            t.id === next.id
              ? outcome.status === 'failed'
                ? { ...t, status: outcome.generated ? 'retained' : 'failed', error: outcome.message }
                : { ...t, status: 'succeeded', size: outcome.size }
              : t,
          ),
        }))
      } catch (err) {
        // Never auto-retry paid image requests; mark failed and wait for explicit manual retry.
        const msg = err instanceof Error ? err.message : String(err)
        useImageStudio.setState((s) => ({
          tasks: s.tasks.map((t) => (t.id === next.id ? { ...t, status: 'failed', error: msg } : t)),
        }))
        notify(msg)
      }
    }
  } finally {
    useImageStudio.setState({ running: false })
  }
}

export function enqueueImagePrompts(
  prompts: string[],
  config: {
    provider: ImageProvider
    model?: string
    backgroundMode: ImageBgMode
    destination: ImageDestination
  },
) {
  const clean = prompts.map((p) => p.trim()).filter(Boolean)
  if (!clean.length) return
  const { project, tick } = state()
  for (const p of clean) rememberPrompt(p)
  const additions: ImageTaskItem[] = clean.map((prompt) => ({
    id: uid(),
    projectId: project.id,
    sceneId: project.sceneId,
    at: tick,
    prompt,
    provider: config.provider,
    model: config.model,
    backgroundMode: config.backgroundMode,
    destination: config.destination,
    status: 'queued',
  }))
  useImageStudio.setState((s) => ({ tasks: [...s.tasks, ...additions] }))
  void runImageQueue()
}

export function retryFailedImageTasks() {
  let count = 0
  useImageStudio.setState((s) => ({
    tasks: s.tasks.map((t) => {
      if (t.status === 'failed' && inCurrentScene(t)) {
        count++
        return { ...t, status: 'queued', error: undefined }
      }
      return t
    }),
  }))
  if (count > 0) void runImageQueue()
}
