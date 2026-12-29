import { create } from 'zustand'
import { renderLayers } from './graphics'
import {
  History,
  bubbleStyle,
  clipById,
  cut,
  dropAssets,
  duplicate,
  fitLocalCurves,
  freezeProject,
  insert,
  apply,
  patch,
  remapKeyframes,
  remapTimedKeys,
  remove,
  replace,
  sourceTick,
  splitClipAtSourceTicks,
  subtitleStyle,
  timelineDuration as duration,
  uid,
  type DropSpot,
} from '@lumia/editor-core'
import {
  allClips,
  frame,
  isAdjustmentLayer,
  isGpuTransition,
  lanes,
  snapFrame,
  type BlendMode,
  type Desktop,
  type Clip,
  type Job,
  type OpenedProject,
  type MediaAsset,
  type Project,
  type RecoveryInfo,
  type Scene,
  type StudioResult,
  type PatchProposal,
  type TimelineOperation as Op,
  type UpdateState,
} from '@lumia/core-schema'
import { loadShortcuts, matchAction, saveShortcuts, resetShortcuts, type ShortcutMap } from './shortcuts'
import { flushQueue, restoreQueue, stopQueue } from './exportQueueState'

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
  | 'production'
  | 'storage'
  | 'paste'
  | 'updates'
  | null
export type PasteCategory = 'transform' | 'color' | 'visual' | 'transitions' | 'audio' | 'keyframes' | 'text'
export const allPasteCategories: PasteCategory[] = [
  'transform',
  'color',
  'visual',
  'transitions',
  'audio',
  'keyframes',
  'text',
]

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
  messageScope?: string
  bookmarkId?: string
  zoom: number
  mediaVersion: number
  missing: string[]
  copiedStyle?: Clip
  pasteTargets?: string[]
  queueActive?: boolean
  updateState?: UpdateState
  recovery?: RecoveryInfo
  restoring: boolean
  shortcuts: ShortcutMap
  productionTab?: 'multicam' | 'templates' | 'batch' | 'dubbing' | 'presenter'
}
export const useEditor = create<State>(() => ({}) as State)
export const set = useEditor.setState
export const state = useEditor.getState
let history: History
let timer: number
let checkpointTimer: number
let messageTimer: number
let important = false
let saved = -1
let pending = Promise.resolve(true)
let recoveryTask: Promise<void> | undefined
let switchingProject: Promise<OpenedProject> | undefined
let finalizingClose = false

function editBlocked() {
  return state().restoring || !!switchingProject || finalizingClose
}

export function updateShortcuts(next: ShortcutMap) {
  saveShortcuts(next)
  set({ shortcuts: next })
}
export function restoreDefaultShortcuts() {
  const next = resetShortcuts()
  set({ shortcuts: next })
  notify('快捷键已恢复默认设置', 'ok')
}
export function copyClipAttributes(item: Clip) {
  set({ copiedStyle: structuredClone(item) })
  if (isAdjustmentLayer(item)) return notify('已复制调节图层的调色参数', 'ok')
  notify(item.kind === 'text' ? '已复制文字样式、变换与关键帧属性' : '已复制片段属性（变换 / 调色 / 特效 / 音频 / 关键帧）', 'ok')
}

export function pasteCategories(copied: Clip | undefined, target: Clip): PasteCategory[] {
  if (!copied) return []
  if (copied.kind === 'effect' || target.kind === 'effect')
    return copied.kind === target.kind ? ['visual', 'keyframes'] : []
  const audio = (copied.kind === 'audio' || copied.kind === 'video') &&
    (target.kind === 'audio' || target.kind === 'video')
  if (copied.kind === 'audio' || target.kind === 'audio') return audio ? ['audio'] : []
  if (isAdjustmentLayer(copied) || isAdjustmentLayer(target)) return ['color']
  return allPasteCategories.filter((category) => {
    if (category === 'audio') return audio
    if (category === 'text') return copied.kind === 'text' && target.kind === 'text'
    return true
  })
}

