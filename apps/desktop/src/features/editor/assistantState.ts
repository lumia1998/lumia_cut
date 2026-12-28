import { create } from 'zustand'
import {
  allClips,
  proposal,
  type AiInput,
  type AiJob,
  type AiStatus,
  type AssistantSettings,
  type PatchProposal,
  type Project,
  type MediaAsset,
  type StyleDecision,
  type StyleTuning,
  type TimelineOperation,
  type Transcript,
  type WorkshopChatContext,
} from '@lumia/core-schema'
import { parseCommand, proposalGroups, apply, calibrateStyleFromFeedback, insert, patch } from '@lumia/editor-core'
import { acceptAgent, changeHistory, commit, notify, set, state, useEditor, prepareSticker } from './state'
import { invokeStudio, useStudio } from '../style-skills/client'

type Message = { role: 'user' | 'assistant'; text: string; source?: string }
interface Assistant {
  selecting?: boolean
  region?: import('@lumia/core-schema').SelectionRegion
  messages: Message[]
  workshopMessages: Message[]
  status?: AiStatus
  modelTask?: AiStatus['modelTask']
  refreshing?: boolean
  jobs: (AiJob & { scope: 'editor' | 'workshop' })[]
  pending?: PatchProposal
  checkedGroups: number[]
  remaining?: boolean
  selection?: PatchProposal
  lastDecisions?: StyleDecision[]
  lastAcceptedSummary?: string
  preview?: Project
  capture?: Project
  planning?: boolean
  confirmed?: string
  recording: boolean
  assetId?: string
  autoTags: boolean
  undoRevision?: number
}
export const useAI = create<Assistant>(() => ({
  messages: [],
  workshopMessages: [],
  jobs: [],
  checkedGroups: [],
  recording: false,
  autoTags: false,
}))
export const aiSet = useAI.setState
const ai = useAI.getState
const CHAT_STORAGE_PREFIX = 'lumiacut.chat.'
function loadMessages(key: string): Message[] {
  try {
    const raw = localStorage.getItem(CHAT_STORAGE_PREFIX + key)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((m): m is Message => !!m && typeof m.text === 'string' && (m.role === 'user' || m.role === 'assistant'))
      .slice(-60)
  } catch {
    return []
  }
}
function saveMessages(key: string, items: Message[]) {
  try {
    localStorage.setItem(CHAT_STORAGE_PREFIX + key, JSON.stringify(items.slice(-60)))
  } catch {
    // ignore storage quota errors
  }
}
function editorChatKey() {
  return 'editor.' + (state().project?.id || 'default')
}
function workshopChatKey() {
  return 'workshop.' + (state().project?.id || 'default')
}
export function clearChat(scope: 'editor' | 'workshop' = 'editor') {
  cancelJobs(scope)
  if (scope === 'workshop') {
    aiSet({ workshopMessages: [] })
    saveMessages(workshopChatKey(), [])
  } else {
    cancelPlanning()
    void record(false, true)
    aiSet({ messages: [], region: undefined, selecting: false })
    saveMessages(editorChatKey(), [])
  }
}
function message(
  text: string,
  role: Message['role'] = 'assistant',
  source?: string,
  scope: 'editor' | 'workshop' = 'editor',
) {
  if (scope === 'workshop') {
    aiSet((s) => {
      const next = [...s.workshopMessages.slice(-59), { role, text, source }]
      saveMessages(workshopChatKey(), next)
      return { workshopMessages: next }
    })
  } else {
    aiSet((s) => {
      const next = [...s.messages.slice(-59), { role, text, source }]
      saveMessages(editorChatKey(), next)
      return { messages: next }
    })
  }
}
let statusRequest = 0
let modelProgressRevision = 0
let lastRefresh = 0
export async function refresh(start = false) {
  const request = ++statusRequest
  const progressRevision = modelProgressRevision
  const previous = ai().status
  aiSet({ refreshing: true })
  try {
    const status = await window.lumia.aiStatus(start)
    // Saving preferences may have already installed a newer catalog.
    if (request === statusRequest && ai().status === previous) {
      // A progress event (including completion) takes precedence over an older status snapshot.
      aiSet({ status, modelTask: progressRevision === modelProgressRevision ? status?.modelTask : ai().modelTask })
    }
  } catch (error) {
    if (request === statusRequest) notify(error)
  } finally {
    if (request === statusRequest) {
      lastRefresh = Date.now()
      aiSet({ refreshing: false })
    }
  }
}
export function refreshImageCatalog(maxAge: number) {
  if (!document.hidden && !ai().refreshing && Date.now() - lastRefresh >= maxAge) void refresh()
}
const inputs = new Map<string, AiInput>()
// The sidecar can publish a running or terminal event before invoke returns its id.
const submitting = new Set<{ input: AiInput }>()
const earlyJobs = new Map<string, AiJob>()

