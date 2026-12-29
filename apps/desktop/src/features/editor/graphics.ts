import { amber, blue, green, red, violet, gray, grayDark } from '@radix-ui/colors'
import type { CanvasSize, Clip, CubeLut, Project, Still, TextClip, TextRange } from '@lumia/core-schema'
import { isAdjustmentLayer, isSubtitle, karaokeStops, lanes, mouthAt, textBoundaries } from '@lumia/core-schema'
import { assetById, keywordRanges, pictureLayout } from '@lumia/editor-core'
import { layoutTextLines } from './textLayout'
import { bubbleBounds, bubbleImage, imageBounds, imageBubble } from './bubbles'
import { paintPresenter } from './presenter'
import { pictureRenderer } from '../../../shared/picture'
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
  textLayouts.clear()
}

export type Graphic = Extract<Clip, { kind: 'text' | 'shape' }>

function resolveColor(clip: Graphic) {
  return clip.hexColor ?? swatches[clip.color]
}

function scaleFactor(size: CanvasSize) {
  // Keep font/shape visual proportion consistent across 720p, 1080p, 4K, and 9:16 portrait
  return Math.min(size.width, size.height) / 1080
}

const measure = document.createElement('canvas').getContext('2d')!

const textLayouts = new Map<string, ReturnType<typeof measureLayout>>()

function textLayout(clip: TextClip, size: CanvasSize) {
  // Karaoke states share line breaks and run metrics, but paint different highlights.
  const key = JSON.stringify([
    size.width, size.height, clip.text, clip.textRuns, clip.fontFamily, clip.fontSize, clip.bold,
    clip.letterSpacing, clip.lineHeight, clip.bubble?.template, !!clip.backgroundColor,
    isSubtitle(clip) ? clip.transform.y : null,
  ])
  const cached = textLayouts.get(key)
  const layout = cached ?? measureLayout(clip, size)
  if (cached) textLayouts.delete(key)
  textLayouts.set(key, layout)
  if (textLayouts.size > 256) textLayouts.delete(textLayouts.keys().next().value!)
  return layout
}

function measureLayout(clip: TextClip, size: CanvasSize) {
  const k = scaleFactor(size)
  const { lines, width, height, px } = layoutTextLines(measure, clip, k, size.width, fontFamily)
  const image = clip.bubble?.template === 'image'
  const measureBubble = image ? imageBounds : bubbleBounds
  const bounds = clip.bubble
    ? measureBubble(Math.max(width, px * 2.5), height, px)
    : {
        width: Math.max(48 * k, width + (clip.backgroundColor ? 56 : 24) * k),
        height: height + (clip.backgroundColor ? 32 : 10) * k,
      }
  // Translated captions sit lower than the primary line. Fit both inside the frame.
  const availableHeight = size.height * (isSubtitle(clip) ? Math.max(0.1, 0.99 - 2 * Math.abs(clip.transform.y)) : 0.94)
  const fit = clip.bubble ? Math.min(1, availableHeight / bounds.height, size.width * 0.98 / bounds.width) : 1
  return { lines, width, height, px, bounds, fit }
}

export function layerSize(clip: Clip, p: Project) {
  const cw = p.canvas.width
  const ch = p.canvas.height
  const k = scaleFactor(p.canvas)
  let width: number = cw
  let height: number = ch
  if (clip.kind === 'shape') {
    if (clip.presenter) {
      width = 520 * k
      height = 640 * k
    } else {
      width = (clip.shape === 'rectangle' ? 600 : 500) * k
      height = (clip.shape === 'rectangle' ? 340 : 500) * k
    }
  } else if (clip.kind === 'text') {
    const { bounds, fit } = textLayout(clip, p.canvas)
    width = bounds.width * fit
    height = bounds.height * fit
  } else if (clip.kind === 'video' || clip.kind === 'image') {
    const source = assetById(p.assets).get(clip.assetId)
    if (source?.width && source.height) {
      const layout = pictureLayout({ width: source.width, height: source.height }, p.canvas, clip.crop)
      width = layout.width
      height = layout.height
    }
  }
  return { width: (width / cw) * 100 + '%', height: (height / ch) * 100 + '%' }
}

function wordRanges(clip: TextClip, tick?: number) {
  if (tick === undefined || !clip.karaoke?.enabled) return []
  let cursor = 0
  const ranges = []
  for (const word of clip.karaoke.words) {
    if (!word.text) continue
    const from = clip.text.indexOf(word.text, cursor)
    if (from < 0) continue
    cursor = from + word.text.length
    ranges.push({ from, to: cursor, active: tick >= word.start && tick < word.end, future: tick < word.start })
  }
  return ranges
}

