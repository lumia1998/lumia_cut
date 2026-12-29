import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from 'react'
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
  addAdjustmentLayer,
  assetById,
  clipById,
  clipsInRange,
  detachSound,
  detectBeatBookmarks,
  dropClip,
  linkClips,
  magneticRemove,
  makeTrack,
  prepareDragSession,
  replace,
  rippleRemove,
  rollEdit,
  setClipSpeed,
  setClipUnlinked,
  slipEdit,
  timelineDuration as duration,
  timelineTick,
  timelineRows,
  uid,
  unlinkClips,
  type DropSpot,
} from '@lumia/editor-core'
import { clearGuide, clearSnapLine, dropOnTimeline, gutter, showGuide, showSnapLine, spotAt, watchDropGeometry } from './drop'
import {
  SECOND,
  filterCatalog,
  frame,
  isAdjustmentLayer,
  timecode,
  transitionCatalog,
  videoEffects,
  type Clip,
  type MediaAsset,
  type Project,
  type Track,
} from '@lumia/core-schema'
import { trackPointer } from '../../components/pointer'
import { ContextMenu, Tool, Waveform } from '../../components/ui'
import { swatches } from './graphics'
import { Ghost, GhostLanes } from './Assistant'
import { titles } from './Inspector'
import { studio } from '../style-skills/client'
import {
  add,
  notify,
  bookmark,
  changeHistory,
  choose,
  commit,
  copyClipAttributes,
  compound,
  edit,
  freezeFrame,
  openPasteDialog,
  pasteCategories,
  pasteClipAttributes,
  scene,
  seek,
  selectionIds,
  set,
  splitScenes,
  state,
  update,
  useEditor,
} from './state'