function jobScope(input: AiInput) {
  return input.type === 'chat' && input.scope === 'workshop' ? 'workshop' : 'editor'
}

function receiveJob(job: AiJob) {
  const input = inputs.get(job.id)
  if (!input) {
    if (submitting.size) earlyJobs.set(job.id, job)
    return
  }
  const scope = jobScope(input)
  const running = job.status === 'queued' || job.status === 'running'
  const jobs = ai().jobs.filter((j) => j.id !== job.id)
  if (running) jobs.push({ ...job, scope })
  aiSet({ jobs })
  if (running) return
  inputs.delete(job.id)
  if (job.status === 'failed') {
    notify(job.message ?? job.stage)
    message(job.message ?? job.stage, 'assistant', undefined, scope)
  }
  if (job.status === 'cancelled') notify('任务已取消')
  if (job.status === 'succeeded') void complete(job, input).catch(notify)
  void refresh()
}

export function cancelJob(id: string) {
  if (!inputs.delete(id)) return
  aiSet((s) => ({ jobs: s.jobs.filter((job) => job.id !== id) }))
  void window.lumia.stopAi(id).catch(notify)
}

function cancelJobs(scope?: 'editor' | 'workshop') {
  const matches = (input: AiInput) => !scope ||
    ((input.type === 'chat' || input.type === 'voice') && jobScope(input) === scope)
  for (const request of submitting) {
    if (matches(request.input)) submitting.delete(request)
  }
  if (!submitting.size) earlyJobs.clear()
  for (const [id, input] of inputs) {
    if (matches(input)) cancelJob(id)
  }
}

function sendCurrentContext() {
  const { project, selected, tick } = state()
  if (project?.id) return window.lumia.context(project, { selected, tick })
}

export async function savePreferences(settings: AssistantSettings) {
  // A client can connect as soon as the service starts, before the normal edit debounce fires.
  if (settings.mcp && !ai().status?.mcpPort) await sendCurrentContext()
  aiSet({ status: await window.lumia.preferences(settings) })
}

export async function enqueue(input: AiInput) {
  const request = { input }
  submitting.add(request)
  try {
    if (input.type === 'chat' || input.type === 'analyze') {
      await sendCurrentContext()
      if (!submitting.has(request)) return
    }
    const id = await window.lumia.ai(input)
    if (!submitting.has(request)) {
      await window.lumia.stopAi(id)
      return
    }
    inputs.set(id, input)
    const early = earlyJobs.get(id)
    if (early) receiveJob(early)
  } catch (error) {
    if (submitting.has(request)) notify(error)
  } finally {
    submitting.delete(request)
    if (!submitting.size) earlyJobs.clear()
  }
}
export function analyze(t: Transcript) {
  return enqueue({
    type: 'analyze',
    assetId: t.assetId,
    text: t.segments.map((s) => s.start + ' ' + s.text).join('\n'),
  })
}
// A retry of the same confirmed proposal should only request the missing images.
const generated = new WeakMap<TimelineOperation, MediaAsset>()
let planningId = 0
const closedReview = {
  pending: undefined, selection: undefined, checkedGroups: [], preview: undefined, confirmed: undefined, remaining: false,
}
export function cancelPlanning() {
  planningId++
  aiSet({ ...closedReview, planning: false })
}

function assertBase(change: PatchProposal, project: Project) {
  if (change.projectId && change.projectId !== project.id) throw Error('工程已切换')
  if (change.baseRevision !== project.revision) throw Error('工程版本已变化，请拒绝后重新提出修改')
}

