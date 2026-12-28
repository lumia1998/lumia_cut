import { z } from 'zod'
import {
  allClips,
  approvedFont,
  blendMode,
  clipChromaKey,
  clipCrop,
  clipMask,
  colorGrade,
  easing,
  filterCatalog,
  filterPreset,
  frame,
  fxTemplate,
  hexColor,
  id,
  isAdjustmentLayer,
  isGpuTransition,
  isSubtitle,
  keyframes,
  keywordStyle,
  palette,
  poseChannel,
  presetFilter,
  SECOND,
  textBubble,
  ticks,
  transitionCatalog,
  transitionType,
  videoEffects,
  videoEffectType,
} from '@lumia/core-schema'
import {
  addAdjustmentLayer,
  assistantPatch,
  batchSubtitleStyle,
  bubbleStyle,
  cameraMotion,
  cameraMoves,
  editText,
  insert,
  insertEffect,
  patch,
  removePropertyKey,
  replace,
  setPropertyKey,
  sourceTick,
} from '@lumia/editor-core'
import { defineTool, requireProject, type McpToolDef } from './types'

const unit = z.number().min(0).max(1)

export const visualTools: McpToolDef[] = [
  defineTool({
    name: 'propose_hyperframe_fx',
    description: '添加透明花字动效，at 和 duration 的单位为 tick（1秒=120000）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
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
    handler(args, ctx) {
      const p = requireProject(ctx)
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
    },
  }),
  defineTool({
    name: 'propose_generate_sticker',
    description: '提议用生图模型生成透明贴纸或光效素材，用户接受后调用生图 API',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      at: ticks,
      prompt: z.string().trim().min(1).max(2000),
      provider: z.enum(['gemini', 'openai', 'magpie']),
      model: z.string().max(512).optional(),
      transparent: z.boolean().optional(),
      blendMode: blendMode.optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      return { ...patch(p, '生成贴纸', [{ type: 'generateSticker', ...args }]), actor: 'agent' as const }
    },
  }),
  defineTool({
    name: 'propose_transform_keyframes',
    description: '替换画面关键帧。at 为相对片段起点的整数 tick，每个时刻一条记录。pose 包含 x、y、scale、rotation、opacity，可用 channels 限定打点属性。easing 和 handles 为公用曲线，可用 channelCurves 为同一时刻的个别属性指定独立曲线。',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      keyframes: keyframes.refine((keys) => keys.length > 0),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
      if (isAdjustmentLayer(clip)) throw Error('调节图层仅支持调色和蒙版，请选择其他画面片段')
      if (args.keyframes.some((key) => key.at >= clip.end - clip.start)) throw Error('关键帧超出片段范围')
      const points = args.keyframes
        .map((key) => ({ ...key, at: sourceTick(clip, clip.start + key.at) }))
        .sort((left, right) => left.at - right.at)
      return assistantPatch(p, '修改关键帧', [replace({ ...clip, keyframes: points })])
    },
  }),
  defineTool({
    name: 'propose_property_keyframe',
    description: '在片段相对时间 at 对 channels 中的变换属性（x/y/scale/rotation/opacity）打点或删点。easing 和贝塞尔 handles 只作用于所选属性，省略值时沿用该属性在此处的采样值。',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      at: ticks,
      channels: z.array(poseChannel).min(1).max(5),
      values: z.strictObject({
        x: z.number().min(-2).max(2).optional(),
        y: z.number().min(-2).max(2).optional(),
        scale: z.number().min(0.05).max(4).optional(),
        rotation: z.number().min(-360).max(360).optional(),
        opacity: z.number().min(0).max(1).optional(),
      }).optional(),
      easing: easing.optional(),
      handles: z.tuple([unit, unit]).optional(),
      remove: z.boolean().optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
      if (isAdjustmentLayer(clip)) throw Error('调节图层仅支持调色和蒙版，请选择其他画面片段')
      if (args.at >= clip.end - clip.start) throw Error('关键帧超出片段范围')
      const absAt = clip.start + args.at
      const updated = args.remove
        ? removePropertyKey(clip, absAt, args.channels)
        : setPropertyKey(clip, absAt, args.channels, args.values ?? {}, args.easing, args.handles)
      return assistantPatch(p, args.remove ? '移除分属性关键帧' : '设置分属性关键帧', [replace(updated)])
    },
  }),
  defineTool({
    name: 'propose_transition',
    description: '为画面片段设置入场(in)或退场(out)转场（含 8 种基础转场与 8 种 GPU 转场）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      side: z.enum(['in', 'out']).default('in'),
      type: transitionType,
      durationTicks: ticks.positive().max(3 * SECOND).optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
      if (isAdjustmentLayer(clip)) throw Error('调节图层仅支持调色和蒙版，请选择其他画面片段')
      if (isGpuTransition(args.type) && clip.kind !== 'image' && clip.kind !== 'video')
        throw Error('此转场需要视频或图片片段')
      const tr = {
        type: args.type,
        durationTicks: args.durationTicks ?? transitionCatalog[args.type].defaultDuration,
      }
      return assistantPatch(p, '添加' + transitionCatalog[args.type].label + '转场', [
        replace(args.side === 'in' ? { ...clip, transitionIn: tr } : { ...clip, transitionOut: tr }),
      ])
    },
  }),
  defineTool({
    name: 'propose_filter',
    description: '为画面片段应用开源滤镜预设或亮度/对比度/饱和度/色温/暗角调色',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      preset: filterPreset,
      brightness: z.number().min(-0.5).max(0.5).optional(),
      contrast: z.number().min(0.2).max(2.5).optional(),
      saturation: z.number().min(0).max(2.5).optional(),
      temperature: z.number().min(-0.5).max(0.5).optional(),
      vignette: z.number().min(0).max(1).optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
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
    },
  }),
  defineTool({
    name: 'propose_crop_blend',
    description: '调整画面裁剪比例或叠加混合模式（screen 可用于黑底光效叠加）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      crop: clipCrop.optional(),
      blendMode: blendMode.optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
      if (isAdjustmentLayer(clip)) throw Error('调节图层仅支持调色和蒙版，请选择其他画面片段')
      return assistantPatch(p, '调整裁剪与混合模式', [
        replace({
          ...clip,
          ...(args.crop ? { crop: args.crop } : {}),
          ...(args.blendMode ? { blendMode: args.blendMode } : {}),
        }),
      ])
    },
  }),
  defineTool({
    name: 'propose_batch_subtitle_style',
    description: '批量统一字幕的字体、字号、颜色、渐变、关键词着色、描边或气泡样式',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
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
    handler(args, ctx) {
      const p = requireProject(ctx)
      const style = args.bubble ? { ...bubbleStyle(args.bubble), ...args } : args
      const ops = batchSubtitleStyle(p, style, true)
      const fallback = ops.length ? ops : batchSubtitleStyle(p, style, false)
      return assistantPatch(p, '批量更新字幕样式', fallback)
    },
  }),
  defineTool({
    name: 'propose_video_effect',
    description: '添加独立的 GPU 画面特效轨（16种效果：bloom/prism/leak/sparkle/snow/rain/film/scan/mosaic/mirror/ripple/swirl/shake/impact/radial/split），作用于下方画面',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      type: videoEffectType,
      at: ticks,
      durationTicks: ticks.positive().max(3600000).default(2 * SECOND),
      intensity: z.number().min(0).max(1).default(0.65),
      speed: z.number().min(0.1).max(4).default(1),
      fade: ticks.max(360000).default(12000),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const ops = insertEffect(p, args.type, args.at, args.durationTicks)
      const last = ops.at(-1)
      if (last?.type === 'insert' && last.clip.kind === 'effect') {
        last.clip.fx.intensity = args.intensity
        last.clip.fx.speed = args.speed
        last.clip.fx.fade = Math.min(args.fade, Math.floor((last.clip.end - last.clip.start) / 2))
      }
      return assistantPatch(p, '添加画面特效 ' + videoEffects[args.type].label, ops)
    },
  }),
  defineTool({
    name: 'propose_camera_move',
    description: '为视频或图片应用内置运镜关键帧预设（push/pull/left/right/up/down/punch/tilt）并控制幅度 strength',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      move: z.enum(Object.keys(cameraMoves) as (keyof typeof cameraMoves)[]),
      strength: z.number().min(0.1).max(2).default(1),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'image')) throw Error('运镜仅支持视频或图片片段')
      return assistantPatch(p, '应用运镜 ' + cameraMoves[args.move], [cameraMotion(p, clip, args.move, args.strength)])
    },
  }),
  defineTool({
    name: 'propose_chroma_key',
    description: '为视频或图片设置绿幕/色度键抠像（enabled/color/similarity/blend）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      chromaKey: clipChromaKey,
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('色度键仅支持画面片段')
      if (isAdjustmentLayer(clip)) throw Error('调节图层仅支持调色和蒙版，请选择其他画面片段')
      return assistantPatch(p, args.chromaKey.enabled ? '启用色度键抠像' : '关闭色度键抠像', [
        replace({ ...clip, chromaKey: args.chromaKey }),
      ])
    },
  }),
  defineTool({
    name: 'propose_mask_keyframes',
    description: '为已开启几何蒙版或钢笔蒙版的画面片段设置随时间变化的蒙版动画关键帧（钢笔蒙版支持 points 顶点插值）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      keys: z.array(z.strictObject({
        at: ticks,
        centerX: unit.default(0.5),
        centerY: unit.default(0.5),
        angle: z.number().min(-180).max(180).default(0),
        radius: z.number().min(0.05).max(1).default(0.85),
        feather: z.number().min(0).max(0.5).default(0.05),
        aspect: z.number().min(0.1).max(3).default(1),
        points: z.array(z.tuple([unit, unit])).min(3).max(64).optional(),
      })).min(1).max(64).refine((keys) => keys.every((key, i) => !i || key.at > keys[i - 1].at), '蒙版关键帧必须按时间递增'),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('蒙版动画仅支持画面片段')
      if (!clip.mask || clip.mask.shape === 'none') {
        throw Error('请先通过 propose_mask 为该片段设置蒙版')
      }
      const span = clip.end - clip.start
      if (args.keys.some((k) => k.at > span)) throw Error('蒙版关键帧超出片段时长')
      return assistantPatch(p, '设置蒙版关键帧动画', [
        replace({ ...clip, mask: { ...clip.mask, keys: args.keys } }),
      ])
    },
  }),
  defineTool({
    name: 'propose_add_text',
    description: '在指定时间刻度 at 添加可编辑文字，可通过 bubble 设置本地气泡，通过 gradientColor 设置渐变结束色',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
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
    handler(args, ctx) {
      const p = requireProject(ctx)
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
    },
  }),
  defineTool({
    name: 'propose_transcript_edit',
    description: '修改字幕片段的文字内容',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id, text: z.string().min(1).max(500) }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (clip?.kind !== 'text' || !isSubtitle(clip)) throw Error('字幕不存在')
      return assistantPatch(p, '修改字幕', [replace(editText(clip, args.text))])
    },
  }),
  defineTool({
    name: 'propose_hsl_curves',
    description: '为画面片段设置 7 通道 HSL 分色调色或 RGB 5 点曲线',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      hsl: z.array(colorGrade).max(7).optional(),
      curves: z
        .partialRecord(
          z.enum(['master', 'red', 'green', 'blue']),
          z.tuple([unit, unit, unit, unit, unit]),
        )
        .optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
      const base = clip.filter ?? { preset: 'none' as const, brightness: 0, contrast: 1, saturation: 1, temperature: 0, vignette: 0 }
      return assistantPatch(p, '调整 HSL 与 RGB 曲线', [
        replace({ ...clip, filter: { ...base, ...(args.hsl ? { hsl: args.hsl } : {}), ...(args.curves ? { curves: args.curves } : {}) } }),
      ])
    },
  }),
  defineTool({
    name: 'propose_adjustment_layer',
    description: '在时间线顶部添加全局调节图层并可选预设滤镜',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ at: ticks, durationTicks: ticks.positive().optional(), preset: filterPreset.optional() }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const ops = addAdjustmentLayer(p, args.at, args.durationTicks ?? 5 * SECOND)
      const last = ops.at(-1)
      if (args.preset && last?.type === 'insert' && last.clip.kind === 'shape') {
        last.clip.filter = presetFilter(args.preset)
      }
      return assistantPatch(p, '添加全局调节图层', ops)
    },
  }),
  defineTool({
    name: 'propose_mask',
    description: '为画面片段设置几何/钢笔自由蒙版及最多 4 层布尔叠加蒙版(layers: add/subtract/intersect)，并可选局部调色(localGrade)',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id, mask: clipMask, localGrade: z.boolean().optional() }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || clip.kind === 'audio' || clip.kind === 'effect') throw Error('需要画面片段')
      return assistantPatch(p, '设置画面蒙版', [
        replace({ ...clip, mask: args.mask, ...(args.localGrade !== undefined ? { localGrade: args.localGrade } : {}) }),
      ])
    },
  }),
  defineTool({
    name: 'propose_face_beauty',
    description: '为已完成人脸追踪的视频或图片片段调整磨皮(smooth)、提亮(light)、瘦脸(slim)参数',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      smooth: unit,
      light: unit,
      slim: unit,
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'image')) throw Error('人像美颜仅支持视频或图片片段')
      if (!clip.portrait?.points.length) throw Error('该片段尚未运行人脸追踪，请先在属性面板执行人脸追踪')
      return assistantPatch(p, '调整人像美颜参数', [
        replace({ ...clip, portrait: { ...clip.portrait, smooth: args.smooth, light: args.light, slim: args.slim } }),
      ])
    },
  }),
]
