import {
  createRef,
  Fragment,
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
} from 'react'
import { Expand, Pause, Play, SkipBack, SkipForward, Monitor, Maximize2, Minimize2, Scan } from 'lucide-react'
import {
  SECOND,
  frame,
  isAdjustmentLayer,
  isGpuTransition,
  karaokeStops,
  lanes,
  mouthAt,
  timecode,
  type CanvasSize,
  type Clip,
  type CubeLut,
  type PictureClip,
  type EffectClip,
  type ClipFilter,
  type ClipMask,
  type Project,
  type Track,
} from '@lumia/core-schema'
import { Tool } from '../../components/ui'
import { trackPointer } from '../../components/pointer'
import { choose, notify, seek, selectionIds, set, state, toggle, update, useEditor } from './state'
import { layerSize, paint, type Graphic } from './graphics'
import { TextContent } from './TextContent'
import { Motion } from './Effects'
import { useAI, aiSet } from './assistantState'
import {
  activeLayers, cropWindow, needsShader, pictureEffects, pictureLayout, resolveMaskAt, scaleAxes,
  sourceTick, timelineDuration as duration, transformAt, transitionPreview, updateTransform, visualLayers, volumeFactorAt,
} from '@lumia/editor-core'
import { pictureRenderer } from '../../../shared/picture'
import { instantaneousSpeed } from '@lumia/core-schema'
import { createAudioFxGraph, prepareAudioFx, scheduleAudioGain, type AudioFxGraph } from './audioFx'
import audioWorkletUrl from './audioFx.ts?worker&url'

let clock: AudioContext
function audio() {
  if (!clock) {
    clock = new AudioContext({ sampleRate: 48000 })
    prepareAudioFx(clock, audioWorkletUrl)
  }
  return clock
}
const sources = new WeakMap<HTMLMediaElement, AudioFxGraph>()

