import { amber, blue, green, red, violet, gray, grayDark } from '@radix-ui/colors'
import type { CanvasSize, Clip, Project, Still } from '@lumia/core-schema'
import { allClips } from '@lumia/core-schema'
import fonts from '../../../assets/fonts/manifest.json'

export const swatches = {
  white: gray.gray1,
  blue: blue.blue9,
  green: green.green9,
  red: red.red9,
  amber: amber.amber9,
  violet: violet.violet9,
  black: grayDark.gray1,
}
export const fontFamily = fonts.family
export const fontCatalog = fonts.catalog ?? [
  {
    id: 'oppo-sans',
    family: fonts.family,
    label: fonts.family + ' 4.0',
    license: 'OPPO Sans Fonts License Agreement',
    bundled: true,
  },
]

export async function loadFonts() {
  const font = await new FontFace(fontFamily, 'url("lumia://font/default")', { weight: '100 900' }).load()
  document.fonts.add(font)
  document.documentElement.style.setProperty('--font', '"' + fontFamily + '", ' + fonts.fallback)
  await document.fonts.ready
}

export type Graphic = Extract<Clip, { kind: 'text' | 'shape' }>

function resolveColor(clip: Graphic) {
  return clip.hexColor ?? swatches[clip.color]
}

function scaleFactor(size: CanvasSize) {
  // Keep font/shape visual proportion consistent across 720p, 1080p, 4K, and 9:16 portrait
  return Math.min(size.width, size.height) / 1080
}

function textLayout(
  ctx: CanvasRenderingContext2D,
  clip: Extract<Clip, { kind: 'text' }>,
  size: CanvasSize,
) {
  const k = scaleFactor(size)
  const px = Math.round(clip.fontSize * k)
  const family = clip.fontFamily || fontFamily
  ctx.font = (clip.bold ? '700 ' : '400 ') + px + 'px "' + family + '", "' + fontFamily + '", sans-serif'
  const lines = clip.text.split('\n')
  const maxWidth = Math.max(120, Math.round(size.width * 0.94))
  const spacing = (clip.letterSpacing ?? 0) * k
  const measureLine = (line: string) =>
    ctx.measureText(line).width + Math.max(0, line.length - 1) * spacing
  const width = Math.min(maxWidth, Math.max(...lines.map(measureLine)))
  const lineStep = px * (clip.lineHeight ?? 1.25)
  return { lines, width, height: lines.length * lineStep, px, lineStep, maxWidth, spacing }
}

export function layerSize(clip: Clip, p: Project) {
  const cw = p.canvas.width
  const ch = p.canvas.height
  const k = scaleFactor(p.canvas)
  let width: number = cw
  let height: number = ch
  if (clip.kind === 'shape') {
    width = (clip.shape === 'rectangle' ? 600 : 500) * k
    height = (clip.shape === 'rectangle' ? 340 : 500) * k
  } else if (clip.kind === 'text') {
    const layout = textLayout(document.createElement('canvas').getContext('2d')!, clip, p.canvas)
    width = Math.max(48 * k, layout.width + 24 * k)
    height = layout.height + 10 * k
  } else if ('assetId' in clip) {
    const source = p.assets.find((a) => a.id === clip.assetId)
    if (source?.width && source.height) {
      const ratio = source.width / source.height
      width = Math.min(cw, ch * ratio)
      height = Math.min(ch, cw / ratio)
    }
  }
  return { width: (width / cw) * 100 + '%', height: (height / ch) * 100 + '%' }
}

function drawSpacedText(
  ctx: CanvasRenderingContext2D,
  line: string,
  x: number,
  y: number,
  spacing: number,
  maxWidth: number,
  mode: 'fill' | 'stroke',
) {
  if (!spacing) {
    if (mode === 'stroke') ctx.strokeText(line, x, y, maxWidth)
    else ctx.fillText(line, x, y, maxWidth)
    return
  }
  const chars = Array.from(line)
  const widths = chars.map((ch) => ctx.measureText(ch).width)
  const total = widths.reduce((a, b) => a + b, 0) + Math.max(0, chars.length - 1) * spacing
  let cursor = ctx.textAlign === 'center' ? x - total / 2 : ctx.textAlign === 'right' ? x - total : x
  const prevAlign = ctx.textAlign
  ctx.textAlign = 'left'
  for (let i = 0; i < chars.length; i++) {
    if (mode === 'stroke') ctx.strokeText(chars[i], cursor, y)
    else ctx.fillText(chars[i], cursor, y)
    cursor += widths[i] + spacing
  }
  ctx.textAlign = prevAlign
}

