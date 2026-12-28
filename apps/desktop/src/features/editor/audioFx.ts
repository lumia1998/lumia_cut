/// <reference types="vite/client" />
import type { ChannelFill, Clip, ClipAudioFx, VoicePreset } from '@lumia/core-schema'

/**
 * Preview uses the exporter's channel routing and filter targets. The real-time
 * denoise, pitch, dynamics and loudness stages approximate their FFmpeg equivalents.
 */
export interface ResolvedAudioFxParams {
  channelMatrix: { ll: number; lr: number; rl: number; rr: number }
  noiseReductionDb: number
  highpassHz: number
  lowpassHz: number
  voicePeakHz: number
  voicePeakQ: number
  voicePeakGainDb: number
  voiceCompThreshold: number
  voiceCompRatio: number
  voiceAttackMs: number
  voiceReleaseMs: number
  echoWet1: number
  echoWet2: number
  echoDry: number
  robotWet: number
  pitchRatio: number
  eqLowDb: number
  eqMidDb: number
  eqHighDb: number
  compThreshold: number
  compRatio: number
  limiterThreshold: number
  loudnessTarget?: number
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

// Export applies a linear track balance after clip effects, with a 1% dead zone.
export function trackBalanceFor(trackPan: number) {
  const pan = Math.abs(trackPan) > 0.01 ? Math.max(-1, Math.min(1, trackPan)) : 0
  return {
    left: Number(Math.min(1, 1 - pan).toFixed(3)),
    right: Number(Math.min(1, 1 + pan).toFixed(3)),
  }
}

export function resolveAudioFxParams(fx?: ClipAudioFx, sampleRate = 48000): ResolvedAudioFxParams {
  const voice: VoicePreset = fx?.voice ?? 'none'
  const nyquist = sampleRate / 2
  let highpassHz = 0
  let lowpassHz = nyquist
  let voicePeakHz = 3000
  let voicePeakQ = 1.2
  let voicePeakGainDb = 0
  let voiceCompThreshold = 0
  let voiceCompRatio = 1
  let echoWet1 = 0
  let echoWet2 = 0
  let echoDry = 1
  let robotWet = 0
  let pitchRatio = 1

  switch (voice) {
    case 'enhance':
      highpassHz = 85
      voicePeakHz = 3000
      voicePeakQ = 1.2
      voicePeakGainDb = 4
      voiceCompThreshold = -18
      voiceCompRatio = 3
      break
    case 'deep':
      pitchRatio = 0.78
      break
    case 'chipmunk':
      pitchRatio = 1.38
      break
    case 'robot':
      // Matches FFmpeg asetrate*0.92 + aecho=0.8:0.88:12:0.5 metallic comb effect.
      pitchRatio = 0.92
      robotWet = 0.5 * 0.88
      echoDry = 0.8 * 0.88
      break
    case 'echo':
      // Matches FFmpeg aecho=0.8:0.75:180|320:0.45|0.25
      echoDry = 0.8 * 0.75
      echoWet1 = 0.45 * 0.75
      echoWet2 = 0.25 * 0.75
      break
    case 'telephone':
      highpassHz = 350
      lowpassHz = 3200
      voiceCompThreshold = -20
      voiceCompRatio = 4
      break
    case 'radio':
      highpassHz = 220
      lowpassHz = 4500
      voicePeakHz = 1800
      voicePeakQ = 1.5
      voicePeakGainDb = 5
      voiceCompThreshold = -16
      voiceCompRatio = 3.5
      break
  }

  const eq = fx?.eq ?? [0, 0, 0]
  const compression = fx?.compression ?? 1
  const limiter = fx?.limiter ?? 0

  return {
    channelMatrix: channelMatrixFor(fx?.channelFill),
    noiseReductionDb: fx?.denoise ? Math.round(10 + (fx.denoiseStrength ?? 0.6) * 20) : 0,
    highpassHz,
    lowpassHz: Math.min(nyquist, lowpassHz),
    voicePeakHz,
    voicePeakQ,
    voicePeakGainDb,
    voiceCompThreshold,
    voiceCompRatio,
    voiceAttackMs: voice === 'enhance' ? 10 : 20,
    voiceReleaseMs: voice === 'enhance' ? 120 : 250,
    echoWet1,
    echoWet2,
    echoDry,
    robotWet,
    pitchRatio,
    eqLowDb: eq[0],
    eqMidDb: eq[1],
    eqHighDb: eq[2],
    compThreshold: -20,
    compRatio: compression > 1.05 ? Number(compression.toFixed(2)) : 1,
    limiterThreshold: Math.min(limiter < -0.1 ? limiter : 0, fx?.loudnorm ? -1.5 : 0),
    loudnessTarget: fx?.loudnorm ? -16 : undefined,
  }
}

type StereoBlock = (left: Float32Array, right: Float32Array) => void

function biquad(b0: number, b1: number, b2: number, a1: number, a2: number) {
  let x1 = 0
  let x2 = 0
  return (input: number) => {
    const output = b0 * input + x1
    x1 = b1 * input - a1 * output + x2
    x2 = b2 * input - a2 * output
    return output
  }
}

function equalizer(rate: number, hz: number, type: 'highpass' | 'lowpass' | 'peaking', q = Math.SQRT1_2, db = 0): StereoBlock {
  const omega = 2 * Math.PI * hz / rate
  const cos = Math.cos(omega)
  const alpha = Math.sin(omega) / (2 * q)
  const gain = 10 ** (db / 40)
  const a0 = 1 + alpha / gain
  const sign = type === 'highpass' ? -1 : 1
  const b0 = type === 'peaking' ? 1 + alpha * gain : (1 - sign * cos) / 2
  const b1 = type === 'peaking' ? -2 * cos : 2 * sign * b0
  const b2 = type === 'peaking' ? 1 - alpha * gain : b0
  const filter = () => biquad(b0 / a0, b1 / a0, b2 / a0, -2 * cos / a0, (1 - alpha / gain) / a0)
  const l = filter()
  const r = filter()
  return (left, right) => {
    for (let i = 0; i < left.length; i++) {
      left[i] = l(left[i])
      right[i] = r(right[i])
    }
  }
}

// FFmpeg acompressor defaults to linked average detection, RMS and a soft
// knee of sqrt(8). DynamicsCompressorNode also applies unwanted makeup gain.
function compressor(rate: number, threshold: number, ratio: number, attackMs: number, releaseMs: number): StereoBlock {
  const attack = Math.min(1, 4000 / (attackMs * rate))
  const release = Math.min(1, 4000 / (releaseMs * rate))
  const width = 20 * Math.log10(Math.sqrt(8))
  const onset = 10 ** ((threshold - width / 2) / 10)
  let envelope = 0
  return (left, right) => {
    for (let i = 0; i < left.length; i++) {
      const power = ((Math.abs(left[i]) + Math.abs(right[i])) / 2) ** 2
      envelope += (power - envelope) * (power > envelope ? attack : release)
      if (envelope <= onset) continue
      const over = 10 * Math.log10(envelope) - threshold
      const reduction = over >= width / 2 ? over : (over + width / 2) ** 2 / (2 * width)
      const gain = 10 ** (-reduction * (1 - 1 / ratio) / 20)
      left[i] *= gain
      right[i] *= gain
    }
  }
}

// BS.1770 K-weighting at the actual context rate.
function kWeight(rate: number) {
  const k = Math.tan(Math.PI * 1681.974450955533 / rate)
  const q = 0.7071752369554196
  const high = 10 ** (3.999843853973347 / 20)
  const band = high ** 0.4996667741545416
  const a = 1 + k / q + k * k
  const shelf = biquad((high + band * k / q + k * k) / a, 2 * (k * k - high) / a,
    (high - band * k / q + k * k) / a, 2 * (k * k - 1) / a, (1 - k / q + k * k) / a)
  const h = Math.tan(Math.PI * 38.13547087602444 / rate)
  const damping = h / 0.5003270373238773
  const b = 1 + damping + h * h
  const highpass = biquad(1, -2, 1, 2 * (h * h - 1) / b, (1 - damping + h * h) / b)
  return (value: number) => highpass(shelf(value))
}

function normalizeLoudness(rate: number, target: number): StereoBlock {
  const l = kWeight(rate)
  const r = kWeight(rate)
  // Estimate momentary loudness from the most recent 400 ms of active sound.
  // Exclude silence, including the lead-in while an element is buffering.
  const block = Math.round(rate * 0.01)
  const history = new Float64Array(40)
  const smooth = 1 - Math.exp(-1 / (0.01 * rate))
  let energy = 0
  let count = 0
  let cursor = 0
  let filled = 0
  let sum = 0
  let gain = 1
  let desired = 1
  return (left, right) => {
    for (let i = 0; i < left.length; i++) {
      energy += l(left[i]) ** 2 + r(right[i]) ** 2
      if (++count === block) {
        const power = energy / block
        if (power > 10 ** ((-70 + 0.691) / 10)) {
          sum += power - history[cursor]
          history[cursor] = power
          cursor = (cursor + 1) % history.length
          filled = Math.min(filled + 1, history.length)
          const loudness = -0.691 + 10 * Math.log10(sum / filled)
          desired = 10 ** ((target - loudness) / 20)
        } else {
          desired = 1
        }
        energy = 0
        count = 0
      }
      gain += (desired - gain) * smooth
      left[i] *= gain
      right[i] *= gain
    }
  }
}

function peakLimiter(rate: number, threshold: number): StereoBlock {
  const limit = 10 ** (threshold / 20)
  const release = Math.exp(-1 / (rate * 0.05))
  let gain = 1
  return (left, right) => {
    for (let i = 0; i < left.length; i++) {
      const peak = Math.max(Math.abs(left[i]), Math.abs(right[i]))
      gain = Math.min(1 - (1 - gain) * release, peak > limit ? limit / peak : 1)
      left[i] *= gain
      right[i] *= gain
    }
  }
}

// Two overlapping sine windows have unit summed power. Reuse all FFT
// buffers between render quanta so processing never allocates per sample.
function spectralDenoise(reductionDb: number): StereoBlock {
  const size = 512
  const hop = size / 2
  const floor = 10 ** (-reductionDb / 20)
  // The exporter's white noise profile (afftdn nf=-25) attenuates a
  // steady sinusoid below about -46 dBFS to the selected reduction floor.
  const noisePower = (0.0046 * size / Math.PI) ** 2
  const window = new Float32Array(size)
  const reversed = new Uint16Array(size)
  const cos = new Float32Array(hop)
  const sin = new Float32Array(hop)
  for (let i = 0; i < size; i++) {
    window[i] = Math.sin(Math.PI * i / size)
    reversed[i] = (reversed[i >> 1] >> 1) | ((i & 1) * hop)
    if (i < hop) {
      cos[i] = Math.cos(2 * Math.PI * i / size)
      sin[i] = Math.sin(2 * Math.PI * i / size)
    }
  }
  const real = new Float32Array(size)
  const imag = new Float32Array(size)
  function transform(inverse: boolean) {
    for (let i = 0; i < size; i++) {
      const j = reversed[i]
      if (j <= i) continue
      const re = real[i]
      const im = imag[i]
      real[i] = real[j]
      imag[i] = imag[j]
      real[j] = re
      imag[j] = im
    }
    for (let half = 1; half < size; half *= 2) {
      const stride = hop / half
      for (let base = 0; base < size; base += 2 * half) {
        for (let j = 0; j < half; j++) {
          const a = base + j
          const b = a + half
          const c = cos[j * stride]
          const s = inverse ? sin[j * stride] : -sin[j * stride]
          const re = c * real[b] - s * imag[b]
          const im = s * real[b] + c * imag[b]
          real[b] = real[a] - re
          imag[b] = imag[a] - im
          real[a] += re
          imag[a] += im
        }
      }
    }
  }
  function channel() {
    const frame = new Float32Array(size)
    const tail = new Float32Array(hop)
    const output = new Float32Array(hop)
    let pos = 0
    return (samples: Float32Array) => {
      for (let i = 0; i < samples.length; i++) {
        frame[hop + pos] = samples[i]
        samples[i] = output[pos]
        if (++pos < hop) continue
        pos = 0
        for (let j = 0; j < size; j++) real[j] = frame[j] * window[j]
        frame.copyWithin(0, hop)
        imag.fill(0)
        transform(false)
        for (let j = 0; j < size; j++) {
          const power = real[j] ** 2 + imag[j] ** 2
          const gain = power > noisePower ? Math.max(floor, 1 - noisePower / power) : floor
          real[j] *= gain
          imag[j] *= gain
        }
        transform(true)
        for (let j = 0; j < hop; j++) {
          output[j] = tail[j] + real[j] * window[j] / size
          tail[j] = real[j + hop] * window[j + hop] / size
        }
      }
    }
  }
  const l = channel()
  const r = channel()
  return (left, right) => {
    l(left)
    r(right)
  }
}

// Both read heads move at the requested rate. At the end of each grain,
// align the next head to the waveform before fading across, keeping the
// stereo channels locked together and avoiding an opposite-pitch image.
function pitchShift(rate: number, ratio: number): StereoBlock {
  const length = Math.round(0.05 * rate)
  const l = new Float32Array(length)
  const r = new Float32Array(length)
  const overlap = Math.round(0.005 * rate)
  const span = Math.round(0.02 * rate)
  const radius = Math.round(0.004 * rate)
  const up = ratio > 1
  let write = 0
  let delay = up ? Math.round(0.012 * rate) : 0
  let shift = 0
  let fade = 0

  function align() {
    const anchor = write + length - Math.round(delay)
    const jump = up ? span : -span
    let best = jump
    let minimum = Infinity
    for (let d = jump - radius; d <= jump + radius; d++) {
      let error = 0
      for (let j = 0; j < overlap; j += 4) {
        const a = (anchor - j) % length
        const b = (anchor - j - d) % length
        error += (l[a] - l[b]) ** 2 + (r[a] - r[b]) ** 2
        if (error >= minimum) break
      }
      if (error < minimum) {
        minimum = error
        best = d
      }
    }
    return best
  }

  function read(data: Float32Array, at: number) {
    const index = Math.floor(at)
    const value = data[index % length]
    return value + (data[(index + 1) % length] - value) * (at - index)
  }

  return (left, right) => {
    for (let i = 0; i < left.length; i++) {
      l[write] = left[i]
      r[write] = right[i]
      if (!fade && (up ? delay < rate * 0.006 : delay > rate * 0.03)) {
        shift = align()
        fade = overlap
      }
      const at = write + length - delay
      left[i] = read(l, at)
      right[i] = read(r, at)
      if (fade) {
        const mix = 1 - fade / overlap
        left[i] += (read(l, at - shift) - left[i]) * mix
        right[i] += (read(r, at - shift) - right[i]) * mix
        if (--fade === 0) delay += shift
      }
      write = (write + 1) % length
      delay += 1 - ratio
    }
  }
}

function echo(rate: number, p: ResolvedAudioFxParams): StereoBlock {
  const first = Math.round(rate * (p.robotWet ? 0.012 : 0.18))
  const length = p.robotWet ? first : Math.round(rate * 0.32)
  const wet = p.robotWet || p.echoWet1
  const l = new Float32Array(length)
  const r = new Float32Array(length)
  let pos = 0
  return (left, right) => {
    for (let i = 0; i < left.length; i++) {
      const tap = (pos + length - first) % length
      const a = left[i]
      const b = right[i]
      left[i] = a * p.echoDry + l[tap] * wet + l[pos] * p.echoWet2
      right[i] = b * p.echoDry + r[tap] * wet + r[pos] * p.echoWet2
      l[pos] = a
      r[pos] = b
      pos = (pos + 1) % length
    }
  }
}

export function createAudioProcessor(p: ResolvedAudioFxParams, rate: number): StereoBlock {
  const stages: StereoBlock[] = []
  if (p.noiseReductionDb) {
    stages.push(equalizer(rate, 80, 'highpass'), spectralDenoise(p.noiseReductionDb))
  }
  if (p.highpassHz) stages.push(equalizer(rate, p.highpassHz, 'highpass'))
  if (p.lowpassHz < rate / 2) stages.push(equalizer(rate, p.lowpassHz, 'lowpass'))
  if (p.voicePeakGainDb) stages.push(equalizer(rate, p.voicePeakHz, 'peaking', p.voicePeakQ, p.voicePeakGainDb))
  if (p.voiceCompRatio > 1) {
    stages.push(compressor(rate, p.voiceCompThreshold, p.voiceCompRatio, p.voiceAttackMs, p.voiceReleaseMs))
  }
  if (p.pitchRatio !== 1) stages.push(pitchShift(rate, p.pitchRatio))
  if (p.echoWet1 || p.robotWet) stages.push(echo(rate, p))
  if (Math.abs(p.eqLowDb) > 0.1) stages.push(equalizer(rate, 120, 'peaking', 1, p.eqLowDb))
  if (Math.abs(p.eqMidDb) > 0.1) stages.push(equalizer(rate, 1000, 'peaking', 1.2, p.eqMidDb))
  if (Math.abs(p.eqHighDb) > 0.1) stages.push(equalizer(rate, 6000, 'peaking', 1, p.eqHighDb))
  if (p.compRatio > 1) stages.push(compressor(rate, p.compThreshold, p.compRatio, 10, 140))
  if (p.loudnessTarget !== undefined) stages.push(normalizeLoudness(rate, p.loudnessTarget))
  if (p.limiterThreshold < 0) stages.push(peakLimiter(rate, p.limiterThreshold))
  return (left, right) => {
    for (const stage of stages) stage(left, right)
  }
}

// Vite also emits this module as a same-origin worklet. Only type imports
// belong at the top: the audio rendering thread has no DOM or React runtime.
declare const sampleRate: number
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: new (options: AudioWorkletNodeOptions) => AudioWorkletProcessor): void