function useClock(playing: boolean, p: Project) {
  useEffect(() => {
    if (!playing) return
    const context = audio()
    void context.resume().catch(notify)
    const origin = context.currentTime
    const initial = state().tick
    const end = duration(p.tracks)
    const step = frame(p.fps)
    let id: number
    const advance = () => {
      const elapsed = Math.floor(((context.currentTime - origin) * SECOND) / step) * step
      const tick = initial + elapsed
      if (!state().playing) return
      if (tick >= end) {
        set({ tick: end, playing: false })
        return
      }
      if (tick !== state().tick) set({ tick })
      id = requestAnimationFrame(advance)
    }
    id = requestAnimationFrame(advance)
    return () => cancelAnimationFrame(id)
  }, [playing, p])
}
const Plane = memo(function Plane({
  clip,
  size,
  localTick,
}: {
  clip: Graphic
  size: CanvasSize
  localTick?: number
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const stops = useMemo(() => (clip.kind === 'text' ? karaokeStops(clip) : []), [clip])
  const tick =
    clip.kind === 'shape' && clip.presenter
      ? mouthAt(clip, localTick ?? clip.in)
      : localTick === undefined
        ? undefined
        : (stops.findLast((at) => at <= localTick) ?? clip.in)
  useLayoutEffect(() => {
    const controller = new AbortController()
    void paint(ref.current!, clip, size, tick, controller.signal).catch(notify)
    return () => controller.abort()
  }, [clip, size, tick])
  return <canvas ref={ref} />
})
const Playback = memo(function Playback({
  clip,
  muted,
  playing,
  trackGain = 1,
  trackPan = 0,
}: {
  clip: Extract<Clip, { kind: 'audio' | 'video' }>
  muted: boolean
  playing: boolean
  trackGain?: number
  trackPan?: number
}) {
  const ref = useRef<HTMLMediaElement | null>(null)
  const version = useEditor((s) => s.mediaVersion)
  const speed = clip.speed ?? 1
  const reversed = !!clip.reversed
  useLayoutEffect(() => {
    const media = ref.current!
    const context = audio()
    let nodes = sources.get(media)
    if (!nodes) {
      nodes = createAudioFxGraph(context, media)
      sources.set(media, nodes)
    }
    const graph = nodes
    const volume = playing && !reversed && !muted ? clip.transform.volume * trackGain : 0
    const schedule = (tick: number) => {
      const local = Math.max(0, tick - clip.start)
      graph.apply(volume > 0 ? clip.audioFx : undefined, trackPan)
      scheduleAudioGain(graph, context.currentTime, clip, local, SECOND, volume, volumeFactorAt(clip.volumeKeys, local))
    }
    const sync = (tick: number, force: boolean, initial = false) => {
      const rate = clip.speedCurve ? instantaneousSpeed(clip.speedCurve, (tick - clip.start) / (clip.end - clip.start)) : speed
      const supportedRate = Math.max(0.25, Math.min(8, rate))
      if (Math.abs(media.playbackRate - supportedRate) > 0.001) media.playbackRate = supportedRate
      const at = tick >= clip.end ? Math.max(clip.start, clip.end - frame(state().project.fps)) : tick
      const sourcePos = sourceTick(clip, at)
      const target = Math.max(0, sourcePos / SECOND)
      const seek = force || reversed || (!media.seeking && Math.abs(target - media.currentTime) > 0.055 * supportedRate)
      if (seek) media.currentTime = target
      if (initial || (seek && volume > 0)) schedule(tick)
    }
    sync(state().tick, !playing, true)
    if (playing && !reversed)
      void media.play().catch((e) => {
        if (e.name !== 'AbortError') notify(e)
      })
    else media.pause()
    const stop = useEditor.subscribe((next, prev) => {
      if (next.tick !== prev.tick && next.tick >= clip.start && next.tick < clip.end)
        sync(next.tick, !next.playing)
    })
    return () => {
      stop()
      media.pause()
      graph.gain.gain.cancelScheduledValues(0).setValueAtTime(0, context.currentTime)
      // React may still have the element mounted during layout cleanup.
      // Keep its graph on a pause or prop update, release it after unmount.
      queueMicrotask(() => {
        if (media.isConnected) return
        nodes?.dispose()
        sources.delete(media)
        media.removeAttribute('src')
        media.load()
      })
    }
  }, [clip, muted, playing, version, speed, reversed, trackGain, trackPan])
  const props = {
    ref: (element: HTMLMediaElement | null) => {
      ref.current = element
    },
    src: 'lumia://preview/' + clip.assetId + '?v=' + version,
    crossOrigin: 'anonymous' as const,
    preload: 'auto',
    onError: () => notify('预览文件无法读取，请检查素材或代理'),
  }
  return clip.kind === 'audio' ? <audio {...props} /> : <video {...props} playsInline />
})

type Backdrop = {
  ref: React.RefObject<HTMLCanvasElement | null>
  mode: 'blur' | 'extend'
  radius: number
  size: CanvasSize
}

function drawBackdrop(
  backdrop: Backdrop,
  clip: PictureClip,
  source: CanvasImageSource,
  width: number,
  height: number,
) {
  const canvas = backdrop.ref.current
  const context = canvas?.getContext('2d')
  if (!canvas || !context) return
  const region = cropWindow(clip.crop)
  let w = width * region.width
  let h = height * region.height
  const cx = width * (clip.flipH ? 1 - region.left - region.width / 2 : region.left + region.width / 2)
  const cy = height * (clip.flipV ? 1 - region.top - region.height / 2 : region.top + region.height / 2)
  if (backdrop.mode === 'blur') {
    const aspect = backdrop.size.width / backdrop.size.height
    if (w / h > aspect) w = h * aspect
    else h = w / aspect
  }
  const { width: dw, height: dh } = canvas
  context.setTransform(clip.flipH ? -1 : 1, 0, 0, clip.flipV ? -1 : 1, clip.flipH ? dw : 0, clip.flipV ? dh : 0)
  context.clearRect(0, 0, dw, dh)
  context.drawImage(source, cx - w / 2, cy - h / 2, w, h, 0, 0, dw, dh)
}

type AdjustmentClip = Extract<Clip, { kind: 'shape' }>

function animatedMask(mask?: ClipMask) {
  return Boolean(mask?.keys?.length || mask?.layers?.some((layer) => layer.keys?.length))
}

const Picture = memo(function Picture({
  clip, effects, version, shader, backdrop, adjustment, compositeBackground, ...playback
}: {
  clip: PictureClip
  adjustment?: AdjustmentClip
  compositeBackground?: string
  effects: EffectClip[]
  shader: boolean
  backdrop?: Backdrop
  version: number
  muted: boolean
  playing: boolean
  trackGain?: number
  trackPan?: number
}) {
  const source = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [gpu, setGpu] = useState<ReturnType<typeof pictureRenderer>>()
  const [lut, setLut] = useState<{ path: string; cube: CubeLut }>()
  const path = (adjustment ?? clip).filter?.lutPath
  useEffect(() => {
    if (!path) return
    let active = true
    void window.lumia.readLut(path).then((cube) => {
      if (active) setLut({ path, cube })
    }).catch((error) => { if (active) notify(error) })
    return () => { active = false }
  }, [path])
  useLayoutEffect(() => {
    const target = canvas.current
    if (!shader || !target) {
      setGpu(undefined)
      return
    }
    let current: ReturnType<typeof pictureRenderer> | undefined
    const initialize = () => {
      try {
        current = pictureRenderer(target)
        setGpu(current)
      } catch (error) {
        setGpu(undefined)
        notify(error)
      }
    }
    const lost = (event: Event) => {
      // Restoring WebGL invalidates all of the old textures, programs and uniform locations.
      event.preventDefault()
      current = undefined
      setGpu(undefined)
    }
    target.addEventListener('webglcontextlost', lost)
    target.addEventListener('webglcontextrestored', initialize)
    initialize()
    return () => {
      target.removeEventListener('webglcontextlost', lost)
      target.removeEventListener('webglcontextrestored', initialize)
      current?.dispose()
      queueMicrotask(() => {
        if (current && !target.isConnected) current.releaseContext()
      })
    }
  }, [shader])
  useLayoutEffect(() => {
    const node = source.current?.querySelector('video, img') as HTMLVideoElement | HTMLImageElement | undefined
    const target = canvas.current
    if (!node || (!backdrop && (!target || !gpu))) return
    // Use the adjustment's own time origin and mask, never a legacy shape's crop or chroma key.
    const grade = adjustment ? {
      ...adjustment, localGrade: true, chromaKey: undefined, flipH: false, flipV: false, crop: undefined,
    } : clip
    let failed = false
    const draw = () => {
      if (failed || gpu?.isLost()) return
      const width = node instanceof HTMLVideoElement ? node.videoWidth : node.naturalWidth
      const height = node instanceof HTMLVideoElement ? node.videoHeight : node.naturalHeight
      if (!width || !height || (node instanceof HTMLVideoElement && node.readyState < 2)) return
      try {
        if (gpu && target) {
          if (target.width !== width || target.height !== height) {
            target.width = width
            target.height = height
          }
          const { tick, project } = state()
          const drawTick = adjustment ? tick : Math.max(clip.start, Math.min(clip.end - frame(project.fps), tick))
          gpu.draw(node, { clip: grade, effects, compositeBackground, lut: lut?.path === path ? lut?.cube : undefined }, drawTick)
        }
        if (backdrop) drawBackdrop(backdrop, clip, gpu && target ? target : node, width, height)
      } catch (error) {
        failed = true
        notify(error)
      }
    }
    draw()
    const events = ['load', 'loadeddata', 'seeked', 'canplay']
    for (const event of events) node.addEventListener(event, draw)
    const animated = node instanceof HTMLVideoElement || (gpu && (
      effects.length || grade.filter?.grain || animatedMask(grade.mask) || clip.portrait ||
      isGpuTransition(clip.transitionIn?.type) || isGpuTransition(clip.transitionOut?.type)
    ))
    const unsubscribe = animated ? useEditor.subscribe((next, prev) => {
      if (next.tick !== prev.tick) draw()
    }) : undefined
    return () => {
      unsubscribe?.()
      for (const event of events) node.removeEventListener(event, draw)
    }
  }, [clip, effects, gpu, version, path, lut, backdrop, adjustment, compositeBackground])
  return (
    <>
      <div ref={source} style={{ position: 'absolute', inset: 0, opacity: shader && gpu ? 0 : 1 }}>
        {clip.kind === 'image'
          ? <img crossOrigin="anonymous" src={'lumia://preview/' + clip.assetId + '?v=' + version} alt="" draggable={false} />
          : <Playback clip={clip} {...playback} />}
      </div>
      {shader && <canvas className="gpu-picture" ref={canvas} style={{ visibility: gpu ? 'visible' : 'hidden' }} />}
    </>
  )
})

const masks = new WeakMap<ClipMask, CSSProperties>()
const animatedMaskCache = new Map<string, CSSProperties>()
const animatedMaskLimit = 256
const maskScratch = new Map<number, { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D; image: ImageData; tempCanvas: HTMLCanvasElement; tempContext: CanvasRenderingContext2D; tempImage: ImageData }>()

function scratchMask(size: number) {
  let entry = maskScratch.get(size)
  if (!entry) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const context = canvas.getContext('2d')!
    const tempCanvas = document.createElement('canvas')
    tempCanvas.width = tempCanvas.height = size
    const tempContext = tempCanvas.getContext('2d')!
    entry = {
      canvas,
      context,
      image: context.createImageData(size, size),
      tempCanvas,
      tempContext,
      tempImage: tempContext.createImageData(size, size),
    }
    maskScratch.set(size, entry)
  }
  return entry
}