function pasteAttributes(target: Clip, copied: Clip, categories: Set<PasteCategory>) {
  copied = fitLocalCurves(copied, target.end - target.start, state().project.fps)
  const next: Record<string, unknown> = structuredClone(target) as Record<string, unknown>
  if (categories.has('text') && target.kind === 'text' && copied.kind === 'text') {
    Object.assign(next, structuredClone(subtitleStyle(copied)))
  }
  const transform = { ...target.transform }
  if (categories.has('transform') && target.kind !== 'audio' && copied.kind !== 'audio') {
    Object.assign(transform, copied.transform, { volume: target.transform.volume })
    if (target.kind !== 'effect' && copied.kind !== 'effect')
      next.stretch = copied.stretch && { ...copied.stretch }
  }
  next.transform = transform
  if (categories.has('keyframes') && target.kind !== 'audio' && copied.keyframes?.length) {
    const keys = remapKeyframes(copied, target, state().project.fps)
    if (keys.length) next.keyframes = keys
  }
  if (target.kind !== 'audio' && target.kind !== 'effect' && copied.kind !== 'audio' && copied.kind !== 'effect') {
    if (categories.has('color') && (copied.filter || isAdjustmentLayer(copied) || isAdjustmentLayer(target))) {
      next.filter = structuredClone(copied.filter)
    }
    if (categories.has('visual')) {
      if (copied.mask) next.localGrade = copied.localGrade
      for (const k of ['crop', 'blendMode', 'mask', 'chromaKey', 'flipH', 'flipV', 'enhance'] as const) {
        if (copied[k] !== undefined) next[k] = structuredClone(copied[k])
      }
    }
    if (categories.has('transitions')) {
      for (const k of ['transitionIn', 'transitionOut'] as const) {
        if ((target.kind === 'text' || target.kind === 'shape') && isGpuTransition(copied[k]?.type)) continue
        if (copied[k]) next[k] = structuredClone(copied[k])
      }
    }
  }
  if (categories.has('audio') && (target.kind === 'video' || target.kind === 'audio') &&
      (copied.kind === 'video' || copied.kind === 'audio')) {
    transform.volume = copied.transform.volume
    for (const k of ['audioFx', 'audioFade', 'volumeKeys'] as const) {
      if (copied[k] !== undefined) next[k] = structuredClone(copied[k])
    }
  }
  if (target.kind === 'effect' && copied.kind === 'effect') {
    const fx = { ...target.fx }
    if (categories.has('visual')) {
      const { type, intensity, speed, fade } = copied.fx
      Object.assign(fx, { type, intensity, speed, fade })
    }
    if (categories.has('keyframes')) {
      for (const field of ['intensityKeys', 'speedKeys'] as const) {
        const keys = remapTimedKeys(copied.fx[field] ?? [], copied, target, state().project.fps)
        if (keys.length) fx[field] = keys
      }
    }
    next.fx = fx
  }
  return replace(next as Clip)
}

export function pasteClipAttributes(target: Clip | Clip[], selectedCategories?: PasteCategory[]) {
  const copied = state().copiedStyle
  if (!copied) return notify('请先复制一个片段的属性')
  const lockedIds = new Set(lanes(state().project.tracks).filter((l) => l.locked).map((l) => l.id))
  const targets = (Array.isArray(target) ? target : [target]).filter((c) => !lockedIds.has(c.trackId))
  if (!targets.length) return notify('目标轨道已锁定')
  const ops = targets.flatMap((clip) => {
    const categories = pasteCategories(copied, clip).filter((key) => !selectedCategories || selectedCategories.includes(key))
    return categories.length ? [pasteAttributes(clip, copied, new Set(categories))] : []
  })
  if (!ops.length) return notify('请选择与已复制属性匹配的片段')
  if (commit('粘贴片段属性', ops)) notify('已粘贴所选片段属性', 'ok')
}

export function openPasteDialog(targets: Clip[]) {
  const { copiedStyle, project } = state()
  if (!copiedStyle) return notify('请先复制一个片段的属性')
  const locked = new Set(lanes(project.tracks).filter((track) => track.locked).map((track) => track.id))
  const compatible = targets.filter((clip) => !locked.has(clip.trackId) && pasteCategories(copiedStyle, clip).length)
  if (!compatible.length) return notify('请选择可编辑且与已复制属性匹配的片段')
  set({ pasteTargets: compatible.map((c) => c.id), modal: 'paste' })
}

export function notify(error: unknown, tone?: 'error' | 'ok', scope?: string) {
  clearTimeout(messageTimer)
  const text = error instanceof Error ? error.message : String(error)
  const inferred =
    tone ??
    (!(error instanceof Error) &&
    /^(?:凭证已保存|字幕已导出|技能包已导出|公开分享包已导出|配方已导出|已导入风格配方|技能已重命名|技能已删除|凭证已删除|技巧标注已保存|音轨已导出|音轨已加入语义索引|已加入语义索引|封面已保存|任务已取消|已添加内置音效|已批量更新字幕样式|密钥已保存|已切换工程|已新建工程|已分离音频|已由|已提炼 [1-9])/.test(
      text,
    )
      ? 'ok'
      : 'error')
  set({ message: text, messageTone: inferred, messageScope: scope ?? (state().modal ?? 'global') })
  messageTimer = window.setTimeout(
    () => set({ message: undefined, messageTone: undefined, messageScope: undefined }),
    6000,
  )
}

