import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { version } from '../../package.json'
import {
  allClips,
  approvedFont,
  blendMode,
  bubbleCatalog,
  bubbleTemplate,
  buildStyleRecipe,
  clipAudioFx,
  clipCrop,
  clipMask,
  colorGrade,
  duration,
  filterCatalog,
  filterPreset,
  frame,
  fxCatalog,
  fxTemplate,
  hexColor,
  id,
  isSubtitle,
  isGpuTransition,
  presetFilter,
  keyframes,
  keywordStyle,
  palette,
  SECOND,
  skillId,
  techniqueCategory,
  ticks,
  textBubble,
  transitionCatalog,
  transitionType,
  type PatchProposal,
  type Project,
  type WorkshopChatContext,
} from '@lumia/core-schema'
import {
  addAdjustmentLayer,
  assistantPatch,
  autoCutToBeats,
  autoDuckBgm,
  autoMatchSfx,
  autoSelectBestTakes,
  batchSubtitleStyle,
  bubbleStyle,
  cut,
  editText,
  generateCutdownVersions,
  insert,
  patch,
  proposeInsertBroll,
  replace,
  rollEdit,
  setClipSpeed,
  slipEdit,
  speedRamp,
  sourceTick,
} from '@lumia/editor-core'
import type { Studio } from './studio'
import { listBuiltinSfx } from './sfx'
import type { AgentToolSpec } from './agent'

const tools = {
  load_skill_evidences: z.strictObject({
    skillId: skillId.optional(),
    query: z.string().max(400),
    limit: z.int().min(1).max(12).default(3),
  }),
  get_skill_recipe: z.strictObject({ skillId: skillId.optional() }),
  search_sfx_semantic: z.strictObject({ query: z.string().trim().min(1).max(180) }),
  list_builtin_sfx: z.strictObject({}),
  search_fx_templates: z.strictObject({ query: z.string().max(100) }),
  inspect_reference_video: z.strictObject({ referenceId: skillId.optional() }),
  learn_reference_segment: z.strictObject({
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
  annotate_evidence_technique: z.strictObject({
    skillId: skillId.optional(),
    evidenceId: skillId,
    atSeconds: z.number().min(0).max(60),
    endSeconds: z.number().min(0).max(60).optional(),
    category: techniqueCategory,
    technique: z.string().trim().min(1).max(120),
    note: z.string().max(500).default(''),
  }),
  update_skill_guide: z.strictObject({
    skillId: skillId.optional(),
    appendMarkdown: z.string().trim().min(1).max(20000),
  }),
  propose_hyperframe_fx: z.strictObject({
    keywords: keywordStyle.optional(),
    at: ticks,
    text: z.string().min(1).max(500),
    template: fxTemplate,
    duration: ticks.positive().max(7200000),
    color: palette.optional(),
    hexColor: hexColor.optional(),
    bubble: textBubble.optional(),
    gradientColor: hexColor.optional(),
  }),
  propose_generate_sticker: z.strictObject({
    at: ticks,
    prompt: z.string().trim().min(1).max(2000),
    provider: z.enum(['gemini', 'openai', 'magpie']),
    model: z.string().max(512).optional(),
    transparent: z.boolean().optional(),
    blendMode: blendMode.optional(),
  }),
  propose_transform_keyframes: z.strictObject({
    clipId: id,
    keyframes: keyframes.refine((keys) => keys.length > 0),
  }),
  propose_transition: z.strictObject({
    clipId: id,
    side: z.enum(['in', 'out']).default('in'),
    type: transitionType,
    durationTicks: ticks.positive().max(3 * SECOND).optional(),
  }),
  propose_speed: z.strictObject({
    clipId: id,
    speed: z.number().min(0.1).max(8),
    reversed: z.boolean().optional(),
  }),
  propose_filter: z.strictObject({
    clipId: id,
    preset: filterPreset,
    brightness: z.number().min(-0.5).max(0.5).optional(),
    contrast: z.number().min(0.2).max(2.5).optional(),
    saturation: z.number().min(0).max(2.5).optional(),
    temperature: z.number().min(-0.5).max(0.5).optional(),
    vignette: z.number().min(0).max(1).optional(),
  }),
  propose_audio_fade: z.strictObject({
    clipId: id,
    fadeInTicks: ticks.max(10 * SECOND).default(0),
    fadeOutTicks: ticks.max(10 * SECOND).default(0),
  }),
  propose_crop_blend: z.strictObject({
    clipId: id,
    crop: clipCrop.optional(),
    blendMode: blendMode.optional(),
  }),
  propose_batch_subtitle_style: z.strictObject({
    keywords: keywordStyle.optional(),
    bubble: textBubble.optional(),
    gradientColor: hexColor.optional(),
    fontFamily: approvedFont.optional(),
    fontSize: z.int().min(12).max(240).optional(),
    bold: z.boolean().optional(),
    hexColor: hexColor.optional(),
    strokeColor: hexColor.optional(),
    strokeWidth: z.number().min(0).max(24).optional(),
    backgroundColor: hexColor.optional(),
  }),
  get_project_summary: z.strictObject({}),
  read_transcript: z.strictObject({ assetId: id }),
  get_timeline_selection: z.strictObject({}),
  propose_cut: z.strictObject({ clipId: id, at: ticks }),
  propose_speed_ramp: z.strictObject({ clipId: id, speeds: z.array(z.number().min(0.1).max(8)).min(2).max(12) }),
  propose_delete: z.strictObject({ clipId: id }),
  propose_trim: z.strictObject({ clipId: id, at: ticks, side: z.enum(['left', 'right']) }),
  propose_add_text: z.strictObject({
    keywords: keywordStyle.optional(),
    text: z.string().min(1).max(500),
    bubble: textBubble.optional(),
    gradientColor: hexColor.optional(),
    at: ticks,
    color: palette.optional(),
    hexColor: hexColor.optional(),
    fontFamily: approvedFont.optional(),
    strokeWidth: z.number().min(0).max(24).optional(),
  }),
  propose_transcript_edit: z.strictObject({ clipId: id, text: z.string().min(1).max(500) }),
  propose_attach_sfx: z.strictObject({ assetId: id, at: ticks }),
  propose_auto_duck: z.strictObject({ duckGain: z.number().min(0.05).max(0.8).default(0.25) }),
  propose_beat_sync: z.strictObject({ clipId: id.optional() }),
  propose_auto_sfx: z.strictObject({}),
  propose_audio_fx: z.strictObject({ clipId: id, audioFx: clipAudioFx }),
  propose_hsl_curves: z.strictObject({
    clipId: id,
    hsl: z.array(colorGrade).max(7).optional(),
    curves: z
      .partialRecord(
        z.enum(['master', 'red', 'green', 'blue']),
        z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]),
      )
      .optional(),
  }),
  propose_adjustment_layer: z.strictObject({ at: ticks, durationTicks: ticks.positive().optional(), preset: filterPreset.optional() }),
  propose_mask: z.strictObject({ clipId: id, mask: clipMask, localGrade: z.boolean().optional() }),
  propose_multi_duration_versions: z.strictObject({ durations: z.array(z.int().min(5).max(300)).min(1).max(5).default([15, 30, 60]) }),
  propose_insert_broll: z.strictObject({ brollAssetId: id.optional() }),
  propose_best_take_rough_cut: z.strictObject({ assetId: id.optional() }),
  propose_slip_roll: z.strictObject({
    mode: z.enum(['slip', 'roll']),
    clipId: id,
    rightClipId: id.optional(),
    deltaTicks: z.int(),
  }),
}

