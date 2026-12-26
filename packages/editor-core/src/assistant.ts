import {
  allClips,
  approvedFont,
  duration,
  presetFilter,
  frame,
  initialTransform,
  SECOND,
  snapFrame,
  transitionCatalog,
  type Bookmark,
  type Clip,
  type FilterPreset,
  type MediaAsset,
  type PatchProposal,
  type Project,
  type Scene,
  type TimelineOperation as Op,
  type Transcript,
  type TransitionType,
} from '@lumia/core-schema'
import { apply, cut, insert, makeTrack, patch, remove, replace, setClipSpeed, uid } from './index'
import { sourceTick, timelineTick, transformAt, updateTransform } from './motion'
import { followMedia } from './retime'

export function assistantPatch(p: Project, intent: string, ops: Op[]): PatchProposal {
  if (!ops.length) throw Error('当前选区无法执行这个操作')
  const change: PatchProposal = { ...patch(p, intent, ops), actor: 'agent', projectId: p.id }
  apply(p, change)
  return change
}
export function parseCommand(p: Project, selected: string[], tick: number, text: string) {
  const normalized = text.replace(/[。，！？、：\s]/g, '').replaceAll('两', '二')
  if (/风格|配方|总纲|凭证|按照|模仿|批量|然后|同时|不要|别给|怎么|如何|能否/.test(normalized)) return
  const actions = [/转场/, /滤镜/, /放大|缩小/, /静音|音量/, /变速|倍速|倒放/, /分割|切开/, /删除|剪掉|裁掉|删掉/, /文字|字幕/]
  if (actions.filter((pattern) => pattern.test(normalized)).length > 1) return
  const items = allClips(p.tracks)
  const target =
    items.find((c) => c.id === selected[0]) ??
    p.tracks.main.clips.find((c) => tick >= c.start && tick < c.end)
  if (/书签|打[个]?标记/.test(normalized))
    return assistantPatch(p, '添加书签', [
      { type: 'bookmark', bookmark: { id: uid(), at: tick, note: text.slice(0, 200), color: 'amber' } },
    ])
  if (/^(插入|添加)(文字|标题)/.test(normalized)) {
    const ops = insert(p, 'text', tick)
    const last = ops.at(-1)
    if (last?.type === 'insert' && last.clip.kind === 'text')
      last.clip.text = text.replace(/^(插入|添加)(文字|标题)[：: ]*/, '').slice(0, 500)
    return assistantPatch(p, '添加文字', ops)
  }
  if (!/删除|删掉|删去|去掉|剪掉|裁掉|分割|切开|静音|放大|缩小|音量|倍速|变速|倒放|转场|滤镜/.test(normalized))
    return
  if (!target) throw Error('请先选中片段')
  const number = normalized.match(/([0-9.]+|[一二三四五六七八九十]+)(秒|%|倍)/)
  const digits = '零一二三四五六七八九十'
  const n = number ? Number(number[1]) || digits.indexOf(number[1]) : 0
  if (/分割|切开/.test(normalized)) return assistantPatch(p, '分割片段', cut(target, tick, 'split'))
  if (/倍速|变速|倒放/.test(normalized) && (target.kind === 'video' || target.kind === 'audio')) {
    const reversed = normalized.includes('倒放') ? !normalized.includes('取消') : target.reversed
    const nextSpeed = n > 0 && number?.[2] === '倍' ? n : target.speed ?? 1
    return assistantPatch(p, '调整速度', setClipSpeed(p, target, nextSpeed, reversed))
  }
  if (/转场/.test(normalized) && target.kind !== 'audio') {
    const type: TransitionType = normalized.includes('闪白')
      ? 'fade-white'
      : normalized.includes('黑')
        ? 'fade-black'
        : normalized.includes('故障')
          ? 'glitch'
          : normalized.includes('缩放')
            ? 'zoom'
            : normalized.includes('推拉') || normalized.includes('滑')
              ? 'slide-left'
              : 'crossfade'
    return assistantPatch(p, '添加转场', [
      replace({
        ...target,
        transitionIn: { type, durationTicks: transitionCatalog[type].defaultDuration },
      }),
    ])
  }
  if (/滤镜/.test(normalized) && target.kind !== 'audio') {
    const preset: FilterPreset = normalized.includes('黑白')
      ? 'bw'
      : normalized.includes('复古') || normalized.includes('胶片')
        ? 'vintage'
        : normalized.includes('电影')
          ? 'cinematic'
          : normalized.includes('暖')
            ? 'warm'
            : normalized.includes('冷') || normalized.includes('科技')
              ? 'cool'
              : normalized.includes('赛博')
                ? 'cyber'
                : normalized.includes('原色') || normalized.includes('取消')
                  ? 'none'
                  : 'vivid'
    return assistantPatch(p, '应用滤镜', [
      replace({
        ...target,
        filter: presetFilter(preset),
      }),
    ])
  }
  if (/静音|音量|放大|缩小/.test(normalized)) {
    const transform = { ...transformAt(target, tick) }
    if (normalized.includes('静音')) transform.volume = normalized.includes('取消') ? 1 : 0
    else if (normalized.includes('音量')) transform.volume = n / 100
    else
      transform.scale =
        number?.[2] === '%' ? n / 100 : transform.scale * (normalized.includes('缩小') ? 1 / (n || 2) : n || 2)
    const next = /静音|音量/.test(normalized)
      ? { ...target, transform: { ...target.transform, volume: transform.volume } }
      : updateTransform(target, tick, transform)
    return assistantPatch(p, '修改片段属性', [replace(next)])
  }
  if (number?.[2] === '秒' && n > 0) {
    const amount = snapFrame(n * SECOND, p.fps)
    const head = /前面|开头|前[0-9一二三四五六七八九十]/.test(normalized)
    return assistantPatch(
      p,
      '裁掉' + (head ? '开头' : '末尾') + n + '秒',
      cut(target, head ? target.start + amount : target.end - amount, head ? 'left' : 'right'),
    )
  }
  if (!/^(把)?(删除|删掉)(当前|选中|所选)?(的)?片段$|^(把)?(当前|选中|所选)(的)?片段(删除|删掉)$/.test(normalized))
    return
  return assistantPatch(p, '删除片段', remove(p, selected.length ? selected : [target.id]))
}