function paintText(
  ctx: CanvasRenderingContext2D,
  clip: TextClip,
  layout: ReturnType<typeof textLayout>,
  k: number,
  tick?: number,
) {
  const { lines, width, height } = layout
  const ranges = wordRanges(clip, tick)
  const keywords = keywordRanges(clip)
  const breaks = new Set<number>()
  if (ranges.length || keywords.length) {
    // Older timed words and partial keyword matches can cut a grapheme.
    const edges = textBoundaries(clip.text)
    for (const range of [...ranges, ...keywords]) {
      range.from = edges.findLast((at) => at <= range.from)!
      range.to = edges.find((at) => at >= range.to)!
      breaks.add(range.from)
      breaks.add(range.to)
    }
  }
  const offsets = [...breaks].sort((a, b) => a - b)
  const fill = resolveColor(clip)
  const highlight = clip.karaoke?.highlightColor ?? '#FFE600'
  const mode = clip.karaoke?.mode ?? 'classic'
  ctx.textAlign = 'left'
  ctx.textBaseline = 'middle'
  ctx.lineJoin = 'round'
  ctx.lineWidth = (clip.strokeWidth ?? 0) * 2 * k
  ctx.strokeStyle = clip.strokeColor ?? '#000000'
  let top = -height / 2
  for (const line of lines) {
    const w = Math.min(line.width, width)
    const x = { left: -width / 2, center: -w / 2, right: width / 2 - w }[clip.align]
    ctx.save()
    ctx.translate(x, top + line.height / 2)
    top += line.height
    if (line.width > w) ctx.scale(w / line.width, 1)

    // A word may straddle several sizes or colors. Keep one transform and
    // highlight box for the entire visible portion of that word on this line.
    const active = new Map<TextRange, { left: number; right: number; px: number }>()
    const fragments = []
    for (const part of line.parts) {
      ctx.font = part.font
      const cuts = offsets.filter((at) => at > part.from && at < part.to)
      let start = part.from
      let left = part.left
      for (const end of [...cuts, part.to]) {
        const right = part.left + (end === part.to ? part.width : ctx.measureText(clip.text.slice(part.from, end)).width)
        const contains = (r: TextRange) => start >= r.from && start < r.to
        const word = ranges.find((r) => r.active && contains(r)) ?? ranges.find(contains)
        if (word?.active) {
          const box = active.get(word)
          if (box) {
            box.right = right
            box.px = Math.max(box.px, part.px)
          } else active.set(word, { left, right, px: part.px })
        }
        fragments.push({ part, word, keyword: keywords.some(contains), text: clip.text.slice(start, end), left })
        start = end
        left = right
      }
    }
    if (mode === 'block' || mode === 'underline') {
      const block = mode === 'block'
      ctx.fillStyle = highlight
      for (const { left, right, px } of active.values()) {
        ctx.beginPath()
        ctx.roundRect(left - px * .035, block ? -px * .57 : px * .52, right - left + px * .07,
          block ? px * 1.14 : px * .08, px * .09)
        ctx.fill()
      }
    }
    for (const { part, word, keyword, text, left } of fragments) {
      if (mode === 'type' && word?.future) continue
      const box = word && active.get(word)
      ctx.save()
      ctx.font = part.font
      if (box && (mode === 'classic' || mode === 'active')) {
        const center = (box.left + box.right) / 2
        ctx.translate(center, mode === 'active' ? -box.px * .12 : 0)
        ctx.scale(1.12, 1.12)
        ctx.translate(-center, 0)
      }
      let color: string | CanvasGradient = part.hexColor ?? fill
      if (!part.hexColor && keyword && clip.keywords) color = clip.keywords.color
      else if (!part.hexColor && clip.gradientColor) {
        color = ctx.createLinearGradient(0, -part.px * .45, 0, part.px * .45)
        color.addColorStop(0, fill)
        color.addColorStop(1, clip.gradientColor)
      }
      if (mode === 'classic' && word && !word.future && (word.active || (!keyword && !part.hexColor))) color = highlight
      if ((mode === 'active' || mode === 'focus') && word?.active) color = highlight
      ctx.globalAlpha = mode === 'focus' && !word?.active ? .38 : 1
      ctx.fillStyle = color
      if (clip.shadowBlur) {
        ctx.save()
        ctx.shadowColor = box ? highlight.slice(0, 7) + 'aa' : (clip.shadowColor ?? '#000000cc')
        ctx.shadowBlur = (box ? Math.max(10, clip.shadowBlur) : clip.shadowBlur) * k
        ctx.shadowOffsetX = 3 * k
        ctx.shadowOffsetY = 3 * k
        ctx.fillText(text, left, 0)
        ctx.restore()
      }
      if (clip.strokeWidth) ctx.strokeText(text, left, 0)
      ctx.fillText(text, left, 0)
      ctx.restore()
    }
    ctx.restore()
  }
}