type MaskEntry = Pick<ClipMask, 'shape' | 'centerX' | 'centerY' | 'angle' | 'radius' | 'feather' | 'aspect' | 'invert' | 'points'>

function singleMaskCacheKey(mask: MaskEntry): string {
  const pts = mask.shape === 'pen' && mask.points
    ? mask.points.map(([x, y]) => `${Math.round(x * 200)},${Math.round(y * 200)}`).join(';')
    : ''
  return [
    mask.shape,
    Math.round((mask.centerX ?? 0.5) * 200),
    Math.round((mask.centerY ?? 0.5) * 200),
    Math.round((mask.angle ?? 0) * 4),
    Math.round(mask.radius * 200),
    Math.round(mask.feather * 200),
    Math.round((mask.aspect ?? 1) * 100),
    mask.invert ? 1 : 0,
    pts,
  ].join(':')
}

function animatedMaskKey(mask: ClipMask) {
  const layers = (mask.layers ?? []).map((l) => `${l.combine}:${singleMaskCacheKey(l)}`).join('|')
  return singleMaskCacheKey(mask) + (layers ? '|' + layers : '')
}

function renderMaskAlpha(
  mask: MaskEntry,
  size: number,
  targetCanvas: HTMLCanvasElement,
  targetContext: CanvasRenderingContext2D,
  targetImage: ImageData,
) {
  if (mask.shape === 'pen') {
    const pts = mask.points && mask.points.length >= 3
      ? mask.points
      : [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]
    targetContext.save()
    targetContext.globalCompositeOperation = 'source-over'
    targetContext.filter = 'none'
    targetContext.clearRect(0, 0, size, size)
    if (mask.feather > 0.005) targetContext.filter = `blur(${Math.round(mask.feather * 40)}px)`
    if (mask.invert) {
      targetContext.fillStyle = '#fff'
      targetContext.fillRect(0, 0, size, size)
      targetContext.globalCompositeOperation = 'destination-out'
    } else {
      targetContext.fillStyle = '#fff'
    }
    targetContext.beginPath()
    pts.forEach(([x, y], i) => (i === 0 ? targetContext.moveTo(x * size, y * size) : targetContext.lineTo(x * size, y * size)))
    targetContext.closePath()
    targetContext.fill()
    targetContext.restore()
    return
  }
  const data = targetImage.data
  const angle = ((mask.angle ?? 0) * Math.PI) / 180
  const cosine = Math.cos(angle)
  const sine = Math.sin(angle)
  const cx = mask.centerX ?? 0.5
  const cy = mask.centerY ?? 0.5
  const invAspect = 1 / (mask.aspect ?? 1)
  const invFeather = 1 / Math.max(0.001, mask.feather)
  const radius = mask.radius
  const invert = !!mask.invert
  const shape = mask.shape
  const invSize = 1 / size
  let offset = 3
  for (let py = 0; py < size; py++) {
    const vertical = py * invSize - cy
    const vSin = vertical * sine
    const vCos = vertical * cosine
    for (let px = 0; px < size; px++) {
      const horizontal = px * invSize - cx
      const across = Math.abs(2 * (horizontal * cosine + vSin) * invAspect)
      const down = 2 * (vCos - horizontal * sine)
      let distance = Math.max(across, Math.abs(down))
      switch (shape) {
        case 'circle': distance = Math.hypot(across, down); break
        case 'rounded': distance = (across ** 4 + down ** 4) ** 0.25; break
        case 'linear': distance = 0.5 + down * 0.5; break
        case 'diamond': distance = across + Math.abs(down); break
        case 'mirror': distance = Math.abs(down); break
      }
      const raw = (radius - distance) * invFeather
      const alpha = raw <= 0 ? 0 : raw >= 1 ? 1 : raw
      data[offset] = Math.round(255 * (invert ? 1 - alpha : alpha))
      offset += 4
    }
  }
  targetContext.putImageData(targetImage, 0, 0)
  void targetCanvas
}

