import { test, expect } from 'vitest'
import { SECOND, request, type MediaAsset } from '@lumia/core-schema'
import { apply, createProject, insert, patch, uid } from '@lumia/editor-core'
import { exportGraph } from './export'
import { progressReader } from './media'

const asset: MediaAsset = {
  id: uid(),
  name: 'A',
  kind: 'video',
  hasAudio: true,
  hash: 'a'.repeat(64),
  sourcePath: 'source.mp4',
  proxyPath: 'proxy.mp4',
  durationTicks: SECOND * 2,
}
const empty = createProject()
const options = { resolution: 1080 as const, fps: empty.fps, bitrate: 12, audio: true, hardware: false }

test('export uses source media and exact delayed samples', () => {
  const ops = insert(empty, asset, SECOND)
  const p = apply(empty, patch(empty, '添加', [{ type: 'addAsset', asset }, ...ops]))
  const { inputs, graph, count } = exportGraph(p, options, '.')
  expect(count).toBe(180)
  expect(inputs).toContain('source.mp4')
  expect(inputs).not.toContain('proxy.mp4')
  expect(graph).toContain('adelay=48000S')
  expect(() => exportGraph(empty, options, '.')).toThrow()
  const clip = p.tracks.main.clips[0]
  expect(() =>
    apply(p, patch(p, '越界', [{ type: 'replace', clip: { ...clip, in: 1, out: clip.out + 1 } }])),
  ).toThrow(/源范围/)
})
test('IPC rejects malformed payloads and unrecognized options', () => {
  expect(request.importMedia.safeParse([['test'], 2160]).success).toBe(false)
  expect(request.exportVideo.safeParse([empty, { ...options, cmd: 'flag' }, []]).success).toBe(false)
  expect(request.cancel.safeParse(['../name']).success).toBe(false)
})
test('ffmpeg progress handles split records', () => {
  const seen: number[] = []
  const reader = progressReader(2, (v) => seen.push(v))
  reader(Buffer.from('out_time_'))
  reader(Buffer.from('us=1000000\r\nout_time_us=N/A\n'))
  expect(seen).toEqual([0.5])
})
test('export skips muted or disabled audio-only clips', () => {
  const bgm: MediaAsset = {
    id: uid(),
    name: 'bgm.wav',
    kind: 'audio',
    hasAudio: true,
    hash: 'b'.repeat(64),
    sourcePath: 'bgm.wav',
    proxyPath: 'bgm.m4a',
    durationTicks: SECOND * 2,
  }
  let p = apply(empty, patch(empty, '视频', [{ type: 'addAsset', asset }, ...insert(empty, asset, 0)]))
  p = apply(p, patch(p, '音频', [{ type: 'addAsset', asset: bgm }, ...insert(p, bgm, 0)]))
  expect(exportGraph(p, options, '.').inputs).toContain('bgm.wav')
  expect(exportGraph(p, { ...options, audio: false }, '.').inputs).not.toContain('bgm.wav')
  const muted = apply(
    p,
    patch(p, '静音', [{ type: 'track', id: p.tracks.audio[0].id, field: 'muted', value: true }]),
  )
  expect(exportGraph(muted, options, '.').inputs).not.toContain('bgm.wav')
})

test('portrait 9:16 export supports speed, filter, transition, audioFade, blendMode and fast 2x2 opacity mask', () => {
  const portrait = createProject('竖屏剪辑', { width: 1080, height: 1920 })
  let p = apply(portrait, patch(portrait, '导入', [{ type: 'addAsset', asset }, ...insert(portrait, asset, 0)]))
  const vClip = p.tracks.main.clips[0]
  if (vClip.kind !== 'video') throw Error('video expected')
  p = apply(
    p,
    patch(p, '特效', [
      {
        type: 'replace',
        clip: {
          ...vClip,
          end: SECOND,
          speed: 2,
          reversed: true,
          filter: { preset: 'cinematic', brightness: -0.02, contrast: 1.14, saturation: 0.92, temperature: 0.1, vignette: 0.2 },
          transitionIn: { type: 'fade-white', durationTicks: Math.round(0.3 * SECOND) },
          audioFade: { fadeIn: Math.round(0.2 * SECOND), fadeOut: Math.round(0.2 * SECOND) },
          keyframes: [
            { at: 0, pose: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 0.2 }, easing: 'linear' },
            { at: SECOND, pose: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, easing: 'linear' },
          ],
        },
      },
    ]),
  )
  const result = exportGraph(p, options, '.')
  expect(result.width).toBe(1080)
  expect(result.height).toBe(1920)
  expect(result.graph).toContain('s=1080x1920')
  expect(result.graph).toContain('reverse,setpts=(PTS-STARTPTS)/2.0000')
  expect(result.graph).toContain('areverse,atempo=2.0000')
  expect(result.graph).toContain('eq=brightness=')
  expect(result.graph).toContain('colorbalance=')
  expect(result.graph).toContain('vignette=')
  expect(result.graph).toContain('fade=t=in:st=0.0000:d=0.3000:color=white')
  expect(result.graph).toContain('afade=t=in:')
  expect(result.graph).toContain('s=2x2')
  expect(result.graph).not.toContain('r(X,Y)')
})

