import {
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
  duration,
  frame,
  lanes,
  timecode,
  type CanvasSize,
  type Clip,
  type ClipChromaKey,
  type ClipFilter,
  type ClipMask,
  type Project,
} from '@lumia/core-schema'
import { Tool } from '../../components/ui'
import { choose, notify, seek, set, state, toggle, update, useEditor } from './state'
import { layerSize, paint, type Graphic } from './graphics'
import { Motion } from './Effects'
import { useAI, aiSet } from './assistantState'
import { sourceTick, transformAt, updateTransform } from '@lumia/editor-core'
import { instantaneousSpeed } from '@lumia/core-schema'

let clock: AudioContext
function audio() {
  return (clock ??= new AudioContext())
}
interface AudioNodes {
  gain: GainNode
  panner: StereoPannerNode
  low: BiquadFilterNode
  mid: BiquadFilterNode
  high: BiquadFilterNode
  comp: DynamicsCompressorNode
}
const sources = new WeakMap<HTMLMediaElement, AudioNodes>()

function volumeAt(clip: Extract<Clip, { kind: 'audio' | 'video' }>, tick: number): number {
  const keys = clip.volumeKeys
  if (!keys?.length) return clip.transform.volume
  const local = tick - clip.start
  const sorted = [...keys].sort((a, b) => a.at - b.at)
  if (local <= sorted[0].at) return clip.transform.volume * sorted[0].value
  if (local >= sorted[sorted.length - 1].at) return clip.transform.volume * sorted[sorted.length - 1].value
  const idx = sorted.findIndex((k) => k.at > local)
  const a = sorted[idx - 1]
  const b = sorted[idx]
  const u = (local - a.at) / Math.max(1, b.at - a.at)
  return clip.transform.volume * (a.value + (b.value - a.value) * u)
}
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
  useLayoutEffect(() => paint(ref.current!, clip, size, localTick), [clip, size, localTick])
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
      const gain = context.createGain()
      const panner = context.createStereoPanner()
      const low = context.createBiquadFilter()
      low.type = 'lowshelf'
      low.frequency.value = 120
      const mid = context.createBiquadFilter()
      mid.type = 'peaking'
      mid.frequency.value = 1000
      mid.Q.value = 1.2
      const high = context.createBiquadFilter()
      high.type = 'highshelf'
      high.frequency.value = 6000
      const comp = context.createDynamicsCompressor()
      context
        .createMediaElementSource(media)
        .connect(low)
        .connect(mid)
        .connect(high)
        .connect(comp)
        .connect(gain)
        .connect(panner)
        .connect(context.destination)
      nodes = { gain, panner, low, mid, high, comp }
      sources.set(media, nodes)
    }
    const eq = clip.audioFx?.eq
    nodes.low.gain.value = eq ? eq[0] : 0
    nodes.mid.gain.value = eq ? eq[1] : 0
    nodes.high.gain.value = eq ? eq[2] : 0
    nodes.comp.ratio.value = clip.audioFx?.compression ? Math.max(1, Math.min(20, clip.audioFx.compression)) : 1
    nodes.comp.threshold.value = clip.audioFx?.compression && clip.audioFx.compression > 1.05 ? -20 : 0
    nodes.panner.pan.value = Math.max(-1, Math.min(1, trackPan))

    const computeGain = (tick: number) => {
      if (muted || trackGain <= 0) return 0
      let vol = volumeAt(clip, tick) * trackGain
      const fade = clip.audioFade
      if (fade) {
        const fromStart = tick - clip.start
        const toEnd = clip.end - tick
        if (fade.fadeIn > 0 && fromStart < fade.fadeIn) vol *= Math.max(0, fromStart / fade.fadeIn)
        if (fade.fadeOut > 0 && toEnd < fade.fadeOut) vol *= Math.max(0, toEnd / fade.fadeOut)
      }
      return Math.max(0, vol)
    }
    nodes.gain.gain.value = computeGain(state().tick)
    const sync = (tick: number, force: boolean) => {
      const rate = clip.speedCurve ? instantaneousSpeed(clip.speedCurve, (tick - clip.start) / (clip.end - clip.start)) : speed
      const supportedRate = Math.max(0.25, Math.min(8, rate))
      if (Math.abs(media.playbackRate - supportedRate) > 0.001) media.playbackRate = supportedRate
      if (nodes) nodes.gain.gain.value = computeGain(tick)
      const sourcePos = sourceTick(clip, tick)
      const target = Math.max(0, sourcePos / SECOND)
      if (force || reversed || (!media.seeking && Math.abs(target - media.currentTime) > 0.055 * supportedRate))
        media.currentTime = target
    }
    sync(state().tick, !playing)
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

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '')
  return [
    parseInt(clean.slice(0, 2), 16) || 0,
    parseInt(clean.slice(2, 4), 16) || 255,
    parseInt(clean.slice(4, 6), 16) || 0,
  ]
}

