import { z } from 'zod'
import {
  allClips,
  duration,
  hexColor,
  id,
  lanes,
  palette,
  presenterExpression,
  presenterStyle,
  SECOND,
  snapFrame,
  ticks,
  trackKind,
  type TimelineOperation as Op,
} from '@lumia/core-schema'
import {
  assistantPatch,
  autoSelectBestTakes,
  clipsBoundsAt,
  cut,
  drag,
  dropClip,
  generateCutdownVersions,
  insert,
  magneticRemove,
  makeTrack,
  proposeInsertBroll,
  replace,
  rollEdit,
  setClipSpeed,
  setClipUnlinked,
  slipEdit,
  speedRamp,
  uid,
} from '@lumia/editor-core'
import { defineTool, requireProject, type McpToolDef } from './types'

export const timelineTools: McpToolDef[] = [
  defineTool({
    name: 'get_project_summary',
    description: '读取当前工程摘要、画布比例、素材列表与轨道片段',
    scopes: ['editor'],
    readOnly: true,
    requiresProject: true,
    schema: z.strictObject({}),
    handler(_args, ctx) {
      const p = requireProject(ctx)
      const includeText = ctx.runtime.privacy?.()?.shareTranscript === true
      return {
        ...(includeText ? { name: p.name } : {}),
        revision: p.revision,
        canvas: p.canvas,
        fps: p.fps,
        settings: p.settings,
        duration: duration(p.tracks),
        tracks: lanes(p.tracks).map((t) => ({ id: t.id, kind: t.kind, locked: t.locked, hidden: t.hidden, muted: t.muted, count: t.clips.length })),
        assets: p.assets.map(({ id, kind, name, durationTicks, width, height }) => ({
          id, kind, durationTicks, width, height, ...(includeText ? { name } : {}),
        })),
        clips: allClips(p.tracks).map((clip) => {
          if (!includeText && clip.kind === 'text') {
            const { id, kind, trackId, start, end, in: sourceIn, out, transform } = clip
            return { id, kind, trackId, start, end, in: sourceIn, out, transform }
          }
          if (!('filter' in clip) || !clip.filter) return clip
          const filter = { ...clip.filter }
          delete filter.lutPath
          if (!includeText) delete filter.lutName
          return { ...clip, filter }
        }),
      }
    },
  }),
  defineTool({
    name: 'get_clips_bounds',
    description: '计算时间刻度 at 处可见图层的归一化及像素包围框、越界和重叠关系。文字尺寸为估算值，精细排版可配合 preview_frame 核对',
    scopes: ['editor'],
    readOnly: true,
    requiresProject: true,
    schema: z.strictObject({ at: ticks }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      return clipsBoundsAt(p, args.at, { includeText: ctx.runtime.privacy?.()?.shareTranscript === true })
    },
  }),
  defineTool({
    name: 'preview_frame',
    description: '渲染并截取指定时间刻度 at 处的真实合成画面帧（含当前待审核修改），用于视觉自检构图、文字位置、色彩与遮挡',
    scopes: ['editor'],
    readOnly: true,
    privacy: 'frames',
    requiresProject: true,
    schema: z.strictObject({
      at: ticks,
      maxWidth: z.int().min(160).max(1280).default(720),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const prefs = ctx.runtime.privacy?.()
      if (prefs && !prefs.shareFrames) {
        throw Error('已在 AI 隐私设置中关闭画面共享，请先开启「允许发送圈选画面和风格分析关键帧」')
      }
      if (!ctx.runtime.captureFrame) throw Error('当前环境不支持合成预览帧截取')
      if (prefs?.shareTranscript) return ctx.runtime.captureFrame(args.at, p, args.maxWidth)
      // Hide editable text before rendering. The working project can be shared
      // with an in-progress proposal and must keep its original text layers.
      const preview = structuredClone(p)
      for (const track of lanes(preview.tracks)) {
        track.clips = track.clips.filter((clip) => clip.kind !== 'text')
      }
      return ctx.runtime.captureFrame(args.at, preview, args.maxWidth)
    },
  }),
  defineTool({
    name: 'read_transcript',
    description: '读取指定素材的逐字稿',
    scopes: ['editor'],
    readOnly: true,
    privacy: 'transcript',
    requiresProject: true,
    schema: z.strictObject({ assetId: id }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      return p.transcripts.find((t) => t.assetId === args.assetId) ?? null
    },
  }),
  defineTool({
    name: 'get_timeline_selection',
    description: '读取当前选中的片段 ID 与播放头时间刻度(1秒=120000)',
    scopes: ['editor'],
    readOnly: true,
    requiresProject: true,
    schema: z.strictObject({}),
    handler(_args, ctx) {
      const { selected, tick } = ctx.runtime.selection
      return { selected: [...selected], tick }
    },
  }),
  defineTool({
    name: 'propose_add_clip',
    description: '将素材库中的视频、图片或音频素材插入到时间线指定时刻 at，可设置画中画位置/缩放/透明度或强制新轨',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      assetId: id,
      at: ticks,
      durationTicks: ticks.positive().optional(),
      trackId: id.optional(),
      newTrack: z.boolean().optional(),
      x: z.number().min(-2).max(2).optional(),
      y: z.number().min(-2).max(2).optional(),
      scale: z.number().min(0.05).max(4).optional(),
      rotation: z.number().min(-360).max(360).optional(),
      opacity: z.number().min(0).max(1).optional(),
      volume: z.number().min(0).max(2).optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const media = p.assets.find((a) => a.id === args.assetId)
      if (!media) throw Error('素材不存在，请先检查 get_project_summary 中的 assets 列表')
      const spot = args.newTrack ? { boundary: 0 } : args.trackId ? { trackId: args.trackId } : undefined
      const maxDur = media.kind === 'image' ? args.durationTicks : args.durationTicks ? Math.min(args.durationTicks, media.durationTicks) : undefined
      const ops = insert(p, media, args.at, spot, maxDur)
      const last = ops.at(-1)
      if (last?.type === 'insert') {
        if (args.x !== undefined) last.clip.transform.x = args.x
        if (args.y !== undefined) last.clip.transform.y = args.y
        if (args.scale !== undefined) last.clip.transform.scale = args.scale
        if (args.rotation !== undefined) last.clip.transform.rotation = args.rotation
        if (args.opacity !== undefined) last.clip.transform.opacity = args.opacity
        if (args.volume !== undefined) last.clip.transform.volume = args.volume
      }
      return assistantPatch(p, '添加素材 ' + media.name.slice(0, 40), ops)
    },
  }),
  defineTool({
    name: 'propose_move',
    description: '按 start 或 deltaTicks 移动片段，关联片段和开启磁吸的主轨附属片段同步移动。trackId 仅用于所选片段，newTrack 为所选片段的每个来源轨道各建一轨',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipIds: z.array(id).min(1).max(40),
      start: ticks.optional(),
      deltaTicks: z.int().optional(),
      trackId: id.optional(),
      newTrack: z.boolean().optional(),
    }).refine((v) => v.start !== undefined || v.deltaTicks !== undefined || v.trackId !== undefined || v.newTrack, {
      message: '请指定目标起点、偏移量或目标轨道',
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clips = allClips(p.tracks)
      const targets = clips.filter((c) => args.clipIds.includes(c.id))
      if (targets.length !== new Set(args.clipIds).size) throw Error('未找到需要移动的片段')
      const tracks = new Map(lanes(p.tracks).map((lane) => [lane.id, lane]))
      if (targets.some((c) => tracks.get(c.trackId)?.locked)) throw Error('所选片段所在轨道已锁定')
      if (args.trackId) {
        if (args.newTrack) throw Error('请在现有轨道和新建轨道中选择一个目标')
        const target = tracks.get(args.trackId)
        if (!target) throw Error('未找到目标轨道')
        if (target.locked) throw Error('目标轨道已锁定')
        if (targets.some((c) => trackKind(c.kind) !== target.kind)) throw Error('片段与目标轨道类型不匹配')
      }
      const minStart = Math.min(...targets.map((c) => c.start))
      const rawDelta = args.start !== undefined ? snapFrame(args.start, p.fps) - minStart : (args.deltaTicks ?? 0)
      const moved = drag(p, args.clipIds, targets[0], 'move', rawDelta, 0, 0, undefined, undefined, true)
      if (moved.length === 1 && !args.trackId && !args.newTrack) {
        const ops = dropClip(p, moved[0], { trackId: moved[0].trackId })
        return { ...assistantPatch(p, '移动片段', ops), atomic: true }
      }
      // Validate the final arrangement once. An intermediate move can temporarily
      // overlap the next selected clip or remove its destination track.
      const ops: Op[] = []
      const newTracks = new Map<string, string>()
      for (const clip of moved) {
        const selected = args.clipIds.includes(clip.id)
        if (selected && args.newTrack && !newTracks.has(clip.trackId)) {
          const track = makeTrack(clip.kind)
          newTracks.set(clip.trackId, track.id)
          ops.push({ type: 'addTrack', track })
        }
        const destination = selected ? args.trackId ?? newTracks.get(clip.trackId) : undefined
        ops.push(replace({ ...clip, trackId: destination ?? clip.trackId }))
      }
      return { ...assistantPatch(p, '移动片段', ops), atomic: true }
    },
  }),
  defineTool({
    name: 'propose_add_track',
    description: '在时间线上新建一条独立的画面、音频、文字、图形或画面特效空轨',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      kind: z.enum(['video', 'audio', 'text', 'shape', 'effect']),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const track = { ...makeTrack(args.kind), keepEmpty: true }
      return assistantPatch(p, '新建轨道', [{ type: 'addTrack', track }])
    },
  }),
  defineTool({
    name: 'propose_add_shape',
    description: '在指定时间刻度 at 添加矩形/圆形图形或 2D 数字人播报图层（host/cat/robot 或自定义透明图片）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      at: ticks,
      durationTicks: ticks.positive().max(3600000).default(3 * SECOND),
      shape: z.enum(['rectangle', 'ellipse']).default('rectangle'),
      color: palette.optional(),
      hexColor: hexColor.optional(),
      x: z.number().min(-2).max(2).optional(),
      y: z.number().min(-2).max(2).optional(),
      scale: z.number().min(0.05).max(4).optional(),
      opacity: z.number().min(0).max(1).optional(),
      presenter: z.strictObject({
        style: presenterStyle,
        expression: presenterExpression.default('neutral'),
        customAssetId: id.optional(),
      }).optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const ops = insert(p, 'shape', args.at, undefined, args.durationTicks)
      const last = ops.at(-1)
      if (last?.type === 'insert' && last.clip.kind === 'shape') {
        last.clip.shape = args.shape
        if (args.color) last.clip.color = args.color
        if (args.hexColor) last.clip.hexColor = args.hexColor
        if (args.x !== undefined) last.clip.transform.x = args.x
        if (args.y !== undefined) last.clip.transform.y = args.y
        if (args.scale !== undefined) last.clip.transform.scale = args.scale
        if (args.opacity !== undefined) last.clip.transform.opacity = args.opacity
        if (args.presenter) {
          if (args.presenter.customAssetId) {
            const img = p.assets.find((a) => a.id === args.presenter!.customAssetId && a.kind === 'image')
            if (!img) throw Error('自定义数字人形象需要工程中的图片素材')
          }
          last.clip.presenter = {
            style: args.presenter.style,
            expression: args.presenter.expression,
            mouths: '0',
            ...(args.presenter.customAssetId ? { customAssetId: args.presenter.customAssetId } : {}),
          }
        }
      }
      return assistantPatch(p, args.presenter ? '添加 2D 数字人图层' : '添加图形图层', ops)
    },
  }),
  defineTool({
    name: 'propose_bookmark',
    description: '在时间线指定时刻 at 添加带备注和颜色的书签标记',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      at: ticks,
      note: z.string().trim().min(1).max(500),
      color: palette.default('amber'),
      durationTicks: ticks.optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      return assistantPatch(p, '添加书签', [
        {
          type: 'bookmark',
          bookmark: {
            id: uid(),
            at: snapFrame(args.at, p.fps),
            note: args.note,
            color: args.color,
            ...(args.durationTicks ? { duration: args.durationTicks } : {}),
          },
        },
      ])
    },
  }),
  defineTool({
    name: 'propose_cut',
    description: '在时间刻度 at 处分割指定片段',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id, at: ticks }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip) throw Error('片段不存在')
      return assistantPatch(p, '分割片段', cut(clip, args.at, 'split'))
    },
  }),
  defineTool({
    name: 'propose_trim',
    description: '裁掉片段在 at 左侧(left)或右侧(right)的部分',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id, at: ticks, side: z.enum(['left', 'right']) }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip) throw Error('片段不存在')
      return assistantPatch(p, args.side === 'left' ? '裁掉左侧' : '裁掉右侧', cut(clip, args.at, args.side))
    },
  }),
  defineTool({
    name: 'propose_delete',
    description: '删除指定时间线片段',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      return assistantPatch(p, '删除片段', [{ type: 'remove', id: args.clipId }])
    },
  }),
  defineTool({
    name: 'propose_magnetic_delete',
    description: '以主轨磁吸联动方式删除指定片段：自动补齐主轨空隙并联动删除或前移吸附在主轨上的字幕/贴纸/特效/音效（尊重 unlinked 独立标记）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipIds: z.array(id).min(1).max(40) }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const ops = magneticRemove(p, args.clipIds)
      if (!ops.length) throw Error('没有可删除的片段')
      return { ...assistantPatch(p, '主轨磁吸联动删除', ops), atomic: true }
    },
  }),
  defineTool({
    name: 'propose_magnetic_settings',
    description: '开启或关闭主轨磁吸联动(magnetic)、涟漪编辑(ripple)、吸附(snapping)，或将指定附属片段标记为脱离/恢复主轨联动(unlinked)',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      magnetic: z.boolean().optional(),
      ripple: z.boolean().optional(),
      snapping: z.boolean().optional(),
      unlinkClipIds: z.array(id).max(40).optional(),
      relinkClipIds: z.array(id).max(40).optional(),
    }).refine(
      (v) =>
        v.magnetic !== undefined ||
        v.ripple !== undefined ||
        v.snapping !== undefined ||
        Boolean(v.unlinkClipIds?.length) ||
        Boolean(v.relinkClipIds?.length),
      { message: '请至少指定一项模式开关或片段联动状态' },
    ),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clips = allClips(p.tracks)
      const ops: ReturnType<typeof setClipUnlinked>[] = []
      const nextSettings = {
        ...p.settings,
        ...(args.magnetic !== undefined ? { magnetic: args.magnetic } : {}),
        ...(args.ripple !== undefined ? { ripple: args.ripple } : {}),
        ...(args.snapping !== undefined ? { snapping: args.snapping } : {}),
      }
      const settingsChanged =
        nextSettings.magnetic !== p.settings.magnetic ||
        nextSettings.ripple !== p.settings.ripple ||
        nextSettings.snapping !== p.settings.snapping
      for (const cid of args.unlinkClipIds ?? []) {
        const clip = clips.find((c) => c.id === cid)
        if (!clip) throw Error('片段不存在：' + cid)
        ops.push(setClipUnlinked(clip, true))
      }
      for (const cid of args.relinkClipIds ?? []) {
        const clip = clips.find((c) => c.id === cid)
        if (!clip) throw Error('片段不存在：' + cid)
        ops.push(setClipUnlinked(clip, false))
      }
      return assistantPatch(p, '调整主轨磁吸与联动设置', [
        ...(settingsChanged ? [{ type: 'settings' as const, settings: nextSettings }] : []),
        ...ops,
      ])
    },
  }),
  defineTool({
    name: 'propose_speed',
    description: '调整视频或音频片段的播放倍速（0.1-8）或倒放',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      speed: z.number().min(0.1).max(8),
      reversed: z.boolean().optional(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('仅视频或音频支持变速')
      return assistantPatch(p, '调整倍速 ' + args.speed + 'x', setClipSpeed(p, clip, args.speed, args.reversed))
    },
  }),
  defineTool({
    name: 'propose_speed_ramp',
    description: '对音视频按时间顺序设置 2 到 12 个曲线速度点，并同步关联字幕',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id, speeds: z.array(z.number().min(0.1).max(8)).min(2).max(12) }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((item) => item.id === args.clipId)
      if (clip?.kind !== 'video' && clip?.kind !== 'audio') throw Error('请选择音视频片段')
      return { ...assistantPatch(p, '曲线变速', speedRamp(p, clip, args.speeds)), atomic: true }
    },
  }),
  defineTool({
    name: 'propose_slip_roll',
    description: '执行专业滑移编辑(slip)或滚动编辑(roll)',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      mode: z.enum(['slip', 'roll']),
      clipId: id,
      rightClipId: id.optional(),
      deltaTicks: z.int(),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clips = allClips(p.tracks)
      const clip = clips.find((c) => c.id === args.clipId)
      if (!clip) throw Error('片段不存在')
      if (args.mode === 'slip') return assistantPatch(p, '滑移编辑', slipEdit(p, clip, args.deltaTicks))
      const right = clips.find((c) => c.id === args.rightClipId)
      if (!right) throw Error('滚动编辑需要指定相邻右侧片段 ID')
      return assistantPatch(p, '滚动编辑', rollEdit(p, clip, right, args.deltaTicks))
    },
  }),
  defineTool({
    name: 'propose_multi_duration_versions',
    description: '从当前素材一键生成多个时长精剪版本（如 15s / 30s / 60s 独立场景）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ durations: z.array(z.int().min(5).max(300)).min(1).max(5).default([15, 30, 60]) }),
    handler(args, ctx) {
      return generateCutdownVersions(requireProject(ctx), args.durations)
    },
  }),
  defineTool({
    name: 'propose_insert_broll',
    description: '在口播信息密集或专业概念段落自动插入匹配补充画面（B-Roll）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ brollAssetId: id.optional() }),
    handler(args, ctx) {
      return proposeInsertBroll(requireProject(ctx), args.brollAssetId)
    },
  }),
  defineTool({
    name: 'propose_best_take_rough_cut',
    description: '自动筛选废片、识别重复口播并选择最佳拍摄版本进行智能粗剪',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ assetId: id.optional() }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const tr = args.assetId
        ? p.transcripts.find((t) => t.assetId === args.assetId)
        : p.transcripts[0]
      if (!tr) throw Error('请先为口播视频生成逐字稿')
      return autoSelectBestTakes(p, tr).proposal
    },
  }),
]
