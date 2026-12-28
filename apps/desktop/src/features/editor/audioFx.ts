import type { ChannelFill, ClipAudioFx, VoicePreset } from '@lumia/core-schema'

/**
 * Computes WebAudio parameters that mirror FFmpeg's `audioFxFilters()` in `export.ts`
 * so preview audio matches exported audio across channelFill, denoise, voice presets,
 * 3-band EQ, compression, brickwall limiter, and loudnorm.
 */
export interface ResolvedAudioFxParams {
  channelMatrix: { ll: number; lr: number; rl: number; rr: number }
  highpassHz: number
  lowpassHz: number
  voicePeakHz: number
  voicePeakQ: number
  voicePeakGainDb: number
  voiceCompThreshold: number
  voiceCompRatio: number
  echoWet1: number
  echoWet2: number
  echoDry: number
  robotWet: number
  pitchSemitones: number
  eqLowDb: number
  eqMidDb: number
  eqHighDb: number
  compThreshold: number
  compRatio: number
  limiterThreshold: number
  limiterRatio: number
  loudnormMakeup: number
}

export function channelMatrixFor(fill?: ChannelFill) {
  switch (fill) {
    case 'left':
      return { ll: 1, lr: 1, rl: 0, rr: 0 }
    case 'right':
      return { ll: 0, lr: 0, rl: 1, rr: 1 }
    case 'mono':
      return { ll: 0.5, lr: 0.5, rl: 0.5, rr: 0.5 }
    default:
      return { ll: 1, lr: 0, rl: 0, rr: 1 }
  }
}

export function resolveAudioFxParams(fx?: ClipAudioFx): ResolvedAudioFxParams {
  const voice: VoicePreset = fx?.voice ?? 'none'
  let highpassHz = fx?.denoise ? 80 + Math.round((fx.denoiseStrength ?? 0.6) * 40) : 20
  let lowpassHz = fx?.denoise ? Math.round(18000 - (fx.denoiseStrength ?? 0.6) * 3500) : 20000
  let voicePeakHz = 3000
  let voicePeakQ = 1.2
  let voicePeakGainDb = 0
  let voiceCompThreshold = 0
  let voiceCompRatio = 1
  let echoWet1 = 0
  let echoWet2 = 0
  let echoDry = 1
  let robotWet = 0
  let pitchSemitones = 0

  switch (voice) {
    case 'enhance':
      highpassHz = Math.max(highpassHz, 85)
      voicePeakHz = 3000
      voicePeakQ = 1.2
      voicePeakGainDb = 4
      voiceCompThreshold = -18
      voiceCompRatio = 3
      break
    case 'deep':
      // Matches FFmpeg asetrate=48000*0.78 (~ -4.3 semitones) without altering playbackRate.
      pitchSemitones = -4.3
      break
    case 'chipmunk':
      // Matches FFmpeg asetrate=48000*1.38 (~ +5.6 semitones) without altering playbackRate.
      pitchSemitones = 5.6
      break
    case 'robot':
      // Matches FFmpeg asetrate*0.92 + aecho=0.8:0.88:12:0.5 metallic comb effect.
      pitchSemitones = -1.4
      robotWet = 0.5
      echoDry = 0.8
      break
    case 'echo':
      // Matches FFmpeg aecho=0.8:0.75:180|320:0.45|0.25
      echoDry = 0.8
      echoWet1 = 0.45 * 0.75
      echoWet2 = 0.25 * 0.75
      break
    case 'telephone':
      highpassHz = Math.max(highpassHz, 350)
      lowpassHz = Math.min(lowpassHz, 3200)
      voiceCompThreshold = -20
      voiceCompRatio = 4
      break
    case 'radio':
      highpassHz = Math.max(highpassHz, 220)
      lowpassHz = Math.min(lowpassHz, 4500)
      voicePeakHz = 1800
      voicePeakQ = 1.5
      voicePeakGainDb = 5
      voiceCompThreshold = -16
      voiceCompRatio = 3.5
      break
  }

  const eq = fx?.eq ?? [0, 0, 0]
  const compActive = !!(fx?.compression && fx.compression > 1.05)
  const limiterActive = fx?.limiter !== undefined && fx.limiter < -0.1
  const loudnorm = !!fx?.loudnorm

  return {
    channelMatrix: channelMatrixFor(fx?.channelFill),
    highpassHz,
    lowpassHz,
    voicePeakHz,
    voicePeakQ,
    voicePeakGainDb,
    voiceCompThreshold,
    voiceCompRatio,
    echoWet1,
    echoWet2,
    echoDry,
    robotWet,
    pitchSemitones,
    eqLowDb: eq[0],
    eqMidDb: eq[1],
    eqHighDb: eq[2],
    compThreshold: compActive ? -20 : 0,
    compRatio: compActive ? Math.max(1, Math.min(20, fx!.compression!)) : 1,
    limiterThreshold: limiterActive ? Math.max(-18, Math.min(0, fx!.limiter!)) : loudnorm ? -1.5 : 0,
    limiterRatio: limiterActive || loudnorm ? 20 : 1,
    loudnormMakeup: loudnorm ? 1.25 : 1,
  }
}

