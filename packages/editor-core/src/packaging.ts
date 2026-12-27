import {
  duration as sceneDuration, frame, isSubtitle, lanes, SECOND, snapFrame, type Project, type StickerHint,
  type TimelineOperation, type PictureClip, type TextClip, type VideoEffectType,
} from '@lumia/core-schema'
import { apply, insert, patch, replace } from './index'
import { sourceTick, timelineTick } from './motion'
import { timedCaption } from './assistant'
import { insertEffect } from './visual'

type Cue = StickerHint['cue']
const reactions: Record<Cue, { pattern: RegExp; icon: string; subject: string; sound: string; fx: VideoEffectType }> = {
  laugh: { pattern: /哈哈|笑|搞笑|欢乐|好玩|lol/i, icon: '😂', subject: '笑出眼泪的小脸', sound: 'pop-bubble', fx: 'shake' },
  alert: { pattern: /小心|避坑|注意|警告|千万|危险|错误/, icon: '⚠️', subject: '可爱的三角警告牌', sound: 'boom-impact', fx: 'impact' },
  party: { pattern: /成功|恭喜|完成|庆祝|满分|第一名/, icon: '🎉', subject: '彩带礼炮', sound: 'pop-bubble', fx: 'sparkle' },
  question: { pattern: /[？?]|为什么|怎么|难道/, icon: '🤔', subject: '歪头思考的小猫', sound: 'pop-bubble', fx: 'radial' },
  heart: { pattern: /可爱|喜欢|好看|爱|治愈|心动|浪漫/, icon: '💗', subject: '甜粉色爱心和蝴蝶结', sound: 'ding-chime', fx: 'bloom' },
  travel: { pattern: /旅行|出发|路上|海边|风景|打卡/, icon: '✈️', subject: '手绘纸飞机', sound: 'whoosh-fast', fx: 'leak' },
  tip: { pattern: /重点|技巧|记住|秘诀|关键|步骤|方法|\d+%/, icon: '💡', subject: '闪光的小灯泡', sound: 'ding-chime', fx: 'bloom' },
  wow: { pattern: /[！!]|居然|竟然|惊|哇|厉害|精彩/, icon: '😮', subject: '惊讶的圆脸表情', sound: 'whoosh-fast', fx: 'prism' },
}

interface Moment {
  at: number
  end: number
  cue: Cue
  score: number
  picture?: PictureClip
  subtitle?: TextClip
  subject?: string
}

export function decorationMoments(p: Project, ids: string[], limit: number) {
  const selected = new Set(ids)
  const visible = lanes(p.tracks).filter((track) => !track.hidden)
  const all = visible.flatMap((track) => track.clips)
  const editable = new Set(visible.filter((t) => !t.locked).map((t) => t.id))
  const pictures = all.filter((c): c is PictureClip => c.kind === 'video' || c.kind === 'image')
  const scope = all.filter((c) => selected.has(c.id))
  if (ids.length && !scope.length) throw Error('请先显示选中片段的轨道')
  const candidates: Moment[] = []
  function add(at: number, end: number, text: string, rank: number, subtitle?: TextClip) {
    if (scope.length) {
      const inside = scope.filter((clip) => clip.start < end && clip.end > at)
      if (!inside.length) return
      at = Math.max(at, Math.min(...inside.map((clip) => clip.start)))
      end = Math.min(end, Math.max(...inside.filter((clip) => clip.start <= at).map((clip) => clip.end)))
    }
    const picture = pictures.find((clip) => at >= clip.start && at < clip.end)
    const match = (Object.keys(reactions) as Cue[]).find((key) => reactions[key].pattern.test(text))
    const cue = match ?? (candidates.length % 2 ? 'wow' : 'tip')
    const finish = Math.min(end, picture?.end ?? end, at + 1.6 * SECOND)
    if (finish - at < Math.max(frame(p.fps), .32 * SECOND)) return
    candidates.push({ at, end: finish, cue, picture, score: rank + (match ? 5 : 0), subtitle })
  }
  const captions = all.filter((clip): clip is TextClip => clip.kind === 'text' && isSubtitle(clip))
  for (const clip of captions)
    add(clip.start, clip.end, clip.text, 5, editable.has(clip.trackId) ? clip : undefined)
  for (const mark of p.bookmarks) add(mark.at, mark.at + SECOND, mark.note, 8)
  for (const clip of pictures) {
    const transcript = p.transcripts.find((t) => t.assetId === clip.assetId)
    for (const segment of transcript?.segments ?? []) {
      if (segment.end <= clip.in || segment.start >= clip.out) continue
      const a = timelineTick(clip, segment.start)
      const b = timelineTick(clip, segment.end)
      add(snapFrame(Math.min(a, b), p.fps), Math.max(a, b), segment.text, 3)
    }
    add(clip.start, clip.end, '', 1)
    const asset = p.assets.find((a) => a.id === clip.assetId)
    if (!asset?.waveform?.length) continue
    const peaks = asset.waveform
    for (let i = 1; i < peaks.length - 1; i++) {
      if (peaks[i] <= .25 || peaks[i] <= peaks[i-1] || peaks[i] < peaks[i+1]) continue
      const time = Math.round(i * asset.durationTicks / peaks.length)
      if (time >= clip.in && time < clip.out)
        add(snapFrame(timelineTick(clip, time), p.fps), clip.end, '', 1 + peaks[i] * 2)
    }
  }
  const chosen: Moment[] = []
  for (const point of candidates.sort((a,b) => b.score - a.score || a.at - b.at)) {
    if (!chosen.some((entry) => Math.abs(entry.at - point.at) < 2 * SECOND)) chosen.push(point)
    if (chosen.length >= limit) break
  }
  if (!chosen.length) throw Error('请添加视频、图片或字幕，或取消当前选区')
  return chosen.sort((a,b) => a.at - b.at)
}

