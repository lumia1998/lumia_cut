import { selectedTextRange, textBoundaries, textGraphemes, type TextClip, type TextRange, type TextRun } from '@lumia/core-schema'

export type RunStyle = Omit<TextRun, 'from' | 'to'>

// Include the gaps so layout, styling and subtitle export share the same offsets.
export function textSpans(clip: TextClip): TextRun[] {
  const spans: TextRun[] = []
  let cursor = 0
  for (const run of clip.textRuns ?? []) {
    if (cursor < run.from) spans.push({ from: cursor, to: run.from })
    spans.push(run)
    cursor = run.to
  }
  if (cursor < clip.text.length) spans.push({ from: cursor, to: clip.text.length })
  return spans
}

function appendRun(runs: TextRun[], run: TextRun) {
  if (run.to <= run.from) return
  if (run.fontSize === undefined && run.fontFamily === undefined && run.bold === undefined && run.hexColor === undefined) return
  const last = runs.at(-1)
  if (last && last.to === run.from && last.fontFamily === run.fontFamily && last.fontSize === run.fontSize
    && last.bold === run.bold && last.hexColor === run.hexColor) {
    last.to = run.to
  } else runs.push(run)
}

function withRuns(clip: TextClip, runs: TextRun[]): TextClip {
  const result = { ...clip }
  if (runs.length) result.textRuns = runs
  else delete result.textRuns
  return result
}

// Omitting the patch clears all local overrides inside the selection.
export function styleTextRange(clip: TextClip, range: TextRange, patch?: RunStyle) {
  const selection = selectedTextRange(clip.text, range.from, range.to)
  if (!selection) return clip
  const { from, to } = selection
  const runs: TextRun[] = []
  for (const span of textSpans(clip)) {
    if (span.from < from) appendRun(runs, { ...span, to: Math.min(span.to, from) })
    if (patch && span.from < to && span.to > from) {
      appendRun(runs, { ...span, ...patch, from: Math.max(from, span.from), to: Math.min(to, span.to) })
    }
    if (span.to > to) appendRun(runs, { ...span, from: Math.max(span.from, to) })
  }
  return withRuns(clip, runs)
}

function copyRuns(clip: Pick<TextClip, 'textRuns'>, from: number, to: number, offset: number, runs: TextRun[]) {
  for (const run of clip.textRuns ?? []) {
    if (run.from >= to) break
    if (run.to > from) {
      appendRun(runs, { ...run, from: Math.max(from, run.from) + offset, to: Math.min(to, run.to) + offset })
    }
  }
}

export function sliceTextRuns(clip: TextClip, from: number, to: number) {
  const runs: TextRun[] = []
  copyRuns(clip, from, to, -from, runs)
  return runs.length ? runs : undefined
}

// Word timestamps can refer to repeated text or split a legacy grapheme.
// Keep each original grapheme once if any selected word touches it.
export function excerptText(line: Pick<TextClip, 'text' | 'textRuns'>, ranges: TextRange[]) {
  let text = ''
  let i = 0
  const runs: TextRun[] = []
  for (const { index, segment } of textGraphemes.segment(line.text)) {
    while (i < ranges.length && ranges[i].to <= index) i++
    if (i === ranges.length) break
    const end = index + segment.length
    if (ranges[i].from >= end || (!text && !segment.trim())) continue
    if (line.textRuns) copyRuns(line, index, end, text.length - index, runs)
    text += segment
  }
  text = text.trimEnd()
  if (!runs.length) return { text }
  // Concatenating separated fragments can form a new grapheme at the join.
  const edges = new Set(textBoundaries(text))
  const textRuns = runs.filter((run) => {
    run.to = Math.min(run.to, text.length)
    return run.from < run.to && edges.has(run.from) && edges.has(run.to)
  })
  return { text, textRuns: textRuns.length ? textRuns : undefined }
}

// CR, LF and CRLF each occupy one grapheme but can have different UTF-16 lengths.
function rebaseLineEndings(runs: TextRun[], source: string, target: string) {
  if (source === target || !runs.length) return runs
  const edges = textBoundaries(target)
  const offsets = new Map(textBoundaries(source).map((at, i) => [at, edges[i]]))
  return runs.map((run) => ({ ...run, from: offsets.get(run.from)!, to: offsets.get(run.to)! }))
}