test('built-in CC0 SFX catalog synthesizes valid stereo 48kHz WAV files', async () => {
  const { listBuiltinSfx, synthesizeSfxWav } = await import('./sfx')
  const list = listBuiltinSfx()
  expect(list.length).toBeGreaterThanOrEqual(8)
  expect(list.every((s) => s.license === 'CC0-1.0')).toBe(true)
  const { wav } = synthesizeSfxWav('whoosh-fast')
  expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF')
  expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE')
  expect(wav.length).toBeGreaterThan(44000)
})

test('exportGraph generates FFmpeg colorkey and geq feathered mask filters cleanly', () => {
  let p = apply(empty, patch(empty, '导入', [{ type: 'addAsset', asset }, ...insert(empty, asset, 0)]))
  const vClip = p.tracks.main.clips[0]
  if (vClip.kind !== 'video') throw Error('video expected')
  p = apply(
    p,
    patch(p, '抠像与蒙版', [
      {
        type: 'replace',
        clip: {
          ...vClip,
          chromaKey: { enabled: true, color: '#00b140', similarity: 0.25, blend: 0.1 },
          mask: { shape: 'circle', radius: 0.8, feather: 0.08 },
        },
      },
    ]),
  )
  const { graph } = exportGraph(p, options, '.')
  expect(graph).toContain('colorkey=0x00b140:0.250:0.100')
  expect(graph).toContain("geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip((0.800-hypot(")
})

test('exportGraph supports blur background fill, flip, LUT/extended color, audio denoise/loudnorm/voice FX, and deflicker/delogo', () => {
  const portrait = createProject('竖屏高级导出', { width: 1080, height: 1920 })
  let p = apply(
    portrait,
    patch(portrait, '背景与导入', [
      { type: 'settings', settings: { ...portrait.settings, background: { mode: 'blur', blur: 20 } } },
      { type: 'addAsset', asset },
      ...insert(portrait, asset, 0),
    ]),
  )
  const vClip = p.tracks.main.clips[0]
  if (vClip.kind !== 'video') throw Error('video expected')
  p = apply(
    p,
    patch(p, '全套特效', [
      {
        type: 'replace',
        clip: {
          ...vClip,
          flipH: true,
          flipV: true,
          blendMode: 'hard-light',
          filter: {
            preset: 'none',
            brightness: 0,
            contrast: 1,
            saturation: 1,
            temperature: 0,
            vignette: 0,
            highlights: 0.2,
            shadows: -0.1,
            tint: 0.15,
            sharpen: 0.5,
            fade: 0.2,
            grain: 0.3,
            lutPath: 'C:/luts/film.cube',
          },
          enhance: { deflicker: true, motionBlur: true, delogo: { x: 0.8, y: 0.05, w: 0.15, h: 0.08 } },
          audioFx: { denoise: true, denoiseStrength: 0.7, loudnorm: true, voice: 'deep', channelFill: 'left' },
        },
      },
    ]),
  )
  const { graph } = exportGraph(p, options, '.')
  expect(graph).toContain('boxblur=20:2')
  expect(graph).toContain('hflip')
  expect(graph).toContain('vflip')
  expect(graph).toContain('blend=all_mode=hardlight')
  expect(graph).toContain('unsharp=5:5:')
  expect(graph).toContain('noise=alls=')
  expect(graph).toContain('lut3d=file=')
  expect(graph).toContain('deflicker=mode=am:size=7')
  expect(graph).toContain('delogo=x=iw*')
  expect(graph).toContain('afftdn=nr=')
  expect(graph).toContain('loudnorm=I=-16')
  expect(graph).toContain('asetrate=48000*0.78')
  expect(graph).toContain('pan=stereo|c0=c0|c1=c0')
})