export function stickerFrames(moments: Moment[]) {
  return moments.flatMap(({ picture, at, end }, index) => picture ? [{
    index, assetId: picture.assetId, at: sourceTick(picture, Math.round((at + end) / 2)),
  }] : [])
}

export function planDecorations(p: Project, moments: Moment[], options: {
  source: 'emoji' | 'asset' | 'magpie'
  model?: string
  assetId?: string
  sound: boolean
  light: boolean
  words: boolean
}) {
  const ops: TimelineOperation[] = []
  const pending: TimelineOperation[] = []
  let scene = p
  const step = frame(p.fps)
  function stage(edits: TimelineOperation[]) {
    scene = apply(scene, patch(scene, '预排包装', edits))
    ops.push(...edits)
  }
  const total = sceneDuration(p.tracks)
  for (const [index, moment] of moments.entries()) {
    const reaction = reactions[moment.cue]
    const { at, end, subtitle } = moment
    const duration = Math.max(step, Math.floor((end - at) / step) * step)
    const x = index % 2 ? -.29 : .29
    const y = -.22
    if (options.words && subtitle) stage([replace(timedCaption(subtitle, 'active', '#ffbd33'))])
    if (options.light && moment.picture) {
      const edits = insertEffect(scene, reaction.fx, at, duration)
      const last = edits.at(-1)
      if (last?.type === 'insert' && last.clip.kind === 'effect') {
        last.clip.fx.intensity = .48
        last.clip.fx.fade = Math.min(24000, Math.floor(duration / 3))
      }
      stage(edits)
    }
    if (options.source === 'magpie') {
      if (!options.model) throw Error('请选择 Magpie 绘图模型')
      pending.push({ type: 'generateSticker', provider: 'magpie', at, model: options.model, transparent: true,
        prompt: '原创彩色手绘贴纸，粗白描边，居中单个图案，透明背景，无文字。图案为' + (moment.subject || reaction.subject),
        placement: { x, y, scale: .2, duration } })
    } else {
      const image = p.assets.find((a) => a.id === options.assetId && a.kind === 'image')
      if (options.source === 'asset' && !image) throw Error('请选择素材库中的贴纸图片')
      const edits = insert(scene, options.source === 'asset' && image ? image : 'text', at, { boundary: 0 }, duration)
      const last = edits.at(-1)
      if (last?.type !== 'insert') throw Error('无法插入贴纸')
      const clip = last.clip
      clip.transform.x = x
      clip.transform.y = y
      if (clip.kind === 'text') {
        clip.text = reaction.icon
        clip.fontSize = 146
        clip.bold = false
        clip.effect = { template: 'pop', version: 1, seed: 1, enter: 30000, exit: 18000 }
      } else if (clip.kind === 'image') {
        clip.transform.scale = .2
        clip.transitionIn = { type: 'zoom', durationTicks: 28000 }
        clip.transitionOut = { type: 'crossfade', durationTicks: 16000 }
      }
      stage(edits)
    }
    if (options.sound && at + SECOND <= total)
      pending.push({ type: 'builtinSound', soundId: reaction.sound, at, gainDb: -14 })
  }
  return { ...patch(p, '智能包装', [...ops, ...pending]), projectId: p.id, actor: 'agent' as const, atomic: true,
    summary: `智能包装 · ${moments.length} 处${options.source === 'magpie' ? '，确认后生成 ' + moments.length + ' 张图片' : ''}` }
}
