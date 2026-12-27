import { randomUUID } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { asset, SECOND, type MediaAsset, type ProxySize } from '@lumia/core-schema'
import { checksum, MediaTools } from './tools'

const images = ['jpg', 'jpeg', 'webp', 'png', 'bmp']
export const formats = [
  ...images,
  'mov',
  'mp4',
  'webm',
  'mkv',
  'avi',
  'm4v',
  'flac',
  'aac',
  'wav',
  'mp3',
  'm4a',
  'ogg',
  'opus',
]
export const inputFile = (file: string) => ['-protocol_whitelist', 'file', '-i', file]
export type Progress = (value: number, stage: string) => void
export const seconds = (ticks: number) => (ticks / SECOND).toFixed(8)

// FFmpeg applies rotation before this filter. Limit the display size, including anamorphic pixels.
const displayWidth = 'iw*if(gt(sar,0),sar,1)'
const landscape = 'gte(' + displayWidth + ',ih)'
export const upscaleFilter = [
  "scale=w='min(2*" + displayWidth + ',if(' + landscape + ",3840,2160))'" +
    ":h='min(2*ih,if(" + landscape + ",2160,3840))'" +
    ':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1:flags=lanczos+accurate_rnd',
  'bilateral=sigmaS=2:sigmaR=0.06',
  'unsharp=5:5:0.75:3:3:0.25',
].join(',')

// Some providers encode a fully opaque RGBA file. Check decoded alpha, including WebP and indexed PNG.
export async function prepareStickerImage(tools: MediaTools, input: string, output: string, signal: AbortSignal) {
  let transparent = false
  let visible = false
  await tools.ffmpeg([
    '-v', 'error', ...inputFile(input),
    '-frames:v', '1', '-pix_fmt', 'rgba', output,
    '-frames:v', '1', '-vf', 'format=rgba,alphaextract', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1',
  ], {
    signal,
    output(chunk) {
      transparent ||= chunk.some((alpha) => alpha < 255)
      visible ||= chunk.some((alpha) => alpha > 0)
    },
  })
  if (!visible) throw Error('生成图片完全透明，请调整提示词重试')
  return transparent
}

export async function withTemp<T>(base: string, action: (dir: string) => Promise<T>) {
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'job-'))
  try {
    return await action(dir)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

export function progressReader(total: number, report: (value: number) => void) {
  let pending = ''
  return (chunk: Buffer) => {
    const lines = (pending + chunk.toString()).split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      if (line.startsWith('out_time_us=')) {
        const value = Number(line.slice(12)) / 1e6 / total
        if (Number.isFinite(value)) report(Math.max(0, Math.min(1, value)))
      }
    }
  }
}

export async function waveform(tools: MediaTools, file: string, length: number, signal: AbortSignal) {
  const peaks = Array<number>(384).fill(0)
  let offset = 0
  await tools.ffmpeg(
    ['-v', 'error', ...inputFile(file), '-vn', '-ac', '1', '-ar', '8000', '-f', 'u8', 'pipe:1'],
    {
      signal,
      output(chunk) {
        for (const sample of chunk) {
          const i = Math.min(383, Math.floor((offset++ * 384) / (length * 8000)))
          peaks[i] = Math.max(peaks[i], Math.abs(sample - 128) / 128)
        }
      },
    },
  )
  return peaks
}

export async function importOne(
  tools: MediaTools,
  directory: string,
  file: string,
  height: ProxySize,
  signal: AbortSignal,
  report: Progress,
): Promise<MediaAsset> {
  const extension = extname(file).slice(1).toLowerCase()
  if (!formats.includes(extension) || !(await stat(file)).isFile()) throw Error('文件类型不支持')
  report(0, '读取 ' + basename(file))
  const probe = await tools.probe(file, signal)
  const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = probe.streams.find((s) => s.codec_type === 'audio')
  const kind = video ? (images.includes(extension) ? 'image' : 'video') : 'audio'
  if (!video && !audio) throw Error('未找到音视频流')
  const length = kind === 'image' ? 5 : Number((video ?? audio)?.duration) || Number(probe.format.duration)
  if (length <= 0 || !Number.isFinite(length)) throw Error('未找到有效时长')
  const [num, den] = (video?.avg_frame_rate ?? '').split('/').map(Number)
  const rotated = Math.abs(video?.side_data_list?.find((s) => s.rotation)?.rotation ?? 0) % 180 === 90
  const hash = await checksum(file, signal)
  const item: MediaAsset = {
    id: randomUUID(),
    name: basename(file),
    sourcePath: file,
    kind,
    hash,
    durationTicks: Math.round(length * SECOND),
    width: rotated ? video?.height : video?.width,
    height: rotated ? video?.width : video?.height,
    fps: kind === 'video' && num > 0 && den > 0 ? { num, den } : undefined,
    hasAudio: !!audio,
  }
  return withTemp(join(directory, 'cache'), async (temp) => {
    const options = { signal, cwd: temp }
    if (video) {
      report(0.08, '生成缩略图')
      const thumb = hash + '.jpg'
      await tools.ffmpeg(
        [
          '-v',
          'error',
          ...inputFile(file),
          '-frames:v',
          '1',
          '-vf',
          'scale=320:180:force_original_aspect_ratio=decrease',
          '-q:v',
          '3',
          thumb,
        ],
        options,
      )
      item.thumbnail = join(directory, 'cache', thumb)
      await rename(join(temp, thumb), item.thumbnail)
    }
    if (audio) {
      report(0.15, '分析波形')
      item.waveform = await waveform(tools, file, length, signal)
    }
    if (kind !== 'image') {
      // Chromium cannot play ProRes. The preview must retain the matte during compositing.
      const transparent = video?.codec_name === 'prores' && video.pix_fmt?.startsWith('yuva')
      const name = hash + '-' + height + (transparent ? '.webm' : video ? '.mp4' : '.m4a')
      const width = (height * 16) / 9
      const canCopy =
        video &&
        video.codec_name === 'h264' &&
        (item.height ?? 0) <= height &&
        (item.width ?? 0) <= width &&
        num / den <= 60 &&
        ['mp4', 'm4v', 'mov'].includes(extension)
      const picture = !video
        ? ['-vn']
        : canCopy
          ? ['-c:v', 'copy']
          : [
              '-vf',
              "scale='min(iw," +
                width +
                ")':'min(ih," +
                height +
                ")':force_original_aspect_ratio=decrease:force_divisible_by=2",
              ...(transparent
                ? ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-deadline', 'realtime',
                    '-cpu-used', '6', '-row-mt', '1', '-b:v', '0', '-crf', '20']
                : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '19']),
              '-g',
              '30',
              '-fpsmax',
              '60',
            ]
      report(0.25, '创建预览代理')
      await tools.ffmpeg(
        [
          '-v',
          'error',
          ...inputFile(file),
          '-map',
          '0:V:0?',
          '-map',
          '0:a:0?',
          ...picture,
          '-c:a',
          transparent ? 'libopus' : 'aac',
          '-b:a',
          '192k',
          ...(transparent ? [] : ['-movflags', '+faststart']),
          '-progress',
          'pipe:1',
          name,
        ],
        {
          ...options,
          output: progressReader(length, (v) => report(0.25 + 0.74 * v, '创建预览代理')),
        },
      )
      item.proxyPath = join(directory, 'proxy', name)
      await rename(join(temp, name), item.proxyPath)
    }
    signal.throwIfAborted()
    return asset.parse(item)
  })
}