const processorName = 'lumia-clip-fx'
if (typeof registerProcessor === 'function') {
  registerProcessor(processorName, class extends AudioWorkletProcessor {
    private readonly render: StereoBlock
    private active = true

    constructor(options: AudioWorkletNodeOptions) {
      super()
      this.render = createAudioProcessor(options.processorOptions as ResolvedAudioFxParams, sampleRate)
      this.port.onmessage = () => { this.active = false }
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]) {
      const [left, right] = outputs[0]
      if (inputs[0].length) {
        left.set(inputs[0][0])
        right.set(inputs[0][1] ?? inputs[0][0])
        this.render(left, right)
      }
      // Chromium stops invoking process after false, even on a silent
      // first quantum while the media element is starting or seeking.
      return this.active
    }
  })
}

const loaded = new WeakSet<AudioContext>()
export function prepareAudioFx(context: AudioContext, url: string) {
  void context.audioWorklet?.addModule(url).then(() => loaded.add(context)).catch(() => {
    // Older hosts can use the block callback below.
  })
}

function processorNode(context: AudioContext, p: ResolvedAudioFxParams) {
  if (loaded.has(context)) {
    return new AudioWorkletNode(context, processorName, {
      channelCount: 2, channelCountMode: 'explicit', outputChannelCount: [2], processorOptions: p,
    })
  }
  // Also covers playback started before the module finished loading.
  const node = context.createScriptProcessor(512, 2, 2)
  const render = createAudioProcessor(p, context.sampleRate)
  node.onaudioprocess = ({ inputBuffer, outputBuffer }) => {
    const left = outputBuffer.getChannelData(0)
    const right = outputBuffer.getChannelData(1)
    left.set(inputBuffer.getChannelData(0))
    right.set(inputBuffer.getChannelData(1))
    render(left, right)
  }
  return node
}

