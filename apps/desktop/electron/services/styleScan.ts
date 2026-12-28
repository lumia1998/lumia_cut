import { randomUUID } from 'node:crypto'
import { SECOND, type TechniqueAnnotation } from '@lumia/core-schema'
import { inputFile, waveform } from './media'
import type { MediaTools } from './tools'

export interface ColorFingerprint {
  preset: 'none' | 'cinematic' | 'vivid' | 'warm' | 'cool' | 'bw' | 'vintage' | 'cyber'
  brightness: number
  contrast: number
  saturation: number
  temperature: number
  tint: number
  vignette: number
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
const round3 = (v: number) => Math.round(v * 1000) / 1000

export function fitColorFingerprint(stats: {
  meanLum: number
  stdLum: number
  meanSat: number
  warmth: number
  greenBias: number
  edgeDrop: number
}): ColorFingerprint {
  const brightness = round3(clamp((stats.meanLum - 0.48) * 0.32, -0.22, 0.22))
  const contrast = round3(clamp(1 + (stats.stdLum - 0.21) * 1.35, 0.78, 1.4))
  const saturation = stats.meanSat < 0.06
    ? 0
    : round3(clamp(1 + (stats.meanSat - 0.34) * 1.25, 0.2, 1.6))
  const temperature = round3(clamp(stats.warmth / 95, -0.35, 0.35))
  const tint = round3(clamp(-stats.greenBias / 110, -0.25, 0.25))
  const vignette = round3(clamp((stats.edgeDrop - 0.05) * 1.6, 0, 0.55))

  let preset: ColorFingerprint['preset'] = 'none'
  if (stats.meanSat < 0.06) preset = 'bw'
  else if (temperature > 0.14 && saturation < 0.92 && vignette > 0.12) preset = 'vintage'
  else if (temperature < -0.1 && saturation > 1.2) preset = 'cyber'
  else if (contrast > 1.12 && vignette > 0.12) preset = 'cinematic'
  else if (temperature > 0.14) preset = 'warm'
  else if (temperature < -0.14) preset = 'cool'
  else if (saturation > 1.16) preset = 'vivid'

  return { preset, brightness, contrast, saturation, temperature, tint, vignette }
}

export async function scanStyle(tools: MediaTools, file: string, length: number, audio: boolean, signal: AbortSignal) {
  const width = 48
  const height = 27
  const frames: Buffer[] = []
  await tools.ffmpeg([
    '-v', 'error', ...inputFile(file), '-an', '-vf', `fps=30,scale=${width}:${height}`,
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-frames:v', '450', 'pipe:1',
  ], { signal, output: (chunk) => frames.push(chunk) })
  const bytes = Buffer.concat(frames)
  const stride = width * height * 3
  const count = Math.floor(bytes.length / stride)
  const cuts: number[] = []
  const transitions: number[] = []
  const annotations: TechniqueAnnotation[] = []
  const levels: number[] = []
  let balance = 0
  let greenBias = 0
  let lumSum = 0
  let lumSqSum = 0
  let satSum = 0
  let centerLumSum = 0
  let centerPixels = 0
  let borderLumSum = 0
  let borderPixels = 0
  let totalPixels = 0

  function add(
    atTicks: number,
    category: TechniqueAnnotation['category'],
    technique: string,
    note: string,
    params?: Record<string, string | number | boolean>,
  ) {
    annotations.push({ id: randomUUID(), atTicks, category, technique, ...(params ? { params } : {}), note, source: 'ai' })
  }

  for (let index = 0; index < count; index++) {
    let delta = 0
    let brightness = 0
    const base = index * stride
    const sampleColor = index % 3 === 0
    for (let p = 0; p < width * height; p++) {
      const offset = base + p * 3
      const r = bytes[offset]
      const g = bytes[offset + 1]
      const b = bytes[offset + 2]
      if (index > 0) {
        delta += Math.abs(r - bytes[offset - stride]) + Math.abs(g - bytes[offset + 1 - stride]) + Math.abs(b - bytes[offset + 2 - stride])
      }
      brightness += r + g + b
      balance += r - b
      if (sampleColor) {
        greenBias += g - (r + b) * 0.5
        const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
        const hi = Math.max(r, g, b)
        const lo = Math.min(r, g, b)
        const sat = hi > 0 ? (hi - lo) / hi : 0
        lumSum += lum
        lumSqSum += lum * lum
        satSum += sat
        totalPixels++
        const x = p % width
        const y = Math.floor(p / width)
        const inCenter = x >= width * 0.25 && x < width * 0.75 && y >= height * 0.25 && y < height * 0.75
        if (inCenter) {
          centerLumSum += lum
          centerPixels++
        } else {
          borderLumSum += lum
          borderPixels++
        }
      }
    }
    levels.push(brightness / stride)
    const at = Math.round(index * SECOND / 30)
    if (at >= length) break
    if (delta / stride > 42 && at - (cuts.at(-1) ?? -SECOND) > SECOND / 5) cuts.push(at)
    if (index < 4) continue
    const middle = levels[index - 2]
    const flash = middle > 222 && middle - Math.max(levels[index], levels[index - 4]) > 55
    const black = middle < 25 && Math.min(levels[index], levels[index - 4]) - middle > 55
    if ((flash || black) && at - (transitions.at(-1) ?? -SECOND) > SECOND / 4) {
      const center = Math.round((index - 2) * SECOND / 30)
      transitions.push(center)
      add(
        center,
        'transition',
        flash ? '闪白转场' : '黑场过渡',
        '检测到短暂亮度突变，请复核',
        { preset: flash ? 'fade-white' : 'fade-black', durationMs: flash ? 280 : 420 },
      )
    }
  }
  if (!levels.length) throw Error('未能解码参考画面')
  const warmth = balance / (levels.length * width * height)
  const meanLum = totalPixels ? lumSum / totalPixels : 0.48
  const stdLum = totalPixels ? Math.sqrt(Math.max(0, lumSqSum / totalPixels - meanLum * meanLum)) : 0.21
  const meanSat = totalPixels ? satSum / totalPixels : 0.34
  const avgGreenBias = totalPixels ? greenBias / totalPixels : 0
  const edgeDrop = centerPixels && borderPixels ? centerLumSum / centerPixels - borderLumSum / borderPixels : 0
  const colorFingerprint = fitColorFingerprint({
    meanLum,
    stdLum,
    meanSat,
    warmth,
    greenBias: avgGreenBias,
    edgeDrop,
  })
  const hasDistinctColor =
    colorFingerprint.preset !== 'none' ||
    Math.abs(colorFingerprint.brightness) >= 0.06 ||
    Math.abs(colorFingerprint.contrast - 1) >= 0.1 ||
    Math.abs(colorFingerprint.saturation - 1) >= 0.14 ||
    Math.abs(colorFingerprint.temperature) >= 0.12 ||
    colorFingerprint.vignette >= 0.12
  if (hasDistinctColor) {
    add(
      0,
      'color',
      colorFingerprint.preset === 'bw'
        ? '高反差黑白'
        : colorFingerprint.temperature > 0.12
          ? '暖调'
          : colorFingerprint.temperature < -0.12
            ? '冷调'
            : '像素实测调色',
      `像素统计：亮度 ${colorFingerprint.brightness} / 对比 ${colorFingerprint.contrast} / 饱和 ${colorFingerprint.saturation} / 色温 ${colorFingerprint.temperature}`,
      {
        preset: colorFingerprint.preset,
        brightness: colorFingerprint.brightness,
        contrast: colorFingerprint.contrast,
        saturation: colorFingerprint.saturation,
        temperature: colorFingerprint.temperature,
        tint: colorFingerprint.tint,
        vignette: colorFingerprint.vignette,
      },
    )
  }
  const peaks = audio ? await waveform(tools, file, length / SECOND, signal) : []
  const average = peaks.reduce((sum, value) => sum + value, 0) / Math.max(1, peaks.length)
  const onsets: number[] = []
  for (let index = 2; index < peaks.length; index++) {
    const tick = Math.round(index * length / peaks.length)
    if (peaks[index] > Math.max(0.1, average * 1.6, peaks[index - 2] * 2) &&
      tick - (onsets.at(-1) ?? -SECOND) > SECOND * 0.4) onsets.push(tick)
  }
  const offsetsMs: number[] = []
  for (const cut of cuts) {
    let bestDelta = Infinity
    for (const peak of onsets) {
      const delta = peak - cut
      if (Math.abs(delta) < Math.abs(bestDelta)) bestDelta = delta
    }
    if (Math.abs(bestDelta) < SECOND * 0.15) offsetsMs.push(Math.round((bestDelta * 1000) / SECOND))
  }
  if (offsetsMs.length) {
    offsetsMs.sort((a, b) => a - b)
    const medianOffset = offsetsMs[Math.floor(offsetsMs.length / 2)]
    add(
      cuts[0] ?? 0,
      'sfx',
      '切点重击',
      `${offsetsMs.length} 处切点临近声音峰值（实测中位偏移 ${medianOffset}ms）`,
      { offsetMs: medianOffset },
    )
  }
  if (cuts.length) add(cuts[0], 'cut', '镜头切换', '检测到 ' + cuts.length + ' 个明显画面变化')
  return { cuts, transitions, annotations, onsets, warmth: Math.round(warmth), colorFingerprint }
}

export async function scanCuts(tools: MediaTools, file: string, signal: AbortSignal) {
  const { stdout } = await tools.ffmpeg([
    '-v', 'error', ...inputFile(file), '-an', '-vf',
    "fps=8,scale=160:-2,select='gt(scene,0.28)',metadata=mode=print:file=-", '-f', 'null', '-',
  ], { signal })
  return Array.from(stdout.matchAll(/pts_time:([0-9.]+)/g), (match) => Math.round(Number(match[1]) * SECOND))
}

export function samplingWindows(duration: number, candidates: number[], count: number) {
  const size = Math.min(duration, 8 * SECOND)
  const slots = Math.min(count, Math.max(1, Math.floor(duration / size)))
  const width = duration / slots
  return Array.from({ length: slots }, (_, index) => {
    const begin = Math.round(index * width)
    const last = Math.round((index + 1) * width) - size
    const candidate = candidates.find((point) => point >= begin && point < (index + 1) * width)
    const fallback = index === 0 ? begin : index === slots - 1 ? last : Math.round((begin + last) / 2)
    const startTicks = Math.max(begin, Math.min(candidate ?? fallback, last))
    return { startTicks, endTicks: startTicks + size }
  })
}
