import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { IpcMain, IpcMainEvent, WebContents } from 'electron'
import { frame, lanes, outputDimensions, type ExportOptions, type Project } from '@lumia/core-schema'
import { cropWindow, needsShader, pictureEffects, visualLayers } from '@lumia/editor-core'
import type { PicturePlan } from '../../shared/picture'
import { readCube } from './lut'
import { inputFile, seconds, type Progress } from './media'
import type { MediaTools } from './tools'
import type { ExportWork } from './exportWork'

interface Setup {
  width: number
  height: number
  plan: PicturePlan
}

export interface RenderHost {
  ipc: IpcMain
  client: WebContents
  directory: string
}

function processFrame(host: RenderHost, session: string, index: number, tick: number, bytes: Buffer,
  signal: AbortSignal, setup?: Setup) {
  return new Promise<Buffer>((resolve, reject) => {
    signal.throwIfAborted()
    const channel = 'lumia:renderedFrame'
    const ready = (event: IpcMainEvent, id: string, sequence: number, result: Uint8Array | null, error?: string) => {
      if (event.sender !== host.client || id !== session || sequence !== index) return
      clear()
      if (!result || result.byteLength !== bytes.byteLength) reject(Error(error || '渲染帧尺寸异常'))
      else resolve(Buffer.from(result.buffer, result.byteOffset, result.byteLength))
    }
    const cancel = () => {
      clear()
      reject(signal.reason ?? Error('渲染已取消'))
    }
    const timeout = setTimeout(() => {
      clear()
      reject(Error('等待 WebGL 渲染超时'))
    }, 30000)
    function clear() {
      clearTimeout(timeout)
      host.ipc.off(channel, ready)
      signal.removeEventListener('abort', cancel)
    }
    host.ipc.on(channel, ready)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      host.client.send('lumia:renderFrame', session, index, tick, bytes, setup)
    } catch (error) {
      clear()
      reject(error)
    }
  })
}

function completion(proc: ChildProcessWithoutNullStreams, signal: AbortSignal) {
  let log = ''
  proc.stderr.on('data', (chunk) => { log = (log + chunk.toString()).slice(-1500) })
  return new Promise<void>((resolve, reject) => {
    proc.once('error', reject)
    proc.once('close', (code) => {
      if (signal.aborted) reject(signal.reason)
      else if (code !== 0) reject(Error(log || '特效视频处理失败'))
      else resolve()
    })
  })
}

