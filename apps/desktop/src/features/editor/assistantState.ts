import { create } from 'zustand'
import {
  allClips,
  proposal,
  type AiInput,
  type AiJob,
  type AiStatus,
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
import { acceptAgent, changeHistory, commit, notify, set, state, useEditor, requestSticker, prepareSticker } from './state'
import { invokeStudio, useStudio } from '../style-skills/client'

type Message = { role: 'user' | 'assistant'; text: string; source?: string }
interface Assistant {
  selecting?: boolean
  region?: import('@lumia/core-schema').SelectionRegion
  messages: Message[]
  workshopMessages: Message[]
  status?: AiStatus
  refreshing?: boolean
  jobs: AiJob[]
  pending?: PatchProposal
  lastDecisions?: StyleDecision[]
  preview?: Project
  planning?: boolean
  confirmed?: number
  recording: boolean
  assetId?: string
  autoTags: boolean
  undoRevision?: number
}
export const useAI = create<Assistant>(() => ({
  messages: [],
  workshopMessages: [],
  jobs: [],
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
export function clearChat(scope: 'editor' | 'workshop' = 'editor') {
  if (scope === 'workshop') {
    aiSet({ workshopMessages: [] })
    saveMessages('workshop', [])
  } else {
    aiSet({ messages: [], pending: undefined, confirmed: undefined })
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
      saveMessages('workshop', next)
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
let lastRefresh = 0
export async function refresh(start = false) {
  const request = ++statusRequest
  const previous = ai().status
  aiSet({ refreshing: true })
  try {
    const status = await window.lumia.aiStatus(start)
    // Saving preferences may have already installed a newer catalog.
    if (request === statusRequest && ai().status === previous) aiSet({ status })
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
export async function enqueue(input: AiInput) {
  try {
    const id = await window.lumia.ai(input)
    inputs.set(id, input)
  } catch (error) {
    notify(error)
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
async function withMedia(change: PatchProposal, project: Project, generate: boolean) {
  const operations: TimelineOperation[] = change.operations.filter((op) => op.type !== 'builtinSound' && op.type !== 'generateSticker')
  let working = operations.length ? apply(project, { ...change, operations }) : project
  const sounds = new Map<string, MediaAsset>()
  const deferred: TimelineOperation[] = []
  for (const op of change.operations) {
    if (op.type !== 'builtinSound' && op.type !== 'generateSticker') continue
    if (state().project !== project) throw Error('工程已变化，请重新生成提案')
    if (generate && !ai().pending?.operations.includes(op)) throw Error('提案已关闭')
    if (!generate && op.type === 'generateSticker') {
      deferred.push(op)
      continue
    }
    const media = op.type === 'builtinSound'
      ? sounds.get(op.soundId) ?? await window.lumia.useBuiltinSfx(op.soundId, project.settings.proxy)
      : generated.get(op) ?? await prepareSticker(op, project)
    if (op.type === 'builtinSound') sounds.set(op.soundId, media)
    else generated.set(op, media)
    const known = working.assets.find((asset) => asset.hash === media.hash)
    const placement = op.type === 'generateSticker' ? op.placement : undefined
    const edits = insert(working, known ?? media, op.at, op.type === 'generateSticker' ? { boundary: 0 } : undefined, placement?.duration)
    if (!known) edits.unshift({ type: 'addAsset', asset: media })
    const last = edits.at(-1)
    if (last?.type === 'insert') {
      if (op.type === 'builtinSound') last.clip.transform.volume = 10 ** (op.gainDb / 20)
      else if (last.clip.kind === 'image') {
        last.clip.transform.scale = placement?.scale ?? .32
        last.clip.transform.x = placement?.x ?? 0
        last.clip.transform.y = placement?.y ?? 0
        last.clip.blendMode = op.blendMode
      }
    }
    working = apply(working, patch(working, '准备素材', edits))
    operations.push(...edits)
  }
  if (state().project !== project) throw Error('工程已变化，请重新生成提案')
  return { ...change, operations: [...operations, ...deferred], atomic: true }
}
export async function applyProposalWithMedia(plan: PatchProposal) {
  const { project } = state()
  if (ai().planning) return
  if (ai().pending) aiSet({ pending: undefined, preview: undefined, confirmed: undefined })
  aiSet({ planning: true })
  try {
    const ready = await withMedia(plan, project, false)
    propose(ready, true)
  } finally {
    aiSet({ planning: false })
  }
}
export async function applyStyle(strength = 1, whole = true, tuning?: StyleTuning) {
  const active = useStudio.getState().active
  if (!active || ai().planning || ai().pending) return
  const { project, selected } = state()
  aiSet({ planning: true })
  try {
    const plan = await window.lumia.planStyle(project, active.id, whole ? [] : selected, strength, tuning ?? active.tuning)
    const ready = await withMedia(plan, project, false)
    propose(ready, true)
  } catch (error) {
    notify(error)
  } finally {
    aiSet({ planning: false })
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
  if (checked.actor !== 'agent' || checked.operations.some((op) =>
    !['addTrack', 'addScene', 'mix', 'insert', 'replace', 'remove', 'bookmark', 'generateSticker', 'builtinSound'].includes(op.type) &&
    !(prepared && op.type === 'addAsset')))
    throw Error('提案中含有不支持的操作')
  if (ai().pending) throw Error('请先处理当前提案')
  if (checked.operations.some((op) => op.type === 'builtinSound')) {
    void withMedia(checked, state().project, false).then((next) => propose(next, true)).catch(notify)
    return
  }
  const operations = checked.operations.filter((op) => op.type !== 'generateSticker')
  if (operations.length) apply(state().project, { ...checked, operations })
  aiSet({ pending: checked, preview: undefined, confirmed: undefined, undoRevision: undefined })
  set({ panel: 'ai', playing: false })
}
export function ask(
  text: string,
  source?: string,
  scope: 'editor' | 'workshop' = 'editor',
  workshop?: WorkshopChatContext,
) {
  if (!text.trim()) return
  if (scope === 'workshop') {
    message(text, 'user', source, 'workshop')
    void enqueue({
      type: 'chat',
      text: text.trim(),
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
export function decide(index: number, accept: boolean) {
  const { pending, confirmed } = ai()
  if (!pending || ai().planning) return
  const groups = proposalGroups(pending)
  const ops = index === -1 ? pending.operations : groups[index]
  if (!ops) return
  const p = state().project
  if (accept && (pending.baseRevision !== p.revision || pending.projectId && pending.projectId !== p.id))
    return notify('工程版本已变化，请拒绝后重新提出修改')
  if (accept && confirmed !== index && (ops.length > 1 || ops.some((op) => op.type === 'remove' || op.type === 'replace'))) {
    aiSet({ confirmed: index })
    return
  }
  if (accept) {
    if (ops.some((op) => op.type === 'generateSticker' && (ops.length > 1 || op.placement))) {
      aiSet({ planning: true, preview: undefined })
      void withMedia({ ...pending, operations: ops }, p, true).then((result) => {
        if (ai().pending !== pending) return
        acceptAgent(result)
        aiSet({ pending: undefined, confirmed: undefined, undoRevision: state().project.revision })
        message('已应用', 'assistant', pending.intent)
      }).catch(notify).finally(() => aiSet({ planning: false }))
      return
    }
    if (ops[0].type === 'generateSticker') {
      const provider = ops[0].provider
      if (provider !== 'magpie' && !ai().status?.configured.includes(provider))
        return notify('请先配置图片模型密钥')
      aiSet({ pending: undefined, confirmed: undefined })
      message('正在生成透明贴纸/特效…', 'assistant', pending.intent)
      void requestSticker(pending, (result) => {
        if (result.status === 'applied') {
          aiSet({ undoRevision: result.revision })
          message('已生成并添加贴纸', 'assistant', pending.intent)
        } else if (result.status === 'saved') {
          message('工程已变化，贴纸已保存到素材库', 'assistant', pending.intent)
        } else {
          message(result.message, 'assistant', pending.intent)
        }
      }).catch((error) => {
        notify(error)
        message(error instanceof Error ? error.message : String(error), 'assistant', pending.intent)
      })
      return
    }
    try {
      acceptAgent({ ...pending, operations: ops })
    } catch (error) {
      notify(error)
      return
    }
    aiSet({ undoRevision: state().project.revision, ...(pending.decisions?.length ? { lastDecisions: pending.decisions } : {}) })
  }
  const rest = groups.filter((_, i) => index !== -1 && index !== i).flat()
  aiSet({
    preview: undefined,
    confirmed: undefined,
    pending: rest.length
      ? { ...pending, baseRevision: accept ? state().project.revision : pending.baseRevision, operations: rest }
      : undefined,
  })
  message(accept ? '已应用' : '已拒绝', 'assistant', pending.intent)
}
export function revert() {
  if (ai().undoRevision !== state().project.revision) return notify('工程已更新，请使用时间线撤销')
  changeHistory(true)
  aiSet({ undoRevision: undefined, pending: undefined })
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

export async function record(down: boolean) {
  if (down) {
    if (
      current ||
      state().modal ||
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
          const node = new AudioWorkletNode(ctx, 'lumia-recorder')
          node.port.onmessage = (ev: MessageEvent<Float32Array>) => session.chunks.push(ev.data)
          source.connect(node).connect(ctx.destination)
        } catch {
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
      notify(error)
      void record(false)
    }
  } else if (current) {
    const s = current
    current = undefined
    s.released = true
    clearTimeout(s.timer)
    s.stream?.getTracks().forEach((t) => t.stop())
    await s.context?.close()
    if (s.workletUrl) URL.revokeObjectURL(s.workletUrl)
    aiSet({ recording: false })
    if (!s.chunks.length) return
    const pcmFloat = resampleTo16k(s.chunks, s.sampleRate ?? 16000)
    const samples = new Int16Array(pcmFloat.length)
    for (let i = 0; i < pcmFloat.length; i++) samples[i] = Math.round(Math.max(-1, Math.min(1, pcmFloat[i])) * 32767)
    await enqueue({ type: 'voice', pcm: new Uint8Array(samples.buffer) })
  }
}
export function initAssistant() {
  let timer: number
  let lastProjectId = state().project?.id
  aiSet({
    messages: loadMessages(editorChatKey()),
    workshopMessages: loadMessages('workshop'),
  })
  const sync = () => {
    const pid = state().project?.id
    if (pid && pid !== lastProjectId) {
      lastProjectId = pid
      aiSet({ messages: loadMessages('editor.' + pid), pending: undefined, confirmed: undefined })
    }
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      const { project, selected, tick } = state()
      if (project?.id) void window.lumia.context(project, { selected, tick }).catch(notify)
    }, 120)
  }
  sync()
  useEditor.subscribe(sync)
  useAI.subscribe((s, last) => {
    if (s.status !== last.status) sync()
  })
  void refresh()
  window.lumia.onVoice((down) => void record(down))
  window.lumia.onProposal((p) => {
    try {
      propose(p)
    } catch (error) {
      notify(error)
    }
  })
  window.lumia.onAi((job) => {
    const running = ['queued', 'running'].includes(job.status)
    aiSet((s) => ({ jobs: [...s.jobs.filter((j) => j.id !== job.id), ...(running ? [job] : [])] }))
    if (running) return
    const input = inputs.get(job.id)
    inputs.delete(job.id)
    const scope = input?.type === 'chat' && input.scope === 'workshop' ? 'workshop' : 'editor'
    if (job.status === 'failed') {
      notify(job.message ?? job.stage)
      message(job.message ?? job.stage, 'assistant', undefined, scope)
    }
    if (job.status === 'cancelled') notify('任务已取消')
    if (input && job.status === 'succeeded') void complete(job, input).catch(notify)
    void refresh()
  })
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
