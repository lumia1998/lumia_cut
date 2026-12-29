import { randomUUID } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises'
import { asset, SECOND, type MediaAsset, type ProxySize } from '@lumia/core-schema'
import { checksum, MediaTools, type Probe } from './tools'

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

const waveformCache = new Map<string, number[]>()
const MAX_WAVEFORM_CACHE = 2000
const fileMetaCache = new Map<string, { size: number; mtimeMs: number; probe: Probe; hash: string }>()
const MAX_META_CACHE = 2000
const inFlightArtifacts = new Map<string, Promise<void>>()

async function hasCachedFile(path: string) {
  const info = await stat(path).catch(() => null)
  return Boolean(info?.isFile() && info.size > 0)
}

async function runExclusiveArtifact(targetPath: string, build: () => Promise<void>) {
  if (await hasCachedFile(targetPath)) return
  const existing = inFlightArtifacts.get(targetPath)
  if (existing) {
    await existing
    if (await hasCachedFile(targetPath)) return
  }
  const task = build()
  inFlightArtifacts.set(targetPath, task)
  try {
    await task
  } finally {
    if (inFlightArtifacts.get(targetPath) === task) inFlightArtifacts.delete(targetPath)
  }
}

export async function waveform(tools: MediaTools, file: string, length: number, signal: AbortSignal) {
  const total = Math.max(1, length * 8000)
  const bucketEnds = new Int32Array(384)
  for (let b = 0; b < 383; b++) bucketEnds[b] = Math.ceil(((b + 1) * total) / 384)
  bucketEnds[383] = 0x7fffffff
  const intPeaks = new Uint8Array(384)
  let offset = 0
  let bucket = 0
  await tools.ffmpeg(
    ['-v', 'error', ...inputFile(file), '-vn', '-ac', '1', '-ar', '8000', '-f', 'u8', 'pipe:1'],
    {
      signal,
      output(chunk) {
        let pos = 0
        const len = chunk.length
        while (pos < len) {
          while (bucket < 383 && offset >= bucketEnds[bucket]) bucket++
          const limit = bucket === 383 ? len : Math.min(len, pos + (bucketEnds[bucket] - offset))
          let max = intPeaks[bucket]
          for (let i = pos; i < limit; i++) {
            const s = chunk[i]
            const diff = s >= 128 ? s - 128 : 128 - s
            if (diff > max) max = diff
          }
          intPeaks[bucket] = max
          offset += limit - pos
          pos = limit
        }
      },
    },
  )
  const peaks = new Array<number>(384)
  for (let b = 0; b < 384; b++) peaks[b] = intPeaks[b] / 128
  return peaks
}

