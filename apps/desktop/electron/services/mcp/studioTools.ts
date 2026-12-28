import { z } from 'zod'
import {
  allClips,
  duration,
  id,
  SECOND,
  skillId,
  snapFrame,
  styleTuning,
  ticks,
  type SceneTemplate,
} from '@lumia/core-schema'
import {
  assistantPatch,
  decorationMoments,
  defaultReplacements,
  evaluateStyleFidelity,
  instantiateTemplate,
  multicamScene,
  parseBatchCopy,
  planDecorations,
  planStyle,
  saveSceneTemplate,
  waveformOffset,
  type Angle,
} from '@lumia/editor-core'
import { defineTool, requireProject, type McpToolDef } from './types'

export const studioTools: McpToolDef[] = [
  defineTool({
    name: 'propose_apply_style',
    description: '按当前挂载或指定的风格技能（含像素色彩指纹、字幕排版、GPU 特效、运镜、变速曲线与节奏规则）生成整片或选区剪辑提案',
    scopes: ['editor'],
    privacy: 'skill',
    requiresProject: true,
    schema: z.strictObject({
      skillId: skillId.optional(),
      selectedClipIds: z.array(id).max(100).optional(),
      strength: z.number().min(0.5).max(1.5).default(1),
      tuning: styleTuning.partial().optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const key = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      if (!ctx.runtime.studio || !key) throw Error('请先挂载或指定风格技能')
      return (async () => {
        const view = await ctx.runtime.studio!.skills.load(key)
        return planStyle(p, view.manifest, args.selectedClipIds ?? [], args.strength, [], args.tuning)
      })()
    },
  }),
  defineTool({
    name: 'evaluate_style_fidelity',
    description: '评估时间线与暂存修改的风格还原度。overallScore 为 0–100 分，无有效评分维度时为 null。音效只统计已落轨且可识别的音效片段',
    scopes: ['editor'],
    readOnly: true,
    privacy: 'skill',
    requiresProject: true,
    schema: z.strictObject({ skillId: skillId.optional() }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const key = args.skillId ?? ctx.workshop?.skillId ?? ctx.runtime.studio?.skills.attached?.id
      if (!ctx.runtime.studio || !key) throw Error('请先挂载或指定风格技能')
      return (async () => {
        const view = await ctx.runtime.studio!.skills.load(key)
        return evaluateStyleFidelity(p, view.manifest)
      })()
    },
  }),
  defineTool({
    name: 'propose_smart_packaging',
    description: '根据字幕、书签和声音峰值自动生成可审核的智能包装提案（贴纸/表情 + 局部 GPU 光效 + 内置音效 + 关键词逐字高亮）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipIds: z.array(id).max(100).default([]),
      limit: z.int().min(1).max(12).default(4),
      source: z.enum(['emoji', 'asset', 'magpie']).default('emoji'),
      assetId: id.optional(),
      model: z.string().max(512).optional(),
      sound: z.boolean().default(true),
      light: z.boolean().default(true),
      words: z.boolean().default(true),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const moments = decorationMoments(p, args.clipIds, args.limit)
      return planDecorations(p, moments, {
        source: args.source,
        assetId: args.assetId,
        model: args.model,
        sound: args.sound,
        light: args.light,
        words: args.words,
      })
    },
  }),
  defineTool({
    name: 'propose_multicam',
    description: '将素材库中的 2-4 路视频按波形自动同步或手动毫秒偏移，生成可编辑的多机位切换场景',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      assetIds: z.array(id).min(2).max(4),
      autoSync: z.boolean().default(true),
      offsetsMs: z.record(z.string(), z.number().min(-600000).max(600000)).optional(),
      switches: z.array(z.strictObject({ at: ticks, assetId: id })).max(200).default([]),
      masterAudioId: id.optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const videos = args.assetIds.map((assetId) => {
        const media = p.assets.find((a) => a.id === assetId && a.kind === 'video')
        if (!media) throw Error('多机位素材不存在或不是视频：' + assetId)
        return media
      })
      const snapOff = (ticksVal: number) => Math.sign(ticksVal) * snapFrame(Math.abs(ticksVal), p.fps)
      const ref = videos[0]
      const angles: Angle[] = videos.map((media, idx) => {
        const manualMs = args.offsetsMs?.[media.id]
        if (manualMs !== undefined) return { media, offset: snapOff(Math.round((manualMs * SECOND) / 1000)) }
        if (idx > 0 && args.autoSync) {
          const auto = waveformOffset(ref, media)
          if (auto !== undefined) return { media, offset: snapOff(auto) }
        }
        return { media, offset: 0 }
      })
      const masterAudio = args.masterAudioId
        ? p.assets.find((a) => a.id === args.masterAudioId && a.kind === 'audio')
        : undefined
      if (args.masterAudioId && !masterAudio) throw Error('主音轨音频素材不存在')
      const built = multicamScene(p, angles, args.switches, masterAudio)
      return { ...assistantPatch(p, '生成多机位场景 ' + built.name, [{ type: 'addScene', scene: built }]), atomic: true }
    },
  }),
  defineTool({
    name: 'list_templates',
    description: '列出本机已保存的场景模板及素材占位符、文字变量信息',
    scopes: ['editor'],
    readOnly: true,
    requiresProject: true,
    schema: z.strictObject({}),
    handler(_args, ctx) {
      if (!ctx.runtime.loadTemplates) return []
      return (async () => {
        const items = await ctx.runtime.loadTemplates!()
        const shareText = ctx.runtime.privacy?.()?.shareTranscript === true
        return items.map((item) => ({
          id: item.id,
          ...(shareText ? { name: item.template.scene.name } : {}),
          savedAt: item.savedAt,
          durationTicks: duration(item.template.scene.tracks),
          sources: shareText ? item.template.sources : item.template.sources.map(({ id, kind }) => ({ id, kind })),
          textSlots: allClips(item.template.scene.tracks)
            .filter((c) => c.kind === 'text')
            .map((c) => shareText ? { id: c.id, text: c.text } : { id: c.id }),
        }))
      })()
    },
  }),
  defineTool({
    name: 'propose_apply_template',
    description: '套用本机场景模板并替换占位素材与文字变量，生成独立可编辑新场景',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      templateId: id,
      sceneName: z.string().trim().min(1).max(180).optional(),
      replacements: z.record(z.string(), id).optional(),
      texts: z.record(z.string(), z.string().max(500)).optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      if (!ctx.runtime.loadTemplates) throw Error('模板库不可用')
      return (async () => {
        const items = await ctx.runtime.loadTemplates!({ templateId: args.templateId, projectId: p.id })
        const found = items.find((item) => item.id === args.templateId)
        if (!found) throw Error('未找到指定模板')
        const replacements = defaultReplacements(found.template, p.assets, 0, args.replacements)
        const built = instantiateTemplate(
          p,
          found.template,
          replacements,
          args.texts ?? {},
          args.sceneName ?? found.template.scene.name + ' · 实例',
          ctx.runtime.privacy?.()?.shareTranscript === true,
        )
        return { ...assistantPatch(p, '套用模板生成场景 ' + built.name, [{ type: 'addScene', scene: built }]), atomic: true }
      })()
    },
  }),
  defineTool({
    name: 'propose_batch_scenes',
    description: '基于当前场景或模板轮换同类素材。copies 每项生成独立场景，用 Tab 分列按文字变量顺序填充，省略的列保留原文。没有文字变量时文案用于场景命名',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      templateId: id.optional(),
      copies: z.array(z.string().max(10000).refine((line) => !!line.trim(), '请填写文案')).min(1).max(20),
      namePrefix: z.string().trim().min(1).max(80).default('成片'),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      return (async () => {
        let tpl: SceneTemplate
        if (args.templateId) {
          if (!ctx.runtime.loadTemplates) throw Error('模板库不可用')
          const items = await ctx.runtime.loadTemplates({ templateId: args.templateId, projectId: p.id })
          const found = items.find((item) => item.id === args.templateId)
          if (!found) throw Error('未找到指定模板')
          tpl = found.template
        } else {
          tpl = saveSceneTemplate(p, p.sceneName)
        }
        const slots = allClips(tpl.scene.tracks).filter((c) => c.kind === 'text')
        const ops = args.copies.map((copy, row) => {
          const replacements = defaultReplacements(tpl, p.assets, row)
          const { title, texts } = parseBatchCopy(slots, copy)
          const built = instantiateTemplate(
            p, tpl, replacements, texts, `${args.namePrefix} ${row + 1} · ${title}`,
            ctx.runtime.privacy?.()?.shareTranscript === true,
          )
          return { type: 'addScene' as const, scene: built }
        })
        return { ...assistantPatch(p, `批量生成 ${ops.length} 个独立场景`, ops), atomic: true }
      })()
    },
  }),
]
