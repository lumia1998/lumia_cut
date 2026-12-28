import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { request, type MemoryFilter, type MemorySnapshot } from '@lumia/core-schema'
import { HindsightMemory, memoryScope } from './memory'

const shared = { shareTranscript: true, shareSkill: true, shareFrames: true }
const firstProject = { scope: 'project', projectId: 'p1' } as const

function target({ bank, id, version }: MemorySnapshot['entries'][number], filter: MemoryFilter = firstProject) {
  return { bank, id, version, filter }
}

test('single edits are local, scoped, serialized and stale changes cannot alter another record', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-memory-manage-'))
  const send = vi.fn(async () => Response.json({ results: [{ text: '旧的私密内容' }] }))
  vi.stubGlobal('fetch', send)
  try {
    const memory = new HindsightMemory(root, () => 'http://127.0.0.1:8888', () => shared, () => 'p1')
    const scope = memoryScope('p1', undefined, shared)
    await memory.retain(scope.local!, {
      network: 'opinion', content: '旧的私密内容', entities: ['private_clip'], outcome: 'rejected',
    })
    await memory.retain(memoryScope('p10', undefined, shared).local!, { network: 'world', content: '其他工程' })
    await memory.retain('creator', { network: 'opinion', content: '全局字体' })
    send.mockClear()
    const snapshot = await memory.inspect(firstProject)
    expect(snapshot.entries.map((e) => e.content)).toEqual(['旧的私密内容'])
    const entry = target(snapshot.entries[0])
    expect(() => memory.change({ ...entry, filter: { scope: 'project', projectId: 'p10' }, action: 'delete' })).toThrow()
    for (const invalid of [{ content: '   ' }, { content: 'a'.repeat(2001) }, { content: '注入', entities: ['x'] }]) {
      expect(request.memoryChange.safeParse([{ ...entry, action: 'edit', ...invalid }]).success).toBe(false)
    }
    expect(request.memoryInspect.safeParse([{ scope: 'project', projectId: 'p1:editor' }, 0]).success).toBe(false)
    const edit = memory.change({ ...entry, action: 'edit', content: '  不要快切  ' })
    const stale = memory.change({ ...entry, action: 'delete' })
    await edit
    await expect(stale).rejects.toThrow('已更新')
    expect(memory.revision).toBeGreaterThan(0)
    const edited = (await memory.inspect(firstProject)).entries[0]
    expect(edited).toMatchObject({ bank: entry.bank, id: entry.id, content: '不要快切', pinned: false })
    await memory.change({ ...target(edited), action: 'pin', pinned: true })
    expect(send).not.toHaveBeenCalled()
    const reopened = new HindsightMemory(root)
    expect(await reopened.recall(scope.all, '字体', { limit: 1 })).toMatchObject([{
      id: entry.id, pinned: true, entities: [], topic: 'pacing', polarity: 'avoid',
    }])
    expect((await reopened.recall(scope.all, '快切'))[0].outcome).toBeUndefined()
    expect(await reopened.recall(memoryScope('p1').all, '')).toEqual([])
    expect(await reopened.recall(memoryScope('p10', undefined, shared).all, '')).not.toContainEqual(expect.objectContaining({ id: entry.id }))
    const pinned = (await memory.inspect(firstProject)).entries[0]
    await memory.change({ ...target(pinned), action: 'pin', pinned: false })
    const unpinned = (await memory.inspect(firstProject)).entries[0]
    expect(unpinned.pinned).toBe(false)
    await memory.change({ ...target(unpinned), action: 'delete' })
    expect(await memory.recall(scope.projectBanks, '旧的私密内容')).toEqual([])
    expect(send).not.toHaveBeenCalled()
    expect((await memory.inspect()).entries.map((e) => e.content).sort()).toEqual(['全局字体', '其他工程'].sort())
  } finally {
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})

