import { useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import {
  maskCombine,
  maskShape,
  type ClipMask,
  type MaskCombine,
  type MaskKey,
  type MaskLayer,
  type MaskShape,
  type PictureClip,
} from '@lumia/core-schema'
import { maskKeyAt, resolveMaskAt } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { Control } from './Control'
import { seek, update } from './state'

export const maskLabels: Record<MaskShape, string> = {
  none: '无蒙版',
  circle: '圆形 / 椭圆',
  rect: '矩形画框',
  rounded: '圆角矩形',
  linear: '线性渐变遮罩',
  diamond: '菱形',
  mirror: '镜面条带',
  pen: '钢笔自由蒙版',
}

const combineLabels: Record<MaskCombine, string> = {
  add: '相加 (并集)',
  subtract: '相减 (挖空)',
  intersect: '相交 (交集)',
}

const maskControls = [
  ['centerX', '横向位置', 0, 100, 50],
  ['centerY', '纵向位置', 0, 100, 50],
  ['aspect', '蒙版宽度', 10, 300, 100],
  ['angle', '蒙版角度', -180, 180, 0],
  ['radius', '范围', 5, 100, 85],
  ['feather', '羽化', 0, 50, 6],
] as const

const defaultPenPoints: [number, number][] = [
  [0.25, 0.25],
  [0.75, 0.25],
  [0.75, 0.75],
  [0.25, 0.75],
]

function PenMaskPanel({
  item,
  mask,
  tick,
  locked,
  onSave,
}: {
  item: PictureClip
  mask: ClipMask
  tick: number
  locked: boolean
  onSave: (value: ClipMask, group?: string) => void
}) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [draggingVertex, setDraggingVertex] = useState<number | null>(null)
  const local = tick - item.start
  const keys = mask.keys ?? []
  const currentKey = maskKeyAt(mask, local)
  const pts = currentKey.points ?? mask.points ?? defaultPenPoints
  const keyed = keys.some((k) => k.at === local)
  const previous = keys.findLast((k) => k.at < local)
  const next = keys.find((k) => k.at > local && k.at < item.end - item.start)
  const full = keys.length >= 64 && !keyed
  const blocked = locked || tick < item.start || tick >= item.end || full

  const commitPoints = (nextPoints: [number, number][], group?: string) => {
    if (keys.length) {
      if (blocked) return
      const entry: MaskKey = { ...currentKey, at: local, points: nextPoints }
      const ordered = [...keys.filter((k) => k.at !== local), entry].sort((a, b) => a.at - b.at)
      onSave({ ...mask, points: nextPoints, keys: ordered }, group)
    } else {
      onSave({ ...mask, points: nextPoints }, group)
    }
  }

  const putKey = (entry: MaskKey, group?: string) => {
    if (blocked) return
    const ordered = [...keys.filter((k) => k.at !== local), entry].sort((a, b) => a.at - b.at)
    onSave({ ...mask, keys: ordered }, group)
  }

  const clearKeys = () => {
    const resolved = resolveMaskAt(mask, local)
    onSave({ ...mask, feather: resolved?.feather ?? mask.feather, points: resolved?.points ?? pts, keys: undefined })
  }

  return (
    <fieldset disabled={locked} className="min-w-0 flex flex-col gap-1.5 p-2 rounded border border-[var(--slate-5)] bg-[var(--base)]">
      <Control
        label="羽化"
        value={currentKey.feather * 100}
        min={0}
        max={50}
        unit="%"
        defaultValue={6}
        disabled={keys.length ? blocked : locked}
        onChange={(n, g) => {
          const feather = n / 100
          if (keys.length) putKey({ ...currentKey, feather, points: pts }, g)
          else onSave({ ...mask, feather }, g)
        }}
      />
      <span className="text-xs text-[var(--muted)]">钢笔多边形（拖顶点移动 / 点击空白加点 / 右键删点）</span>
      <svg
        ref={svgRef}
        viewBox="0 0 160 100"
        preserveAspectRatio="none"
        style={{ width: '100%', height: 100, background: 'var(--slate-2)', borderRadius: 4, cursor: 'crosshair', touchAction: 'none' }}
        onClick={(e) => {
          if (draggingVertex !== null || locked) return
          if ((e.target as Element).tagName === 'circle') return
          const rect = e.currentTarget.getBoundingClientRect()
          const x = Math.max(0.02, Math.min(0.98, Number(((e.clientX - rect.left) / rect.width).toFixed(3))))
          const y = Math.max(0.02, Math.min(0.98, Number(((e.clientY - rect.top) / rect.height).toFixed(3))))
          if (pts.length >= 64) return
          commitPoints([...pts, [x, y]])
        }}
      >
        <polygon
          points={pts.map(([x, y]) => `${x * 160},${y * 100}`).join(' ')}
          fill="rgba(45,212,191,0.22)"
          stroke="var(--mint-9)"
          strokeWidth={1.5}
        />
        {pts.map(([x, y], idx) => (
          <circle
            key={idx}
            cx={x * 160}
            cy={y * 100}
            r={draggingVertex === idx ? 5.5 : 4}
            fill={draggingVertex === idx ? 'var(--mint-9)' : '#fff'}
            stroke="var(--mint-9)"
            strokeWidth={1.5}
            style={{ cursor: 'grab' }}
            onPointerDown={(ev) => {
              if (ev.button !== 0 || locked) return
              ev.preventDefault()
              ev.stopPropagation()
              setDraggingVertex(idx)
              const group = 'pen-v-' + idx
              const move = (me: PointerEvent) => {
                const svg = svgRef.current
                if (!svg) return
                const rect = svg.getBoundingClientRect()
                const nx = Math.max(0.01, Math.min(0.99, Number(((me.clientX - rect.left) / rect.width).toFixed(3))))
                const ny = Math.max(0.01, Math.min(0.99, Number(((me.clientY - rect.top) / rect.height).toFixed(3))))
                const updated = pts.map((pt, i): [number, number] => (i === idx ? [nx, ny] : [pt[0], pt[1]]))
                commitPoints(updated, group)
              }
              const up = () => {
                setDraggingVertex(null)
                window.removeEventListener('pointermove', move)
              }
              window.addEventListener('pointermove', move)
              window.addEventListener('pointerup', up, { once: true })
            }}
            onContextMenu={(ev) => {
              ev.preventDefault()
              ev.stopPropagation()
              if (locked || pts.length <= 3) return
              commitPoints(pts.filter((_, i) => i !== idx))
            }}
          />
        ))}
      </svg>
      <div className="flex gap-1">
        <Button className="small grow" onClick={() => commitPoints([[0.5, 0.12], [0.88, 0.85], [0.12, 0.85]])}>
          三角形
        </Button>
        <Button className="small grow" onClick={() => commitPoints([[0.25, 0.15], [0.75, 0.15], [0.9, 0.85], [0.1, 0.85]])}>
          梯形
        </Button>
        <Button className="small grow" onClick={() => commitPoints([[0.3, 0.1], [0.7, 0.1], [0.9, 0.5], [0.7, 0.9], [0.3, 0.9], [0.1, 0.5]])}>
          六边形
        </Button>
      </div>
      <div className="flex items-center flex-wrap gap-1 pt-1 border-t border-[var(--slate-4)] text-xs">
        <span className="grow">钢笔路径关键帧 ({keys.length})</span>
        <Button className="small" aria-label="上一钢笔关键帧" disabled={!previous}
          onClick={() => previous && seek(item.start + previous.at)}>‹</Button>
        {keyed ? (
          <Button className="small" disabled={blocked} onClick={() => {
            if (keys.length === 1) clearKeys()
            else onSave({ ...mask, keys: keys.filter((k) => k.at !== local) })
          }}>删点</Button>
        ) : (
          <Button className="small" disabled={blocked} onClick={() => putKey({ ...currentKey, at: local, points: pts })}>
            + 打点
          </Button>
        )}
        <Button className="small" aria-label="下一钢笔关键帧" disabled={!next}
          onClick={() => next && seek(item.start + next.at)}>›</Button>
        {!!keys.length && <Button className="small" disabled={locked} onClick={clearKeys}>清空</Button>}
      </div>
    </fieldset>
  )
}