async function withMedia(change: PatchProposal, project: Project, generate: boolean, request: number) {
  const check = () => {
    if (request !== planningId) throw Error('提案已取消')
    if (state().project !== project) throw Error('工程已变化，请重新生成提案')
  }
  check()
  assertBase(change, project)
  const operations: TimelineOperation[] = change.operations.filter((op) => op.type !== 'builtinSound' && op.type !== 'generateSticker')
  let working = operations.length ? apply(project, { ...change, operations }) : project
  const sounds = new Map<string, MediaAsset>()
  const deferred: TimelineOperation[] = []
  for (const op of change.operations) {
    if (op.type !== 'builtinSound' && op.type !== 'generateSticker') continue
    check()
    if (!generate && op.type === 'generateSticker') {
      deferred.push(op)
      continue
    }
    const media = op.type === 'builtinSound'
      ? sounds.get(op.soundId) ?? await window.lumia.useBuiltinSfx(op.soundId, project.settings.proxy)
      : generated.get(op) ?? await prepareSticker(op, project)
    check()
    if (op.type === 'builtinSound') sounds.set(op.soundId, media)
    else generated.set(op, media)
    const known = working.assets.find((asset) => asset.hash === media.hash)
    const placement = op.type === 'generateSticker' ? op.placement : undefined
    const edits = insert(working, known ?? media, op.at, op.type === 'generateSticker' ? { boundary: 0 } : undefined, placement?.duration)
    if (!known) edits.unshift({ type: 'addAsset', asset: media })
    const last = edits.at(-1)
    if (last?.type === 'insert') {
      if (op.type === 'builtinSound') {
        last.clip.transform.volume = 10 ** (op.gainDb / 20)
        if (last.clip.kind === 'audio') last.clip.sfx = true
      } else if (last.clip.kind === 'image') {
        last.clip.transform.scale = placement?.scale ?? .32
        last.clip.transform.x = placement?.x ?? 0
        last.clip.transform.y = placement?.y ?? 0
        last.clip.blendMode = op.blendMode
      }
    }
    working = apply(working, patch(working, '准备素材', edits))
    operations.push(...edits)
  }
  check()
  return { ...change, operations: [...operations, ...deferred], atomic: true }
}
async function preparePlan(plan: () => PatchProposal | Promise<PatchProposal>) {
  const { project } = state()
  if (ai().pending || ai().planning) throw Error('请先处理当前提案')
  const request = ++planningId
  aiSet({ planning: true })
  try {
    const ready = await withMedia(await plan(), project, false, request)
    if (request !== planningId || state().project !== project) throw Error('提案已取消或工程已变化')
    propose(ready, true)
  } finally {
    if (request === planningId) aiSet({ planning: false })
  }
}
export function applyProposalWithMedia(plan: PatchProposal) {
  return preparePlan(() => plan)
}
export async function applyStyle(strength = 1, whole = true, tuning?: StyleTuning) {
  const active = useStudio.getState().active
  if (!active || ai().planning || ai().pending) return
  const { project, selected } = state()
  try {
    await preparePlan(() => window.lumia.planStyle(project, active.id, whole ? [] : selected, strength, tuning ?? active.tuning))
  } catch (error) {
    if (state().project === project) notify(error)
  }
}
export async function recordStyleFeedback(
  decision: StyleDecision,
  verdict: 'less' | 'disable' | 'more',
) {
  const active = useStudio.getState().active
  if (!active) return notify('请先在风格工坊挂载目标风格后再记录个人偏好')
  try {
    const loaded = await invokeStudio({ action: 'load', skillId: active.id })
    const current = loaded.skill?.manifest ?? active
    const calibrated = calibrateStyleFromFeedback(current, {
      ruleId: decision.ruleId,
      actionType: decision.actionType,
      verdict,
    })
    await invokeStudio({
      action: 'updateStyle',
      skillId: current.id,
      revision: current.revision,
      author: current.author ?? '',
      license: current.license ?? 'All rights reserved',
      rules: calibrated.rules,
      tuning: calibrated.tuning,
    })
    notify(
      verdict === 'disable'
        ? `已记住偏好：停用「${decision.ruleName}」，下次套用风格将不再触发`
        : `已记住偏好：降低「${decision.ruleName}」的触发频率与幅度`,
      'ok',
    )
  } catch (error) {
    notify(error)
  }
}
export function propose(change: PatchProposal, prepared = false) {
  const checked = proposal.parse(change)
  if (checked.actor !== 'agent') throw Error('提案来源无效')
  const { project } = state()
  assertBase(checked, project)
  const { settings } = project
  for (const op of checked.operations) {
    if (op.type === 'settings') {
      if (op.settings.proxy !== settings.proxy || JSON.stringify(op.settings.background) !== JSON.stringify(settings.background))
        throw Error('剪辑提案只能调整磁吸、波纹和吸附开关')
      continue
    }
    if (prepared && op.type === 'addAsset') continue
    if (!['addTrack', 'addScene', 'mix', 'insert', 'replace', 'remove', 'bookmark', 'generateSticker', 'builtinSound'].includes(op.type))
      throw Error('提案中含有不支持的操作')
  }
  if (ai().pending || (ai().planning && !prepared)) throw Error('请先处理当前提案')
  if (checked.operations.some((op) => op.type === 'builtinSound')) {
    void applyProposalWithMedia(checked).catch((error) => {
      if (state().project === project) notify(error)
    })
    return
  }
  const operations = checked.operations.filter((op) => op.type !== 'generateSticker')
  const result = operations.length ? apply(project, { ...checked, operations }) : project
  trackOrder = [...result.tracks.overlay, ...result.tracks.audio].map((track) => track.id)
  openReview(checked)
  set({ panel: 'ai', playing: false })
}
export function ask(
  text: string,
  source?: string,
  scope: 'editor' | 'workshop' = 'editor',
  workshop?: WorkshopChatContext,
) {
  if (!text.trim()) return
  const priorHistory = (scope === 'workshop' ? ai().workshopMessages : ai().messages)
    .slice(-12)
    .map((m) => ({ role: m.role, text: m.text.slice(0, 4000) }))
    .filter((m) => m.text.trim().length > 0)
  if (scope === 'workshop') {
    message(text, 'user', source, 'workshop')
    void enqueue({
      type: 'chat',
      text: text.trim(),
      ...(priorHistory.length ? { history: priorHistory } : {}),
      scope: 'workshop',
      workshop,
    })
    return
  }
  const { project, selected, tick } = state()
  if (/按.*风格|套用.*风格|一键剪辑/.test(text) && useStudio.getState().active) {
    void applyStyle(1, !/当前|选中/.test(text))
    return
  }
  const region = ai().region
  message(text, 'user', source ?? (region ? '圈选 / ' + region.ids.length + ' 个图层' : undefined), 'editor')
  try {
    const change = parseCommand(project, region?.ids ?? selected, region?.tick ?? tick, text.trim())
    if (change) propose(change)
    else
      void enqueue({
        type: 'chat',
        scope: 'editor',
        ...(priorHistory.length ? { history: priorHistory } : {}),
        text: region
          ? text +
            '\n选区 ' +
            JSON.stringify({
              tick: region.tick,
              x: region.x,
              y: region.y,
              width: region.width,
              height: region.height,
              ids: region.ids,
            })
          : text,
        ...(region ? { image: region.thumbnail } : {}),
      })
    aiSet({ region: undefined })
  } catch (error) {
    message(String(error), 'assistant', undefined, 'editor')
  }
}

