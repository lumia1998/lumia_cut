import { useRef, useState } from 'react'
import { ClipboardCopy, ClipboardPaste, Diamond, ChevronLeft, ChevronRight, Trash2 } from 'lucide-react'
import { timecode, type Clip, type Keyframe, type PoseChannel } from '@lumia/core-schema'
import {
  keyHasChannel,
  poseChannels,
  removePropertyKey,
  setKey,
  setPropertyKey,
  sourceTick,
  timelineTick,
  transformAt,
} from '@lumia/editor-core'
import { Tool, Button } from '../../components/ui'
import { notify, seek, update, useEditor } from './state'

const channelLabels: Record<PoseChannel, string> = {
  x: '位置 X',
  y: '位置 Y',
  scale: '缩放',
  rotation: '旋转',
  opacity: '透明',
}

const names: Record<Keyframe['easing'], string> = {
  linear: '线性',
  'ease-in': '缓入',
  'ease-out': '缓出',
  'ease-in-out': '缓入缓出',
  bezier: '自定义贝塞尔',
  hold: '保持',
}

type KeyClipboard =
  | { kind: 'single'; pose: Keyframe['pose']; easing: Keyframe['easing']; handles?: [number, number] }
  | { kind: 'track'; base: number; keys: Keyframe[] }

let keyClipboard: KeyClipboard | null = null

function BezierCurvePreview({
  handles,
  onChange,
}: {
  handles: [number, number]
  onChange: (next: [number, number]) => void
}) {
  const svgRef = useRef<SVGSVGElement>(null)
  const [dragging, setDragging] = useState<0 | 1 | null>(null)
  const [h1, h2] = handles
  const w = 180
  const h = 72
  const pad = 10
  const iw = w - pad * 2
  const ih = h - pad * 2
  const pts: string[] = []
  for (let i = 0; i <= 24; i++) {
    const x = i / 24
    const y = 3 * x * (1 - x) ** 2 * h1 + 3 * x ** 2 * (1 - x) * h2 + x ** 3
    const px = pad + x * iw
    const py = pad + (1 - Math.max(0, Math.min(1, y))) * ih
    pts.push(`${i === 0 ? 'M' : 'L'} ${px.toFixed(1)} ${py.toFixed(1)}`)
  }
  const p1x = pad + iw * 0.33
  const p1y = pad + (1 - h1) * ih
  const p2x = pad + iw * 0.67
  const p2y = pad + (1 - h2) * ih

  const startDrag = (index: 0 | 1) => (e: React.PointerEvent<SVGCircleElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setDragging(index)
    const move = (ev: PointerEvent) => {
      const svg = svgRef.current
      if (!svg) return
      const rect = svg.getBoundingClientRect()
      const relY = ((ev.clientY - rect.top) / Math.max(1, rect.height)) * h
      const norm = Math.max(0, Math.min(1, 1 - (relY - pad) / ih))
      const val = Math.round(norm * 50) / 50
      onChange(index === 0 ? [val, h2] : [h1, val])
    }
    const up = () => {
      setDragging(null)
      window.removeEventListener('pointermove', move)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up, { once: true })
  }

  return (
    <div className="flex flex-col gap-1.5 p-2 rounded border border-[var(--slate-5)] bg-[var(--base)]">
      <svg ref={svgRef} viewBox={`0 0 ${w} ${h}`} style={{ width: '100%', height: 68, display: 'block', touchAction: 'none' }}>
        <line x1={pad} y1={pad + ih} x2={pad + iw} y2={pad} stroke="var(--slate-5)" strokeDasharray="3 3" />
        <line x1={pad} y1={pad + ih} x2={p1x} y2={p1y} stroke="#38bdf8" strokeWidth={1} strokeOpacity={0.6} />
        <line x1={pad + iw} y1={pad} x2={p2x} y2={p2y} stroke="#f59e0b" strokeWidth={1} strokeOpacity={0.6} />
        <path d={pts.join(' ')} fill="none" stroke="var(--mint-9)" strokeWidth={2} />
        <circle
          cx={p1x}
          cy={p1y}
          r={dragging === 0 ? 6 : 4.5}
          fill="#38bdf8"
          stroke="var(--slate-1)"
          strokeWidth={1.5}
          style={{ cursor: 'ns-resize' }}
          onPointerDown={startDrag(0)}
        />
        <circle
          cx={p2x}
          cy={p2y}
          r={dragging === 1 ? 6 : 4.5}
          fill="#f59e0b"
          stroke="var(--slate-1)"
          strokeWidth={1.5}
          style={{ cursor: 'ns-resize' }}
          onPointerDown={startDrag(1)}
        />
      </svg>
      <div className="flex gap-1">
        {([
          ['缓入加速', [0.08, 0.45]],
          ['缓出刹车', [0.65, 0.96]],
          ['S型顺滑', [0.05, 0.95]],
          ['快速冲击', [0.85, 1.0]],
        ] as const).map(([label, preset]) => (
          <Button
            key={label}
            className="small grow"
            onClick={() => onChange([preset[0], preset[1]])}
          >
            {label}
          </Button>
        ))}
      </div>
      <label className="flex items-center justify-between text-xs gap-2">
        <span>前段张力 ({h1.toFixed(2)})</span>
        <input
          type="range"
          aria-label="贝塞尔前段控制点"
          min={0}
          max={1}
          step={0.02}
          value={h1}
          onChange={(e) => onChange([+e.target.value, h2])}
        />
      </label>
      <label className="flex items-center justify-between text-xs gap-2">
        <span>后段张力 ({h2.toFixed(2)})</span>
        <input
          type="range"
          aria-label="贝塞尔后段控制点"
          min={0}
          max={1}
          step={0.02}
          value={h2}
          onChange={(e) => onChange([h1, +e.target.value])}
        />
      </label>
    </div>
  )
}

