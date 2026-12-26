import {
  allClips,
  filterCatalog,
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
  type TimelineOperation as Op,
  type Transcript,
  type TransitionType,
} from '@lumia/core-schema'
import { apply, cut, insert, makeTrack, patch, remove, replace, setClipSpeed, uid } from './index'
import { transformAt, updateTransform } from './motion'

export function assistantPatch(p: Project, intent: string, ops: Op[]): PatchProposal {
  if (!ops.length) throw Error('当前选区无法执行这个操作')
  const change: PatchProposal = { ...patch(p, intent, ops), actor: 'agent' }
  apply(p, change)
  return change
}
export function parseCommand(p: Project, selected: string[], tick: number, text: string) {
  const normalized = text.replace(/[。，！？、：\s]/g, '').replaceAll('两', '二')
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
    const base = filterCatalog[preset]
    return assistantPatch(p, '应用滤镜', [
      replace({
        ...target,
        filter: preset === 'none' ? undefined : { preset, ...base },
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
  const media = source.find((c) => selected.includes(c.id)) ?? source[0]
  const offset = media ? media.start - media.in : 0
  const lane = makeTrack('text')
  const ops: Op[] = [{ type: 'addTrack', track: lane }]
  let last = 0
  for (const [i, segment] of t.segments.entries()) {
    const start = Math.max(last, media?.start ?? 0, snapFrame(segment.start + offset, p.fps))
    const end = Math.min(media?.end ?? Infinity, snapFrame(segment.end + offset, p.fps))
    if (end - start < frame(p.fps)) continue
    const relWords = segment.words
      .map((w) => ({
        start: Math.max(0, snapFrame(w.start + offset, p.fps) - start),
        end: Math.min(end - start, snapFrame(w.end + offset, p.fps) - start),
        text: w.text.slice(0, 80),
      }))
      .filter((w) => w.end > w.start && w.text.length > 0)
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
        text: segment.text.slice(0, 500),
        color: 'white',
        bold: true,
        fontSize: 60,
        align: 'center',
      },
    })
    last = end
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
  for (const [segIn, segOut] of merged) {
    const srcSpan = snapFrame(segOut - segIn, p.fps)
    const tlSpan = Math.max(step, snapFrame(srcSpan / speed, p.fps))
    if (srcSpan < step) continue
    ops.push({
      type: 'insert',
      clip: {
        ...target,
        id: uid(),
        start: cursor,
        end: cursor + tlSpan,
        in: snapFrame(segIn, p.fps),
        out: snapFrame(segIn, p.fps) + srcSpan,
        keyframes: undefined,
      },
    })
    cursor += tlSpan
  }

  // Ripple subsequent clips on the same track tightly to avoid leaving a black gap
  const delta = target.end - cursor
  if (delta > 0) {
    const lane = [p.tracks.main, ...p.tracks.overlay, ...p.tracks.audio].find((t) => t.id === target.trackId)
    if (lane) {
      for (const other of lane.clips) {
        if (other.id !== target.id && other.start >= target.end) {
          ops.push(replace({ ...other, start: Math.max(0, other.start - delta), end: Math.max(step, other.end - delta) }))
        }
      }
    }
  }

  const savedSec = (removedTotal / SECOND).toFixed(1)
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
  const speed = clip.speed ?? 1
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
    const at = snapFrame(clip.start + (sourceTickPos - clip.in) / speed, p.fps)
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
  const speed = clip.speed ?? 1
  const valid = [...new Set(sourceCutTicks)]
    .filter((t) => t > clip.in + Math.round(0.35 * SECOND) && t < clip.out - Math.round(0.35 * SECOND))
    .sort((a, b) => a - b)
  if (!valid.length) throw Error('当前片段范围内未检测到明显的镜头切点')
  const boundaries = [clip.in, ...valid, clip.out]
  const ops: Op[] = [{ type: 'remove', id: clip.id }]
  let cursor = clip.start
  for (let i = 0; i < boundaries.length - 1; i++) {
    const segIn = snapFrame(boundaries[i], p.fps)
    const segOut = i === boundaries.length - 2 ? clip.out : snapFrame(boundaries[i + 1], p.fps)
    const srcSpan = segOut - segIn
    if (srcSpan < step) continue
    const nextEnd =
      i === boundaries.length - 2
        ? clip.end
        : Math.min(clip.end - step, cursor + Math.max(step, snapFrame(srcSpan / speed, p.fps)))
    if (nextEnd <= cursor) continue
    ops.push({
      type: 'insert',
      clip: {
        ...clip,
        id: uid(),
        start: cursor,
        end: nextEnd,
        in: segIn,
        out: segOut,
        keyframes: undefined,
      },
    })
    cursor = nextEnd
  }
  return ops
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
  const defaultFont = edited[0]?.fontFamily ?? font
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
      const style = 'fontSize' in s ? '{\\fs' + s.fontSize + '\\b' + Number(s.bold) + (s.fontFamily ? '\\fn' + s.fontFamily : '') + '}' : ''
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