function recordFeedback(
  summary: string,
  outcome: 'accepted' | 'partial' | 'rejected' | 'reverted',
  detail?: string,
  entities?: string[],
) {
  const projectId = state().project?.id
  void window.lumia
    .memoryFeedback({
      ...(projectId ? { projectId } : {}),
      summary: summary.slice(0, 400),
      outcome,
      ...(detail ? { detail: detail.slice(0, 1000) } : {}),
      ...(entities?.length ? { entities: entities.slice(0, 24) } : {}),
    })
    .catch(() => {})
}

function operationEntities(ops: TimelineOperation[]) {
  const ids = new Set<string>()
  for (const op of ops) {
    if (op.type === 'insert' || op.type === 'replace') ids.add(op.clip.id)
    else if (op.type === 'remove') ids.add(op.id)
  }
  return [...ids]
}

function needsConfirmation(ops: TimelineOperation[]) {
  return ops.length > 1 || ops.some((op) => op.type === 'remove' || op.type === 'replace' || op.type === 'settings')
}

// Track indices in a multi-step plan refer to the state *after* previous steps.
// Rebase each subset against the tracks that actually exist, in the validated final order.
let trackOrder: string[] = []
function projectGroups(pending: PatchProposal, groups: TimelineOperation[][], indices: number[]) {
  const { tracks } = state().project
  const present = {
    audio: new Set(tracks.audio.map((lane) => lane.id)),
    overlay: new Set(tracks.overlay.map((lane) => lane.id)),
  }
  const operations = indices.flatMap((i) => groups[i]).map((op) => {
    if (op.type !== 'addTrack') return op
    const lanes = op.track.kind === 'audio' ? present.audio : present.overlay
    const position = trackOrder.indexOf(op.track.id)
    const index = trackOrder.slice(0, position).filter((id) => lanes.has(id)).length
    lanes.add(op.track.id)
    return position < 0 ? op : { ...op, index }
  })
  return { ...pending, operations }
}

