import { create } from 'zustand'
import { renderLayers } from './graphics'
import {
  History,
  cut,
  dropAssets,
  duplicate,
  insert,
  apply,
  patch,
  remove,
  replace,
  uid,
  type DropSpot,
} from '@lumia/editor-core'
import {
  allClips,
  duration,
  frame,
  lanes,
  snapFrame,
  type BlendMode,
  type Desktop,
  type Clip,
  type Job,
  type MediaAsset,
  type Project,
  type Scene,
  type PatchProposal,
  type TimelineOperation as Op,
} from '@lumia/core-schema'

declare global {
  interface Window {
    lumia: Desktop
  }
}
export type Panel = 'ai' | 'properties'
export type Popup =
  | 'settings'
  | 'export'
  | 'import'
  | 'errors'
  | 'bookmark'
  | 'ai'
  | 'online'
  | 'cover'
  | 'exchange'
  | 'projects'
  | 'licenses'
  | 'shortcuts'
  | 'script2video'
  | 'styleCompare'
  | null
interface State {
  project: Project
  selected: string[]
  draggingAsset?: MediaAsset
  tick: number
  playing: boolean
  undo: boolean
  redo: boolean
  panel: Panel
  modal: Popup
  job?: Job
  save: '已保存' | '待保存' | '保存中' | '保存失败'
  message?: string
  messageTone?: 'error' | 'ok'
  bookmarkId?: string
  zoom: number
  mediaVersion: number
  missing: string[]
  copiedStyle?: Partial<Clip>
}
export const useEditor = create<State>(() => ({}) as State)
export const set = useEditor.setState
export const state = useEditor.getState
let history: History
let timer: number
let messageTimer: number
let important = false
let saved = -1
let pending = Promise.resolve(true)
export function copyClipAttributes(item: Clip) {
  const style: Record<string, unknown> = { transform: { ...item.transform } }
  for (const key of ['filter', 'crop', 'blendMode', 'mask', 'chromaKey', 'flipH', 'flipV', 'transitionIn', 'transitionOut', 'audioFx', 'audioFade', 'enhance'] as const) {
    if (key in item && item[key as keyof Clip] !== undefined) {
      style[key] = structuredClone(item[key as keyof Clip])
    }
  }
  set({ copiedStyle: style as Partial<Clip> })
  notify('已复制片段属性（变换 / 滤镜 / 转场 / 音频效果）', 'ok')
}

export function pasteClipAttributes(target: Clip) {
  const copied = state().copiedStyle
  if (!copied) return notify('请先复制一个片段的属性')
  const next: Record<string, unknown> = { ...target }
  if (copied.transform) next.transform = { ...copied.transform }
  const visualKeys = ['filter', 'crop', 'blendMode', 'mask', 'chromaKey', 'flipH', 'flipV', 'transitionIn', 'transitionOut', 'enhance'] as const
  const audioKeys = ['audioFx', 'audioFade'] as const
  if (target.kind !== 'audio') {
    for (const k of visualKeys) {
      if (k in copied) next[k] = structuredClone(copied[k as keyof typeof copied])
    }
  }
  if (target.kind === 'video' || target.kind === 'audio') {
    for (const k of audioKeys) {
      if (k in copied) next[k] = structuredClone(copied[k as keyof typeof copied])
    }
  }
  if (commit('粘贴片段属性', [replace(next as Clip)])) {
    notify('已粘贴片段属性', 'ok')
  }
}

export function notify(error: unknown, tone?: 'error' | 'ok') {
  clearTimeout(messageTimer)
  const text = error instanceof Error ? error.message : String(error)
  const inferred =
    tone ??
    (!(error instanceof Error) &&
    /^(?:凭证已保存|字幕已导出|技能包已导出|配方已导出|已导入风格配方|技能已重命名|技能已删除|凭证已删除|技巧标注已保存|音轨已导出|音轨已加入语义索引|已加入语义索引|封面已保存|任务已取消|已添加内置音效|已批量更新字幕样式|密钥已保存|已切换工程|已新建工程|已分离音频)/.test(
      text,
    )
      ? 'ok'
      : 'error')
  set({ message: text, messageTone: inferred })
  messageTimer = window.setTimeout(() => set({ message: undefined, messageTone: undefined }), 6000)
}