const descriptions: Record<keyof typeof tools, string> = {
  load_skill_evidences: '按摘要检索并读取命中的风格凭证（含结构化技巧标注）',
  get_skill_recipe: '读取挂载或指定风格技能的完整结构化风格配方（JSON 规则与所有凭证技巧）',
  search_sfx_semantic: '搜索已索引的本地音效与凭证音轨',
  list_builtin_sfx: '列出内置 CC0 免费商用音效目录',
  search_fx_templates: '按名称检索内置花字动效和可编辑的气泡模板，搜索气泡可获取 bubble 参数',
  inspect_reference_video: '查看风格技能坊中当前载入的参考视频信息、时长和高光候选时间点',
  learn_reference_segment: '从参考视频截取 5 至 15 秒区间保存为风格凭证，并附带标签和结构化技巧时间点',
  annotate_evidence_technique: '为已有凭证在指定相对秒数处追加剪辑/转场/运镜/字幕/音效技巧标注',
  update_skill_guide: '向当前风格技能总纲 SKILL.md 追加总结好的可执行剪辑规则',
  propose_hyperframe_fx: '添加透明花字动效，at 和 duration 的单位为 tick（1秒=120000）',
  propose_generate_sticker: '提议用生图模型生成透明贴纸或光效素材，用户接受后调用生图 API',
  propose_transform_keyframes: '设置画面关键帧，at 为从片段起点计算的整数 tick，pose 包含 x、y、scale、rotation、opacity',
  propose_transition: '为画面片段设置入场(in)或退场(out)转场（crossfade/fade-black/fade-white/wipe-left/wipe-right/slide-left/zoom/glitch）',
  propose_speed: '调整视频或音频片段的播放倍速（0.1-8）或倒放',
  propose_filter: '为画面片段应用开源滤镜预设或亮度/对比度/饱和度/色温/暗角调色',
  propose_audio_fade: '为音视频片段设置音频淡入/淡出时长（tick）',
  propose_crop_blend: '调整画面裁剪比例或叠加混合模式（screen 可用于黑底光效叠加）',
  propose_batch_subtitle_style: '批量统一字幕的字体、字号、颜色、渐变、关键词着色、描边或气泡样式',
  get_project_summary: '读取当前工程摘要、画布比例、素材列表与轨道片段',
  read_transcript: '读取指定素材的逐字稿',
  get_timeline_selection: '读取当前选中的片段 ID 与播放头时间刻度(1秒=120000)',
  propose_cut: '在时间刻度 at 处分割指定片段',
  propose_speed_ramp: '对音视频按时间顺序设置 2 到 12 个曲线速度点，并同步关联字幕',
  propose_delete: '删除指定时间线片段',
  propose_trim: '裁掉片段在 at 左侧(left)或右侧(right)的部分',
  propose_add_text: '在指定时间刻度 at 添加可编辑文字，可通过 bubble 设置本地气泡，通过 gradientColor 设置渐变结束色',
  propose_transcript_edit: '修改字幕片段的文字内容',
  propose_attach_sfx: '在 at 插入音频，assetId 可传 list_builtin_sfx 返回的内置音效 ID 或工程音频 ID',
  propose_auto_duck: '根据人声逐字稿或主轨能量自动压低所有独立音轨 BGM 音量（生成音量闪避关键帧）',
  propose_beat_sync: '自动检测音乐节拍并将主轨视频按节拍踩点分割',
  propose_auto_sfx: '自动扫描转场、推近关键帧与花字，智能匹配内置 CC0 音效',
  propose_audio_fx: '为音视频片段设置 3 段 EQ、压缩器、限制器、降噪、响度统一或变声',
  propose_hsl_curves: '为画面片段设置 7 通道 HSL 分色调色或 RGB 5 点曲线',
  propose_adjustment_layer: '在时间线顶部添加全局调节图层并可选预设滤镜',
  propose_mask: '为画面片段设置几何或钢笔自由蒙版，并可选局部调色(localGrade)',
  propose_multi_duration_versions: '从当前素材一键生成多个时长精剪版本（如 15s / 30s / 60s 独立场景）',
  propose_insert_broll: '在口播信息密集或专业概念段落自动插入匹配补充画面（B-Roll）',
  propose_best_take_rough_cut: '自动筛选废片、识别重复口播并选择最佳拍摄版本进行智能粗剪',
  propose_slip_roll: '执行专业滑移编辑(slip)或滚动编辑(roll)',
}