function ShapeMaskControls({
  item,
  mask,
  tick,
  locked,
  onSave,
}: {
  item: PictureClip
  mask: ClipMask
  tick: number
  locked: boolean
  onSave: (value: ClipMask, group?: string) => void
}) {
  const local = tick - item.start
  const keys = mask.keys ?? []
  const current = maskKeyAt(mask, local)
  const keyed = keys.some((k) => k.at === local)
  const previous = keys.findLast((k) => k.at < local)
  const next = keys.find((k) => k.at > local && k.at < item.end - item.start)
  const full = keys.length >= 64 && !keyed
  const blocked = locked || tick < item.start || tick >= item.end || full
  const put = (key: MaskKey, group?: string) => {
    if (blocked) return
    const ordered = [...keys.filter((k) => k.at !== local), key].sort((a, b) => a.at - b.at)
    onSave({ ...mask, keys: ordered }, group)
  }
  const clear = () => onSave({ ...resolveMaskAt(mask, local)!, keys: undefined })
  return (
    <>
      {maskControls.map(([field, label, min, max, defaultValue]) => {
        const factor = field === 'angle' ? 1 : 100
        return (
          <Control
            key={field}
            label={label}
            value={current[field] * factor}
            min={min}
            max={max}
            defaultValue={defaultValue}
            disabled={keys.length ? blocked : locked}
            unit={field === 'angle' ? '°' : '%'}
            onChange={(number, group) => {
              const value = number / factor
              if (keys.length) put({ ...current, [field]: value }, group)
              else onSave({ ...mask, [field]: value }, group)
            }}
          />
        )
      })}
      <div className="flex items-center flex-wrap gap-1 pt-1 border-t border-[var(--slate-4)] text-xs">
        <span className="grow">蒙版关键帧 ({keys.length})</span>
        <Button className="small" aria-label="上一蒙版关键帧" disabled={!previous}
          onClick={() => previous && seek(item.start + previous.at)}>‹</Button>
        {keyed ? (
          <Button className="small" disabled={blocked} onClick={() => {
            if (keys.length === 1) clear()
            else onSave({ ...mask, keys: keys.filter((k) => k.at !== local) })
          }}>删点</Button>
        ) : (
          <Button className="small" disabled={blocked} onClick={() => put(current)}>+ 打点</Button>
        )}
        <Button className="small" aria-label="下一蒙版关键帧" disabled={!next}
          onClick={() => next && seek(item.start + next.at)}>›</Button>
        {!!keys.length && <Button className="small" disabled={locked} onClick={clear}>清空</Button>}
      </div>
      {full && <span className="text-xs">已达 64 个关键帧，请先选择已有帧修改或删点。</span>}
    </>
  )
}