// Share one scratch context for static graphics and timed text snapshots. Each draw is synchronous.
let gradeSurface: HTMLCanvasElement | undefined
let gradeRenderer: ReturnType<typeof pictureRenderer> | undefined
export async function paint(
  canvas: HTMLCanvasElement,
  clip: Graphic,
  size: CanvasSize,
  tick?: number,
  signal?: AbortSignal,
  thumbnail = false,
  loadedLut?: CubeLut,
) {
  const grade = !thumbnail && (clip.filter || clip.chromaKey?.enabled) && !(clip.kind === 'shape' && clip.adjustment)
  const lut = grade && clip.filter?.lutPath ? loadedLut ?? await window.lumia.readLut(clip.filter.lutPath) : undefined
  if (signal?.aborted) return
  await paintContent(canvas, clip, size, tick, signal, thumbnail)
  if (!grade || signal?.aborted) return
  if (!gradeSurface || !gradeRenderer || gradeRenderer.isLost()) {
    gradeSurface = document.createElement('canvas')
    gradeRenderer = pictureRenderer(gradeSurface)
  }
  if (gradeSurface.width !== canvas.width) gradeSurface.width = canvas.width
  if (gradeSurface.height !== canvas.height) gradeSurface.height = canvas.height
  gradeRenderer.draw(canvas, { clip, effects: [], lut }, clip.start + (tick ?? clip.in) - clip.in)
  const ctx = canvas.getContext('2d')!
  ctx.resetTransform()
  ctx.globalAlpha = 1
  ctx.globalCompositeOperation = 'copy'
  ctx.drawImage(gradeSurface, 0, 0)
}

async function paintContent(
  canvas: HTMLCanvasElement,
  clip: Graphic,
  size: CanvasSize,
  tick?: number,
  signal?: AbortSignal,
  thumbnail = false,
) {
  const k = scaleFactor(size)
  const layout = clip.kind === 'text' ? textLayout(clip, size) : undefined
  let bubble: HTMLImageElement | undefined
  if (clip.kind === 'text' && clip.bubble && layout) {
    const { bounds, fit, px } = layout
    bubble = clip.bubble.template === 'image'
      ? await imageBubble(clip.bubble.assetId)
      : await bubbleImage(clip.bubble, Math.ceil(bounds.width * fit), Math.ceil(bounds.height * fit), px * fit)
    if (signal?.aborted) return
  }
  const width = thumbnail ? 380 : size.width
  const height = thumbnail ? 200 : size.height
  const reuse = canvas.width === width && canvas.height === height
  if (!reuse) {
    canvas.width = width
    canvas.height = height
  }
  const ctx = canvas.getContext('2d', { alpha: true })!
  // Also reset transforms, text spacing and the previous grade's 'copy' operation.
  if (reuse) {
    if (typeof ctx.reset === 'function') ctx.reset()
    else {
      canvas.width = width
      canvas.height = height
    }
  }
  ctx.translate(canvas.width / 2, canvas.height / 2)
  if (clip.kind === 'shape') {
    if (clip.presenter) {
      const mouthState =
        tick !== undefined && tick >= 0 && tick <= 4 && Number.isInteger(tick) && clip.presenter.mouths.length > 0 && tick < 5
          ? tick
          : mouthAt(clip, tick ?? clip.in)
      await paintPresenter(ctx, clip, size, mouthState, signal)
      return
    }
    ctx.fillStyle = resolveColor(clip)
    if (clip.shape === 'rectangle') ctx.fillRect(-300 * k, -170 * k, 600 * k, 340 * k)
    else {
      ctx.beginPath()
      ctx.arc(0, 0, 250 * k, 0, Math.PI * 2)
      ctx.fill()
    }
    return
  }
  if (!layout) return
  const { bounds, fit } = layout
  if (bubble) {
    const width = Math.ceil(bounds.width * fit)
    const height = Math.ceil(bounds.height * fit)
    ctx.drawImage(bubble, -width / 2, -height / 2, width, height)
  } else if (clip.backgroundColor) {
    ctx.fillStyle = clip.backgroundColor
    ctx.beginPath()
    ctx.roundRect(-bounds.width / 2, -bounds.height / 2, bounds.width, bounds.height, 14 * k)
    ctx.fill()
  }
  ctx.scale(fit, fit)
  ctx.letterSpacing = (clip.letterSpacing ?? 0) * k + 'px'
  paintText(ctx, clip, layout, k, tick)
}

