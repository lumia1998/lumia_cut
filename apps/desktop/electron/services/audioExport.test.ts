import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import { SECOND, type Clip, type MediaAsset } from '@lumia/core-schema'
import { apply, createProject, insert, patch, setClipSpeed, speedRamp, uid } from '@lumia/editor-core'
import { createAudioProcessor, resolveAudioFxParams } from '../../src/features/editor/audioFx'
import { exportGraph } from './export'

const rate = 48000
const tone = '0.1*sin(2*PI*1000*t)'
type Sound = Pick<Extract<Clip, { kind: 'audio' }>, 'audioFx' | 'audioFade' | 'volumeKeys'> & {
  wave?: string
  rightWave?: string
  sampleRate?: number
  start?: number
  length?: number
  speed?: number
  curve?: number[]
  gain?: number
  volume?: number
}

// Use the actual clip and mix filters, including sample delays and negotiated
// sample rates. Keep synthetic sources and raw PCM independent of AAC padding.
function render(...sounds: Sound[]) {
  let project = createProject()
  const inputs = new Map<string, string[]>()
  for (const [index, sound] of sounds.entries()) {
    const { wave = tone, rightWave = wave, sampleRate = rate, start = 0, length = 1, speed, curve, gain = 1, volume = 1, ...effects } = sound
    const asset: MediaAsset = {
      id: uid(), kind: 'audio', name: 'tone', sourcePath: index + '.wav',
      hash: String(index).repeat(64), hasAudio: true, durationTicks: Math.round(length * SECOND),
    }
    const ops = insert(project, asset, Math.round(start * SECOND))
    const op = ops.at(-1)
    if (op?.type !== 'insert' || op.clip.kind !== 'audio') throw Error('expected an audio clip')
    Object.assign(op.clip, effects)
    op.clip.transform.volume = volume
    project = apply(project, patch(project, '音频', [
      { type: 'addAsset', asset }, ...ops,
      { type: 'mix', id: op.clip.trackId, gain, pan: 0, solo: false },
    ]))
    if (speed) project = apply(project, patch(project, '变速', setClipSpeed(project, op.clip, speed)))
    if (curve) project = apply(project, patch(project, '曲线变速', speedRamp(project, op.clip, curve)))
    inputs.set(asset.sourcePath, ['-f', 'lavfi', '-i', `aevalsrc=${wave}|${rightWave}:s=${sampleRate}:d=${length}`])
  }
  const options = { resolution: 720 as const, fps: project.fps, bitrate: 8, audio: true, hardware: false }
  const { graph, inputs: sources } = exportGraph(project, options, '.')
  // FFmpeg consumes tracks in lane order, which can differ from insertion order.
  const ordered = sources.flatMap((arg) => inputs.get(arg) ?? [])
  const folder = mkdtempSync(join(tmpdir(), 'lumia-audio-'))
  try {
    const script = join(folder, 'filter.txt')
    writeFileSync(script, graph + ';[out]nullsink')
    const pcm = execFileSync(resolve('vendor/bin/ffmpeg.exe'), [
      '-v', 'error', '-filter_complex_threads', '1', ...ordered, '-/filter_complex', script,
      '-map', '[audio]', '-f', 'f32le', 'pipe:1',
    ], { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 10000, stdio: 'pipe' })
    const samples = new Float32Array(pcm.buffer, pcm.byteOffset, pcm.length / 4)
    expect(samples.every(Number.isFinite)).toBe(true)
    return samples.filter((_, i) => i % 2 === 0)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

function rms(samples: Float32Array, start: number, end: number) {
  const part = samples.subarray(Math.round(start * rate), Math.round(end * rate))
  return Math.sqrt(part.reduce((sum, sample) => sum + sample ** 2, 0) / part.length)
}

function preview(audioFx: Sound['audioFx'], left: Float32Array, right = left.slice()) {
  const process = createAudioProcessor(resolveAudioFxParams(audioFx, rate), rate)
  for (let i = 0; i < left.length; i += 128) {
    process(left.subarray(i, i + 128), right.subarray(i, i + 128))
  }
  expect(left.every(Number.isFinite)).toBe(true)
  return left
}

function sine(hz: number, level: number) {
  return Float32Array.from({ length: rate }, (_, i) => level * Math.sin(2 * Math.PI * hz * i / rate))
}

function amplitude(samples: Float32Array, frequency: number) {
  const step = 2 * Math.PI * frequency / rate
  let re = 0
  let im = 0
  for (let i = rate / 4; i < 3 * rate / 4; i++) {
    re += samples[i] * Math.cos(i * step)
    im += samples[i] * Math.sin(i * step)
  }
  return 4 * Math.hypot(re, im) / rate
}

test('linked compression follows FFmpeg through attack, knee and release on unbalanced inputs', () => {
  const audioFx = { compression: 4 }
  const samples = render({
    wave: 'if(between(t\\,0.2\\,0.5)\\,0.6\\,0.08)*sin(2*PI*1000*t)',
    rightWave: '0.1*sin(2*PI*500*t)', audioFx,
  })
  const input = sine(1000, 0.08).map((v, i) => (i >= rate * 0.2 && i <= rate * 0.5 ? v * 7.5 : v))
  const processed = preview(audioFx, input, sine(500, 0.1))
  expect(rms(processed.map((v, i) => v - samples[i]), 0, 1)).toBeLessThan(0.00001)
})

test.each(['enhance', 'telephone', 'radio'] as const)('%s voice compression precedes EQ and clip dynamics', (voice) => {
  const audioFx = { voice, eq: [1, 6, -3] as [number, number, number], compression: 3.5 }
  const samples = render({ audioFx, wave: '0.4*sin(2*PI*1000*t)' })
  const processed = preview(audioFx, sine(1000, 0.4))
  expect(rms(processed.map((v, i) => v - samples[i]), 0, 1)).toBeLessThan(0.0001)
})

test.each([0.1, 0.6, 1])('denoise strength %s attenuates the floor and keeps the main tone', (denoiseStrength) => {
  const audioFx = { denoise: true, denoiseStrength }
  const samples = render({ audioFx, wave: '0.1*sin(2*PI*1000*t)+0.002*sin(2*PI*3000*t)' })
  const noise = sine(3000, 0.002)
  const processed = preview(audioFx, sine(1000, 0.1).map((v, i) => v + noise[i]))
  for (const result of [processed, samples]) {
    expect(amplitude(result, 1000)).toBeCloseTo(0.1, 2)
    const attenuation = 20 * Math.log10(amplitude(result, 3000) / 0.002)
    expect(Math.abs(attenuation + 10 + denoiseStrength * 20)).toBeLessThan(1)
  }
})

test.each([[500, 0.01], [1000, 0.8], [4000, 0.1]])('K-weighted %s Hz preview tracks R128 on a 32 kHz source', (hz, level) => {
  const audioFx = { loudnorm: true }
  const samples = render({ sampleRate: 32000, wave: level + '*sin(2*PI*' + hz + '*t)', audioFx })
  const processed = preview(audioFx, sine(hz, level))
  expect(Math.abs(rms(processed, 0.4, 0.9) - rms(samples, 0.4, 0.9))).toBeLessThan(0.001)
})

test.each([
  ['deep', 780], ['chipmunk', 1380], ['robot', 920],
] as const)('44.1 kHz %s pitch agrees with export without an opposite-pitch image', (voice, hz) => {
  const audioFx = { voice }
  const samples = render({ audioFx, sampleRate: 44100 })
  const processed = preview(audioFx, sine(1000, 0.1))
  for (const result of [processed, samples]) {
    expect(amplitude(result, hz)).toBeGreaterThan(0.09)
    expect(amplitude(result, 2000 - hz)).toBeLessThan(0.002)
  }
  expect(Math.abs(rms(processed, 0.4, 0.9) - rms(samples, 0.4, 0.9))).toBeLessThan(0.002)
})

test('a normalized 44.1 kHz clip stays at its edit point over a 32 kHz bed, with clip-local keys', () => {
  const samples = render(
    { sampleRate: 32000, length: 3, wave: '0.02*sin(2*PI*500*t)' },
    { sampleRate: 44100, start: 1, audioFx: { loudnorm: true }, gain: 0.8, volume: 0.5,
      volumeKeys: [{ at: 0, value: 0 }, { at: SECOND, value: 1 }] },
  )
  expect(samples.length).toBe(3 * rate)
  const bed = 0.02 * Math.SQRT1_2
  expect(rms(samples, 0.4, 0.9)).toBeCloseTo(bed, 4)
  for (const at of [0.1, 0.5, 0.9]) {
    expect(rms(samples, 1 + at - 0.02, 1 + at + 0.02)).toBeCloseTo(Math.hypot(bed, 0.112 * at * 0.4), 3)
  }
  expect(rms(samples, 2.1, 2.8)).toBeCloseTo(bed, 4)
})

test('short R128 clips keep silence finite and avoid amplifying a sub-gate signal to full scale', () => {
  const audioFx = { loudnorm: true }
  const mix = render({ length: 1 }, { audioFx, wave: '0', length: 1 })
  expect(rms(mix, 0, 1)).toBeCloseTo(0.1 * Math.SQRT1_2, 4)
  const quiet = render({ audioFx, wave: '0.00001*sin(2*PI*1000*t)' })
  expect(rms(quiet, 0.1, 0.9)).toBeLessThan(0.0001)
  expect(rms(render({ audioFx, length: 0.2 }), 0.01, 0.19)).toBeCloseTo(0.112, 2)
})

test('limiter preserves quiet samples and caps loud peaks without a lookahead time shift', () => {
  const audioFx = { limiter: -18 }
  const quiet = render({ audioFx })
  expect(quiet[12]).toBeCloseTo(0.1, 4)
  expect(rms(quiet, 0.2, 0.9)).toBeCloseTo(0.1 * Math.SQRT1_2, 4)
  const loud = render({ audioFx, wave: '0.8*sin(2*PI*1000*t)' })
  expect(Math.max(...loud)).toBeCloseTo(10 ** (-18 / 20), 4)
})

test('denoise preserves the first and last transients at the 48 kHz mix boundary', () => {
  const pulse = render({ wave: 'if(eq(n\\,10)+eq(n\\,47980)\\,0.8\\,0)', audioFx: { denoise: true } })
  expect(pulse.length).toBe(rate)
  expect(pulse.indexOf(Math.max(...pulse.subarray(0, 24000)))).toBe(10)
  expect(pulse.lastIndexOf(Math.max(...pulse.subarray(24000)))).toBe(47980)
})

test('all 512 volume keys compile and interpolate in local time under overlapping fades', () => {
  const volumeKeys = Array.from({ length: 512 }, (_, i) => ({ at: Math.round(i * SECOND / 511), value: i / 511 }))
  const samples = render({ volumeKeys, audioFade: { fadeIn: SECOND, fadeOut: 2 * SECOND } })
  for (const t of [0.1, 0.3, 0.6, 0.9]) {
    const expected = 0.1 * Math.SQRT1_2 * t * t * (1 - t) / 2
    expect(Math.abs(rms(samples, t - 0.005, t + 0.005) - expected)).toBeLessThan(0.00004)
  }
})

test.each(['chipmunk', 'robot'] as const)('one-frame %s at 60 fps retains audible samples', (voice) => {
  const samples = render({ wave: tone, length: 1 / 60, sampleRate: 44100, audioFx: { voice } })
  expect(samples.length).toBe(800)
  expect(rms(samples, 0, 1 / 60)).toBeGreaterThan(0.02)
})

test.each([0.5, 0.75, 1.25])('a single source frame at %sx survives the tempo analysis window', (speed) => {
  const samples = render({ length: 1 / 60, sampleRate: 44100, speed })
  expect(samples.length).toBe(Math.round(1 / speed) * 800)
  expect(rms(samples, 0, 1 / 60)).toBeGreaterThan(0.04)
})

test('opposite speed ramps align two bursts at the same preview time without smearing across tracks', () => {
  // Both curves average 1x, but their source positions at 2 s are 1.375 and 2.625 s.
  const samples = render(
    { length: 4, sampleRate: 44100, curve: [0.5, 1.5], wave: 'between(t\\,1.25\\,1.5)*0.1*sin(2*PI*1000*t)' },
    { length: 4, sampleRate: 32000, curve: [1.5, 0.5], wave: 'between(t\\,2.5\\,2.75)*0.1*sin(2*PI*500*t)' },
  )
  expect(samples.length).toBe(4 * rate)
  expect(rms(samples, 1.95, 2.05)).toBeCloseTo(0.1, 2)
  expect(rms(samples, 1.25, 1.5)).toBeLessThan(0.0001)
  expect(rms(samples, 2.5, 2.75)).toBeLessThan(0.0001)
})
