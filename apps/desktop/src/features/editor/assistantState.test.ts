import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest'
import type { AiJob, AiStatus, Job, MediaAsset, PatchProposal, Project, TimelineOperation } from '@lumia/core-schema'
import { apply, createProject, insert, patch } from '@lumia/editor-core'
import {
  ask, cancelJob, cancelPlanning, changes, clearChat, decide, decideSelected, enqueue, initAssistant,
  propose, refresh, revert, savePreferences, selectGroups, togglePreview, useAI,
} from './assistantState'
import { changeHistory, commit, hydrateLoadedProject, initialize, set, state } from './state'

vi.mock('./graphics', () => ({}))
vi.mock('../style-skills/client', () => ({ useStudio: { getState: () => ({}) } }))

let aiEvent: (job: AiJob) => void
let modelEvent: (progress: NonNullable<AiStatus['modelTask']> | null) => void
let mediaEvent: (job: Job) => void
let proposalEvent: (proposal: PatchProposal) => void
let captureFrame: (request: { requestId: string; at: number; project?: Project }) => void
let captureDone: (id: string) => void
const captureReady = vi.fn()
const ai = useAI.getState
const stopAi = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined)
const submit = vi.fn<() => Promise<string>>()
const aiStatus = vi.fn<() => Promise<AiStatus | undefined>>(async () => undefined)
const preferences = vi.fn<typeof window.lumia.preferences>()
const localSettings: AiStatus['settings'] = {
  provider: 'local', model: '', endpoint: '', hotkey: 'F8', mcp: false, maxSeconds: 25,
  shareTranscript: false, shareSkill: false, shareFrames: false,
}
const generate = vi.fn<(provider: string, prompt: string) => Promise<string>>()
const feedback = vi.fn(async () => {})
const storage = new Map<string, string>()

beforeAll(async () => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key),
    setItem: (key: string, value: string) => storage.set(key, value),
  })
  vi.stubGlobal('window', {
    setTimeout: vi.fn(),
    addEventListener: vi.fn(),
    lumia: {
      open: async () => ({ project: createProject(), missing: [] }),
      onJob: (listener: typeof mediaEvent) => { mediaEvent = listener },
      onAi: (listener: typeof aiEvent) => { aiEvent = listener },
      onModelProgress: (listener: typeof modelEvent) => { modelEvent = listener },
      onProposal: (listener: typeof proposalEvent) => { proposalEvent = listener },
      onVoice: vi.fn(),
      onCaptureFrame: (listener: typeof captureFrame) => { captureFrame = listener },
      onCaptureFrameDone: (listener: typeof captureDone) => { captureDone = listener },
      captureFrameReady: captureReady,
      onClose: vi.fn(), ready: vi.fn(), context: async () => {}, mcpPlayhead: vi.fn(async () => {}), aiStatus, preferences,
      memoryFeedback: feedback, generateImage: generate, stopAi, ai: submit,
    },
  })
  await initialize()
  initAssistant()
})
beforeEach(() => {
  vi.clearAllMocks()
  hydrateLoadedProject({ project: createProject(), missing: [] })
  useAI.setState({ status: undefined, modelTask: undefined })
})
afterAll(() => vi.unstubAllGlobals())

function plan(operations: TimelineOperation[], project = state().project): PatchProposal {
  return { ...patch(project, '编辑测试', operations), actor: 'agent', projectId: project.id }
}
function titles(count: number) {
  let working = state().project
  const operations: TimelineOperation[] = []
  for (let i = 0; i < count; i++) {
    const ops = insert(working, 'text', 0, { boundary: 0 })
    working = apply(working, plan(ops, working))
    operations.push(...ops)
  }
  return plan(operations)
}

