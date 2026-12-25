import { z } from 'zod'
import { SECOND, ticks } from './time'

export const skillId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,80}$/)
  .refine((v) => !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(v))
export const skillPath = z
  .string()
  .max(180)
  .regex(/^(?:clips|sfx|fx|stickers|evidences)\/[a-zA-Z0-9_-]+\.(?:json|md|mp4|wav|png|webm)$/)
  .refine((path) => skillId.safeParse(path.split('/')[1]?.split('.')[0]).success)
export const sourceUrl = z
  .string()
  .max(2048)
  .refine((value) => {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
  }, '请输入有效的 HTTP 或 HTTPS 视频链接')
const title = z.string().trim().min(1).max(180)
const tags = z.array(z.string().trim().min(1).max(80)).max(50)
const note = z.string().max(4000)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const startEnd = { startTicks: ticks, endTicks: ticks }
const range = (v: { startTicks: number; endTicks: number }) =>
  v.endTicks - v.startTicks >= 5 * SECOND && v.endTicks - v.startTicks <= 15 * SECOND
export const evidence = z.strictObject({
  schemaVersion: z.literal(1),
  id: skillId,
  title,
  tags,
  source: z
    .strictObject({
      platform: title,
      url: sourceUrl.optional(),
      localPath: skillPath.optional(),
      ...startEnd,
    })
    .refine(range, '区间应为 5 至 15 秒'),
  previewClipPath: skillPath,
  analysisPath: skillPath,
  notes: z.strictObject({
    userNote: note,
    aiObservation: z.string().max(12000),
    updatedAt: z.iso.datetime(),
  }),
  extractedAssets: z.strictObject({
    sfx: z.array(skillPath.refine((path) => path.startsWith('sfx/') && path.endsWith('.wav'))).max(32),
    fx: z.array(skillPath.refine((path) => path.startsWith('fx/'))).max(32),
    stickers: z
      .array(skillPath.refine((path) => path.startsWith('stickers/') && path.endsWith('.png')))
      .max(32),
  }),
  embeddingModel: title.optional(),
  contentHash: hash,
  cuts: z.array(ticks).max(1000).default([]),
  transitions: z.array(ticks).max(1000).default([]),
  speech: z.string().max(8000).default(''),
})
export type Evidence = z.infer<typeof evidence>
export const manifest = z.strictObject({
  schemaVersion: z.literal(1),
  id: skillId,
  name: title,
  version: title,
  summary: z.string().max(8000),
  evidenceIds: z
    .array(skillId)
    .max(500)
    .refine((ids) => new Set(ids.map((s) => s.toLowerCase())).size === ids.length, '重复凭证编号'),
  defaults: z.strictObject({
    fontFamily: title.optional(),
    motionStyle: title.optional(),
    pacing: title.optional(),
  }),
  revision: z.int().nonnegative().default(0),
})
export type SkillManifest = z.infer<typeof manifest>
export function readManifest(raw: unknown) {
  if (raw && typeof raw === 'object' && 'schemaVersion' in raw && raw.schemaVersion === 0) {
    return manifest.parse({
      version: '1.0.0',
      summary: '',
      defaults: {},
      evidenceIds: [],
      ...raw,
      schemaVersion: 1,
    })
  }
  return manifest.parse(raw)
}
export function readEvidence(raw: unknown) {
  if (raw && typeof raw === 'object' && 'schemaVersion' in raw && raw.schemaVersion === 0) {
    return evidence.parse({
      tags: [],
      extractedAssets: { sfx: [], fx: [], stickers: [] },
      ...raw,
      schemaVersion: 1,
    })
  }
  return evidence.parse(raw)
}
export const evidenceIndex = evidence
  .pick({ id: true, title: true, tags: true, previewClipPath: true, source: true, extractedAssets: true })
  .extend({ note, description: z.string().max(500) })