interface PitchShiftStage {
  input: GainNode
  output: GainNode
  dry: GainNode
  wet: GainNode
  modA: OscillatorNode
  modB: OscillatorNode
  depthA: GainNode
  depthB: GainNode
  dispose(): void
}

/**
 * Pure WebAudio dual-tap modulated delay pitch shifter (lip-sync safe: preserves playbackRate).
 */
function createPitchShiftStage(context: AudioContext): PitchShiftStage {
  const input = context.createGain()
  const output = context.createGain()
  const dry = context.createGain()
  const wet = context.createGain()
  dry.gain.value = 1
  wet.gain.value = 0

  const delayA = context.createDelay(0.15)
  const delayB = context.createDelay(0.15)
  delayA.delayTime.value = 0.03
  delayB.delayTime.value = 0.03

  const depthA = context.createGain()
  const depthB = context.createGain()
  depthA.gain.value = 0
  depthB.gain.value = 0

  // Two sawtooth LFOs 180° out of phase via inverted sign + opposing fade windows.
  const modA = context.createOscillator()
  const modB = context.createOscillator()
  modA.type = 'sawtooth'
  modB.type = 'sawtooth'
  modA.frequency.value = 0
  modB.frequency.value = 0

  const wetMixA = context.createGain()
  const wetMixB = context.createGain()
  wetMixA.gain.value = 0.55
  wetMixB.gain.value = 0.55

  modA.connect(depthA).connect(delayA.delayTime)
  modB.connect(depthB).connect(delayB.delayTime)

  input.connect(dry).connect(output)
  input.connect(delayA).connect(wetMixA).connect(wet)
  input.connect(delayB).connect(wetMixB).connect(wet)
  wet.connect(output)

  modA.start()
  modB.start()

  return {
    input,
    output,
    dry,
    wet,
    modA,
    modB,
    depthA,
    depthB,
    dispose() {
      try { modA.stop() } catch { /* ignore */ }
      try { modB.stop() } catch { /* ignore */ }
      modA.disconnect()
      modB.disconnect()
      depthA.disconnect()
      depthB.disconnect()
      delayA.disconnect()
      delayB.disconnect()
      wetMixA.disconnect()
      wetMixB.disconnect()
      dry.disconnect()
      wet.disconnect()
      input.disconnect()
      output.disconnect()
    },
  }
}

export interface AudioFxGraph {
  source: MediaElementAudioSourceNode
  gain: GainNode
  panner: StereoPannerNode
  apply(fx: ClipAudioFx | undefined, trackPan: number): void
  dispose(): void
}