const ChromaImage = memo(function ChromaImage({
  src,
  chromaKey,
}: {
  src: string
  chromaKey: ClipChromaKey
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let active = true
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      if (!active || !canvasRef.current) return
      const maxDim = 720
      const scale = Math.min(1, maxDim / Math.max(1, img.naturalWidth, img.naturalHeight))
      const w = Math.max(1, Math.round(img.naturalWidth * scale))
      const h = Math.max(1, Math.round(img.naturalHeight * scale))
      const canvas = canvasRef.current
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
      ctx.drawImage(img, 0, 0, w, h)
      const frameData = ctx.getImageData(0, 0, w, h)
      const data = frameData.data
      const [kr, kg, kb] = parseHexRgb(chromaKey.color)
      const sim = chromaKey.similarity * 442
      const blend = Math.max(1, chromaKey.blend * 442)
      for (let i = 0; i < data.length; i += 4) {
        const dist = Math.hypot(data[i] - kr, data[i + 1] - kg, data[i + 2] - kb)
        if (dist <= sim) {
          data[i + 3] = 0
        } else if (dist < sim + blend) {
          data[i + 3] = Math.round(data[i + 3] * ((dist - sim) / blend))
        }
      }
      ctx.putImageData(frameData, 0, 0)
    }
    img.src = src
    return () => {
      active = false
    }
  }, [src, chromaKey.color, chromaKey.similarity, chromaKey.blend])
  return <canvas ref={canvasRef} />
})

const ChromaVideo = memo(function ChromaVideo({
  clip,
  muted,
  playing,
  chromaKey,
}: {
  clip: Extract<Clip, { kind: 'video' }>
  muted: boolean
  playing: boolean
  chromaKey: ClipChromaKey
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let raf = 0
    const [kr, kg, kb] = parseHexRgb(chromaKey.color)
    const sim = chromaKey.similarity * 442
    const blend = Math.max(1, chromaKey.blend * 442)
    const draw = () => {
      const video = containerRef.current?.querySelector('video')
      const canvas = canvasRef.current
      if (video && canvas && video.readyState >= 2 && video.videoWidth > 0) {
        const scale = Math.min(1, 540 / Math.max(1, video.videoWidth, video.videoHeight))
        const w = Math.max(1, Math.round(video.videoWidth * scale))
        const h = Math.max(1, Math.round(video.videoHeight * scale))
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w
          canvas.height = h
        }
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        if (ctx) {
          ctx.drawImage(video, 0, 0, w, h)
          const img = ctx.getImageData(0, 0, w, h)
          const data = img.data
          for (let i = 0; i < data.length; i += 4) {
            const dist = Math.hypot(data[i] - kr, data[i + 1] - kg, data[i + 2] - kb)
            if (dist <= sim) data[i + 3] = 0
            else if (dist < sim + blend) data[i + 3] = Math.round(data[i + 3] * ((dist - sim) / blend))
          }
          ctx.putImageData(img, 0, 0)
        }
      }
      if (playing) raf = requestAnimationFrame(draw)
    }
    draw()
    const stop = useEditor.subscribe((next, prev) => {
      if (next.tick !== prev.tick) draw()
    })
    const timer = window.setTimeout(draw, 120)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
      stop()
    }
  }, [clip, playing, chromaKey.color, chromaKey.similarity, chromaKey.blend])
  return (
    <div ref={containerRef} style={{ width: '100%', height: '100%', position: 'relative' }}>
      <div style={{ position: 'absolute', opacity: 0, pointerEvents: 'none', width: 1, height: 1, overflow: 'hidden' }}>
        <Playback clip={clip} muted={muted} playing={playing} />
      </div>
      <canvas ref={canvasRef} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
    </div>
  )
})