export function proposalGroups(change: PatchProposal) {
  if (change.atomic || change.operations.some((op) => op.type === 'remove') && change.operations.length > 1)
    return [change.operations]
  const groups: Op[][] = []
  const pending: Op[] = []
  for (const op of change.operations) {
    if (op.type === 'addTrack') pending.push(op)
    else groups.push([...pending.splice(0), op])
  }
  if (pending.length) groups.push(pending)
  if (
    change.intent === '分割片段' ||
    (change.operations.some((op) => op.type === 'remove') &&
      change.operations.some((op) => op.type === 'replace'))
  )
    return [change.operations]
  return groups
}
export function captions(
  p: Project,
  t: Transcript,
  selected: string[],
  options?: { karaoke?: boolean; highlightColor?: string },
) {
  const source = allClips(p.tracks).filter((c) => 'assetId' in c && c.assetId === t.assetId)
  const chosen = source.filter((clip) => selected.includes(clip.id))
  const focus = chosen[0] ?? source[0]
  const ranges = focus ? (chosen.length ? chosen : source.filter((clip) => clip.trackId === focus.trackId)) : [undefined]
  const lane = makeTrack('text')
  const ops: Op[] = [{ type: 'addTrack', track: lane }]
  let last = 0
  for (const media of ranges.sort((left, right) => (left?.start ?? 0) - (right?.start ?? 0))) {
    const map = (at: number) => snapFrame(media ? timelineTick(media, at) : at, p.fps)
    const reverse = media && 'reversed' in media && media.reversed
    const parts = [...t.segments.entries()]
    if (reverse) parts.reverse()
    for (const [i, segment] of parts) {
    if (media && (segment.end <= media.in || segment.start >= media.out)) continue
    const start = Math.max(last, media?.start ?? 0, map(reverse ? segment.end : segment.start))
    const end = Math.min(media?.end ?? Infinity, map(reverse ? segment.start : segment.end))
    if (end - start < frame(p.fps)) continue
    const relWords = segment.words
      .map((w) => ({
        start: Math.max(0, map(reverse ? w.end : w.start) - start),
        end: Math.min(end - start, map(reverse ? w.start : w.end) - start),
        text: w.text.slice(0, 80),
      }))
      .filter((w) => w.end > w.start && w.text.length > 0)
      .sort((left, right) => left.start - right.start)
    if (segment.words.length && !relWords.length) continue
    const line = relWords.length && relWords.length < segment.words.length
      ? relWords.map((word) => word.text).join(t.language === 'en' ? ' ' : '') : segment.text
    const karaoke =
      options?.karaoke || relWords.length > 0
        ? {
            enabled: Boolean(options?.karaoke),
            highlightColor: options?.highlightColor ?? '#FFE600',
            words: relWords.length ? relWords : buildProportionalKaraokeWords(segment.text.slice(0, 500), end - start),
          }
        : undefined
    ops.push({
      type: 'insert',
      clip: {
        id: uid(),
        kind: 'text',
        version: 1,
        caption: { assetId: t.assetId, segment: i },
        ...(karaoke ? { karaoke } : {}),
        trackId: lane.id,
        start,
        end,
        in: 0,
        out: end - start,
        transform: { ...initialTransform, y: 0.35 },
        text: line.slice(0, 500),
        color: 'white',
        bold: true,
        fontSize: 60,
        align: 'center',
      },
    })
    last = end
    }
  }
  if (ops.length === 1) throw Error('所选区间没有字幕')
  return ops
}

export function buildProportionalKaraokeWords(text: string, durationTicks: number) {
  const tokens = text
    .trim()
    .split(/(\s+)/)
    .flatMap((part) => (/^\s+$/.test(part) ? [part] : /[a-zA-Z0-9]{2,}/.test(part) ? [part] : Array.from(part)))
    .filter((tok) => tok.length > 0)
    .slice(0, 150)
  if (!tokens.length || durationTicks <= 0) return []
  const totalWeight = tokens.reduce((s, tok) => s + Math.max(1, tok.trim().length), 0)
  let acc = 0
  return tokens.map((tok, i) => {
    const start = Math.round((acc / totalWeight) * durationTicks)
    acc += Math.max(1, tok.trim().length)
    const end = i === tokens.length - 1 ? durationTicks : Math.max(start + 1, Math.round((acc / totalWeight) * durationTicks))
    return { start, end, text: tok }
  })
}