export interface AudioFxGraph {
  source: MediaElementAudioSourceNode
  gain: GainNode
  fadeIn: GainNode
  fadeOut: GainNode
  panner: StereoPannerNode
  apply(fx: ClipAudioFx | undefined, trackPan: number): void
  dispose(): void
}

// Separate ramps multiply even when both fades and a key interval overlap.
// Schedule them on the audio clock so video frames never quantize the gain.
export function scheduleAudioGain(
  graph: Pick<AudioFxGraph, 'gain' | 'fadeIn' | 'fadeOut'>,
  now: number,
  clip: Pick<Extract<Clip, { kind: 'audio' }>, 'start' | 'end' | 'volumeKeys' | 'audioFade'>,
  local: number,
  ticksPerSecond: number,
  volume: number,
  initialFactor: number,
) {
  const remaining = Math.max(0, clip.end - clip.start - local)
  const end = now + remaining / ticksPerSecond
  const fadeIn = clip.audioFade?.fadeIn ?? 0
  const fadeOut = clip.audioFade?.fadeOut ?? 0
  const gain = graph.gain.gain.cancelScheduledValues(0)
  const up = graph.fadeIn.gain.cancelScheduledValues(0)
  const down = graph.fadeOut.gain.cancelScheduledValues(0)
  gain.setValueAtTime(remaining ? volume * initialFactor : 0, now)
  up.setValueAtTime(fadeIn ? Math.min(1, local / fadeIn) : 1, now)
  down.setValueAtTime(fadeOut ? Math.min(1, remaining / fadeOut) : 1, now)
  if (!remaining || volume <= 0) return
  for (const key of clip.volumeKeys ?? []) {
    if (key.at > local) gain.linearRampToValueAtTime(volume * key.value, now + (key.at - local) / ticksPerSecond)
  }
  if (local < fadeIn) up.linearRampToValueAtTime(1, now + (fadeIn - local) / ticksPerSecond)
  if (fadeOut > 0) {
    if (remaining > fadeOut) down.setValueAtTime(1, end - fadeOut / ticksPerSecond)
    down.linearRampToValueAtTime(0, end)
  } else {
    down.setValueAtTime(0, end)
  }
}

