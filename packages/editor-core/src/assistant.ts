import {
  allClips,
  isSubtitle,
  approvedFont,
  duration,
  presetFilter,
  frame,
  initialTransform,
  SECOND,
  snapFrame,
  textGraphemes,
  timecode,
  transitionCatalog,
  truncateText,
  type Bookmark,
  type Clip,
  type FilterPreset,
  type MediaAsset,
  type PatchProposal,
  type Project,
  type Scene,
  type TextClip,
  type TimelineOperation as Op,
  type Transcript,
  type TransitionType,
  type WordMode,
} from '@lumia/core-schema'
import { apply, cut, editableTexts, insert, makeTrack, patch, remove, replace, setClipSpeed, subtitleStyle, uid } from './index'
import { sourceTick, timelineTick, transformAt, updateTransform } from './motion'
import { changeTextContent, excerptText, sliceTextRuns, textSpans } from './textRuns'
export { changeTextContent, styleTextRange, textSpans, type RunStyle } from './textRuns'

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
      last.clip.text = truncateText(text.replace(/^(插入|添加)(文字|标题)[：: ]*/, ''))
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
  if (/转场/.test(normalized) && target.kind !== 'audio' && target.kind !== 'effect') {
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
  if (/滤镜/.test(normalized) && target.kind !== 'audio' && target.kind !== 'effect') {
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
type PlaybackClip = Extract<Clip, { kind: 'video' | 'audio' }>
type SpeechTime = { start: number; end: number }

function speechInterval(p: Project, media: PlaybackClip | undefined, interval: SpeechTime, align = true) {
  function map(at: number) {
    const tick = media ? timelineTick(media, at) : at
    return align ? snapFrame(tick, p.fps) : tick
  }
  const from = map(interval.start)
  const to = map(interval.end)
  return {
    start: Math.max(media?.start ?? 0, Math.min(from, to)),
    end: Math.min(media?.end ?? Infinity, Math.max(from, to)),
  }
}

function spokenExcerpt(
  line: Pick<TextClip, 'text' | 'textRuns'> & { words: { text: string }[] }, indices: number[], language: string,
): Pick<TextClip, 'text' | 'textRuns'> {
  if (!indices.length || indices.length === line.words.length) return { text: line.text, textRuns: line.textRuns }
  let cursor = 0
  const boundaries: number[] = []
  for (const word of line.words) {
    const index = line.text.indexOf(word.text, cursor)
    if (index < 0) return { text: indices.map((n) => line.words[n].text).join(language.startsWith('en') ? ' ' : '') }
    boundaries.push(index)
    cursor = index + word.text.length
  }
  boundaries[0] = 0
  return excerptText(line, indices.map((i) => ({ from: boundaries[i], to: boundaries[i + 1] ?? line.text.length })))
}

// Keep the source indices when a sentence appears on both sides of a cut.
export function transcriptCues(p: Project, t: Transcript, selected: string[]) {
  const source = allClips(p.tracks).filter((c): c is PlaybackClip =>
    (c.kind === 'video' || c.kind === 'audio') && c.assetId === t.assetId)
  const chosen = source.filter((clip) => selected.includes(clip.id))
  const ranges = chosen.length ? chosen : source.filter((clip) => clip.trackId === source[0].trackId)
  const cues: {
    media?: PlaybackClip
    segment: number
    start: number
    end: number
    text: string
    words: (SpeechTime & { text: string; index: number })[]
  }[] = []
  const last = new Map<string, number>()
  const step = frame(p.fps)
  for (const media of ranges.length ? ranges.sort((a, b) => a.start - b.start) : [undefined]) {
    const track = media?.trackId ?? ''
    for (let n = 0; n < t.segments.length; n++) {
      const segment = media?.reversed ? t.segments.length - 1 - n : n
      const line = t.segments[segment]
      if (media && (line.end <= media.in || line.start >= media.out)) continue
      const interval = speechInterval(p, media, line)
      const start = Math.max(last.get(track) ?? 0, interval.start)
      const end = interval.end
      if (end - start < step) continue
      const words = line.words.map((word, index) => {
        const time = speechInterval(p, media, word, false)
        return { index, text: word.text, start: Math.max(start, time.start), end: Math.min(end, time.end) }
      }).filter((word) => word.end > word.start && word.text.length > 0)
      if (line.words.length && !words.length) continue
      const { text } = spokenExcerpt(line, words.map((word) => word.index), t.language)
      cues.push({ media, segment, start, end, words, text })
      last.set(track, end)
    }
  }
  return cues
}

type TranscriptCue = ReturnType<typeof transcriptCues>[number]

export function transcriptOccurrences(cues: TranscriptCue[]) {
  const bySegment = new Map<number, TranscriptCue[][]>()
  for (const cue of cues) {
    const groups = bySegment.get(cue.segment) ?? []
    const previousGroup = groups.findLast((group) => group[0].media?.trackId === cue.media?.trackId)
    const previous = previousGroup?.at(-1)
    const a = previous?.media
    const b = cue.media
    // Adjacent cuts in one take belong together. A replay of the source is a new occurrence.
    if (a && b && a.trackId === b.trackId && a.end === b.start &&
        !!a.reversed === !!b.reversed && (a.reversed ? a.in === b.out : a.out === b.in)) {
      previousGroup!.push(cue)
    } else {
      groups.push([cue])
    }
    bySegment.set(cue.segment, groups)
  }
  return bySegment
}

function sliceClip(clip: Clip, start: number, end: number) {
  let piece = clip
  if (start > clip.start) {
    const right = cut(piece, start, 'split')[1]
    if (right?.type !== 'insert') throw Error('切点超出片段范围')
    piece = right.clip
  }
  if (end < clip.end) {
    const left = cut(piece, end, 'split')[0]
    if (left?.type !== 'replace') throw Error('切点超出片段范围')
    piece = left.clip
  }
  return piece
}

// Collapse only the edited lane, linked media and captions belonging to those clips.
function removeSpeechRanges(p: Project, trackId: string, gaps: SpeechTime[]) {
  const items = allClips(p.tracks)
  const primary = items.filter((c) => c.trackId === trackId && c.end > gaps[0].start)
  const links = new Set(primary.flatMap((c) => c.linkId ? [c.linkId] : []))
  const affected = new Set(items.filter((c) => c.trackId === trackId || (c.linkId && links.has(c.linkId))))
  const media = [...affected].filter((c): c is PlaybackClip => c.kind === 'video' || c.kind === 'audio')
  const step = frame(p.fps)
  const ops: Op[] = []
  function collapse(time: number) {
    let removed = 0
    for (const gap of gaps) {
      if (time <= gap.start) break
      removed += Math.min(time, gap.end) - gap.start
    }
    return time - removed
  }
  for (const clip of items) {
    if (clip.end <= gaps[0].start) continue
    if (clip.kind === 'text' && clip.caption) {
      const { assetId, sourceTrackId } = clip.caption
      const linked = media.some((c) => c.assetId === assetId && (!sourceTrackId || c.trackId === sourceTrackId)
        && clip.start < c.end && clip.end > c.start)
      if (!linked && !affected.has(clip)) continue
      const start = collapse(clip.start)
      const end = collapse(clip.end)
      if (end - start < step) {
        ops.push({ type: 'remove', id: clip.id })
        continue
      }
      if (end - start === clip.end - clip.start) {
        ops.push(replace({ ...clip, start, end }))
        continue
      }
      const updated = { ...clip, start, end, out: clip.in + end - start }
      if (clip.karaoke?.words.length) {
        const indices: number[] = []
        const map = (tick: number) => clip.in + collapse(clip.start + tick - clip.in) - start
        const words = clip.karaoke.words.flatMap((word, index) => {
          const from = Math.max(clip.in, map(word.start))
          const to = Math.min(updated.out, map(word.end))
          if (to <= from) return []
          indices.push(index)
          return [{ ...word, start: from, end: to }]
        })
        const language = p.transcripts.find((t) => t.assetId === assetId)?.language ?? 'zh'
        const edited = spokenExcerpt({ ...clip, words: clip.karaoke.words }, indices, language)
        if (!words.length || !edited.text) {
          ops.push({ type: 'remove', id: clip.id })
          continue
        }
        updated.text = edited.text
        updated.textRuns = edited.textRuns
        updated.karaoke = { ...clip.karaoke, words }
      }
      ops.push(replace(updated))
      continue
    }
    if (!affected.has(clip)) continue
    const pieces: Clip[] = []
    let cursor = clip.start
    let shift = 0
    function keep(end: number) {
      if (end - cursor < step) return
      const piece = sliceClip(clip, cursor, end)
      pieces.push({ ...piece, id: pieces.length ? uid() : clip.id, start: cursor - shift, end: end - shift })
    }
    for (const gap of gaps) {
      if (gap.start >= clip.end) break
      keep(gap.start)
      cursor = Math.max(cursor, gap.end)
      shift += gap.end - gap.start
    }
    keep(clip.end)
    if (!pieces.length) ops.push({ type: 'remove', id: clip.id })
    else {
      ops.push(replace(pieces[0]))
      for (const piece of pieces.slice(1)) ops.push({ type: 'insert', clip: piece })
    }
  }
  return ops
}

export function occurrenceWords(occurrence: TranscriptCue[]) {
  const words = new Map<number, TranscriptCue['words'][number]>()
  for (const cue of occurrence) {
    for (const word of cue.words) {
      const existing = words.get(word.index)
      if (existing) existing.end = Math.max(existing.end, word.end)
      else words.set(word.index, { ...word })
    }
  }
  return [...words.values()].sort((a, b) => a.index - b.index)
}

export function removeTranscriptOccurrence(p: Project, occurrence: TranscriptCue[], wordIndices?: number[]) {
  const first = occurrence[0]
  const last = occurrence.at(-1)
  if (!first?.media || !last) throw Error('时间线上未找到对应音视频片段')
  const gaps: SpeechTime[] = []
  let intent = '剪除第' + (first.segment + 1) + '句'
  if (wordIndices) {
    const step = frame(p.fps)
    const words = occurrenceWords(occurrence).filter((w) => wordIndices.includes(w.index))
    if (!words.length) throw Error('请先选择要剪除的字词')
    for (const word of words.sort((a, b) => a.start - b.start)) {
      const start = Math.max(first.start, Math.floor(word.start / step) * step)
      const end = Math.min(last.end, Math.ceil(word.end / step) * step)
      const previous = gaps.at(-1)
      if (previous && start <= previous.end) previous.end = Math.max(previous.end, end)
      else gaps.push({ start, end })
    }
    intent = '剪除所选 ' + words.length + ' 个字词'
  } else {
    gaps.push({ start: first.start, end: last.end })
  }
  const ops = removeSpeechRanges(p, first.media.trackId, gaps)
  const range = timecode(gaps[0].start, p.fps) + ' → ' + timecode(gaps.at(-1)!.end, p.fps)
  return { ...assistantPatch(p, intent + ' · ' + range, ops), atomic: true }
}

export function captions(
  p: Project,
  t: Transcript,
  selected: string[],
  options?: { karaoke?: boolean; highlightColor?: string },
) {
  const lanes = new Map<string, ReturnType<typeof makeTrack>>()
  const ops: Op[] = []
  for (const { media, segment, start, end, text, words } of transcriptCues(p, t, selected)) {
    const source = media?.trackId ?? ''
    let lane = lanes.get(source)
    if (!lane) {
      lane = makeTrack('text')
      lanes.set(source, lane)
      ops.push({ type: 'addTrack', track: lane })
    }
    const relWords = words.map((word) => ({
      start: word.start - start,
      end: word.end - start,
      text: truncateText(word.text, 80),
    }))
    const karaoke =
      options?.karaoke || relWords.length > 0
        ? {
            enabled: Boolean(options?.karaoke),
            highlightColor: options?.highlightColor ?? '#FFE600',
            words: relWords.length && relWords.length <= 160 ? relWords : buildProportionalKaraokeWords(text, end - start),
          }
        : undefined
    ops.push({
      type: 'insert',
      clip: {
        id: uid(),
        kind: 'text',
        version: 1,
        caption: { assetId: t.assetId, segment, sourceTrackId: media?.trackId },
        ...(karaoke ? { karaoke } : {}),
        trackId: lane.id,
        start,
        end,
        in: 0,
        out: end - start,
        transform: { ...initialTransform, y: 0.35 - [...lanes.keys()].indexOf(source) * 0.09 },
        text: truncateText(text),
        color: 'white',
        bold: true,
        fontSize: 60,
        align: 'center',
      },
    })
  }
  if (!ops.length) throw Error('所选区间没有字幕')
  return ops
}

export function buildProportionalKaraokeWords(text: string, durationTicks: number, offset = 0) {
  if (!text || durationTicks <= 0) return []
  const letters = Array.from(textGraphemes.segment(truncateText(text)), (g) => g.segment)
  if (!letters.length || letters.some((letter) => letter.length > 80)) return []
  const tokens: string[] = []
  for (const letter of letters) {
    const prev = tokens.at(-1)
    if (prev && prev.length < 80 && /^[a-zA-Z0-9]+$/.test(prev) && /^[a-zA-Z0-9]$/.test(letter))
      tokens[tokens.length - 1] += letter
    else tokens.push(letter)
  }
  if (tokens.length > 160) {
    tokens.length = 0
    const chunkSize = Math.ceil(letters.length / 160)
    for (let i = 0; i < letters.length; i += chunkSize) {
      tokens.push(letters.slice(i, i + chunkSize).join(''))
    }
    if (tokens.some((token) => token.length > 80)) {
      // Rare long clusters need a code-unit bound as well as a grapheme count.
      tokens.length = 0
      for (const letter of letters) {
        const prev = tokens.at(-1)
        if (prev && prev.length + letter.length <= 7) tokens[tokens.length - 1] += letter
        else tokens.push(letter)
      }
    }
  }
  const totalWeight = tokens.reduce((s, tok) => s + Math.max(1, tok.trim().length), 0)
  let acc = 0
  return tokens.map((tok, i) => {
    const start = Math.round((acc / totalWeight) * durationTicks)
    acc += Math.max(1, tok.trim().length)
    const end = i === tokens.length - 1 ? durationTicks : Math.max(start + 1, Math.round((acc / totalWeight) * durationTicks))
    return { start: offset + start, end: offset + end, text: tok }
  })
}

export function editText(clip: TextClip, text: string): TextClip {
  const edited = changeTextContent(clip, text)
  if (!clip.karaoke || text === clip.text) return edited
  const words = buildProportionalKaraokeWords(text, clip.end - clip.start, clip.in)
  return { ...edited, karaoke: { ...clip.karaoke, words } }
}

export function timedCaption(clip: TextClip, mode: WordMode, highlightColor: string): TextClip {
  const words = clip.karaoke?.words.length
    ? clip.karaoke.words
    : buildProportionalKaraokeWords(clip.text, clip.end - clip.start, clip.in)
  return { ...clip, karaoke: { enabled: true, mode, words, highlightColor } }
}

export function copyCaptionStyle(p: Project, source: TextClip, trackOnly: boolean) {
  const style = subtitleStyle(source)
  const targets = editableTexts(p, !trackOnly).filter((c) =>
    c.id !== source.id && (!trackOnly || c.trackId === source.trackId))
  return targets.map((c) => {
    const next = { ...c, ...style }
    if (source.karaoke?.enabled)
      return replace(timedCaption(next, source.karaoke.mode ?? 'classic', source.karaoke.highlightColor))
    if (next.karaoke && source.karaoke) next.karaoke = { ...next.karaoke, enabled: false }
    return replace(next)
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

  const gaps: SpeechTime[] = []
  let cursor = target.start
  if (target.reversed) merged.reverse()
  for (const [segIn, segOut] of merged) {
    const { start, end } = speechInterval(p, target, { start: segIn, end: segOut })
    if (end - start < step) continue
    if (start > cursor) gaps.push({ start: cursor, end: start })
    cursor = end
  }
  if (cursor === target.start) throw Error('保留区间过短')
  if (cursor < target.end) gaps.push({ start: cursor, end: target.end })
  if (!gaps.length) throw Error('静音间隔短于一帧')
  const delta = gaps.reduce((total, gap) => total + gap.end - gap.start, 0)
  const ops = removeSpeechRanges(p, target.trackId, gaps)
  const savedSec = (delta / SECOND).toFixed(1)
  return { ...assistantPatch(p, `一键去气口（精简 ${savedSec}s 静音）`, ops), atomic: true }
}

export function detectBeatBookmarks(
  p: Project,
  clip: Extract<Clip, { kind: 'video' | 'audio' }>,
  asset: MediaAsset,
  options?: { sensitivity?: number; minSpacingTicks?: number; maxMarks?: number },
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
  for (let i = 1; i < onset.length - 1; i++) {
    const k = clip.reversed ? onset.length - 1 - i : i
    const val = onset[k]
    if (val < threshold || val < onset[k - 1] || val < onset[k + 1]) continue
    const binIndex = startBin + k
    const sourceTickPos = (binIndex / totalBins) * asset.durationTicks
    if (sourceTickPos < clip.in || sourceTickPos >= clip.out) continue
    const at = snapFrame(timelineTick(clip, sourceTickPos), p.fps)
    if (at >= clip.end || at - lastTick < minSpacing) continue
    lastTick = at
    marks.push({
      id: uid(),
      at,
      color: 'amber',
      note: `节拍卡点 #${marks.length + 1}`,
    })
    if (marks.length >= (options?.maxMarks ?? 64)) break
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
  const timestamp = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g
  for (const line of clean.split('\n')) {
    const matches = [...line.matchAll(timestamp)]
    if (!matches.length) continue
    const text = line.replace(timestamp, '').trim()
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
        subtitle: true,
        start,
        end,
        in: 0,
        out: end - start,
        transform: { ...initialTransform, y: style?.y ?? 0.35 },
        text: truncateText(entry.text),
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

function captionChunks(text: string, maxChars: number) {
  const chunks: { text: string; from: number; length: number }[] = []
  const letters = Array.from(textGraphemes.segment(text))
  const english = /[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*/y
  let first = 0
  function flush(end: number) {
    while (end > first && !letters[end - 1].segment.trim()) end--
    if (end > first) {
      const from = letters[first].index
      chunks.push({ text: text.slice(from, letters[end]?.index), from, length: end - first })
    }
  }
  for (let i = 0; i < letters.length;) {
    const { index, segment } = letters[i]
    english.lastIndex = index
    const word = english.exec(text)?.[0]
    const size = word && (letters[i + word.length]?.index ?? text.length) === index + word.length ? word.length : 1
    if (i > first && (i - first + size > maxChars || /[\r\n]/.test(segment))) {
      flush(i)
      first = i
    }
    if (i === first && !segment.trim()) first++
    i += size
    if (/^[，。！？；,.!?;]/.test(segment)) {
      flush(i)
      first = i
    }
  }
  flush(letters.length)
  return chunks
}

function timedChunks(clip: TextClip, chunks: ReturnType<typeof captionChunks>) {
  const words = clip.karaoke?.words
  if (!words?.length) return
  let index = 0
  const parts = []
  for (const chunk of chunks) {
    let cursor = 0
    const group = []
    while (index < words.length) {
      const word = words[index]
      if (!word.text.trim()) {
        index++
        continue
      }
      const at = chunk.text.indexOf(word.text, cursor)
      if (at < 0) break
      cursor = at + word.text.length
      group.push(word)
      index++
    }
    if (!group.length) return
    parts.push({ ...chunk, words: group, start: Math.min(...group.map((word) => word.start)) })
  }
  if (index !== words.length) return
  return parts.sort((a, b) => a.start - b.start)
}

export function splitShortCaptions(p: Project, maxChars = 14): Op[] {
  if (!Number.isInteger(maxChars) || maxChars < 1) throw Error('每句字数必须是正整数')
  const step = frame(p.fps)
  const ops: Op[] = []
  for (const c of editableTexts(p)) {
    const raw = c.text.trim()
    if (Array.from(textGraphemes.segment(raw)).length <= maxChars) continue
    const chunks = captionChunks(c.text, maxChars)
    if (chunks.length <= 1) continue
    const timed = timedChunks(c, chunks)
    const totalChars = chunks.reduce((s, t) => s + t.length, 0)
    const totalTicks = c.end - c.start
    if (totalTicks < step * chunks.length) continue
    ops.push({ type: 'remove', id: c.id })
    let cursor = c.start
    let used = 0
    for (let i = 0; i < chunks.length; i++) {
      const { text, from, length } = timed?.[i] ?? chunks[i]
      used += length
      const boundary = timed?.[i + 1]
      const offset = boundary ? boundary.start - c.in : totalTicks * used / totalChars
      const nextEnd =
        i === chunks.length - 1
          ? c.end
          : Math.min(c.end - step * (chunks.length - 1 - i), Math.max(cursor + step, snapFrame(c.start + offset, p.fps)))
      const piece = sliceClip(c, cursor, nextEnd)
      if (piece.kind !== 'text') throw Error('字幕片段类型错误')
      const updated = editText(piece, text)
      if (c.textRuns) updated.textRuns = sliceTextRuns(c, from, from + text.length)
      if (timed && updated.karaoke) {
        const words = timed[i].words.map((word) => ({
          ...word, start: Math.max(piece.in, word.start), end: Math.min(piece.out, word.end),
        }))
        if (words.every((word) => word.end > word.start)) updated.karaoke.words = words
      }
      ops.push({ type: 'insert', clip: { ...updated, id: uid() } })
      cursor = nextEnd
    }
  }
  if (!ops.length) throw Error(`未锁定轨道中没有可拆分的长字幕（每句 ${maxChars} 字）`)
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
function escapeAss(text: string) {
  return text.replace(/[{}]/g, '').replaceAll('\\', '＼').replace(/\r?\n/g, '\\N')
}

function assColor(hex: string) {
  return '&H' + hex.slice(5, 7) + hex.slice(3, 5) + hex.slice(1, 3) + '&'
}

function assText(clip: TextClip, font: string, timed: boolean) {
  if (!clip.textRuns?.length) return (from: number, to: number) => escapeAss(clip.text.slice(from, to))
  // In ASS karaoke the primary channel is the highlight and the secondary
  // channel is the unsung text. Keep one timing tag across style changes.
  const channel = timed ? '\\2' : '\\1'
  const spans = textSpans(clip)
  const parts = spans.map((span, i) => {
    const prev = spans[i - 1]
    let tags = ''
    if (span.fontSize !== prev?.fontSize) tags += '\\fs' + (span.fontSize ?? clip.fontSize)
    if (span.bold !== prev?.bold) tags += '\\b' + Number(span.bold ?? clip.bold)
    if (span.fontFamily !== prev?.fontFamily) {
      const face = approvedFont.safeParse(span.fontFamily)
      tags += '\\fn' + (face.success ? face.data : font)
    }
    if (span.hexColor !== prev?.hexColor || (!i && clip.hexColor)) {
      const color = span.hexColor ?? clip.hexColor
      tags += channel + 'c' + (color ? assColor(color) : '')
      if (color?.length === 9 || (prev?.hexColor ?? clip.hexColor)?.length === 9) {
        const opacity = parseInt(color?.slice(7) || 'ff', 16)
        tags += channel + 'a&H' + (255 - opacity).toString(16).padStart(2, '0') + '&'
      }
    }
    return { ...span, prefix: tags ? '{' + tags + '}' : '' }
  })
  return (from: number, to: number) => {
    let result = ''
    for (const part of parts) {
      if (part.from >= to) break
      if (part.to <= from) continue
      if (part.from >= from) result += part.prefix
      result += escapeAss(clip.text.slice(Math.max(from, part.from), Math.min(to, part.to)))
    }
    return result
  }
}

function karaokeAss(clip: TextClip, font: string) {
  const timing = clip.karaoke
  const render = assText(clip, font, Boolean(timing?.enabled && timing.words.length))
  if (!timing?.enabled || !timing.words.length) return render(0, clip.text.length)
  let result = '{\\1c' + assColor(timing.highlightColor) + '}'
  let cursor = 0
  let elapsed = 0
  const cs = (at: number) => Math.round((Math.max(clip.in, Math.min(clip.out, at)) - clip.in) * 100 / SECOND)
  for (const word of timing.words) {
    if (!word.text) continue
    const index = clip.text.indexOf(word.text, cursor)
    if (index < 0) continue
    const start = cs(word.start)
    const end = cs(word.end)
    const between = render(cursor, index)
    if (start > elapsed) result += '{\\k' + (start - elapsed) + '}'
    result += between
    // Reversed media and overlapping words need an explicit syllable start.
    if (start < elapsed) result += '{\\kt' + start + '}'
    cursor = index + word.text.length
    result += '{\\kf' + Math.max(0, end - start) + '}' + render(index, cursor)
    elapsed = end
  }
  return result + render(cursor, clip.text.length)
}

export function subtitleFile(p: Project, assetId: string, format: 'srt' | 'ass', font: string) {
  const transcript = p.transcripts.find((t) => t.assetId === assetId)
  if (!transcript) throw Error('逐字稿不存在')
  const edited = allClips(p.tracks)
    .filter((c): c is Extract<Clip, { kind: 'text' }> => c.kind === 'text' && c.caption?.assetId === assetId)
    .sort((a, b) => a.start - b.start)
  const lines = edited.length ? edited : transcriptCues(p, transcript, [])
  if (!lines.length) throw Error('当前时间线没有可导出的字幕')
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
      const text = 'kind' in s ? karaokeAss(s, safeFn ?? defaultFont) : escapeAss(s.text)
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
    const addVoice = (start: number, end: number) => {
      const interval = speechInterval(p, clip, { start, end }, false)
      if (interval.end > interval.start) voiceWindows.push([interval.start, interval.end])
    }
    const record = p.transcripts.find((t) => t.assetId === clip.assetId)
    if (record?.segments.length) {
      for (const seg of record.segments) {
        if (seg.end <= clip.in || seg.start >= clip.out) continue
        addVoice(seg.start, seg.end)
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
          addVoice(openStart, srcTick)
          openStart = -1
        }
      }
      if (openStart >= 0) addVoice(openStart, clip.out)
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

function availableSceneName(p: Project, base: string) {
  const used = new Set([p.sceneName, ...p.otherScenes.map((scene) => scene.name)])
  if (!used.has(base)) return base
  let suffix = 2
  while (used.has(base + ' ' + suffix)) suffix++
  return base + ' ' + suffix
}

export function createBeatScene(p: Project, audioId: string): PatchProposal {
  const lane = p.tracks.audio.find((track) => track.clips.some((clip) => clip.id === audioId))
  const music = lane?.clips.find((clip) => clip.id === audioId)
  if (!lane || lane.hidden || music?.kind !== 'audio') throw Error('请选择可见音轨上的音乐片段')
  const asset = p.assets.find((source) => source.id === music.assetId)
  if (!asset) throw Error('请先重新链接音乐素材')
  const shots = p.tracks.main.clips
    .filter((clip) => clip.kind === 'video' || clip.kind === 'image')
    .sort((a, b) => a.start - b.start)
  if (p.tracks.main.hidden || !shots.length) throw Error('请先在可见主轨放入视频或图片')

  const step = frame(p.fps)
  const length = Math.floor((music.end - music.start) / step) * step
  const marks = p.bookmarks.filter((mark) => mark.at > music.start && mark.at < music.end &&
    (!mark.note.trim() || /节拍|卡点|beat/i.test(mark.note)))
  const usableCuts = (beats: Bookmark[]) => [...new Set(beats.map((mark) => snapFrame(mark.at - music.start, p.fps)))]
    .filter((at) => at >= step && length - at >= step)
    .sort((a, b) => a - b)
  let cuts = usableCuts(marks)
  if (!cuts.length && asset.waveform?.length) {
    cuts = usableCuts(detectBeatBookmarks(p, music, asset, { maxMarks: Infinity }))
  }
  if (!cuts.length) throw Error('请在音乐片段内按 M 添加节拍书签')

  // Use each source range once. On later beats continue from unused footage in track order.
  const available = shots.map((clip) => Math.floor((clip.end - clip.start) / step) * step)
  const slots: { index: number; start: number; end: number }[] = []
  let cursor = 0
  let next = 0
  intervals: for (const end of [...cuts, length]) {
    while (cursor < end) {
      // Prefer one uninterrupted take. Join shorter leftovers only when no full take fits.
      let index = next
      for (let i = 0; i < shots.length; i++) {
        const candidate = (next + i) % shots.length
        if (available[candidate] >= end - cursor) {
          index = candidate
          break
        }
        if (available[candidate] > available[index]) index = candidate
      }
      if (!available[index]) break intervals
      const span = Math.min(end - cursor, available[index])
      slots.push({ index, start: cursor, end: cursor + span })
      available[index] -= span
      cursor += span
      next = (index + 1) % shots.length
    }
  }
  const usedBeats = cuts.filter((at) => at < cursor)
  if (!usedBeats.length) throw Error('素材不足以完成一次切镜，请补充画面或缩短节拍间隔')

  // Spread repeated takes across the source, keeping ramps, reverse and in/out points intact.
  const uses = shots.map(() => 0)
  for (const slot of slots) uses[slot.index]++
  const offsets = shots.map((shot) => shot.start)
  const main = makeTrack('video')
  main.muted = true
  for (const { index, start, end } of slots) {
    const from = offsets[index]
    const to = from + end - start
    const clip = structuredClone(sliceClip(shots[index], from, to))
    clip.id = uid()
    clip.trackId = main.id
    clip.start = start
    clip.end = end
    delete clip.linkId
    main.clips.push(clip)
    if (--uses[index]) {
      const gap = Math.floor(available[index] / uses[index] / step) * step
      offsets[index] = to + gap
      available[index] -= gap
    }
  }
  const audio = makeTrack('audio')
  audio.gain = lane.gain
  audio.pan = lane.pan
  const sound = structuredClone(sliceClip(music, music.start, music.start + cursor))
  delete sound.linkId
  audio.clips.push({ ...sound, id: uid(), trackId: audio.id, start: 0, end: cursor })
  const scene: Scene = {
    id: uid(), name: availableSceneName(p, '卡点场景'),
    tracks: { main, audio: [audio], overlay: [] },
    bookmarks: usedBeats.map((at, i) => ({
      id: uid(), at, color: 'amber', note: '节拍卡点 #' + (i + 1),
    })),
  }
  const summary = `已生成 ${slots.length} 个卡点镜头` + (slots.length > usedBeats.length + 1 ? '，短素材已拼接补齐节拍' : '') +
    (cursor < length ? '，音乐已按画面长度裁短' : '')
  return assistantPatch(p, summary, [{ type: 'importScene', scene }])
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
      if (clip.reversed) dense.reverse()
      for (const seg of dense.slice(0, 6)) {
        const { start, end } = speechInterval(p, clip, seg)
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

function trimCaptionWords(clip: TextClip, language: string): TextClip | undefined {
  const timing = clip.karaoke
  if (!timing?.words.length) return clip
  const indices: number[] = []
  const words = timing.words.flatMap((word, index) => {
    const start = Math.max(word.start, clip.in)
    const end = Math.min(word.end, clip.out)
    if (end <= start) return []
    indices.push(index)
    return [{ ...word, start, end }]
  })
  if (!words.length) return
  const edited = spokenExcerpt({ ...clip, words: timing.words }, indices, language)
  if (edited.text) return { ...clip, ...edited, textRuns: edited.textRuns, karaoke: { ...timing, words } }
}

type CutdownRange = { start: number; end: number }

function cutdownTracks(p: Project, ranges: CutdownRange[]): Scene['tracks'] {
  const step = frame(p.fps)
  const sources = [p.tracks.main, ...p.tracks.audio, ...p.tracks.overlay.filter((lane) =>
    lane.kind === 'text' || lane.kind === 'video')]
  const ids = new Map(sources.map((lane) => [lane.id, uid()]))
  const languages = new Map(p.transcripts.map((t) => [t.assetId, t.language]))
  const destinations = sources.map((lane) => ({ ...lane, id: ids.get(lane.id)!, clips: [] as Clip[] }))
  const ordered = sources.map((lane) => [...lane.clips].sort((a, b) => a.start - b.start))
  const positions = sources.map(() => 0)
  let cursor = 0
  for (const range of ranges) {
    // Each cut can be moved independently with its own detached soundtrack.
    const links = new Map<string, string>()
    for (const [index, clips] of ordered.entries()) {
      const target = destinations[index]
      while (clips[positions[index]]?.end <= range.start) positions[index]++
      for (let i = positions[index]; i < clips.length && clips[i].start < range.end; i++) {
        const clip = clips[i]
        const start = Math.max(clip.start, range.start)
        const end = Math.min(clip.end, range.end)
        if (end - start < step || (clip.kind === 'text' && !isSubtitle(clip))) continue
        let piece = sliceClip(clip, start, end)
        if (piece.kind === 'text') {
          const trimmed = trimCaptionWords(piece, languages.get(piece.caption?.assetId ?? '') ?? 'zh')
          if (!trimmed) continue
          piece = trimmed
        }
        const copy = structuredClone(piece)
        copy.id = uid()
        copy.trackId = target.id
        copy.start = cursor + start - range.start
        copy.end = cursor + end - range.start
        if (copy.linkId) {
          if (!links.has(copy.linkId)) links.set(copy.linkId, uid())
          copy.linkId = links.get(copy.linkId)
        }
        target.clips.push(copy)
      }
    }
    cursor += range.end - range.start
  }
  const retained = new Set(destinations.filter((lane) => lane.clips.length).map((lane) => lane.id))
  for (const lane of destinations) {
    if (lane.kind !== 'text') continue
    for (const clip of lane.clips) {
      if (clip.kind !== 'text' || !clip.caption?.sourceTrackId) continue
      const source = ids.get(clip.caption.sourceTrackId)
      if (source && retained.has(source)) clip.caption.sourceTrackId = source
      else delete clip.caption.sourceTrackId
    }
  }
  return {
    main: destinations[0],
    audio: destinations.filter((lane) => lane.kind === 'audio' && lane.clips.length),
    overlay: destinations.slice(1 + p.tracks.audio.length).filter((lane) => lane.clips.length),
  }
}

export function generateCutdownVersions(p: Project, targetsSec: number[] = [15, 30, 60]): PatchProposal {
  const totalSec = duration(p.tracks) / SECOND
  const mainClips = p.tracks.main.clips.filter((c) => c.kind === 'video' || c.kind === 'image').sort((a, b) => a.start - b.start)
  if (p.tracks.main.hidden || !mainClips.length) throw Error('请先在可见主轨添加素材再生成多时长版本')
  const step = frame(p.fps)
  const ops: Op[] = []

  type Seg = CutdownRange & { score: number }
  const segments: Seg[] = []
  for (let idx = 0; idx < mainClips.length; idx++) {
    const clip = mainClips[idx]
    const tr = clip.kind === 'video' ? p.transcripts.find((t) => t.assetId === clip.assetId) : undefined
    const matchingSegs = (tr?.segments ?? []).filter((s) => s.end > clip.in && s.start < clip.out)
    const before = segments.length
    if (matchingSegs.length && clip.kind === 'video') {
      if (clip.reversed) matchingSegs.reverse()
      let previousEnd = clip.start
      matchingSegs.forEach((s, si) => {
        const interval = speechInterval(p, clip, s)
        const start = Math.max(previousEnd, interval.start)
        if (interval.end - start < step) return
        previousEnd = interval.end
        let score = 1
        if (idx === 0 && si === 0) score += 5
        if (idx === mainClips.length - 1 && si === matchingSegs.length - 1) score += 3
        if (/[!！?？]|核心|关键|总结|第一|最后/.test(s.text)) score += 2.5
        segments.push({ start, end: interval.end, score })
      })
    }
    if (segments.length === before) {
      const chunk = snapFrame(4 * SECOND, p.fps)
      for (let pos = clip.start; pos + step <= clip.end; pos += chunk) {
        const end = Math.min(clip.end, pos + chunk)
        const score = (pos === clip.start && idx === 0 ? 5 : 1) + (end === clip.end && idx === mainClips.length - 1 ? 3 : 0)
        segments.push({ start: pos, end, score })
      }
    }
  }
  if (!segments.length) throw Error('未能拆出有效素材段落')

  const ranked = [...segments].sort((a, b) => b.score - a.score || a.start - b.start)
  for (const sec of new Set(targetsSec)) {
    const targetTicks = snapFrame(sec * SECOND, p.fps)
    if (!Number.isFinite(targetTicks) || targetTicks < step) throw Error('精剪时长至少为一帧')
    if (totalSec <= sec * 0.7 && targetsSec.length > 1 && sec !== Math.min(...targetsSec)) continue
    const chosen: CutdownRange[] = []
    let remaining = targetTicks
    for (const seg of ranked) {
      const span = Math.min(remaining, Math.floor((seg.end - seg.start) / step) * step)
      if (span < step) continue
      chosen.push({ start: seg.start, end: seg.start + span })
      remaining -= span
      if (remaining < step) break
    }
    chosen.sort((a, b) => a.start - b.start)
    const ranges: CutdownRange[] = []
    for (const part of chosen) {
      const previous = ranges.at(-1)
      if (previous && previous.end === part.start) previous.end = part.end
      else ranges.push(part)
    }
    const newScene: Scene = {
      id: uid(),
      name: availableSceneName(p, `${sec}秒精剪版`),
      tracks: cutdownTracks(p, ranges),
      bookmarks: [],
    }
    ops.push({ type: 'addScene', scene: newScene })
  }
  if (!ops.length) throw Error('当前素材较短，无法拆分更短时长版本')
  return { ...patch(p, `一键生成 ${ops.length} 个时长版本（可在场景下拉栏切换）`, ops), actor: 'agent', atomic: true, projectId: p.id }
}