export function buildRoughCutProposal(
  p: Project,
  transcript: Transcript,
  removeIndices: number[],
  selected: string[],
  summary = 'AI 口播智能粗剪',
): PatchProposal {
  const dropSet = new Set(removeIndices)
  const kept = transcript.segments.filter((_, idx) => !dropSet.has(idx))
  if (kept.length === transcript.segments.length) throw Error('没有检测到需要剔除的口误或废话片段')
  if (!kept.length) throw Error('全部片段均被标记删除，请手动微调')
  const synthetic: Transcript = { ...transcript, segments: kept }
  const proposal = removeSilenceGaps(p, synthetic, selected, {
    minGapTicks: Math.round(0.25 * SECOND),
    paddingTicks: Math.round(0.08 * SECOND),
  })
  return { ...proposal, intent: summary, summary }
}

export function removeSilenceGaps(
  p: Project,
  transcript: Transcript,
  selected: string[],
  options?: { minGapTicks?: number; paddingTicks?: number },
): PatchProposal {
  const minGap = options?.minGapTicks ?? Math.round(0.65 * SECOND)
  const pad = options?.paddingTicks ?? Math.round(0.1 * SECOND)
  const step = frame(p.fps)
  const candidates = allClips(p.tracks).filter(
    (c): c is Extract<Clip, { kind: 'video' | 'audio' }> =>
      (c.kind === 'video' || c.kind === 'audio') && c.assetId === transcript.assetId,
  )
  const target = candidates.find((c) => selected.includes(c.id)) ?? candidates[0]
  if (!target) throw Error('时间线上未找到对应音视频片段')
  const speed = target.speed ?? 1

  // Collect speech intervals from word-level timestamps when available, otherwise segment-level
  const rawSpans: [number, number][] = []
  for (const seg of transcript.segments) {
    if (seg.words.length) {
      for (const w of seg.words) {
        if (w.end > target.in && w.start < target.out) {
          rawSpans.push([Math.max(target.in, w.start - pad), Math.min(target.out, w.end + pad)])
        }
      }
    } else if (seg.end > target.in && seg.start < target.out) {
      rawSpans.push([Math.max(target.in, seg.start - pad), Math.min(target.out, seg.end + pad)])
    }
  }
  if (!rawSpans.length) throw Error('该片段区间内没有可保留的语音内容')
  rawSpans.sort((a, b) => a[0] - b[0])

  // Merge spans whose silent gap is smaller than minGap
  const merged: [number, number][] = []
  for (const [s, e] of rawSpans) {
    const prev = merged.at(-1)
    if (prev && s - prev[1] < minGap) prev[1] = Math.max(prev[1], e)
    else merged.push([s, e])
  }

  const keptTotal = merged.reduce((sum, [s, e]) => sum + (e - s), 0)
  const removedTotal = target.out - target.in - keptTotal
  if (removedTotal < minGap) throw Error('未检测到超过 0.65 秒的静音/气口停顿')

  const ops: Op[] = [{ type: 'remove', id: target.id }]
  let cursor = target.start
  if (target.reversed) merged.reverse()
  for (const [segIn, segOut] of merged) {
    const begin = Math.max(target.in, snapFrame(segIn, p.fps))
    const finish = Math.min(target.out, snapFrame(segOut, p.fps))
    const srcSpan = finish - begin
    const tlSpan = speed === 1 ? srcSpan : Math.max(step, snapFrame(srcSpan / speed, p.fps))
    if (srcSpan < step) continue
    ops.push({
      type: 'insert',
      clip: {
        ...target,
        id: uid(),
        start: cursor,
        end: cursor + tlSpan,
        in: begin,
        out: finish,
      },
    })
    cursor += tlSpan
  }

  const delta = target.end - cursor
  if (cursor === target.start) throw Error('保留区间过短')
  const parts = ops.flatMap((op) => op.type === 'insert' && (op.clip.kind === 'video' || op.clip.kind === 'audio') ? [op.clip] : [])
  ops.push(...followMedia(p, target, parts, true))
  const savedSec = (delta / SECOND).toFixed(1)
  return assistantPatch(p, `一键去气口（精简 ${savedSec}s 静音）`, ops)
}

export function detectBeatBookmarks(
  p: Project,
  clip: Extract<Clip, { kind: 'video' | 'audio' }>,
  asset: MediaAsset,
  options?: { sensitivity?: number; minSpacingTicks?: number },
): Bookmark[] {
  const peaks = asset.waveform
  if (!peaks || peaks.length < 8) throw Error('该素材缺少音频波形数据，无法自动卡点')
  const sensitivity = options?.sensitivity ?? 1.35
  const minSpacing = options?.minSpacingTicks ?? Math.round(0.45 * SECOND)
  const totalBins = peaks.length
  const startBin = Math.max(0, Math.floor((clip.in / Math.max(1, asset.durationTicks)) * totalBins))
  const endBin = Math.min(totalBins - 1, Math.ceil((clip.out / Math.max(1, asset.durationTicks)) * totalBins))
  if (endBin - startBin < 4) throw Error('音频片段太短，无法检测节拍')

  // Compute spectral/energy positive onset flux on waveform envelope
  const onset: number[] = []
  for (let i = startBin; i <= endBin; i++) {
    const prev = i > 0 ? peaks[i - 1] : 0
    onset.push(Math.max(0, peaks[i] - prev * 0.82))
  }
  const avg = onset.reduce((a, b) => a + b, 0) / onset.length
  const variance = onset.reduce((a, b) => a + (b - avg) ** 2, 0) / onset.length
  const threshold = Math.max(0.06, avg + Math.sqrt(variance) * (sensitivity - 0.5))

  const marks: Bookmark[] = []
  let lastTick = -Infinity
  for (let k = 1; k < onset.length - 1; k++) {
    const val = onset[k]
    if (val < threshold || val < onset[k - 1] || val < onset[k + 1]) continue
    const binIndex = startBin + k
    const sourceTickPos = (binIndex / totalBins) * asset.durationTicks
    if (sourceTickPos < clip.in || sourceTickPos >= clip.out) continue
    const at = snapFrame(timelineTick(clip, sourceTickPos), p.fps)
    if (at - lastTick < minSpacing) continue
    lastTick = at
    marks.push({
      id: uid(),
      at,
      color: 'amber',
      note: `节拍卡点 #${marks.length + 1}`,
    })
    if (marks.length >= 64) break
  }
  if (!marks.length) throw Error('未检测到明显鼓点/重音，可尝试手动按 M 打书签卡点')
  return marks
}