function resolveMaskAt(mask: ClipMask | undefined, localTick: number): ClipMask | undefined {
  if (!mask || mask.shape === 'none') return undefined
  if (!mask.keys?.length) return mask
  const sorted = [...mask.keys].sort((a, b) => a.at - b.at)
  if (localTick <= sorted[0].at) return { ...mask, ...sorted[0] }
  if (localTick >= sorted[sorted.length - 1].at) return { ...mask, ...sorted[sorted.length - 1] }
  const idx = sorted.findIndex((k) => k.at > localTick)
  const a = sorted[idx - 1]
  const b = sorted[idx]
  const u = (localTick - a.at) / Math.max(1, b.at - a.at)
  const lerp = (x: number, y: number) => x + (y - x) * u
  return {
    ...mask,
    centerX: lerp(a.centerX, b.centerX),
    centerY: lerp(a.centerY, b.centerY),
    angle: lerp(a.angle, b.angle),
    radius: lerp(a.radius, b.radius),
    feather: lerp(a.feather, b.feather),
    aspect: lerp(a.aspect, b.aspect),
  }
}

const masks = new WeakMap<ClipMask, CSSProperties>()
function cssMaskStyle(mask?: ClipMask, localTick = 0): CSSProperties {
  const active = resolveMaskAt(mask, localTick)
  if (!active || active.shape === 'none') return {}
  const useCache = !mask?.keys?.length
  const cached = useCache && mask ? masks.get(mask) : undefined
  if (cached) return cached
  const canvas = document.createElement('canvas')
  const size = 320
  canvas.width = canvas.height = size
  const context = canvas.getContext('2d')!
  if (active.shape === 'pen') {
    const pts = active.points && active.points.length >= 3
      ? active.points
      : [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]]
    if (active.feather > 0.005) context.filter = `blur(${Math.round(active.feather * 40)}px)`
    if (active.invert) {
      context.fillStyle = '#fff'
      context.fillRect(0, 0, size, size)
      context.globalCompositeOperation = 'destination-out'
    } else {
      context.fillStyle = '#fff'
    }
    context.beginPath()
    pts.forEach(([x, y], i) => (i === 0 ? context.moveTo(x * size, y * size) : context.lineTo(x * size, y * size)))
    context.closePath()
    context.fill()
    const style = { maskImage: 'url(' + canvas.toDataURL() + ')', maskSize: '100% 100%' }
    if (useCache && mask) masks.set(mask, style)
    return style
  }
  const image = context.createImageData(size, size)
  const angle = ((active.angle ?? 0) * Math.PI) / 180
  const cosine = Math.cos(angle)
  const sine = Math.sin(angle)
  for (let pixel = 0; pixel < size * size; pixel++) {
    const horizontal = (pixel % size) / size - (active.centerX ?? 0.5)
    const vertical = Math.floor(pixel / size) / size - (active.centerY ?? 0.5)
    const across = Math.abs((2 * (horizontal * cosine + vertical * sine)) / (active.aspect ?? 1))
    const down = 2 * (vertical * cosine - horizontal * sine)
    let distance = Math.max(across, Math.abs(down))
    switch (active.shape) {
      case 'circle': distance = Math.hypot(across, down); break
      case 'rounded': distance = (across ** 4 + down ** 4) ** 0.25; break
      case 'linear': distance = 0.5 + down / 2; break
      case 'diamond': distance = across + Math.abs(down); break
      case 'mirror': distance = Math.abs(down); break
    }
    const alpha = Math.max(0, Math.min(1, (active.radius - distance) / Math.max(0.001, active.feather)))
    image.data[pixel * 4 + 3] = Math.round(255 * (active.invert ? 1 - alpha : alpha))
  }
  context.putImageData(image, 0, 0)
  const style = { maskImage: 'url(' + canvas.toDataURL() + ')', maskSize: '100% 100%' }
  if (useCache && mask) masks.set(mask, style)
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
    f.brightness +
    (f.highlights ?? 0) * 0.25 +
    (f.shadows ?? 0) * 0.25 +
    (f.fade ?? 0) * 0.08 +
    curveLift +
    (hslAll?.lightness ?? 0) * 0.45
  const cont = Math.max(0.2, f.contrast * curveContrast * (1 - (f.fade ?? 0) * 0.25) * (1 + (f.sharpen ?? 0) * 0.12))
  const sat = Math.max(0, f.saturation * (1 + (hslAll?.saturation ?? 0)))
  if (Math.abs(bright - 1) > 0.005) parts.push(`brightness(${bright.toFixed(3)})`)
  if (Math.abs(cont - 1) > 0.005) parts.push(`contrast(${cont.toFixed(3)})`)
  if (Math.abs(sat - 1) > 0.005) parts.push(`saturate(${sat.toFixed(3)})`)
  if (f.temperature > 0.01) parts.push(`sepia(${(f.temperature * 0.7).toFixed(3)})`)
  const hueDeg = Math.round((f.temperature < -0.01 ? f.temperature * 60 : 0) + (f.tint ?? 0) * 45 + (hslAll?.hue ?? 0))
  if (Math.abs(hueDeg) > 1) parts.push(`hue-rotate(${hueDeg}deg)`)
  return parts.length ? parts.join(' ') : undefined
}

