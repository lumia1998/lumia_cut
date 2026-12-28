import {
  lanes,
  type CanvasSize,
  type Clip,
  type Project,
  type TextClip,
} from '@lumia/core-schema'
import { pictureLayout, scaleAxes, transformAt } from './motion'
import { activeLayers, transitionPreview, visualLayers } from './visual'

export interface ClipBoundsEntry {
  clipId: string
  kind: Exclude<Clip['kind'], 'audio' | 'effect'>
  trackId: string
  zIndex: number
  start: number
  end: number
  center: { x: number; y: number }
  size: { width: number; height: number }
  box: { left: number; top: number; right: number; bottom: number }
  pixels: { left: number; top: number; right: number; bottom: number; width: number; height: number }
  rotation: number
  scale: number
  opacity: number
  outOfCanvas: boolean
  text?: string
}

export interface ClipBoundsOverlap {
  a: string
  b: string
  overlapRatio: number
}

export interface ClipsBoundsReport {
  at: number
  canvas: CanvasSize
  layers: ClipBoundsEntry[]
  overlaps: ClipBoundsOverlap[]
}

const round4 = (n: number) => Math.round(n * 10000) / 10000

function estimateTextDimensions(clip: TextClip, canvas: CanvasSize) {
  const k = Math.min(canvas.width, canvas.height) / 1080
  const px = Math.round(clip.fontSize * k)
  const spacing = (clip.letterSpacing ?? 0) * k
  const lineStep = px * (clip.lineHeight ?? 1.25)
  const maxWidth = clip.bubble?.template === 'image'
    ? (canvas.width * 0.94 - px) / 1.45
    : canvas.width * 0.94 - (clip.bubble ? 2.6 * px : 0)
  const charWidth = (ch: string) => {
    const code = ch.codePointAt(0) ?? 0
    if (code <= 0x7f) return px * 0.58 + spacing
    return px * 1.0 + spacing
  }
  const paragraphs = clip.text.split('\n')
  const lineWidths: number[] = []
  for (const para of paragraphs) {
    let cur = 0
    for (const ch of para) {
      const w = charWidth(ch)
      if (clip.bubble && cur > 0 && cur + w > maxWidth) {
        lineWidths.push(cur)
        cur = w
      } else {
        cur += w
      }
    }
    lineWidths.push(cur)
  }
  const rawWidth = Math.min(maxWidth, Math.max(px, ...lineWidths))
  const rawHeight = Math.max(1, lineWidths.length) * lineStep
  const padX = clip.bubble ? px * 1.8 : (clip.backgroundColor ? 56 : 24) * k
  const padY = clip.bubble ? px * 1.2 : (clip.backgroundColor ? 32 : 10) * k
  const width = Math.min(canvas.width * 0.96, Math.max(48 * k, rawWidth + padX))
  const height = Math.min(canvas.height * 0.96, rawHeight + padY)
  return { width, height }
}

type VisualClip = Exclude<Clip, { kind: 'audio' | 'effect' }>

function unscaledLayerDimensions(clip: VisualClip, project: Project) {
  const canvas = project.canvas
  const k = Math.min(canvas.width, canvas.height) / 1080
  if (clip.kind === 'video' || clip.kind === 'image') {
    const asset = project.assets.find((a) => a.id === clip.assetId)
    if (!asset?.width || !asset.height) return canvas
    return pictureLayout({ width: asset.width, height: asset.height }, canvas, clip.crop)
  }
  if (clip.kind === 'shape') {
    if (clip.adjustment) return { width: canvas.width, height: canvas.height }
    if (clip.presenter) return { width: 520 * k, height: 640 * k }
    return clip.shape === 'rectangle'
      ? { width: 600 * k, height: 340 * k }
      : { width: 500 * k, height: 500 * k }
  }
  return estimateTextDimensions(clip, canvas)
}

export function clipsBoundsAt(
  project: Project,
  at: number,
  options: { includeText?: boolean } = {},
): ClipsBoundsReport {
  const includeText = options.includeText ?? true
  const canvas = project.canvas
  const visibleLanes = lanes(project.tracks).filter((track) => !track.hidden)
  const layers: ClipBoundsEntry[] = []
  let zIndex = 0
  for (const lane of visibleLanes) {
    const active = activeLayers(visualLayers(lane), at)
    for (const { clip } of active) {
      if (clip.kind === 'audio' || clip.kind === 'effect') continue
      if (clip.kind === 'shape' && clip.adjustment) continue
      const t = transformAt(clip, at)
      const base = unscaledLayerDimensions(clip, project)
      const transition = transitionPreview(clip, at)
      const scale = t.scale * transition.scaleFactor
      const axes = scaleAxes(clip, scale)
      const wPx = base.width * axes.x
      const hPx = base.height * axes.y
      const rad = (t.rotation * Math.PI) / 180
      const cos = Math.abs(Math.cos(rad))
      const sin = Math.abs(Math.sin(rad))
      const aabbW = wPx * cos + hPx * sin
      const aabbH = wPx * sin + hPx * cos
      const centerX = 0.5 + t.x + transition.offsetXPercent / 100
      const cxPx = canvas.width * centerX
      const cyPx = canvas.height * (0.5 + t.y)
      const leftPx = cxPx - aabbW / 2
      const rightPx = cxPx + aabbW / 2
      const topPx = cyPx - aabbH / 2
      const bottomPx = cyPx + aabbH / 2
      const left = leftPx / canvas.width
      const right = rightPx / canvas.width
      const top = topPx / canvas.height
      const bottom = bottomPx / canvas.height
      layers.push({
        clipId: clip.id,
        kind: clip.kind,
        trackId: clip.trackId,
        zIndex: zIndex++,
        start: clip.start,
        end: clip.end,
        center: { x: round4(centerX), y: round4(0.5 + t.y) },
        size: { width: round4(wPx / canvas.width), height: round4(hPx / canvas.height) },
        box: { left: round4(left), top: round4(top), right: round4(right), bottom: round4(bottom) },
        pixels: {
          left: Math.round(leftPx),
          top: Math.round(topPx),
          right: Math.round(rightPx),
          bottom: Math.round(bottomPx),
          width: Math.round(aabbW),
          height: Math.round(aabbH),
        },
        rotation: t.rotation,
        scale: round4(scale),
        opacity: round4(t.opacity * transition.opacityFactor),
        outOfCanvas: left < -0.001 || top < -0.001 || right > 1.001 || bottom > 1.001,
        ...(clip.kind === 'text' && includeText ? { text: clip.text.slice(0, 120) } : {}),
      })
    }
  }

  // Flag pairwise overlaps among foreground/overlay layers (ignoring full-frame background main track video).
  const foreground = layers.filter((layer) => layer.trackId !== project.tracks.main.id)
  const overlaps: ClipBoundsOverlap[] = []
  for (let i = 0; i < foreground.length; i++) {
    for (let j = i + 1; j < foreground.length; j++) {
      const a = foreground[i]
      const b = foreground[j]
      const ix = Math.max(0, Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left))
      const iy = Math.max(0, Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top))
      const inter = ix * iy
      if (inter <= 0) continue
      const areaA = Math.max(1e-6, (a.box.right - a.box.left) * (a.box.bottom - a.box.top))
      const areaB = Math.max(1e-6, (b.box.right - b.box.left) * (b.box.bottom - b.box.top))
      const ratio = inter / Math.min(areaA, areaB)
      if (ratio >= 0.08) overlaps.push({ a: a.clipId, b: b.clipId, overlapRatio: round4(ratio) })
    }
  }

  return { at, canvas, layers, overlaps }
}