export function createAudioFxGraph(context: AudioContext, media: HTMLMediaElement): AudioFxGraph {
  const source = context.createMediaElementSource(media)

  // 1. Channel fill matrix (stereo / left / right / mono)
  const splitter = context.createChannelSplitter(2)
  const merger = context.createChannelMerger(2)
  const gLL = context.createGain()
  const gLR = context.createGain()
  const gRL = context.createGain()
  const gRR = context.createGain()
  source.connect(splitter)
  splitter.connect(gLL, 0)
  splitter.connect(gLR, 0)
  splitter.connect(gRL, 1)
  splitter.connect(gRR, 1)
  gLL.connect(merger, 0, 0)
  gRL.connect(merger, 0, 0)
  gLR.connect(merger, 0, 1)
  gRR.connect(merger, 0, 1)

  // 2. Denoise + voice tone shaping
  const highpass = context.createBiquadFilter()
  highpass.type = 'highpass'
  highpass.frequency.value = 20
  highpass.Q.value = 0.7

  const lowpass = context.createBiquadFilter()
  lowpass.type = 'lowpass'
  lowpass.frequency.value = 20000
  lowpass.Q.value = 0.7

  const voicePeak = context.createBiquadFilter()
  voicePeak.type = 'peaking'
  voicePeak.frequency.value = 3000
  voicePeak.Q.value = 1.2
  voicePeak.gain.value = 0

  const voiceComp = context.createDynamicsCompressor()
  voiceComp.attack.value = 0.01
  voiceComp.release.value = 0.12

  // 3. Lip-sync safe pitch shift stage (for deep / chipmunk / robot)
  const pitch = createPitchShiftStage(context)

  // 4. Echo & robot comb delay parallel stage
  const fxSum = context.createGain()
  const fxDry = context.createGain()
  const echoDelay1 = context.createDelay(0.6)
  echoDelay1.delayTime.value = 0.18
  const echoGain1 = context.createGain()
  echoGain1.gain.value = 0

  const echoDelay2 = context.createDelay(0.6)
  echoDelay2.delayTime.value = 0.32
  const echoGain2 = context.createGain()
  echoGain2.gain.value = 0

  const robotDelay = context.createDelay(0.1)
  robotDelay.delayTime.value = 0.012
  const robotFeedback = context.createGain()
  robotFeedback.gain.value = 0
  const robotWet = context.createGain()
  robotWet.gain.value = 0
  robotDelay.connect(robotFeedback).connect(robotDelay)

  // 5. 3-band EQ + compressor + brickwall limiter + loudnorm makeup
  const low = context.createBiquadFilter()
  low.type = 'lowshelf'
  low.frequency.value = 120
  const mid = context.createBiquadFilter()
  mid.type = 'peaking'
  mid.frequency.value = 1000
  mid.Q.value = 1.2
  const high = context.createBiquadFilter()
  high.type = 'highshelf'
  high.frequency.value = 6000

  const comp = context.createDynamicsCompressor()
  comp.attack.value = 0.01
  comp.release.value = 0.14

  const makeup = context.createGain()
  makeup.gain.value = 1

  const limiter = context.createDynamicsCompressor()
  limiter.knee.value = 0
  limiter.attack.value = 0.005
  limiter.release.value = 0.05

  const gain = context.createGain()
  const panner = context.createStereoPanner()

  merger.connect(highpass).connect(lowpass).connect(voicePeak).connect(voiceComp).connect(pitch.input)
  pitch.output.connect(fxDry).connect(fxSum)
  pitch.output.connect(echoDelay1).connect(echoGain1).connect(fxSum)
  pitch.output.connect(echoDelay2).connect(echoGain2).connect(fxSum)
  pitch.output.connect(robotDelay).connect(robotWet).connect(fxSum)

  fxSum
    .connect(low)
    .connect(mid)
    .connect(high)
    .connect(comp)
    .connect(makeup)
    .connect(limiter)
    .connect(gain)
    .connect(panner)
    .connect(context.destination)

  return {
    source,
    gain,
    panner,
    apply(fx, trackPan) {
      const p = resolveAudioFxParams(fx)
      gLL.gain.value = p.channelMatrix.ll
      gLR.gain.value = p.channelMatrix.lr
      gRL.gain.value = p.channelMatrix.rl
      gRR.gain.value = p.channelMatrix.rr

      highpass.frequency.value = p.highpassHz
      lowpass.frequency.value = p.lowpassHz
      voicePeak.frequency.value = p.voicePeakHz
      voicePeak.Q.value = p.voicePeakQ
      voicePeak.gain.value = p.voicePeakGainDb
      voiceComp.threshold.value = p.voiceCompThreshold
      voiceComp.ratio.value = p.voiceCompRatio

      if (Math.abs(p.pitchSemitones) > 0.1) {
        const ratio = 2 ** (p.pitchSemitones / 12)
        const windowSec = 0.045
        const freq = Math.abs(1 - ratio) / windowSec
        const sign = ratio > 1 ? -1 : 1
        pitch.dry.gain.value = 0
        pitch.wet.gain.value = 1
        pitch.modA.frequency.value = freq
        pitch.modB.frequency.value = freq
        pitch.depthA.gain.value = sign * windowSec * 0.5
        pitch.depthB.gain.value = -sign * windowSec * 0.5
      } else {
        pitch.dry.gain.value = 1
        pitch.wet.gain.value = 0
        pitch.modA.frequency.value = 0
        pitch.modB.frequency.value = 0
        pitch.depthA.gain.value = 0
        pitch.depthB.gain.value = 0
      }

      fxDry.gain.value = p.echoDry
      echoGain1.gain.value = p.echoWet1
      echoGain2.gain.value = p.echoWet2
      robotWet.gain.value = p.robotWet
      robotFeedback.gain.value = p.robotWet > 0 ? 0.45 : 0

      low.gain.value = p.eqLowDb
      mid.gain.value = p.eqMidDb
      high.gain.value = p.eqHighDb

      comp.threshold.value = p.compThreshold
      comp.ratio.value = p.compRatio

      makeup.gain.value = p.loudnormMakeup
      limiter.threshold.value = p.limiterThreshold
      limiter.ratio.value = p.limiterRatio

      panner.pan.value = Math.max(-1, Math.min(1, trackPan))
    },
    dispose() {
      pitch.dispose()
      source.disconnect()
      splitter.disconnect()
      merger.disconnect()
      gLL.disconnect()
      gLR.disconnect()
      gRL.disconnect()
      gRR.disconnect()
      highpass.disconnect()
      lowpass.disconnect()
      voicePeak.disconnect()
      voiceComp.disconnect()
      fxDry.disconnect()
      echoDelay1.disconnect()
      echoGain1.disconnect()
      echoDelay2.disconnect()
      echoGain2.disconnect()
      robotDelay.disconnect()
      robotFeedback.disconnect()
      robotWet.disconnect()
      fxSum.disconnect()
      low.disconnect()
      mid.disconnect()
      high.disconnect()
      comp.disconnect()
      makeup.disconnect()
      limiter.disconnect()
      gain.disconnect()
      panner.disconnect()
    },
  }
}