function parseSrtTimestamp(raw: string): number {
  const m = raw.trim().match(/^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/)
  if (!m) return 0
  const ms = Number(m[4].padEnd(3, '0'))
  return Math.round((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000) * SECOND)
}

export function parseSubtitleFile(content: string): { start: number; end: number; text: string }[] {
  const clean = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  // Check for SRT format
  if (clean.includes('-->')) {
    const blocks = clean.split(/\n{2,}/)
    const out: { start: number; end: number; text: string }[] = []
    for (const block of blocks) {
      const lines = block
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      const timeLineIdx = lines.findIndex((l) => l.includes('-->'))
      if (timeLineIdx < 0) continue
      const [sRaw, eRaw] = lines[timeLineIdx].split('-->')
      const start = parseSrtTimestamp(sRaw)
      const end = parseSrtTimestamp(eRaw.trim().split(/\s+/)[0])
      const text = lines
        .slice(timeLineIdx + 1)
        .join('\n')
        .replace(/<[^>]+>/g, '')
        .trim()
      if (text && end > start) out.push({ start, end, text })
    }
    if (out.length) return out
  }
  // Check for LRC format: [mm:ss.xx] lyrics
  const lrcItems: { start: number; text: string }[] = []
  for (const line of clean.split('\n')) {
    const matches = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)]
    if (!matches.length) continue
    const text = line.replace(/\[[^\]]+\]/g, '').trim()
    if (!text) continue
    for (const m of matches) {
      const frac = m[3] ? Number(m[3].padEnd(3, '0')) / 1000 : 0
      const start = Math.round((Number(m[1]) * 60 + Number(m[2]) + frac) * SECOND)
      lrcItems.push({ start, text })
    }
  }
  lrcItems.sort((a, b) => a.start - b.start)
  return lrcItems.map((item, i) => ({
    start: item.start,
    end: lrcItems[i + 1] ? Math.max(item.start + Math.round(0.3 * SECOND), lrcItems[i + 1].start) : item.start + 3 * SECOND,
    text: item.text,
  }))
}

export function importSubtitlesOps(
  p: Project,
  entries: { start: number; end: number; text: string }[],
  style?: { y?: number; fontSize?: number; hexColor?: string; strokeWidth?: number; strokeColor?: string },
): Op[] {
  if (!entries.length) throw Error('字幕文件为空或格式无法识别（支持 SRT / LRC）')
  const lane = makeTrack('text')
  const ops: Op[] = [{ type: 'addTrack', track: lane }]
  const step = frame(p.fps)
  let last = 0
  for (const entry of entries) {
    const start = Math.max(last, snapFrame(entry.start, p.fps))
    const end = snapFrame(entry.end, p.fps)
    if (end - start < step) continue
    ops.push({
      type: 'insert',
      clip: {
        id: uid(),
        kind: 'text',
        version: 1,
        trackId: lane.id,
        start,
        end,
        in: 0,
        out: end - start,
        transform: { ...initialTransform, y: style?.y ?? 0.35 },
        text: entry.text.slice(0, 500),
        color: 'white',
        hexColor: style?.hexColor,
        strokeWidth: style?.strokeWidth,
        strokeColor: style?.strokeColor,
        bold: true,
        fontSize: style?.fontSize ?? 56,
        align: 'center',
      },
    })
    last = end
  }
  if (ops.length === 1) throw Error('未能解析出有效时间范围内的字幕')
  return ops
}

export function splitShortCaptions(p: Project, maxChars = 14): Op[] {
  const step = frame(p.fps)
  const ops: Op[] = []
  const textClips = allClips(p.tracks).filter((c): c is Extract<Clip, { kind: 'text' }> => c.kind === 'text')
  for (const c of textClips) {
    const raw = c.text.trim()
    if (raw.length <= maxChars) continue
    // Split on punctuation first, then chunk long pieces cleanly
    const pieces = raw
      .split(/(?<=[，。！？；,.!?;])\s*|\n+/)
      .map((s) => s.trim())
      .filter(Boolean)
    const chunks: string[] = []
    for (const piece of pieces) {
      if (piece.length <= maxChars) {
        chunks.push(piece)
      } else {
        for (let i = 0; i < piece.length; i += maxChars) {
          chunks.push(piece.slice(i, i + maxChars))
        }
      }
    }
    if (chunks.length <= 1) continue
    const totalChars = chunks.reduce((s, t) => s + t.length, 0)
    const totalTicks = c.end - c.start
    if (totalTicks < step * chunks.length) continue
    ops.push({ type: 'remove', id: c.id })
    let cursor = c.start
    for (let i = 0; i < chunks.length; i++) {
      const nextEnd =
        i === chunks.length - 1
          ? c.end
          : Math.min(c.end - step * (chunks.length - 1 - i), cursor + Math.max(step, snapFrame((totalTicks * chunks[i].length) / totalChars, p.fps)))
      ops.push({
        type: 'insert',
        clip: {
          ...c,
          id: uid(),
          text: chunks[i],
          start: cursor,
          end: nextEnd,
          in: 0,
          out: nextEnd - cursor,
          keyframes: undefined,
        },
      })
      cursor = nextEnd
    }
  }
  if (!ops.length) throw Error(`当前没有超过 ${maxChars} 字的长字幕需要拆分`)
  return ops
}

