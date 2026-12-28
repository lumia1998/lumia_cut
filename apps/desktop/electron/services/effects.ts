import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  SECOND,
  fxCatalog,
  effect,
  karaokeStops,
  outputDimensions,
  type CanvasSize,
  type Clip,
  type ExportOptions,
  type Project,
  lanes,
} from '@lumia/core-schema'
import type { MediaTools } from './tools'
import type { Progress } from './media'
import { ExportWork } from './exportWork'

export function composition(
  clip: Extract<Clip, { kind: 'text' }>,
  preview: boolean,
  bitmap: string,
  size: { width: number; height: number } = { width: 1920, height: 1080 },
  highlights: string[] = [],
) {
  const stops = karaokeStops(clip)
  const frames = [bitmap, ...highlights]
  if (stops.length !== highlights.length) throw Error('逐字高亮帧数不匹配')
  const images = frames.map((src, index) => {
    const expected = index ? `layer-${index}.png` : 'layer.png'
    if (preview ? !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(src) : src !== expected)
      throw Error('无效的动效图层来源')
    return `<img id="state${index}" src="${src}" style="display:${index ? 'none' : 'block'}"/>`
  })
  const changes = stops.map((tick, index) => {
    const time = tick / SECOND
    return `tl.set("#state${index}",{display:"none"},${time});tl.set("#state${index + 1}",{display:"block"},${time});`
  })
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
    bounce: { y: -380 * scale * strength, ease: 'bounce.out' },
    swing: { rotation: -27 * strength, ease: 'elastic.out(1,0.35)' },
    stretch: { scaleX: .08, scaleY: 1 + .35 * strength, ease: 'back.out(1.6)' },
    flip: { rotationX: 85 * strength, transformPerspective: 900, ease: 'power2.out' },
    focus: { filter: 'blur(' + 28 * scale * strength + 'px)', scale: .9, ease: 'power2.out' },
    stamp: { scale: 1 + 1.2 * strength, rotation: -16 * strength, ease: 'power4.in' },
    wipe: { clipPath: 'inset(0 100% 0 0)', ease: 'power2.out' },
    dash: { x: -900 * scale * strength, skewX: -16 * strength, ease: 'expo.out' },
  }[spec.template]
  if (!anim) throw Error('未知动效')
  const prefix = preview ? 'lumia://fx/' : ''
  return (
    '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}#fx,#title,img{width:' +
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
    '<div id="title">' + images.join('') +
    '</div></div><script>window.__timelines={};const tl=gsap.timeline({paused:true});tl.from("#title",' +
    JSON.stringify({ ...anim, opacity: 0, duration: enter }) +
    ',0);tl.to("#title",{opacity:0,duration:' +
    exit +
    '},' +
    (duration - exit) +
    ');' + changes.join('') + 'window.__timelines.fx=tl;</script>' +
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
  workspace: string | ExportWork,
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
  const work = typeof workspace === 'string' ? await ExportWork.at(workspace) : workspace
  const dims: CanvasSize | { width: number; height: number } = outputDimensions(p.canvas, options.resolution)
  for (const [index, c] of effects.entries()) {
    signal.throwIfAborted()
    if (!paths.browser || !existsSync(paths.cli) || !existsSync(paths.gsap) || !existsSync(paths.browser))
      throw Error('缺少 HyperFrames 或本机 Chromium 浏览器，请安装 Chrome 或 Edge 后重试')
    report(0.01, '渲染透明动效 ' + (index + 1) + '/' + effects.length)
    const folder = 'fx-' + c.id
    const dir = await work.makeFolder(folder)
    await work.write(join(folder, 'layer.png'), await readFile(join(work.dir, c.id + '.png')))
    const highlights = karaokeStops(c).map((_, i) => `layer-${i + 1}.png`)
    for (const [i, name] of highlights.entries()) {
      signal.throwIfAborted()
      await work.write(join(folder, name), await readFile(join(work.dir, `${c.id}.${i + 1}.png`)))
    }
    await work.write(join(folder, 'gsap.min.js'), await readFile(paths.gsap))
    await work.write(join(folder, 'index.html'), composition(c, false, 'layer.png', dims, highlights))
    const metadata = await work.makeFolder(join(folder, '.hyperframes'))
    const scratch = await work.makeScratch()
    signal.throwIfAborted()
    const rate = options.fps.den === 1 ? String(options.fps.num) : options.fps.num + '/' + options.fps.den
    const render = (file: string) => new Promise<void>((resolve, reject) => {
      signal.throwIfAborted()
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
            HYPERFRAMES_NO_PREVIEW_DISCOVERY: '1',
            HYPERFRAMES_HISTORY_ROOT: join(scratch, 'history'),
            TEMP: scratch,
            TMP: scratch,
            TMPDIR: scratch,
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
    const rendered = join(scratch, 'fx.mov')
    try {
      await render(rendered)
    } finally {
      // HyperFrames also writes state beside the input HTML, including on cancellation.
      await work.recordGenerated(metadata, ['history-id', 'video-state.json', 'video-state.json.bak', 'video-state-lock'])
    }
    const file = await work.acceptRender(rendered, c.id + '.mov', signal)
    const info = await tools.probe(file, signal)
    await work.checkRendered(file)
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
