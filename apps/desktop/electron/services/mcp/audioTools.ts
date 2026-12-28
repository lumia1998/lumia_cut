import { z } from 'zod'
import { allClips, clipAudioFx, id, SECOND, ticks } from '@lumia/core-schema'
import { assistantPatch, autoCutToBeats, autoDuckBgm, autoMatchSfx, insert, patch, replace } from '@lumia/editor-core'
import { listBuiltinSfx } from '../sfx'
import { defineTool, requireProject, type McpToolDef } from './types'

export const audioTools: McpToolDef[] = [
  defineTool({
    name: 'propose_audio_fade',
    description: '为音视频片段设置音频淡入/淡出时长（tick）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      fadeInTicks: ticks.max(10 * SECOND).default(0),
      fadeOutTicks: ticks.max(10 * SECOND).default(0),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('需要音视频片段')
      return assistantPatch(p, '设置音频淡入淡出', [
        replace({
          ...clip,
          audioFade: { fadeIn: args.fadeInTicks, fadeOut: args.fadeOutTicks },
        }),
      ])
    },
  }),
  defineTool({
    name: 'propose_volume_envelope',
    description: '为音视频片段设置多点音量包络关键帧（at 为相对片段起点的 tick，value 为 0–2 倍增益）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({
      clipId: id,
      volumeKeys: z.array(z.strictObject({ at: ticks, value: z.number().min(0).max(2) })).min(1).max(512)
        .refine((keys) => keys.every((key, i) => !i || key.at > keys[i - 1].at), '音量关键帧必须按时间递增'),
    }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('音量包络仅支持视频或音频片段')
      const span = clip.end - clip.start
      if (args.volumeKeys.some((k) => k.at > span)) throw Error('音量关键帧超出片段时长')
      return assistantPatch(p, '设置音量包络曲线', [replace({ ...clip, volumeKeys: args.volumeKeys })])
    },
  }),
  defineTool({
    name: 'propose_attach_sfx',
    description: '在 at 插入音频，assetId 可传 list_builtin_sfx 返回的内置音效 ID 或工程音频 ID',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ assetId: id, at: ticks }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      if (listBuiltinSfx().some((sound) => sound.id === args.assetId)) {
        return { ...patch(p, '添加内置音效', [{ type: 'builtinSound', soundId: args.assetId, at: args.at, gainDb: -12 }]), actor: 'agent' as const }
      }
      const asset = p.assets.find((a) => a.id === args.assetId)
      if (asset?.kind !== 'audio') throw Error('音频不存在')
      const ops = insert(p, asset, args.at)
      const last = ops.at(-1)
      if (last?.type === 'insert' && last.clip.kind === 'audio') last.clip.sfx = true
      return assistantPatch(p, '添加音效', ops)
    },
  }),
  defineTool({
    name: 'propose_auto_duck',
    description: '根据人声逐字稿或主轨能量自动压低所有独立音轨 BGM 音量（生成音量闪避关键帧）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ duckGain: z.number().min(0.05).max(0.8).default(0.25) }),
    handler(args, ctx) {
      return autoDuckBgm(requireProject(ctx), args.duckGain)
    },
  }),
  defineTool({
    name: 'propose_beat_sync',
    description: '自动检测音乐节拍并将主轨视频按节拍踩点分割',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id.optional() }),
    handler(args, ctx) {
      return autoCutToBeats(requireProject(ctx), args.clipId)
    },
  }),
  defineTool({
    name: 'propose_auto_sfx',
    description: '自动扫描转场、推近关键帧与花字，智能匹配内置 CC0 音效',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({}),
    handler(_args, ctx) {
      return autoMatchSfx(requireProject(ctx))
    },
  }),
  defineTool({
    name: 'propose_audio_fx',
    description: '为音视频片段设置 3 段 EQ、压缩器、限制器、声道填充、降噪、响度统一或变声（预览实时 WebAudio 与导出 FFmpeg 同步生效）',
    scopes: ['editor'],
    requiresProject: true,
    schema: z.strictObject({ clipId: id, audioFx: clipAudioFx }),
    handler(args, ctx) {
      const p = requireProject(ctx)
      const clip = allClips(p.tracks).find((c) => c.id === args.clipId)
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) throw Error('需要音视频片段')
      return assistantPatch(p, '调整专业音频效果', [replace({ ...clip, audioFx: { ...clip.audioFx, ...args.audioFx } })])
    },
  }),
]