function resetPersistence(result: OpenedProject) {
  restoreQueue(result, notify)
  clearTimeout(timer)
  clearTimeout(checkpointTimer)
  history = new History(freezeProject(result.project))
  saved = result.project.revision
  important = false
  pending = Promise.resolve(true)
  recoveryTask = undefined
}

export function hydrateLoadedProject(result: OpenedProject) {
  resetPersistence(result)
  set({
    project: result.project,
    job: undefined,
    queueActive: false,
    restoring: false,
    copiedStyle: undefined,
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
    recovery: result.recovery,
  })
  if (result.warning) notify(result.warning)
  if (result.missing.length) void window.lumia.restoreMedia(result.missing).catch(notify)
}

export async function switchProject(open: () => Promise<OpenedProject>) {
  const { queueActive, job } = state()
  if (editBlocked() || recoveryTask || queueActive || isBusy(job) || startingImports.size)
    throw Error('请等待当前任务结束后再切换工程')
  set({ playing: false })
  switchingProject = Promise.resolve().then(open)
  try {
    const result = await switchingProject
    hydrateLoadedProject(result)
    return result
  } finally {
    switchingProject = undefined
  }
}

export function acceptRecovery() {
  return decideRecovery('checkpoint')
}

export function dismissRecovery() {
  return decideRecovery('discard')
}

export async function restoreSnapshot(name: string) {
  if (state().modal !== 'storage') return
  await decideRecovery({ snapshot: name })
}

type RecoveryAction = 'checkpoint' | 'discard' | { snapshot: string }

async function decideRecovery(action: RecoveryAction) {
  const { recovery, project, queueActive, job } = state()
  if ((!recovery && typeof action === 'string') || recoveryTask || editBlocked()) return
  if (action !== 'discard' && (queueActive || isBusy(job) || startingImports.size))
    return notify('请等待当前任务结束后再恢复工程')
  const session = history
  recoveryTask = applyRecovery(action)
  await recoveryTask
  if (session !== history) return
  recoveryTask = undefined
  if (state().restoring) set({ restoring: false })
  if (action !== 'discard' && state().project !== project) await saveNow()
}

async function applyRecovery(action: RecoveryAction) {
  const session = history
  const { recovery: rec, project } = state()
  try {
    if (action === 'discard') {
      await window.lumia.discardRecovery()
      if (state().recovery === rec) set({ recovery: undefined })
      return
    }
    await flushQueue()
    if (session !== history || state().recovery !== rec) return
    const before = state().project
    if (before !== project || (typeof action === 'object' && state().modal !== 'storage')) return
    if (state().queueActive || isBusy(state().job) || startingImports.size || editBlocked())
      return notify('请等待当前任务结束后再恢复工程')
    // Read the selected backup before saving a dirty draft can rotate it out.
    set({ restoring: true, playing: false })
    const result = typeof action === 'object'
      ? await window.lumia.restoreSnapshot(action.snapshot, saved === before.revision ? undefined : before)
      : await window.lumia.restoreRecovery(rec!.project.id, rec!.project.revision)
    if (session !== history) return
    hydrateLoadedProject(result)
    if (typeof action === 'object') notify(['已恢复到所选历史版本', result.warning].filter(Boolean).join('\n'), 'ok')
    else if (!result.warning) notify('已从崩溃检查点恢复最近的编辑状态', 'ok')
  } catch (error) {
    if (session !== history) return
    notify(error)
    if (state().restoring && typeof action === 'object' && saved !== project.revision) {
      important = true
      set({ save: '保存失败' })
      await window.lumia.checkpoint(project).catch(() => {})
    }
  }
}

export async function relinkMissingFolder() {
  const { project } = state()
  try {
    const matches = await window.lumia.relinkFolder(project)
    if (!matches) return
    if (!matches.length) return notify('所选文件夹中未找到可匹配的缺失素材')
    if (project !== state().project) throw Error('工程已更新，请重新批量链接')
    const ops: Op[] = matches.map((m) => ({ type: 'relink', id: m.id, asset: m.asset }))
    if (commit('批量重新链接素材文件夹', ops)) {
      const relinkedIds = new Set(matches.map((m) => m.id))
      set({
        missing: state().missing.filter((id) => !relinkedIds.has(id)),
        mediaVersion: state().mediaVersion + 1,
      })
      notify(`已批量重新链接 ${matches.length} 个素材`, 'ok')
    }
  } catch (error) {
    notify(error)
  }
}