test('deleting a record while external ranking is in flight invalidates the old local recall', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-recall-delete-'))
  let start!: () => void
  const started = new Promise<void>((resolve) => { start = resolve })
  let finish!: (response: Response) => void
  const pending = new Promise<Response>((resolve) => { finish = resolve })
  const send = vi.fn(() => {
    start()
    return pending
  })
  vi.stubGlobal('fetch', send)
  try {
    const bank = memoryScope('p1', undefined, shared).local!
    await new HindsightMemory(root).retain(bank, { network: 'opinion', content: '旧字幕偏好' })
    const memory = new HindsightMemory(root, () => 'http://127.0.0.1:8888', () => shared, () => 'p1')
    const [record] = (await memory.inspect(firstProject)).entries
    const recall = memory.recall([bank], '字幕')
    await started
    await memory.change({ ...target(record), action: 'delete' })
    finish(Response.json({ results: [{ metadata: { id: record.id }, text: record.content }] }))
    expect(await recall).toEqual([])
    expect(await memory.recall([bank], '字幕')).toEqual([])
    expect(send).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})

test('edited feedback is visible only in local settings and cannot cross sharing scopes via recall or reflect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-feedback-'))
  try {
    const memory = new HindsightMemory(root)
    await memory.retainOutcome({ projectId: 'p1', summary: '私密对白', outcome: 'accepted' })
    const [feedback] = (await memory.inspect(firstProject)).entries
    expect(feedback.content).not.toContain('私密对白')
    await memory.change({ ...target(feedback), action: 'edit', content: '用户手写的私密字幕' })
    const [edited] = (await memory.inspect(firstProject)).entries
    await memory.change({ ...target(edited), action: 'pin', pinned: true })
    for (const prefs of [undefined, shared]) {
      expect(await memory.recall(memoryScope('p1', undefined, prefs).all, '字幕')).toEqual([])
    }
    await memory.retainOutcome({ projectId: 'p1', summary: '字幕', outcome: 'rejected' })
    await memory.retainOutcome({ projectId: 'p1', summary: '字幕', outcome: 'reverted' })
    expect(JSON.stringify(await memory.reflect('project:p1'))).not.toContain('私密字幕')
    expect((await memory.inspect(firstProject)).entries[0]).toMatchObject({ content: '用户手写的私密字幕', pinned: true })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('project filtering precedes paging, old v2 records open, and retention and reflection preserve pins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-pins-'))
  try {
    const memory = new HindsightMemory(root)
    const filter = { scope: 'creator' } as const
    await memory.retain('project:p1:workshop:w:r:e:111', { network: 'world', content: '工作坊' })
    const opinion = await memory.retain('creator', { network: 'opinion', content: '以后字幕用白色' })
    const file = join(root, 'memory', 'creator.json')
    const data = JSON.parse(await readFile(file, 'utf8'))
    data.records.push(...Array.from({ length: 399 }, (_, i) => ({
      ...opinion, id: 'info' + i, network: 'world', content: '事实' + i,
    })))
    await writeFile(file, JSON.stringify(data))
    const first = (await memory.inspect(filter)).entries[0]
    await memory.change({ ...target(first, filter), action: 'pin', pinned: true })
    await memory.retain('creator', { network: 'opinion', content: '不要白色字幕' })
    await memory.reflect('creator', 'subtitle')
    expect((await memory.inspect(firstProject)).entries.map((e) => e.content)).toEqual(['工作坊'])
    expect((await memory.inspect(filter, 350)).entries).toHaveLength(50)
    expect((await memory.inspect(filter)).entries[0]).toMatchObject({ id: opinion.id, pinned: true })
    expect((await memory.recall(['creator'], '不要白色字幕', { limit: 1 }))[0].id).toBe(opinion.id)
    await memory.change({ ...target((await memory.inspect(filter)).entries[0], filter), action: 'delete' })
    expect((await memory.inspect(filter)).count).toBe(399)
    expect((await memory.inspect(firstProject)).count).toBe(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('HindsightMemory retains across 4 networks, deduplicates, and supersedes contradicting opinions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-memory-'))
  try {
    const memory = new HindsightMemory(root)
    await memory.retain('project:p1', {
      network: 'world',
      content: '当前视频为 9:16 竖屏科技口播，人物主体在画面偏左区域',
      entities: ['clip-main'],
    })
    const first = await memory.retain('creator', {
      network: 'opinion',
      topic: 'subtitle',
      polarity: 'prefer',
      content: '字幕统一使用亮黄色大字号',
    })
    // Near-duplicate strengthens confidence rather than duplicating the record
    const reinforced = await memory.retain('creator', {
      network: 'opinion',
      topic: 'subtitle',
      polarity: 'prefer',
      content: '字幕统一使用亮黄色大字号',
    })
    expect(reinforced.id).toBe(first.id)
    expect(reinforced.evidenceCount).toBe(2)

    // Contradictory newer preference automatically supersedes the old yellow subtitle belief
    const updated = await memory.retain('creator', {
      network: 'opinion',
      topic: 'subtitle',
      polarity: 'avoid',
      content: '亮黄字幕太刺眼了，不要再用亮黄色，改为白色细描边',
    })
    expect(updated.id).not.toBe(first.id)

    const recalled = await memory.recall(['project:p1', 'creator'], '字幕配色与主体位置', {
      entities: ['clip-main'],
      limit: 6,
    })
    expect(recalled.some((m) => m.id === updated.id)).toBe(true)
    expect(recalled.some((m) => m.id === first.id)).toBe(false)
    expect(recalled.some((m) => m.network === 'world' && m.entities.includes('clip-main'))).toBe(true)
    const prompt = memory.formatForPrompt(recalled)
    expect(prompt).toContain('Hindsight')
    expect(prompt).toContain('白色细描边')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test.each([
  ['统一用', '不要统一用', 'avoid'],
  ['36', '48', 'prefer'],
  ['白色', '黄色', 'prefer'],
])('editing a preference from %s to %s replaces it after reopening a different project', async (before, after, polarity) => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-preference-'))
  try {
    const memory = new HindsightMemory(root)
    const original = '记住以后做教程的字幕统一用36号白色粗体字加两像素黑色描边'
    const correction = original.replace(before, after)
    await memory.retainUserTurn('p1', original, [], shared)
    await memory.retainUserTurn('p1', correction, [], shared)
    const reopened = new HindsightMemory(root)
    const scope = memoryScope('p2', undefined, shared)
    const preferences = await reopened.recall(scope.all, '教程字幕')
    expect(preferences).toMatchObject([{ content: correction, polarity, evidenceCount: 1 }])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('HindsightMemory learns from repeated rejections/reverts via reflect and survives reload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-reflect-'))
  try {
    const memory = new HindsightMemory(root)
    await memory.retain('creator', {
      network: 'opinion',
      topic: 'zoom',
      polarity: 'prefer',
      content: '默认开场加大幅度推近',
    })
    await memory.retainOutcome({
      projectId: 'p2',
      summary: '应用运镜 缓慢推进 140%',
      outcome: 'rejected',
    })
    await memory.retainOutcome({
      projectId: 'p2',
      summary: '应用运镜 冲击回弹',
      outcome: 'reverted',
    })
    // Reopen fresh instance from disk to verify atomic persistence
    const reopened = new HindsightMemory(root)
    const report = await reopened.reflect('project:p2', 'zoom')
    expect(report.activeOpinions.some((o) => o.topic === 'zoom' && o.polarity === 'avoid')).toBe(true)
    expect(report.activeOpinions.some((o) => o.topic === 'zoom' && o.polarity === 'prefer')).toBe(false)
    expect((await reopened.reflect('creator', 'zoom')).activeOpinions).toMatchObject([{ polarity: 'prefer' }])

    const autoSaved = await reopened.retainUserTurn('p2', '记住以后转场不要太花，这个视频是抖音横屏测评', ['clip-1'])
    expect(autoSaved.map((r) => r.network).sort()).toEqual(['opinion', 'world'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('HindsightMemory gracefully falls back to local bank when optional external server fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lumia-ext-mem-'))
  const originalFetch = globalThis.fetch
  try {
    const offline = vi.fn().mockRejectedValue(new Error('offline'))
    globalThis.fetch = offline
    const memory = new HindsightMemory(root, () => 'http://127.0.0.1:8888', () => shared, () => 'p1')
    const bank = memoryScope('p1', undefined, shared).local!
    await memory.retain(bank, { network: 'world', content: '离线模式下本地记忆仍可用' })
    const hits = await memory.recall([bank], '离线 本地记忆')
    expect(offline).toHaveBeenCalledTimes(2)
    expect(hits).toHaveLength(1)
    expect(hits[0].content).toContain('离线模式')
  } finally {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  }
})