export function createAudioFxGraph(context: AudioContext, media: HTMLMediaElement): AudioFxGraph {
  const source = context.createMediaElementSource(media)

  // A centered stereo panner gives mono each side at 1/√2, like FFmpeg's
  // stereo conversion. Native stereo passes through with independent channels.
  // A splitter alone pads the missing right channel of a mono source with zero.
  const panner = context.createStereoPanner()
  panner.pan.value = 0

  // 1. Channel fill matrix (stereo / left / right / mono)
  const splitter = context.createChannelSplitter(2)
  const merger = context.createChannelMerger(2)
  const gLL = context.createGain()
  const gLR = context.createGain()
  const gRL = context.createGain()
  const gRR = context.createGain()
  source.connect(panner).connect(splitter)
  splitter.connect(gLL, 0)
  splitter.connect(gLR, 0)
  splitter.connect(gRL, 1)
  splitter.connect(gRR, 1)
  gLL.connect(merger, 0, 0)
  gRL.connect(merger, 0, 0)
  gLR.connect(merger, 0, 1)
  gRR.connect(merger, 0, 1)

  let processor: AudioWorkletNode | ScriptProcessorNode | undefined
  function disconnectFx() {
    merger.disconnect()
    if (!processor) return
    if ('onaudioprocess' in processor) processor.onaudioprocess = null
    else {
      processor.port.postMessage('dispose')
      processor.port.close()
    }
    processor.disconnect()
    processor = undefined
  }

  const fadeIn = context.createGain()
  const fadeOut = context.createGain()
  const gain = context.createGain()
  // Balance attenuates one output without mixing its signal into the other.
  const balanceSplit = context.createChannelSplitter(2)
  const leftGain = context.createGain()
  const rightGain = context.createGain()
  const output = context.createChannelMerger(2)

  gain.connect(fadeIn).connect(fadeOut).connect(balanceSplit)
  balanceSplit.connect(leftGain, 0).connect(output, 0, 0)
  balanceSplit.connect(rightGain, 1).connect(output, 0, 1)
  output.connect(context.destination)

  return {
    source,
    gain,
    fadeIn,
    fadeOut,
    panner,
    apply(fx, trackPan) {
      const p = resolveAudioFxParams(fx, context.sampleRate)
      gLL.gain.value = p.channelMatrix.ll
      gLR.gain.value = p.channelMatrix.lr
      gRL.gain.value = p.channelMatrix.rl
      gRR.gain.value = p.channelMatrix.rr

      disconnectFx()
      if (p.noiseReductionDb || (fx?.voice && fx.voice !== 'none') || fx?.eq?.some((db) => Math.abs(db) > 0.1) ||
          p.compRatio > 1 || p.limiterThreshold < 0) {
        processor = processorNode(context, p)
        merger.connect(processor).connect(gain)
      } else {
        merger.connect(gain)
      }
      const balance = trackBalanceFor(trackPan)
      leftGain.gain.value = balance.left
      rightGain.gain.value = balance.right
    },
    dispose() {
      disconnectFx()
      source.disconnect()
      panner.disconnect()
      splitter.disconnect()
      gLL.disconnect()
      gLR.disconnect()
      gRL.disconnect()
      gRR.disconnect()
      fadeIn.disconnect()
      fadeOut.disconnect()
      gain.disconnect()
      balanceSplit.disconnect()
      leftGain.disconnect()
      rightGain.disconnect()
      output.disconnect()
    },
  }
}
