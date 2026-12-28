import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  bubbleCatalog,
  bubbleTemplate,
  buildStyleRecipe,
  fxCatalog,
  SECOND,
  skillId,
  techniqueCategory,
} from '@lumia/core-schema'
import { listBuiltinSfx } from '../sfx'
import { memoryNetwork, memoryScope, memoryTopic } from '../memory'
import { defineTool, type McpToolContext, type McpToolDef } from './types'

function scopedMemory({ project, workshop, runtime }: McpToolContext) {
  return memoryScope(project?.id, workshop, runtime.privacy?.(), runtime.studio?.skills.attached?.id)
}

export const workshopTools: McpToolDef[] = [
  defineTool({
    name: 'load_skill_evidences',
    description: '按摘要检索并读取命中的风格凭证（含结构化技巧标注）',
    scopes: ['editor', 'workshop'],
    readOnly: true,
    privacy: 'skill',
    schema: z.strictObject({
      skillId: skillId.optional(),
      query: z.string().max(400),
      limit: z.int().min(1).max(12).default(3),
    }),
    handler(args, ctx) {
      const key = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      if (!ctx.runtime.studio || !key) throw Error('请先挂载或选择一个风格技能')
      const matches = ctx.runtime.studio.skills.search(key, args.query, args.limit)
      if (!ctx.runtime.privacy) return matches
      // The raw analysis markdown also embeds speech, paths and thumbnails.
      const shareTranscript = ctx.runtime.privacy().shareTranscript
      return matches.then((items) => items.map(({ id, title, tags, notes, annotations, cuts, visualSummary }) => ({
        id, title, tags, annotations, cuts, visualSummary,
        notes: shareTranscript ? notes : { userNote: notes.userNote, updatedAt: notes.updatedAt },
      })))
    },
  }),
  defineTool({
    name: 'get_skill_recipe',
    description: '读取挂载或指定风格技能的完整结构化风格配方（JSON 规则与所有凭证技巧）',
    scopes: ['editor', 'workshop'],
    readOnly: true,
    privacy: 'skill',
    schema: z.strictObject({ skillId: skillId.optional() }),
    handler(args, ctx) {
      const key = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      if (!ctx.runtime.studio || !key) throw Error('请先挂载或选择一个风格技能')
      return (async () => {
        const view = await ctx.runtime.studio!.skills.load(key)
        const items = await Promise.all(
          view.manifest.evidenceIds.map((eid) => ctx.runtime.studio!.skills.get(key, eid)),
        )
        const recipe = buildStyleRecipe(view.manifest, view.markdown, items)
        if (!ctx.runtime.privacy?.()?.shareTranscript) {
          for (const evidence of recipe.evidences) evidence.aiObservation = ''
        }
        return recipe
      })()
    },
  }),
  defineTool({
    name: 'search_sfx_semantic',
    description: '搜索已索引的本地音效与凭证音轨',
    scopes: ['editor'],
    readOnly: true,
    privacy: 'skill',
    schema: z.strictObject({ query: z.string().trim().min(1).max(180) }),
    handler(args, ctx) {
      if (!ctx.runtime.studio) throw Error('音效库不可用')
      const hits = ctx.runtime.studio.search(args.query, { signal: AbortSignal.timeout(120000), report: () => {} })
      const mounted = ctx.workshop?.skillId ?? ctx.runtime.studio.skills.attached?.id
      return hits.then((items) => {
        const active = items.filter((hit) => !hit.skillId || hit.skillId === mounted)
        if (!ctx.runtime.privacy) return active
        const shareTranscript = ctx.runtime.privacy().shareTranscript
        return active.map(({ id, score, skillId, name }) => ({ id, score, skillId, ...(shareTranscript ? { name } : {}) }))
      })
    },
  }),
  defineTool({
    name: 'list_builtin_sfx',
    description: '列出内置 CC0 免费商用音效目录',
    scopes: ['editor'],
    readOnly: true,
    schema: z.strictObject({}),
    handler() {
      return listBuiltinSfx()
    },
  }),
  defineTool({
    name: 'search_fx_templates',
    description: '按名称检索内置花字动效和可编辑的气泡模板，搜索气泡可获取 bubble 参数',
    scopes: ['editor'],
    readOnly: true,
    schema: z.strictObject({ query: z.string().max(100) }),
    handler({ query }) {
      const motions = Object.entries(fxCatalog)
        .filter(([key, fx]) => (key + ' ' + fx.label + '花字').includes(query))
        .map(([template, fx]) => ({ template, ...fx }))
      const bubbles = bubbleTemplate.options
        .filter((template) => (template + ' ' + bubbleCatalog[template].label + '气泡').includes(query))
        .map((template) => ({ bubble: { template }, label: bubbleCatalog[template].label }))
      return [...motions, ...bubbles]
    },
  }),
  defineTool({
    name: 'inspect_reference_video',
    description: '查看风格技能坊中当前载入的参考视频信息、时长和高光候选时间点',
    scopes: ['workshop'],
    readOnly: true,
    privacy: 'skill',
    schema: z.strictObject({ referenceId: skillId.optional() }),
    handler(args, ctx) {
      const refId = args.referenceId ?? ctx.workshop?.referenceId
      if (!ctx.runtime.studio || !refId) throw Error('当前未载入参考视频，请先在风格技能坊拖入本地视频或粘贴链接')
      const ref = ctx.runtime.studio.media.getReference(refId)
      if (!ref) throw Error('参考视频已失效，请重新载入')
      return {
        id: ref.id,
        ...(ctx.runtime.privacy?.()?.shareTranscript ? { name: ref.name } : {}),
        durationSeconds: Math.round((ref.duration / SECOND) * 100) / 100,
        offsetSeconds: Math.round((ref.offset / SECOND) * 100) / 100,
        candidates: ref.candidates.map((c) => ({
          atSeconds: Math.round((c.at / SECOND) * 100) / 100,
          reason: c.reason,
        })),
      }
    },
  }),
  defineTool({
    name: 'learn_reference_segment',
    description: '从参考视频截取 5 至 15 秒区间保存为风格凭证，并附带标签和结构化技巧时间点',
    scopes: ['workshop'],
    readOnly: false,
    privacy: 'skill',
    schema: z.strictObject({
      skillId: skillId.optional(),
      referenceId: skillId.optional(),
      startSeconds: z.number().min(0).max(86400),
      endSeconds: z.number().min(0).max(86400),
      title: z.string().trim().min(1).max(180),
      tags: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
      note: z.string().max(4000).default(''),
      techniques: z
        .array(
          z.strictObject({
            atSeconds: z.number().min(0).max(60),
            endSeconds: z.number().min(0).max(60).optional(),
            category: techniqueCategory,
            technique: z.string().trim().min(1).max(120),
            note: z.string().max(500).default(''),
          }),
        )
        .max(30)
        .default([]),
    }),
    handler(args, ctx) {
      const targetSkill = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      const targetRef = args.referenceId ?? ctx.workshop?.referenceId
      if (!ctx.runtime.studio || !targetSkill) throw Error('请先在风格技能坊新建或选择一个技能')
      if (!targetRef) throw Error('请先在风格技能坊载入参考视频')
      const startTicks = Math.round(args.startSeconds * SECOND)
      const endTicks = Math.round(args.endSeconds * SECOND)
      if (endTicks - startTicks < 5 * SECOND || endTicks - startTicks > 15 * SECOND)
        throw Error('凭证切片时长需在 5 至 15 秒之间')
      return ctx.runtime.studio.captureFromAgent({
        skillId: targetSkill,
        referenceId: targetRef,
        startTicks,
        endTicks,
        title: args.title,
        tags: args.tags,
        note: args.note,
        annotations: args.techniques.map((t) => ({
          id: randomUUID(),
          atTicks: Math.round(t.atSeconds * SECOND),
          ...(t.endSeconds !== undefined ? { endTicks: Math.round(t.endSeconds * SECOND) } : {}),
          category: t.category,
          technique: t.technique,
          note: t.note,
          source: 'agent' as const,
        })),
      })
    },
  }),
  defineTool({
    name: 'annotate_evidence_technique',
    description: '为已有凭证在指定相对秒数处追加剪辑/转场/运镜/字幕/音效技巧标注',
    scopes: ['workshop'],
    readOnly: false,
    privacy: 'skill',
    schema: z.strictObject({
      skillId: skillId.optional(),
      evidenceId: skillId,
      atSeconds: z.number().min(0).max(60),
      endSeconds: z.number().min(0).max(60).optional(),
      category: techniqueCategory,
      technique: z.string().trim().min(1).max(120),
      note: z.string().max(500).default(''),
    }),
    handler(args, ctx) {
      const targetSkill = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      if (!ctx.runtime.studio || !targetSkill) throw Error('请先选择一个风格技能')
      return ctx.runtime.studio.appendAnnotationFromAgent(targetSkill, args.evidenceId, {
        id: randomUUID(),
        atTicks: Math.round(args.atSeconds * SECOND),
        ...(args.endSeconds !== undefined ? { endTicks: Math.round(args.endSeconds * SECOND) } : {}),
        category: args.category,
        technique: args.technique,
        note: args.note,
        source: 'agent',
      })
    },
  }),
  defineTool({
    name: 'update_skill_guide',
    description: '向当前风格技能总纲 SKILL.md 追加总结好的可执行剪辑规则',
    scopes: ['workshop'],
    readOnly: false,
    privacy: 'skill',
    schema: z.strictObject({
      skillId: skillId.optional(),
      appendMarkdown: z.string().trim().min(1).max(20000),
    }),
    handler(args, ctx) {
      const targetSkill = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      if (!ctx.runtime.studio || !targetSkill) throw Error('请先选择一个风格技能')
      return ctx.runtime.studio.appendGuideFromAgent(targetSkill, args.appendMarkdown)
    },
  }),
  defineTool({
    name: 'memory_recall',
    description: '从 Hindsight 分层记忆库按主题与相关性召回过往事实(world)、剪辑经验(experience)、实体档案(entity)和演化偏好(opinion)',
    scopes: ['editor', 'workshop'],
    readOnly: true,
    schema: z.strictObject({
      query: z.string().trim().min(1).max(400),
      limit: z.int().min(1).max(12).default(6),
      networks: z.array(memoryNetwork).max(4).optional(),
      scope: z.enum(['all', 'project', 'creator']).default('all'),
    }),
    handler(args, ctx) {
      if (!ctx.runtime.memory) throw Error('记忆服务尚未初始化')
      const scope = scopedMemory(ctx)
      const banks = { all: scope.all, creator: scope.creatorBanks, project: scope.projectBanks }[args.scope]
      return ctx.runtime.memory.recall(banks, args.query, {
        limit: args.limit,
        networks: args.networks,
        entities: ctx.runtime.selection.selected,
      })
    },
  }),
  defineTool({
    name: 'memory_retain',
    description: '记录当前工程或技能坊的约定与偏好。工具写入仅对当前工程和共享范围生效。',
    scopes: ['editor', 'workshop'],
    readOnly: false,
    schema: z.strictObject({
      network: memoryNetwork,
      content: z.string().trim().min(1).max(1000),
      topic: memoryTopic.optional(),
      polarity: z.enum(['prefer', 'avoid', 'neutral']).optional(),
      entities: z.array(z.string().max(120)).max(12).optional(),
      scope: z.enum(['project', 'creator']).default('project'),
    }),
    handler(args, ctx) {
      if (!ctx.runtime.memory) throw Error('记忆服务尚未初始化')
      // Older clients request creator scope. Only explicit user messages can
      // create global preferences, so cap all tool writes to this context.
      const { local } = scopedMemory(ctx)
      if (!local) throw Error('请先打开工程或选择风格技能')
      return ctx.runtime.memory.retain(local, {
        network: args.network,
        content: args.content,
        topic: args.topic,
        polarity: args.polarity,
        entities: args.entities,
      })
    },
  }),
  defineTool({
    name: 'memory_reflect',
    description: '整理当前工程或技能坊的偏好，合并矛盾记录。',
    scopes: ['editor', 'workshop'],
    readOnly: false,
    schema: z.strictObject({
      topic: memoryTopic.optional(),
      scope: z.enum(['project', 'creator']).default('project'),
    }),
    handler(args, ctx) {
      if (!ctx.runtime.memory) throw Error('记忆服务尚未初始化')
      const { local } = scopedMemory(ctx)
      if (!local) throw Error('请先打开工程或选择风格技能')
      return ctx.runtime.memory.reflect(local, args.topic)
    },
  }),
]