test('context errors do not retry on notifications and syncing resumes after recovery', async () => {
  vi.useFakeTimers()
  const timer = window.setTimeout
  const context = vi.spyOn(window.lumia, 'context').mockRejectedValueOnce(Error('上下文更新失败'))
  try {
    window.setTimeout = setTimeout
    set({ tick: 120 })
    await vi.advanceTimersByTimeAsync(7000)
    expect(context).toHaveBeenCalledOnce()
    useAI.setState({ status: { state: 'offline', configured: [], models: [], settings: localSettings } })
    await vi.advanceTimersByTimeAsync(200)
    expect(context).toHaveBeenCalledOnce()
    set({ restoring: true, tick: 240 })
    await vi.advanceTimersByTimeAsync(200)
    expect(context).toHaveBeenCalledOnce()
    set({ restoring: false })
    await vi.advanceTimersByTimeAsync(200)
    expect(context).toHaveBeenCalledTimes(2)
    expect(context).toHaveBeenLastCalledWith(state().project, { selected: [], tick: 240 })
  } finally {
    window.setTimeout = timer
    context.mockRestore()
    vi.useRealTimers()
  }
})

test('starting MCP waits for the current undo revision and selection even before the debounce fires', async () => {
  const status: AiStatus = {
    state: 'ready', models: [], configured: [], mcpPort: 12345,
    settings: { ...localSettings, mcp: true },
  }
  commit('添加文字', insert(state().project, 'text', 0))
  commit('再加一行', insert(state().project, 'text', 0))
  changeHistory(true)
  const { project } = state()
  const selected = [project.tracks.overlay[0].clips[0].id]
  set({ selected, tick: 180 })
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  const context = vi.spyOn(window.lumia, 'context').mockReturnValueOnce(pending)
  preferences.mockResolvedValueOnce(status)
  try {
    const saving = savePreferences(status.settings)
    expect(context).toHaveBeenCalledWith(project, { selected, tick: 180 })
    expect(preferences).not.toHaveBeenCalled()
    release()
    await saving
    expect(preferences).toHaveBeenCalledWith(status.settings)
    expect(ai().status).toBe(status)
  } finally {
    release()
    context.mockRestore()
  }
})

test('playback never starves a new edit or resends the whole project on every frame', async () => {
  vi.useFakeTimers()
  const timer = window.setTimeout
  const context = vi.spyOn(window.lumia, 'context')
  try {
    window.setTimeout = setTimeout
    useAI.setState({ status: {
      state: 'ready', models: [], configured: [], mcpPort: 12345, settings: { ...localSettings, mcp: true },
    } })
    commit('添加文字', insert(state().project, 'text', 0))
    const { project } = state()
    for (let i = 0; i < 30; i++) {
      set({ playing: true, tick: i * 4000 })
      await vi.advanceTimersByTimeAsync(32)
    }
    expect(context).toHaveBeenCalledOnce()
    expect(context).toHaveBeenCalledWith(project, expect.anything())
    const calls = vi.mocked(window.lumia.mcpPlayhead).mock.calls
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.length).toBeLessThanOrEqual(8)
    expect(calls.at(-1)).toEqual([project.id, project.revision, expect.any(Number)])
    set({ playing: false })
    await vi.advanceTimersByTimeAsync(125)
    expect(context).toHaveBeenLastCalledWith(project, { selected: [], tick: 29 * 4000 })
  } finally {
    window.setTimeout = timer
    context.mockRestore()
    vi.useRealTimers()
  }
})

