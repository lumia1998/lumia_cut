import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from 'react'
import {
  AudioLines,
  BookmarkPlus,
  Bookmark,
  Copy,
  Eye,
  EyeOff,
  Film,
  Image,
  Layers2,
  LockKeyhole,
  LockKeyholeOpen,
  Magnet,
  Redo2,
  Scissors,
  Shapes,
  SquareSplitHorizontal,
  StepBack,
  StepForward,
  Trash2,
  Type,
  Undo2,
  Volume2,
  VolumeX,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { drag, dropClip, replace, timelineRows, type DropSpot } from '@lumia/editor-core'
import { clearGuide, dropOnTimeline, gutter, showGuide, spotAt } from './drop'
import { SECOND, duration, frame, timecode, type Clip, type Project, type Track } from '@lumia/core-schema'
import { Tool, Waveform } from '../../components/ui'
import { swatches } from './graphics'
import {Ghost,GhostLanes} from './Assistant'
import { titles } from './Inspector'
import {
  add,
  notify,
  bookmark,
  changeHistory,
  choose,
  commit,
  edit,
  scene,
  seek,
  set,
  state,
  useEditor,
} from './state'

const trackIcons = { video: Film, audio: AudioLines, text: Type, image: Image, shape: Shapes }
function Toolbar({ p, zoom }: { p: Project; zoom: number }) {
  const undo = useEditor((s) => s.undo)
  const redo = useEditor((s) => s.redo)
  const disabled = useEditor((s) => !s.selected.length)
  const toggle = (key: 'snapping' | 'ripple') =>
    commit('编辑模式', [{ type: 'settings', settings: { ...p.settings, [key]: !p.settings[key] } }])
  return (
    <div className="timeline-tools">
      <Tool icon={Undo2} label="撤销 Ctrl+Z" disabled={!undo} onClick={() => changeHistory(true)} />
      <Tool icon={Redo2} label="重做 Ctrl+Y" disabled={!redo} onClick={() => changeHistory(false)} />
      <span className="divider" />
      <Tool icon={Scissors} label="分割 B" disabled={disabled} onClick={() => edit('split')} />
      <Tool icon={StepBack} label="裁掉左侧" disabled={disabled} onClick={() => edit('left')} />
      <Tool icon={StepForward} label="裁掉右侧" disabled={disabled} onClick={() => edit('right')} />
      <Tool icon={Copy} label="复制 Ctrl+D" disabled={disabled} onClick={() => edit('copy')} />
      <Tool icon={Trash2} label="删除 Delete" disabled={disabled} onClick={() => edit('delete')} />
      <span className="divider" />
      <Tool icon={Type} label="添加文字" onClick={() => add('text')} />
      <Tool icon={Shapes} label="添加图形" onClick={() => add('shape')} />
      <Tool icon={BookmarkPlus} label="添加书签 M" onClick={() => bookmark()} />
      <div className="grow" />
      <div className="scene">
        <Layers2 size={14} />
        <select aria-label="场景" value={p.sceneId} onChange={(e) => scene(e.target.value)}>
          <option value={p.sceneId}>{p.sceneName}</option>
          {p.otherScenes.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
          <option value="new">新建场景</option>
        </select>
      </div>
      <div className="grow" />
      <Tool
        icon={Magnet}
        label="吸附"
        aria-pressed={p.settings.snapping}
        onClick={() => toggle('snapping')}
      />
      <Tool
        icon={SquareSplitHorizontal}
        label="涟漪编辑"
        aria-pressed={p.settings.ripple}
        onClick={() => toggle('ripple')}
      />
      <span className="divider" />
      <Tool icon={ZoomOut} label="缩小时间线" onClick={() => set({ zoom: Math.max(4, zoom / 1.5) })} />
      <input
        className="timeline-zoom"
        type="range"
        min={4}
        max={420}
        value={zoom}
        aria-label="时间线缩放"
        onChange={(e) => set({ zoom: +e.target.value })}
      />
      <Tool icon={ZoomIn} label="放大时间线" onClick={() => set({ zoom: Math.min(420, zoom * 1.5) })} />
    </div>
  )
}
function TrackName({ lane, number }: { lane: Track; number: number }) {
  const Icon = trackIcons[lane.kind]
  const name = (lane.kind === 'video' ? '画面' : titles[lane.kind]) + ' ' + number
  const change = (field: 'locked' | 'hidden' | 'muted') =>
    commit('轨道选项', [{ type: 'track', id: lane.id, field, value: !lane[field] }])
  return (
    <div className="lane-name" role="group" aria-label={name}>
      <span className="track-label" title={name}>
        <Icon size={15} />
        {number}
      </span>
      <div className="flex">
        <Tool
          icon={lane.locked ? LockKeyhole : LockKeyholeOpen}
          label={lane.locked ? '解锁轨道' : '锁定轨道'}
          aria-pressed={lane.locked}
          size={13}
          onClick={() => change('locked')}
        />
        {lane.kind !== 'audio' && (
          <Tool
            icon={lane.hidden ? EyeOff : Eye}
            label={lane.hidden ? '显示轨道' : '隐藏轨道'}
            size={14}
            onClick={() => change('hidden')}
          />
        )}
        {(lane.kind === 'video' || lane.kind === 'audio') && (
          <Tool
            icon={lane.muted ? VolumeX : Volume2}
            label={lane.muted ? '取消静音' : '静音'}
            size={14}
            onClick={() => change('muted')}
          />
        )}
      </div>
    </div>
  )
}
function scrub(event: PointerEvent, scroll: HTMLDivElement) {
  if (event.button !== 0) return
  const move = (e: { clientX: number }) => {
    const x = e.clientX - scroll.getBoundingClientRect().left - gutter + scroll.scrollLeft
    seek((x / state().zoom) * SECOND)
  }
  move(event)
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), {
    once: true,
  })
}
function Playhead({ scroll, zoom }: { scroll: RefObject<HTMLDivElement | null>; zoom: number }) {
  const tick = useEditor((s) => s.tick)
  const x = (tick / SECOND) * zoom + gutter
  useLayoutEffect(() => {
    const box = scroll.current
    if (!box || !state().playing) return
    if (x > box.scrollLeft + box.clientWidth - 12 || x < box.scrollLeft + gutter)
      box.scrollLeft = x - gutter
  }, [scroll, x])
  return (
    <div className="playhead" style={{ transform: 'translateX(' + x + 'px)' }}>
      <div onPointerDown={(e) => scrub(e, scroll.current!)} />
    </div>
  )
}
function Ruler({ left, width, zoom, p }: { left: number; width: number; zoom: number; p: Project }) {
  const step = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60].find((value) => value * zoom >= 67) ?? 60
  const start = Math.floor(left / (step * zoom)) * step
  const ticks = Array.from({ length: Math.ceil(width / (step * zoom)) + 2 }, (_, i) => start + i * step)
  return (
    <div className="ruler">
      {ticks.map((s) => {
        const minutes = String(Math.floor(s / 60)).padStart(2, '0')
        const seconds = String(Math.floor(s) % 60).padStart(2, '0')
        const frames = Math.floor(((s % 1) * SECOND) / frame(p.fps))
        return (
          <div key={s} className="ruler-unit" style={{ left: s * zoom, width: zoom * step }}>
            <span>{frames ? '+' + frames + 'f' : minutes + ':' + seconds}</span>
            {[0, 1, 2, 3, 4].map((n) => (
              <i key={n} style={{ left: n * 20 + '%' }} />
            ))}
          </div>
        )
      })}
      {p.bookmarks.map((b) => (
        <button
          key={b.id}
          className="mark"
          title={b.note || '书签'}
          aria-label={b.note || '书签'}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            seek(b.at)
            bookmark(b.id)
          }}
          style={{ left: (b.at / SECOND) * zoom, color: swatches[b.color] }}
        >
          <Bookmark size={16} fill="currentColor" />
          {b.duration ? <i style={{ width: (b.duration / SECOND) * zoom }} /> : null}
        </button>
      ))}
    </div>
  )
}
function beginDrag(event: PointerEvent<HTMLButtonElement>, item: Clip, lane: Track, zoom: number) {
  event.stopPropagation()
  if (event.button !== 0) return
  const { project: p, tick, selected } = state()
  const multi = event.ctrlKey || event.metaKey || event.shiftKey
  const active = selected.includes(item.id)
  const ids = multi
    ? active
      ? selected.filter((id) => id !== item.id)
      : [...selected, item.id]
    : active
      ? selected
      : [item.id]
  choose(ids)
  set({ playing: false })
  if (lane.locked || !ids.includes(item.id)) return
  const edge = ((event.target as HTMLElement).dataset.edge ?? 'move') as 'start' | 'end' | 'move'
  const origin = event.clientX
  const content = event.currentTarget.closest<HTMLElement>('.track-inner')!
  const source = event.currentTarget
  const targets = new Map(
    [...document.querySelectorAll<HTMLElement>('[data-clip]')].map((el) => [el.dataset.clip, el]),
  )
  let changes: Clip[] = []
  let spot: DropSpot | undefined
  let invalid = false
  const reset = () => {
    clearGuide(content)
    source.style.opacity = ''
    for (const el of targets.values()) {
      el.style.translate = ''
      el.style.pointerEvents = ''
      el.style.removeProperty('--proposed')
    }
  }
  const move = (e: globalThis.PointerEvent) => {
    if (!changes.length && Math.hypot(e.clientX - origin, e.clientY - event.clientY) < 3) return
    const delta = ((e.clientX - origin) / zoom) * SECOND
    changes = drag(p, ids, item, edge, delta, (7 / zoom) * SECOND, tick)
    if (edge === 'move' && changes.length === 1) {
      const box = content.parentElement!.getBoundingClientRect()
      invalid =
        e.clientY < box.top || e.clientY > box.bottom || e.clientX < box.left || e.clientX > box.right
      if (invalid) return clearGuide(content)
      spot = spotAt(content, e.clientY)
      source.style.opacity = '0.4'
      try {
        showGuide(content, spot, item.kind, changes[0].start, changes[0].end, item.id)
      } catch {
        invalid = true
        clearGuide(content)
      }
      return
    }
    for (const c of changes) {
      const el = targets.get(c.id)
      if (!el) continue
      el.style.pointerEvents = 'none'
      const dx = (c.start / SECOND) * zoom - parseFloat(el.style.left)
      el.style.translate = dx + 'px'
      el.style.setProperty('--proposed', ((c.end - c.start) / SECOND) * zoom + 'px')
    }
  }
  const finish = (e: globalThis.PointerEvent) => {
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', finish)
    window.removeEventListener('pointercancel', finish)
    reset()
    if (invalid || e.type === 'pointercancel') return
    if (changes.length && p.revision !== state().project.revision) return notify('工程已更新，请重新拖动')
    if (spot && changes.length === 1) {
      try {
        commit('移动片段', dropClip(p, changes[0], spot))
      } catch (error) {
        notify(error)
      }
    } else if (changes.length) commit(edge === 'move' ? '移动' : '裁剪', changes.map(replace))
    else if (!multi) {
      choose([item.id])
      if (tick < item.start || tick >= item.end) seek(item.start)
    }
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', finish, { once: true })
  window.addEventListener('pointercancel', finish, { once: true })
}
function Segment({ item, lane, p, zoom }: { item: Clip; lane: Track; p: Project; zoom: number }) {
  const active = useEditor((s) => s.selected.includes(item.id))
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (active && state().selected[0] === item.id) {
      ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [active, item.id, item.trackId])
  const asset = 'assetId' in item ? p.assets.find((a) => a.id === item.assetId) : undefined
  const name = asset?.name ?? (item.kind === 'text' ? item.text : titles[item.kind])
  return (
    <button
      ref={ref}
      className={'clip ' + item.kind}
      data-clip={item.id}
      title={name}
      aria-label={name}
      aria-pressed={active}
      onPointerDown={(e) => beginDrag(e, item, lane, zoom)}
      onClick={(e) => {
        if (!e.detail) {
          choose([item.id])
          seek(item.start)
        }
      }}
      style={{
        left: (item.start / SECOND) * zoom,
        width: 'var(--proposed, ' + ((item.end - item.start) / SECOND) * zoom + 'px)',
      }}
    >
      {asset?.thumbnail && (
        <div className="strip" style={{ backgroundImage: 'url(lumia://thumbnail/' + asset.id + ')' }} />
      )}
      {asset?.waveform && (
        <Waveform
          peaks={asset.waveform.slice(
            Math.floor((item.in / asset.durationTicks) * 384),
            Math.ceil((item.out / asset.durationTicks) * 384),
          )}
        />
      )}
      <span className="clip-name truncate">
        {name}
        {((item.end - item.start) / SECOND) * zoom > 155 && (
          <span className="clip-length">{timecode(item.end - item.start, p.fps).slice(3)}</span>
        )}
      </span>
      <i data-edge="start" />
      <i data-edge="end" />
      {item.keyframes?.filter(k=>k.at>=item.in&&k.at<item.out).map(k=><span key={k.at} className="key-marker" style={{left:Math.max(8,(k.at-item.in)/SECOND*zoom)}}/>)}
    </button>
  )
}
export function Timeline() {
  const p = useEditor((s) => s.project)
  const zoom = useEditor((s) => s.zoom)
  const scroll = useRef<HTMLDivElement>(null)
  const [bounds, measure] = useState({ left: 0, width: 1500 })
  const dragging = useEditor((s) => s.draggingAsset)
  useLayoutEffect(() => {
    if (!dragging && scroll.current) clearGuide(scroll.current)
  }, [dragging])
  useLayoutEffect(() => {
    const el = scroll.current!
    const update = () => measure({ left: el.scrollLeft, width: el.clientWidth })
    const observer = new ResizeObserver(update)
    observer.observe(el)
    el.addEventListener('scroll', update)
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', update)
    }
  }, [])
  const rows = useMemo(() => {
    const counts = new Map<string, number>()
    const numbered = (lane: Track) => {
      const number = (counts.get(lane.kind) ?? 0) + 1
      counts.set(lane.kind, number)
      return { lane, number }
    }
    const items = [p.tracks.main, ...p.tracks.overlay, ...p.tracks.audio].map(numbered)
    const order = new Map(items.map((item) => [item.lane.id, item]))
    return timelineRows(p.tracks).map((lane) => order.get(lane.id)!)
  }, [p.tracks])
  const width = Math.max(
    bounds.width,
    gutter + (Math.max(duration(p.tracks), ...p.bookmarks.map((b) => b.at)) / SECOND) * zoom + 360,
  )
  return (
    <section className="panel timeline" aria-label="时间线">
      <Toolbar p={p} zoom={zoom} />
      <div className="track-scroll" ref={scroll}>
        <div
          className={'track-inner' + (rows.length >= 4 ? ' compact' : '')}
          style={{ width }}
          onDragOver={(e) => dropOnTimeline(e, false)}
          onDrop={(e) => dropOnTimeline(e, true)}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) clearGuide(e.currentTarget)
          }}
        >
          <div className="ruler-row">
            <div className="ruler-corner" />
            <div className="ruler-hit" onPointerDown={(e) => scrub(e, scroll.current!)}>
              <Ruler {...bounds} p={p} zoom={zoom} />
            </div>
          </div>
          <div
            className="track-space above"
            onPointerDown={(e) => {
              choose([])
              scrub(e, scroll.current!)
            }}
          />
          <GhostLanes side="overlay" zoom={zoom} />
          {rows.map(({ lane, number }) => (
            <div key={lane.id} className={'lane ' + lane.kind} data-lane={lane.id} data-kind={lane.kind}>
              <TrackName lane={lane} number={number} />
              <div
                className={'track ' + (lane.hidden ? 'hidden-track' : '')}
                onPointerDown={(e) => {
                  choose([])
                  scrub(e, scroll.current!)
                }}
              >
                {!lane.clips.length && lane === p.tracks.main && (
                  <span className="track-hint">拖入素材开始剪辑</span>
                )}
                <Ghost lane={lane.id} zoom={zoom}/>
                {lane.clips
                  .filter(
                    (c) =>
                      (c.end / SECOND) * zoom > bounds.left - 300 &&
                      (c.start / SECOND) * zoom < bounds.left + bounds.width + 300,
                  )
                  .map((c) => (
                    <Segment key={c.id} p={p} lane={lane} item={c} zoom={zoom} />
                  ))}
              </div>
            </div>
          ))}
          <GhostLanes side="audio" zoom={zoom} />
          <div
            className="track-space below"
            onPointerDown={(e) => {
              choose([])
              scrub(e, scroll.current!)
            }}
          />
          <div className="drop-guide" hidden />
          <Playhead scroll={scroll} zoom={zoom} />
        </div>
      </div>
    </section>
  )
}