export function hydrateLoadedProject(result: { project: Project; warning?: string; missing: string[] }) {
  clearTimeout(timer)
  history = new History(result.project)
  saved = result.project.revision
  important = false
  set({
    project: result.project,
    selected: [],
    tick: 0,
    playing: false,
    undo: false,
    redo: false,
    panel: 'ai',
    modal: null,
    save: '已保存',
    mediaVersion: state().mediaVersion + 1,
    missing: result.missing,
  })
  if (result.warning) notify(result.warning)
  if (result.missing.length) void window.lumia.restoreMedia(result.missing).catch(notify)
}

export function saveNow() {
  clearTimeout(timer)
  pending = pending.then(write)
  return pending
}
async function write() {
  try {
    const p = state().project
    if (saved === p.revision) return true
    set({ save: '保存中' })
    const snapshot = important
    important = false
    await window.lumia.save(p, snapshot)
    saved = p.revision
    if (state().project.revision === saved) set({ save: '已保存' })
    return true
  } catch (error) {
    important = true
    set({ save: '保存失败' })
    notify(error)
    return false
  }
}
function publish(project: Project, selected = state().selected) {
  const ids = new Set(allClips(project.tracks).map((c) => c.id))
  const selection = selected.filter((id) => ids.has(id))
  const changeScene = project.sceneId !== state().project.sceneId
  set({
    project,
    selected: selection,
    save: '待保存',
    undo: history.canUndo,
    redo: history.canRedo,
    tick: changeScene ? 0 : state().tick,
    playing: false,
    panel: selection.length ? 'properties' : state().panel,
  })
  clearTimeout(timer)
  timer = window.setTimeout(() => void saveNow(), 2000)
}
export function commit(name: string, ops: Op[], selected?: string[], group?: string) {
  if (!ops.length) return false
  try {
    const p = history.commit(patch(state().project, name, ops), group)
    important ||= ops.some((op) => ['remove', 'switchScene', 'newScene', 'deleteScene', 'addAsset'].includes(op.type))
    publish(p, selected)
    return true
  } catch (error) {
    notify(error)
    return false
  }
}
export function changeHistory(reverse: boolean) {
  if (reverse ? history.canUndo : history.canRedo) publish(reverse ? history.undo() : history.redo())
}
export function acceptAgent(change: PatchProposal) {
  const next = history.commit(change, 'agent:' + change.id)
  important = true
  publish(next)
  set({ panel: 'ai' })
}
export function seek(tick: number, pause = true) {
  const { project } = state()
  set({
    tick: snapFrame(Math.min(tick, 86400 * 120000), project.fps),
    ...(pause ? { playing: false } : {}),
  })
}
export function toggle() {
  const { project, tick, playing } = state()
  const end = duration(project.tracks)
  if (end) set({ playing: !playing, tick: tick >= end ? 0 : tick })
}
export function choose(ids: string[]) {
  set({ selected: ids, ...(ids.length ? { panel: 'properties' as const } : {}) })
}
export function add(source: MediaAsset | 'text' | 'shape', at?: number, spot?: DropSpot) {
  const { project: p, tick } = state()
  const offset =
    at ??
    (typeof source !== 'string' && source.kind === 'video'
      ? Math.max(tick, ...p.tracks.main.clips.map((c) => c.end))
      : tick)
  try {
    const ops = insert(p, source, offset, spot)
    const selected = ops.flatMap((op) => (op.type === 'insert' ? [op.clip.id] : []))
    if (commit('添加片段', ops, selected)) seek(offset)
  } catch (error) {
    notify(error)
  }
}
export function update(clip: Clip, group?: string) {
  commit('修改属性', [replace(clip)], undefined, group)
}
export function edit(action: 'delete' | 'copy' | 'left' | 'right' | 'split') {
  const { project: p, selected, tick } = state()
  const items = allClips(p.tracks).filter((c) => selected.includes(c.id))
  try {
    if (action === 'delete') commit('删除', remove(p, selected), [])
    else if (action === 'copy') {
      const ops = duplicate(p, selected)
      const clips = ops.flatMap((op) => (op.type === 'insert' ? [op.clip] : []))
      if (
        commit(
          '复制',
          ops,
          clips.map((c) => c.id),
        )
      )
        seek(Math.min(...clips.map((c) => c.start)))
    } else {
      const ops = items.flatMap((c) => cut(c, tick, action))
      if (!ops.length) return notify('请将播放头移到所选片段内')
      commit(action === 'split' ? '分割' : '裁剪', ops)
    }
  } catch (error) {
    notify(error)
  }
}
export function bookmark(id?: string) {
  set({ bookmarkId: id, modal: 'bookmark' })
}
export function scene(id: string) {
  const p = state().project
  if (p.sceneId === id) return
  commit(
    '切换场景',
    [
      id === 'new'
        ? { type: 'newScene', id: uid(), name: '场景 ' + (p.otherScenes.length + 2) }
        : { type: 'switchScene', id },
    ],
    [],
  )
}
interface TimelineDrop {
  at: number
  spot: DropSpot
}
export type StickerOutcome =
  | { status: 'applied'; revision: number }
  | { status: 'saved' }
  | { status: 'failed'; message: string }
