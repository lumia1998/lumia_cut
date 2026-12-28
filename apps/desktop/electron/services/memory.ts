import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { atomic } from './store'

/**
 * Hindsight-inspired structured local agent memory (Retain / Recall / Reflect).
 * Organizes memories into four logical networks per bank:
 *  - world: objective project/domain facts and explicit conventions
 *  - experience: episodic records of agent proposals & user outcomes (accepted / rejected / reverted)
 *  - entity: profiles/notes bound to specific clips, assets, styles, or tracks
 *  - opinion: evolving creator aesthetic preferences with confidence & contradiction superseding
 */
export const memoryNetwork = z.enum(['world', 'experience', 'entity', 'opinion'])
export type MemoryNetwork = z.infer<typeof memoryNetwork>

export const memoryTopic = z.enum([
  'subtitle',
  'color',
  'zoom',
  'transition',
  'pacing',
  'sfx',
  'layout',
  'matting',
  'audio',
  'general',
])
export type MemoryTopic = z.infer<typeof memoryTopic>

export const memoryRecord = z.strictObject({
  id: z.string().min(1).max(80),
  network: memoryNetwork,
  topic: memoryTopic.default('general'),
  content: z.string().trim().min(1).max(2000),
  entities: z.array(z.string().min(1).max(120)).max(24).default([]),
  polarity: z.enum(['prefer', 'avoid', 'neutral']).default('neutral'),
  outcome: z.enum(['accepted', 'partial', 'rejected', 'reverted']).optional(),
  confidence: z.number().min(0.05).max(1).default(0.7),
  createdAt: z.string().max(64),
  updatedAt: z.string().max(64),
  evidenceCount: z.int().min(1).max(999).default(1),
  supersededBy: z.string().max(80).optional(),
})
export type MemoryRecord = z.infer<typeof memoryRecord>

const memoryBankFile = z.strictObject({
  schemaVersion: z.literal(1),
  bank: z.string().min(1).max(120),
  records: z.array(memoryRecord).max(400),
})

export interface RetainInput {
  network: MemoryNetwork
  content: string
  topic?: MemoryTopic
  entities?: string[]
  polarity?: 'prefer' | 'avoid' | 'neutral'
  outcome?: 'accepted' | 'partial' | 'rejected' | 'reverted'
  confidence?: number
}

export interface RecalledMemory extends MemoryRecord {
  bank: string
  score: number
}

export interface ReflectReport {
  bank: string
  superseded: number
  promoted: number
  activeOpinions: MemoryRecord[]
  entitySummaries: MemoryRecord[]
  summary: string
}

const TOPIC_PATTERNS: [MemoryTopic, RegExp][] = [
  ['subtitle', /字幕|花字|气泡|字号|字体|描边|逐字|卡拉|高亮|文案|caption|title/i],
  ['color', /调色|滤镜|色温|暖调|冷调|饱和|对比度|黑白|青橙|lut|hsl|曲线|美颜/i],
  ['zoom', /推近|拉远|缩放|运镜|放大|摇镜|关键帧|抖动|zoom|pan/i],
  ['transition', /转场|闪白|黑场|叠化|擦除|甩镜|波纹|transition/i],
  ['pacing', /节奏|快切|慢切|镜长|留白|停顿|粗剪|静音|气口|变速|卡点|pacing/i],
  ['sfx', /音效|提示音|重击|呼啸|bgm|配乐|闪避|sfx/i],
  ['layout', /位置|居中|左上|右上|底部|顶部|安全区|遮挡|排版|画中画|裁切|裁剪/i],
  ['matting', /抠像|抠图|绿幕|色度键|发丝|背景|透明/i],
  ['audio', /音量|配音|降噪|压缩|限幅|响度|均衡|变声|淡入|淡出|人声/i],
]

export function inferTopic(text: string): MemoryTopic {
  for (const [topic, regex] of TOPIC_PATTERNS) {
    if (regex.test(text)) return topic
  }
  return 'general'
}

function inferPolarity(text: string): 'prefer' | 'avoid' | 'neutral' {
  if (/不要|别用|别加|太刺眼|太快|太慢|太花|太猛|不喜欢|禁用|取消|少用|讨厌|避免|去掉|过曝|遮挡/.test(text)) {
    return 'avoid'
  }
  if (/以后|记住|偏好|喜欢|优先|统一用|都用|保持|想要|更喜欢|默认用|必须/.test(text)) {
    return 'prefer'
  }
  return 'neutral'
}

