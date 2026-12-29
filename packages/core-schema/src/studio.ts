import { z } from 'zod'
import { SECOND, ticks } from './time'
import { profile, projectFont, styleRule, styleTuning } from './style'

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
const importBounds = (v: { startTicks: number; endTicks: number }) =>
  v.endTicks - v.startTicks >= SECOND && v.endTicks - v.startTicks <= 600 * SECOND

export const techniqueCategory = z.enum([
  'cut',
  'transition',
  'motion',
  'text',
  'sfx',
  'color',
  'pacing',
  'other',
])
export type TechniqueCategory = z.infer<typeof techniqueCategory>
export const techniqueSource = z.enum(['manual', 'ai', 'agent'])
export type TechniqueSource = z.infer<typeof techniqueSource>

export const techniqueAnnotation = z
  .strictObject({
    id: skillId,
    atTicks: ticks,
    endTicks: ticks.optional(),
    category: techniqueCategory,
    technique: z.string().trim().min(1).max(120),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    note: z.string().max(1000).default(''),
    source: techniqueSource.default('manual'),
  })
  .refine((v) => v.endTicks === undefined || v.endTicks >= v.atTicks, '结束时间不能早于开始时间')
export type TechniqueAnnotation = z.infer<typeof techniqueAnnotation>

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
  previewClipPath: skillPath.optional(),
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
  contentHash: hash.optional(),
  sourceGroup: skillId.optional(),
  sfxRefs: z.array(z.string().max(120)).max(32).optional(),
  cuts: z.array(ticks).max(1000).default([]),
  transitions: z.array(ticks).max(1000).default([]),
  speech: z.string().max(8000).default(''),
  visualSummary: z.string().max(12000).default(''),
  annotations: z.array(techniqueAnnotation).max(200).default([]),
})
export type Evidence = z.infer<typeof evidence>