export function splitClipAtSourceTicks(
  p: Project,
  clip: Extract<Clip, { kind: 'video' }>,
  sourceCutTicks: number[],
): Op[] {
  const step = frame(p.fps)
  const valid = [...new Set(sourceCutTicks)]
    .filter((t) => t > clip.in + Math.round(0.35 * SECOND) && t < clip.out - Math.round(0.35 * SECOND))
    .sort((a, b) => a - b)
  if (!valid.length) throw Error('当前片段范围内未检测到明显的镜头切点')
  let tail: Clip = clip
  const pieces: Clip[] = []
  if (clip.reversed) valid.reverse()
  for (const source of valid) {
    const at = snapFrame(timelineTick(clip, source), p.fps)
    if (at < tail.start + step || at > tail.end - step) continue
    const [left, right] = cut(tail, at, 'split')
    if (left.type !== 'replace' || right.type !== 'insert') continue
    pieces.push(left.clip)
    tail = right.clip
  }
  if (!pieces.length) throw Error('切点间隔短于一帧')
  return [replace(pieces[0]), ...[...pieces.slice(1), tail].map((part): Op => ({ type: 'insert', clip: part }))]
}
function formatTime(tick: number, ass: boolean) {
  const unit = ass ? 100 : 1000
  const total = Math.round((tick * unit) / SECOND)
  const sec = Math.floor(total / unit)
  const two = (n: number) => String(n).padStart(2, '0')
  const hour = Math.floor(sec / 3600)
  return (
    (ass ? hour : two(hour)) +
    ':' +
    two(Math.floor(sec / 60) % 60) +
    ':' +
    two(sec % 60) +
    (ass ? '.' : ',') +
    String(total % unit).padStart(ass ? 2 : 3, '0')
  )
}
export function subtitleFile(p: Project, assetId: string, format: 'srt' | 'ass', font: string) {
  const transcript = p.transcripts.find((t) => t.assetId === assetId)
  if (!transcript) throw Error('逐字稿不存在')
  const edited = allClips(p.tracks)
    .filter((c): c is Extract<Clip, { kind: 'text' }> => c.kind === 'text' && c.caption?.assetId === assetId)
    .sort((a, b) => a.start - b.start)
  const lines = edited.length ? edited : transcript.segments
  if (format === 'srt')
    return lines
      .map((s, i) => [String(i + 1), formatTime(s.start, false) + ' --> ' + formatTime(s.end, false), s.text.trim(), ''].join('\r\n'))
      .join('\r\n')
  const rawDefaultFont = edited[0]?.fontFamily ?? font
  const defaultFont = approvedFont.safeParse(rawDefaultFont).success ? rawDefaultFont : 'OPPO Sans'
  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    'PlayResX: ' + p.canvas.width,
    'PlayResY: ' + p.canvas.height,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,' +
      defaultFont +
      ',60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,2,20,20,110,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  return [
    ...header,
    ...lines.map((s) => {
      const safeFn =
        'fontFamily' in s && s.fontFamily && approvedFont.safeParse(s.fontFamily).success
          ? s.fontFamily
          : undefined
      const style = 'fontSize' in s ? '{\\fs' + s.fontSize + '\\b' + Number(s.bold) + (safeFn ? '\\fn' + safeFn : '') + '}' : ''
      const text =
        'karaoke' in s && s.karaoke?.enabled && s.karaoke.words.length
          ? s.karaoke.words
              .map((w) => {
                const cs = Math.max(1, Math.round(((w.end - w.start) * 100) / SECOND))
                return `{\\kf${cs}}${w.text.replace(/[{}]/g, '').replaceAll('\\', '＼')}`
              })
              .join('')
          : s.text.replace(/[{}]/g, '').replaceAll('\\', '＼').replace(/\r?\n/g, '\\N')
      return 'Dialogue: 0,' + formatTime(s.start, true) + ',' + formatTime(s.end, true) + ',Default,,0,0,0,,' + style + text
    }),
  ].join('\r\n')
}

