import { randomUUID } from 'node:crypto'
import { SECOND, type TechniqueAnnotation } from '@lumia/core-schema'
import { inputFile, waveform } from './media'
import type { MediaTools } from './tools'

export async function scanStyle(tools: MediaTools, file: string, length: number, audio: boolean, signal: AbortSignal) {
  const frames: Buffer[] = []
  await tools.ffmpeg([
    '-v', 'error', ...inputFile(file), '-an', '-vf', 'fps=30,scale=48:27',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-frames:v', '450', 'pipe:1',
  ], { signal, output: (chunk) => frames.push(chunk) })
  const bytes = Buffer.concat(frames)
  const stride = 48 * 27 * 3
  const count = Math.floor(bytes.length / stride)
  const cuts: number[] = []
  const transitions: number[] = []
  const annotations: TechniqueAnnotation[] = []
  const levels: number[] = []
  let balance = 0
  function add(atTicks: number, category: TechniqueAnnotation['category'], technique: string, note: string) {
    annotations.push({ id: randomUUID(), atTicks, category, technique, note, source: 'ai' })
  }
  for (let index = 0; index < count; index++) {
    let delta = 0
    let brightness = 0
    for (let offset = index * stride; offset < (index + 1) * stride; offset++) {
      if (index > 0) delta += Math.abs(bytes[offset] - bytes[offset - stride])
      brightness += bytes[offset]
      if (offset % 3 === 0) balance += bytes[offset] - bytes[offset + 2]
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
      add(center, 'transition', flash ? '闪白转场' : '黑场过渡', '检测到短暂亮度突变，请复核')
    }
  }
  if (!levels.length) throw Error('未能解码参考画面')
  const warmth = balance / (levels.length * stride / 3)
  if (Math.abs(warmth) > 22) add(0, 'color', warmth > 0 ? '暖调' : '冷调', '根据整段红蓝通道均值估计')
  const peaks = audio ? await waveform(tools, file, length / SECOND, signal) : []
  const average = peaks.reduce((sum, value) => sum + value, 0) / Math.max(1, peaks.length)
  const onsets: number[] = []
  for (let index = 2; index < peaks.length; index++) {
    const tick = Math.round(index * length / peaks.length)
    if (peaks[index] > Math.max(0.1, average * 1.6, peaks[index - 2] * 2) &&
      tick - (onsets.at(-1) ?? -SECOND) > SECOND * 0.4) onsets.push(tick)
  }
  const sync = cuts.filter((cut) => onsets.some((peak) => Math.abs(peak - cut) < SECOND * 0.11))
  if (sync.length) add(sync[0], 'sfx', '切点重击', sync.length + ' 处切点临近声音峰值')
  if (cuts.length) add(cuts[0], 'cut', '镜头切换', '检测到 ' + cuts.length + ' 个明显画面变化')
  return { cuts, transitions, annotations, onsets, warmth: Math.round(warmth) }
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