function openReview(pending: PatchProposal) {
  const checkedGroups = proposalGroups(pending).map((_, i) => i)
  aiSet({ ...closedReview, pending, checkedGroups, selection: pending })
}

export function selectGroups(indices: number[]) {
  const { pending, planning } = ai()
  if (!pending || planning || pending.baseRevision !== state().project.revision) return
  const groups = proposalGroups(pending)
  const checkedGroups = groups.flatMap((_, i) => indices.includes(i) ? [i] : [])
  if (checkedGroups.join() === ai().checkedGroups.join()) return
  const selection = checkedGroups.length === groups.length ? pending :
    checkedGroups.length ? projectGroups(pending, groups, checkedGroups) : undefined
  aiSet({ checkedGroups, selection, preview: undefined, confirmed: undefined })
}

export function togglePreview() {
  const { selection, preview, planning } = ai()
  if (!selection || planning) return
  try {
    aiSet({ preview: preview ? undefined : apply(state().project, selection), selecting: false })
    set({ playing: false })
  } catch (error) { notify(error) }
}

function finishDecision(pending: PatchProposal, indices: number[], accept: boolean) {
  const groups = proposalGroups(pending)
  const remaining = groups.flatMap((_, i) => indices.includes(i) ? [] : [i])
  const ops = indices.flatMap((i) => groups[i])
  if (remaining.length) {
    const rest = projectGroups(pending, groups, remaining)
    if (accept) rest.baseRevision = state().project.revision
    if (accept) aiSet({ ...closedReview, pending: rest, remaining: true })
    else openReview(rest)
  } else {
    aiSet(closedReview)
  }
  if (accept) {
    aiSet({
      undoRevision: state().project.revision,
      lastAcceptedSummary: pending.summary,
      lastDecisions: pending.decisions,
    })
  }
  const partial = accept && remaining.length > 0
  recordFeedback(pending.summary, accept ? (partial ? 'partial' : 'accepted') : 'rejected',
    undefined, operationEntities(ops))
  message(partial ? `已应用所选 ${indices.length}/${groups.length} 组修改` : accept ? '已应用' : '已拒绝',
    'assistant', pending.intent)
}

export async function decideSelected(indices: number[]) {
  selectGroups(indices)
  const { pending, selection, checkedGroups, confirmed, planning } = ai()
  if (!pending || !selection || planning) return
  const { project } = state()
  const ops = selection.operations
  let request: number | undefined
  try {
    assertBase(selection, project)
    if (confirmed !== checkedGroups.join() && needsConfirmation(ops)) {
      aiSet({ confirmed: checkedGroups.join() })
      return
    }
    let ready = selection
    if (ops.some((op) => op.type === 'generateSticker')) {
      for (const op of ops) {
        if (op.type === 'generateSticker' && op.provider !== 'magpie' && !ai().status?.configured.includes(op.provider))
          throw Error('请先配置图片模型密钥')
      }
      request = ++planningId
      aiSet({ planning: true, preview: undefined })
      ready = await withMedia(selection, project, true, request)
      if (request !== planningId || ai().pending !== pending || state().project !== project) return
    }
    acceptAgent(ready)
    finishDecision(pending, checkedGroups, true)
  } catch (error) {
    if (ai().pending === pending) notify(error)
  } finally {
    if (request === planningId) aiSet({ planning: false })
  }
}