test('selection, track order, preview and real commits agree, including reverse acceptance and one undo', async () => {
  const base = state().project
  const proposal = titles(3)
  const expected = apply(base, proposal)
  propose(proposal)
  selectGroups([2, 2, 0.5, 10, -1])
  expect(ai().checkedGroups).toEqual([2])
  expect(changes(ai().selection!)).toHaveLength(1)
  togglePreview()
  expect(ai().preview!.tracks.overlay).toEqual([expected.tracks.overlay[2]])
  await decideSelected([2])
  expect(state().project).toBe(base)
  await decideSelected([1])
  expect(state().project).toBe(base)
  expect(ai().preview).toBeUndefined()
  expect(ai().confirmed).toBe('1')
  togglePreview()
  const preview = ai().preview
  await decideSelected([1])
  expect(state().project).toEqual(preview)
  expect(ai().selection).toBeUndefined()
  expect(ai().pending?.operations).toHaveLength(4)
  await decideSelected([1, 0])
  await decideSelected([0, 1])
  expect(state().project.tracks).toEqual(expected.tracks)
  expect(ai().pending).toBeUndefined()
  revert()
  expect(state().project.tracks).toEqual(base.tracks)
  expect(state().undo).toBe(false)
  expect(feedback).toHaveBeenLastCalledWith(expect.objectContaining({ projectId: base.id, outcome: 'reverted' }))
  changeHistory(false)
  expect(state().project.tracks).toEqual(expected.tracks)
})

test('empty selection, dismissal, stale edits and reverting with pending preview cannot leak into the canvas', async () => {
  propose(titles(2))
  selectGroups([])
  await decide(-1, true)
  togglePreview()
  expect(ai().selection).toBeUndefined()
  expect(ai().preview).toBeUndefined()
  await decideSelected([0])
  await decideSelected([0])
  selectGroups([0])
  togglePreview()
  expect(ai().preview).toBeDefined()
  revert()
  expect(ai().preview).toBeUndefined()
  expect(ai().pending).toBeUndefined()
  propose(titles(1))
  togglePreview()
  clearChat()
  expect(ai().preview).toBeUndefined()
  propose(titles(2))
  togglePreview()
  commit('手动修改', insert(state().project, 'text', 0))
  selectGroups([1])
  expect(ai().selection).toBeUndefined()
  expect(ai().preview).toBeUndefined()
  await decide(-1, true)
  expect(state().project.tracks.overlay).toHaveLength(1)
  decide(-1, false)
})

function sticker(prompt: string): TimelineOperation {
  return { type: 'generateSticker', provider: 'magpie', prompt, at: 0, transparent: true }
}
function finishImage(id: string, success = true) {
  const image: MediaAsset = {
    id, kind: 'image', name: id + '.png', sourcePath: id + '.png', hasAudio: false, durationTicks: 360000,
    hash: id === 'first' ? 'a'.repeat(64) : 'b'.repeat(64), width: 100, height: 100,
  }
  mediaEvent({ id, kind: 'import', status: success ? 'succeeded' : 'failed', progress: 1, stage: id,
    ...(success ? { assets: [image] } : { message: '生成失败' }) })
}

test('a single selected sticker generates just that prompt, keeps the other one for review, and undoes together', async () => {
  generate.mockImplementation(async (_, prompt) => {
    await Promise.resolve()
    finishImage(prompt)
    return prompt
  })
  const proposal = plan([sticker('first'), sticker('second')])
  expect(() => propose({ ...proposal, projectId: 'foreign' })).toThrow('工程已切换')
  expect(() => propose({ ...proposal, baseRevision: 33 })).toThrow('版本已变化')
  propose(proposal)
  await decideSelected([1])
  expect(generate.mock.calls).toEqual([['magpie', 'second', 1080, expect.anything()]])
  expect(state().project.assets.map((a) => a.id)).toEqual(['second'])
  expect(ai().pending?.operations).toEqual([sticker('first')])
  await decideSelected([0])
  expect(state().project.assets).toHaveLength(2)
  revert()
  expect(state().project.assets).toEqual([])
  expect(state().undo).toBe(false)
})

