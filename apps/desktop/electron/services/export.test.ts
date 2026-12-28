import { test, expect, vi } from 'vitest'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { SECOND, clipFilter, request, type ClipFilter, type ClipMask, type MediaAsset, type Transcript } from '@lumia/core-schema'
import { addAdjustmentLayer, apply, captions, createProject, insert, patch, replace, subtitleFile, uid } from '@lumia/editor-core'
import { exportGraph, exportVideo } from './export'
import { shaderFrameSize, type RenderHost } from './gpu'
import { estimateExport } from '../../shared/exportEstimate'
import { effectPaths } from './effects'
import { cubeChunks, parseCube } from './lut'
import { progressReader } from './media'
import { MediaTools } from './tools'

test('encoder probes are reused per codec until a failure, cancellation bypasses the cache', async () => {
  const tools = new MediaTools('vendor/bin')
  const probe = vi.spyOn(tools, 'ffmpeg').mockImplementation(async (args) => {
    if (args.includes('h264_amf')) return { stdout: '', stderr: '' }
    throw Error('unavailable')
  })
  const signal = new AbortController().signal
  expect(await tools.hardware(signal)).toBe('h264_amf')
  expect(await tools.hardware(signal)).toBe('h264_amf')
  expect(probe).toHaveBeenCalledTimes(3)
  await expect(tools.hardware(AbortSignal.abort())).rejects.toThrow()
  expect(await tools.hardware(signal, 'hevc')).toBe('libx265')
  probe.mockResolvedValue({ stdout: '', stderr: '' })
  expect(await tools.hardware(signal, 'hevc')).toBe('hevc_nvenc')
  tools.invalidateHardware('h264', 'h264_amf')
  expect(await tools.hardware(signal)).toBe('h264_nvenc')
  expect(await tools.hardware(signal, 'hevc')).toBe('hevc_nvenc')
  expect(probe).toHaveBeenCalledTimes(9)
  expect(await tools.hardware(signal, 'hevc', 10)).toBe('hevc_nvenc')
  expect(probe.mock.calls.at(-1)?.[0]).toContain('p010le')
  tools.invalidateHardware('hevc', 'hevc_nvenc', 10)
  expect(await tools.hardware(signal, 'hevc', 8)).toBe('hevc_nvenc')
  expect(probe).toHaveBeenCalledTimes(10)
})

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

const adjustmentOptions = { ...options, resolution: 720 as const, fps: { num: 24, den: 1 }, audio: false }
const frameTicks = SECOND / adjustmentOptions.fps.num

function adjustmentProject(filter: Partial<ClipFilter>, start = 0, length = frameTicks, mask?: ClipMask) {
  const p = createProject('调节图层', { width: 1080, height: 1080 })
  p.fps = adjustmentOptions.fps
  p.settings.background = { mode: 'color', color: '#ff0000' }
  const ops = addAdjustmentLayer(p, start, length)
  const layer = ops.at(-1)
  if (layer?.type !== 'insert' || layer.clip.kind !== 'shape') throw Error('adjustment expected')
  layer.clip.filter = clipFilter.parse(filter)
  layer.clip.mask = mask
  return apply(p, patch(p, '调节图层', ops))
}