function tokenize(text: string): Set<string> {
  const tokens = new Set<string>()
  const lower = text.toLowerCase()
  for (const word of lower.match(/[a-z0-9_-]{2,}/g) ?? []) tokens.add(word)
  const cjk = lower.match(/[\u4e00-\u9fff]+/g) ?? []
  for (const run of cjk) {
    if (run.length === 1) {
      tokens.add(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
  }
  return tokens
}

function sanitizeBank(bank: string) {
  const clean = bank.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100)
  if (!clean) throw Error('无效的记忆库名称')
  return clean
}

function textSimilarity(a: string, b: string) {
  const ta = tokenize(a)
  const tb = tokenize(b)
  if (!ta.size || !tb.size) return 0
  let common = 0
  for (const tok of ta) if (tb.has(tok)) common++
  return common / Math.max(ta.size, tb.size)
}

export class HindsightMemory {
  private tail = Promise.resolve()
  constructor(
    readonly root: string,
    private externalUrl?: () => string | undefined,
  ) {}

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn)
    this.tail = next.then(() => {}, () => {})
    return next
  }

  private bankPath(bank: string) {
    return join(this.root, 'memory', sanitizeBank(bank) + '.json')
  }

  private async readBank(bank: string): Promise<MemoryRecord[]> {
    try {
      const raw = JSON.parse(await readFile(this.bankPath(bank), 'utf8'))
      return memoryBankFile.parse(raw).records
    } catch {
      return []
    }
  }

  private async writeBank(bank: string, records: MemoryRecord[]) {
    const dir = join(this.root, 'memory')
    await mkdir(dir, { recursive: true })
    const trimmed = records.slice(-400)
    const data = memoryBankFile.parse({ schemaVersion: 1, bank: sanitizeBank(bank), records: trimmed })
    await atomic(this.bankPath(bank), JSON.stringify(data))
  }

  private mirrorExternal(bank: string, record: MemoryRecord) {
    const base = this.externalUrl?.()?.trim().replace(/\/+$/, '')
    if (!base || !/^https?:\/\//i.test(base)) return
    const url = `${base}/v1/default/banks/${encodeURIComponent(sanitizeBank(bank))}/memories`
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ content: record.content, context: `${record.network}:${record.topic}`, metadata: { id: record.id, entities: record.entities } }],
      }),
      signal: AbortSignal.timeout(4000),
      redirect: 'error',
    }).catch(() => {})
  }

  private async recallExternal(bank: string, query: string, limit: number): Promise<RecalledMemory[]> {
    const base = this.externalUrl?.()?.trim().replace(/\/+$/, '')
    if (!base || !/^https?:\/\//i.test(base)) return []
    try {
      const url = `${base}/v1/default/banks/${encodeURIComponent(sanitizeBank(bank))}/memories/recall`
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, max_tokens: 1024, limit }),
        signal: AbortSignal.timeout(3500),
        redirect: 'error',
      })
      if (!response.ok) return []
      const body = (await response.json()) as { results?: { text?: string; content?: string; id?: string; type?: string }[] }
      const now = new Date().toISOString()
      return (body.results ?? [])
        .map((item, idx): RecalledMemory | null => {
          const text = (item.text ?? item.content ?? '').trim()
          if (!text) return null
          return {
            id: String(item.id ?? `ext_${idx}`),
            bank: bank + ':hindsight',
            network: (item.type === 'experience' || item.type === 'opinion' || item.type === 'entity' ? item.type : 'world') as MemoryNetwork,
            topic: inferTopic(text),
            content: text.slice(0, 800),
            entities: [],
            polarity: inferPolarity(text),
            confidence: 0.72,
            createdAt: now,
            updatedAt: now,
            evidenceCount: 1,
            score: 0.65 - idx * 0.03,
          }
        })
        .filter((entry): entry is RecalledMemory => entry !== null)
    } catch {
      return []
    }
  }

  retain(bank: string, input: RetainInput): Promise<MemoryRecord> {
    return this.serialize(async () => {
      const records = await this.readBank(bank)
      const now = new Date().toISOString()
      const content = input.content.trim().slice(0, 2000)
      if (!content) throw Error('记忆内容不能为空')
      const topic = input.topic ?? inferTopic(content)
      const polarity = input.polarity ?? inferPolarity(content)
      const entities = [...new Set((input.entities ?? []).map((e) => e.trim()).filter(Boolean))].slice(0, 24)

      // Reinforce an existing active memory when content is near-duplicate in the same network.
      const existing = records.find(
        (r) => !r.supersededBy && r.network === input.network && r.topic === topic && textSimilarity(r.content, content) >= 0.82,
      )
      if (existing) {
        existing.updatedAt = now
        existing.evidenceCount = Math.min(999, existing.evidenceCount + 1)
        existing.confidence = Number(Math.min(1, existing.confidence + 0.08).toFixed(2))
        existing.entities = [...new Set([...existing.entities, ...entities])].slice(0, 24)
        if (input.outcome) existing.outcome = input.outcome
        await this.writeBank(bank, records)
        return existing
      }

      const created: MemoryRecord = memoryRecord.parse({
        id: randomUUID(),
        network: input.network,
        topic,
        content,
        entities,
        polarity,
        ...(input.outcome ? { outcome: input.outcome } : {}),
        confidence: input.confidence ?? (input.network === 'opinion' ? 0.76 : 0.7),
        createdAt: now,
        updatedAt: now,
        evidenceCount: 1,
      })

      // If a newer strong opinion directly contradicts an older opinion on the same non-general topic,
      // supersede the stale belief immediately so recall always reflects the current preference.
      if (created.network === 'opinion' && created.topic !== 'general' && created.polarity !== 'neutral') {
        for (const old of records) {
          if (
            !old.supersededBy &&
            old.network === 'opinion' &&
            old.topic === created.topic &&
            old.polarity !== 'neutral' &&
            old.polarity !== created.polarity
          ) {
            old.supersededBy = created.id
            old.updatedAt = now
          }
        }
      }

      records.push(created)
      await this.writeBank(bank, records)
      this.mirrorExternal(bank, created)
      return created
    })
  }

  /**
   * Automatically extracts retainable facts/preferences from a user turn without extra LLM round-trips.
   */
  async retainUserTurn(projectId: string | undefined, userText: string, entityIds: string[] = []): Promise<MemoryRecord[]> {
    const trimmed = userText.trim()
    if (trimmed.length < 4) return []
    const saved: MemoryRecord[] = []
    const topic = inferTopic(trimmed)
    const polarity = inferPolarity(trimmed)
    const isExplicitPreference = /以后|记住|偏好|喜欢|不要|别用|别加|太刺眼|太快|太慢|太花|太猛|统一用|都用|保持|默认用|少用|避免/.test(trimmed)
    const isProjectFact = /这个视频|这条片子|当前项目|主体在|人物在|片尾|片头|目标平台|抖音|小红书|B站|YouTube|横屏|竖屏/i.test(trimmed)

    if (isExplicitPreference) {
      saved.push(
        await this.retain('creator', {
          network: 'opinion',
          topic,
          polarity: polarity === 'neutral' ? 'prefer' : polarity,
          content: trimmed.slice(0, 360),
          entities: entityIds,
          confidence: 0.82,
        }),
      )
    }
    if (projectId && isProjectFact) {
      saved.push(
        await this.retain('project:' + projectId, {
          network: 'world',
          topic,
          polarity: 'neutral',
          content: trimmed.slice(0, 360),
          entities: entityIds,
          confidence: 0.8,
        }),
      )
    }
    return saved
  }

  /**
   * Records episodic editing outcomes (accepted / partial / rejected / reverted) and triggers reflection.
   */
  async retainOutcome(params: {
    projectId?: string
    summary: string
    outcome: 'accepted' | 'partial' | 'rejected' | 'reverted'
    detail?: string
    entities?: string[]
  }): Promise<MemoryRecord> {
    const label = {
      accepted: '用户接受了提案',
      partial: '用户部分接受了提案',
      rejected: '用户拒绝了提案',
      reverted: '用户撤销了刚应用的修改',
    }[params.outcome]
    const content = `${label}：${params.summary}${params.detail ? '（' + params.detail + '）' : ''}`
    const topic = inferTopic(content)
    const polarity: 'prefer' | 'avoid' | 'neutral' =
      params.outcome === 'accepted' ? 'prefer' : params.outcome === 'rejected' || params.outcome === 'reverted' ? 'avoid' : 'neutral'
    const bank = params.projectId ? 'project:' + params.projectId : 'creator'
    const saved = await this.retain(bank, {
      network: 'experience',
      topic,
      polarity,
      outcome: params.outcome,
      content,
      entities: params.entities,
      confidence: params.outcome === 'reverted' ? 0.9 : 0.78,
    })
    if (params.projectId) {
      await this.retain('creator', {
        network: 'experience',
        topic,
        polarity,
        outcome: params.outcome,
        content,
        entities: params.entities,
        confidence: 0.72,
      })
    }
    await this.reflect('creator', topic)
    return saved
  }

  async recall(
    banks: string[],
    query: string,
    options: { limit?: number; networks?: MemoryNetwork[]; entities?: string[]; includeSuperseded?: boolean } = {},
  ): Promise<RecalledMemory[]> {
    const limit = Math.min(20, Math.max(1, options.limit ?? 6))
    const queryTokens = tokenize(query)
    const queryTopic = inferTopic(query)
    const entitySet = new Set(options.entities ?? [])
    const allowedNetworks = options.networks?.length ? new Set(options.networks) : null
    const now = Date.now()
    const networkWeight: Record<MemoryNetwork, number> = {
      opinion: 1.35,
      world: 1.15,
      entity: 1.1,
      experience: 1.0,
    }

    const candidates: RecalledMemory[] = []
    for (const bank of [...new Set(banks)]) {
      const records = await this.readBank(bank)
      for (const record of records) {
        if (!options.includeSuperseded && record.supersededBy) continue
        if (allowedNetworks && !allowedNetworks.has(record.network)) continue
        const tokens = tokenize(record.content + ' ' + record.entities.join(' '))
        let overlap = 0
        for (const tok of queryTokens) if (tokens.has(tok)) overlap++
        const lexical = queryTokens.size ? overlap / Math.sqrt(queryTokens.size * Math.max(1, tokens.size)) : 0
        const entityMatch = record.entities.some((e) => entitySet.has(e)) ? 0.45 : 0
        const topicMatch = queryTopic !== 'general' && record.topic === queryTopic ? 0.35 : 0
        const ageDays = Math.max(0, (now - Date.parse(record.updatedAt || record.createdAt)) / 86_400_000)
        const recency = 1 / (1 + ageDays / 14)
        const base = lexical * 1.4 + entityMatch + topicMatch + (record.network === 'opinion' ? 0.22 : 0.08)
        if (queryTokens.size > 0 && lexical === 0 && entityMatch === 0 && topicMatch === 0 && record.network !== 'opinion') {
          continue
        }
        const score = Number((base * networkWeight[record.network] * (0.55 + 0.45 * record.confidence) * (0.65 + 0.35 * recency)).toFixed(4))
        candidates.push({ ...record, bank, score })
      }
      const external = await this.recallExternal(bank, query, Math.min(4, limit))
      candidates.push(...external)
    }

    return candidates
      .sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
  }

  /**
   * Consolidates episodic experiences into evolving creator opinions and resolves conflicting beliefs.
   */
  reflect(bank: string, topic?: MemoryTopic): Promise<ReflectReport> {
    return this.serialize(async () => {
      const records = await this.readBank(bank)
      const now = new Date().toISOString()
      let superseded = 0
      let promoted = 0

      // 1. Reconcile contradicting opinions per topic: newest highest-confidence polarity wins.
      const opinionsByTopic = new Map<MemoryTopic, MemoryRecord[]>()
      for (const r of records) {
        if (r.supersededBy || r.network !== 'opinion' || r.topic === 'general') continue
        if (topic && r.topic !== topic) continue
        const bucket = opinionsByTopic.get(r.topic) ?? []
        bucket.push(r)
        opinionsByTopic.set(r.topic, bucket)
      }
      for (const list of opinionsByTopic.values()) {
        if (list.length < 2) continue
        const ordered = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        const latest = ordered[0]
        if (latest.polarity === 'neutral') continue
        for (const older of ordered.slice(1)) {
          if (older.polarity !== 'neutral' && older.polarity !== latest.polarity) {
            older.supersededBy = latest.id
            older.updatedAt = now
            superseded++
          }
        }
      }

      // 2. Promote repeated episodic rejections/reverts or repeated acceptances into evolving opinions.
      const expByTopic = new Map<MemoryTopic, MemoryRecord[]>()
      for (const r of records) {
        if (r.supersededBy || r.network !== 'experience' || r.topic === 'general') continue
        if (topic && r.topic !== topic) continue
        const bucket = expByTopic.get(r.topic) ?? []
        bucket.push(r)
        expByTopic.set(r.topic, bucket)
      }
      const topicNames: Record<MemoryTopic, string> = {
        subtitle: '字幕与花字',
        color: '调色与滤镜',
        zoom: '镜头推近与运镜',
        transition: '转场效果',
        pacing: '节奏与切镜',
        sfx: '音效与配乐',
        layout: '画面排版与构图',
        matting: '抠像处理',
        audio: '音频与配音',
        general: '通用编辑',
      }
      for (const [t, list] of expByTopic) {
        const rejects = list.filter((e) => e.outcome === 'rejected' || e.outcome === 'reverted')
        const accepts = list.filter((e) => e.outcome === 'accepted')
        if (rejects.length >= 2 && rejects.length > accepts.length) {
          const synth = `经多次回溯：用户对「${topicNames[t]}」的激进自动改动多次拒绝/撤销（${rejects.length} 次），后续应保持克制并先确认幅度`
          const exists = records.find((r) => !r.supersededBy && r.network === 'opinion' && r.topic === t && r.polarity === 'avoid')
          if (!exists) {
            const nextOpinion: MemoryRecord = {
              id: randomUUID(),
              network: 'opinion',
              topic: t,
              content: synth,
              entities: [],
              polarity: 'avoid',
              confidence: Number(Math.min(0.95, 0.65 + rejects.length * 0.08).toFixed(2)),
              createdAt: now,
              updatedAt: now,
              evidenceCount: rejects.length,
            }
            for (const old of records) {
              if (!old.supersededBy && old.network === 'opinion' && old.topic === t && old.polarity === 'prefer') {
                old.supersededBy = nextOpinion.id
                superseded++
              }
            }
            records.push(nextOpinion)
            promoted++
          }
        } else if (accepts.length >= 3 && rejects.length === 0) {
          const synth = `经多次回溯：用户连续接受「${topicNames[t]}」编排（${accepts.length} 次），符合当前偏好`
          const exists = records.find((r) => !r.supersededBy && r.network === 'opinion' && r.topic === t && r.polarity === 'prefer')
          if (!exists) {
            records.push({
              id: randomUUID(),
              network: 'opinion',
              topic: t,
              content: synth,
              entities: [],
              polarity: 'prefer',
              confidence: Number(Math.min(0.95, 0.65 + accepts.length * 0.06).toFixed(2)),
              createdAt: now,
              updatedAt: now,
              evidenceCount: accepts.length,
            })
            promoted++
          }
        }
      }

      if (superseded || promoted) await this.writeBank(bank, records)
      const activeOpinions = records.filter((r) => !r.supersededBy && r.network === 'opinion').slice(-12)
      const entitySummaries = records.filter((r) => !r.supersededBy && r.network === 'entity').slice(-12)
      const summary = activeOpinions.length
        ? activeOpinions.map((o, i) => `[M${i + 1}·${o.topic}] ${o.content}`).join('\n')
        : '当前尚未形成稳定的创作者偏好模型。'
      return { bank: sanitizeBank(bank), superseded, promoted, activeOpinions, entitySummaries, summary }
    })
  }

  formatForPrompt(memories: RecalledMemory[]): string {
    if (!memories.length) return ''
    const labels: Record<MemoryNetwork, string> = {
      opinion: '偏好',
      world: '事实',
      entity: '实体',
      experience: '经验',
    }
    return (
      '\n以下是 Hindsight 记忆库召回的过往事实、经验与当前有效偏好（如与用户本轮新要求冲突，以本轮新要求为准）：\n' +
      memories
        .map((m, i) => `[M${i + 1} ${labels[m.network]}/${m.topic}] ${m.content}`)
        .join('\n')
    )
  }
}