test('an atomic failure does not commit, retry reuses successful images, cancellation blocks late imports', async () => {
  let fail = true
  generate.mockImplementation(async (_, prompt) => {
    await Promise.resolve()
    finishImage(prompt, prompt !== 'second' || !fail)
    return prompt
  })
  propose({ ...plan([sticker('first'), sticker('second')]), atomic: true })
  await decide(0, true)
  await decide(0, true)
  expect(state().project.assets).toEqual([])
  expect(ai().pending).toBeDefined()
  fail = false
  await decide(0, true)
  expect(generate.mock.calls.map(([, prompt]) => prompt)).toEqual(['first', 'second', 'second'])
  expect(state().project.assets).toHaveLength(2)
  revert()
  generate.mockResolvedValue('late')
  propose(plan([sticker('late')]))
  const pending = decide(0, true)
  cancelPlanning()
  finishImage('late')
  await pending
  expect(state().project.assets).toEqual([])
  expect(ai().pending).toBeUndefined()
  expect(ai().planning).toBe(false)
})

function sendJob(id: string, status: AiJob['status']) {
  aiEvent({ id, kind: 'chat', status, stage: id, progress: 1,
    ...(status === 'succeeded' ? { result: { answer: id } } : { partial: id }) })
}

test('model tasks survive settings changes and stale catalog replies cannot revive finished work', async () => {
  const snapshot: AiStatus = {
    state: 'ready', models: [], configured: [], modelTask: { stage: '校验中', progress: 0.2 },
    settings: localSettings,
  }
  aiStatus.mockResolvedValueOnce(snapshot)
  await refresh(true)
  expect(ai().modelTask).toEqual(snapshot.modelTask)
  aiStatus.mockResolvedValueOnce(snapshot)
  const updating = refresh()
  modelEvent({ stage: '校验中', progress: 0.9 })
  await updating
  expect(ai().modelTask?.progress).toBe(0.9)
  aiStatus.mockResolvedValueOnce(snapshot)
  const finishing = refresh()
  modelEvent(null)
  await finishing
  expect(ai().modelTask).toBeUndefined()
})

test('a permission grant refreshed after the final reply keeps the proposal, revocation cancels pending work', async () => {
  const initial: AiStatus = {
    state: 'offline', models: [], configured: [],
    settings: localSettings,
  }
  const granted: AiStatus = {
    ...initial, settings: { ...initial.settings, shareTranscript: true, shareSkill: true, shareFrames: true },
  }
  useAI.setState({ status: initial })
  submit.mockResolvedValueOnce('tool-call')
  await enqueue({ type: 'chat', text: '标题和柔光' })
  const proposal = titles(2)
  proposalEvent(proposal)
  aiStatus.mockResolvedValueOnce(granted)
  sendJob('tool-call', 'succeeded')
  await Promise.resolve()
  expect(ai().status).toBe(granted)
  expect(ai().pending).toEqual(proposal)
  selectGroups([1])
  togglePreview()
  expect(ai().preview?.tracks.overlay).toHaveLength(1)
  submit.mockResolvedValueOnce('late')
  await enqueue({ type: 'chat', text: '继续' })
  sendJob('late', 'running')
  useAI.setState({ status: { ...granted, settings: { ...granted.settings, shareFrames: false } } })
  sendJob('late', 'succeeded')
  expect(stopAi).toHaveBeenCalledWith('late')
  expect(ai()).toMatchObject({ jobs: [], pending: undefined, preview: undefined, selection: undefined })
  expect(ai().messages.map((m) => m.text)).toEqual(['tool-call'])
})

test('early completions replay only for the matching request, cancellation discards late progress and results', async () => {
  submit.mockImplementationOnce(async () => {
    sendJob('done', 'succeeded')
    return 'done'
  })
  await enqueue({ type: 'chat', text: '问题' })
  expect(ai().messages.map((m) => m.text)).toEqual(['done'])
  submit.mockImplementationOnce(async () => {
    sendJob('active', 'running')
    return 'active'
  })
  await enqueue({ type: 'chat', text: '问题', scope: 'workshop' })
  expect(ai().jobs).toMatchObject([{ id: 'active', scope: 'workshop' }])
  cancelJob('active')
  sendJob('active', 'running')
  sendJob('active', 'succeeded')
  expect(stopAi).toHaveBeenCalledWith('active')
  expect(ai().jobs).toEqual([])
  expect(ai().workshopMessages).toEqual([])
})

