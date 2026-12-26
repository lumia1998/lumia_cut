import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { z } from 'zod'
import { SECOND } from './time'
import {
  techniqueCategory,
  techniqueSource,
  type Evidence,
  type SkillManifest,
  type SkillView,
} from './studio'

export const recipeTechnique = z.strictObject({
  id: z.string().min(1).max(80).optional(),
  atSeconds: z.number().min(0).max(600),
  endSeconds: z.number().min(0).max(600).optional(),
  category: techniqueCategory,
  technique: z.string().trim().min(1).max(120),
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  note: z.string().max(1000).default(''),
  source: techniqueSource.default('manual'),
})
export type RecipeTechnique = z.infer<typeof recipeTechnique>

export const recipeEvidence = z.strictObject({
  id: z.string().min(1).max(80),
  title: z.string().trim().min(1).max(180),
  durationSeconds: z.number().min(1).max(60),
  tags: z.array(z.string().trim().min(1).max(80)).max(50).default([]),
  platform: z.string().max(180).default('配方'),
  sourceStartSeconds: z.number().min(0).max(86400).default(0),
  userNote: z.string().max(4000).default(''),
  aiObservation: z.string().max(12000).default(''),
  visualSummary: z.string().max(12000).default(''),
  speech: z.string().max(8000).default(''),
  cutsSeconds: z.array(z.number().min(0).max(600)).max(1000).default([]),
  transitionsSeconds: z.array(z.number().min(0).max(600)).max(1000).default([]),
  techniques: z.array(recipeTechnique).max(200).default([]),
  sfxRefs: z.array(z.string().max(120)).max(32).default([]),
})
export type RecipeEvidence = z.infer<typeof recipeEvidence>

export const styleRecipe = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('lumia-style-recipe'),
  name: z.string().trim().min(1).max(180),
  version: z.string().trim().min(1).max(40).default('1.0.0'),
  author: z.string().max(120).default(''),
  license: z.string().max(80).default('CC-BY-4.0'),
  summary: z.string().max(8000).default(''),
  defaults: z
    .strictObject({
      fontFamily: z.string().max(120).optional(),
      aspectRatio: z.enum(['16:9', '9:16', '1:1', '4:3']).optional(),
      motionStyle: z.string().max(120).optional(),
      pacing: z.string().max(120).optional(),
      filterPreset: z.string().max(120).optional(),
      transitionType: z.string().max(120).optional(),
    })
    .default({}),
  rules: z.array(z.string().trim().min(1).max(600)).max(60).default([]),
  guide: z.string().max(150000).default(''),
  evidences: z.array(recipeEvidence).max(500).default([]),
})
export type StyleRecipe = z.infer<typeof styleRecipe>

const round3 = (n: number) => Math.round(n * 1000) / 1000

export function buildStyleRecipe(
  manifest: SkillManifest,
  markdown: string,
  items: Evidence[],
): StyleRecipe {
  const rules = markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*•\d.)]+\s*/, '').trim())
    .filter((line) => line.length >= 6 && !line.startsWith('#') && !line.startsWith('<!--'))
    .slice(0, 24)
  return styleRecipe.parse({
    schemaVersion: 1,
    kind: 'lumia-style-recipe',
    name: manifest.name,
    version: manifest.version,
    author: '',
    license: 'CC-BY-4.0',
    summary: manifest.summary,
    defaults: {
      fontFamily: manifest.defaults.fontFamily ?? 'OPPO Sans',
      ...(manifest.defaults.aspectRatio ? { aspectRatio: manifest.defaults.aspectRatio } : {}),
      ...(manifest.defaults.motionStyle ? { motionStyle: manifest.defaults.motionStyle } : {}),
      ...(manifest.defaults.pacing ? { pacing: manifest.defaults.pacing } : {}),
      ...(manifest.defaults.filterPreset ? { filterPreset: manifest.defaults.filterPreset } : {}),
      ...(manifest.defaults.transitionType ? { transitionType: manifest.defaults.transitionType } : {}),
    },
    rules,
    guide: markdown.trim(),
    evidences: items.map((e) => ({
      id: e.id,
      title: e.title,
      durationSeconds: round3((e.source.endTicks - e.source.startTicks) / SECOND),
      tags: e.tags,
      platform: e.source.platform,
      sourceStartSeconds: round3(e.source.startTicks / SECOND),
      userNote: e.notes.userNote,
      aiObservation: e.notes.aiObservation,
      visualSummary: e.visualSummary ?? '',
      speech: e.speech,
      cutsSeconds: e.cuts.map((t) => round3(t / SECOND)),
      transitionsSeconds: e.transitions.map((t) => round3(t / SECOND)),
      techniques: (e.annotations ?? []).map((a) => ({
        id: a.id,
        atSeconds: round3(a.atTicks / SECOND),
        ...(a.endTicks !== undefined ? { endSeconds: round3(a.endTicks / SECOND) } : {}),
        category: a.category,
        technique: a.technique,
        ...(a.params && Object.keys(a.params).length ? { params: a.params } : {}),
        note: a.note,
        source: a.source,
      })),
      sfxRefs: e.extractedAssets.sfx.map((p) => p.split('-').at(-1)?.split('.')[0] ?? p),
    })),
  })
}

export function serializeStyleRecipe(recipe: StyleRecipe, format: 'yaml' | 'json'): string {
  const checked = styleRecipe.parse(recipe)
  if (format === 'json') return JSON.stringify(checked, null, 2) + '\n'
  return stringifyYaml(checked, { lineWidth: 100 })
}

export function parseStyleRecipe(raw: string, format?: 'yaml' | 'json'): StyleRecipe {
  const trimmed = raw.trim()
  if (!trimmed) throw Error('风格配方文件为空')
  const data =
    format === 'json' || (!format && trimmed.startsWith('{'))
      ? JSON.parse(trimmed)
      : parseYaml(trimmed)
  return styleRecipe.parse(data)
}

export function formatRecipeBrief(view: SkillView, items?: Evidence[]): string {
  const lines: string[] = [
    `# ${view.manifest.name}`,
    view.manifest.summary,
    view.markdown.slice(0, 1200),
  ]
  if (items?.length) {
    for (const item of items) {
      const techs = (item.annotations ?? [])
        .map((a) => `${round3(a.atTicks / SECOND)}s[${a.category}:${a.technique}] ${a.note}`.trim())
        .join('；')
      lines.push(
        `- ${item.title} (${item.tags.join('、')}) ${item.notes.userNote} ${item.visualSummary || item.notes.aiObservation} ${techs}`.trim(),
      )
    }
  }
  return lines.filter(Boolean).join('\n')
}
