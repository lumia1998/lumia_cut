import type { DragEvent } from 'react'
import { dropPosition, insertEffect, type DropSpot } from '@lumia/editor-core'
import { SECOND, allClips, frame, snapFrame, videoEffectType, type Kind } from '@lumia/core-schema'
import { add, commit, importMedia, notify, seek, set, state } from './state'

export const gutter = 128
export function spotAt(content: HTMLElement, y: number): DropSpot {
  const rows = content.querySelectorAll<HTMLElement>('[data-lane]')
  for (const [index, row] of rows.entries()) {
    const rect = row.getBoundingClientRect()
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
) {
  const { project, zoom } = state()
  const guide = content.querySelector<HTMLElement>('.drop-guide')!
  const rows = content.querySelectorAll<HTMLElement>('[data-lane]')
  const { row, lane } = dropPosition(project, kind, start, end, spot, movingId)
  const target = rows[row]
  const top = target?.offsetTop ?? rows[rows.length - 1].offsetTop + rows[rows.length - 1].offsetHeight
  const create = !lane
  guide.hidden = false
  guide.classList.toggle('new-track', create)
  guide.style.top = top + (create ? -9 : 4) + 'px'
  guide.style.height = (create ? 18 : target.offsetHeight - 8) + 'px'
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
  const asset =
    draggingAsset ?? project.assets.find((item) => item.id === data.getData('application/x-lumia'))
  if (!external && !effect && !asset) return
  const spot = spotAt(content, event.clientY)
  const x = event.clientX - content.getBoundingClientRect().left - gutter
  const step = frame(project.fps)
  const span = asset ? Math.floor(asset.durationTicks / step) * step : SECOND
  let at = Math.max(0, (x / zoom) * SECOND)
  let snappedPoint: number | undefined
  if (project.settings.snapping && !event.altKey) {
    let distance = (8 / zoom) * SECOND
    const points = [
      0,
      tick,
      ...project.bookmarks.map((b) => b.at),
      ...allClips(project.tracks).flatMap((c) => [c.start, c.end]),
    ]
    const original = at
    for (const point of points) {
      for (const candidate of asset ? [point, point - span] : [point]) {
        if (candidate >= 0 && Math.abs(original - candidate) < distance) {
          distance = Math.abs(original - candidate)
          at = candidate
          snappedPoint = point
        }
      }
    }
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
    showGuide(content, spot, kind, at, at + span)
    if (snappedPoint !== undefined) showSnapLine(content, snappedPoint)
    else clearSnapLine(content)
    data.dropEffect = 'copy'
  } catch {
    clearGuide(content)
    data.dropEffect = 'none'
  }
}