async function rgbFrames(tools: MediaTools, args: string[], cwd: string) {
  const chunks: Buffer[] = []
  await tools.ffmpeg([
    '-v', 'error', '-filter_complex_threads', '1', ...args, '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { cwd, output: (chunk) => chunks.push(chunk) })
  return Buffer.concat(chunks)
}

const greenCube = 'LUT_3D_SIZE 2\r\n' + '0 1 0\r\n'.repeat(8)

test('adjustment graph loads a LUT from a path containing apostrophes', async () => {
  const dir = await mkdtemp(join(tmpdir(), "lumia-O'Neil-调色-"))
  try {
    const lutPath = join(dir, "film''s.cube")
    await writeFile(lutPath, greenCube)
    const { graph } = exportGraph(adjustmentProject({ lutPath }), adjustmentOptions, dir)
    await writeFile(join(dir, 'filter.txt'), graph)
    const rgb = await rgbFrames(new MediaTools(resolve('vendor/bin')), ['-/filter_complex', 'filter.txt', '-map', '[out]'], dir)
    expect(rgb[1]).toBeGreaterThan(240)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each([
  { label: 'UTF-8 BOM', prefix: '\uFEFF' },
  { label: 'leading whitespace', prefix: '  \t' },
])('adjustment export normalizes a legacy LUT header with $label', async ({ prefix }) => {
  const tools = new MediaTools(resolve('vendor/bin'))
  const dir = await mkdtemp(join(tmpdir(), "lumia-O'Neil-"))
  try {
    await mkdir(join(dir, 'luts'))
    const lutPath = join(dir, 'luts', uid() + '.cube')
    const original = prefix + greenCube
    await writeFile(lutPath, original)
    const p = adjustmentProject({ lutPath })
    const result = await exportVideo(tools, p, adjustmentOptions, [], join(dir, 'out.mp4'),
      new AbortController().signal, () => {}, effectPaths('apps/desktop', false), { directory: dir } as RenderHost)
    const rgb = await rgbFrames(tools, ['-i', result.output, '-vf', 'scale=2:2'], dir)
    expect(rgb[1]).toBeGreaterThan(240)
    expect(rgb[0]).toBeLessThan(15)
    expect(await readFile(lutPath, 'utf8')).toBe(original)
    expect((await readdir(dir)).sort()).toEqual(['luts', 'out.mp4'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15000)

test('adjustment LUT serialization preserves the domain and Float32 samples across chunks', () => {
  const size = 16
  const data = Float32Array.from({ length: size ** 3 * 3 }, (_, i) => (i - 25) / 10000)
  const cube = { size, min: [-1, 0, 0.1], max: [1, 1.5, 2], data }
  const chunks = [...cubeChunks(cube)]
  expect(chunks.length).toBeGreaterThan(2)
  expect(parseCube(chunks.join(''))).toEqual(cube)
  expect(() => parseCube('LUT_3D_SIZE 129')).toThrow('2 到 128')
})

test('adjustment export rejects a LUT from another project before replacing the destination', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lumia-lut-'))
  try {
    await mkdir(join(dir, 'luts'))
    const lutPath = join(dir, 'luts', 'other.cube')
    const output = join(dir, 'out.mp4')
    await writeFile(lutPath, greenCube)
    await writeFile(output, 'previous export')
    const host = { directory: join(dir, 'current') } as RenderHost
    await expect(exportVideo(new MediaTools(resolve('vendor/bin')), adjustmentProject({ lutPath }), adjustmentOptions,
      [], output, new AbortController().signal, () => {}, effectPaths('apps/desktop', false), host))
      .rejects.toThrow('当前工程')
    expect(await readFile(output, 'utf8')).toBe('previous export')
    expect((await readdir(dir)).sort()).toEqual(['luts', 'out.mp4'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each(['circle', 'pen'] as const)('adjustment export animates a %s mask relative to the layer start', async (shape) => {
  const dir = await mkdtemp(join(tmpdir(), 'lumia-adjustment-'))
  try {
    const key = { centerY: 0.5, angle: 0, radius: 0.3, feather: 0.05, aspect: 1 }
    const points = (x: number): [number, number][] => [
      [x - 0.12, 0.35], [x + 0.12, 0.35], [x + 0.12, 0.65], [x - 0.12, 0.65],
    ]
    const keys = [{ ...key, at: 0, centerX: 0.25 }, { ...key, at: 2 * frameTicks, centerX: 0.75 }]
    const mask: ClipMask = shape === 'circle' ? { shape, ...key, keys } : {
      shape: 'rect', radius: 1, feather: 0,
      layers: [{
        shape, ...key, combine: 'intersect', points: points(0.25),
        keys: keys.map((k) => ({ ...k, points: points(k.centerX) })),
      }],
    }
    const p = adjustmentProject({ saturation: 0 }, 2 * frameTicks, 3 * frameTicks, mask)
    const { graph } = exportGraph(p, adjustmentOptions, dir)
    // Keep per-pixel polygon evaluation small, preserving the scene timestamps.
    await writeFile(join(dir, 'filter.txt'), graph.replace('[base]', ',scale=32:32[base]'))
    const rgb = await rgbFrames(new MediaTools(resolve('vendor/bin')), ['-/filter_complex', 'filter.txt', '-map', '[out]'], dir)
    expect(rgb.length).toBe(5 * 32 * 32 * 3)
    for (const [frame, center] of [-1, -1, 8, 16, 24].entries()) {
      for (const x of [8, 16, 24]) {
        const offset = (frame * 32 * 32 + 16 * 32 + x) * 3
        const [r, g] = rgb.subarray(offset, offset + 2)
        if (x === center) {
          expect(g).toBeGreaterThan(50)
          expect(Math.abs(r - g)).toBeLessThan(8)
        } else {
          expect(r).toBeGreaterThan(240)
          expect(g).toBeLessThan(15)
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('single-frame titles and animated shape masks keep their alpha and cut at 30000/1001 fps', async () => {
  const tools = new MediaTools(resolve('vendor/bin'))
  const dir = await mkdtemp(join(tmpdir(), 'lumia-graphic-'))
  try {
    // The second 60 fps title falls entirely between two output samples.
    let project = createProject()
    project = apply(project, patch(project, '短标题', insert(project, 'text', 0, undefined, 2000)))
    project = apply(project, patch(project, '短标题', insert(project, 'text', 2000, undefined, 2000)))
    project = apply(project, patch(project, '图层', insert(project, 'shape', 4000, undefined, 16000)))
    const clips = project.tracks.overlay.flatMap((lane) => lane.clips)
    const shape = clips.find((clip) => clip.kind === 'shape')!
    const key = { centerY: 0.5, radius: 0.24, feather: 0.02, angle: 0, aspect: 1 }
    project = apply(project, patch(project, '移动蒙版', [replace({
      ...shape,
      mask: { shape: 'rect', radius: key.radius, feather: key.feather, keys: [
        { ...key, at: 0, centerX: 0.25 }, { ...key, at: 12012, centerX: 0.75 },
      ] },
    })]))
    for (const clip of clips) {
      const color = clip.kind === 'text' && !clip.start ? 'white@0.5' : 'white'
      await tools.ffmpeg([
        '-f', 'lavfi', '-i', 'color=' + color + ':s=320x180,format=rgba',
        '-frames:v', '1', '-update', '1', join(dir, clip.id + '.png'),
      ])
    }
    const settings = { ...options, resolution: 720 as const, fps: { num: 30000, den: 1001 }, audio: false }
    const { inputs, graph, count } = exportGraph(project, settings, dir, true)
    expect(count).toBe(5)
    expect(inputs).not.toContain('-loop')
    const chunks: Buffer[] = []
    await tools.ffmpeg([
      '-filter_complex_threads', '4', ...inputs, '-filter_complex', graph + ';[out]alphaextract,crop=1280:1:0:360[row]',
      '-map', '[row]', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
    ], { cwd: dir, output: (chunk) => chunks.push(chunk) })
    const row = Buffer.concat(chunks)
    expect(row.length).toBe(count * 1280)
    expect(row[640]).toBeGreaterThanOrEqual(126)
    expect(row[640]).toBeLessThanOrEqual(129)
    for (const [index, center] of [320, 533, 747, 960].entries()) {
      const offset = (index + 1) * 1280
      expect(row[offset + center]).toBeGreaterThan(250)
      expect(row[offset + (center < 640 ? 960 : 320)]).toBe(0)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 20000)

test('libass respects word order and silent gaps in forward and reversed captions', async () => {
  const tools = new MediaTools(resolve('vendor/bin'))
  const dir = await mkdtemp(join(tmpdir(), 'lumia-ass-'))
  const source = { ...asset, durationTicks: 5 * SECOND }
  const transcript: Transcript = {
    assetId: source.id, source: 'WhisperX', language: 'en',
    segments: [{
      start: SECOND, end: 3 * SECOND, text: 'Hello, world!',
      words: [
        { start: 1.2 * SECOND, end: 1.8 * SECOND, text: 'Hello' },
        { start: 2.2 * SECOND, end: 2.8 * SECOND, text: 'world' },
      ],
    }],
  }
  const base = { ...empty, canvas: { width: 1280, height: 720 } as const, assets: [source], transcripts: [transcript] }
  const project = apply(base, patch(base, '视频', insert(base, source, 0)))
  const clip = project.tracks.main.clips[0]
  if (clip.kind !== 'video') throw Error('expected video')
  try {
    await copyFile('apps/desktop/assets/fonts/oppo-sans/OPPO Sans 4.0.ttf', join(dir, 'font.ttf'))
    for (const reversed of [false, true]) {
      const edit = apply(project, patch(project, '方向', [replace({ ...clip, reversed })]))
      const sub = apply(edit, patch(edit, '逐字', captions(edit, transcript, [], { karaoke: true })))
      await writeFile(join(dir, 'words.ass'), subtitleFile(sub, source.id, 'ass', 'OPPO Sans'))
      const frames: Buffer[] = []
      await tools.ffmpeg([
        '-f', 'lavfi', '-i', 'color=black:s=640x360:r=10:d=4',
        '-vf', 'ass=words.ass:fontsdir=.,crop=240:60:200:260',
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
      ], { cwd: dir, output: (chunk) => frames.push(chunk) })
      const data = Buffer.concat(frames)
      expect(data.length).toBe(40 * 240 * 60 * 3)
      const counts = (offset: number) => {
        const frame = (reversed ? 20 : 10) + offset
        const sides = [0, 0]
        for (let i = 0; i < 240 * 60; i++) {
          const pixel = (frame * 240 * 60 + i) * 3
          if (data[pixel] > 180 && data[pixel + 1] > 150 && data[pixel + 2] < 90)
            sides[Number(i % 240 >= 120)]++
        }
        return reversed ? sides.reverse() : sides
      }
      expect(counts(1)).toEqual([0, 0])
      expect(counts(5)[0]).toBeGreaterThan(50)
      expect(counts(10)[0]).toBeGreaterThan(counts(5)[0])
      expect(counts(10)[1]).toBeLessThan(20)
      expect(counts(15)[1]).toBeGreaterThan(50)
      expect(counts(19)[1]).toBeGreaterThan(counts(15)[1])
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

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
  expect(request.exportVideo.safeParse([empty, { ...options, bitDepth: 10 }, []]).success).toBe(false)
  expect(request.exportVideo.safeParse([empty, { ...options, codec: 'h264', bitDepth: 10 }, []]).success).toBe(false)
  expect(request.exportVideo.safeParse([empty, { ...options, codec: 'av1', bitDepth: 10 }, []]).success).toBe(true)
  expect(request.cancel.safeParse(['../name']).success).toBe(false)
})
test.each(['failed process', 'silent 8-bit output'])('AV1 retries in 10-bit software after %s', async (failure) => {
  const tools = new MediaTools(resolve('vendor/bin'))
  const dir = await mkdtemp(join(tmpdir(), 'lumia-av1-'))
  const signal = new AbortController().signal
  try {
    const sourcePath = join(dir, 'ramp.mkv')
    await tools.ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=0.5,format=yuv420p10le', '-c:v', 'ffv1', sourcePath])
    const video = { ...asset, hasAudio: false, durationTicks: SECOND / 2, sourcePath }
    const p = apply(empty, patch(empty, '素材', [{ type: 'addAsset', asset: video }, ...insert(empty, video, 0)]))
    const hardware = 'av1_test_device'
    vi.spyOn(tools, 'hardware').mockResolvedValue(hardware)
    if (failure === 'silent 8-bit output') {
      const run = tools.ffmpeg.bind(tools)
      vi.spyOn(tools, 'ffmpeg').mockImplementation(async (args, opts) => {
        if (!args.includes(hardware)) return run(args, opts)
        const downgraded = args.map((arg) => arg === 'p010le' ? 'yuv420p' : arg)
        downgraded.splice(args.indexOf(hardware), 1, 'libsvtav1', '-preset', '10', '-svtav1-params', 'lp=4')
        return run(downgraded, opts)
      })
    }
    const invalidate = vi.spyOn(tools, 'invalidateHardware')
    const out = await exportVideo(tools, p, {
      ...options, resolution: 720, fps: { num: 30, den: 1 }, codec: 'av1', bitDepth: 10, hardware: true, audio: false,
    }, [], join(dir, 'out.mp4'), signal, () => {}, effectPaths('apps/desktop', false))
    expect(invalidate).toHaveBeenCalledWith('av1', hardware, 10)
    if (failure === 'silent 8-bit output') expect(out.warnings[0]).toContain('导出编码或位深错误')
    expect(out.encoder).toBe('libsvtav1')
    expect(out.warnings[0]).toContain('改用软件编码')
    expect((await tools.probe(out.output)).streams[0]).toMatchObject({ codec_name: 'av1', pix_fmt: 'yuv420p10le', nb_frames: '15' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 30000)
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

test('exportGraph generates boolean multi-mask and animated pen polygon expressions cleanly', () => {
  let p = apply(empty, patch(empty, '导入', [{ type: 'addAsset', asset }, ...insert(empty, asset, 0)]))
  const vClip = p.tracks.main.clips[0]
  if (vClip.kind !== 'video') throw Error('video expected')
  p = apply(
    p,
    patch(p, '多蒙版与钢笔关键帧', [
      {
        type: 'replace',
        clip: {
          ...vClip,
          mask: {
            shape: 'pen',
            radius: 0.85,
            feather: 0.05,
            points: [[0.1, 0.1], [0.8, 0.1], [0.8, 0.8]],
            keys: [
              { at: 0, centerX: 0.5, centerY: 0.5, angle: 0, radius: 0.85, feather: 0.05, aspect: 1, points: [[0.1, 0.1], [0.8, 0.1], [0.8, 0.8]] },
              { at: SECOND, centerX: 0.5, centerY: 0.5, angle: 0, radius: 0.85, feather: 0.05, aspect: 1, points: [[0.2, 0.2], [0.9, 0.2], [0.9, 0.9]] },
            ],
            layers: [
              { shape: 'circle', combine: 'subtract', centerX: 0.5, centerY: 0.5, radius: 0.25, feather: 0.05 },
              { shape: 'rect', combine: 'add', centerX: 0.2, centerY: 0.2, radius: 0.3, feather: 0.05 },
            ],
          },
        },
      },
    ]),
  )
  const { graph } = exportGraph(p, options, '.')
  expect(graph).toContain("geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip(max((")
  expect(graph).toContain('*(1-clip((0.250-hypot(')
  expect(graph).toContain('if(lt(T*')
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

test('estimateExport accounts for all shader triggers and scales beyond 60s for long shader clips', () => {
  const longAsset: MediaAsset = { ...asset, durationTicks: 180 * SECOND }
  const base = apply(empty, patch(empty, '长片', [{ type: 'addAsset', asset: longAsset }, ...insert(empty, longAsset, 0)]))
  const clip = base.tracks.main.clips[0]
  if (clip.kind !== 'video') throw Error('video expected')
  const opts = { resolution: 1080 as const, fps: { num: 30, den: 1 }, bitrate: 16, audio: true, hardware: true }
  const plain = estimateExport(base.canvas, [base.tracks], opts)
  const masked = apply(base, patch(base, '蒙版', [replace({ ...clip, mask: { shape: 'circle', radius: 0.7, feather: 0.05 } })]))
  const keyed = apply(base, patch(base, '抠色', [replace({ ...clip, chromaKey: { enabled: true, color: '#00ff00', similarity: 0.2, blend: 0.1 } })]))
  const gpuTr = apply(base, patch(base, '转场', [replace({ ...clip, transitionIn: { type: 'iris', durationTicks: 36000 } })]))
  const shortMasked = apply(base, patch(base, '短蒙版', [replace({
    ...clip, end: 60 * SECOND, out: 60 * SECOND, mask: { shape: 'circle', radius: 0.7, feather: 0.05 },
  })]))
  expect(estimateExport(masked.canvas, [masked.tracks], opts).requiredBytes).toBeGreaterThan(plain.requiredBytes)
  expect(estimateExport(keyed.canvas, [keyed.tracks], opts).requiredBytes).toBeGreaterThan(plain.requiredBytes)
  expect(estimateExport(gpuTr.canvas, [gpuTr.tracks], opts).requiredBytes).toBeGreaterThan(plain.requiredBytes)
  expect(estimateExport(masked.canvas, [masked.tracks], opts).requiredBytes)
    .toBeGreaterThan(estimateExport(shortMasked.canvas, [shortMasked.tracks], opts).requiredBytes * 2)
})

test('shaderFrameSize preserves high-res source detail for crop and zoom without upscaling past native pixels', () => {
  const p = apply(empty, patch(empty, '导入', [{ type: 'addAsset', asset }, ...insert(empty, asset, 0)]))
  const clip = p.tracks.main.clips[0]
  if (clip.kind !== 'video') throw Error('video expected')
  const hd = { width: 1920, height: 1080 }
  const uhd = { width: 3840, height: 2160 }
  expect(shaderFrameSize({ width: 640, height: 360 }, { width: 1280, height: 720 }, clip)).toEqual({ width: 1280, height: 720 })
  expect(shaderFrameSize(uhd, hd, clip)).toEqual(hd)
  expect(shaderFrameSize(uhd, hd, { ...clip, crop: { top: 0.25, right: 0.25, bottom: 0.25, left: 0.25 } })).toEqual(uhd)
  expect(shaderFrameSize(uhd, hd, { ...clip, transform: { ...clip.transform, scale: 2 } })).toEqual(uhd)
  expect(shaderFrameSize(uhd, hd, {
    ...clip,
    keyframes: [
      { at: 0, pose: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 }, easing: 'linear' },
      { at: SECOND, pose: { x: 0, y: 0, scale: 3.5, rotation: 0, opacity: 1 }, easing: 'linear' },
    ],
  })).toEqual(uhd)
})