function encodePng(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((png) => (png ? resolve(png) : reject(Error('渲染失败'))), 'image/png')
  })
}

// Chromium may defer main-thread PNG encoding until an idle period for each subtitle.
// Keep at most one transferred frame in flight and reuse the worker for the batch.
async function transferLayer(worker: Worker, bitmap: ImageBitmap, signal?: AbortSignal) {
  let timer: number | undefined
  let cancel: (() => void) | undefined
  try {
    return await new Promise<Blob>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<Blob | string>) => {
        if (typeof data === 'string') reject(Error(data))
        else resolve(data)
      }
      worker.onerror = (event) => {
        event.preventDefault()
        reject(Error(event.message || '图层编码失败'))
      }
      worker.onmessageerror = () => reject(Error('无法读取图层'))
      cancel = () => reject(signal?.reason)
      signal?.addEventListener('abort', cancel, { once: true })
      timer = window.setTimeout(() => reject(Error('图层编码超时')), 15000)
      worker.postMessage(bitmap, [bitmap])
    })
  } finally {
    window.clearTimeout(timer)
    if (cancel) signal?.removeEventListener('abort', cancel)
  }
}

function layerEncoder(signal?: AbortSignal) {
  let worker: Worker | undefined
  let failed = false

  async function encode(canvas: HTMLCanvasElement) {
    if (failed) return encodePng(canvas)
    let bitmap: ImageBitmap | undefined
    try {
      bitmap = await createImageBitmap(canvas)
      signal?.throwIfAborted()
      worker ??= new Worker(new URL('./layerEncoder.ts', import.meta.url), { type: 'module' })
      return await transferLayer(worker, bitmap, signal)
    } catch (error) {
      signal?.throwIfAborted()
      worker?.terminate()
      worker = undefined
      failed = true
      console.warn('图层编码器不可用，改用画布编码', error)
      return encodePng(canvas)
    } finally {
      bitmap?.close()
    }
  }

  return { encode, dispose: () => worker?.terminate() }
}

export async function renderGraphic(
  clip: Graphic,
  size: CanvasSize,
  canvas = document.createElement('canvas'),
  signal?: AbortSignal,
  encode = encodePng,
): Promise<Still> {
  const lut = clip.filter?.lutPath && !(clip.kind === 'shape' && clip.adjustment)
    ? await window.lumia.readLut(clip.filter.lutPath) : undefined
  async function snapshot(tick: number) {
    signal?.throwIfAborted()
    await paint(canvas, clip, size, tick, signal, false, lut)
    signal?.throwIfAborted()
    const png = await encode(canvas)
    signal?.throwIfAborted()
    return new Uint8Array(await png.arrayBuffer())
  }
  if (clip.kind === 'shape' && clip.presenter) {
    const layer: Still = { id: clip.id, png: await snapshot(0), states: [] }
    for (let pose = 1; pose <= 4; pose++) {
      layer.states!.push({ at: pose, png: await snapshot(pose) })
    }
    return layer
  }
  const layer: Still = { id: clip.id, png: await snapshot(clip.in) }
  if (clip.kind === 'text' && clip.karaoke?.enabled && clip.karaoke.words.length) {
    layer.states = []
    for (const tick of karaokeStops(clip)) {
      const png = await snapshot(tick)
      layer.states.push({ at: tick - clip.in, png })
    }
  }
  return layer
}

export async function renderLayers(p: Project, signal?: AbortSignal): Promise<Still[]> {
  const layers: Still[] = []
  const canvas = document.createElement('canvas')
  const encoder = layerEncoder(signal)
  try {
    for (const clip of lanes(p.tracks).filter((lane) => !lane.hidden).flatMap((lane) => lane.clips)) {
      if ((clip.kind !== 'text' && clip.kind !== 'shape') || isAdjustmentLayer(clip)) continue
      signal?.throwIfAborted()
      layers.push(await renderGraphic(clip, p.canvas, canvas, signal, encoder.encode))
    }
    return layers
  } finally {
    encoder.dispose()
  }
}