const workshopToolNames = new Set<keyof typeof tools>([
  'load_skill_evidences',
  'get_skill_recipe',
  'inspect_reference_video',
  'learn_reference_segment',
  'annotate_evidence_technique',
  'update_skill_guide',
])

const editorOnlyToolNames = new Set<keyof typeof tools>([
  'get_project_summary',
  'read_transcript',
  'get_timeline_selection',
  'load_skill_evidences',
  'get_skill_recipe',
  'search_sfx_semantic',
  'list_builtin_sfx',
  'search_fx_templates',
  'propose_cut',
  'propose_speed_ramp',
  'propose_delete',
  'propose_trim',
  'propose_add_text',
  'propose_hyperframe_fx',
  'propose_transform_keyframes',
  'propose_generate_sticker',
  'propose_transition',
  'propose_speed',
  'propose_filter',
  'propose_audio_fade',
  'propose_crop_blend',
  'propose_batch_subtitle_style',
  'propose_transcript_edit',
  'propose_attach_sfx',
  'propose_auto_duck',
  'propose_beat_sync',
  'propose_auto_sfx',
  'propose_audio_fx',
  'propose_hsl_curves',
  'propose_adjustment_layer',
  'propose_mask',
  'propose_multi_duration_versions',
  'propose_insert_broll',
  'propose_best_take_rough_cut',
  'propose_slip_roll',
])

