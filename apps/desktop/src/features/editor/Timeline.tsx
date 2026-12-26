import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from 'react'
import {
  AudioLines,
  BookmarkPlus,
  Bookmark,
  Camera,
  ClipboardCopy,
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  Film,
  Image,
  Layers2,
  LockKeyhole,
  LockKeyholeOpen,
  Magnet,
  Maximize2,
  Music2,
  Redo2,
  Scissors,
  Shapes,
  Sparkles,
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
import {
  detectBeatBookmarks,
  drag,
  dropClip,
  insert,
  replace,
  setClipSpeed,
  sourceTick,
  splitClipAtSourceTicks,
  timelineRows,
  type DropSpot,
} from '@lumia/editor-core'
import { clearGuide, dropOnTimeline, gutter, showGuide, spotAt } from './drop'
import {
  SECOND,
  duration,
  filterCatalog,
  frame,
  timecode,
  transitionCatalog,
  type Clip,
  type Project,
  type Track,
} from '@lumia/core-schema'
import { Tool, Waveform } from '../../components/ui'
import { swatches } from './graphics'
import { Ghost, GhostLanes } from './Assistant'
import { titles } from './Inspector'
import { addMedia, studio } from '../style-skills/client'
import {
  add,
  notify,
  bookmark,
  changeHistory,
  choose,
  commit,
  copyClipAttributes,
  edit,
  pasteClipAttributes,
  scene,
  seek,
  set,
  state,
  update,
  useEditor,
} from './state'

const trackIcons = { video: Film, audio: AudioLines, text: Type, image: Image, shape: Shapes }
function Toolbar({ p, zoom, onFit }: { p: Project; zoom: number; onFit: () => void }) {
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
        {p.otherScenes.length > 0 && (
          <Tool
            icon={Trash2}
            label="删除当前场景"
            size={13}
            onClick={() => commit('删除场景', [{ type: 'deleteScene', id: p.sceneId }], [])}
          />
        )}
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
      <Tool icon={Maximize2} label="适配全片视野" onClick={onFit} />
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
function Segment({
  item,
  lane,
  p,
  zoom,
  onMenu,
}: {
  item: Clip
  lane: Track
  p: Project
  zoom: number
  onMenu: (e: React.MouseEvent, item: Clip, lane: Track) => void
}) {
  const active = useEditor((s) => s.selected.includes(item.id))
  const ref = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    if (active && state().selected[0] === item.id) {
      ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [active, item.id, item.trackId])
  const asset = 'assetId' in item ? p.assets.find((a) => a.id === item.assetId) : undefined
  const name = asset?.name ?? (item.kind === 'text' ? item.text : titles[item.kind])
  const clipWidth = ((item.end - item.start) / SECOND) * zoom
  const badges: { text: string; kind: 'speed' | 'fx' | 'filter' | 'blend' }[] = []
  if ('speed' in item && item.speed && Math.abs(item.speed - 1) > 0.01) {
    badges.push({ text: `${Number(item.speed.toFixed(2))}x`, kind: 'speed' })
  }
  if ('reversed' in item && item.reversed) {
    badges.push({ text: '倒放', kind: 'speed' })
  }
  if ('filter' in item && item.filter) {
    const f = item.filter
    const activeFilter =
      f.preset !== 'none' ||
      f.brightness !== 0 ||
      f.contrast !== 1 ||
      f.saturation !== 1 ||
      f.temperature !== 0 ||
      f.vignette > 0
    if (activeFilter) {
      badges.push({
        text: f.preset !== 'none' ? filterCatalog[f.preset].label : '调色',
        kind: 'filter',
      })
    }
  }
  if ('blendMode' in item && item.blendMode && item.blendMode !== 'normal') {
    badges.push({ text: item.blendMode === 'screen' ? '滤色' : item.blendMode, kind: 'blend' })
  }
  if ('chromaKey' in item && item.chromaKey?.enabled) {
    badges.push({ text: '抠像', kind: 'blend' })
  }
  if ('mask' in item && item.mask && item.mask.shape !== 'none') {
    badges.push({ text: '蒙版', kind: 'fx' })
  }
  if ('filter' in item && item.filter?.lutPath) {
    badges.push({ text: 'LUT', kind: 'filter' })
  }
  if ('audioFx' in item && (item.audioFx?.denoise || item.audioFx?.loudnorm || (item.audioFx?.voice && item.audioFx.voice !== 'none'))) {
    badges.push({ text: item.audioFx.voice && item.audioFx.voice !== 'none' ? '变声' : '降噪', kind: 'blend' })
  }
  if ('enhance' in item && (item.enhance?.deflicker || item.enhance?.delogo || item.enhance?.slowMoInterpolate)) {
    badges.push({ text: '增强', kind: 'fx' })
  }
  if (item.kind === 'text' && item.effect) {
    badges.push({ text: '动效', kind: 'fx' })
  }
  const trIn = 'transitionIn' in item ? item.transitionIn : undefined
  const trOut = 'transitionOut' in item ? item.transitionOut : undefined
  const fadeIn = 'audioFade' in item && item.audioFade?.fadeIn ? item.audioFade.fadeIn : 0
  const fadeOut = 'audioFade' in item && item.audioFade?.fadeOut ? item.audioFade.fadeOut : 0
  return (
    <button
      ref={ref}
      className={'clip ' + item.kind}
      data-clip={item.id}
      title={name}
      aria-label={name}
      aria-pressed={active}
      onPointerDown={(e) => beginDrag(e, item, lane, zoom)}
      onContextMenu={(e) => onMenu(e, item, lane)}
      onClick={(e) => {
        if (!e.detail) {
          choose([item.id])
          seek(item.start)
        }
      }}
      style={{
        left: (item.start / SECOND) * zoom,
        width: 'var(--proposed, ' + clipWidth + 'px)',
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
      {fadeIn > 0 && (
        <span
          className="clip-fade in"
          style={{ width: Math.min(clipWidth * 0.45, (fadeIn / SECOND) * zoom) }}
          title={`音频淡入 ${(fadeIn / SECOND).toFixed(1)}s`}
        />
      )}
      {fadeOut > 0 && (
        <span
          className="clip-fade out"
          style={{ width: Math.min(clipWidth * 0.45, (fadeOut / SECOND) * zoom) }}
          title={`音频淡出 ${(fadeOut / SECOND).toFixed(1)}s`}
        />
      )}
      {trIn && (
        <span
          className="clip-tr in"
          style={{ width: Math.max(12, Math.min(clipWidth * 0.45, (trIn.durationTicks / SECOND) * zoom)) }}
          title={`入场转场: ${transitionCatalog[trIn.type].label}`}
        >
          {clipWidth > 72 && transitionCatalog[trIn.type].label}
        </span>
      )}
      {trOut && (
        <span
          className="clip-tr out"
          style={{ width: Math.max(12, Math.min(clipWidth * 0.45, (trOut.durationTicks / SECOND) * zoom)) }}
          title={`退场转场: ${transitionCatalog[trOut.type].label}`}
        >
          {clipWidth > 72 && transitionCatalog[trOut.type].label}
        </span>
      )}
      <span className="clip-name truncate">
        {name}
        {clipWidth > 155 && (
          <span className="clip-length">{timecode(item.end - item.start, p.fps).slice(3)}</span>
        )}
      </span>
      {badges.length > 0 && clipWidth > 44 && (
        <span className="clip-badges" aria-hidden>
          {badges.slice(0, 3).map((b, idx) => (
            <span key={idx} className={'clip-badge ' + b.kind}>
              {b.text}
            </span>
          ))}
        </span>
      )}
      <i data-edge="start" />
      <i data-edge="end" />
      {item.keyframes
        ?.filter((k) => k.at >= item.in && k.at < item.out)
        .map((k) => (
          <span
            key={k.at}
            className="key-marker"
            style={{ left: Math.max(8, ((k.at - item.in) / SECOND) * zoom) }}
          />
        ))}
    </button>
  )
}
type ContextState =
  | { kind: 'clip'; x: number; y: number; clip: Clip; lane: Track }
  | { kind: 'track'; x: number; y: number; tick: number }
  | null

export function Timeline() {
  const p = useEditor((s) => s.project)
  const zoom = useEditor((s) => s.zoom)
  const scroll = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [menu, setMenu] = useState<ContextState>(null)
  const [bounds, measure] = useState({ left: 0, width: 1500 })
  const dragging = useEditor((s) => s.draggingAsset)
  useLayoutEffect(() => {
    if (!dragging && scroll.current) clearGuide(scroll.current)
  }, [dragging])
  useLayoutEffect(() => {
    const el = scroll.current!
    const updateBounds = () => measure({ left: el.scrollLeft, width: el.clientWidth })
    const observer = new ResizeObserver(updateBounds)
    observer.observe(el)
    el.addEventListener('scroll', updateBounds)
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', updateBounds)
    }
  }, [])
  useEffect(() => {
    const el = menuRef.current
    if (!el) return
    if (menu) {
      const w = 220
      const h = menu.kind === 'clip' ? 310 : 170
      const left = Math.max(8, Math.min(window.innerWidth - w - 8, menu.x))
      const top = Math.max(8, Math.min(window.innerHeight - h - 8, menu.y))
      el.style.left = left + 'px'
      el.style.top = top + 'px'
      try {
        if (!el.matches(':popover-open')) el.showPopover()
      } catch {
        // fallback if already open
      }
    } else {
      try {
        if (el.matches(':popover-open')) el.hidePopover()
      } catch {
        // ignore
      }
    }
  }, [menu])
  const closeMenu = () => setMenu(null)
  const openClipMenu = (e: React.MouseEvent, item: Clip, lane: Track) => {
    e.preventDefault()
    e.stopPropagation()
    if (!state().selected.includes(item.id)) choose([item.id])
    set({ playing: false })
    setMenu({ kind: 'clip', x: e.clientX, y: e.clientY, clip: item, lane })
  }
  const openTrackMenu = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-clip]')) return
    e.preventDefault()
    const el = scroll.current
    const x = el ? e.clientX - el.getBoundingClientRect().left - gutter + el.scrollLeft : 0
    const at = Math.max(0, (x / state().zoom) * SECOND)
    seek(at)
    setMenu({ kind: 'track', x: e.clientX, y: e.clientY, tick: at })
  }
  const fitAll = () => {
    const el = scroll.current
    const total = duration(p.tracks)
    if (!el || !total) {
      set({ zoom: 84 })
      return
    }
    const avail = Math.max(200, el.clientWidth - gutter - 48)
    const nextZoom = Math.max(4, Math.min(420, avail / (total / SECOND)))
    set({ zoom: nextZoom })
    el.scrollLeft = 0
  }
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
  const menuClipAsset =
    menu?.kind === 'clip' && 'assetId' in menu.clip
      ? p.assets.find((a) => a.id === (menu.clip as Extract<Clip, { assetId: string }>).assetId)
      : undefined
  return (
    <section className="panel timeline" aria-label="时间线">
      <Toolbar p={p} zoom={zoom} onFit={fitAll} />
      <div
        className="track-scroll"
        ref={scroll}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault()
            const el = scroll.current!
            const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2
            const next = Math.max(4, Math.min(420, zoom * factor))
            const pointerX = e.clientX - el.getBoundingClientRect().left - gutter
            const timeAtCursor = (el.scrollLeft + pointerX) / zoom
            set({ zoom: next })
            requestAnimationFrame(() => {
              el.scrollLeft = Math.max(0, timeAtCursor * next - pointerX)
            })
          } else if (e.shiftKey && Math.abs(e.deltaY) > 0) {
            scroll.current!.scrollLeft += e.deltaY
          }
        }}
      >
        <div
          className={'track-inner' + (rows.length >= 4 ? ' compact' : '')}
          style={{ width }}
          onContextMenu={openTrackMenu}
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
                  <span className="track-hint">拖入素材开始剪辑（右键可打开快捷菜单，Ctrl+滚轮缩放）</span>
                )}
                <Ghost lane={lane.id} zoom={zoom} />
                {lane.clips
                  .filter(
                    (c) =>
                      (c.end / SECOND) * zoom > bounds.left - 300 &&
                      (c.start / SECOND) * zoom < bounds.left + bounds.width + 300,
                  )
                  .map((c) => (
                    <Segment key={c.id} p={p} lane={lane} item={c} zoom={zoom} onMenu={openClipMenu} />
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
      <div
        ref={menuRef}
        popover="auto"
        className="context-menu"
        role="menu"
        aria-label="时间线快捷菜单"
        onToggle={(e) => {
          if ((e.nativeEvent as ToggleEvent).newState === 'closed') setMenu(null)
        }}
      >
        {menu?.kind === 'clip' && (
          <>
            <button type="button" role="menuitem" onClick={() => { edit('split'); closeMenu() }}>
              <Scissors size={14} /> 分割片段 <kbd>B</kbd>
            </button>
            <button type="button" role="menuitem" onClick={() => { edit('left'); closeMenu() }}>
              <StepBack size={14} /> 裁掉左侧
            </button>
            <button type="button" role="menuitem" onClick={() => { edit('right'); closeMenu() }}>
              <StepForward size={14} /> 裁掉右侧
            </button>
            <button type="button" role="menuitem" onClick={() => { edit('copy'); closeMenu() }}>
              <Copy size={14} /> 复制片段 <kbd>Ctrl+D</kbd>
            </button>
            <button type="button" role="menuitem" onClick={() => { copyClipAttributes(menu.clip); closeMenu() }}>
              <ClipboardCopy size={14} /> 复制样式属性
            </button>
            {state().copiedStyle && (
              <button type="button" role="menuitem" onClick={() => { pasteClipAttributes(menu.clip); closeMenu() }}>
                <ClipboardPaste size={14} /> 粘贴样式属性
              </button>
            )}
            {menu.clip.kind === 'video' && !menu.lane.locked && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    const targetClip = menu.clip
                    closeMenu()
                    if (targetClip.kind !== 'video') return
                    try {
                      const frozen = await window.lumia.freezeFrame(
                        targetClip.assetId,
                        sourceTick(targetClip, state().tick),
                        p.settings.proxy,
                      )
                      const ops = [{ type: 'addAsset' as const, asset: frozen }, ...insert(state().project, frozen, state().tick)]
                      if (commit('定格画面', ops)) notify('已提取定格画面', 'ok')
                    } catch (err) {
                      notify(err)
                    }
                  }}
                >
                  <Camera size={14} /> 定格当前帧
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={async () => {
                    const targetClip = menu.clip
                    closeMenu()
                    if (targetClip.kind !== 'video') return
                    try {
                      const cuts = await window.lumia.detectScenes(targetClip.assetId, 0.32)
                      const ops = splitClipAtSourceTicks(state().project, targetClip, cuts)
                      if (commit('智能镜头分割', ops)) notify(`已自动拆分为 ${cuts.length + 1} 个镜头`, 'ok')
                    } catch (err) {
                      notify(err)
                    }
                  }}
                >
                  <Scissors size={14} /> 智能镜头分割
                </button>
              </>
            )}
            {(menu.clip.kind === 'video' || menu.clip.kind === 'audio') && !menu.lane.locked && (
              <div className="context-subrow" role="group" aria-label="快捷变速">
                <span>变速</span>
                {[0.5, 1, 1.5, 2].map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={(menu.clip as Extract<Clip, { kind: 'video' | 'audio' }>).speed === s ? 'active' : ''}
                    onClick={() => {
                      if (menu.clip.kind !== 'video' && menu.clip.kind !== 'audio') return
                      try {
                        commit('调整速度', setClipSpeed(p, menu.clip, s, menu.clip.reversed))
                      } catch (err) {
                        notify(err)
                      }
                      closeMenu()
                    }}
                  >
                    {s}x
                  </button>
                ))}
              </div>
            )}
            {menu.clip.kind !== 'audio' && !menu.lane.locked && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  if (menu.clip.kind === 'audio') return
                  const hasTr = Boolean(menu.clip.transitionIn)
                  update({
                    ...menu.clip,
                    transitionIn: hasTr ? undefined : { type: 'crossfade', durationTicks: Math.round(SECOND * 0.5) },
                  })
                  closeMenu()
                }}
              >
                <Sparkles size={14} />
                {'transitionIn' in menu.clip && menu.clip.transitionIn ? '清除入场转场' : '添加入场叠化 (0.5s)'}
              </button>
            )}
            {(menu.clip.kind === 'video' || menu.clip.kind === 'audio') && menuClipAsset?.waveform && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  if (menu.clip.kind !== 'video' && menu.clip.kind !== 'audio') return
                  try {
                    const marks = detectBeatBookmarks(p, menu.clip, menuClipAsset)
                    commit(
                      '自动打节拍卡点',
                      marks.map((bm) => ({ type: 'bookmark', bookmark: bm })),
                    )
                    notify(`已自动标记 ${marks.length} 个节拍卡点`, 'ok')
                  } catch (err) {
                    notify(err)
                  }
                  closeMenu()
                }}
              >
                <AudioLines size={14} /> 自动打节拍卡点
              </button>
            )}
            {menu.clip.kind === 'video' && menuClipAsset?.hasAudio && !menu.lane.locked && (
              <button
                type="button"
                role="menuitem"
                onClick={async () => {
                  const targetClip = menu.clip
                  const targetAsset = menuClipAsset
                  closeMenu()
                  const res = await studio({ action: 'useSound', assetId: targetAsset.id })
                  if (res?.media) {
                    update({ ...targetClip, transform: { ...targetClip.transform, volume: 0 } })
                    addMedia(res.media)
                    notify('已分离音频')
                  }
                }}
              >
                <Music2 size={14} /> 分离音频到音轨
              </button>
            )}
            <hr />
            <button type="button" role="menuitem" className="danger" onClick={() => { edit('delete'); closeMenu() }}>
              <Trash2 size={14} /> 删除片段 <kbd>Del</kbd>
            </button>
          </>
        )}
        {menu?.kind === 'track' && (
          <>
            <button type="button" role="menuitem" onClick={() => { add('text', menu.tick); closeMenu() }}>
              <Type size={14} /> 在此处添加文字
            </button>
            <button type="button" role="menuitem" onClick={() => { add('shape', menu.tick); closeMenu() }}>
              <Shapes size={14} /> 在此处添加图形
            </button>
            <button type="button" role="menuitem" onClick={() => { bookmark(); closeMenu() }}>
              <BookmarkPlus size={14} /> 在此处添加书签 <kbd>M</kbd>
            </button>
            <hr />
            <button type="button" role="menuitem" onClick={() => { fitAll(); closeMenu() }}>
              <Maximize2 size={14} /> 适配全片视野
            </button>
          </>
        )}
      </div>
    </section>
  )
}