export type EvidenceIndex = z.infer<typeof evidenceIndex>
export interface SkillView {
  manifest: SkillManifest
  markdown: string
  index: EvidenceIndex[]
}
export const candidate = z.strictObject({ at: ticks, reason: title })
export interface Reference {
  id: string
  name: string
  duration: number
  offset: number
  preview?: string
  url?: string
  candidates: z.infer<typeof candidate>[]
}
const skill = { skillId }
const revision = { ...skill, revision: z.int().nonnegative() }
const entry = { ...skill, evidenceId: skillId }
export const studioCommand = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('readTimeline') }),
    z.strictObject({ action: z.literal('writeTimeline'), format:z.enum(['otio','fcpxml','jianying']) }),
    z.strictObject({ action: z.literal('locateSource'), token: skillId, index: z.int().nonnegative() }),
    z.strictObject({ action: z.literal('importTimeline'), token: skillId, proxy: z.union([z.literal(540), z.literal(720), z.literal(1080)]) }),
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({ action: z.literal('create'), name: title }),
    z.strictObject({ action: z.literal('load'), ...skill }),
    z.strictObject({ action: z.literal('assets'), ...skill }),
    z.strictObject({ action: z.literal('save'), ...revision, markdown: z.string().max(150000) }),
    z.strictObject({ action: z.literal('summarize'), ...revision }),
    z.strictObject({ action: z.literal('note'), ...entry, ...revision, title, tags, note }),
    z.strictObject({ action: z.literal('evidence'), ...entry }),
    z.strictObject({ action: z.literal('attach'), skillId: skillId.nullable() }),
    z.strictObject({ action: z.literal('import') }),
    z.strictObject({ action: z.literal('export'), ...skill }),
    z.strictObject({ action: z.literal('reference'), assetId: skillId.optional() }),
    z.strictObject({ action: z.literal('recommend'), referenceId: skillId }),
    z.strictObject({ action: z.literal('link'), url: sourceUrl, cookies: z.boolean(), at: ticks }),
    z.strictObject({ action: z.literal('importRange'), url: sourceUrl, cookies: z.boolean(), ...startEnd }),
    z.strictObject({
      action: z.literal('capture'),
      ...revision,
      referenceId: skillId,
      ...startEnd,
      title,
      note,
      tags,
    }),
    z.strictObject({ action: z.literal('analysis'), ...entry, ...revision }),
    z.strictObject({
      action: z.literal('retrieve'),
      ...skill,
      query: z.string().max(400),
      limit: z.int().min(1).max(12),
    }),
    z.strictObject({ action: z.literal('use'), ...entry, file: skillPath }),
    z.strictObject({ action: z.literal('exportStem'), ...entry, file: skillPath }),
    z.strictObject({ action: z.literal('useSound'), assetId: skillId }),
    z.strictObject({ action: z.literal('index'), assetId: skillId }),
    z.strictObject({ action: z.literal('indexStem'), ...entry, file: skillPath }),
    z.strictObject({ action: z.literal('search'), query: title }),
    z.strictObject({
      action: z.literal('frame'),
      assetId: skillId.optional(),
      at: ticks,
      cutout: z.boolean(),
      frameId: skillId.optional(),
    }),
    z.strictObject({
      action: z.literal('cover'),
      png: z.instanceof(Uint8Array).refine((v) => v.length <= 25000000),
    }),
  ])
  .refine((v) => !('startTicks' in v) || range(v), '区间应为 5 至 15 秒')
export type StudioCommand = z.infer<typeof studioCommand>
export const semanticHit = z.strictObject({
  id: skillId,
  name: title,
  score: z.number(),
  skillId: skillId.optional(),
  file: skillPath.optional(),
})
export type SemanticHit = z.infer<typeof semanticHit>
export type StudioResult = {
  preview?: import('./index').TimelinePreview
  imported?: import('./index').ImportedTimeline
  warnings?: string[]
  skills?: SkillManifest[]
  skill?: SkillView
  library?: SkillView
  attached?: SkillManifest | null
  reference?: Reference
  item?: Evidence
  matches?: Evidence[]
  media?: import('./index').MediaAsset
  frame?: string
  output?: string
  notice?: string
  hits?: SemanticHit[]
  candidates?: Reference['candidates']
}
export type StudioEvent = {
  id: string
  progress: number
  stage: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  result?: StudioResult
  message?: string
}
