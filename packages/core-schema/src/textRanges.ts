// DOM selections and string.slice use UTF-16 offsets. Only accept cuts between
// complete graphemes, including combining marks, flag pairs and ZWJ sequences.
export const textGraphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })
export type TextRange = { from: number; to: number }

export function textBoundaries(text: string) {
  return [...Array.from(textGraphemes.segment(text), ({ index }) => index), text.length]
}

export function validTextRanges({ text, textRuns }: { text: string; textRuns?: TextRange[] }) {
  if (!textRuns?.length) return true
  const edges = new Set(textBoundaries(text))
  return textRuns.every(({ from, to }, i) =>
    from >= (textRuns[i - 1]?.to ?? 0) && from < to && edges.has(from) && edges.has(to))
}

export function selectedTextRange(text: string, start: number, end: number): TextRange | undefined {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > text.length) return
  const edges = textBoundaries(text)
  return { from: edges.findLast((at) => at <= start)!, to: edges.find((at) => at >= end)! }
}

export function truncateText(text: string, limit = 500) {
  if (text.length <= limit) return text
  for (const { segment, index } of textGraphemes.segment(text)) {
    if (index + segment.length > limit) return text.slice(0, index)
  }
  return text
}
