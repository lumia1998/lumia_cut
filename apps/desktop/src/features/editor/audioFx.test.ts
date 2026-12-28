import { describe, expect, test, vi } from 'vitest'
import { SECOND } from '@lumia/core-schema'
import { volumeFactorAt } from '@lumia/editor-core'
import { channelMatrixFor, createAudioProcessor, resolveAudioFxParams, scheduleAudioGain, trackBalanceFor } from './audioFx'

describe('WebAudio real-time audio FX parameter parity', () => {
  test('channelMatrixFor mirrors FFmpeg left/right/mono/stereo channelFill', () => {
    expect(channelMatrixFor()).toEqual(channelMatrixFor('stereo'))
    expect(channelMatrixFor('stereo')).toEqual({ ll: 1, lr: 0, rl: 0, rr: 1 })
    expect(channelMatrixFor('left')).toEqual({ ll: 1, lr: 1, rl: 0, rr: 0 })
    expect(channelMatrixFor('right')).toEqual({ ll: 0, lr: 0, rl: 1, rr: 1 })
    expect(channelMatrixFor('mono')).toEqual({ ll: 0.5, lr: 0.5, rl: 0.5, rr: 0.5 })
  })

  test.each([
    [-1, 1, 0],
    [-0.5, 1, 0.5],
    [-0.01, 1, 1],
    [0, 1, 1],
    [0.01, 1, 1],
    [0.3754, 0.625, 1],
    [1, 0, 1],
  ])('track balance %s attenuates only the opposite channel', (pan, left, right) => {
    expect(trackBalanceFor(pan)).toEqual({ left, right })
  })

  test.each([32000, 44100, 48000, 96000])('channel fill alone keeps the full %s Hz input bandwidth', (rate) => {
    const clean = resolveAudioFxParams({ channelFill: 'right' }, rate)
    expect(clean.highpassHz).toBe(0)
    expect(clean.lowpassHz).toBe(rate / 2)
    expect(resolveAudioFxParams({ denoise: true }, rate).lowpassHz).toBeLessThanOrEqual(rate / 2)
  })

  test('FFmpeg aecho applies output gain to both the direct signal and each delayed tap', () => {
    const echo = resolveAudioFxParams({ voice: 'echo' })
    expect(echo.echoDry).toBeCloseTo(0.6)
    expect(echo.echoWet1).toBeCloseTo(0.3375)
    expect(echo.echoWet2).toBeCloseTo(0.1875)
    const robot = resolveAudioFxParams({ voice: 'robot' })
    expect(robot.echoDry).toBeCloseTo(0.704)
    expect(robot.robotWet).toBeCloseTo(0.44)
  })

  test('resolveAudioFxParams mirrors voice presets, EQ, compression, limiter and loudnorm', () => {
    const clean = resolveAudioFxParams(undefined)
    expect(clean.pitchRatio).toBe(1)
    expect(clean.echoWet1).toBe(0)
    expect(clean.compRatio).toBe(1)
    expect(clean.limiterThreshold).toBe(0)
    expect(clean.loudnessTarget).toBeUndefined()

    const echo = resolveAudioFxParams({ voice: 'echo', eq: [3, -2, 4], compression: 4, limiter: -3, loudnorm: true })
    expect(echo.eqLowDb).toBe(3)
    expect(echo.eqMidDb).toBe(-2)
    expect(echo.eqHighDb).toBe(4)
    expect(echo.compRatio).toBe(4)
    expect(echo.limiterThreshold).toBe(-3)
    expect(echo.loudnessTarget).toBe(-16)
    expect(resolveAudioFxParams({ loudnorm: true, limiter: -1 }).limiterThreshold).toBe(-1.5)

    expect(resolveAudioFxParams({ voice: 'deep' }).pitchRatio).toBe(0.78)
    expect(resolveAudioFxParams({ voice: 'chipmunk' }).pitchRatio).toBe(1.38)
    expect(resolveAudioFxParams({ voice: 'robot' }).pitchRatio).toBe(0.92)
    expect(resolveAudioFxParams({ voice: 'telephone' }).highpassHz).toBeGreaterThanOrEqual(350)
    expect(resolveAudioFxParams({ voice: 'telephone' }).lowpassHz).toBeLessThanOrEqual(3200)
    expect(resolveAudioFxParams({ voice: 'radio' }).voicePeakGainDb).toBe(5)
    expect(resolveAudioFxParams({ voice: 'enhance', denoise: true, denoiseStrength: 0.8 }).voiceCompRatio).toBe(3)
  })
})