export function autoDuckBgm(p: Project, duckGain = 0.25, rampMs = 200): PatchProposal {
  const bgmClips = p.tracks.audio.flatMap((lane) => (lane.locked ? [] : lane.clips))
  if (!bgmClips.length) throw Error('请先在独立音轨添加背景音乐（BGM）')
  const voiceWindows: [number, number][] = []
  for (const clip of p.tracks.main.clips) {
    if (clip.kind !== 'video') continue
    const record = p.transcripts.find((t) => t.assetId === clip.assetId)
    if (record?.segments.length) {
      for (const seg of record.segments) {
        if (seg.end <= clip.in || seg.start >= clip.out) continue
        const s = timelineTick(clip, Math.max(clip.in, seg.start))
        const e = timelineTick(clip, Math.min(clip.out, seg.end))
        if (e > s) voiceWindows.push([s, e])
      }
      continue
    }
    const asset = p.assets.find((a) => a.id === clip.assetId)
    if (asset?.waveform?.length) {
      const mean = asset.waveform.reduce((a, b) => a + b, 0) / asset.waveform.length
      const thresh = Math.max(0.04, mean * 0.9)
      let openStart = -1
      for (let i = 0; i < asset.waveform.length; i++) {
        const srcTick = (i / asset.waveform.length) * asset.durationTicks
        if (srcTick < clip.in || srcTick > clip.out) continue
        const loud = asset.waveform[i] >= thresh
        if (loud && openStart < 0) openStart = srcTick
        else if (!loud && openStart >= 0) {
          voiceWindows.push([timelineTick(clip, openStart), timelineTick(clip, srcTick)])
          openStart = -1
        }
      }
      if (openStart >= 0) voiceWindows.push([timelineTick(clip, openStart), clip.end])
    }
  }
  if (!voiceWindows.length) throw Error('主轨未检测到人声或逐字稿区间，无法自动压低背景音')
  voiceWindows.sort((a, b) => a[0] - b[0])
  const merged: [number, number][] = []
  const padGap = Math.round(0.55 * SECOND)
  for (const [s, e] of voiceWindows) {
    const prev = merged.at(-1)
    if (prev && s <= prev[1] + padGap) prev[1] = Math.max(prev[1], e)
    else merged.push([s, e])
  }

  const ramp = Math.round((rampMs * SECOND) / 1000)
  const ops: Op[] = []
  for (const bgm of bgmClips) {
    if (bgm.kind !== 'audio') continue
    const len = bgm.end - bgm.start
    const rawKeys: { at: number; value: number }[] = [{ at: 0, value: 1 }]
    for (const [ws, we] of merged) {
      if (we <= bgm.start || ws >= bgm.end) continue
      const ls = Math.max(0, ws - bgm.start)
      const le = Math.min(len, we - bgm.start)
      if (ls > ramp) rawKeys.push({ at: ls - ramp, value: 1 })
      rawKeys.push({ at: ls, value: duckGain })
      rawKeys.push({ at: le, value: duckGain })
      if (le + ramp < len) rawKeys.push({ at: le + ramp, value: 1 })
    }
    rawKeys.push({ at: len, value: 1 })
    rawKeys.sort((a, b) => a.at - b.at)
    const keys = rawKeys.filter((k, i, arr) => i === 0 || k.at > arr[i - 1].at).slice(0, 512)
    ops.push(replace({ ...bgm, volumeKeys: keys }))
  }
  return assistantPatch(p, `自动压低背景音（${merged.length} 段人声闪避）`, ops)
}

export function autoCutToBeats(p: Project, clipId?: string, maxCuts = 32): PatchProposal {
  let beatTicks = p.bookmarks
    .filter((b) => /节拍|卡点|beat/i.test(b.note))
    .map((b) => b.at)
    .sort((a, b) => a - b)

  if (!beatTicks.length) {
    const music =
      p.tracks.audio.flatMap((l) => l.clips).find((c) => c.kind === 'audio') ??
      p.tracks.main.clips.find((c) => c.kind === 'video')
    if (music && (music.kind === 'audio' || music.kind === 'video')) {
      const asset = p.assets.find((a) => a.id === music.assetId)
      if (asset?.waveform?.length) {
        beatTicks = detectBeatBookmarks(p, music, asset).map((b) => b.at)
      }
    }
  }
  if (!beatTicks.length) throw Error('未检测到音乐节拍点，请先导入含音轨素材或先打节拍书签')
  const videos = p.tracks.main.clips.filter(
    (c): c is Extract<Clip, { kind: 'video' }> => c.kind === 'video' && (!clipId || c.id === clipId),
  )
  if (!videos.length) throw Error('主轨没有可踩点分割的视频片段')
  const ops: Op[] = []
  let splitCount = 0
  for (const video of videos) {
    const inside = beatTicks
      .filter((t) => t > video.start + Math.round(0.45 * SECOND) && t < video.end - Math.round(0.45 * SECOND))
      .slice(0, maxCuts)
      .map((t) => sourceTick(video, t))
    if (!inside.length) continue
    try {
      ops.push(...splitClipAtSourceTicks(p, video, inside))
      splitCount += inside.length
    } catch {
      // skip tight gaps
    }
  }
  if (!ops.length) throw Error('节拍点与主轨片段区间无交集')
  return assistantPatch(p, `音乐自动踩点切镜（${splitCount} 处卡点）`, ops)
}

export function autoMatchSfx(p: Project): PatchProposal {
  const ops: Op[] = []
  const placed: number[] = []
  const cooldown = Math.round(1.6 * SECOND)
  const addSfx = (at: number, soundId: string, gainDb: number) => {
    const target = Math.max(0, Math.round(at))
    if (placed.some((t) => Math.abs(t - target) < cooldown)) return
    placed.push(target)
    ops.push({ type: 'builtinSound', soundId, at: target, gainDb })
  }
  const clips = allClips(p.tracks).sort((a, b) => a.start - b.start)
  for (const clip of clips) {
    if ('transitionIn' in clip && clip.transitionIn) {
      const tr = clip.transitionIn.type
      const sfx =
        tr === 'glitch'
          ? 'glitch-zap'
          : tr === 'fade-white' || tr === 'zoom'
            ? 'boom-impact'
            : tr === 'slide-left' || tr === 'wipe-left' || tr === 'wipe-right'
              ? 'whoosh-fast'
              : 'swipe-card'
      addSfx(clip.start - Math.round(0.07 * SECOND), sfx, -13)
    }
    if (clip.kind === 'video' && clip.keyframes && clip.keyframes.length >= 2) {
      const zoomed = clip.keyframes.find((k, idx) => idx > 0 && k.pose.scale > clip.keyframes![idx - 1].pose.scale * 1.06)
      if (zoomed) addSfx(timelineTick(clip, zoomed.at) - Math.round(0.06 * SECOND), 'whoosh-deep', -15)
    }
    if (clip.kind === 'text' && clip.effect) {
      addSfx(clip.start, 'pop-bubble', -15)
    }
  }
  for (const bm of p.bookmarks) {
    if (/重点|高潮|关键词/.test(bm.note)) addSfx(bm.at, 'ding-chime', -16)
  }
  if (!ops.length) throw Error('时间线上暂无转场、缩放关键帧或花字动效，无法自动匹配音效')
  return { ...patch(p, `自动匹配 ${ops.length} 处 CC0 音效`, ops), actor: 'agent', atomic: true, projectId: p.id }
}

