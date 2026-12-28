import { createRequire } from 'node:module'
import { afterEach, expect, test, vi } from 'vitest'
import { SECOND, initialTransform, karaokeStops, textGraphemes, wordModes, type TextClip } from '@lumia/core-schema'
import { styleTextRange, timedCaption } from '@lumia/editor-core'
import { composition } from '../../../electron/services/effects'
import { layoutTextLines } from './textLayout'

const size = { width: 1280, height: 720 } as const
function title(text: string): TextClip {
  return {
    id: 'title', trackId: 'titles', version: 1, kind: 'text', start: 0, end: 3 * SECOND, in: 0, out: 3 * SECOND,
    transform: initialTransform, text, fontSize: 60, bold: true, align: 'center', color: 'white',
  }
}

function measuringContext() {
  return {
    font: '',
    measureText(this: CanvasRenderingContext2D, text: string) {
      const px = Number(this.font.match(/(\d+)px/)![1])
      return { width: Array.from(textGraphemes.segment(text)).length * px }
    },
  } as CanvasRenderingContext2D
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

test('line widths, local typefaces, vertical spacing and bubble wrapping use complete glyph clusters', () => {
  const clip = styleTextRange(title('前👩🏽‍💻后\r\ne\u0301'), { from: 1, to: 8 }, {
    fontSize: 120, fontFamily: 'LXGW WenKai', bold: false, hexColor: '#0088cc',
  })
  const ctx = measuringContext()
  const layout = layoutTextLines(ctx, clip, 1, 1080, 'OPPO Sans')
  expect(layout).toMatchObject({ width: 240, height: 225, px: 120 })
  expect(layout.lines[0].parts).toMatchObject([
    { from: 0, to: 1, left: 0, width: 60 },
    { from: 1, to: 8, left: 60, width: 120, font: '400 120px "LXGW WenKai", "OPPO Sans", sans-serif' },
    { from: 8, to: 9, left: 180, width: 60 },
  ])
  expect(layout.lines[1].parts[0]).toMatchObject({ from: 11, to: 13, left: 0, width: 60 })
  const bubble = layoutTextLines(ctx, { ...clip, bubble: { template: 'chat' } }, 1, 500, 'OPPO Sans')
  expect(bubble.lines.map((line) => line.width)).toEqual([60, 120, 60, 60])
  expect(bubble.height).toBe(375)
  expect(layoutTextLines(ctx, title('AV\n\n'), 1, 1080, 'OPPO Sans').lines.map((l) => l.width)).toEqual([120, 0, 0])
})

test('timed words intersect local runs without splitting legacy emoji or shifting hidden text', async () => {
  const calls: { text: string; font: string; color: string; x: number }[] = []
  const ctx = Object.assign(measuringContext(), {
    save: vi.fn(), restore: vi.fn(), translate: vi.fn(), scale: vi.fn(),
    fillText(this: CanvasRenderingContext2D, text: string, x: number) {
      calls.push({ text, font: this.font, color: String(this.fillStyle), x })
    },
  })
  const canvas = { getContext: () => ctx } as unknown as HTMLCanvasElement
  vi.stubGlobal('document', { createElement: () => canvas })
  const { paint, renderGraphic } = await import('./graphics')
  const clip = styleTextRange(title('A👨‍👧BC'), { from: 1, to: 7 }, { fontSize: 120, bold: false, hexColor: '#ff0000' })
  clip.keywords = { terms: ['👧'], color: '#0000ff' }
  clip.karaoke = {
    enabled: true, mode: 'type', highlightColor: '#ffee00',
    words: ['A', '👨', '\u200d', '👧', 'BC'].map((text, i) => ({ text, start: i * 100, end: (i + 1) * 100 })),
  }
  const frames: typeof calls[] = []
  const layer = await renderGraphic(clip, size, canvas, undefined, async () => {
    frames.push(calls.splice(0))
    return new Blob(['frame'])
  })
  expect(frames[0].map((c) => c.text)).toEqual(['A'])
  expect(frames[1].map((c) => c.text)).toEqual(['A', '👨‍👧'])
  expect(frames[4]).toMatchObject([
    { text: 'A', x: 0 }, { text: '👨‍👧', color: '#ff0000', x: 40 },
    { text: 'B', color: '#ff0000', x: 120 }, { text: 'C', x: 200 },
  ])
  expect(frames[4][1].font).toMatch(/^400 80px /)
  expect(layer.states?.map((s) => s.at)).toEqual(karaokeStops(clip))
  for (const [i, tick] of [clip.in, ...karaokeStops(clip)].entries()) {
    await paint(canvas, clip, size, tick)
    expect(calls.splice(0)).toEqual(frames[i])
  }
  clip.karaoke.mode = 'classic'
  await paint(canvas, clip, size, 400)
  expect(calls.splice(0).map((c) => c.color)).toEqual(['#ffee00', '#ff0000', '#ffee00', '#ffee00'])
  await paint(canvas, clip, size, 500)
  expect(calls.splice(0).map((c) => c.color)).toEqual(['#ffee00', '#ff0000', '#ff0000', '#ffee00'])
})

// Optional headless pixel comparison against an existing @napi-rs/canvas installation.
const canvasModule = process.env.LUMIA_TEST_CANVAS
test.runIf(canvasModule)('preview and animated export have identical PNGs at every stop for all six modes', async () => {
  const { createCanvas, GlobalFonts } = createRequire(import.meta.url)(canvasModule!)
  GlobalFonts.registerFromPath('apps/desktop/assets/fonts/oppo-sans/OPPO Sans 4.0.ttf', 'OPPO Sans')
  const makeCanvas = () => createCanvas(1, 1)
  vi.stubGlobal('document', { createElement: makeCanvas })
  const { paint, renderGraphic } = await import('./graphics')
  const selection = { from: 2, to: 4 }
  const base = styleTextRange(title('甲ABC乙'), selection, { fontSize: 140, bold: false, hexColor: '#ff0000' })
  const clip = styleTextRange(base, selection, { fontFamily: 'Noto Serif CJK SC' })
  clip.effect = { template: 'pop', version: 1, seed: 1 }
  const preview = makeCanvas()
  await paint(preview, base, size)
  const defaultFace = preview.toBuffer('image/png')
  expect(defaultFace.equals((await renderGraphic(base, size)).png)).toBe(true)
  await paint(preview, styleTextRange(base, selection, { bold: true }), size)
  expect(preview.toBuffer('image/png').equals(defaultFace)).toBe(false)
  await paint(preview, clip, size)
  if (GlobalFonts.has('Noto Serif SC') || GlobalFonts.has('Noto Serif CJK SC')) {
    expect(preview.toBuffer('image/png').equals(defaultFace)).toBe(false)
  }
  const rgba = preview.getContext('2d').getImageData(0, 0, size.width, size.height).data
  let red = 0
  let white = 0
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3] < 180 || rgba[i] < 220) continue
    if (rgba[i + 1] < 30) red++
    if (rgba[i + 1] > 220) white++
  }
  expect(red).toBeGreaterThan(500)
  expect(white).toBeGreaterThan(250)
  for (const mode of Object.keys(wordModes) as (keyof typeof wordModes)[]) {
    const timed = timedCaption(clip, mode, '#00ff00')
    const layer = await renderGraphic(timed, size)
    const frames = [{ at: 0, png: layer.png }, ...layer.states!]
    for (const { at, png } of frames) {
      await paint(preview, timed, size, timed.in + at)
      expect(preview.toBuffer('image/png').equals(png)).toBe(true)
    }
    const sources = frames.map((f) => 'data:image/png;base64,' + Buffer.from(f.png).toString('base64'))
    const html = composition(timed, true, sources[0], size, sources.slice(1))
    const exported = composition(timed, false, 'layer.png', size, layer.states!.map((_, i) => 'layer-' + (i + 1) + '.png'))
    expect(html.match(/<img /g)).toHaveLength(frames.length)
    expect(exported.match(/<img /g)).toHaveLength(frames.length)
  }
})