export function paint(
  canvas: HTMLCanvasElement,
  clip: Graphic,
  size: CanvasSize = { width: 1920, height: 1080 },
  localTick?: number,
) {
  // Native canvas RGBA plane shared by preview and export. Positions are relative to frame center.
  canvas.width = size.width
  canvas.height = size.height
  const ctx = canvas.getContext('2d', { alpha: true })!
  ctx.clearRect(0, 0, size.width, size.height)
  const cx = size.width / 2
  const cy = size.height / 2
  const k = scaleFactor(size)
  const fill = resolveColor(clip)
  if (clip.kind === 'shape') {
    ctx.fillStyle = fill
    if (clip.shape === 'rectangle') {
      const rw = 600 * k
      const rh = 340 * k
      ctx.fillRect(cx - rw / 2, cy - rh / 2, rw, rh)
    } else {
      const r = 250 * k
      ctx.beginPath()
      ctx.ellipse(cx, cy, r, r, 0, 0, Math.PI * 2)
      ctx.fill()
    }
    return
  }
  const { width, height, lines, lineStep, maxWidth, spacing } = textLayout(ctx, clip, size)
  ctx.textAlign = clip.align
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  if (clip.backgroundColor) {
    const padX = 28 * k
    const padY = 16 * k
    const boxW = width + padX * 2
    const boxH = height + padY * 2
    const radius = 14 * k
    ctx.save()
    ctx.fillStyle = clip.backgroundColor
    ctx.beginPath()
    ctx.roundRect(cx - boxW / 2, cy - boxH / 2, boxW, boxH, radius)
    ctx.fill()
    ctx.restore()
  }

  // Real-time Karaoke word-level highlight rendering
  if (clip.karaoke?.enabled && clip.karaoke.words.length > 0 && localTick !== undefined) {
    const words = clip.karaoke.words
    const widths = words.map((w) => ctx.measureText(w.text).width)
    const totalW = widths.reduce((a, b) => a + b, 0)
    let cursor =
      clip.align === 'center' ? cx - totalW / 2 : clip.align === 'right' ? cx - totalW : cx - width / 2
    const y = cy
    const hlColor = clip.karaoke.highlightColor || '#FFE600'
    const prevAlign = ctx.textAlign
    ctx.textAlign = 'left'
    for (let i = 0; i < words.length; i++) {
      const w = words[i]
      const active = localTick >= w.start && localTick < w.end
      const spoken = localTick >= w.end
      const wordColor = active || spoken ? hlColor : fill
      ctx.save()
      if (active) {
        ctx.translate(cursor + widths[i] / 2, y)
        ctx.scale(1.12, 1.12)
        ctx.translate(-(cursor + widths[i] / 2), -y)
      }
      if (clip.shadowBlur && clip.shadowBlur > 0) {
        ctx.save()
        ctx.shadowColor = active ? hlColor + 'aa' : (clip.shadowColor ?? '#000000cc')
        ctx.shadowBlur = (active ? Math.max(10, clip.shadowBlur) : clip.shadowBlur) * k
        ctx.shadowOffsetX = 3 * k
        ctx.shadowOffsetY = 3 * k
        ctx.fillStyle = wordColor
        ctx.fillText(w.text, cursor, y)
        ctx.restore()
      }
      if (clip.strokeWidth && clip.strokeWidth > 0) {
        ctx.save()
        ctx.lineWidth = clip.strokeWidth * 2 * k
        ctx.strokeStyle = clip.strokeColor ?? '#000000'
        ctx.strokeText(w.text, cursor, y)
        ctx.restore()
      }
      ctx.fillStyle = wordColor
      ctx.fillText(w.text, cursor, y)
      ctx.restore()
      cursor += widths[i]
    }
    ctx.textAlign = prevAlign
    return
  }

  const x = { left: cx - width / 2, center: cx, right: cx + width / 2 }[clip.align]
  lines.forEach((line, i) => {
    const y = cy + (i - (lines.length - 1) / 2) * lineStep
    if (clip.shadowBlur && clip.shadowBlur > 0) {
      ctx.save()
      ctx.shadowColor = clip.shadowColor ?? '#000000cc'
      ctx.shadowBlur = clip.shadowBlur * k
      ctx.shadowOffsetX = 3 * k
      ctx.shadowOffsetY = 3 * k
      ctx.fillStyle = fill
      drawSpacedText(ctx, line, x, y, spacing, maxWidth, 'fill')
      ctx.restore()
    }
    if (clip.strokeWidth && clip.strokeWidth > 0) {
      ctx.save()
      ctx.lineWidth = clip.strokeWidth * 2 * k
      ctx.strokeStyle = clip.strokeColor ?? '#000000'
      drawSpacedText(ctx, line, x, y, spacing, maxWidth, 'stroke')
      ctx.restore()
    }
    ctx.fillStyle = fill
    drawSpacedText(ctx, line, x, y, spacing, maxWidth, 'fill')
  })
}

export async function renderGraphic(
  clip: Graphic,
  size: CanvasSize = { width: 1920, height: 1080 },
  canvas = document.createElement('canvas'),
  localTick?: number,
): Promise<Still> {
  paint(canvas, clip, size, localTick)
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(Error('渲染失败'))), 'image/png'),
  )
  return { id: clip.id, png: new Uint8Array(await blob.arrayBuffer()) }
}

export async function renderLayers(p: Project): Promise<Still[]> {
  const layers: Still[] = []
  const canvas = document.createElement('canvas')
  for (const clip of allClips(p.tracks)) {
    if (clip.kind !== 'text' && clip.kind !== 'shape') continue
    if (clip.kind === 'text' && clip.karaoke?.enabled && clip.karaoke.words.length && !clip.effect) {
      const times = [...new Set(clip.karaoke.words.flatMap((word) => [word.start, word.end]))]
        .filter((tick) => tick > 0 && tick < clip.end - clip.start).sort((left, right) => left - right)
      const layer = await renderGraphic(clip, p.canvas, canvas, 0)
      layer.states = []
      for (const at of times) {
        const { png } = await renderGraphic(clip, p.canvas, canvas, at)
        layer.states.push({ at, png })
      }
      layers.push(layer)
    } else layers.push(await renderGraphic(clip, p.canvas, canvas))
  }
  return layers
}