export function saveNow() {
  clearTimeout(timer)
  clearTimeout(checkpointTimer)
  const session = history
  pending = pending.then(() => write(session))
  return pending
}
async function write(session: History) {
  try {
    if (recoveryTask) await recoveryTask
    while (session === history && saved !== state().project.revision) {
      const p = state().project
      set({ save: '保存中' })
      const snapshot = important
      important = false
      await window.lumia.save(p, snapshot)
      if (session !== history) return false
      saved = p.revision
    }
    if (session !== history) return false
    if (state().save !== '已保存') set({ save: '已保存' })
    return true
  } catch (error) {
    if (session !== history) return false
    important = true
    set({ save: '保存失败' })
    notify(error)
    // An immediate save cancels the debounce timer, so try to retain the edits here.
    await checkpoint().catch(() => {})
    return false
  }
}

async function checkpoint() {
  const session = history
  if (recoveryTask) await recoveryTask
  if (session !== history) return
  const current = state().project
  if (saved !== current.revision) await window.lumia.checkpoint(current)
}

function publish(project: Project, selected = state().selected) {
  const recovery = state().recovery
  if (recovery && project.revision <= recovery.project.revision) {
    project = { ...project, revision: recovery.project.revision + 1 }
    history.current = project
  }
  freezeProject(project)
  const ids = clipById(project.tracks)
  const selection = selected.filter((id) => ids.has(id))
  const changeScene = project.sceneId !== state().project.sceneId
  set({
    project,
    recovery: undefined,
    selected: selection,
    save: '待保存',
    undo: history.canUndo,
    redo: history.canRedo,
    tick: changeScene ? 0 : state().tick,
    playing: false,
    panel: selection.length ? 'properties' : state().panel,
  })
  clearTimeout(timer)
  clearTimeout(checkpointTimer)
  const session = history
  checkpointTimer = window.setTimeout(() => {
    if (session !== history) return
    void checkpoint().catch((error) => {
      if (session === history && saved !== state().project.revision) notify(error)
    })
  }, 600)
  timer = window.setTimeout(() => void saveNow(), 2000)
}
export function commit(name: string, ops: Op[], selected?: string[], group?: string) {
  if (!ops.length) return false
  if (editBlocked()) {
    notify('工程正在切换、恢复或关闭，未应用这次编辑')
    return false
  }
  try {
    const p = history.commit(patch(state().project, name, ops), group)
    important ||= ops.some((op) => ['remove', 'removeAsset', 'switchScene', 'newScene', 'importScene', 'addScene', 'deleteScene', 'addAsset'].includes(op.type))
    publish(p, selected)
    return true
  } catch (error) {
    notify(error)
    return false
  }
}
export function changeHistory(reverse: boolean) {
  if (editBlocked()) return
  if (reverse ? history.canUndo : history.canRedo) publish(reverse ? history.undo() : history.redo())
}
export function acceptAgent(change: PatchProposal) {
  if (editBlocked()) throw Error('工程正在切换、恢复或关闭，未应用这次编辑')
  const next = history.commit(change, 'agent:' + change.id)
  important = true
  publish(next)
  set({ panel: 'ai' })
}
export function seek(tick: number, pause = true) {
  const current = state()
  const next = snapFrame(Math.min(tick, 86400 * 120000), current.project.fps)
  const playing = !pause && current.playing
  if (current.tick === next && current.playing === playing) return
  set({ tick: next, playing })
}
export function toggle() {
  const { project, tick, playing } = state()
  const end = duration(project.tracks)
  if (end) set({ playing: !playing, tick: tick >= end ? 0 : tick })
}
export function choose(ids: string[]) {
  set({ selected: ids, ...(ids.length ? { panel: 'properties' as const } : {}) })
}

// A selection is replaced as a unit. Share its lookup table across visible segments.
const selections = new WeakMap<string[], ReadonlySet<string>>()
export function selectionIds(ids: string[]): ReadonlySet<string> {
  let selected = selections.get(ids)
  if (!selected) {
    selected = new Set(ids)
    selections.set(ids, selected)
  }
  return selected
}