async function streamFrames(host: RenderHost, tools: MediaTools, setup: Setup, args: string[], file: string,
  rate: string, count: number, first: number, step: number, signal: AbortSignal, progress: (i: number) => void) {
  signal.throwIfAborted()
  const session = randomUUID()
  const common = ['-hide_banner', '-v', 'error', '-nostdin', '-y']
  const binary = join(tools.folder, 'ffmpeg.exe')
  const { width, height } = setup
  const options = { windowsHide: true, shell: false }
  const decoder = spawn(binary, [...common, ...args, '-frames:v', String(count), '-an',
    '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], options)
  const encoder = spawn(binary, [...common, '-f', 'rawvideo', '-pix_fmt', 'rgba',
    '-video_size', width + 'x' + height, '-framerate', rate, '-i', 'pipe:0',
    '-an', '-c:v', 'ffv1', '-level', '3', '-threads', '4', '-pix_fmt', 'bgra', file], options)
  const stop = () => {
    decoder.kill()
    encoder.kill()
  }
  signal.addEventListener('abort', stop, { once: true })
  const decoding = completion(decoder, signal)
  const encoding = completion(encoder, signal)
  const finished = Promise.all([decoding, encoding])
  // Register before starting the pump so EPIPE and process errors always stop the other half.
  void finished.catch(stop)
  encoder.stdin.on('error', stop)
  const bytes = Buffer.allocUnsafe(width * height * 4)
  let offset = 0
  let index = 0
  try {
    for await (const chunk of decoder.stdout) {
      signal.throwIfAborted()
      let pos = 0
      while (pos < chunk.length) {
        const length = Math.min(chunk.length - pos, bytes.length - offset)
        chunk.copy(bytes, offset, pos, pos + length)
        offset += length
        pos += length
        if (offset < bytes.length) continue
        const rendered = await processFrame(host, session, index, first + index * step, bytes, signal, index ? undefined : setup)
        if (encoder.stdin.destroyed) throw Error('特效编码器异常退出')
        await new Promise<void>((resolve, reject) => {
          encoder.stdin.write(rendered, (error) => error ? reject(error) : resolve())
        })
        offset = 0
        progress(++index)
      }
    }
    encoder.stdin.end()
    await finished
    if (offset || index !== count) throw Error('特效视频帧数不完整')
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    await Promise.allSettled([decoding, encoding])
    if (!host.client.isDestroyed()) host.client.send('lumia:releaseRenderer', session)
  }
}

export function shaderFrameSize(
  asset: { width: number; height: number },
  dims: { width: number; height: number },
  clip: PicturePlan['clip'],
) {
  const region = cropWindow(clip.crop)
  const maxScale = Math.max(1, clip.transform.scale, ...(clip.keyframes?.map((key) => key.pose.scale) ?? []))
  const fit = Math.min(dims.width / asset.width, dims.height / asset.height)
  const croppedFit = Math.min(
    (dims.width * maxScale) / (asset.width * region.width),
    (dims.height * maxScale) / (asset.height * region.height),
  )
  // Preserve full source resolution when cropping or zooming a high-res asset, without upscaling past native pixels.
  const scale = fit >= 1 ? fit : Math.min(1, Math.max(fit, croppedFit))
  return {
    width: Math.max(2, Math.round((asset.width * scale) / 2) * 2),
    height: Math.max(2, Math.round((asset.height * scale) / 2) * 2),
  }
}

function isStaticImagePlan(plan: PicturePlan) {
  const { clip, effects } = plan
  if (clip.kind !== 'image') return false
  if (effects.length > 0) return false
  if (clip.transitionIn || clip.transitionOut) return false
  if (clip.filter?.grain) return false
  if (clip.mask?.keys?.length) return false
  if (clip.portrait && clip.portrait.points.length > 1) return false
  return true
}

async function renderStaticFrame(host: RenderHost, tools: MediaTools, setup: Setup, args: string[], file: string,
  first: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const session = randomUUID()
  const common = ['-hide_banner', '-v', 'error', '-nostdin', '-y']
  const binary = join(tools.folder, 'ffmpeg.exe')
  const { width, height } = setup
  const options = { windowsHide: true, shell: false }
  const decoder = spawn(binary, [...common, ...args, '-frames:v', '1', '-an',
    '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'], options)
  const stopDecoder = () => decoder.kill()
  signal.addEventListener('abort', stopDecoder, { once: true })
  const decoding = completion(decoder, signal)
  void decoding.catch(stopDecoder)
  const bytes = Buffer.allocUnsafe(width * height * 4)
  let offset = 0
  try {
    for await (const chunk of decoder.stdout) {
      signal.throwIfAborted()
      const take = Math.min(chunk.length, bytes.length - offset)
      chunk.copy(bytes, offset, 0, take)
      offset += take
      if (offset >= bytes.length) break
    }
    await decoding
    if (offset !== bytes.length) throw Error('静态特效帧解码不完整')
    const rendered = await processFrame(host, session, 0, first, bytes, signal, setup)
    const encoder = spawn(binary, [...common, '-f', 'rawvideo', '-pix_fmt', 'rgba',
      '-video_size', width + 'x' + height, '-i', 'pipe:0', '-frames:v', '1',
      '-c:v', 'png', '-compression_level', '1', file], options)
    const stopEncoder = () => encoder.kill()
    signal.addEventListener('abort', stopEncoder, { once: true })
    const encoding = completion(encoder, signal)
    void encoding.catch(stopEncoder)
    encoder.stdin.on('error', stopEncoder)
    try {
      await new Promise<void>((resolve, reject) => {
        encoder.stdin.end(rendered, (error?: Error | null) => error ? reject(error) : resolve())
      })
      await encoding
    } finally {
      signal.removeEventListener('abort', stopEncoder)
      stopEncoder()
      await Promise.allSettled([encoding])
    }
  } finally {
    signal.removeEventListener('abort', stopDecoder)
    stopDecoder()
    await Promise.allSettled([decoding])
    if (!host.client.isDestroyed()) host.client.send('lumia:releaseRenderer', session)
  }
}

export async function preparePictures(tools: MediaTools, p: Project, options: ExportOptions, work: ExportWork,
  signal: AbortSignal, report: Progress, host: RenderHost | undefined,
  timing: (clip: PicturePlan['clip'], rate: string) => string[]) {
  const result = new Map<string, string>()
  const plans: PicturePlan[] = []
  for (const track of lanes(p.tracks)) {
    if (track.hidden) continue
    for (const { clip } of visualLayers(track)) {
      if (clip.kind !== 'video' && clip.kind !== 'image') continue
      const effects = pictureEffects(p, clip)
      if (needsShader(clip, effects)) plans.push({ clip, effects })
    }
  }
  if (!plans.length) return result
  if (!host) throw Error('缺少画面渲染器')
  const dims = outputDimensions(p.canvas, options.resolution)
  const step = frame(options.fps)
  const rate = options.fps.num + '/' + options.fps.den
  for (const [i, plan] of plans.entries()) {
    signal.throwIfAborted()
    const { clip } = plan
    const asset = p.assets.find((a) => a.id === clip.assetId)
    if (!asset?.width || !asset.height) throw Error('画面素材尺寸未知')
    if (clip.filter?.lutPath) plan.lut = await readCube(clip.filter.lutPath, host.directory)
    const first = Math.ceil(clip.start / step) * step
    const count = Math.max(1, Math.ceil((clip.end - first) / step))
    const { width, height } = shaderFrameSize({ width: asset.width, height: asset.height }, dims, clip)
    if (isStaticImagePlan(plan)) {
      const filters = ['scale=' + width + ':' + height, 'format=rgba']
      const args = [...inputFile(asset.sourcePath), '-vf', filters.join(',')]
      const { file } = await work.encode('picture-' + clip.id + '.png', (target) =>
        renderStaticFrame(host, tools, { width, height, plan }, args, target, first, signal))
      report(.01 + .48 * (i + 1) / plans.length, `画面渲染 ${i + 1}/${plans.length} · 静态帧`)
      result.set(clip.id, file)
      plan.lut = undefined
      continue
    }
    const source = clip.kind === 'image'
      ? ['-framerate', rate, '-loop', '1', '-t', seconds(count * step)]
      : ['-ss', seconds(clip.in), '-t', seconds(clip.out - clip.in)]
    const filters = [...timing(clip, rate), 'scale=' + width + ':' + height, 'format=rgba', 'tpad=stop_mode=clone:stop=-1']
    const args = [...source, ...inputFile(asset.sourcePath), '-vf', filters.join(',')]
    const { file } = await work.encode('picture-' + clip.id + '.mkv', (target) =>
      streamFrames(host, tools, { width, height, plan }, args, target, rate, count, first, step, signal,
        (n) => {
          if (n === count || n % 4 === 1) report(.01 + .48 * (i + n / count) / plans.length,
            `画面渲染 ${i + 1}/${plans.length} · ${n}/${count} 帧`)
        }))
    result.set(clip.id, file)
    plan.lut = undefined
  }
  return result
}
