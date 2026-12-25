import { amber, blue, green, red, violet, gray, grayDark } from '@radix-ui/colors'
import type { Clip, Project, Still } from '@lumia/core-schema'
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
export async function loadFonts() {
  const font = await new FontFace(fontFamily, 'url("lumia://font/default")', { weight: '100 900' }).load()
  document.fonts.add(font)
  document.documentElement.style.setProperty('--font', '"' + fontFamily + '", ' + fonts.fallback)
  await document.fonts.ready
}
export type Graphic = Extract<Clip, { kind: 'text' | 'shape' }>
function textLayout(ctx: CanvasRenderingContext2D, clip: Extract<Clip, { kind: 'text' }>) {
  ctx.font = (clip.bold ? '700 ' : '400 ') + clip.fontSize + 'px "' + fontFamily + '"'
  const lines = clip.text.split('\n')
  const width = Math.min(1880, Math.max(...lines.map((line) => ctx.measureText(line).width)))
  return { lines, width, height: lines.length * clip.fontSize * 1.25 }
}
export function layerSize(clip: Clip, p: Project) {
  let width = 1920,
    height = 1080
  if (clip.kind === 'shape') {
    width = clip.shape === 'rectangle' ? 600 : 500
    height = clip.shape === 'rectangle' ? 340 : 500
  } else if (clip.kind === 'text') {
    const layout = textLayout(document.createElement('canvas').getContext('2d')!, clip)
    width = Math.max(48, layout.width + 24)
    height = layout.height + 10
  } else if ('assetId' in clip) {
    const source = p.assets.find((a) => a.id === clip.assetId)
    if (source?.width && source.height) {
      const ratio = source.width / source.height
      width = Math.min(1920, 1080 * ratio)
      height = Math.min(1080, 1920 / ratio)
    }
  }
  return { width: (width / 1920) * 100 + '%', height: (height / 1080) * 100 + '%' }
}
export function paint(canvas: HTMLCanvasElement, clip: Graphic) {
  // Fixed RGBA plane shared by preview and export. Positions are relative to the frame center.
  canvas.width = 1920
  canvas.height = 1080
  const ctx = canvas.getContext('2d', { alpha: true })!
  ctx.fillStyle = swatches[clip.color]
  if (clip.kind === 'shape') {
    if (clip.shape === 'rectangle') ctx.fillRect(660, 370, 600, 340)
    else {
      ctx.beginPath()
      ctx.ellipse(960, 540, 250, 250, 0, 0, Math.PI * 2)
      ctx.fill()
    }
  } else {
    const { width, lines } = textLayout(ctx, clip)
    ctx.textAlign = clip.align
    ctx.textBaseline = 'middle'
    const x = { left: 960 - width / 2, center: 960, right: 960 + width / 2 }[clip.align]
    lines.forEach((line, i) =>
      ctx.fillText(line, x, 540 + (i - (lines.length - 1) / 2) * clip.fontSize * 1.25, 1880),
    )
  }
}
export async function renderGraphic(
  clip: Graphic,
  canvas = document.createElement('canvas'),
): Promise<Still> {
  paint(canvas, clip)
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
    layers.push(await renderGraphic(clip, canvas))
  }
  return layers
}