export function decide(index: number, accept: boolean) {
  const { pending, planning, checkedGroups } = ai()
  if (!pending || planning) return
  const groups = proposalGroups(pending)
  if (index !== -1 && (!Number.isInteger(index) || !groups[index])) return
  if (accept) {
    if (index !== -1 && !checkedGroups.includes(index)) return
    return decideSelected(index === -1 ? checkedGroups : [index])
  }
  finishDecision(pending, index === -1 ? groups.map((_, i) => i) : [index], false)
}
export function revert() {
  if (ai().undoRevision !== state().project.revision) return notify('工程已更新，请使用时间线撤销')
  const summary = ai().lastAcceptedSummary
  cancelPlanning()
  changeHistory(true)
  aiSet({ undoRevision: undefined, lastAcceptedSummary: undefined, lastDecisions: undefined })
  if (summary) recordFeedback(summary, 'reverted')
  set({ panel: 'ai' })
}
async function complete(job: AiJob, input: AiInput) {
  const { result } = job
  if (!result) return
  const scope = input.type === 'chat' && input.scope === 'workshop' ? 'workshop' : 'editor'
  if ('emotion' in result) {
    if (!result.text) return notify('未识别到语音')
    ask(
      result.text,
      'SenseVoice / ' + [result.language, result.emotion, result.event].filter(Boolean).join(' / '),
    )
  } else if ('answer' in result) {
    const status = ai().status
    const provider = status?.settings.provider
    const modelId = status?.settings.model || ''
    const matchedMagpie = status?.magpie?.discovered?.find((m) => m.id === modelId)
    const model =
      provider === 'local'
        ? 'Qwen2.5 本地模型'
        : provider === 'magpie'
          ? 'Magpie / ' + (matchedMagpie?.magpieLabel || matchedMagpie?.displayName || modelId)
          : matchedMagpie?.magpieLabel
            ? `${matchedMagpie.magpieLabel} (${provider})`
            : provider
    message(result.answer, 'assistant', [model, ...(job.citations ?? [])].filter(Boolean).join(' / '), scope)
  } else if ('assetId' in input) {
    const p = state().project
    if (!p.assets.some((a) => a.id === input.assetId)) return notify('转写来源已从工程移除')
    if ('segments' in result) {
      const record = { ...result, assetId: input.assetId }
      if (commit('保存逐字稿', [{ type: 'transcript', record }])) {
        aiSet({ assetId: record.assetId })
        if (ai().autoTags) await analyze(record)
      }
    } else {
      const old = p.transcripts.find((t) => t.assetId === input.assetId)
      if (old && input.type === 'analyze' && input.text === old.segments.map((s) => s.start + ' ' + s.text).join('\n'))
        commit('分析逐字稿', [{ type: 'transcript', record: { ...old, analysis: result } }])
      else notify('逐字稿已变化，请重新分析')
    }
  }
}

interface Recording {
  stream?: MediaStream
  context?: AudioContext
  sampleRate?: number
  chunks: Float32Array[]
  timer?: number
  released?: boolean
  workletUrl?: string
}
let current: Recording | undefined
function resampleTo16k(chunks: Float32Array[], inputRate: number) {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  if (inputRate === 16000) return merged.subarray(0, 960000)
  const ratio = inputRate / 16000
  const length = Math.min(960000, Math.floor(total / ratio))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const pos = i * ratio
    const lo = Math.floor(pos)
    const hi = Math.min(total - 1, lo + 1)
    const frac = pos - lo
    out[i] = merged[lo] * (1 - frac) + merged[hi] * frac
  }
  return out
}

const workletSource = `class LumiaRecorder extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (ch) this.port.postMessage(ch.slice());
    return true;
  }
}
registerProcessor('lumia-recorder', LumiaRecorder);`

