import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SECOND,
  fxCatalog,
  effect,
  outputDimensions,
  type CanvasSize,
  type Clip,
  type ExportOptions,
  type Project,
  lanes,
} from '@lumia/core-schema'
import type { MediaTools } from './tools'
import type { Progress } from './media'

export function composition(
  clip: Extract<Clip, { kind: 'text' }>,
  preview: boolean,
  bitmap: string,
  size: { width: number; height: number } = { width: 1920, height: 1080 },
) {
  if (preview ? !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(bitmap) : bitmap !== 'layer.png')
    throw Error('无效的动效图层来源')
  if (!clip.effect || clip.out > SECOND * 60) throw Error('单个动效最长 60 秒')
  const spec = effect.parse(clip.effect)
  const duration = Math.max(clip.out, spec.sourceDuration ?? 0) / SECOND
  const enter = Math.min((spec.enter ?? fxCatalog[spec.template].duration) / SECOND, duration * 0.75)
  const exit = Math.min((spec.exit ?? 21600) / SECOND, duration - enter)
  const strength = spec.strength ?? 1
  const scale = Math.min(size.width, size.height) / 1080
  const anim = {
    pop: { scale: Math.max(0.1, 1 - 0.65 * strength), ease: 'back.out(1.8)' },
    slide: { y: Math.round(240 * strength * scale), ease: 'power3.out' },
    pulse: { scale: 1 + 0.4 * strength, rotation: -6 * strength, ease: 'elastic.out(1,0.5)' },
    rise: { y: Math.round(360 * strength * scale), ease: 'bounce.out' },
    zoom: { scale: 1 + strength, ease: 'power2.out' },
    spin: { rotation: -180 * strength, scale: 0.15, ease: 'power3.out' },
  }[spec.template]
  if (!anim) throw Error('未知动效')
  const prefix = preview ? 'lumia://fx/' : ''
  return (
    '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}#fx,img{width:' +
    size.width +
    'px;height:' +
    size.height +
    'px;position:absolute;inset:0}</style><script src="' +
    prefix +
    'gsap.min.js"></script></head><body>' +
    '<div id="fx" data-composition-id="fx" data-width="' +
    size.width +
    '" data-height="' +
    size.height +
    '" data-start="0" data-duration="' +
    duration +
    '">' +
    '<img id="title" src="' +
    bitmap +
    '"/></div><script>window.__timelines={};const tl=gsap.timeline({paused:true});tl.from("#title",' +
    JSON.stringify({ ...anim, opacity: 0, duration: enter }) +
    ',0);tl.to("#title",{opacity:0,duration:' +
    exit +
    '},' +
    (duration - exit) +
    ');window.__timelines.fx=tl;</script>' +
    (preview ? '<script src="lumia://fx/runtime.js"></script>' : '') +
    '</body></html>'
  )
}

export function effectPaths(base: string, packaged: boolean) {
  const modules = join(base, 'node_modules')
  const cli = join(modules, 'hyperframes/bin/hyperframes.mjs')
  const browser = [
    join(process.env.ProgramFiles ?? '', 'Google/Chrome/Application/chrome.exe'),
    join(process.env['ProgramFiles(x86)'] ?? '', 'Google/Chrome/Application/chrome.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Google/Chrome/Application/chrome.exe'),
    join(process.env.ProgramFiles ?? '', 'Microsoft/Edge/Application/msedge.exe'),
    join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft/Edge/Application/msedge.exe'),
  ].find((p) => existsSync(p))
  return {
    cli,
    browser,
    node: packaged ? join(base, 'node.exe') : 'node',
    gsap: join(modules, 'gsap/dist/gsap.min.js'),
    runtime: join(modules, '@hyperframes/player/dist/hyperframe.runtime.iife.js'),
  }
}
export type EffectPaths = ReturnType<typeof effectPaths>

export async function renderEffects(
  tools: MediaTools,
  p: Project,
  options: ExportOptions,
  work: string,
  paths: EffectPaths,
  signal: AbortSignal,
  report: Progress,
  timeoutMs = 240000,
) {
  const effects = lanes(p.tracks)
    .filter((t) => !t.hidden)
    .flatMap((t) => t.clips)
    .filter((c): c is Extract<Clip, { kind: 'text' }> => c.kind === 'text' && !!c.effect)
  if (effects.length > 40) throw Error('单次最多渲染 40 个动效')
  const dims: CanvasSize | { width: number; height: number } = outputDimensions(p.canvas, options.resolution)
  for (const [index, c] of effects.entries()) {
    signal.throwIfAborted()
    if (!paths.browser || !existsSync(paths.cli) || !existsSync(paths.gsap) || !existsSync(paths.browser))
      throw Error('缺少 HyperFrames 或本机 Chromium 浏览器，请安装 Chrome 或 Edge 后重试')
    report(0.01, '渲染透明动效 ' + (index + 1) + '/' + effects.length)
    const dir = join(work, 'fx-' + c.id)
    const file = join(work, c.id + '.mov')
    await mkdir(dir)
    await copyFile(join(work, c.id + '.png'), join(dir, 'layer.png'))
    await copyFile(paths.gsap, join(dir, 'gsap.min.js'))
    await writeFile(join(dir, 'index.html'), composition(c, false, 'layer.png', dims))
    signal.throwIfAborted()
    const rate = options.fps.den === 1 ? String(options.fps.num) : options.fps.num + '/' + options.fps.den
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(
        paths.node,
        [
          paths.cli,
          'render',
          dir,
          '--format',
          'mov',
          '--output',
          file,
          '--fps',
          rate,
          '--workers',
          '1',
          '--no-best-effort',
          '--no-wait',
          '--quiet',
        ],
        {
          cwd: dir,
          windowsHide: true,
          shell: false,
          env: {
            ...process.env,
            PATH: tools.folder + ';' + process.env.PATH,
            HYPERFRAMES_NO_TELEMETRY: '1',
            HYPERFRAMES_BROWSER_PATH: paths.browser,
            HF_CLI_TELEMETRY_DISABLED: '1',
            TEMP: work,
            TMP: work,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      let log = ''
      const data = (chunk: Buffer) => {
        log = (log + chunk.toString()).slice(-2400)
      }
      proc.stderr.on('data', data)
      proc.stdout.on('data', data)
      const kill = () => {
        if (!proc.pid || proc.exitCode !== null) return
        if (process.platform === 'win32')
          spawn('taskkill.exe', ['/pid', String(proc.pid), '/t', '/f'], {
            windowsHide: true,
            stdio: 'ignore',
          }).on('error', () => proc.kill())
        else proc.kill()
      }
      let timedOut = false
      const timeout = setTimeout(() => {
        timedOut = true
        kill()
      }, timeoutMs)
      signal.addEventListener('abort', kill, { once: true })
      proc.on('error', reject)
      proc.on('close', (code) => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', kill)
        if (timedOut) reject(Error('动效渲染超时，请缩短动效时长后重试'))
        else if (code === 0) resolve()
        else reject(Error('HyperFrames 渲染失败 ' + log.slice(-850)))
      })
    })
    signal.throwIfAborted()
    const info = await tools.probe(file, signal)
    const video = info.streams.find((s) => s.codec_name === 'prores' && s.pix_fmt?.startsWith('yuva'))
    if (!video) throw Error('动效缺少透明通道')
    if (
      video.width !== dims.width ||
      video.height !== dims.height ||
      !video.nb_frames ||
      Number(video.nb_frames) < Math.floor((c.out * options.fps.num) / (SECOND * options.fps.den))
    )
      throw Error('动效帧数或画布尺寸异常')
  }
}
