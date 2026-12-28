import { describe, expect, test } from 'vitest'
import { channelMatrixFor, resolveAudioFxParams } from './audioFx'

describe('WebAudio real-time audio FX parameter parity', () => {
  test('channelMatrixFor mirrors FFmpeg left/right/mono/stereo channelFill', () => {
    expect(channelMatrixFor('stereo')).toEqual({ ll: 1, lr: 0, rl: 0, rr: 1 })
    expect(channelMatrixFor('left')).toEqual({ ll: 1, lr: 1, rl: 0, rr: 0 })
    expect(channelMatrixFor('right')).toEqual({ ll: 0, lr: 0, rl: 1, rr: 1 })
    expect(channelMatrixFor('mono')).toEqual({ ll: 0.5, lr: 0.5, rl: 0.5, rr: 0.5 })
  })

  test('resolveAudioFxParams mirrors voice presets, EQ, compression, limiter and loudnorm', () => {
    const clean = resolveAudioFxParams(undefined)
    expect(clean.pitchSemitones).toBe(0)
    expect(clean.echoWet1).toBe(0)
    expect(clean.compRatio).toBe(1)
    expect(clean.limiterRatio).toBe(1)

    const echo = resolveAudioFxParams({ voice: 'echo', eq: [3, -2, 4], compression: 4, limiter: -3, loudnorm: true })
    expect(echo.echoDry).toBe(0.8)
    expect(echo.echoWet1).toBeGreaterThan(0.3)
    expect(echo.echoWet2).toBeGreaterThan(0.15)
    expect(echo.eqLowDb).toBe(3)
    expect(echo.eqMidDb).toBe(-2)
    expect(echo.eqHighDb).toBe(4)
    expect(echo.compRatio).toBe(4)
    expect(echo.limiterThreshold).toBe(-3)
    expect(echo.limiterRatio).toBe(20)
    expect(echo.loudnormMakeup).toBeGreaterThan(1)

    expect(resolveAudioFxParams({ voice: 'deep' }).pitchSemitones).toBeLessThan(-3)
    expect(resolveAudioFxParams({ voice: 'chipmunk' }).pitchSemitones).toBeGreaterThan(4)
    expect(resolveAudioFxParams({ voice: 'robot' }).robotWet).toBeGreaterThan(0.4)
    expect(resolveAudioFxParams({ voice: 'telephone' }).highpassHz).toBeGreaterThanOrEqual(350)
    expect(resolveAudioFxParams({ voice: 'telephone' }).lowpassHz).toBeLessThanOrEqual(3200)
    expect(resolveAudioFxParams({ voice: 'radio' }).voicePeakGainDb).toBe(5)
    expect(resolveAudioFxParams({ voice: 'enhance', denoise: true, denoiseStrength: 0.8 }).voiceCompRatio).toBe(3)
  })
})