export function autoSelectBestTakes(
  p: Project,
  transcript: Transcript,
): { proposal: PatchProposal; removeIndices: number[]; keptBestCount: number; summary: string } {
  const segs = transcript.segments
  if (segs.length < 2) throw Error('口播段落过少，无需筛选废片或重复版本')
  const pureFiller = /^[嗯啊呃哦哎呀哈嘿那个就是说然后其实对吧嗯嗯啊啊，。！？、\s]+$/
  const cleanText = (s: string) => s.replace(/[，。！？、,.!?\s]/g, '')
  const scoreTake = (seg: Transcript['segments'][number]) => {
    const dur = Math.max(0.2, (seg.end - seg.start) / SECOND)
    const chars = cleanText(seg.text).length
    const rate = chars / dur
    const fluency = rate >= 2.2 && rate <= 6.5 ? 2 : 0.8
    const completeEnd = /[。！？!?.]$/.test(seg.text.trim()) ? 1.5 : 0
    const fillerPenalty = (seg.text.match(/[嗯啊呃那个就是]/g)?.length ?? 0) * 0.7
    return chars * 0.25 + fluency + completeEnd - fillerPenalty
  }

  const remove = new Set<number>()
  let keptBestCount = 0

  for (let i = 0; i < segs.length; i++) {
    const text = segs[i].text.trim()
    if (!text || pureFiller.test(text) || (cleanText(text).length <= 2 && (segs[i].end - segs[i].start) / SECOND > 1.2)) {
      remove.add(i)
    }
  }

  let i = 0
  while (i < segs.length) {
    if (remove.has(i)) {
      i++
      continue
    }
    const base = cleanText(segs[i].text).slice(0, 5)
    if (base.length < 4) {
      i++
      continue
    }
    const group = [i]
    let j = i + 1
    while (j < segs.length && j <= i + 4) {
      if (!remove.has(j) && cleanText(segs[j].text).startsWith(base)) group.push(j)
      j++
    }
    if (group.length >= 2) {
      let best = group[0]
      let bestScore = scoreTake(segs[best])
      for (const idx of group.slice(1)) {
        const sc = scoreTake(segs[idx])
        if (sc >= bestScore) {
          bestScore = sc
          best = idx
        }
      }
      for (const idx of group) {
        if (idx !== best) remove.add(idx)
      }
      keptBestCount++
      i = group[group.length - 1] + 1
    } else {
      i++
    }
  }

  const removeIndices = [...remove].sort((a, b) => a - b)
  if (!removeIndices.length) throw Error('未发现明显废片、死寂卡壳或重复口播版本')
  const summary = `智能选片粗剪：剔除 ${removeIndices.length} 条废片/重复口播，保留 ${keptBestCount} 组最佳拍摄版本`
  const prop = buildRoughCutProposal(p, transcript, removeIndices, [], summary)
  return { proposal: prop, removeIndices, keptBestCount, summary }
}

export function proposeInsertBroll(p: Project, brollAssetId?: string): PatchProposal {
  const mainVideos = p.tracks.main.clips.filter((c): c is Extract<Clip, { kind: 'video' }> => c.kind === 'video')
  if (!mainVideos.length) throw Error('请先在主轨添加口播视频')
  const mainAssetIds = new Set(mainVideos.map((c) => c.assetId))
  const candidates = brollAssetId
    ? p.assets.filter((a) => a.id === brollAssetId && (a.kind === 'video' || a.kind === 'image'))
    : p.assets.filter((a) => (a.kind === 'video' || a.kind === 'image') && !mainAssetIds.has(a.id))
  if (!candidates.length) throw Error('请先向素材库导入至少一个用于补充画面的视频或图片素材')

  const slots: { start: number; dur: number }[] = []
  for (const clip of mainVideos) {
    const tr = p.transcripts.find((t) => t.assetId === clip.assetId)
    const dense = (tr?.segments ?? []).filter(
      (seg) => seg.end > clip.in && seg.start < clip.out && (seg.text.length >= 16 || /原理|比如|例如|数据|画面|展示|关键/.test(seg.text)),
    )
    if (dense.length) {
      for (const seg of dense.slice(0, 6)) {
        const start = snapFrame(timelineTick(clip, Math.max(clip.in, seg.start)), p.fps)
        const end = snapFrame(timelineTick(clip, Math.min(clip.out, seg.end)), p.fps)
        if (end - start >= SECOND && (!slots.length || start - slots[slots.length - 1].start >= 4 * SECOND)) {
          slots.push({ start, dur: Math.min(4 * SECOND, end - start) })
        }
      }
    } else if (clip.end - clip.start >= 6 * SECOND) {
      const mid = snapFrame(clip.start + (clip.end - clip.start) * 0.35, p.fps)
      slots.push({ start: mid, dur: Math.min(3 * SECOND, clip.end - mid) })
    }
  }
  if (!slots.length) throw Error('当前主轨片段较短，未找到适合插入补充画面的段落')
  const lane = makeTrack('video')
  const ops: Op[] = [{ type: 'addTrack', track: lane }]
  slots.forEach((slot, idx) => {
    const media = candidates[idx % candidates.length]
    const span = media.kind === 'video' ? Math.min(slot.dur, media.durationTicks) : slot.dur
    if (span < frame(p.fps)) return
    ops.push({
      type: 'insert',
      clip: {
        id: uid(),
        kind: media.kind === 'video' ? 'video' : 'image',
        assetId: media.id,
        trackId: lane.id,
        start: slot.start,
        end: slot.start + span,
        in: 0,
        out: span,
        transform: { ...initialTransform, volume: 0 },
        transitionIn: { type: 'crossfade', durationTicks: Math.round(0.25 * SECOND) },
        transitionOut: { type: 'crossfade', durationTicks: Math.round(0.25 * SECOND) },
      },
    })
  })
  return assistantPatch(p, `智能补充画面（插入 ${ops.length - 1} 段 B-Roll）`, ops)
}