export const manifest = z.strictObject({
  schemaVersion: z.literal(1),
  id: skillId,
  name: title,
  version: title,
  summary: z.string().max(8000),
  author: z.string().max(120).optional(),
  license: z.string().max(80).optional(),
  rules: z.array(z.string().trim().min(1).max(600)).max(60).optional(),
  importedRules: z.array(styleRule).max(64).optional(),
  ruleSettings: z.record(z.string(), styleRule.pick({
    enabled: true, cooldownMs: true, maxPerMinute: true, trigger: true, timing: true, exclude: true,
  })).optional(),
  tuning: styleTuning.optional(),
  importedSummary: z.string().max(8000).optional(),
  profile: profile.optional(),
  evidenceIds: z
    .array(skillId)
    .max(500)
    .refine((ids) => new Set(ids.map((s) => s.toLowerCase())).size === ids.length, '重复凭证编号'),
  defaults: z.strictObject({
    fontFamily: projectFont.optional(),
    aspectRatio: z.enum(['16:9', '9:16', '1:1', '4:3']).optional(),
    motionStyle: title.optional(),
    pacing: title.optional(),
    filterPreset: title.optional(),
    transitionType: title.optional(),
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
    return readEvidence({
      tags: [],
      extractedAssets: { sfx: [], fx: [], stickers: [] },
      ...raw,
      schemaVersion: 1,
    })
  }
  return validateEvidence(evidence.parse(raw))
}
export function validateEvidence(item: Evidence) {
  const length = item.source.endTicks - item.source.startTicks
  if (item.annotations.some((ann) => (ann.endTicks ?? ann.atTicks) > length) ||
    [...item.cuts, ...item.transitions].some((tick) => tick > length)) throw Error('标注或切点超出凭证时长')
  return item
}
export const evidenceIndex = evidence
  .pick({
    id: true,
    title: true,
    tags: true,
    previewClipPath: true,
    sourceGroup: true,
    source: true,
    extractedAssets: true,
    annotations: true,
  })
  .extend({ note, description: z.string().max(500) })
export type EvidenceIndex = z.infer<typeof evidenceIndex>
export interface SkillView {
  manifest: SkillManifest
  markdown: string
  index: EvidenceIndex[]
}
export const candidate = z.strictObject({
  at: ticks,
  end: ticks.optional(),
  reason: title,
  note: z.string().max(400).optional(),
  source: z.enum(['ai', 'local']).optional(),
})
export interface PlaylistEntry {
  title: string
  url: string
  duration?: number
}
export interface Reference {
  id: string
  name: string
  duration: number
  offset: number
  preview?: string
  url?: string
  full?: boolean
  candidates: z.infer<typeof candidate>[]
}
const skill = { skillId }
const revision = { ...skill, revision: z.int().nonnegative() }
const entry = { ...skill, evidenceId: skillId }
export const studioCommand = z
  .discriminatedUnion('action', [
    z.strictObject({ action: z.literal('readTimeline') }),
    z.strictObject({ action: z.literal('writeTimeline'), format: z.enum(['otio', 'fcpxml', 'jianying']) }),
    z.strictObject({ action: z.literal('locateSource'), token: skillId, index: z.int().nonnegative() }),
    z.strictObject({
      action: z.literal('importTimeline'),
      token: skillId,
      proxy: z.union([z.literal(540), z.literal(720), z.literal(1080)]),
    }),
    z.strictObject({ action: z.literal('list') }),
    z.strictObject({ action: z.literal('create'), name: title }),
    z.strictObject({ action: z.literal('rename'), ...revision, name: title }),
    z.strictObject({ action: z.literal('delete'), ...skill }),
    z.strictObject({ action: z.literal('load'), ...skill }),
    z.strictObject({ action: z.literal('assets'), ...skill }),
    z.strictObject({ action: z.literal('save'), ...revision, markdown: z.string().max(150000) }),
    z.strictObject({ action: z.literal('summarize'), ...revision }),
    z.strictObject({
      action: z.literal('updateStyle'),
      ...revision,
      author: z.string().max(120),
      license: z.string().max(80),
      rules: z.array(styleRule).max(64),
      tuning: styleTuning.optional(),
    }),
    z.strictObject({ action: z.literal('learn'), ...revision, referenceId: skillId, count: z.int().min(1).max(12) }),
    z.strictObject({ action: z.literal('note'), ...entry, ...revision, title, tags, note }),
    z.strictObject({
      action: z.literal('annotate'),
      ...entry,
      ...revision,
      annotations: z.array(techniqueAnnotation).max(200),
      cuts: z.array(ticks).max(1000).optional(),
      transitions: z.array(ticks).max(1000).optional(),
    }),
    z.strictObject({ action: z.literal('deleteEvidence'), ...entry, ...revision }),
    z.strictObject({ action: z.literal('evidence'), ...entry }),
    z.strictObject({ action: z.literal('attach'), skillId: skillId.nullable() }),
    z.strictObject({ action: z.literal('import') }),
    z.strictObject({ action: z.literal('export'), ...skill }),
    z.strictObject({ action: z.literal('exportShare'), ...skill }),
    z.strictObject({ action: z.literal('exportRecipe'), ...skill, format: z.enum(['yaml', 'json']) }),
    z.strictObject({ action: z.literal('importRecipe') }),
    z.strictObject({ action: z.literal('reference'), assetId: skillId.optional() }),
    z.strictObject({ action: z.literal('recommend'), referenceId: skillId }),
    z.strictObject({ action: z.literal('playlist'), url: sourceUrl, cookies: z.boolean() }),
    z.strictObject({ action: z.literal('link'), url: sourceUrl, cookies: z.boolean(), at: ticks }),
    z.strictObject({ action: z.literal('importRange'), url: sourceUrl, cookies: z.boolean(), ...startEnd }),
    z.strictObject({ action: z.literal('importFull'), url: sourceUrl, cookies: z.boolean() }),
    z.strictObject({
      action: z.literal('capture'),
      ...revision,
      referenceId: skillId,
      ...startEnd,
      title,
      note,
      tags,
      annotations: z.array(techniqueAnnotation).max(200).optional(),
    }),
    z.strictObject({
      action: z.literal('analysis'),
      ...entry,
      ...revision,
      mode: z.enum(['all', 'local', 'vlm']).optional(),
    }),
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
  .refine(
    (v) => {
      if (!('startTicks' in v)) return true
      if (v.action === 'importRange') return importBounds(v)
      return range(v)
    },
    '凭证区间应为 5 至 15 秒，链接素材区间为 1 至 600 秒',
  )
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
  playlist?: PlaylistEntry[]
  item?: Evidence
  matches?: Evidence[]
  media?: import('./index').MediaAsset
  frame?: string
  output?: string
  notice?: string
  completed?: number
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