export async function record(down: boolean, discard = false) {
  if (down) {
    if (
      current ||
      state().modal ||
      ai().pending ||
      ai().planning ||
      ai().jobs.some((j) => j.kind === 'voice' && ['queued', 'running'].includes(j.status))
    )
      return
    const session: Recording = { chunks: [] }
    current = session
    set({ panel: 'ai', playing: false })
    aiSet({ recording: true })
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      })
      if (session.released) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      session.stream = stream
      const ctx = (session.context = new AudioContext({ sampleRate: 16000 }))
      session.sampleRate = ctx.sampleRate
      const source = ctx.createMediaStreamSource(stream)
      if (ctx.audioWorklet) {
        const blobUrl = URL.createObjectURL(new Blob([workletSource], { type: 'application/javascript' }))
        session.workletUrl = blobUrl
        try {
          await ctx.audioWorklet.addModule(blobUrl)
          if (session.released) return
          const node = new AudioWorkletNode(ctx, 'lumia-recorder')
          node.port.onmessage = (ev: MessageEvent<Float32Array>) => session.chunks.push(ev.data)
          source.connect(node).connect(ctx.destination)
        } catch {
          if (session.released) return
          const processor = ctx.createScriptProcessor(2048, 1, 1)
          processor.onaudioprocess = (e) => session.chunks.push(e.inputBuffer.getChannelData(0).slice())
          source.connect(processor).connect(ctx.destination)
        }
      } else {
        const processor = ctx.createScriptProcessor(2048, 1, 1)
        processor.onaudioprocess = (e) => session.chunks.push(e.inputBuffer.getChannelData(0).slice())
        source.connect(processor).connect(ctx.destination)
      }
      session.timer = window.setTimeout(() => void record(false), (ai().status?.settings.maxSeconds ?? 25) * 1000)
    } catch (error) {
      if (session.released) return
      notify(error)
      void record(false, true)
    }
  } else if (current) {
    const s = current
    current = undefined
    s.released = true
    clearTimeout(s.timer)
    s.stream?.getTracks().forEach((t) => t.stop())
    void s.context?.close().catch(() => {})
    if (s.workletUrl) URL.revokeObjectURL(s.workletUrl)
    aiSet({ recording: false })
    if (discard || !s.chunks.length) return
    const pcmFloat = resampleTo16k(s.chunks, s.sampleRate ?? 16000)
    const samples = new Int16Array(pcmFloat.length)
    for (let i = 0; i < pcmFloat.length; i++) samples[i] = Math.round(Math.max(-1, Math.min(1, pcmFloat[i])) * 32767)
    await enqueue({ type: 'voice', pcm: new Uint8Array(samples.buffer) })
  }
}
function afterPaint() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
}

async function waitForCaptureMedia(screen: HTMLElement) {
  const media = Array.from(screen.querySelectorAll('video, img'))
  const deadline = performance.now() + 2000
  while (media.some((node) => {
    if (node instanceof HTMLVideoElement) return node.seeking || node.readyState < 2
    return node instanceof HTMLImageElement && !node.complete
  })) {
    if (performance.now() > deadline) throw Error('预览素材加载超时')
    await afterPaint()
  }
  if (media.some((node) => node instanceof HTMLImageElement && !node.naturalWidth)) throw Error('预览图片加载失败')
}