export function MaskEditor({
  item,
  mask,
  tick,
  locked,
}: {
  item: PictureClip
  mask: ClipMask
  tick: number
  locked: boolean
}) {
  const save = (value: ClipMask, group?: string) =>
    update({ ...item, mask: value }, group ? item.id + ':' + group : undefined)

  const layers = mask.layers ?? []
  const updateLayer = (index: number, patch: Partial<MaskLayer>, group?: string) => {
    const next = layers.map((layer, i) => (i === index ? { ...layer, ...patch } : layer))
    save({ ...mask, layers: next }, group ? `mask-layer-${index}-${group}` : undefined)
  }
  const addLayer = () => {
    if (locked || layers.length >= 4) return
    const nextLayer: MaskLayer = {
      shape: 'circle',
      combine: 'subtract',
      centerX: 0.5,
      centerY: 0.5,
      radius: 0.35,
      feather: 0.05,
      aspect: 1,
      angle: 0,
    }
    save({ ...mask, layers: [...layers, nextLayer] })
  }
  const removeLayer = (index: number) => {
    const next = layers.filter((_, i) => i !== index)
    save({ ...mask, layers: next.length ? next : undefined })
  }

  return (
    <>
      {mask.shape === 'pen' ? (
        <PenMaskPanel item={item} mask={mask} tick={tick} locked={locked} onSave={save} />
      ) : (
        <ShapeMaskControls item={item} mask={mask} tick={tick} locked={locked} onSave={save} />
      )}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={!!mask.invert}
          disabled={locked}
          onChange={(e) => save({ ...mask, invert: e.target.checked })}
        />
        反转蒙版区域
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={!!item.localGrade}
          disabled={locked}
          onChange={(e) => update({ ...item, localGrade: e.target.checked || undefined })}
        />
        仅在蒙版区域局部调色 (Local Grade)
      </label>
      <div className="flex flex-col gap-1.5 pt-1.5 border-t border-[var(--slate-4)]">
        <div className="flex items-center justify-between gap-1 text-xs">
          <span>多蒙版布尔叠加 ({layers.length}/4)</span>
          <Button className="small" disabled={locked || layers.length >= 4} onClick={addLayer}>
            <Plus size={12} /> 叠加蒙版
          </Button>
        </div>
        {layers.map((layer, idx) => (
          <div key={idx} className="flex flex-col gap-1 p-2 rounded border border-[var(--slate-5)] bg-[var(--base)]">
            <div className="flex items-center gap-1">
              <select
                aria-label={`叠加蒙版 ${idx + 1} 布尔模式`}
                disabled={locked}
                value={layer.combine}
                onChange={(e) => updateLayer(idx, { combine: e.target.value as MaskCombine })}
              >
                {maskCombine.options.map((op) => (
                  <option key={op} value={op}>{combineLabels[op]}</option>
                ))}
              </select>
              <select
                aria-label={`叠加蒙版 ${idx + 1} 形状`}
                disabled={locked}
                value={layer.shape}
                onChange={(e) => updateLayer(idx, { shape: e.target.value as MaskShape })}
              >
                {maskShape.options.filter((s) => s !== 'none').map((s) => (
                  <option key={s} value={s}>{maskLabels[s]}</option>
                ))}
              </select>
              <Button className="small" aria-label={`删除叠加蒙版 ${idx + 1}`} disabled={locked} onClick={() => removeLayer(idx)}>
                <Trash2 size={12} />
              </Button>
            </div>
            {layer.shape !== 'pen' &&
              maskControls.map(([field, label, min, max, defaultValue]) => {
                const factor = field === 'angle' ? 1 : 100
                const currentVal = (layer[field] ?? (defaultValue / factor)) * factor
                return (
                  <Control
                    key={field}
                    label={label}
                    value={currentVal}
                    min={min}
                    max={max}
                    defaultValue={defaultValue}
                    disabled={locked}
                    unit={field === 'angle' ? '°' : '%'}
                    onChange={(num, g) => updateLayer(idx, { [field]: num / factor } as Partial<MaskLayer>, g)}
                  />
                )
              })}
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={!!layer.invert}
                disabled={locked}
                onChange={(e) => updateLayer(idx, { invert: e.target.checked })}
              />
              反转此叠加层
            </label>
          </div>
        ))}
      </div>
    </>
  )
}