function cssMaskStyle(mask?: ClipMask, localTick = 0): CSSProperties {
  const active = resolveMaskAt(mask, localTick)
  if (!active || active.shape === 'none') return {}
  const animated = animatedMask(mask)
  if (!animated && mask) {
    const cached = masks.get(mask)
    if (cached) return cached
  }
  const cacheKey = animated ? animatedMaskKey(active) : undefined
  if (cacheKey) {
    const cached = animatedMaskCache.get(cacheKey)
    if (cached) {
      animatedMaskCache.delete(cacheKey)
      animatedMaskCache.set(cacheKey, cached)
      return cached
    }
  }
  const size = animated ? 160 : 320
  const { canvas, context, image, tempCanvas, tempContext, tempImage } = scratchMask(size)
  renderMaskAlpha(active, size, canvas, context, image)
  if (active.layers?.length) {
    const baseData = context.getImageData(0, 0, size, size)
    for (const layer of active.layers) {
      if (layer.shape === 'none') continue
      renderMaskAlpha(layer, size, tempCanvas, tempContext, tempImage)
      const layerData = tempContext.getImageData(0, 0, size, size)
      for (let i = 3; i < baseData.data.length; i += 4) {
        const a = baseData.data[i] / 255
        const b = layerData.data[i] / 255
        const combined = layer.combine === 'subtract' ? a * (1 - b) : layer.combine === 'intersect' ? Math.min(a, b) : Math.max(a, b)
        baseData.data[i] = Math.round(Math.max(0, Math.min(1, combined)) * 255)
      }
    }
    context.putImageData(baseData, 0, 0)
  }
  const style = { maskImage: 'url(' + canvas.toDataURL() + ')', maskSize: '100% 100%' }
  if (cacheKey) {
    animatedMaskCache.set(cacheKey, style)
    if (animatedMaskCache.size > animatedMaskLimit) {
      const oldest = animatedMaskCache.keys().next().value
      if (oldest !== undefined) animatedMaskCache.delete(oldest)
    }
  } else if (mask) {
    masks.set(mask, style)
  }
  return style
}

function cssFilter(f?: ClipFilter): string | undefined {
  if (!f) return undefined
  const parts: string[] = []
  let curveLift = 0
  let curveContrast = 1
  if (f.curves?.master) {
    const m = f.curves.master
    curveLift = (m[2] - 0.5) * 0.6
    curveContrast = Math.max(0.4, Math.min(2, 1 + ((m[3] - m[1]) - 0.5) * 1.1))
  }
  const hslAll = f.hsl?.find((h) => h.channel === 'all')
  const bright =
    1 +
    (f.highlights ?? 0) * 0.25 +
    (f.shadows ?? 0) * 0.25 +
    (f.fade ?? 0) * 0.08 +
    curveLift +
    (hslAll?.lightness ?? 0) * 0.45
  const cont = Math.max(0.2, f.contrast * curveContrast * (1 - (f.fade ?? 0) * 0.25) * (1 + (f.sharpen ?? 0) * 0.12))
  const sat = Math.max(0, f.saturation * (1 + (hslAll?.saturation ?? 0)))
  if (Math.abs(bright - 1) > 0.005) parts.push(`brightness(${bright.toFixed(3)})`)
  if (Math.abs(cont - 1) > 0.005) parts.push(`contrast(${cont.toFixed(3)})`)
  // FFmpeg eq adds a luma offset. Scale and invert in pairs so black can also be lifted.
  if (f.brightness) {
    const factor = 1 + Math.abs(f.brightness) * 255 / 219
    const shrink = `brightness(${1 / factor})`
    const expand = `brightness(${factor})`
    if (f.brightness > 0) parts.push('invert(1)', shrink, 'invert(1)', expand)
    else parts.push(shrink, 'invert(1)', expand, 'invert(1)')
  }
  if (Math.abs(sat - 1) > 0.005) parts.push(`saturate(${sat.toFixed(3)})`)
  if (f.temperature > 0.01) parts.push(`sepia(${(f.temperature * 0.7).toFixed(3)})`)
  const hueDeg = Math.round((f.temperature < -0.01 ? f.temperature * 60 : 0) + (f.tint ?? 0) * 45 + (hslAll?.hue ?? 0))
  if (Math.abs(hueDeg) > 1) parts.push(`hue-rotate(${hueDeg}deg)`)
  return parts.length ? parts.join(' ') : undefined
}