export async function importOne(
  tools: MediaTools,
  directory: string,
  file: string,
  height: ProxySize,
  signal: AbortSignal,
  report: Progress,
  knownHash?: string,
): Promise<MediaAsset> {
  const extension = extname(file).slice(1).toLowerCase()
  const fileStat = await stat(file).catch(() => null)
  if (!formats.includes(extension) || !fileStat?.isFile()) throw Error('文件类型不支持')
  report(0, '读取 ' + basename(file))
  const cachedMeta = fileMetaCache.get(file)
  let probe: Probe
  let hash: string
  if (
    cachedMeta &&
    cachedMeta.size === fileStat.size &&
    cachedMeta.mtimeMs === fileStat.mtimeMs &&
    (!knownHash || cachedMeta.hash === knownHash)
  ) {
    probe = cachedMeta.probe
    hash = cachedMeta.hash
  } else {
    ;[probe, hash] = await Promise.all([
      tools.probe(file, signal),
      knownHash ? Promise.resolve(knownHash) : checksum(file, signal),
    ])
    if (fileMetaCache.size >= MAX_META_CACHE) {
      const first = fileMetaCache.keys().next().value
      if (first) fileMetaCache.delete(first)
    }
    fileMetaCache.set(file, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, probe, hash })
  }
  const video = probe.streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = probe.streams.find((s) => s.codec_type === 'audio')
  const kind = video ? (images.includes(extension) ? 'image' : 'video') : 'audio'
  if (!video && !audio) throw Error('未找到音视频流')
  const length = kind === 'image' ? 5 : Number((video ?? audio)?.duration) || Number(probe.format.duration)
  if (length <= 0 || !Number.isFinite(length)) throw Error('未找到有效时长')
  const [num, den] = (video?.avg_frame_rate ?? '').split('/').map(Number)
  const rotated = Math.abs(video?.side_data_list?.find((s) => s.rotation)?.rotation ?? 0) % 180 === 90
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
  const cacheDir = join(directory, 'cache')
  const proxyDir = join(directory, 'proxy')
  await Promise.all([mkdir(cacheDir, { recursive: true }), mkdir(proxyDir, { recursive: true })])

  const thumbPath = video ? join(cacheDir, hash + '.jpg') : undefined
  const transparent = video?.codec_name === 'prores' && video.pix_fmt?.startsWith('yuva')
  const proxyName = kind !== 'image' ? hash + '-' + height + (transparent ? '.webm' : video ? '.mp4' : '.m4a') : undefined
  const proxyPath = proxyName ? join(proxyDir, proxyName) : undefined
  const waveKey = hash + ':' + Math.round(length * 1000)

  const [thumbCached, proxyCached] = await Promise.all([
    thumbPath ? hasCachedFile(thumbPath) : Promise.resolve(true),
    proxyPath ? hasCachedFile(proxyPath) : Promise.resolve(true),
  ])
  const cachedWave = audio ? waveformCache.get(waveKey) : undefined
  if (thumbPath) item.thumbnail = thumbPath
  if (proxyPath) item.proxyPath = proxyPath
  if (cachedWave) item.waveform = cachedWave.slice()

  if (thumbCached && proxyCached && (!audio || cachedWave)) {
    report(0.99, '复用缓存 ' + basename(file))
    signal.throwIfAborted()
    return asset.parse(item)
  }

  return withTemp(cacheDir, async (temp) => {
    const options = { signal, cwd: temp }
    const jobs: Promise<void>[] = []

    if (thumbPath && !thumbCached) {
      jobs.push(
        runExclusiveArtifact(thumbPath, async () => {
          report(0.08, '生成缩略图')
          const thumb = randomUUID() + '.jpg'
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
          await rename(join(temp, thumb), thumbPath).catch(async (error) => {
            if (!(await hasCachedFile(thumbPath))) throw error
          })
        }),
      )
    }

    if (audio && !cachedWave) {
      jobs.push(
        (async () => {
          report(0.15, '分析波形')
          const peaks = await waveform(tools, file, length, signal)
          if (waveformCache.size >= MAX_WAVEFORM_CACHE) {
            const first = waveformCache.keys().next().value
            if (first) waveformCache.delete(first)
          }
          waveformCache.set(waveKey, peaks)
          item.waveform = peaks.slice()
        })(),
      )
    }

    if (proxyPath && proxyName && !proxyCached) {
      // Chromium cannot play ProRes. The preview must retain the matte during compositing.
      const width = (height * 16) / 9
      const canCopy =
        video &&
        video.codec_name === 'h264' &&
        (item.height ?? 0) <= height &&
        (item.width ?? 0) <= width &&
        num / den <= 60 &&
        ['mp4', 'm4v', 'mov'].includes(extension)
      const canCopyAudio = Boolean(canCopy && !transparent && audio?.codec_name === 'aac')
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
      const audioArgs = !audio
        ? ['-an']
        : canCopyAudio
          ? ['-c:a', 'copy']
          : ['-c:a', transparent ? 'libopus' : 'aac', '-b:a', '192k']
      jobs.push(
        runExclusiveArtifact(proxyPath, async () => {
          report(0.25, '创建预览代理')
          const tempProxy = randomUUID() + extname(proxyName)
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
              ...audioArgs,
              ...(transparent ? [] : ['-movflags', '+faststart']),
              '-progress',
              'pipe:1',
              tempProxy,
            ],
            {
              ...options,
              output: progressReader(length, (v) => report(0.25 + 0.74 * v, '创建预览代理')),
            },
          )
          await rename(join(temp, tempProxy), proxyPath).catch(async (error) => {
            if (!(await hasCachedFile(proxyPath))) throw error
          })
        }),
      )
    }

    await Promise.all(jobs)
    signal.throwIfAborted()
    return asset.parse(item)
  })
}