const trackIcons = { effect: Sparkles, video: Film, audio: AudioLines, text: Type, image: Image, shape: Shapes }
const trackKinds = ['video', 'audio', 'text', 'shape', 'effect'] as const
function Toolbar({
  p,
  zoom,
  onFit,
  showMixer,
  onToggleMixer,
}: {
  p: Project
  zoom: number
  onFit: () => void
  showMixer: boolean
  onToggleMixer: () => void
}) {
  const undo = useEditor((s) => s.undo)
  const redo = useEditor((s) => s.redo)
  const disabled = useEditor((s) => !s.selected.length)
  const selection = useEditor((store) => store.selected)
  const video = selection.length === 1 ? clipById(p.tracks).get(selection[0]) : undefined
  const nested = video?.kind === 'video' && assetById(p.assets).get(video.assetId)?.compoundSceneId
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
      <Tool
        icon={SquareSplitHorizontal}
        label="波纹删除（自动前移补空）"
        disabled={disabled}
        onClick={() => {
          const ops = rippleRemove(state().project, state().selected)
          if (ops.length) commit('波纹删除', ops, [])
        }}
      />
      {selection.length > 1 && <Tool icon={Layers2} label="创建复合片段" onClick={() => void compound()} />}
      {nested && <Tool icon={Layers2} label="编辑复合片段" onClick={() => scene(nested)} />}
      {p.assets.some((asset) => asset.compoundSceneId === p.sceneId) && (
        <>
          <Tool icon={Layers2} label="更新复合片段" onClick={() => void compound(true)}>更新复合片段</Tool>
          {p.otherScenes.length > 0 && (
            <Tool icon={StepBack} label="返回父场景" onClick={() => scene(p.otherScenes[0].id)}>
              返回父场景
            </Tool>
          )}
        </>
      )}
      <span className="divider" />
      <Tool icon={Type} label="添加文字" onClick={() => add('text')} />
      <Tool icon={Shapes} label="添加图形" onClick={() => add('shape')} />
      <Tool
        icon={Sparkles}
        label="添加调节图层（全局调色）"
        onClick={() => {
          const ops = addAdjustmentLayer(state().project, state().tick)
          const inserted = ops.at(-1)
          commit('添加调节图层', ops, inserted?.type === 'insert' ? [inserted.clip.id] : undefined)
        }}
      />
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
      <Tool
        icon={AudioLines}
        label="多轨音频混音台"
        aria-pressed={showMixer}
        onClick={onToggleMixer}
      />
      <span className="divider" />
      <Tool icon={Maximize2} label="适配全片视野" onClick={onFit} />
      <div className="timeline-zoom-controls">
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
    </div>
  )
}
const TrackName = memo(function TrackName({ lane, number }: { lane: Track; number: number }) {
  const Icon = trackIcons[lane.kind]
  const name = (lane.kind === 'video' ? '画面' : titles[lane.kind]) + ' ' + number
  const change = (field: 'locked' | 'hidden' | 'muted') =>
    commit('轨道选项', [{ type: 'track', id: lane.id, field, value: !lane[field] }])
  return (
    <div className="lane-name" role="group" aria-label={name}>
      <button type="button" className="track-label" title={'选择本轨全部片段'} aria-label={'全选' + name}
        onClick={() => choose(lane.clips.map((clip) => clip.id))}>
        <Icon size={15} />
        {number}
      </button>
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
})
function scrub(event: PointerEvent, scroll: HTMLDivElement) {
  if (event.button !== 0) return
  let raf = 0
  let latestX = event.clientX
  const applyScrub = (clientX: number) => {
    const x = clientX - scroll.getBoundingClientRect().left - gutter + scroll.scrollLeft
    seek(Math.max(0, (x / state().zoom) * SECOND))
  }
  applyScrub(event.clientX)
  const move = (e: globalThis.PointerEvent) => {
    latestX = e.clientX
    if (!raf) {
      raf = requestAnimationFrame(() => {
        raf = 0
        applyScrub(latestX)
      })
    }
  }
  trackPointer(event.pointerId, move, (e) => {
    if (raf) cancelAnimationFrame(raf)
    // A fast release can arrive before the final animation frame.
    if (e && (raf || e.clientX !== latestX)) applyScrub(e.clientX)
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
const Ruler = memo(function Ruler({ left, width, zoom, p }: { left: number; width: number; zoom: number; p: Project }) {
  const step = [0.25, 0.5, 1, 2, 5, 10, 15, 30, 60].find((value) => value * zoom >= 67) ?? 60
  const start = Math.floor(left / (step * zoom)) * step
  const ticks = Array.from({ length: Math.ceil(width / (step * zoom)) + 2 }, (_, i) => start + i * step)
  return (
    <div className="ruler">
      {ticks.map((s) => {
        const minutes = String(Math.floor(s / 60)).padStart(2, '0')
        const seconds = String(Math.floor(s) % 60).padStart(2, '0')
        const frames = Math.floor(((s % 1) * SECOND) / frame(p.fps))
        const label = frames ? '+' + frames + 'f' : minutes + ':' + seconds
        const offset = s * zoom - left
        // Keep the ticks at both edges. Allow 6px of padding and 8px per tabular digit.
        const fits = offset >= 0 && offset + 6 + 8 * label.length <= width - gutter
        return (
          <div key={s} className="ruler-unit" style={{ left: s * zoom, width: zoom * step }}>
            {fits && <span>{label}</span>}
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
})
function selectArea(event: PointerEvent<HTMLDivElement>, scroll: HTMLDivElement) {
  if (event.button !== 0) return
  if (!event.shiftKey) {
    choose([])
    scrub(event, scroll)
    return
  }
  event.preventDefault()
  const { project, zoom, selected } = state()
  const content = scroll.querySelector<HTMLElement>('.track-inner')!
  const box = content.querySelector<HTMLElement>('.timeline-marquee')!
  const origin = content.getBoundingClientRect()
  const x = event.clientX - origin.left
  const y = event.clientY - origin.top
  const rows = timelineRows(project.tracks)
  const regions = Array.from(content.querySelectorAll<HTMLElement>('[data-lane]'), (el, i) => ({
    lane: rows[i], top: el.offsetTop, bottom: el.offsetTop + el.offsetHeight,
  }))
  set({ playing: false })
  const move = (e: globalThis.PointerEvent) => {
    const rect = content.getBoundingClientRect()
    const left = Math.max(gutter, Math.min(x, e.clientX - rect.left))
    const right = Math.min(rect.width, Math.max(x, e.clientX - rect.left))
    const top = Math.max(0, Math.min(y, e.clientY - rect.top))
    const bottom = Math.min(rect.height, Math.max(y, e.clientY - rect.top))
    box.hidden = false
    Object.assign(box.style, { left: left + 'px', top: top + 'px', width: right - left + 'px', height: bottom - top + 'px' })
    const from = (left - gutter) * SECOND / zoom
    const to = (right - gutter) * SECOND / zoom
    const ids = regions.filter((r) => r.lane && !r.lane.locked && r.bottom > top && r.top < bottom)
      .flatMap((r) => clipsInRange(r.lane.clips, from, to).map((clip) => clip.id))
    choose(event.ctrlKey ? [...new Set([...selected, ...ids])] : ids)
  }
  trackPointer(event.pointerId, move, (e) => {
    box.hidden = true
    if (!e) choose(selected)
  })
}

function beginDrag(event: PointerEvent<HTMLButtonElement>, item: Clip, lane: Track, zoom: number) {
  event.stopPropagation()
  if (event.button !== 0) return
  const { project: p, tick, selected } = state()
  const handle = (event.target as HTMLElement).dataset.edge
  const multi = event.ctrlKey || event.metaKey || (event.shiftKey && !handle)
  const active = selectionIds(selected).has(item.id)
  const ids = multi
    ? active
      ? selected.filter((id) => id !== item.id)
      : [...selected, item.id]
    : active
      ? selected
      : [item.id]
  choose(ids)
  set({ playing: false })
  if (lane.locked || !selectionIds(ids).has(item.id)) return
  const edge = ((event.target as HTMLElement).dataset.edge ?? 'move') as 'start' | 'end' | 'move'
  const isSlip = edge === 'move' && event.altKey && (item.kind === 'video' || item.kind === 'audio')
  const adjacentForRoll =
    edge !== 'move' && event.shiftKey
      ? lane.clips.find((c) => (edge === 'end' ? c.start === item.end : c.end === item.start))
      : undefined
  const origin = event.clientX
  const content = event.currentTarget.closest<HTMLElement>('.track-inner')!
  const source = event.currentTarget
  const drag = isSlip || adjacentForRoll
    ? undefined
    : prepareDragSession(p, ids, item, edge, tick, event.altKey || event.shiftKey)
  let geometry: ReturnType<typeof watchDropGeometry> | undefined
  const targets = new Map(
    [...document.querySelectorAll<HTMLElement>('[data-clip]')].map((el) => [
      el.dataset.clip, { el, left: parseFloat(el.style.left) },
    ] as const),
  )
  let changes: Clip[] = []
  let slipDelta = 0
  let spot: DropSpot | undefined
  let invalid = false
  const reset = () => {
    clearGuide(content)
    source.style.opacity = ''
    for (const { el } of targets.values()) {
      el.style.translate = ''
      el.style.pointerEvents = ''
      el.style.removeProperty('--proposed')
    }
  }
  const paintChanges = () => {
    for (const c of changes) {
      const target = targets.get(c.id)
      if (!target) continue
      const { el, left } = target
      el.style.pointerEvents = 'none'
      el.style.translate = (c.start / SECOND) * zoom - left + 'px'
      el.style.setProperty('--proposed', ((c.end - c.start) / SECOND) * zoom + 'px')
    }
  }
  const move = (e: globalThis.PointerEvent) => {
    if (!changes.length && !slipDelta && Math.hypot(e.clientX - origin, e.clientY - event.clientY) < 3) return
    const delta = ((e.clientX - origin) / zoom) * SECOND
    if (isSlip) {
      slipDelta = delta
      source.style.opacity = '0.75'
      return
    }
    if (adjacentForRoll) {
      const left = edge === 'end' ? item : adjacentForRoll
      const right = edge === 'end' ? adjacentForRoll : item
      try {
        const ops = rollEdit(p, left, right, delta)
        changes = ops.flatMap((op) => (op.type === 'replace' ? [op.clip] : []))
      } catch {
        changes = []
      }
      if (!changes.length) return reset()
      return paintChanges()
    }
    if (!drag) return
    let snappedAt: number | undefined
    changes = drag(delta, (7 / zoom) * SECOND, undefined, (at) => { snappedAt = at }, e.altKey || e.shiftKey)
    if (edge === 'move' && changes.length === 1) {
      geometry ??= watchDropGeometry(content)
      const { box, rows } = geometry.read()
      invalid =
        e.clientY < box.top || e.clientY > box.bottom || e.clientX < box.left || e.clientX > box.right
      if (invalid) return clearGuide(content)
      spot = spotAt(content, e.clientY, rows)
      source.style.opacity = '0.4'
      try {
        showGuide(content, spot, item.kind, changes[0].start, changes[0].end, item.id, rows)
        if (snappedAt !== undefined) showSnapLine(content, snappedAt)
        else clearSnapLine(content)
      } catch {
        invalid = true
        clearGuide(content)
      }
      return
    }
    if (snappedAt !== undefined) showSnapLine(content, snappedAt)
    else clearSnapLine(content)
    paintChanges()
  }
  trackPointer(event.pointerId, move, (e) => {
    geometry?.dispose()
    reset()
    if (!e || invalid) return
    if (p !== state().project) return notify('工程已更新，请重新拖动')
    if (isSlip && slipDelta) {
      try {
        const ops = slipEdit(p, item, slipDelta)
        if (ops.length) {
          commit('滑移编辑', ops)
          notify('滑移编辑已更新素材入出点（总时长不变）', 'ok')
        }
      } catch (err) {
        notify(err)
      }
      return
    }
    if (spot && changes.length === 1) {
      try {
        commit('移动片段', dropClip(p, changes[0], spot))
      } catch (error) {
        notify(error)
      }
    } else if (changes.length) commit(adjacentForRoll ? '滚动编辑' : edge === 'move' ? '移动' : '裁剪', changes.map(replace))
    else if (!multi) {
      choose([item.id])
      if (tick < item.start || tick >= item.end) seek(item.start)
    }
  })
}
const Segment = memo(function Segment({
  item,
  lane,
  asset,
  fps,
  zoom,
  onMenu,
}: {
  item: Clip
  lane: Track
  asset?: MediaAsset
  fps: Project['fps']
  zoom: number
  onMenu: (e: React.MouseEvent, item: Clip, lane: Track) => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const active = useEditor((s) => selectionIds(s.selected).has(item.id))
  useLayoutEffect(() => {
    if (active && state().selected.length === 1 && state().selected[0] === item.id) {
      ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [active, item.id, item.trackId])
  const waveform = useMemo(() => {
    if (!asset?.waveform) return null
    const peaks = asset.waveform.slice(
      Math.floor((item.in / asset.durationTicks) * 384),
      Math.ceil((item.out / asset.durationTicks) * 384),
    )
    return <Waveform peaks={peaks} />
  }, [asset, item.in, item.out])
  const name =
    item.kind === 'effect' ? videoEffects[item.fx.type].label : isAdjustmentLayer(item)
      ? '调节图层'
      : asset?.name ?? (item.kind === 'text' ? item.text : titles[item.kind])
  const clipWidth = ((item.end - item.start) / SECOND) * zoom
  const markers = new Set<number>()
  const addSourceKeys = (keys?: { at: number }[]) => {
    for (const { at } of keys ?? []) {
      if (at < item.in || at >= item.out) continue
      const boundary = 'reversed' in item && item.reversed ? at + 1 : at
      markers.add(timelineTick(item, boundary) - item.start)
    }
  }
  if (!isAdjustmentLayer(item)) addSourceKeys(item.keyframes)
  if (item.kind === 'effect') {
    addSourceKeys(item.fx.intensityKeys)
    addSourceKeys(item.fx.speedKeys)
  }
  if ('mask' in item) {
    for (const key of item.mask?.keys ?? []) markers.add(key.at)
    for (const layer of item.mask?.layers ?? []) for (const key of layer.keys ?? []) markers.add(key.at)
  }
  if ('volumeKeys' in item) for (const key of item.volumeKeys ?? []) markers.add(key.at)
  const badges: { text: string; kind: 'speed' | 'fx' | 'filter' | 'blend' }[] = []
  if (asset?.compoundSceneId) badges.push({ text: '复合', kind: 'fx' })
  if (item.linkId) badges.push({ text: '联动', kind: 'blend' })
  if (item.unlinked) badges.push({ text: '独立', kind: 'blend' })
  if (isAdjustmentLayer(item)) badges.push({ text: '调节', kind: 'filter' })
  if ('speedCurve' in item && item.speedCurve) badges.push({ text: '曲线', kind: 'speed' })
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
  if (!isAdjustmentLayer(item) && 'blendMode' in item && item.blendMode && item.blendMode !== 'normal') {
    badges.push({ text: item.blendMode === 'screen' ? '滤色' : item.blendMode, kind: 'blend' })
  }
  if (!isAdjustmentLayer(item) && 'chromaKey' in item && item.chromaKey?.enabled) {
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
  const transitionWidth = (ticks: number) => Math.max(12, Math.min(clipWidth * 0.45, ticks / SECOND * zoom))
  const inWidth = trIn ? transitionWidth(trIn.durationTicks) : 0
  const outWidth = trOut ? transitionWidth(trOut.durationTicks) : 0
  const badgeLeft = Math.max(9, inWidth + 4)
  const badgeRight = Math.max(9, outWidth + 4)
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
      {waveform}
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
          style={{ width: inWidth }}
          title={`入场转场: ${transitionCatalog[trIn.type].label}`}
        >
          {inWidth >= 16 + 10 * transitionCatalog[trIn.type].label.length && transitionCatalog[trIn.type].label}
        </span>
      )}
      {trOut && (
        <span
          className="clip-tr out"
          style={{ width: outWidth }}
          title={`退场转场: ${transitionCatalog[trOut.type].label}`}
        >
          {outWidth >= 16 + 10 * transitionCatalog[trOut.type].label.length && transitionCatalog[trOut.type].label}
        </span>
      )}
      <span className="clip-name truncate">
        {name}
        {clipWidth > 155 && (
          <span className="clip-length">{timecode(item.end - item.start, fps).slice(3)}</span>
        )}
      </span>
      {badges.length > 0 && clipWidth - badgeLeft - badgeRight >= 34 && (
        <span className="clip-badges" style={{ left: badgeLeft, right: badgeRight }} aria-hidden>
          {badges.slice(0, 3).map((b, idx) => (
            <span key={idx} className={'clip-badge ' + b.kind}>
              {b.text}
            </span>
          ))}
        </span>
      )}
      <i data-edge="start" />
      <i data-edge="end" />
      {[...markers]
        .filter((at) => at >= 0 && at < item.end - item.start)
        .map((at) => (
          <span
            key={at}
            className="key-marker"
            style={{ left: (at / SECOND) * zoom }}
          />
        ))}
    </button>
  )
})
type ContextState =
  | { kind: 'clip'; x: number; y: number; clip: Clip; lane: Track }
  | { kind: 'track'; x: number; y: number; tick: number; laneId?: string }
  | null

export function Timeline() {
  const p = useEditor((s) => s.project)
  const assets = assetById(p.assets)
  const zoom = useEditor((s) => s.zoom)
  const scroll = useRef<HTMLDivElement>(null)
  const zoomAnchorRef = useRef<{ timeAtCursor: number; pointerX: number } | null>(null)
  const mixerGestureRef = useRef<string | undefined>(undefined)
  const [menu, setMenu] = useState<ContextState>(null)
  const copied = useEditor((s) => s.copiedStyle)
  const categories = menu?.kind === 'clip' ? pasteCategories(copied, menu.clip) : []
  const [showMixer, setShowMixer] = useState(false)
  const [bounds, measure] = useState({ left: 0, width: 1500 })
  const dragging = useEditor((s) => s.draggingAsset)
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current
    const el = scroll.current
    if (anchor && el) {
      el.scrollLeft = Math.max(0, anchor.timeAtCursor * zoom - anchor.pointerX)
      zoomAnchorRef.current = null
    }
  }, [zoom])
  useLayoutEffect(() => {
    if (!dragging && scroll.current) clearGuide(scroll.current)
  }, [dragging])
  useLayoutEffect(() => {
    const el = scroll.current!
    const updateBounds = () => measure({ left: el.scrollLeft, width: el.clientWidth })
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const curZoom = state().zoom
        const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2
        const next = Math.max(4, Math.min(420, curZoom * factor))
        const pointerX = e.clientX - el.getBoundingClientRect().left - gutter
        const timeAtCursor = (el.scrollLeft + pointerX) / curZoom
        zoomAnchorRef.current = { timeAtCursor, pointerX }
        set({ zoom: next })
      } else if (e.shiftKey && Math.abs(e.deltaY) > 0) {
        el.scrollLeft += e.deltaY
      }
    }
    const observer = new ResizeObserver(updateBounds)
    observer.observe(el)
    el.addEventListener('scroll', updateBounds)
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', updateBounds)
      el.removeEventListener('wheel', onWheel)
    }
  }, [])
  const closeMenu = () => setMenu(null)
  const openClipMenu = useCallback((e: React.MouseEvent, item: Clip, lane: Track) => {
    e.preventDefault()
    e.stopPropagation()
    if (!selectionIds(state().selected).has(item.id)) choose([item.id])
    set({ playing: false })
    setMenu({ kind: 'clip', x: e.clientX, y: e.clientY, clip: item, lane })
  }, [])
  const openTrackMenu = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('[data-clip]')) return
    e.preventDefault()
    const el = scroll.current
    const x = el ? e.clientX - el.getBoundingClientRect().left - gutter + el.scrollLeft : 0
    const at = Math.max(0, (x / state().zoom) * SECOND)
    seek(at)
    const laneId = (e.target as Element).closest<HTMLElement>('[data-lane]')?.dataset.lane
    setMenu({ kind: 'track', x: e.clientX, y: e.clientY, tick: at, laneId })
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
  const contentEnd = Math.max(duration(p.tracks), ...p.bookmarks.map((b) => b.at))
  const minWidth = gutter + (contentEnd / SECOND) * zoom + 360
  const menuLane = menu?.kind === 'track' ? rows.find(({ lane }) => lane.id === menu.laneId)?.lane : undefined
  const addAtMenu = (kind: 'text' | 'shape') => {
    if (menu?.kind !== 'track') return
    const spot = menuLane?.kind === kind ? { trackId: menuLane.id } : undefined
    add(kind, menu.tick, spot)
    closeMenu()
  }
  const menuClipAsset =
    menu?.kind === 'clip' && 'assetId' in menu.clip
      ? assets.get(menu.clip.assetId)
      : undefined
  return (
    <section className="panel timeline" aria-label="时间线">
      <Toolbar p={p} zoom={zoom} onFit={fitAll} showMixer={showMixer} onToggleMixer={() => setShowMixer((v) => !v)} />
      {showMixer && (
        <div
          className="flex items-center gap-3 px-3 py-2 overflow-x-auto border-b border-[var(--slate-5)] bg-[var(--base)] text-xs"
          role="region"
          aria-label="多轨音频混音台"
        >
          {rows
            .filter(({ lane }) => lane.kind === 'video' || lane.kind === 'audio')
            .map(({ lane, number }) => {
              const gain = lane.gain ?? 1
              const pan = lane.pan ?? 0
              const solo = !!lane.solo
              const label = (lane.kind === 'video' ? '画面 ' : '音频 ') + number
              return (
                <div
                  key={lane.id}
                  className="flex items-center gap-2 px-2 py-1 rounded border border-[var(--slate-5)] bg-[var(--slate-2)] shrink-0"
                >
                  <strong>{label}</strong>
                  <label className="flex items-center gap-1">
                    增益
                    <input
                      type="range"
                      aria-label={label + '增益'}
                      min={0}
                      max={200}
                      style={{ width: 68 }}
                      value={Math.round(gain * 100)}
                      onPointerDown={() => { mixerGestureRef.current = 'mix-gain:' + lane.id + ':' + uid() }}
                      onPointerUp={() => { mixerGestureRef.current = undefined }}
                      onDoubleClick={() => commit('重置音轨增益', [{ type: 'mix', id: lane.id, gain: 1, pan, solo }])}
                      onChange={(e) =>
                        commit('调整音轨增益', [{ type: 'mix', id: lane.id, gain: +e.target.value / 100, pan, solo }], undefined, mixerGestureRef.current)
                      }
                    />
                    <span>{Math.round(gain * 100)}%</span>
                  </label>
                  <label className="flex items-center gap-1">
                    声相
                    <input
                      type="range"
                      aria-label={label + '声相'}
                      min={-100}
                      max={100}
                      style={{ width: 54 }}
                      value={Math.round(pan * 100)}
                      onPointerDown={() => { mixerGestureRef.current = 'mix-pan:' + lane.id + ':' + uid() }}
                      onPointerUp={() => { mixerGestureRef.current = undefined }}
                      onDoubleClick={() => commit('重置音轨声相', [{ type: 'mix', id: lane.id, gain, pan: 0, solo }])}
                      onChange={(e) =>
                        commit('调整音轨声相', [{ type: 'mix', id: lane.id, gain, pan: +e.target.value / 100, solo }], undefined, mixerGestureRef.current)
                      }
                    />
                  </label>
                  <button
                    type="button"
                    className="ai-chip"
                    aria-pressed={lane.muted}
                    onClick={() => commit('音轨静音', [{ type: 'track', id: lane.id, field: 'muted', value: !lane.muted }])}
                  >
                    M
                  </button>
                  <button
                    type="button"
                    className="ai-chip"
                    aria-pressed={solo}
                    onClick={() => commit('音轨独奏', [{ type: 'mix', id: lane.id, gain, pan, solo: !solo }])}
                  >
                    S
                  </button>
                </div>
              )
            })}
        </div>
      )}
      <div className="track-scroll" ref={scroll}>
        <div
          className={'track-inner' + (rows.length >= 4 ? ' compact' : '')}
          style={{ minWidth }}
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
            onPointerDown={(e) => selectArea(e, scroll.current!)}
          />
          <GhostLanes side="overlay" zoom={zoom} />
          {rows.map(({ lane, number }) => (
            <div key={lane.id} className={'lane ' + lane.kind} data-lane={lane.id} data-kind={lane.kind}>
              <TrackName lane={lane} number={number} />
              <div
                className={'track ' + (lane.hidden ? 'hidden-track' : '')}
                onPointerDown={(e) => selectArea(e, scroll.current!)}
              >
                {!lane.clips.length && lane === p.tracks.main && (
                  <span className="track-hint">
                    拖入素材开始剪辑<span>（右键可打开快捷菜单，Ctrl+滚轮缩放）</span>
                  </span>
                )}
                <Ghost lane={lane.id} zoom={zoom} />
                {clipsInRange(lane.clips, bounds.left - 300, bounds.left + bounds.width + 300,
                  (tick) => (tick / SECOND) * zoom).map((c) => (
                  <Segment
                    key={c.id}
                    lane={lane}
                    item={c}
                    asset={'assetId' in c ? assets.get(c.assetId) : undefined}
                    fps={p.fps}
                    zoom={zoom}
                    onMenu={openClipMenu}
                  />
                ))}
              </div>
            </div>
          ))}
          <GhostLanes side="audio" zoom={zoom} />
          <div
            className="track-space below"
            onPointerDown={(e) => selectArea(e, scroll.current!)}
          />
          <div className="timeline-marquee" hidden />
          <div className="drop-guide" hidden />
          <div className="snap-line" hidden />
          <Playhead scroll={scroll} zoom={zoom} />
        </div>
      </div>
      <ContextMenu label="时间线快捷菜单" position={menu} onClose={closeMenu}>
        {menu?.kind === 'clip' && (
          <>
            {!menu.lane.locked && (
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
              </>
            )}
            <button type="button" role="menuitem" onClick={() => { copyClipAttributes(menu.clip); closeMenu() }}>
              <ClipboardCopy size={14} /> {isAdjustmentLayer(menu.clip) ? '复制调色' : '复制样式属性'}
            </button>
            {!!categories.length && !menu.lane.locked && (
              <>
                <button type="button" role="menuitem" onClick={() => { pasteClipAttributes(menu.clip); closeMenu() }}>
                  <ClipboardPaste size={14} /> {categories.length === 1 && categories[0] === 'color' ? '粘贴调色' : '粘贴全部属性'}
                </button>
                {categories.length > 1 && <button type="button" role="menuitem" onClick={() => { openPasteDialog([menu.clip]); closeMenu() }}>
                  <ClipboardPaste size={14} /> 选择性粘贴属性…
                </button>}
              </>
            )}
            {menu.clip.kind === 'video' && !menu.lane.locked && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const targetClip = menu.clip
                    closeMenu()
                    if (targetClip.kind === 'video') void freezeFrame(targetClip)
                  }}
                >
                  <Camera size={14} /> 定格当前帧
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const targetClip = menu.clip
                    closeMenu()
                    if (targetClip.kind === 'video') void splitScenes(targetClip)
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
            {menu.clip.kind !== 'audio' && menu.clip.kind !== 'effect' && !menu.lane.locked &&
              (!isAdjustmentLayer(menu.clip) || menu.clip.transitionIn) && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  if (menu.clip.kind === 'audio' || menu.clip.kind === 'effect') return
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
                  if (targetClip.kind !== 'video') return
                  try {
                    const res = await studio({ action: 'useSound', assetId: targetAsset.id })
                    if (res?.media) {
                      const ops = detachSound(state().project, targetClip, res.media)
                      const inserted = ops.find((op) => op.type === 'insert')
                      if (commit('分离音频', ops, inserted?.type === 'insert' ? [inserted.clip.id] : undefined)) {
                        notify('已分离音频（继承裁剪入点、速度与位置）', 'ok')
                      }
                    }
                  } catch (err) {
                    notify(err)
                  }
                }}
              >
                <Music2 size={14} /> 分离音频到音轨
              </button>
            )}
            {state().selected.length >= 2 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  try {
                    commit('关联多轨片段', linkClips(state().project, state().selected))
                    notify('已建立多轨磁吸联动，拖动任一片段将同步移动', 'ok')
                  } catch (err) {
                    notify(err)
                  }
                  closeMenu()
                }}
              >
                <Magnet size={14} /> 关联选中片段（联动）
              </button>
            )}
            {menu.clip.linkId && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  commit('解除多轨联动', unlinkClips(state().project, [menu.clip.id]))
                  notify('已解除片段联动', 'ok')
                  closeMenu()
                }}
              >
                <Magnet size={14} /> 解除片段联动
              </button>
            )}
            {menu.lane.id !== p.tracks.main.id && !menu.lane.locked && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const nextUnlinked = !menu.clip.unlinked
                  commit(nextUnlinked ? '取消主轨磁吸联动' : '恢复主轨磁吸联动', [setClipUnlinked(menu.clip, nextUnlinked)])
                  notify(nextUnlinked ? '此片段已脱离主轨磁吸联动' : '此片段已恢复跟随主轨磁吸联动', 'ok')
                  closeMenu()
                }}
              >
                <Magnet size={14} /> {menu.clip.unlinked ? '恢复跟随主轨磁吸联动' : '取消跟随主轨磁吸联动'}
              </button>
            )}
            {!menu.lane.locked && (
              <>
                <hr />
                {menu.lane.id === p.tracks.main.id && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const ops = magneticRemove(state().project, state().selected.length ? state().selected : [menu.clip.id])
                      if (ops.length) commit('主轨磁吸联动删除', ops, [])
                      closeMenu()
                    }}
                  >
                    <Magnet size={14} /> 主轨磁吸联动删除
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const ops = rippleRemove(state().project, state().selected.length ? state().selected : [menu.clip.id])
                    if (ops.length) commit('波纹删除', ops, [])
                    closeMenu()
                  }}
                >
                  <SquareSplitHorizontal size={14} /> 波纹删除（自动补空）
                </button>
                <button type="button" role="menuitem" className="danger" onClick={() => { edit('delete'); closeMenu() }}>
                  <Trash2 size={14} /> 删除片段 <kbd>Del</kbd>
                </button>
              </>
            )}
          </>
        )}
        {menu?.kind === 'track' && (
          <>
            <button type="button" role="menuitem" onClick={() => addAtMenu('text')}>
              <Type size={14} /> 在此处添加文字
            </button>
            <button type="button" role="menuitem" onClick={() => addAtMenu('shape')}>
              <Shapes size={14} /> 在此处添加图形
            </button>
            <button type="button" role="menuitem" onClick={() => { bookmark(); closeMenu() }}>
              <BookmarkPlus size={14} /> 在此处添加书签 <kbd>M</kbd>
            </button>
            <hr />
            {trackKinds.map((kind) => {
              const Icon = trackIcons[kind]
              const title = '新建' + (kind === 'video' ? '画面' : titles[kind]) + '轨'
              return (
                <button key={kind} type="button" role="menuitem" onClick={() => {
                  const track = { ...makeTrack(kind), keepEmpty: true }
                  const index = kind === 'audio' ? p.tracks.audio.length : p.tracks.overlay.length
                  commit(title, [{ type: 'addTrack', track, index }])
                  closeMenu()
                }}>
                  <Icon size={14} /> {title}
                </button>
              )
            })}
            {menuLane && menuLane !== p.tracks.main && !menuLane.clips.length && (
              <button type="button" role="menuitem" className="danger" disabled={menuLane.locked} onClick={() => {
                commit('删除空轨道', [{ type: 'removeEmptyTrack', id: menuLane.id }])
                closeMenu()
              }}>
                <Trash2 size={14} /> 删除空轨道
              </button>
            )}
            <hr />
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const next = !p.settings.magnetic
                commit('切换主轨磁吸联动', [{ type: 'settings', settings: { ...p.settings, magnetic: next } }])
                notify(next ? '已开启主轨磁吸联动（删除/移动主轨时同步联动附属轨道）' : '已关闭主轨磁吸联动', 'ok')
                closeMenu()
              }}
            >
              <Magnet size={14} /> 主轨磁吸联动：{p.settings.magnetic ? '已开启（点击关闭）' : '已关闭（点击开启）'}
            </button>
            <button type="button" role="menuitem" onClick={() => { fitAll(); closeMenu() }}>
              <Maximize2 size={14} /> 适配全片视野
            </button>
          </>
        )}
      </ContextMenu>
    </section>
  )
}