export function Keyframes({ item }: { item: Clip }) {
  const at = useEditor((s) => s.tick)
  const fps = useEditor((s) => s.project.fps)
  const [, bump] = useState(0)
  const [channel, setChannel] = useState<'all' | PoseChannel>('all')
  const time = sourceTick(item, at)
  const keys = item.keyframes ?? []
  const visible = keys.filter((k) => k.at >= item.in && k.at < item.out)
  const activeVisible = channel === 'all' ? visible : visible.filter((k) => keyHasChannel(k, channel))
  const current = activeVisible.find((k) => k.at === time)
  const reverse = 'reversed' in item && item.reversed
  const earlier = activeVisible.findLast((key) => key.at < time)
  const later = activeVisible.find((key) => key.at > time)
  const before = reverse ? later : earlier
  const after = reverse ? earlier : later
  const toggleKey = () => {
    if (channel === 'all') {
      if (current) {
        const rest = keys.filter((k) => k.at !== time)
        update({
          ...item,
          keyframes: rest.length ? rest : undefined,
          transform: rest.length ? item.transform : transformAt(item, at),
        })
      } else {
        update(setKey(item, at, transformAt(item, at)))
      }
      return
    }
    if (current) update(removePropertyKey(item, at, [channel]))
    else update(setPropertyKey(item, at, [channel], transformAt(item, at)))
  }
  const go = (key: Keyframe) => seek(timelineTick(item, key.at))

  const copyKeys = () => {
    if (current) {
      keyClipboard = { kind: 'single', pose: { ...current.pose }, easing: current.easing, handles: current.handles }
      bump((n) => n + 1)
      notify('已复制当前关键帧属性', 'ok')
    } else if (visible.length) {
      keyClipboard = { kind: 'track', base: item.in, keys: visible.map((k) => ({ ...k, pose: { ...k.pose } })) }
      bump((n) => n + 1)
      notify(`已复制整条关键帧轨道（${visible.length} 帧）`, 'ok')
    }
  }

  const pasteKeys = () => {
    const clipData = keyClipboard
    if (!clipData) return
    if (clipData.kind === 'single') {
      if (at < item.start || at >= item.end) return notify('请将播放头移到片段范围内再粘贴关键帧')
      const added = setKey(item, at, { ...item.transform, ...clipData.pose }, clipData.easing)
      if (clipData.handles && added.keyframes) {
        const mapped = added.keyframes.map((k) => (k.at === time ? { ...k, handles: clipData.handles } : k))
        update({ ...added, keyframes: mapped })
      } else {
        update(added)
      }
      notify('已粘贴关键帧到播放头', 'ok')
      return
    }
    const trackBase = clipData.base
    const maxSpan = item.out - item.in - 1
    const remapped = clipData.keys
      .map((k) => ({
        ...k,
        at: Math.min(item.out - 1, Math.max(item.in, item.in + Math.min(maxSpan, Math.max(0, k.at - trackBase)))),
      }))
      .sort((a, b) => a.at - b.at)
      .filter((k, i, arr) => i === 0 || k.at > arr[i - 1].at)
    if (!remapped.length) return
    update({ ...item, keyframes: remapped })
    notify(`已粘贴 ${remapped.length} 个关键帧到当前片段`, 'ok')
  }

  const setHandles = (handles: [number, number]) => {
    if (!current) return
    update({
      ...item,
      keyframes: keys.map((k) => (k.at === current.at ? { ...k, easing: 'bezier', handles } : k)),
    })
  }

  return (
    <div className="keys">
      <div className="flex items-center gap-1">
        <span className="grow">关键帧</span>
        <Tool
          icon={ChevronLeft}
          label="上一关键帧"
          disabled={!before}
          onClick={() => before && go(before)}
        />
        <Tool
          icon={Diamond}
          label={current ? '移除关键帧' : '添加关键帧'}
          aria-pressed={!!current}
          disabled={at < item.start || at >= item.end}
          onClick={toggleKey}
        />
        <Tool icon={ChevronRight} label="下一关键帧" disabled={!after} onClick={() => after && go(after)} />
        <Tool
          icon={ClipboardCopy}
          label={current ? '复制此关键帧' : '复制全部关键帧'}
          disabled={!visible.length}
          onClick={copyKeys}
        />
        <Tool
          icon={ClipboardPaste}
          label="粘贴关键帧"
          disabled={!keyClipboard}
          onClick={pasteKeys}
        />
        {!!keys.length && (
          <Tool
            icon={Trash2}
            label="清除关键帧"
            onClick={() => update({ ...item, transform: transformAt(item, at), keyframes: undefined })}
          />
        )}
      </div>
      {!!keys.length && (
        <>
          <div className="flex flex-wrap gap-1 text-xs" role="group" aria-label="关键帧属性通道">
            <Button
              className="small"
              aria-pressed={channel === 'all'}
              onClick={() => setChannel('all')}
            >
              全部 ({visible.length})
            </Button>
            {poseChannels.map((ch) => {
              const count = visible.filter((k) => keyHasChannel(k, ch)).length
              return (
                <Button
                  key={ch}
                  className="small"
                  aria-pressed={channel === ch}
                  onClick={() => setChannel(ch)}
                >
                  {channelLabels[ch]}{count ? ` ${count}` : ''}
                </Button>
              )
            })}
          </div>
          <div className="key-ruler">
            {activeVisible.map((k) => (
              <button
                key={k.at}
                title={
                  timecode(timelineTick(item, k.at), fps) +
                  (k.channels ? ` (${k.channels.map((ch) => channelLabels[ch]).join('/')})` : '')
                }
                aria-label={'定位 ' + timecode(timelineTick(item, k.at), fps)}
                aria-pressed={k === current}
                style={{ left: (100 * (timelineTick(item, k.at) - item.start)) / (item.end - item.start) + '%' }}
                onClick={() => go(k)}
              >
                <Diamond size={12} fill="currentColor" />
              </button>
            ))}
          </div>
          {current && (
            <>
              <label className="flex items-center justify-between">
                出帧曲线
                <select
                  aria-label="出帧曲线"
                  value={current.easing}
                  onChange={(e) => {
                    const easing = e.target.value as Keyframe['easing']
                    update({
                      ...item,
                      keyframes: keys.map((k) =>
                        k.at === current.at
                          ? {
                              ...k,
                              easing,
                              ...(easing === 'bezier' ? { handles: k.handles ?? [0.15, 0.85] } : {}),
                            }
                          : k,
                      ),
                    })
                  }}
                >
                  {Object.entries(names).map(([key, name]) => (
                    <option key={key} value={key}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {current.easing === 'bezier' && (
                <BezierCurvePreview
                  handles={current.handles ?? [0.15, 0.85]}
                  onChange={setHandles}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