function transitionPreview(clip: Clip, tick: number): {
  opacityFactor: number
  offsetXPercent: number
  scaleFactor: number
  wipe?: string
  flashColor?: string
  flashOpacity?: number
} {
  let opacityFactor = 1
  let offsetXPercent = 0
  let scaleFactor = 1
  let wipe: string | undefined
  let flashColor: string | undefined
  let flashOpacity = 0
  const applyTr = (tr: NonNullable<Extract<Clip, { kind: 'video' }>['transitionIn']>, progress: number) => {
    const p = Math.max(0, Math.min(1, progress))
    switch (tr.type) {
      case 'crossfade':
        opacityFactor *= p
        break
      case 'fade-black':
        flashColor = '#000'
        flashOpacity = Math.max(flashOpacity, 1 - p)
        break
      case 'fade-white':
        flashColor = '#fff'
        flashOpacity = Math.max(flashOpacity, 1 - p)
        break
      case 'slide-left':
        offsetXPercent += (1 - p) * 100
        opacityFactor *= p
        break
      case 'wipe-left':
        wipe = 'inset(0 0 0 ' + (1 - p) * 100 + '%)'
        break
      case 'wipe-right':
        wipe = 'inset(0 ' + (1 - p) * 100 + '% 0 0)'
        break
      case 'zoom':
        scaleFactor *= 1 + (1 - p) * 0.35
        opacityFactor *= p
        break
      case 'glitch':
        opacityFactor *= p
        offsetXPercent += Math.sin(p * 42) * (1 - p) * 3
        break
    }
  }
  if ('transitionIn' in clip && clip.transitionIn && tick - clip.start < clip.transitionIn.durationTicks) {
    applyTr(clip.transitionIn, (tick - clip.start) / Math.min((clip.end - clip.start) * 0.48, clip.transitionIn.durationTicks))
  }
  if ('transitionOut' in clip && clip.transitionOut && clip.end - tick < clip.transitionOut.durationTicks) {
    applyTr(clip.transitionOut, (clip.end - tick) / Math.min((clip.end - clip.start) * 0.48, clip.transitionOut.durationTicks))
  }
  return { opacityFactor, offsetXPercent, scaleFactor, flashColor, flashOpacity, wipe }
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
  const at = state().tick
  const t = transformAt(item, at)
  const start = { x: e.clientX, y: e.clientY }
  const next = { ...t }
  const handle = (e.target as HTMLElement).dataset.handle
  const center = { x: rect.left + rect.width * (0.5 + t.x), y: rect.top + rect.height * (0.5 + t.y) }
  const polar = (x: number, y: number) => Math.atan2(y - center.y, x - center.x)
  const distance = (x: number, y: number) => Math.hypot(x - center.x, y - center.y)
  choose([item.id])
  set({ playing: false })
  const fit = (n: number) =>
    Math.abs(n) < 0.012 && state().project.settings.snapping ? 0 : Math.max(-2, Math.min(2, n))
  const move = (event: globalThis.PointerEvent) => {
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
    layer.style.translate = next.x * 100 + '% ' + next.y * 100 + '%'
    layer.style.transform = 'rotate(' + next.rotation + 'deg) scale(' + next.scale + ')'
  }
  const finish = () => {
    window.removeEventListener('pointermove', move)
    onSnap?.({ x: false, y: false })
    if (next.x !== t.x || next.y !== t.y || next.scale !== t.scale || next.rotation !== t.rotation)
      update(updateTransform(item, at, next))
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', finish, { once: true })
}
function marquee(e: PointerEvent<HTMLDivElement>) {
  if (e.button !== 0) return
  set({ playing: false })
  const frame = e.currentTarget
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
  window.addEventListener('pointermove', move)
  window.addEventListener(
    'pointerup',
    (event) => {
      window.removeEventListener('pointermove', move)
      area.style.display = 'none'
      if (useAI.getState().selecting) {
        aiSet({ selecting: false })
        const x = Math.max(rect.left, Math.min(start.x, event.clientX))
        const y = Math.max(rect.top, Math.min(start.y, event.clientY))
        const width = Math.min(rect.right, Math.max(start.x, event.clientX)) - x
        const height = Math.min(rect.bottom, Math.max(start.y, event.clientY)) - y
        if (width < 5 || height < 5) return
        const tick = state().tick
        set({ panel: 'ai' })
        void window.lumia
          .thumbnail({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
          .then((thumbnail) => {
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
    },
    { once: true },
  )
}
const Layers = memo(function Layers({
  p,
  playing,
  onSnap,
  editingTextId,
  onStartEditText,
  onEndEditText,
}: {
  p: Project
  playing: boolean
  onSnap: (guides: { x: boolean; y: boolean }) => void
  editingTextId?: string
  onStartEditText: (id: string) => void
  onEndEditText: () => void
}) {
  const tick = useEditor((s) => s.tick)
  const selected = useEditor((s) => s.selected)
  const missing = useEditor((s) => s.missing)
  const version = useEditor((s) => s.mediaVersion)
  const items = useMemo(
    () =>
      lanes(p.tracks)
        .filter((t) => !t.hidden)
        .flatMap((lane) => lane.clips.map((clip) => ({ lane, clip, size: layerSize(clip, p) }))),
    [p],
  )
  return items
    .filter(
      ({ clip }) =>
        tick >= clip.start && tick < clip.end && !('assetId' in clip && missing.includes(clip.assetId)),
    )
    .map(({ lane, clip, size }) => {
      const t = transformAt(clip, tick)
      const tr = transitionPreview(clip, tick)
      const filterStr = 'filter' in clip ? cssFilter(clip.filter) : undefined
      const crop = 'crop' in clip ? clip.crop : undefined
      const cropClipPath =
        crop && (crop.top || crop.right || crop.bottom || crop.left)
          ? `inset(${crop.top * 100}% ${crop.right * 100}% ${crop.bottom * 100}% ${crop.left * 100}%)`
          : undefined
      const maskStyle = 'mask' in clip ? cssMaskStyle(clip.mask, tick - clip.start) : {}
      const isAdjustment = clip.kind === 'shape' && !!clip.adjustment
      if (isAdjustment) {
        return (
          <div
            key={clip.id}
            className="plane"
            style={{
              pointerEvents: 'none',
              backdropFilter: filterStr,
              WebkitBackdropFilter: filterStr,
              maskImage: maskStyle.maskImage,
              maskSize: maskStyle.maskSize,
            }}
          />
        )
      }
      const isLocalGrade = Boolean('localGrade' in clip && clip.localGrade && 'mask' in clip && clip.mask && clip.mask.shape !== 'none')
      const chromaKey = 'chromaKey' in clip && clip.chromaKey?.enabled ? clip.chromaKey : undefined
      const mixBlendMode =
        'blendMode' in clip && clip.blendMode && clip.blendMode !== 'normal'
          ? (clip.blendMode as CSSProperties['mixBlendMode'])
          : undefined
      const vignette = 'filter' in clip && clip.filter?.vignette ? clip.filter.vignette : 0
      const flipH = 'flipH' in clip && clip.flipH ? -1 : 1
      const flipV = 'flipV' in clip && clip.flipV ? -1 : 1
      const inlineEditing = clip.kind === 'text' && editingTextId === clip.id && !playing
      const bg = p.settings.background
      const showBlurBg =
        (bg?.mode === 'blur' || bg?.mode === 'extend') &&
        lane.id === p.tracks.main.id &&
        (clip.kind === 'video' || clip.kind === 'image')
      return (
        <div
          key={clip.id}
          className={'plane ' + (selected.includes(clip.id) && !playing ? 'current' : '')}
          style={{
            translate: t.x * 100 + tr.offsetXPercent + '% ' + t.y * 100 + '%',
            transform: `rotate(${t.rotation}deg) scale(${t.scale * tr.scaleFactor})`,
            mixBlendMode,
            clipPath: tr.wipe,
          }}
        >
          {showBlurBg && (
            <div
              aria-hidden
              style={{
                position: 'absolute',
                inset: '-10%',
                filter: `blur(${Math.round((bg?.blur ?? 24) * 0.7)}px) brightness(0.75)`,
                pointerEvents: 'none',
                overflow: 'hidden',
              }}
            >
              {clip.kind === 'image' ? (
                <img
                  src={'lumia://preview/' + clip.assetId + '?v=' + version}
                  alt=""
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : (
                <img
                  src={'lumia://thumbnail/' + clip.assetId + '?v=' + version}
                  alt=""
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              )}
            </div>
          )}
          <div
            style={{
              opacity: t.opacity * tr.opacityFactor,
              width: '100%',
              height: '100%',
              transform: flipH === -1 || flipV === -1 ? `scale(${flipH}, ${flipV})` : undefined,
              filter: isLocalGrade ? undefined : filterStr,
              clipPath: cropClipPath ?? (isLocalGrade ? undefined : maskStyle.clipPath),
              maskImage: isLocalGrade ? undefined : maskStyle.maskImage,
              maskSize: isLocalGrade ? undefined : maskStyle.maskSize,
              WebkitMaskImage: isLocalGrade ? undefined : maskStyle.WebkitMaskImage,
              position: 'relative',
            }}
          >
            {isLocalGrade && filterStr && (
              <div
                aria-hidden
                style={{
                  position: 'absolute',
                  inset: 0,
                  zIndex: 2,
                  pointerEvents: 'none',
                  backdropFilter: filterStr,
                  WebkitBackdropFilter: filterStr,
                  maskImage: maskStyle.maskImage,
                  maskSize: maskStyle.maskSize,
                }}
              />
            )}
            {clip.kind === 'text' && clip.effect ? (
              <Motion clip={clip} />
            ) : clip.kind === 'text' || clip.kind === 'shape' ? (
              <Plane
                clip={clip}
                size={p.canvas}
                localTick={clip.kind === 'text' && clip.karaoke?.enabled ? tick - clip.start : undefined}
              />
            ) : clip.kind === 'image' ? (
              chromaKey ? (
                <ChromaImage src={'lumia://preview/' + clip.assetId + '?v=' + version} chromaKey={chromaKey} />
              ) : (
                <img src={'lumia://preview/' + clip.assetId + '?v=' + version} alt="" draggable={false} />
              )
            ) : clip.kind === 'video' && chromaKey ? (
              <ChromaVideo
                clip={clip}
                muted={lane.muted || (lanes(p.tracks).some((l) => l.solo) && !lane.solo)}
                playing={playing}
                chromaKey={chromaKey}
              />
            ) : (
              <Playback
                clip={clip}
                muted={lane.muted || (lanes(p.tracks).some((l) => l.solo) && !lane.solo)}
                playing={playing}
                trackGain={lane.gain ?? 1}
                trackPan={lane.pan ?? 0}
              />
            )}
            {vignette > 0 && clip.kind !== 'audio' && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  pointerEvents: 'none',
                  background: `radial-gradient(circle, transparent ${Math.round(70 - vignette * 30)}%, rgba(0,0,0,${(vignette * 0.8).toFixed(2)}) 100%)`,
                }}
              />
            )}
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
          {!lane.locked && clip.kind !== 'audio' && !playing && (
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
                <textarea
                  className="inline-text-editor"
                  aria-label="画布内编辑文字"
                  autoFocus
                  defaultValue={clip.text}
                  maxLength={500}
                  onPointerDown={(e) => e.stopPropagation()}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.key === 'Escape') {
                      onEndEditText()
                    } else if (e.key === 'Enter' && (e.ctrlKey || !e.shiftKey)) {
                      e.preventDefault()
                      const val = e.currentTarget.value
                      if (val !== clip.text) update({ ...clip, text: val })
                      onEndEditText()
                    }
                  }}
                  onBlur={(e) => {
                    const val = e.currentTarget.value
                    if (val !== clip.text) update({ ...clip, text: val })
                    onEndEditText()
                  }}
                />
              ) : (
                selected.includes(clip.id) && (
                  <>
                    <i data-handle="scale-nw" title="缩放" style={{ scale: 1 / t.scale }} />
                    <i data-handle="scale-ne" title="缩放" style={{ scale: 1 / t.scale }} />
                    <i data-handle="scale-sw" title="缩放" style={{ scale: 1 / t.scale }} />
                    <i data-handle="scale" title="缩放" style={{ scale: 1 / t.scale }} />
                    <i data-handle="rotate" title="旋转" style={{ scale: 1 / t.scale }} />
                  </>
                )
              )}
            </div>
          )}
        </div>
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
export function Preview() {
  const selecting = useAI((s) => s.selecting)
  const original = useEditor((s) => s.project)
  const preview = useAI((store) =>
    store.preview?.id === original.id && (!store.pending || store.pending.baseRevision === original.revision)
      ? store.preview
      : undefined,
  )
  const p = preview ?? original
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
    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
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
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), { once: true })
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
          disabled={!end}
          onClick={() => {
            set({ playing: false })
            aiSet({ selecting: !selecting })
          }}
        >
          圈选给 AI
        </Tool>
        <button className="format" onClick={() => set({ modal: 'settings' })} title="工程设置">
          <Monitor size={14} />
          {ratioLabel(p.canvas)} / {p.canvas.width}×{p.canvas.height}
          <span className="divider" />
          {+(p.fps.num / p.fps.den).toFixed(2)} fps
        </button>
      </div>
      <div className={'viewport' + (zoom > 1 ? ' zoomed' : '')} onPointerDown={startPan}>
        <div className={'screen' + (selecting ? ' selecting' : '')} style={{ ...screenStyle, pointerEvents: preview ? 'none' : undefined }} onPointerDown={marquee}>
          <Layers
            p={p}
            playing={playing}
            onSnap={setGuides}
            editingTextId={editingTextId}
            onStartEditText={setEditingTextId}
            onEndEditText={() => setEditingTextId(undefined)}
          />
          {guides.x && <div className="snap-guide-x" aria-hidden />}
          {guides.y && <div className="snap-guide-y" aria-hidden />}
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