const captionWords = new Intl.Segmenter('zh', { granularity: 'word' })
type StyledText = { text: string; textRuns: TextRun[] }

// Count only whole-word matches: "AIR｜AI" contains one standalone "AI".
function uniquePhraseOffset(text: string, phrase: string) {
  if (!phrase || !text.includes(phrase)) return
  const words = captionWords.segment(text)
  const graphemes = textGraphemes.segment(text)
  function boundary(at: number) {
    return at === text.length || (words.containing(at)?.index === at && graphemes.containing(at)?.index === at)
  }
  let match: number | undefined
  for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + 1)) {
    if (!boundary(at) || !boundary(at + phrase.length)) continue
    if (match !== undefined) return
    match = at
  }
  return match
}

// Both labels may change on the next batch pass. Keep a run only if its
// surrounding phrase is intact, unique in both captions and still in order.
function copyInteriorRuns(clip: StyledText, text: string, prefix: number, suffix: number, runs: TextRun[]) {
  const words = captionWords.segment(clip.text)
  let next = prefix
  for (const run of clip.textRuns) {
    if (run.from < prefix || run.to > clip.text.length - suffix) continue
    const left = words.containing(run.from - 1)
    const right = words.containing(run.to)
    if (!left || !right) continue
    const phrase = clip.text.slice(left.index, right.index + right.segment.length)
    const match = uniquePhraseOffset(text, phrase)
    if (match === undefined || uniquePhraseOffset(clip.text, phrase) !== left.index) continue
    const offset = match - left.index
    const from = run.from + offset
    const to = run.to + offset
    if (from < next || to > text.length - suffix) continue
    appendRun(runs, { ...run, from, to })
    next = to
  }
}

function editedRuns(clip: StyledText, text: string, caret?: number) {
  const runs: TextRun[] = []
  if (caret === undefined) {
    // A template may wrap the original caption or remove its surrounding labels.
    const growing = text.length > clip.text.length
    const at = growing ? uniquePhraseOffset(text, clip.text) : uniquePhraseOffset(clip.text, text)
    if (at !== undefined) {
      if (growing) copyRuns(clip, 0, clip.text.length, at, runs)
      else copyRuns(clip, at, at + text.length, -at, runs)
      return runs
    }
  }
  // The post-input caret disambiguates insertions/deletions among repeated letters.
  const before = Array.from(textGraphemes.segment(clip.text), (g) => g.segment)
  const after = Array.from(textGraphemes.segment(text), (g) => g.segment)
  const prefixLimit = (caret ?? text.length) - Math.max(0, text.length - clip.text.length)
  let prefix = 0
  let first = 0
  while (first < before.length && before[first] === after[first] && prefix + before[first].length <= prefixLimit) {
    prefix += before[first++].length
  }
  let suffix = 0
  for (let i = 1; i <= Math.min(before.length, after.length) - first; i++) {
    if (before.at(-i) !== after.at(-i)) break
    suffix += before.at(-i)!.length
  }
  copyRuns(clip, 0, prefix, 0, runs)
  if (caret === undefined) copyInteriorRuns(clip, text, prefix, suffix, runs)
  copyRuns(clip, clip.text.length - suffix, clip.text.length, text.length - clip.text.length, runs)
  return runs
}

export function changeTextContent(clip: TextClip, text: string, caret?: number): TextClip {
  if (text === clip.text || !clip.textRuns?.length) return { ...clip, text }
  const source = clip.text.replace(/\r\n?/g, '\n')
  const target = text.replace(/\r\n?/g, '\n')
  const textRuns = rebaseLineEndings(clip.textRuns, clip.text, source)
  const position = caret === undefined || target === text ? caret : text.slice(0, caret).replace(/\r\n?/g, '\n').length
  const runs = editedRuns({ text: source, textRuns }, target, position)
  return withRuns({ ...clip, text }, rebaseLineEndings(runs, target, text))
}
