import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { HindsightMemory } from './memory'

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
    const report = await reopened.reflect('creator', 'zoom')
    expect(report.activeOpinions.some((o) => o.topic === 'zoom' && o.polarity === 'avoid')).toBe(true)
    expect(report.activeOpinions.some((o) => o.topic === 'zoom' && o.polarity === 'prefer')).toBe(false)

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
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch
    const memory = new HindsightMemory(root, () => 'http://127.0.0.1:8888')
    await memory.retain('creator', { network: 'world', content: '离线模式下本地记忆仍可用' })
    const hits = await memory.recall(['creator'], '离线 本地记忆')
    expect(hits).toHaveLength(1)
    expect(hits[0].content).toContain('离线模式')
  } finally {
    globalThis.fetch = originalFetch
    await rm(root, { recursive: true, force: true })
  }
})