export function generateCutdownVersions(p: Project, targetsSec: number[] = [15, 30, 60]): PatchProposal {
  const totalSec = duration(p.tracks) / SECOND
  const mainClips = p.tracks.main.clips.filter((c): c is Extract<Clip, { kind: 'video' | 'image' }> => c.kind === 'video' || c.kind === 'image')
  if (!mainClips.length) throw Error('请先在主轨添加素材再生成多时长版本')
  const step = frame(p.fps)
  const ops: Op[] = []

  type Seg = { clip: Extract<Clip, { kind: 'video' | 'image' }>; inTick: number; outTick: number; score: number }
  const segments: Seg[] = []
  for (let idx = 0; idx < mainClips.length; idx++) {
    const clip = mainClips[idx]
    const tr = clip.kind === 'video' ? p.transcripts.find((t) => t.assetId === clip.assetId) : undefined
    const matchingSegs = (tr?.segments ?? []).filter((s) => s.end > clip.in && s.start < clip.out)
    if (matchingSegs.length) {
      matchingSegs.forEach((s, si) => {
        const sIn = Math.max(clip.in, snapFrame(s.start, p.fps))
        const sOut = Math.min(clip.out, snapFrame(s.end, p.fps))
        if (sOut - sIn < step * 5) return
        let score = 1
        if (idx === 0 && si === 0) score += 5
        if (idx === mainClips.length - 1 && si === matchingSegs.length - 1) score += 3
        if (/[!！?？]|核心|关键|总结|第一|最后/.test(s.text)) score += 2.5
        segments.push({ clip, inTick: sIn, outTick: sOut, score })
      })
    } else {
      const span = clip.out - clip.in
      const chunk = Math.min(span, 4 * SECOND)
      for (let pos = clip.in; pos + step * 5 <= clip.out; pos += chunk) {
        const end = Math.min(clip.out, pos + chunk)
        const score = (pos === clip.in && idx === 0 ? 5 : 1) + (end === clip.out && idx === mainClips.length - 1 ? 3 : 0)
        segments.push({ clip, inTick: pos, outTick: end, score })
      }
    }
  }
  if (!segments.length) throw Error('未能拆出有效素材段落')

  for (const sec of targetsSec) {
    const targetTicks = Math.round(sec * SECOND)
    if (totalSec <= sec * 0.7 && targetsSec.length > 1 && sec !== Math.min(...targetsSec)) continue
    const ranked = segments
      .map((s, order) => ({ ...s, order }))
      .sort((a, b) => b.score - a.score || a.order - b.order)
    const chosen: (Seg & { order: number })[] = []
    let acc = 0
    for (const seg of ranked) {
      const len = seg.outTick - seg.inTick
      if (acc + len <= targetTicks + SECOND || !chosen.length) {
        chosen.push(seg)
        acc += len
      }
      if (acc >= targetTicks) break
    }
    chosen.sort((a, b) => a.order - b.order)
    const mainLane = makeTrack('video')
    let cursor = 0
    for (const seg of chosen) {
      const remain = Math.max(step, targetTicks - cursor)
      const rawLen = seg.outTick - seg.inTick
      const useLen = Math.min(rawLen, remain)
      const span = Math.max(step, Math.floor(useLen / step) * step)
      if (span < step) break
      const basePiece =
        seg.clip.kind === 'video'
          ? { ...seg.clip, speed: undefined, speedCurve: undefined }
          : { ...seg.clip }
      mainLane.clips.push({
        ...basePiece,
        id: uid(),
        trackId: mainLane.id,
        start: cursor,
        end: cursor + span,
        in: seg.inTick,
        out: seg.inTick + span,
        keyframes: undefined,
      })
      cursor += span
      if (cursor >= targetTicks) break
    }
    const newScene: Scene = {
      id: uid(),
      name: `${sec}秒精剪版`,
      tracks: { main: mainLane, overlay: [], audio: [] },
      bookmarks: [],
    }
    ops.push({ type: 'addScene', scene: newScene })
  }
  if (!ops.length) throw Error('当前素材较短，无法拆分更短时长版本')
  return { ...patch(p, `一键生成 ${ops.length} 个时长版本（可在场景下拉栏切换）`, ops), actor: 'agent', atomic: true, projectId: p.id }
}