test('the worklet stays alive through an empty media start and stops after disposal', async () => {
  type Processor = {
    port: { onmessage(): void }
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean
  }
  const register = vi.fn()
  vi.stubGlobal('sampleRate', 48000)
  vi.stubGlobal('registerProcessor', register)
  vi.stubGlobal('AudioWorkletProcessor', class { port = {} })
  try {
    vi.resetModules()
    await import('./audioFx')
    expect(register).toHaveBeenCalledOnce()
    const Processor = register.mock.calls[0][1]
    const effect: Processor = new Processor({ processorOptions: resolveAudioFxParams({ voice: 'echo' }) })
    const output = [new Float32Array(128), new Float32Array(128)]
    expect(effect.process([[]], [output])).toBe(true)
    const input = Float32Array.from({ length: 48000 }, (_, i) => 0.125 * Math.SQRT1_2 * Math.sin(2 * Math.PI * 500 * i / 48000))
    let energy = 0
    for (let i = 0; i < input.length; i += 128) {
      const block = input.subarray(i, i + 128)
      expect(effect.process([[block, block]], [output])).toBe(true)
      if (i >= 24064) for (const value of output[0]) energy += value * value
    }
    expect(Math.sqrt(energy / (48000 - 24064))).toBeCloseTo(0.0703125, 4)
    effect.port.onmessage()
    expect(effect.process([[]], [output])).toBe(false)
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

test('a seek restarts the local volume ramp and multiplies both long fades on the audio clock', () => {
  function gainNode() {
    const gain = {
      cancelScheduledValues: vi.fn().mockReturnThis(),
      setValueAtTime: vi.fn().mockReturnThis(),
      linearRampToValueAtTime: vi.fn().mockReturnThis(),
    }
    return { gain } as unknown as GainNode
  }
  const graph = { gain: gainNode(), fadeIn: gainNode(), fadeOut: gainNode() }
  const clip = {
    start: 10 * SECOND, end: 12 * SECOND,
    volumeKeys: [{ at: 0, value: 0 }, { at: SECOND, value: 1 }, { at: SECOND * 2, value: 0.5 }],
    audioFade: { fadeIn: SECOND, fadeOut: SECOND * 3 },
  }
  const local = SECOND / 2
  scheduleAudioGain(graph, 7, clip, local, SECOND, 0.4, volumeFactorAt(clip.volumeKeys, local))
  expect(graph.gain.gain.setValueAtTime).toHaveBeenCalledWith(0.2, 7)
  expect(graph.gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.4, 7.5)
  expect(graph.gain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.2, 8.5)
  expect(graph.fadeIn.gain.setValueAtTime).toHaveBeenCalledWith(0.5, 7)
  expect(graph.fadeIn.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 7.5)
  expect(graph.fadeOut.gain.setValueAtTime).toHaveBeenCalledWith(0.5, 7)
  expect(graph.fadeOut.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 8.5)
  scheduleAudioGain(graph, 7.5, clip, SECOND, SECOND, 0, 1)
  expect(graph.gain.gain.setValueAtTime).toHaveBeenLastCalledWith(0, 7.5)
  for (const node of Object.values(graph)) expect(node.gain.cancelScheduledValues).toHaveBeenCalledTimes(2)
})

test.each([32000, 44100, 48000, 96000])('normalization and limiting are finite and rate-independent at %s Hz', (rate) => {
  const params = resolveAudioFxParams({ loudnorm: true }, rate)
  const render = createAudioProcessor(params, rate)
  const silence = new Float32Array(rate / 2)
  render(silence, silence.slice())
  expect(silence.every((v) => v === 0)).toBe(true)
  const wave = Float32Array.from({ length: rate }, (_, i) => 0.01 * Math.sin(2 * Math.PI * 1000 * i / rate))
  render(wave, wave.slice())
  const stable = wave.subarray(rate / 2)
  expect(Math.sqrt(stable.reduce((e, s) => e + s ** 2, 0) / stable.length)).toBeCloseTo(0.112, 2)
  const limited = createAudioProcessor(resolveAudioFxParams({ loudnorm: true, limiter: -18 }, rate), rate)
  const loud = wave.map((v) => v * 5)
  limited(loud, loud.slice())
  expect(loud.every((v) => Math.abs(v) <= 10 ** (-18 / 20) + 1e-6)).toBe(true)
})