function moveLayer(
  e: PointerEvent<HTMLDivElement>,
  item: Clip,
  onSnap?: (guides: { x: boolean; y: boolean }) => void,
) {
  if (e.button !== 0) return
  if (e.shiftKey || useAI.getState().selecting) return
  e.stopPropagation()
  if (e.ctrlKey || e.metaKey) {
    const ids = state().selected
    choose(ids.includes(item.id) ? ids.filter((id) => id !== item.id) : [...ids, item.id])
    return
  }
  const layer = e.currentTarget.parentElement!
  const rect = layer.parentElement!.getBoundingClientRect()
  const { project, tick: at } = state()
  const stale = () => !layer.isConnected || state().project !== project || state().tick !== at
  const t = transformAt(item, at)
  const transition = transitionPreview(item, at)
  const start = { x: e.clientX, y: e.clientY }
  const next = { ...t }
  const handle = (e.target as HTMLElement).dataset.handle
  const center = {
    x: rect.left + rect.width * (0.5 + t.x + transition.offsetXPercent / 100),
    y: rect.top + rect.height * (0.5 + t.y),
  }
  const polar = (x: number, y: number) => Math.atan2(y - center.y, x - center.x)
  const distance = (x: number, y: number) => Math.hypot(x - center.x, y - center.y)
  choose([item.id])
  set({ playing: false })
  const fit = (n: number) =>
    Math.abs(n) < 0.012 && state().project.settings.snapping ? 0 : Math.max(-2, Math.min(2, n))
  const move = (event: globalThis.PointerEvent) => {
    if (stale()) return
    if (handle === 'rotate') {
      const delta = polar(event.clientX, event.clientY) - polar(start.x, start.y)
      const angle = Math.round(t.rotation + (delta * 180) / Math.PI)
      next.rotation = ((angle + 540) % 360) - 180
    } else if (handle?.startsWith('scale')) {
      const ratio = distance(event.clientX, event.clientY) / Math.max(1, distance(start.x, start.y))
      next.scale = Math.max(0.05, Math.min(4, t.scale * ratio))
    } else {
      next.x = fit(t.x + (event.clientX - start.x) / rect.width)
      next.y = fit(t.y + (event.clientY - start.y) / rect.height)
      onSnap?.({ x: next.x === 0, y: next.y === 0 })
    }
    const scale = scaleAxes(item, next.scale * transition.scaleFactor)
    layer.style.setProperty('--drag-offset', next.x * 100 + transition.offsetXPercent + '% ' + next.y * 100 + '%')
    layer.style.setProperty('--drag-transform', `rotate(${next.rotation}deg) scale(${scale.x}, ${scale.y})`)
  }
  trackPointer(e.pointerId, move, (event) => {
    layer.style.removeProperty('--drag-offset')
    layer.style.removeProperty('--drag-transform')
    onSnap?.({ x: false, y: false })
    if (!event || stale()) return
    if (next.x !== t.x || next.y !== t.y || next.scale !== t.scale || next.rotation !== t.rotation)
      update(updateTransform(item, at, next))
  })
}
function marquee(e: PointerEvent<HTMLDivElement>, onOpenAssistant: () => void) {
  if (e.button !== 0) return
  set({ playing: false })
  const frame = e.currentTarget
  const { project, tick } = state()
  const rect = frame.getBoundingClientRect()
  const area = frame.querySelector<HTMLElement>('.marquee')!
  const start = { x: e.clientX, y: e.clientY }
  let keys: string[] = []
  const move = (event: globalThis.PointerEvent) => {
    const left = Math.min(start.x, event.clientX),
      top = Math.min(start.y, event.clientY)
    const right = Math.max(start.x, event.clientX),
      bottom = Math.max(start.y, event.clientY)
    Object.assign(area.style, {
      display: 'block',
      left: (100 * (left - rect.left)) / rect.width + '%',
      top: (100 * (top - rect.top)) / rect.height + '%',
      width: (100 * (right - left)) / rect.width + '%',
      height: (100 * (bottom - top)) / rect.height + '%',
    })
    keys = Array.from(frame.querySelectorAll<HTMLElement>('[data-layer]'))
      .filter((el) => {
        const box = el.getBoundingClientRect()
        return box.right >= left && box.left <= right && box.bottom >= top && box.top <= bottom
      })
      .map((el) => el.dataset.layer!)
  }
  trackPointer(e.pointerId, move, (event) => {
    area.style.display = 'none'
    if (!event || !frame.isConnected || state().project !== project || state().tick !== tick) return
    if (useAI.getState().selecting) {
      aiSet({ selecting: false })
      const x = Math.max(rect.left, Math.min(start.x, event.clientX))
      const y = Math.max(rect.top, Math.min(start.y, event.clientY))
      const width = Math.min(rect.right, Math.max(start.x, event.clientX)) - x
      const height = Math.min(rect.bottom, Math.max(start.y, event.clientY)) - y
      if (width < 5 || height < 5) return
      onOpenAssistant()
      void window.lumia
        .thumbnail({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
        .then((thumbnail) => {
          if (state().project !== project) return
          aiSet({
            region: {
              tick,
              ids: keys,
              x: (x - rect.left) / rect.width,
              y: (y - rect.top) / rect.height,
              width: width / rect.width,
              height: height / rect.height,
              thumbnail,
            },
          })
        })
        .catch(notify)
      return
    }
    choose(keys)
  })
}

function prepareLayer(p: Project, lane: Track, clip: Clip) {
  const bg = p.settings.background
  const picture = clip.kind === 'video' || clip.kind === 'image'
  const backdrop: Backdrop | undefined = picture && lane === p.tracks.main &&
    (bg?.mode === 'blur' || bg?.mode === 'extend')
    ? {
        ref: createRef<HTMLCanvasElement>(),
        mode: bg.mode,
        radius: bg.mode === 'extend' ? 14 : (bg.blur ?? 24),
        size: p.canvas,
      }
    : undefined
  return {
    lane, clip, backdrop, size: layerSize(clip, p),
    effects: picture ? pictureEffects(p, clip) : [],
  }
}

// Keep canvas refs local to this preview. Only measure and resolve effects for visible clips.
function createLayerCache() {
  const lanesByTrack = new WeakMap<Track, ReturnType<typeof visualLayers>>()
  return (p: Project) => {
    const tracks = lanes(p.tracks)
    const items = tracks.filter((lane) => !lane.hidden).map((lane) => {
      let layers = lanesByTrack.get(lane)
      if (!layers) {
        layers = visualLayers(lane)
        lanesByTrack.set(lane, layers)
      }
      return { lane, layers }
    })
    const prepared = new WeakMap<Clip, ReturnType<typeof prepareLayer>>()
    const activeAt = (tick: number, missing: Set<string>) => {
      const active = []
      for (const { lane, layers } of items) {
        for (const { clip } of activeLayers(layers, tick)) {
          if ('assetId' in clip && missing.has(clip.assetId)) continue
          let layer = prepared.get(clip)
          if (!layer) {
            layer = prepareLayer(p, lane, clip)
            prepared.set(clip, layer)
          }
          active.push(layer)
        }
      }
      return active
    }
    return { anySolo: tracks.some((lane) => lane.solo), activeAt }
  }
}

const Layers = memo(function Layers({
  p,
  playing,
  readOnly,
  onSnap,
  editingTextId,
  onStartEditText,
  onEndEditText,
}: {
  p: Project
  playing: boolean
  readOnly: boolean
  onSnap: (guides: { x: boolean; y: boolean }) => void
  editingTextId?: string
  onStartEditText: (id: string) => void
  onEndEditText: () => void
}) {
  const tick = useEditor((s) => s.tick)
  const selected = useEditor((s) => selectionIds(s.selected))
  const missing = useEditor((s) => s.missing)
  const missingIds = useMemo(() => new Set(missing), [missing])
  const version = useEditor((s) => s.mediaVersion)
  const bg = p.settings.background
  const [prepare] = useState(createLayerCache)
  const { activeAt, anySolo } = useMemo(() => prepare(p), [prepare, p])
  const active = activeAt(tick, missingIds)
  // A single full-canvas source and its solid background can be composited inside the shader.
  // All other stacks keep the adjustment above the composite in track order.
  const visuals = active.filter(({ clip }) => clip.kind !== 'audio' && clip.kind !== 'effect')
  const [base, overlay] = visuals
  const canvasColor = bg?.mode === 'color' && bg.color ? bg.color : '#000000'
  const candidate = overlay?.clip
  let directGrade: AdjustmentClip | undefined
  if (candidate?.kind === 'shape' && isAdjustmentLayer(candidate) && candidate.filter &&
      (base.clip.kind === 'video' || base.clip.kind === 'image')) {
    const source = base.clip
    const t = source.transform
    if (base.size.width === '100%' && base.size.height === '100%' && !base.backdrop &&
        !source.crop && !source.flipH && !source.flipV && !source.stretch && !source.keyframes?.length &&
        !source.transitionIn && !source.transitionOut && (!source.blendMode || source.blendMode === 'normal') &&
        !t.x && !t.y && !t.rotation && t.opacity === 1 && t.scale === 1 && !needsShader(source, base.effects))
      directGrade = candidate
  }
  return active.map(({ lane, clip, size, effects, backdrop }) => {
      if (clip.kind === 'effect') return null
      const adjustment = clip === base?.clip ? directGrade : undefined
      const shader = !!adjustment || ((clip.kind === 'video' || clip.kind === 'image') && needsShader(clip, effects))
      const t = transformAt(clip, tick)
      const tr = transitionPreview(clip, tick)
      const scale = scaleAxes(clip, t.scale * tr.scaleFactor)
      const handleStyle = { scale: `${1 / scale.x} ${1 / scale.y}` }
      const crop = 'crop' in clip ? clip.crop : undefined
      const region = cropWindow(crop)
      const picture = clip.kind === 'video' || clip.kind === 'image'
      const bitmap = pictureLayout(p.canvas, p.canvas, crop)
      const frameSize = picture ? size : {
        width: bitmap.width / p.canvas.width * 100 + '%',
        height: bitmap.height / p.canvas.height * 100 + '%',
      }
      const maskStyle = !picture && 'mask' in clip ? cssMaskStyle(clip.mask, tick - clip.start) : {}
      if (clip.kind === 'shape' && isAdjustmentLayer(clip)) {
        if (!clip.filter || clip === directGrade) return null
        const filterStr = cssFilter(clip.filter)
        return (
          <div
            key={clip.id}
            className="plane"
            style={{
              pointerEvents: 'none',
              backdropFilter: filterStr,
              WebkitBackdropFilter: filterStr,
              background: clip.filter.vignette
                ? `radial-gradient(ellipse at center, transparent 20%, rgb(0 0 0 / ${clip.filter.vignette}) 100%)`
                : undefined,
              clipPath: maskStyle.clipPath,
              maskImage: maskStyle.maskImage,
              maskSize: maskStyle.maskSize,
            }}
          />
        )
      }
      const isLocalGrade = Boolean('localGrade' in clip && clip.localGrade && clip.mask && clip.mask.shape !== 'none')
      const mixBlendMode =
        'blendMode' in clip && clip.blendMode && clip.blendMode !== 'normal'
          ? (clip.blendMode as CSSProperties['mixBlendMode'])
          : undefined
      const flipH = 'flipH' in clip && clip.flipH ? -1 : 1
      const flipV = 'flipV' in clip && clip.flipV ? -1 : 1
      const inlineEditing = clip.kind === 'text' && editingTextId === clip.id && !playing
      const downsample = 480 / Math.max(p.canvas.width, p.canvas.height)
      return (
        <Fragment key={clip.id}>
        {backdrop && (
          <div className="canvas-fill" aria-hidden style={{ opacity: t.opacity * tr.opacityFactor, clipPath: tr.wipe }}>
            <canvas ref={backdrop.ref}
              width={Math.round(p.canvas.width * downsample)}
              height={Math.round(p.canvas.height * downsample)}
              style={{
                filter: `blur(${80 * backdrop.radius / p.canvas.width}cqw)` +
                  (backdrop.mode === 'extend' ? ' saturate(0.92) brightness(0.96)' : ''),
                scale: 1 + 4 * backdrop.radius / Math.min(p.canvas.width, p.canvas.height),
              }}
            />
          </div>
        )}
        <div
          className={'plane ' + (selected.has(clip.id) && !playing && !readOnly ? 'current' : '')}
          style={{
            translate: `var(--drag-offset, ${t.x * 100 + tr.offsetXPercent}% ${t.y * 100}%)`,
            transform: `var(--drag-transform, rotate(${t.rotation}deg) scale(${scale.x}, ${scale.y}))`,
            mixBlendMode,
            clipPath: tr.wipe,
          }}
        >
          <div
            style={{
              opacity: t.opacity * tr.opacityFactor,
              ...frameSize,
              margin: 'auto',
              inset: 0,
              overflow: 'hidden',
              clipPath: isLocalGrade ? undefined : maskStyle.clipPath,
              maskImage: isLocalGrade ? undefined : maskStyle.maskImage,
              maskSize: isLocalGrade ? undefined : maskStyle.maskSize,
              position: 'absolute',
            }}
          >
            <div className="layer-source" style={{
              position: 'absolute',
              width: 100 / region.width + '%',
              height: 100 / region.height + '%',
              left: -100 * region.left / region.width + '%',
              top: -100 * region.top / region.height + '%',
              transform: flipH === -1 || flipV === -1 ? `scale(${flipH}, ${flipV})` : undefined,
            }}>
            {clip.kind === 'text' && clip.effect ? (
              <Motion clip={clip} />
            ) : clip.kind === 'text' || clip.kind === 'shape' ? (
              <Plane
                clip={clip}
                size={p.canvas}
                localTick={
                  (clip.kind === 'text' && clip.karaoke?.enabled) || (clip.kind === 'shape' && clip.presenter)
                    ? sourceTick(clip, tick)
                    : undefined
                }
              />
            ) : clip.kind === 'video' || clip.kind === 'image' ? (
              <Picture clip={clip} effects={effects} shader={shader} version={version} backdrop={backdrop} adjustment={adjustment}
                compositeBackground={adjustment ? canvasColor : undefined}
                muted={lane.muted || (anySolo && !lane.solo)}
                playing={playing && tick < clip.end} trackGain={lane.gain} trackPan={lane.pan} />
            ) : (
              <Playback
                clip={clip}
                muted={lane.muted || (anySolo && !lane.solo)}
                playing={playing}
                trackGain={lane.gain ?? 1}
                trackPan={lane.pan ?? 0}
              />
            )}
            </div>
            {tr.flashColor && (tr.flashOpacity ?? 0) > 0.01 && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  pointerEvents: 'none',
                  background: tr.flashColor,
                  opacity: tr.flashOpacity,
                }}
              />
            )}
          </div>
          {!lane.locked && clip.kind !== 'audio' && !playing && !readOnly && tick < clip.end && (
            <div
              className="layer-target"
              data-layer={clip.id}
              style={size}
              onPointerDown={(e) => {
                if (inlineEditing) {
                  e.stopPropagation()
                  return
                }
                moveLayer(e, clip, onSnap)
              }}
              onDoubleClick={(e) => {
                if (clip.kind === 'text') {
                  e.stopPropagation()
                  choose([clip.id])
                  onStartEditText(clip.id)
                }
              }}
            >
              {inlineEditing && clip.kind === 'text' ? (
                <TextContent clip={clip} onEnd={onEndEditText} />
              ) : (
                selected.has(clip.id) && (
                  <>
                    <i data-handle="scale-nw" title="缩放" style={handleStyle} />
                    <i data-handle="scale-ne" title="缩放" style={handleStyle} />
                    <i data-handle="scale-sw" title="缩放" style={handleStyle} />
                    <i data-handle="scale" title="缩放" style={handleStyle} />
                    <i data-handle="rotate" title="旋转" style={handleStyle} />
                  </>
                )
              )}
            </div>
          )}
        </div>
        </Fragment>
      )
    })
})
function Counter({ end, p }: { end: number; p: Project }) {
  const tick = useEditor((s) => s.tick)
  return (
    <div className="time counter">
      <strong>{timecode(tick, p.fps)}</strong>
      <span>/</span>
      {timecode(end, p.fps)}
    </div>
  )
}
function ratioLabel(c: CanvasSize) {
  if (c.height > c.width) return '9:16'
  if (c.width === c.height) return '1:1'
  if (Math.abs(c.width / c.height - 4 / 3) < 0.05) return '4:3'
  return '16:9'
}
export function Preview({ onOpenAssistant }: { onOpenAssistant: () => void }) {
  const selecting = useAI((s) => s.selecting)
  const original = useEditor((s) => s.project)
  const preview = useAI((store) =>
    store.preview?.id === original.id && (!store.pending || store.pending.baseRevision === original.revision)
      ? store.preview
      : undefined,
  )
  const capture = useAI((s) =>
    s.capture?.id === original.id && s.capture.sceneId === original.sceneId ? s.capture : undefined,
  )
  const p = capture ?? preview ?? original
  const playing = useEditor((s) => s.playing)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [guides, setGuides] = useState({ x: false, y: false })
  const [editingTextId, setEditingTextId] = useState<string>()
  const [full, setFull] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const end = duration(p.tracks)
  useClock(playing, p)
  useEffect(() => {
    if (zoom <= 1) setPan({ x: 0, y: 0 })
  }, [zoom])
  useEffect(() => {
    const listen = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', listen)
    return () => document.removeEventListener('fullscreenchange', listen)
  }, [])
  const aspect = p.canvas.width / p.canvas.height
  const bg = p.settings.background
  const screenStyle: CSSProperties = {
    transform: capture ? 'none' : `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
    aspectRatio: `${p.canvas.width} / ${p.canvas.height}`,
    width: `min(100cqw, ${(aspect * 100).toFixed(4)}cqh)`,
    ...(bg?.mode === 'color' && bg.color ? { background: bg.color } : {}),
  }
  const startPan = (e: PointerEvent<HTMLDivElement>) => {
    if (zoom <= 1) return
    if (e.button !== 1 && !(e.button === 0 && e.altKey)) return
    e.preventDefault()
    e.stopPropagation()
    const origin = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y }
    const move = (ev: globalThis.PointerEvent) => {
      setPan({ x: origin.px + (ev.clientX - origin.x), y: origin.py + (ev.clientY - origin.y) })
    }
    trackPointer(e.pointerId, move, (event) => {
      if (!event) setPan(pan)
    })
  }
  return (
    <section className="panel preview" ref={panel} aria-label="播放器">
      <div className="panel-title">
        <h2>{preview ? '提案预览' : '预览'}</h2>
        {preview && <button onClick={() => aiSet({ preview: undefined })}>返回原片</button>}
        <div className="grow" />
        <Tool
          icon={Scan}
          label="圈选给 AI"
          aria-pressed={selecting}
          disabled={!end || !!preview || !!capture}
          onClick={() => {
            set({ playing: false })
            aiSet({ selecting: !selecting })
          }}
        >
          <span className="region-label">圈选给 AI</span>
        </Tool>
        <button className="format" onClick={() => set({ modal: 'settings' })} title="工程设置">
          <Monitor size={14} />
          {ratioLabel(p.canvas)} / {p.canvas.width}×{p.canvas.height}
          <span className="divider" />
          {+(p.fps.num / p.fps.den).toFixed(2)} fps
        </button>
      </div>
      <div className={'viewport' + (zoom > 1 ? ' zoomed' : '')} onPointerDownCapture={startPan}>
        <div
          className={'screen' + (selecting ? ' selecting' : '')}
          style={{ ...screenStyle, pointerEvents: preview ? 'none' : undefined }}
          onPointerDown={(event) => marquee(event, onOpenAssistant)}
        >
          <Layers
            p={p}
            playing={playing}
            readOnly={!!preview || !!capture}
            onSnap={setGuides}
            editingTextId={editingTextId}
            onStartEditText={setEditingTextId}
            onEndEditText={() => setEditingTextId(undefined)}
          />
          {!capture && guides.x && <div className="snap-guide-x" aria-hidden />}
          {!capture && guides.y && <div className="snap-guide-y" aria-hidden />}
          <div className="marquee" />
          {!end && (
            <button
              className="screen-empty"
              aria-label="从本地导入"
              onClick={() => set({ modal: 'import' })}
            >
              <svg width="64" height="48" viewBox="0 0 64 48" aria-hidden fill="none">
                <path
                  d="M2 14V6q0-4 4-4h13M45 2h13q4 0 4 4v8M62 34v8q0 4-4 4H45M19 46H6q-4 0-4-4v-8"
                  stroke="currentColor"
                  strokeWidth="2"
                />
                <path d="M26 15q0-2 2-1l15 9q2 1 0 2l-15 9q-2 1-2-1Z" fill="currentColor" />
              </svg>
            </button>
          )}
        </div>
      </div>
      <div className="transport">
        <Counter p={p} end={end} />
        <div className="flex items-center gap-1">
          <Tool
            icon={SkipBack}
            label="上一帧"
            disabled={!end}
            onClick={() => seek(state().tick - frame(p.fps))}
          />
          <Tool
            icon={playing ? Pause : Play}
            label={playing ? '暂停' : '播放'}
            disabled={!end}
            className="play"
            size={20}
            onClick={toggle}
          />
          <Tool
            icon={SkipForward}
            label="下一帧"
            disabled={!end}
            onClick={() => seek(Math.min(end, state().tick + frame(p.fps)))}
          />
        </div>
        <div className="flex items-center justify-end gap-1">
          <select
            className="zoom"
            aria-label="预览缩放"
            value={zoom}
            onChange={(e) => setZoom(+e.target.value)}
          >
            <option value={1}>适应</option>
            <option value={0.5}>50%</option>
            <option value={1.5}>150%</option>
            <option value={2}>200%</option>
          </select>
          {zoom !== 1 && <Tool label="适应画布" icon={Expand} onClick={() => setZoom(1)} />}
          <Tool
            icon={full ? Minimize2 : Maximize2}
            label={full ? '退出全屏' : '全屏'}
            onClick={() => (full ? document.exitFullscreen() : panel.current?.requestFullscreen())}
          />
        </div>
      </div>
    </section>
  )
}
