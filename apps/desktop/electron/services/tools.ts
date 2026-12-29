import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ExportOptions } from '@lumia/core-schema'
import manifest from '../../../../vendor/media-tools.json'

export async function checksum(file: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  // Avoid thousands of async reads per bundled binary in the Electron main process.
  for await (const data of createReadStream(file, { signal, highWaterMark: 1024 * 1024 })) hash.update(data)
  return hash.digest('hex')
}

interface Options {
  signal?: AbortSignal
  timeout?: number
  output?: (chunk: Buffer) => void
  cwd?: string
}
export type Tool = keyof typeof manifest.files
type Codec = NonNullable<ExportOptions['codec']>
export const softwareEncoders: Record<Codec, string> = {
  h264: 'libx264',
  hevc: 'libx265',
  av1: 'libsvtav1',
}

export function encoderPixelFormat(bitDepth: ExportOptions['bitDepth'], hardware: boolean) {
  if (bitDepth !== 10) return 'yuv420p'
  return hardware ? 'p010le' : 'yuv420p10le'
}

export class MediaTools {
  private ready?: Promise<void>
  private readonly hardwareEncoders = new Map<string, string>()
  constructor(readonly folder: string) {}
  verify() {
    this.ready ??= this.validate().catch((error) => {
      this.ready = undefined
      throw error
    })
    return this.ready
  }
  private async validate() {
    for (const name of Object.keys(manifest.files) as Tool[]) {
      const hash = await checksum(join(this.folder, name)).catch(() => '')
      if (hash !== manifest.files[name]) throw Error('缺少或损坏的 ' + name + '，请运行 pnpm setup:media')
      const { stdout } = await this.run(name, ['-version'], { timeout: 5000 })
      if (!stdout.includes('version ' + manifest.version + '-')) throw Error('媒体工具版本异常')
    }
  }
  private run(tool: Tool, args: string[], options: Options) {
    return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      options.signal?.throwIfAborted()
      const child = spawn(join(this.folder, tool), args, {
        windowsHide: true,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: options.cwd,
      })
      let stdout = ''
      let stderr = ''
      let failure: Error | undefined
      const stop = (e: Error) => {
        failure = e
        child.kill()
      }
      const abort = () => stop(Error('任务已取消'))
      const timer = setTimeout(() => stop(Error('媒体处理超时')), options.timeout ?? 3600000)
      options.signal?.addEventListener('abort', abort, { once: true })
      child.stderr.setEncoding('utf8').on('data', (data) => {
        stderr = (stderr + data).slice(-16384)
      })
      child.stdout.on('data', (chunk: Buffer) => {
        if (options.output) options.output(chunk)
        else if (stdout.length < 4_194_304) stdout += chunk.toString()
        else stop(Error('媒体元数据过大'))
      })
      child.on('error', (error) => {
        failure = error
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', abort)
        if (failure) reject(failure)
        else if (code !== 0) reject(Error(stderr.trim().slice(-1600) || tool + ' 退出码 ' + code))
        else resolve({ stdout, stderr })
      })
    })
  }
  ffmpeg(args: string[], options: Options = {}) {
    return this.run('ffmpeg.exe', ['-nostdin', '-hide_banner', '-nostats', '-y', ...args], options)
  }
  async probe(file: string, signal?: AbortSignal): Promise<Probe> {
    const { stdout } = await this.run(
      'ffprobe.exe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-show_entries',
        'stream=codec_type,codec_name,pix_fmt,width,height,avg_frame_rate,duration,nb_frames,sample_rate:stream_disposition=attached_pic:stream_side_data=rotation:format=duration,format_name',
        '-of',
        'json',
        file,
      ],
      { signal, timeout: 30000 },
    )
    return JSON.parse(stdout)
  }
  invalidateHardware(codec: Codec, encoder: string, bitDepth: ExportOptions['bitDepth'] = 8) {
    const key = codec + ':' + bitDepth
    if (this.hardwareEncoders.get(key) === encoder) this.hardwareEncoders.delete(key)
  }
  private readonly hardwareProbes = new Map<string, Promise<string>>()
  async hardware(signal: AbortSignal, codec: Codec = 'h264', bitDepth: ExportOptions['bitDepth'] = 8) {
    signal.throwIfAborted()
    const key = codec + ':' + bitDepth
    const cached = this.hardwareEncoders.get(key)
    if (cached) return cached
    const inflight = this.hardwareProbes.get(key)
    if (inflight) {
      const resolved = await inflight
      signal.throwIfAborted()
      return resolved
    }
    const probe = (async () => {
      for (const engine of ['nvenc', 'qsv', 'amf', 'mf']) {
        const encoder = codec + '_' + engine
        signal.throwIfAborted()
        try {
          await this.ffmpeg(
            [
              '-v',
              'error',
              '-f',
              'lavfi',
              '-i',
              'color=size=1280x720:duration=0.1',
              '-frames:v',
              '1',
              '-c:v',
              encoder,
              '-pix_fmt',
              encoderPixelFormat(bitDepth, true),
              '-f',
              'null',
              '-',
            ],
            { timeout: 7000, signal },
          )
          signal.throwIfAborted()
          this.hardwareEncoders.set(key, encoder)
          return encoder
        } catch {
          signal.throwIfAborted()
        }
      }
      return softwareEncoders[codec]
    })()
    this.hardwareProbes.set(key, probe)
    try {
      return await probe
    } finally {
      if (this.hardwareProbes.get(key) === probe) this.hardwareProbes.delete(key)
    }
  }
}
export interface Probe {
  streams: {
    codec_type: string
    codec_name: string
    pix_fmt?:string
    width?: number
    height?: number
    duration?: string
    nb_frames?: string
    avg_frame_rate?: string
    disposition?: { attached_pic?: number }
    side_data_list?: { rotation?: number }[]
  }[]
  format: { duration?: string; format_name: string }
}