export function initAssistant() {
  window.lumia.onModelProgress((progress) => {
    modelProgressRevision++
    aiSet({ modelTask: progress ?? undefined })
  })
  let timer: number
  let lastPlayheadUpdate = -Infinity
  let capture: { requestId: string; project: Project; at: number; tick: number; playing: boolean } | undefined
  let lastProjectId = state().project?.id
  let lastSceneId = state().project?.sceneId
  aiSet({
    messages: loadMessages(editorChatKey()),
    workshopMessages: loadMessages(workshopChatKey()),
  })
  const sync = (reloaded = false) => {
    const { id: pid, sceneId } = state().project ?? {}
    const switched = reloaded || pid !== lastProjectId || sceneId !== lastSceneId
    if (switched) {
      const projectChanged = pid !== lastProjectId
      lastProjectId = pid
      lastSceneId = sceneId
      cancelJobs()
      cancelPlanning()
      cancelCapture('工程或场景已切换')
      void record(false, true)
      aiSet({
        ...(projectChanged ? {
          messages: pid ? loadMessages(editorChatKey()) : [],
          workshopMessages: pid ? loadMessages(workshopChatKey()) : [],
        } : {}),
        undoRevision: undefined, lastAcceptedSummary: undefined, lastDecisions: undefined,
        region: undefined, selecting: false, assetId: undefined,
      })
    } else if (ai().pending && ai().pending?.baseRevision !== state().project.revision && ai().selection) {
      aiSet({ selection: undefined, preview: undefined, confirmed: undefined })
    }
    clearTimeout(timer)
    if (state().restoring) return
    timer = window.setTimeout(() => {
      if (capture) return
      const { project } = state()
      void sendCurrentContext()?.catch((error) => {
        if (state().project === project && !state().restoring) notify(error)
      })
    }, switched ? 0 : 120)
  }
  sync()
  // Hydrating a saved revision replaces both the project and its media generation, even for the same ID.
  useEditor.subscribe((next, last) => {
    // A failed context update publishes a toast. Only changes to the context should schedule another send.
    if (next.project === last.project && next.selected === last.selected &&
        next.mediaVersion === last.mediaVersion && next.restoring === last.restoring) {
      if (next.tick === last.tick && next.playing === last.playing) return
      // A continuous stream of frame ticks must not postpone a pending edit or resend a large project.
      if (next.playing) {
        if (capture || next.restoring || !ai().status?.mcpPort) return
        const now = performance.now()
        if (now - lastPlayheadUpdate < 120) return
        lastPlayheadUpdate = now
        const { project, tick } = next
        void window.lumia.mcpPlayhead(project.id, project.revision, tick).catch((error) => {
          if (state().project === project && state().playing) notify(error)
        })
        return
      }
    }
    sync(next.project !== last.project && next.mediaVersion !== last.mediaVersion)
  })
  useAI.subscribe((s, last) => {
    if (s.status === last.status) return
    const previous = last.status?.settings
    const next = s.status?.settings
    const permissions = ['shareFrames', 'shareTranscript', 'shareSkill'] as const
    if (previous && permissions.some((key) => !!previous[key] !== !!next?.[key])) {
      // A completed job can be the first refresh to observe a grant, after publishing its proposal.
      if (permissions.some((key) => previous[key] && !next?.[key])) {
        cancelJobs()
        cancelPlanning()
        cancelCapture('共享权限已收回')
        void record(false, true)
      }
      aiSet({ region: undefined, selecting: false })
    }
  })
  void refresh()
  function cancelCapture(reason: string) {
    if (!capture) return
    const { requestId } = capture
    finishCapture(requestId)
    window.lumia.captureFrameReady(requestId, undefined, reason)
  }
  function finishCapture(requestId: string) {
    if (capture?.requestId !== requestId) return
    const { project, at, tick, playing } = capture
    capture = undefined
    aiSet({ capture: undefined })
    if (state().project === project && state().tick === at && !state().playing) set({ tick, playing })
    // A pending project update may have expired while capture owned the preview.
    sync()
  }
  window.lumia.onCaptureFrame(({ requestId, at, project: previewProject }) => {
    void (async () => {
      let started = false
      try {
        const { project, tick, playing, modal } = state()
        if (capture) throw Error('已有取帧请求正在处理')
        if (modal || document.querySelector('.inline-text-editor')) throw Error('请先关闭弹窗或完成画布文字编辑')
        if (previewProject && (previewProject.id !== project.id || previewProject.sceneId !== project.sceneId))
          throw Error('工程或场景已切换')
        capture = { requestId, project, at, tick, playing }
        started = true
        aiSet({ capture: previewProject ?? ai().preview ?? project })
        set({ playing: false, tick: at })
        await afterPaint()
        if (capture?.requestId !== requestId) return
        const screen = document.querySelector<HTMLElement>('.preview .screen')
        if (!screen) throw Error('当前未处于剪辑台预览界面')
        await waitForCaptureMedia(screen)
        await afterPaint()
        if (capture?.requestId !== requestId) return
        const current = state()
        if (current.project !== project || current.tick !== at || current.playing || current.modal || !screen.isConnected)
          throw Error('预览已变化，本次取帧已取消')
        const box = screen.getBoundingClientRect()
        window.lumia.captureFrameReady(requestId, {
          x: Math.round(box.left),
          y: Math.round(box.top),
          width: Math.round(box.width),
          height: Math.round(box.height),
        })
      } catch (error) {
        if (started && capture?.requestId !== requestId) return
        finishCapture(requestId)
        window.lumia.captureFrameReady(requestId, undefined, error instanceof Error ? error.message : String(error))
      }
    })()
  })
  window.lumia.onCaptureFrameDone(finishCapture)
  window.lumia.onVoice((down) => void record(down))
  window.lumia.onProposal((p) => {
    if (p.projectId && p.projectId !== state().project.id) return
    try {
      propose(p)
    } catch (error) {
      notify(error)
    }
  })
  window.lumia.onAi(receiveJob)
}
export function changes(change: PatchProposal) {
  const clips = allClips(state().project.tracks)
  return change.operations.flatMap((op) => {
    if (op.type === 'insert' || op.type === 'replace')
      return [{ label: op.type === 'insert' ? '+ 新增' : '修改', clip: op.clip, type: op.type as string }]
    const clip = op.type === 'remove' ? clips.find((c) => c.id === op.id) : undefined
    return clip ? [{ label: '− 删除', clip, type: 'remove' }] : []
  })
}
