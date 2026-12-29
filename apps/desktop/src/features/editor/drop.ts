import type { DragEvent } from 'react'
import { assetById, dropPosition, insertEffect, snapDrop, type DropSpot } from '@lumia/editor-core'
import { SECOND, frame, snapFrame, videoEffectType, type Kind } from '@lumia/core-schema'
import { add, commit, importMedia, notify, seek, set, state } from './state'

export const gutter = 128

function measureRows(content: HTMLElement) {
  return Array.from(content.querySelectorAll<HTMLElement>('[data-lane]'), (row) => ({
    row,
    rect: row.getBoundingClientRect(),
    top: row.offsetTop,
    height: row.offsetHeight,
  }))
}

export function watchDropGeometry(content: HTMLElement) {
  const scroll = content.parentElement!
  let cached: { box: DOMRect; rows: ReturnType<typeof measureRows> } | undefined
  const invalidate = () => { cached = undefined }
  const observer = new ResizeObserver(invalidate)
  let observing = false
  window.addEventListener('scroll', invalidate, true)
  window.addEventListener('resize', invalidate)
  let zoom = state().zoom
  let tracks = state().project.tracks
  return {
    read() {
      const current = state()
      if (!cached || zoom !== current.zoom || tracks !== current.project.tracks) {
        zoom = current.zoom
        cached = { box: scroll.getBoundingClientRect(), rows: measureRows(content) }
        if (!observing || tracks !== current.project.tracks) {
          tracks = current.project.tracks
          observer.disconnect()
          observer.observe(scroll)
          observer.observe(content)
          for (const { row } of cached.rows) observer.observe(row)
          observing = true
        }
      }
      return cached
    },
    dispose() {
      observer.disconnect()
      window.removeEventListener('scroll', invalidate, true)
      window.removeEventListener('resize', invalidate)
    },
  }
}

export function spotAt(content: HTMLElement, y: number, rows = measureRows(content)): DropSpot {
  for (const [index, { rect, row }] of rows.entries()) {
    if (y < rect.top + 9) return { boundary: index }
    if (y < rect.bottom - 9) return { trackId: row.dataset.lane }
  }
  return { boundary: rows.length }
}

export function clearGuide(content: HTMLElement) {
  const guide = content.querySelector<HTMLElement>('.drop-guide')
  if (guide) guide.hidden = true
  clearSnapLine(content)
}

export function showSnapLine(content: HTMLElement, tick: number) {
  const line = content.querySelector<HTMLElement>('.snap-line')
  if (!line) return
  const { zoom } = state()
  line.hidden = false
  line.style.left = gutter + (tick / SECOND) * zoom + 'px'
}

export function clearSnapLine(content: HTMLElement) {
  const line = content.querySelector<HTMLElement>('.snap-line')
  if (line) line.hidden = true
}

export function showGuide(
  content: HTMLElement,
  spot: DropSpot,
  kind: Kind,
  start: number,
  end: number,
  movingId?: string,
  rows = measureRows(content),
) {
  const { project, zoom } = state()
  const guide = content.querySelector<HTMLElement>('.drop-guide')!
  const { row, lane } = dropPosition(project, kind, start, end, spot, movingId)
  const target = rows[row]
  const last = rows[rows.length - 1]
  const top = target?.top ?? last.top + last.height
  const create = !lane
  guide.hidden = false
  guide.classList.toggle('new-track', create)
  guide.style.top = top + (create ? -9 : 4) + 'px'
  guide.style.height = (create ? 18 : target.height - 8) + 'px'
  guide.style.left = gutter + (start / SECOND) * zoom + 'px'
  guide.style.width = Math.max(12, ((end - start) / SECOND) * zoom) + 'px'
}

export function dropOnTimeline(event: DragEvent<HTMLDivElement>, final: boolean) {
  const content = event.currentTarget
  const data = event.dataTransfer
  const { project, zoom, draggingAsset, tick } = state()
  const external = data.types.includes('Files')
  const effect = data.types.includes('application/x-lumia-effect')
  if (!external && !effect && !data.types.includes('application/x-lumia')) return
  event.preventDefault()
  const asset = draggingAsset ?? assetById(project.assets).get(data.getData('application/x-lumia'))
  if (!external && !effect && !asset) return
  const rows = measureRows(content)
  const spot = spotAt(content, event.clientY, rows)
  const x = event.clientX - content.getBoundingClientRect().left - gutter
  const step = frame(project.fps)
  const span = asset ? Math.floor(asset.durationTicks / step) * step : SECOND
  let at = Math.max(0, (x / zoom) * SECOND)
  let snappedPoint: number | undefined
  if (project.settings.snapping && !event.altKey) {
    const snap = snapDrop(project, at, asset ? span : 0, tick, (8 / zoom) * SECOND)
    at = snap.start
    snappedPoint = snap.snapped
  }
  at = snapFrame(at, project.fps)
  if (final) {
    clearGuide(content)
    set({ draggingAsset: undefined })
    if (effect) {
      try {
        const { type, seconds } = JSON.parse(data.getData('application/x-lumia-effect'))
        if (![.5, 1, 2, 3, 5, 10].includes(seconds)) throw Error('无效的特效时长')
        const ops = insertEffect(project, videoEffectType.parse(type), at, seconds * SECOND, spot)
        const last = ops.at(-1)
        if (last?.type === 'insert' && commit('拖入特效', ops, [last.clip.id])) seek(at)
      } catch (error) { notify(error) }
    } else if (external && data.files.length) void importMedia([...data.files], { at, spot })
    else if (asset) add(asset, at, spot)
    return
  }
  const kind = effect ? 'effect' : asset?.kind ?? (data.items[0]?.type.startsWith('audio/') ? 'audio' : 'video')
  try {
    showGuide(content, spot, kind, at, at + span, undefined, rows)
    if (snappedPoint !== undefined) showSnapLine(content, snappedPoint)
    else clearSnapLine(content)
    data.dropEffect = 'copy'
  } catch {
    clearGuide(content)
    data.dropEffect = 'none'
  }
}