function safeToken(header: string | undefined, secret: string) {
  if (!header || !secret) return false
  const expected = Buffer.from('Bearer ' + secret)
  const actual = Buffer.from(header)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export class Mcp {
  studio?: Studio
  privacy?: () => { shareTranscript: boolean; shareSkill?: boolean; shareFrames?: boolean }
  private server?: Server
  private secret = ''
  port?: number
  project?: Project
  selection = { selected: [] as string[], tick: 0 }
  constructor(
    private root: string,
    private publish: (change: PatchProposal) => void,
  ) {}

  toolSpecs(proposalsOnly = false) {
    return (Object.entries(tools) as [keyof typeof tools, z.ZodType][])
      .filter(([name]) => !proposalsOnly || name.startsWith('propose_'))
      .map(([name, schema]) => ({
        name,
        description: descriptions[name],
        inputSchema: z.toJSONSchema(schema),
        annotations: {
          readOnlyHint:
            !name.startsWith('propose_') &&
            !['learn_reference_segment', 'annotate_evidence_technique', 'update_skill_guide'].includes(name),
        },
      }))
  }

  agentToolSpecs(scope: 'editor' | 'workshop'): AgentToolSpec[] {
    const allowed = scope === 'workshop' ? workshopToolNames : editorOnlyToolNames
    return (Object.entries(tools) as [keyof typeof tools, z.ZodType][])
      .filter(([name]) => allowed.has(name))
      .map(([name, schema]) => ({
        name,
        description: descriptions[name],
        inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
        readOnly:
          !name.startsWith('propose_') &&
          !['learn_reference_segment', 'annotate_evidence_technique', 'update_skill_guide'].includes(name),
      }))
  }

  summary(includeSkill = true, workshop?: WorkshopChatContext, includeTranscript = true) {
    const p = this.project
    const ref = workshop?.referenceId ? this.studio?.media.getReference(workshop.referenceId) : undefined
    const skillInfo = includeSkill
      ? workshop?.skillId
        ? { id: workshop.skillId, name: this.studio?.skills.attached?.id === workshop.skillId ? this.studio?.skills.attached.name : workshop.skillId }
        : this.studio?.skills.attached
          ? { id: this.studio.skills.attached.id, name: this.studio.skills.attached.name }
          : undefined
      : undefined
    if (!p && !workshop) return null
    return {
      ...(p
        ? {
            name: p.name,
            revision: p.revision,
            canvas: p.canvas,
            fps: p.fps,
            ticksPerSecond: 120000,
            duration: duration(p.tracks),
            selection: this.selection,
            assets: p.assets.map(({ id, kind, name }) => ({ id, kind, name })),
            clips: allClips(p.tracks).map((c) => ({
              id: c.id,
              kind: c.kind,
              trackId: c.trackId,
              start: c.start,
              end: c.end,
              ...('text' in c && includeTranscript ? { text: c.text } : {}),
              ...('assetId' in c ? { assetId: c.assetId } : {}),
              ...('speed' in c && c.speed ? { speed: c.speed } : {}),
              ...('transitionIn' in c && c.transitionIn ? { transitionIn: c.transitionIn.type } : {}),
              ...('filter' in c && c.filter ? { filter: c.filter.preset } : {}),
            })),
          }
        : {}),
      skill: skillInfo?.name,
      skillId: skillInfo?.id,
      ...(ref
        ? {
            referenceVideo: {
              id: ref.id,
              name: ref.name,
              durationSeconds: Math.round((ref.duration / SECOND) * 100) / 100,
              candidates: ref.candidates.map((c) => ({
                atSeconds: Math.round((c.at / SECOND) * 100) / 100,
                reason: c.reason,
              })),
            },
          }
        : {}),
      ...(workshop?.evidenceId ? { evidenceId: workshop.evidenceId } : {}),
    }
  }

  call(name: string, input: unknown, overrideProject?: Project, workshop?: WorkshopChatContext) {
    const p = overrideProject ?? this.project
    const clips = p ? allClips(p.tracks) : []
    switch (name) {
      case 'load_skill_evidences': {
        const args = tools.load_skill_evidences.parse(input)
        const key = args.skillId ?? workshop?.skillId ?? this.studio?.skills.attached?.id
        if (!this.studio || !key) throw Error('请先挂载或选择一个风格技能')
        return this.studio.skills.search(key, args.query, args.limit)
      }
      case 'get_skill_recipe': {
        const args = tools.get_skill_recipe.parse(input)
        const key = args.skillId ?? workshop?.skillId ?? this.studio?.skills.attached?.id
        if (!this.studio || !key) throw Error('请先挂载或选择一个风格技能')
        return (async () => {
          const view = await this.studio!.skills.load(key)
          const items = await Promise.all(
            view.manifest.evidenceIds.map((eid) => this.studio!.skills.get(key, eid)),
          )
          return buildStyleRecipe(view.manifest, view.markdown, items)
        })()
      }
      case 'search_sfx_semantic': {
        if (!this.studio) throw Error('音效库不可用')
        const args = tools.search_sfx_semantic.parse(input)
        return this.studio.search(args.query, { signal: AbortSignal.timeout(120000), report: () => {} })
      }
      case 'list_builtin_sfx':
        return listBuiltinSfx()
      case 'search_fx_templates': {
        const { query } = tools.search_fx_templates.parse(input)
        const motions = Object.entries(fxCatalog)
          .filter(([key, fx]) => (key + ' ' + fx.label + '花字').includes(query))
          .map(([template, fx]) => ({ template, ...fx }))
        const bubbles = bubbleTemplate.options
          .filter((template) => (template + ' ' + bubbleCatalog[template].label + '气泡').includes(query))
          .map((template) => ({ bubble: { template }, label: bubbleCatalog[template].label }))
        return [...motions, ...bubbles]
      }
      case 'inspect_reference_video': {
        const args = tools.inspect_reference_video.parse(input)
        const refId = args.referenceId ?? workshop?.referenceId
        if (!this.studio || !refId) throw Error('当前未载入参考视频，请先在风格技能坊拖入本地视频或粘贴链接')
        const ref = this.studio.media.getReference(refId)
        if (!ref) throw Error('参考视频已失效，请重新载入')
        return {
          id: ref.id,
          name: ref.name,
          durationSeconds: Math.round((ref.duration / SECOND) * 100) / 100,
          offsetSeconds: Math.round((ref.offset / SECOND) * 100) / 100,
          url: ref.url,
          candidates: ref.candidates.map((c) => ({
            atSeconds: Math.round((c.at / SECOND) * 100) / 100,
            reason: c.reason,
          })),
        }
      }
      case 'learn_reference_segment': {
        const args = tools.learn_reference_segment.parse(input)
        const targetSkill = args.skillId ?? workshop?.skillId ?? this.studio?.skills.attached?.id
        const targetRef = args.referenceId ?? workshop?.referenceId
        if (!this.studio || !targetSkill) throw Error('请先在风格技能坊新建或选择一个技能')
        if (!targetRef) throw Error('请先在风格技能坊载入参考视频')
        const startTicks = Math.round(args.startSeconds * SECOND)
        const endTicks = Math.round(args.endSeconds * SECOND)
        if (endTicks - startTicks < 5 * SECOND || endTicks - startTicks > 15 * SECOND)
          throw Error('凭证切片时长需在 5 至 15 秒之间')
        return this.studio.captureFromAgent({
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
      }
      case 'annotate_evidence_technique': {
        const args = tools.annotate_evidence_technique.parse(input)
        const targetSkill = args.skillId ?? workshop?.skillId ?? this.studio?.skills.attached?.id
        if (!this.studio || !targetSkill) throw Error('请先选择一个风格技能')
        return this.studio.appendAnnotationFromAgent(targetSkill, args.evidenceId, {
          id: randomUUID(),
          atTicks: Math.round(args.atSeconds * SECOND),
          ...(args.endSeconds !== undefined ? { endTicks: Math.round(args.endSeconds * SECOND) } : {}),
          category: args.category,
          technique: args.technique,
          note: args.note,
          source: 'agent',
        })
      }
      case 'update_skill_guide': {
        const args = tools.update_skill_guide.parse(input)
        const targetSkill = args.skillId ?? workshop?.skillId ?? this.studio?.skills.attached?.id
        if (!this.studio || !targetSkill) throw Error('请先选择一个风格技能')
        return this.studio.appendGuideFromAgent(targetSkill, args.appendMarkdown)
      }
    }

    if (!p) throw Error('工程尚未打开')
    switch (name) {
      case 'propose_hyperframe_fx': {
        const args = tools.propose_hyperframe_fx.parse(input)
        const interval = frame(p.fps)
        const maxSpan = Math.floor(7200000 / interval) * interval
        const span = Math.min(maxSpan, Math.max(interval, Math.round(args.duration / interval) * interval))
        const ops = insert(p, 'text', args.at, undefined, span)
        const last = ops.at(-1)
        if (last?.type !== 'insert' || last.clip.kind !== 'text') throw Error('无法创建动效')
        last.clip.text = args.text
        last.clip.effect = { template: args.template, version: 1, seed: 1 }
        last.clip.color = args.color ?? 'amber'
        if (args.keywords) last.clip.keywords = args.keywords
        if (args.bubble) Object.assign(last.clip, bubbleStyle(args.bubble))
        if (args.color) last.clip.hexColor = undefined
        if (args.hexColor) last.clip.hexColor = args.hexColor
        if (args.gradientColor) last.clip.gradientColor = args.gradientColor
        return assistantPatch(p, '添加动效', ops)
      }
      case 'propose_generate_sticker': {
        const args = tools.propose_generate_sticker.parse(input)
        return { ...patch(p, '生成贴纸', [{ type: 'generateSticker', ...args }]), actor: 'agent' as const }
      }
      case 'propose_transform_keyframes': {
        const args = tools.propose_transform_keyframes.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
        if (args.keyframes.some((key) => key.at >= clip.end - clip.start)) throw Error('关键帧超出片段范围')
        const points = args.keyframes.map((key) => ({ ...key, at: sourceTick(clip, clip.start + key.at) }))
          .sort((left, right) => left.at - right.at)
        return assistantPatch(p, '修改关键帧', [replace({ ...clip, keyframes: points })])
      }
      case 'propose_transition': {
        const args = tools.propose_transition.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
        if (isGpuTransition(args.type) && clip.kind !== 'image' && clip.kind !== 'video')
          throw Error('此转场需要视频或图片片段')
        const tr = {
          type: args.type,
          durationTicks: args.durationTicks ?? transitionCatalog[args.type].defaultDuration,
        }
        return assistantPatch(p, '添加' + transitionCatalog[args.type].label + '转场', [
          replace(args.side === 'in' ? { ...clip, transitionIn: tr } : { ...clip, transitionOut: tr }),
        ])
      }
      case 'propose_speed': {
        const args = tools.propose_speed.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('仅视频或音频支持变速')
        return assistantPatch(p, '调整倍速 ' + args.speed + 'x', setClipSpeed(p, clip, args.speed, args.reversed))
      }
      case 'propose_filter': {
        const args = tools.propose_filter.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
        const base = filterCatalog[args.preset]
        const filter =
          args.preset === 'none' &&
          args.brightness === undefined &&
          args.contrast === undefined &&
          args.saturation === undefined &&
          args.temperature === undefined &&
          args.vignette === undefined
            ? undefined
            : {
                preset: args.preset,
                brightness: args.brightness ?? base.brightness,
                contrast: args.contrast ?? base.contrast,
                saturation: args.saturation ?? base.saturation,
                temperature: args.temperature ?? base.temperature,
                vignette: args.vignette ?? base.vignette,
              }
        return assistantPatch(p, '应用滤镜 ' + filterCatalog[args.preset].label, [
          replace({ ...clip, filter }),
        ])
      }
      case 'propose_audio_fade': {
        const args = tools.propose_audio_fade.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('需要音视频片段')
        return assistantPatch(p, '设置音频淡入淡出', [
          replace({
            ...clip,
            audioFade: { fadeIn: args.fadeInTicks, fadeOut: args.fadeOutTicks },
          }),
        ])
      }
      case 'propose_crop_blend': {
        const args = tools.propose_crop_blend.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
        return assistantPatch(p, '调整裁剪与混合模式', [
          replace({
            ...clip,
            ...(args.crop ? { crop: args.crop } : {}),
            ...(args.blendMode ? { blendMode: args.blendMode } : {}),
          }),
        ])
      }
      case 'propose_batch_subtitle_style': {
        const args = tools.propose_batch_subtitle_style.parse(input)
        const style = args.bubble ? { ...bubbleStyle(args.bubble), ...args } : args
        const ops = batchSubtitleStyle(p, style, true)
        const fallback = ops.length ? ops : batchSubtitleStyle(p, style, false)
        return assistantPatch(p, '批量更新字幕样式', fallback)
      }
      case 'get_project_summary':
        return {
          name: p.name,
          revision: p.revision,
          canvas: p.canvas,
          duration: duration(p.tracks),
          assets: p.assets.map(({ id, kind, name }) => ({ id, kind, name })),
          clips,
        }
      case 'read_transcript': {
        const args = tools.read_transcript.parse(input)
        return p.transcripts.find((t) => t.assetId === args.assetId) ?? null
      }
      case 'get_timeline_selection':
        return this.selection
      case 'propose_cut': {
        const args = tools.propose_cut.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip) throw Error('片段不存在')
        return assistantPatch(p, '分割片段', cut(clip, args.at, 'split'))
      }
      case 'propose_speed_ramp': {
        const args = tools.propose_speed_ramp.parse(input)
        const clip = clips.find((item) => item.id === args.clipId)
        if (clip?.kind !== 'video' && clip?.kind !== 'audio') throw Error('请选择音视频片段')
        return { ...assistantPatch(p, '曲线变速', speedRamp(p, clip, args.speeds)), atomic: true }
      }
      case 'propose_delete': {
        const args = tools.propose_delete.parse(input)
        return assistantPatch(p, '删除片段', [{ type: 'remove', id: args.clipId }])
      }
      case 'propose_trim': {
        const args = tools.propose_trim.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip) throw Error('片段不存在')
        return assistantPatch(p, args.side === 'left' ? '裁掉左侧' : '裁掉右侧', cut(clip, args.at, args.side))
      }
      case 'propose_add_text': {
        const args = tools.propose_add_text.parse(input)
        const ops = insert(p, 'text', args.at)
        const last = ops.at(-1)
        if (last?.type === 'insert' && last.clip.kind === 'text') {
          last.clip.text = args.text
          if (args.keywords) last.clip.keywords = args.keywords
          if (args.bubble) Object.assign(last.clip, bubbleStyle(args.bubble))
          if (args.color) {
            last.clip.color = args.color
            last.clip.hexColor = undefined
          }
          if (args.gradientColor) last.clip.gradientColor = args.gradientColor
          if (args.hexColor) last.clip.hexColor = args.hexColor
          if (args.fontFamily) last.clip.fontFamily = args.fontFamily
          if (args.strokeWidth !== undefined) last.clip.strokeWidth = args.strokeWidth
        }
        return assistantPatch(p, '添加文字', ops)
      }
      case 'propose_transcript_edit': {
        const args = tools.propose_transcript_edit.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (clip?.kind !== 'text' || !isSubtitle(clip)) throw Error('字幕不存在')
        return assistantPatch(p, '修改字幕', [replace(editText(clip, args.text))])
      }
      case 'propose_attach_sfx': {
        const args = tools.propose_attach_sfx.parse(input)
        if (listBuiltinSfx().some((sound) => sound.id === args.assetId)) {
          return { ...patch(p, '添加内置音效', [{ type: 'builtinSound', soundId: args.assetId, at: args.at, gainDb: -12 }]), actor: 'agent' as const }
        }
        const asset = p.assets.find((a) => a.id === args.assetId)
        if (asset?.kind !== 'audio') throw Error('音频不存在')
        return assistantPatch(p, '添加音效', insert(p, asset, args.at))
      }
      case 'propose_auto_duck': {
        const args = tools.propose_auto_duck.parse(input)
        return autoDuckBgm(p, args.duckGain)
      }
      case 'propose_beat_sync': {
        const args = tools.propose_beat_sync.parse(input)
        return autoCutToBeats(p, args.clipId)
      }
      case 'propose_auto_sfx':
        return autoMatchSfx(p)
      case 'propose_audio_fx': {
        const args = tools.propose_audio_fx.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('需要音视频片段')
        return assistantPatch(p, '调整专业音频效果', [replace({ ...clip, audioFx: { ...clip.audioFx, ...args.audioFx } })])
      }
      case 'propose_hsl_curves': {
        const args = tools.propose_hsl_curves.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
        const base = clip.filter ?? { preset: 'none' as const, brightness: 0, contrast: 1, saturation: 1, temperature: 0, vignette: 0 }
        return assistantPatch(p, '调整 HSL 与 RGB 曲线', [
          replace({ ...clip, filter: { ...base, ...(args.hsl ? { hsl: args.hsl } : {}), ...(args.curves ? { curves: args.curves } : {}) } }),
        ])
      }
      case 'propose_adjustment_layer': {
        const args = tools.propose_adjustment_layer.parse(input)
        const ops = addAdjustmentLayer(p, args.at, args.durationTicks ?? 5 * SECOND)
        const last = ops.at(-1)
        if (args.preset && last?.type === 'insert' && last.clip.kind === 'shape') {
          last.clip.filter = presetFilter(args.preset)
        }
        return assistantPatch(p, '添加全局调节图层', ops)
      }
      case 'propose_mask': {
        const args = tools.propose_mask.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
        return assistantPatch(p, '设置画面蒙版', [
          replace({ ...clip, mask: args.mask, ...(args.localGrade !== undefined ? { localGrade: args.localGrade } : {}) }),
        ])
      }
      case 'propose_multi_duration_versions': {
        const args = tools.propose_multi_duration_versions.parse(input)
        return generateCutdownVersions(p, args.durations)
      }
      case 'propose_insert_broll': {
        const args = tools.propose_insert_broll.parse(input)
        return proposeInsertBroll(p, args.brollAssetId)
      }
      case 'propose_best_take_rough_cut': {
        const args = tools.propose_best_take_rough_cut.parse(input)
        const tr = args.assetId
          ? p.transcripts.find((t) => t.assetId === args.assetId)
          : p.transcripts[0]
        if (!tr) throw Error('请先为口播视频生成逐字稿')
        return autoSelectBestTakes(p, tr).proposal
      }
      case 'propose_slip_roll': {
        const args = tools.propose_slip_roll.parse(input)
        const clip = clips.find((c) => c.id === args.clipId)
        if (!clip) throw Error('片段不存在')
        if (args.mode === 'slip') return assistantPatch(p, '滑移编辑', slipEdit(p, clip, args.deltaTicks))
        const right = clips.find((c) => c.id === args.rightClipId)
        if (!right) throw Error('滚动编辑需要指定相邻右侧片段 ID')
        return assistantPatch(p, '滚动编辑', rollEdit(p, clip, right, args.deltaTicks))
      }
      default:
        throw Error('未知工具')
    }
  }

  async configure(enabled: boolean) {
    const file = join(this.root, 'mcp.json')
    if (!enabled) {
      this.server?.close()
      this.server?.closeAllConnections()
      this.server = undefined
      this.port = undefined
      this.secret = ''
      await rm(file, { force: true })
      return
    }
    if (this.server) return
    this.secret = randomBytes(32).toString('hex')
    const server = createServer(async (req, res) => {
      if (
        !safeToken(req.headers.authorization, this.secret) ||
        req.url !== '/mcp' ||
        (req.headers.origin && req.headers.origin !== 'lumia://desktop')
      ) {
        res.writeHead(403).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      let messageId: unknown = null
      res.setHeader('Content-Type', 'application/json')
      try {
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          body += chunk
          if (body.length > 64000) throw Error('请求过大')
        }
        const message = JSON.parse(body)
        messageId = message.id
        let result
        if (message.method === 'initialize')
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'LumiaCut', version },
          }
        else if (message.method === 'notifications/initialized') {
          res.writeHead(202).end()
          return
        } else if (message.method === 'ping') result = {}
        else if (message.method === 'tools/list') {
          const prefs = this.privacy?.()
          const filtered = this.toolSpecs().filter((spec) => {
            if (prefs && !prefs.shareTranscript && spec.name === 'read_transcript') return false
            if (prefs && !prefs.shareSkill && ['get_skill_recipe', 'load_skill_evidences', 'search_sfx_semantic', 'learn_reference_segment', 'annotate_evidence_technique', 'update_skill_guide'].includes(spec.name)) return false
            return true
          })
          result = { tools: filtered }
        } else if (message.method === 'tools/call') {
          const { name, arguments: args } = message.params
          const prefs = this.privacy?.()
          if (prefs && !prefs.shareTranscript && name === 'read_transcript') {
            throw Error('已在 AI 隐私设置中关闭逐字稿共享，MCP 禁止访问逐字稿')
          }
          if (prefs && !prefs.shareSkill && ['get_skill_recipe', 'load_skill_evidences', 'search_sfx_semantic', 'learn_reference_segment', 'annotate_evidence_technique', 'update_skill_guide'].includes(name)) {
            throw Error('已在 AI 隐私设置中关闭风格资料共享，MCP 禁止访问风格配方或凭证')
          }
          let value: unknown = await this.call(name, args)
          if (prefs && !prefs.shareTranscript && name === 'get_project_summary' && value && typeof value === 'object' && 'clips' in value) {
            const summaryObj = value as { clips: Record<string, unknown>[] }
            value = {
              ...summaryObj,
              clips: summaryObj.clips.map((c) =>
                c.kind === 'text' && (c.caption || c.subtitle)
                  ? { ...c, text: '[已隐藏逐字稿]', karaoke: undefined, keywords: undefined }
                  : c,
              ),
            }
          }
          if (name.startsWith('propose_')) this.publish(value as PatchProposal)
          result = { content: [{ type: 'text', text: JSON.stringify(value) }] }
        } else throw Error('未知方法')
        res.end(JSON.stringify({ jsonrpc: '2.0', id: messageId, result }))
      } catch (error) {
        res.end(
          JSON.stringify({ jsonrpc: '2.0', id: messageId, error: { code: -32602, message: String(error).slice(0, 300) } }),
        )
      }
    })
    server.requestTimeout = 10000
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('MCP 启动失败')
    this.port = address.port
    this.server = server
    try {
      await writeFile(
        file,
        JSON.stringify({
          url: 'http://127.0.0.1:' + this.port + '/mcp',
          headers: { Authorization: 'Bearer ' + this.secret },
        }),
        { mode: 0o600 },
      )
    } catch (error) {
      await this.configure(false)
      throw error
    }
  }
}