const pendingDrops = new Map<string, TimelineDrop & { sceneId: string }>()
const pendingStickers = new Map<
  string,
  {
    revision: number
    at: number
    id?: string
    blendMode?: BlendMode
    done?: (result: StickerOutcome) => void
    collect?: (job: Job) => void
  }
>()
export async function placeSticker() {
  const { project, tick } = state()
  try {
    const id = await window.lumia.sticker(project.settings.proxy)
    if (id) pendingStickers.set(id, { revision: project.revision, at: tick })
  } catch (error) {
    notify(error)
  }
}
export async function requestSticker(change: PatchProposal, done?: (result: StickerOutcome) => void) {
  const op = change.operations[0]
  const { project } = state()
  if (op.type !== 'generateSticker' || change.baseRevision !== project.revision) throw Error('贴纸提案已过期')
  const id = await window.lumia.generateImage(op.provider, op.prompt, project.settings.proxy, {
    transparent: op.transparent,
    ...(op.model ? { model: op.model } : {}),
  })
  pendingStickers.set(id, {
    revision: project.revision,
    at: op.at,
    id: change.id,
    blendMode: op.blendMode,
    done,
  })
}
export async function prepareSticker(op: Extract<Op, { type: 'generateSticker' }>, project: Project) {
  const id = await window.lumia.generateImage(op.provider, op.prompt, project.settings.proxy, {
    transparent: op.transparent, model: op.model,
  })
  return collectMedia(id, project)
}
function collectMedia(id: string, project: Project) {
  return new Promise<MediaAsset>((resolve, reject) => {
    pendingStickers.set(id, {
      revision: project.revision,
      at: 0,
      collect: (job) => {
        if (job.status === 'succeeded' && job.assets?.length) resolve(job.assets[0])
        else reject(Error(job.message ?? '素材生成已取消'))
      },
    })
  })
}
export async function compound(refresh = false) {
  const { project, selected, job } = state()
  if (isBusy(job)) return notify('请等待当前任务完成')
  try {
    const clips = allClips(project.tracks).filter((clip) => selected.includes(clip.id))
    if (!refresh && clips.length < 2) throw Error('请先选中至少两个片段')
    const start = refresh ? 0 : Math.min(...clips.map((clip) => clip.start))
    const child: Scene = {
      id: refresh ? project.sceneId : uid(),
      name: refresh ? project.sceneName : '复合片段 ' + (project.otherScenes.length + 1),
      tracks: structuredClone(project.tracks), bookmarks: [],
    }
    if (!refresh) {
      for (const lane of lanes(child.tracks)) {
        lane.clips = lane.clips.filter((clip) => selected.includes(clip.id))
        if (lane.clips.length && (lane.locked || lane.hidden)) throw Error('请先解锁并显示所选轨道')
        lane.id = uid()
        lane.clips = lane.clips.map((clip) => ({
          ...clip, id: uid(), trackId: lane.id, start: clip.start - start, end: clip.end - start,
        }))
      }
      child.tracks.overlay = child.tracks.overlay.filter((lane) => lane.clips.length)
      child.tracks.audio = child.tracks.audio.filter((lane) => lane.clips.length)
    }
    const subproject = { ...project, sceneId: child.id, sceneName: child.name, tracks: child.tracks, otherScenes: [] }
    const layers = await renderLayers(subproject)
    if (state().project !== project) throw Error('工程已更新，请重试')
    const media = await collectMedia(await window.lumia.compound(subproject, layers), project)
    if (state().project !== project) throw Error('工程已更新，请重试')
    if (refresh) {
      if (commit('更新复合片段', [{ type: 'refreshCompound', asset: media }])) notify('已更新父场景', 'ok')
      return
    }
    const ops: Op[] = [
      { type: 'addScene', scene: child }, { type: 'addAsset', asset: media },
      ...clips.map((clip): Op => ({ type: 'remove', id: clip.id })),
    ]
    const interim = apply(project, patch(project, '创建子场景', ops))
    const additions = insert(interim, media, start)
    commit('创建复合片段', [...ops, ...additions], additions.flatMap((op) => op.type === 'insert' ? [op.clip.id] : []))
  } catch (error) { notify(error) }
}
export async function importMedia(files: File[] = [], drop?: TimelineDrop) {
  const { project, job } = state()
  if (isBusy(job)) return notify('请等待当前任务完成')
  set({ modal: null })
  try {
    const id = await window.lumia.importMedia(files, project.settings.proxy)
    if (id && drop) pendingDrops.set(id, { ...drop, sceneId: project.sceneId })
  } catch (error) {
    notify(error)
  }
}
export async function relink(asset: MediaAsset) {
  const { project } = state()
  try {
    const replacement = await window.lumia.relink(asset.id, project.settings.proxy)
    if (!replacement) return
    if (project !== state().project) throw Error('工程已更新，请重新链接')
    if (commit('重新链接素材', [{ type: 'relink', id: asset.id, asset: replacement }])) {
      set({ missing: state().missing.filter((id) => id !== asset.id), mediaVersion: state().mediaVersion + 1 })
      notify('已重新链接 ' + replacement.name, 'ok')
    }
  } catch (error) { notify(error) }
}
export function isBusy(job?: Job) {
  return job?.status === 'running' || job?.status === 'queued'
}
export function shortcut(e: KeyboardEvent) {
  const { modal, project: p, tick } = state()
  if (modal) return
  if (document.querySelector('.studio')) return
  const ctrl = e.ctrlKey || e.metaKey
  const key = e.key.toLowerCase()
  if (ctrl && key === 's') {
    e.preventDefault()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    void saveNow()
    return
  }
  if ((e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable]')) return
  if (ctrl && key === 'z') changeHistory(!e.shiftKey)
  else if (ctrl && key === 'y') changeHistory(false)
  else if (ctrl && key === 'i') set({ modal: 'import' })
  else if (ctrl && key === 'e') set({ modal: 'export' })
  else if (ctrl && key === 'd') edit('copy')
  else if (ctrl && key === 'a') choose(allClips(p.tracks).map((c) => c.id))
  else if (key === 'delete' || key === 'backspace') edit('delete')
  else if (key === ' ' && !(e.target as HTMLElement)?.closest('button:focus-visible:not(.clip)')) toggle()
  else if (key === 'arrowleft' || key === 'arrowright')
    seek(tick + frame(p.fps) * (key === 'arrowleft' ? -1 : 1))
  else if (key === 'home') seek(0)
  else if (key === 'end') seek(duration(p.tracks))
  else if (key === 'escape') choose([])
  else if (key === 'b') edit('split')
  else if (key === 'm') bookmark()
  else return
  e.preventDefault()
}
export async function initialize(flushWorkspace?: () => Promise<unknown>) {
  const result = await window.lumia.open()
  history = new History(result.project)
  saved = result.project.revision
  set({
    project: result.project,
    selected: [],
    tick: 0,
    playing: false,
    undo: false,
    redo: false,
    panel: 'ai',
    modal: null,
    zoom: 84,
    save: '已保存',
    mediaVersion: 0,
    missing: result.missing,
  })
  if (result.warning) notify(result.warning)
  window.lumia.onJob((job) => {
    set({ job })
    const drop = pendingDrops.get(job.id)
    const sticker = pendingStickers.get(job.id)
    if (!isBusy(job)) pendingStickers.delete(job.id)
    if (!isBusy(job)) pendingDrops.delete(job.id)
    if (sticker?.collect && !isBusy(job)) {
      sticker.collect(job)
      if (job.status === 'succeeded') set({ job: undefined })
      return
    }
    if (job.status === 'succeeded' && job.kind === 'import' && !job.assets) {
      set({ missing: [], mediaVersion: state().mediaVersion + 1 })
    }
    if (job.status === 'succeeded' && job.assets?.length) {
      const { project } = state()
      const known = new Map(project.assets.map((a) => [a.hash, a]))
      const ops: Op[] = []
      const assets = job.assets.map((item) => {
        const existing = known.get(item.hash)
        if (existing) return existing
        known.set(item.hash, item)
        ops.push({ type: 'addAsset', asset: item })
        return item
      })
      if (sticker && sticker.revision === project.revision) {
        const operations = [...ops, ...insert(project, assets[0], sticker.at, { boundary: 0 })]
        const end = operations.at(-1)
        if (end?.type === 'insert') {
          end.clip.transform.scale = 0.32
          if (sticker.blendMode && end.clip.kind !== 'audio') end.clip.blendMode = sticker.blendMode
        }
        if (sticker.id) {
          const command = { ...patch(project, '生成贴纸', operations), id: sticker.id, actor: 'agent' as const }
          try {
            acceptAgent(command)
            sticker.done?.({ status: 'applied', revision: state().project.revision })
          } catch (error) {
            notify(error)
            sticker.done?.({
              status: 'failed',
              message: error instanceof Error ? error.message : String(error),
            })
          }
        } else commit('导入贴纸', operations, end?.type === 'insert' ? [end.clip.id] : [])
      } else if (drop && drop.sceneId === project.sceneId) {
        try {
          const changes = dropAssets(project, assets, drop.at, drop.spot)
          const ids = changes.flatMap((op) => (op.type === 'insert' ? [op.clip.id] : []))
          if (commit('拖入素材', [...ops, ...changes], ids)) seek(drop.at)
        } catch (error) {
          notify(error)
        }
      } else {
        if (ops.length) commit('导入素材', ops)
        else notify('素材已在库中')
        if (drop) notify('场景已切换，文件已导入素材库')
        if (sticker) {
          notify('工程已变化，贴纸已保存到素材库')
          sticker.done?.({ status: 'saved' })
        }
      }
    } else if (sticker && !isBusy(job)) {
      sticker.done?.({
        status: 'failed',
        message: job.status === 'cancelled' ? '贴纸生成已取消' : (job.message ?? '贴纸生成失败'),
      })
    }
    if (job.status === 'succeeded' && job.kind === 'import' && !job.warnings?.length)
      set({ job: undefined })
  })
  window.lumia.onClose(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    set({ playing: false })
    const [workspace, project] = await Promise.allSettled([flushWorkspace?.(), saveNow()])
    if (workspace.status === 'rejected') notify(workspace.reason)
    let ok = workspace.status === 'fulfilled' && project.status === 'fulfilled' && project.value
    while (ok && saved !== state().project.revision) ok = await saveNow()
    await window.lumia.closeReady(ok)
  })
  window.addEventListener('keydown', shortcut)
  await window.lumia.ready()
  if (result.missing.length) void window.lumia.restoreMedia(result.missing).catch(notify)
}
