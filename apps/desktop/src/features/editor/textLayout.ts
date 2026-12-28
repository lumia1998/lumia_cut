import { textGraphemes, type TextClip, type TextRange } from '@lumia/core-schema'
import { textSpans } from '@lumia/editor-core'

type Part = TextRange & {
  font: string
  px: number
  hexColor?: string
  left: number
  width: number
}
type Line = { parts: Part[]; width: number; height: number }

export function layoutTextLines(ctx: CanvasRenderingContext2D, clip: TextClip, k: number, canvasWidth: number, family: string) {
  const spans = textSpans(clip).map((span) => {
    const px = Math.round((span.fontSize ?? clip.fontSize) * k)
    const weight = (span.bold ?? clip.bold) ? 700 : 400
    const face = span.fontFamily ?? clip.fontFamily ?? family
    // The single-region Windows Noto fonts omit "CJK" from the family name.
    const faces = [face]
    if (face === 'Noto Serif CJK SC' || face === 'Noto Sans CJK SC') faces.push(face.replace(' CJK', ''))
    if (face !== family) faces.push(family)
    const font = weight + ' ' + px + 'px "' + faces.join('", "') + '", sans-serif'
    return { ...span, px, font }
  })
  const basePx = Math.round(clip.fontSize * k)
  const px = spans.length ? Math.max(...spans.map((span) => span.px)) : basePx
  const available = canvasWidth * 0.94
  const maxWidth = clip.bubble?.template === 'image'
    ? (available - px) / 1.45
    : available - (clip.bubble ? 2.6 * px : 0)
  const lines: Line[] = []
  let line: Line = { parts: [], width: 0, height: 0 }
  function finishLine() {
    line.height = (line.height || basePx) * (clip.lineHeight ?? 1.25)
    lines.push(line)
    line = { parts: [], width: 0, height: 0 }
  }
  ctx.letterSpacing = (clip.letterSpacing ?? 0) * k + 'px'
  for (const span of spans) {
    ctx.font = span.font
    let from = span.from
    const append = (to: number, width: number) => {
      if (from === to) return
      line.parts.push({ from, to, left: line.width, width, font: span.font, px: span.px, hexColor: span.hexColor })
      line.width += width
      line.height = Math.max(line.height, span.px)
      from = to
    }
    for (const chunk of clip.text.slice(span.from, span.to).split(/(\r\n?|\n)/)) {
      if (!chunk) continue
      if (/^[\r\n]/.test(chunk)) {
        finishLine()
        from += chunk.length
        continue
      }
      const start = from
      let width = ctx.measureText(chunk).width
      if (clip.bubble && line.width + width > maxWidth) {
        // Keep shaping and kerning within a run. Only measure prefixes when
        // wrapping, and move the entire next grapheme to the new line.
        width = 0
        for (const { index, segment } of textGraphemes.segment(chunk)) {
          const at = start + index
          const next = ctx.measureText(clip.text.slice(from, at + segment.length)).width
          if ((line.parts.length || at > from) && line.width + next > maxWidth) {
            append(at, width)
            finishLine()
            width = ctx.measureText(segment).width
          } else width = next
        }
      }
      append(start + chunk.length, width)
    }
  }
  finishLine()
  const width = Math.min(maxWidth, Math.max(...lines.map((row) => row.width)))
  const height = lines.reduce((sum, row) => sum + row.height, 0)
  return { lines, width, height, px }
}