export async function freezeFrame(clip: Extract<Clip, { kind: 'video' }>) {
  const { project, tick } = state()
  try {
    const frozen = await window.lumia.freezeFrame(clip.assetId, sourceTick(clip, tick), project.settings.proxy)
    if (state().project !== project) throw Error('工程已更新，定格图片已保存在原工程的 media 目录')
    const ops: Op[] = [{ type: 'addAsset', asset: frozen }, ...insert(project, frozen, tick)]
    if (commit('定格画面', ops)) notify('已提取定格画面并插入时间线', 'ok')
  } catch (error) {
    notify(error)
  }
}
export async function splitScenes(clip: Extract<Clip, { kind: 'video' }>) {
  const { project } = state()
  try {
    const cuts = await window.lumia.detectScenes(clip.assetId, 0.32)
    if (editBlocked() || state().project !== project) throw Error('工程已更新，请重新检测镜头')
    const ops = splitClipAtSourceTicks(project, clip, cuts)
    if (commit('智能镜头分割', ops)) notify(`已自动拆分为 ${ops.length} 个镜头`, 'ok')
  } catch (error) {
    notify(error)
  }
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
  const lane = lanes(state().project.tracks).find((l) => l.id === clip.trackId)
  if (lane?.locked) return notify('轨道已锁定，请先解锁后再修改')
  commit('修改属性', [replace(clip)], undefined, group)
}
export function edit(action: 'delete' | 'copy' | 'left' | 'right' | 'split') {
  const { project: p, selected, tick } = state()
  const lockedTrackIds = new Set(lanes(p.tracks).filter((l) => l.locked).map((l) => l.id))
  const ids = selectionIds(selected)
  const items = allClips(p.tracks).filter((c) => ids.has(c.id))
  if (items.length && items.every((c) => lockedTrackIds.has(c.trackId))) return notify('轨道已锁定')
  const editableItems = items.filter((c) => !lockedTrackIds.has(c.trackId))
  try {
    if (action === 'delete') commit('删除', remove(p, editableItems.map((c) => c.id)), [])
    else if (action === 'copy') {
      const ops = duplicate(p, editableItems.map((c) => c.id))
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
      const ops = editableItems.flatMap((c) => cut(c, tick, action))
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
  | { status: 'applied'; revision: number; size?: string }
  | { status: 'saved'; size?: string }
  | { status: 'failed'; message: string; generated?: boolean }
const pendingDrops = new Map<string, TimelineDrop & { sceneId: string }>()
interface PendingSticker {
  revision: number
  at: number
  id?: string
  bubbleTarget?: string
  projectId: string
  sceneId: string
  blendMode?: BlendMode
  destination?: 'timeline' | 'library'
  done?: (result: StickerOutcome) => void
  collect?: (job: Job) => void
}
const pendingStickers = new Map<string, PendingSticker>()
const earlyImports = new Map<string, Job>()
const startingImports = new Set<Promise<unknown>>()

async function trackImport<T>(request: Promise<T>) {
  startingImports.add(request)
  try {
    return await request
  } finally {
    startingImports.delete(request)
    if (!startingImports.size) {
      for (const job of earlyImports.values()) finishImport(job)
      earlyImports.clear()
    }
  }
}

// The terminal IPC event can precede the reply containing the new job id.
function registerImport(request: Promise<string | null>, register: (id: string) => void) {
  return trackImport(request.then((id) => {
    if (!id) return
    register(id)
    const early = earlyImports.get(id)
    if (early) {
      earlyImports.delete(id)
      finishImport(early)
    }
  }))
}
function registerSticker(request: Promise<string | null>, sticker: PendingSticker) {
  return registerImport(request, (id) => pendingStickers.set(id, sticker))
}
function stickerContext(project: Project, at: number) {
  return { projectId: project.id, sceneId: project.sceneId, revision: project.revision, at }
}
export function registerGeneratedImageJob(
  request: Promise<string>,
  project: Project,
  at: number,
  destination: 'timeline' | 'library',
) {
  return new Promise<StickerOutcome>((done, reject) => {
    void registerSticker(request, { ...stickerContext(project, at), destination, done }).catch(reject)
  })
}
export async function placeSticker() {
  const { project, tick } = state()
  try {
    await registerSticker(window.lumia.sticker(project.settings.proxy), stickerContext(project, tick))
  } catch (error) {
    notify(error)
  }
}
const bubbleInstruction = '\n只绘制一个横向对话气泡底图，尽量铺满画面，四周透明。中心留出浅色空白区域，所有装饰靠边，无字、无标点、无水印。'
export async function generateBubble(
  provider: 'gemini' | 'openai' | 'magpie',
  prompt: string,
  model: string | undefined,
  target: string,
) {
  const { project, tick } = state()
  const description = prompt.trim() + bubbleInstruction
  if (description.length > 2000) throw Error('气泡提示词最多 ' + (2000 - bubbleInstruction.length) + ' 字')
  const request = window.lumia.generateImage(provider, description, project.settings.proxy, { model, transparent: true })
  await registerSticker(request, { ...stickerContext(project, tick), bubbleTarget: target })
}
export async function requestSticker(change: PatchProposal, done?: (result: StickerOutcome) => void) {
  const op = change.operations[0]
  const { project } = state()
  if (op.type !== 'generateSticker' || change.baseRevision !== project.revision) throw Error('贴纸提案已过期')
  const request = window.lumia.generateImage(op.provider, op.prompt, project.settings.proxy, {
    transparent: op.transparent,
    ...(op.model ? { model: op.model } : {}),
  })
  await registerSticker(request, {
    ...stickerContext(project, op.at),
    id: change.id,
    blendMode: op.blendMode,
    done,
  })
}
export async function prepareSticker(op: Extract<Op, { type: 'generateSticker' }>, project: Project) {
  const request = window.lumia.generateImage(op.provider, op.prompt, project.settings.proxy, {
    transparent: op.transparent, model: op.model,
  })
  return collectMedia(request, project)
}
function collectMedia(request: Promise<string>, project: Project) {
  return new Promise<MediaAsset>((resolve, reject) => {
    void registerSticker(request, {
      ...stickerContext(project, 0),
      collect: (job) => {
        if (state().project.id !== project.id) reject(Error('工程已更换，素材保存在原工程'))
        else if (job.status === 'succeeded' && job.assets?.length) resolve(job.assets[0])
        else reject(Error(job.message ?? '素材生成已取消'))
      },
    }).catch(reject)
  })
}
export async function compound(refresh = false) {
  const { project, selected, job } = state()
  if (isBusy(job)) return notify('请等待当前任务完成')
  try {
    const ids = selectionIds(selected)
    const clips = allClips(project.tracks).filter((clip) => ids.has(clip.id))
    if (!refresh && clips.length < 2) throw Error('请先选中至少两个片段')
    const start = refresh ? 0 : Math.min(...clips.map((clip) => clip.start))
    const child: Scene = {
      id: refresh ? project.sceneId : uid(),
      name: refresh ? project.sceneName : '复合片段 ' + (project.otherScenes.length + 1),
      tracks: structuredClone(project.tracks), bookmarks: [],
    }
    if (!refresh) {
      const trackIds = new Map<string, string>()
      const links = new Map<string, string>()
      for (const lane of lanes(child.tracks)) {
        lane.clips = lane.clips.filter((clip) => ids.has(clip.id))
        if (lane.clips.length && (lane.locked || lane.hidden)) throw Error('请先解锁并显示所选轨道')
        const id = uid()
        if (lane.clips.length) trackIds.set(lane.id, id)
        lane.id = id
      }
      for (const lane of lanes(child.tracks)) {
        for (const clip of lane.clips) {
          clip.id = uid()
          clip.trackId = lane.id
          clip.start -= start
          clip.end -= start
          if (clip.kind === 'text' && clip.caption?.sourceTrackId)
            clip.caption.sourceTrackId = trackIds.get(clip.caption.sourceTrackId)
          if (clip.linkId) {
            if (!links.has(clip.linkId)) links.set(clip.linkId, uid())
            clip.linkId = links.get(clip.linkId)
          }
        }
      }
      child.tracks.overlay = child.tracks.overlay.filter((lane) => lane.clips.length)
      child.tracks.audio = child.tracks.audio.filter((lane) => lane.clips.length)
    }
    const subproject = { ...project, sceneId: child.id, sceneName: child.name, tracks: child.tracks, otherScenes: [] }
    const layers = await renderLayers(subproject)
    if (state().project !== project) throw Error('工程已更新，请重试')
    const media = await collectMedia(window.lumia.compound(subproject, layers), project)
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
export async function importLink(run: () => Promise<StudioResult>) {
  const { job, queueActive } = state()
  if (editBlocked() || queueActive || isBusy(job) || startingImports.size) throw Error('请等待当前任务完成')
  const session = history
  // The job event commits the asset, even if the user has already closed the import panel.
  const { media } = await trackImport(run())
  if (!media) return false
  if (session !== history || !state().project.assets.some((asset) => asset.hash === media.hash))
    throw Error('素材未能加入当前工程，请检查原工程的 media 目录')
  return true
}

export async function importMedia(files: File[] = [], drop?: TimelineDrop) {
  const { project, job } = state()
  if (editBlocked() || isBusy(job) || startingImports.size) return notify('请等待当前任务完成')
  set({ modal: null })
  try {
    await registerImport(window.lumia.importMedia(files, project.settings.proxy), (id) => {
      if (drop) pendingDrops.set(id, { ...drop, sceneId: project.sceneId })
    })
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
export function nudgeSelection(frames: number) {
  const { project, selected } = state()
  const delta = frame(project.fps) * frames
  const editable = new Set(lanes(project.tracks).filter((track) => !track.locked).map((track) => track.id))
  const ids = selectionIds(selected)
  const clips = allClips(project.tracks)
  const chosen = (clip: Clip) => ids.has(clip.id) && editable.has(clip.trackId)
  const links = new Set(clips.filter((clip) => chosen(clip) && clip.linkId).map((clip) => clip.linkId))
  const targets = clips.filter((clip) => links.has(clip.linkId) || chosen(clip))
  if (targets.some((clip) => clip.start + delta < 0)) return notify('片段已到时间线起点')
  commit('微移片段', targets.map((c) => replace({ ...c, start: c.start + delta, end: c.end + delta })))
}
export function shortcut(e: KeyboardEvent) {
  const { modal, project: p, tick, shortcuts, restoring } = state()
  if (modal || restoring) return
  if (document.querySelector('.studio, .context-menu:popover-open, .project-tools:popover-open')) return
  const matched = matchAction(e, shortcuts ?? loadShortcuts())
  if (!matched) return
  if (matched.action === 'save') {
    e.preventDefault()
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    void saveNow()
    return
  }
  const targetEl = e.target as HTMLElement | null
  if (
    targetEl?.closest(
      'input:not([type="range"]):not([type="checkbox"]):not([type="radio"]):not([type="color"]),textarea,select,[contenteditable]',
    )
  )
    return
  if (
    targetEl?.closest('input[type="range"],[role="spinbutton"]') &&
    ['prevFrame', 'nextFrame', 'start', 'end', 'nudgeLeft', 'nudgeRight'].includes(matched.action)
  )
    return
  switch (matched.action) {
    case 'undo': changeHistory(true); break
    case 'redo': changeHistory(false); break
    case 'import': set({ modal: 'import' }); break
    case 'export': set({ modal: 'export' }); break
    case 'duplicate': edit('copy'); break
    case 'selectAll': choose(allClips(p.tracks).map((c) => c.id)); break
    case 'delete': edit('delete'); break
    case 'playPause':
      if ((e.target as HTMLElement)?.closest('button:focus-visible:not(.clip)')) return
      toggle()
      break
    case 'nudgeLeft': nudgeSelection(matched.tenFrames ? -10 : -1); break
    case 'nudgeRight': nudgeSelection(matched.tenFrames ? 10 : 1); break
    case 'prevFrame': seek(tick - frame(p.fps)); break
    case 'nextFrame': seek(tick + frame(p.fps)); break
    case 'start': seek(0); break
    case 'end': seek(duration(p.tracks)); break
    case 'clearSelection': choose([]); break
    case 'split': edit('split'); break
    case 'bookmark': bookmark(); break
    case 'production': set({ modal: 'production', playing: false }); break
    default: return
  }
  e.preventDefault()
}
function finishImport(job: Job) {
  const sticker = pendingStickers.get(job.id)
  const drop = pendingDrops.get(job.id)
  pendingStickers.delete(job.id)
  pendingDrops.delete(job.id)
  if (job.status === 'succeeded' && !job.warnings?.length && state().job?.id === job.id) set({ job: undefined })
  if (sticker?.collect) return sticker.collect(job)
  const { project } = state()
  if (job.projectId && job.projectId !== project.id && !sticker) return
  if (job.status !== 'succeeded' || !job.assets?.length) {
    if (job.status === 'succeeded' && job.restoredIds) {
      const restored = new Set(job.restoredIds)
      set({ missing: state().missing.filter((id) => !restored.has(id)), mediaVersion: state().mediaVersion + 1 })
    }
    sticker?.done?.({
      status: 'failed',
      message: job.status === 'cancelled' ? '贴纸生成已取消' : (job.message ?? '贴纸生成失败'),
    })
    return
  }

  if (sticker && sticker.projectId !== project.id) {
    const message = '工程已切换，图片保存在原工程的 media 目录'
    sticker.done?.({ status: 'failed', generated: true, message })
    notify(message, 'ok')
    return
  }
  const known = new Map(project.assets.map((a) => [a.hash, a]))
  const ops: Op[] = []
  const assets = job.assets.map((item) => {
    const existing = known.get(item.hash)
    if (existing) return existing
    known.set(item.hash, item)
    ops.push({ type: 'addAsset', asset: item })
    return item
  })
  if (sticker) {
    let result: StickerOutcome
    try {
      result = applySticker(project, sticker, assets[0], ops, !!job.warnings?.length)
      if (result.status !== 'failed') {
        result.size = job.message
        if (job.message?.startsWith('请求') && !job.warnings?.length) notify(job.message, 'ok')
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      notify(message)
      result = { status: 'failed', generated: true, message }
    }
    sticker.done?.(result)
    return
  }
  if (drop && drop.sceneId === project.sceneId) {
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
  }
}

function applySticker(
  project: Project,
  sticker: PendingSticker,
  asset: MediaAsset,
  ops: Op[],
  hasWarnings: boolean,
): StickerOutcome {
  const current = sticker.sceneId === project.sceneId && sticker.revision === project.revision
  if (current && sticker.bubbleTarget && !hasWarnings) {
    const target = clipById(project.tracks).get(sticker.bubbleTarget)
    if (target?.kind === 'text') {
      const style = bubbleStyle({ template: 'image', assetId: asset.id })
      if (commit('生成气泡底图', [...ops, replace({ ...target, ...style })], [target.id])) {
        notify('已将生成的气泡应用到文字', 'ok')
        return { status: 'applied', revision: state().project.revision }
      }
    }
  }
  if (current && !sticker.bubbleTarget && sticker.destination !== 'library') {
    const operations = [...ops, ...insert(project, asset, sticker.at, { boundary: 0 })]
    const end = operations.at(-1)
    if (end?.type === 'insert') {
      end.clip.transform.scale = 0.32
      if (sticker.blendMode && end.clip.kind === 'image') end.clip.blendMode = sticker.blendMode
    }
    if (sticker.id) {
      acceptAgent({ ...patch(project, '生成贴纸', operations), id: sticker.id, actor: 'agent' })
    } else if (!commit('导入贴纸', operations, end?.type === 'insert' ? [end.clip.id] : [])) {
      throw Error('贴纸未能加入时间线，图片已保存在工程 media 目录')
    }
    return { status: 'applied', revision: state().project.revision }
  }
  if (ops.length && !commit('导入生成图片到素材库', ops)) {
    throw Error('图片未能加入素材库，文件已保存在工程 media 目录')
  }
  if (!hasWarnings) notify(current ? '生成的图片已加入素材库' : '工程已更新，图片已加入素材库', 'ok')
  return { status: 'saved' }
}

export async function initialize(flushWorkspace?: () => Promise<unknown>) {
  const result = await window.lumia.open()
  resetPersistence(result)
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
    queueActive: false,
    restoring: false,
    missing: result.missing,
    recovery: result.recovery,
    shortcuts: loadShortcuts(),
  })
  if (result.warning) notify(result.warning)
  window.lumia.onUpdate?.((updateState) => set({ updateState }))
  void window.lumia.updateState?.().then((updateState) => set({ updateState })).catch(() => {})
  window.lumia.onJob((job) => {
    set({ job })
    if (job.kind !== 'import' || isBusy(job)) return
    if (startingImports.size && !pendingStickers.has(job.id) && !pendingDrops.has(job.id)) {
      earlyImports.set(job.id, job)
      return
    }
    finishImport(job)
  })
  window.lumia.onClose(async (token) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    set({ playing: false })
    if (earlyImports.size) await Promise.allSettled(startingImports)
    if (switchingProject) await switchingProject.catch(() => {})
    if (recoveryTask) await recoveryTask
    const [workspace, project, queue] = await Promise.allSettled([
      Promise.resolve().then(flushWorkspace), saveNow(), stopQueue(),
    ])
    if (workspace.status === 'rejected') notify(workspace.reason)
    let ok = workspace.status === 'fulfilled' && project.status === 'fulfilled' && project.value && queue.status === 'fulfilled'
    // The workspace can still be saving when the queue first drains, and vice versa.
    while (ok) {
      try {
        await flushQueue()
      } catch (error) {
        notify(error)
        ok = false
        break
      }
      if (saved === state().project.revision) break
      ok = await saveNow()
    }
    finalizingClose = true
    try {
      if (token !== undefined) await window.lumia.closeReady(ok, token)
      else await window.lumia.closeReady(ok)
    } finally {
      finalizingClose = false
    }
  })
  window.addEventListener('keydown', shortcut)
  await window.lumia.ready()
  if (result.missing.length) void window.lumia.restoreMedia(result.missing).catch(notify)
}
