import { create } from 'zustand'
import type {
  StudioCommand,
  StudioEvent,
  StudioResult,
  SkillView,
  SkillManifest,
  Reference,
  MediaAsset,
} from '@lumia/core-schema'
import { commit, notify, state, add } from '../editor/state'
import { insert } from '@lumia/editor-core'

interface StudioState {
  skills: SkillManifest[]
  active: SkillManifest | null
  view?: SkillView
  source?: Reference
  task?: StudioEvent
  failure?: string
  draft?: string
  note?: { id: string; title?: string; tags?: string; body?: string }
}
export const useStudio = create<StudioState>(() => ({ skills: [], active: null }))
export const change = useStudio.setState
export const studioState = useStudio.getState
export const fileUrl = (id: string, path: string) => 'lumia://skill/' + id + '/' + path
export function invokeStudio(command: StudioCommand, file?: File, quiet = false) {
  return new Promise<StudioResult>((resolve, reject) => {
    const id = crypto.randomUUID()
    if (!quiet && studioState().task) {
      reject(Error('请等待当前任务完成'))
      return
    }
    if (!quiet)
      change({ task: { id, progress: 0, stage: '处理中', status: 'running' }, failure: undefined })
    const cleanup = () => {
      off()
      if (!quiet && studioState().task?.id === id) change({ task: undefined })
    }
    const off = window.lumia.onStudio((e) => {
      if (e.id !== id) return
      if (e.status === 'running') {
        if (!quiet) change({ task: e })
        return
      }
      cleanup()
      if (e.status === 'cancelled') {
        reject(Error('任务已取消'))
        return
      }
      if (e.status === 'failed') {
        reject(Error(e.message || '任务失败'))
        return
      }
      const result = e.result ?? {}
      if (result.notice) notify(result.notice)
      if (result.attached !== undefined && command.action !== 'assets') change({ active: result.attached })
      if (result.skills) change({ skills: result.skills })
      if (result.skill) {
        const view = result.skill
        change((s) => ({
          view,
          skills: [view.manifest, ...s.skills.filter((m) => m.id !== view.manifest.id)],
          draft: undefined,
          note: command.action === 'note' || s.view?.manifest.id !== view.manifest.id ? undefined : s.note,
        }))
      }
      if (result.reference) change({ source: result.reference })
      if (result.candidates && studioState().source)
        change({ source: { ...studioState().source!, candidates: result.candidates } })
      resolve(result)
    })
    Promise.resolve()
      .then(() =>
        command.action==='writeTimeline'?window.lumia.exportTimeline(id,state().project,command.format):file
          ? window.lumia.studioFile(id, file, command.action === 'frame' ? 'cover' : 'reference')
          : window.lumia.studio(id, command),
      )
      .catch((error) => {
        cleanup()
        reject(error)
      })
  })
}
export function failure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  change({ failure: message })
  notify(message)
}
export function studio(command: StudioCommand, file?: File) {
  return invokeStudio(command, file).catch(failure)
}
let saving: Promise<StudioResult> | undefined
export async function saveDraft() {
  if (saving) return saving
  const { view, draft, note, task } = studioState()
  if (!view) return
  const meta = { skillId: view.manifest.id, revision: view.manifest.revision }
  if (note) {
    const entry = view.index.find((e) => e.id === note.id)
    if (!entry) throw Error('找不到正在编辑的凭证')
    const tags =
      note.tags === undefined ? entry.tags : [...new Set(note.tags.split(/[，,、\s]+/).filter(Boolean))]
    if (tags.some((t) => t.length > 80) || tags.length > 50)
      throw Error('最多 50 个标签，每个标签不超过 80 个字')
    saving = invokeStudio(
      {
        action: 'note',
        ...meta,
        evidenceId: entry.id,
        title: note.title?.trim() || entry.title,
        tags,
        note: note.body ?? entry.note,
      },
      undefined,
      !!task,
    )
  } else if (draft !== undefined && view.markdown !== draft) {
    saving = invokeStudio({ action: 'save', ...meta, markdown: draft }, undefined, !!task)
  } else return
  try {
    return await saving
  } finally {
    saving = undefined
  }
}
export function addMedia(media: MediaAsset) {
  const { project, tick } = state()
  const existing = project.assets.find((a) => a.hash === media.hash)
  if (existing) {
    add(existing, tick)
    return
  }
  const ops = insert(project, media, tick)
  const ids = ops.flatMap((op) => (op.type === 'insert' ? [op.clip.id] : []))
  commit('使用技能素材', [{ type: 'addAsset', asset: media }, ...ops], ids)
}
export async function useFile(skillId: string, evidenceId: string, file: string) {
  const result = await studio({ action: 'use', skillId, evidenceId, file })
  if (result?.media) addMedia(result.media)
  return !!result?.media
}
