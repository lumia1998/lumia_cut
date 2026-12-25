import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react'
import { Expand, Pause, Play, SkipBack, SkipForward, Monitor, Maximize2, Minimize2 } from 'lucide-react'
import { SECOND, duration, frame, lanes, timecode, type Clip, type Project } from '@lumia/core-schema'
import { Tool } from '../../components/ui'
import { choose, notify, seek, set, state, toggle, update, useEditor } from './state'
import { layerSize, paint, type Graphic } from './graphics'
import {Motion} from './Effects'
import {useAI,aiSet} from './assistantState'
import {Scan} from 'lucide-react'
import {transformAt,updateTransform} from '@lumia/editor-core'

let clock: AudioContext
function audio() {
  return (clock ??= new AudioContext())
}
const sources = new WeakMap<HTMLMediaElement, GainNode>()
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
const Plane = memo(function Plane({ clip }: { clip: Graphic }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => paint(ref.current!, clip), [clip])
  return <canvas ref={ref} />
})
const Playback = memo(function Playback({
  clip,
  muted,
  playing,
}: {
  clip: Extract<Clip, { kind: 'audio' | 'video' }>
  muted: boolean
  playing: boolean
}) {
  const ref = useRef<HTMLMediaElement | null>(null)
  const version = useEditor((s) => s.mediaVersion)
  useLayoutEffect(() => {
    const media = ref.current!
    const context = audio()
    let gain = sources.get(media)
    if (!gain) {
      gain = context.createGain()
      context.createMediaElementSource(media).connect(gain).connect(context.destination)
      sources.set(media, gain)
    }
    gain.gain.value = muted ? 0 : clip.transform.volume
    const sync = (tick: number, force: boolean) => {
      const target = Math.max(0, (tick - clip.start + clip.in) / SECOND)
      if (force || (!media.seeking && Math.abs(target - media.currentTime) > 0.085))
        media.currentTime = target
    }
    sync(state().tick, !playing)
    if (playing)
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
  }, [clip, muted, playing, version])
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

function moveLayer(e: PointerEvent<HTMLDivElement>, item: Clip) {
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
  const at=state().tick
  const t = transformAt(item,at)
  const start = { x: e.clientX, y: e.clientY }
  const next = { ...t }
  const handle = (e.target as HTMLElement).dataset.handle
  const center = { x: rect.left + rect.width * (0.5 + t.x), y: rect.top + rect.height * (0.5 + t.y) }
  const polar = (x: number, y: number) => Math.atan2(y - center.y, x - center.x)
  const distance = (x: number, y: number) => Math.hypot(x - center.x, y - center.y)
  choose([item.id])
  set({ playing: false })
  const fit = (n: number) =>
    Math.abs(n) < 0.008 && state().project.settings.snapping ? 0 : Math.max(-2, Math.min(2, n))
  const move = (event: globalThis.PointerEvent) => {
    if (handle === 'rotate') {
      const delta = polar(event.clientX, event.clientY) - polar(start.x, start.y)
      const angle = Math.round(t.rotation + (delta * 180) / Math.PI)
      next.rotation = ((angle + 540) % 360) - 180
    } else if (handle === 'scale') {
      const ratio = distance(event.clientX, event.clientY) / Math.max(1, distance(start.x, start.y))
      next.scale = Math.max(0.05, Math.min(4, t.scale * ratio))
    } else {
      next.x = fit(t.x + (event.clientX - start.x) / rect.width)
      next.y = fit(t.y + (event.clientY - start.y) / rect.height)
    }
    layer.style.translate = next.x * 100 + '% ' + next.y * 100 + '%'
    layer.style.transform = 'rotate(' + next.rotation + 'deg) scale(' + next.scale + ')'
  }
  const finish = () => {
    window.removeEventListener('pointermove', move)
    if (next.x !== t.x || next.y !== t.y || next.scale !== t.scale || next.rotation !== t.rotation)
      update(updateTransform(item,at,next))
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
      if(useAI.getState().selecting){
        aiSet({selecting:false})
        const x=Math.max(rect.left,Math.min(start.x,event.clientX))
        const y=Math.max(rect.top,Math.min(start.y,event.clientY))
        const width=Math.min(rect.right,Math.max(start.x,event.clientX))-x
        const height=Math.min(rect.bottom,Math.max(start.y,event.clientY))-y
        if(width<5||height<5)return
        const tick=state().tick
        set({panel:'ai'})
        void window.lumia.thumbnail({x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)}).then(thumbnail=>{
          aiSet({region:{tick,ids:keys,x:(x-rect.left)/rect.width,y:(y-rect.top)/rect.height,width:width/rect.width,height:height/rect.height,thumbnail}})
        }).catch(notify)
        return
      }
      choose(keys)
    },
    { once: true },
  )
}
const Layers = memo(function Layers({ p, playing }: { p: Project; playing: boolean }) {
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
      const t = transformAt(clip,tick)
      return (
        <div
          key={clip.id}
          className={'plane ' + (selected.includes(clip.id) && !playing ? 'current' : '')}
          style={{
            translate: t.x * 100 + '% ' + t.y * 100 + '%',
            transform: 'rotate(' + t.rotation + 'deg) scale(' + t.scale + ')',
          }}
        >
          <div style={{ opacity: t.opacity, width: '100%', height: '100%' }}>
            {clip.kind==='text' && clip.effect ? <Motion clip={clip}/> : clip.kind === 'text' || clip.kind === 'shape' ? (
              <Plane clip={clip} />
            ) : clip.kind === 'image' ? (
              <img src={'lumia://preview/' + clip.assetId + '?v=' + version} alt="" draggable={false} />
            ) : (
              <Playback clip={clip} muted={lane.muted} playing={playing} />
            )}
          </div>
          {!lane.locked && clip.kind !== 'audio' && !playing && (
            <div
              className="layer-target"
              data-layer={clip.id}
              style={size}
              onPointerDown={(e) => moveLayer(e, clip)}
            >
              {selected.includes(clip.id) && (
                <>
                  <i data-handle="scale" title="缩放" style={{ scale: 1 / t.scale }} />
                  <i data-handle="rotate" title="旋转" style={{ scale: 1 / t.scale }} />
                </>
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
export function Preview() {
  const selecting=useAI(s=>s.selecting)
  const p = useEditor((s) => s.project)
  const playing = useEditor((s) => s.playing)
  const [zoom, setZoom] = useState(1)
  const [full, setFull] = useState(false)
  const panel = useRef<HTMLElement>(null)
  const end = duration(p.tracks)
  useClock(playing, p)
  useEffect(() => {
    const listen = () => setFull(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', listen)
    return () => document.removeEventListener('fullscreenchange', listen)
  }, [])
  return (
    <section className="panel preview" ref={panel} aria-label="播放器">
      <div className="panel-title">
        <h2>预览</h2>
        <div className="grow" />
        <Tool icon={Scan} label="圈选给 AI" aria-pressed={selecting} disabled={!end} onClick={()=>{set({playing:false});aiSet({selecting:!selecting})}}>圈选给 AI</Tool>
        <button className="format" onClick={() => set({ modal: 'settings' })} title="工程设置">
          <Monitor size={14} />
          {p.canvas.height}p<span className="divider" />
          {+(p.fps.num / p.fps.den).toFixed(2)} fps
        </button>
      </div>
      <div className="viewport">
        <div className={'screen'+(selecting?' selecting':'')} style={{ scale: zoom }} onPointerDown={marquee}>
          <Layers p={p} playing={playing} />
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