test('project switch isolates drafts, workshop chat, late jobs, proposals and undo at the same revision', async () => {
  propose(titles(1))
  await decide(0, true)
  await decide(0, true)
  const old = state().project
  const stale = titles(1)
  propose(stale)
  togglePreview()
  submit.mockResolvedValueOnce('workshop')
  ask('仅工程 A', undefined, 'workshop')
  await Promise.resolve()
  await Promise.resolve()
  sendJob('workshop', 'running')
  expect(ai().jobs).toHaveLength(1)
  let finish!: (id: string) => void
  submit.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  const registering = enqueue({ type: 'voice', pcm: new Uint8Array([1]) })
  const next: Project = { ...createProject(), revision: old.revision }
  hydrateLoadedProject({ project: next, missing: [] })
  finish('voice')
  await registering
  sendJob('workshop', 'failed')
  proposalEvent(stale)
  aiEvent({ id: 'voice', kind: 'voice', status: 'succeeded', progress: 1, stage: '语音',
    result: { text: '添加文字', emotion: '', event: '', language: 'zh' } })
  expect(stopAi.mock.calls.map(([id]) => id).sort()).toEqual(['voice', 'workshop'])
  expect(ai()).toMatchObject({ messages: [], workshopMessages: [], jobs: [], pending: undefined,
    preview: undefined, undoRevision: undefined, lastAcceptedSummary: undefined })
  revert()
  expect(state().project).toBe(next)
  hydrateLoadedProject({ project: old, missing: [] })
  expect(ai().workshopMessages.map((m) => m.text)).toEqual(['仅工程 A'])
})

test('switching scenes during sticker generation cannot commit to the new scene or clear the newer request', async () => {
  generate.mockResolvedValueOnce('old').mockResolvedValueOnce('new')
  propose(plan([sticker('old')]))
  const old = decide(0, true)
  set({ project: { ...state().project, sceneId: 'another' } })
  propose(plan([sticker('new')]))
  const active = decide(0, true)
  finishImage('old')
  await old
  expect(ai().planning).toBe(true)
  expect(state().project.assets).toEqual([])
  cancelPlanning()
  finishImage('new')
  await active
  expect(state().project.assets).toEqual([])
})

test('reloading the same project revision releases capture and invalidates jobs, pending review and undo', async () => {
  vi.stubGlobal('document', { querySelector: () => null })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => callback(0))
  propose(titles(1))
  await decide(0, true)
  await decide(0, true)
  const reloaded = { ...state().project }
  expect(ai().undoRevision).toBe(reloaded.revision)
  submit.mockResolvedValueOnce('before-reload')
  await enqueue({ type: 'chat', text: '旧问题' })
  sendJob('before-reload', 'running')
  propose(titles(1))
  togglePreview()
  captureFrame({ requestId: 'old', at: 120000 })
  expect(ai().capture).toBeDefined()
  hydrateLoadedProject({ project: reloaded, missing: [] })
  sendJob('before-reload', 'succeeded')
  expect(stopAi).toHaveBeenCalledWith('before-reload')
  expect(captureReady).toHaveBeenCalledWith('old', undefined, '工程或场景已切换')
  expect(ai()).toMatchObject({ pending: undefined, undoRevision: undefined, capture: undefined, preview: undefined, jobs: [] })
  expect(ai().messages.map((m) => m.text)).toEqual(['已应用'])
  captureFrame({ requestId: 'new', at: 240000 })
  captureDone('old')
  expect(state().tick).toBe(240000)
  expect(ai().capture).toBe(reloaded)
  captureDone('new')
  await Promise.resolve()
  expect(state().tick).toBe(0)
  expect(captureReady).toHaveBeenCalledTimes(1)
})
