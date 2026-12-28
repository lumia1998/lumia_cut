import { useRef, useState } from 'react'
import { ClipboardCopy, ClipboardPaste, Diamond, ChevronLeft, ChevronRight, Trash2 } from 'lucide-react'
import { frame, snapFrame, timecode, type Clip, type Keyframe, type PoseChannel } from '@lumia/core-schema'
import {
  channelKeyframes,
  commonKeyCurve,
  easedProgress,
  keyHasChannel,
  mergeKeyframes,
  poseChannels,
  removePropertyKey,
  replace,
  setPropertyKey,
  sourceTick,
  timelineTick,
  uid,
} from '@lumia/editor-core'
import { Tool, Button } from '../../components/ui'
import { commit, notify, seek, update, useEditor } from './state'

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
  | { kind: 'single'; key: Keyframe }
  | { kind: 'track'; base: number; channel: 'all' | PoseChannel; keys: Keyframe[] }

let keyClipboard: KeyClipboard | null = null

function BezierCurvePreview({
  handles,
  onChange,
}: {
  handles: [number, number]
  onChange: (next: [number, number], group?: string) => void
}) {
  const gesture = useRef<string | undefined>(undefined)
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
    const y = easedProgress(x, { easing: 'bezier', handles })
    const px = pad + x * iw
    const py = pad + (1 - Math.max(0, Math.min(1, y))) * ih
    pts.push(`${i === 0 ? 'M' : 'L'} ${px.toFixed(1)} ${py.toFixed(1)}`)
  }
  const p1x = pad + iw / 3
  const p1y = pad + (1 - h1) * ih
  const p2x = pad + 2 * iw / 3
  const p2y = pad + (1 - h2) * ih

  const startGesture = () => { gesture.current = uid() }
  const endGesture = () => {
    gesture.current = undefined
    setDragging(null)
  }
  const dragHandle = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragging === null || !e.currentTarget.hasPointerCapture(e.pointerId)) return
    const matrix = e.currentTarget.getScreenCTM()
    if (!matrix) return
    const point = new DOMPoint(e.clientX, e.clientY).matrixTransform(matrix.inverse())
    const norm = Math.max(0, Math.min(1, 1 - (point.y - pad) / ih))
    const val = Math.round(norm * 50) / 50
    onChange(dragging === 0 ? [val, h2] : [h1, val], gesture.current)
  }

  return (
    <div className="flex flex-col gap-1.5 p-2 rounded border border-[var(--slate-5)] bg-[var(--base)]">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        style={{ width: '100%', height: 68, display: 'block', touchAction: 'none' }}
        onPointerMove={dragHandle}
        onLostPointerCapture={endGesture}
      >
        <line x1={pad} y1={pad + ih} x2={pad + iw} y2={pad} stroke="var(--slate-5)" strokeDasharray="3 3" />
        <line x1={pad} y1={pad + ih} x2={p1x} y2={p1y} stroke="#38bdf8" strokeWidth={1} strokeOpacity={0.6} />
        <line x1={pad + iw} y1={pad} x2={p2x} y2={p2y} stroke="#f59e0b" strokeWidth={1} strokeOpacity={0.6} />
        <path d={pts.join(' ')} fill="none" stroke="var(--mint-9)" strokeWidth={2} />
        {([0, 1] as const).map((index) => (
          <circle
            key={index}
            cx={index === 0 ? p1x : p2x}
            cy={index === 0 ? p1y : p2y}
            r={dragging === index ? 6 : 4.5}
            fill={index === 0 ? '#38bdf8' : '#f59e0b'}
            stroke="var(--slate-1)"
            strokeWidth={1.5}
            style={{ cursor: 'ns-resize' }}
            onPointerDown={(e) => {
              e.preventDefault()
              e.currentTarget.ownerSVGElement?.setPointerCapture(e.pointerId)
              startGesture()
              setDragging(index)
            }}
          />
        ))}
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
          onPointerDown={startGesture}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          onLostPointerCapture={endGesture}
          onChange={(e) => onChange([+e.target.value, h2], gesture.current)}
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
          onPointerDown={startGesture}
          onPointerUp={endGesture}
          onPointerCancel={endGesture}
          onLostPointerCapture={endGesture}
          onChange={(e) => onChange([h1, +e.target.value], gesture.current)}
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
  const [pickerOpen, setPickerOpen] = useState(false)
  const time = sourceTick(item, at)
  const keys = item.keyframes ?? []
  const showChannels = !!keys.length || pickerOpen || channel !== 'all'
  const visible = keys.filter((k) => k.at >= item.in && k.at < item.out)
  const selected = channel === 'all' ? poseChannels : [channel]
  const selectedKeys = (source: Keyframe[]) =>
    channel === 'all' ? source : channelKeyframes({ keyframes: source }, channel)
  const activeVisible = selectedKeys(visible)
  const inRange = at >= item.start && at < item.end
  const current = inRange ? activeVisible.find((k) => k.at === time) : undefined
  const curve = current && commonKeyCurve(current)
  const reverse = 'reversed' in item && item.reversed
  const keyTime = (key: Keyframe) => timelineTick(item, reverse ? key.at + 1 : key.at)
  const byTime = reverse ? activeVisible.toReversed() : activeVisible
  const before = byTime.findLast((key) => keyTime(key) < at)
  const after = byTime.find((key) => keyTime(key) > at)
  const toggleKey = () => {
    if (current) update(removePropertyKey(item, at, selected))
    else update(setPropertyKey(item, at, selected, {}))
  }
  const go = (key: Keyframe) => seek(keyTime(key))

  const copyKeys = () => {
    if (current) {
      keyClipboard = { kind: 'single', key: structuredClone(current) }
      bump((n) => n + 1)
      notify('已复制当前关键帧属性', 'ok')
    } else if (activeVisible.length) {
      keyClipboard = { kind: 'track', channel, base: item.in, keys: structuredClone(activeVisible) }
      bump((n) => n + 1)
      notify(`已复制整条关键帧轨道（${activeVisible.length} 帧）`, 'ok')
    }
  }

  const pasteKeys = () => {
    if (!keyClipboard) return
    const clipData = structuredClone(keyClipboard)
    if (clipData.kind === 'single') {
      if (!inRange) return notify('请将播放头移到片段范围内再粘贴关键帧')
      const [point] = selectedKeys([clipData.key])
      if (!point) return notify('复制的关键帧不包含当前属性')
      const keyframes = mergeKeyframes([...keys, { ...point, at: time }])
      if (commit('粘贴关键帧', [replace({ ...item, keyframes })])) notify('已粘贴关键帧到播放头', 'ok')
      return
    }
    // Preserve source offsets, but land on a seekable frame even when the target is shorter.
    const step = frame(fps)
    const lastFrame = Math.floor((item.end - 1) / step) * step
    const mapped = selectedKeys(clipData.keys).map((key) => {
      const source = Math.min(item.out - 1, item.in + key.at - clipData.base)
      const tick = timelineTick(item, reverse ? source + 1 : source)
      return { ...key, at: sourceTick(item, Math.min(lastFrame, snapFrame(tick, fps))) }
    })
    const remapped = mergeKeyframes(mapped)
    if (!remapped.length) return notify('复制的轨道不包含当前属性')
    const target = channel === 'all' ? clipData.channel : channel
    const otherKeys = target === 'all' ? [] : removePropertyKey(item, at, [target], 'track').keyframes ?? []
    const keyframes = otherKeys.length ? mergeKeyframes([...otherKeys, ...remapped]) : remapped
    if (commit('粘贴关键帧轨道', [replace({ ...item, keyframes })])) {
      notify(`已粘贴 ${remapped.length} 个关键帧到当前片段`, 'ok')
    }
  }

  const setCurve = (easing: Keyframe['easing'], handles?: [number, number], group?: string) => {
    if (!current) return
    update(setPropertyKey(item, at, current.channels ?? poseChannels, current.pose, easing, handles), group)
  }

  return (
    <div className="keys">
      <div className="flex items-center gap-1">
        {keys.length ? <span className="grow">关键帧</span> : (
          <button
            className="grow text-left"
            aria-label="选择关键帧属性"
            aria-expanded={showChannels}
            title="选择要添加关键帧的属性"
            onClick={() => {
              setPickerOpen(!showChannels)
              if (showChannels) setChannel('all')
            }}
          >关键帧</button>
        )}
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
          disabled={!inRange}
          onClick={toggleKey}
        />
        <Tool icon={ChevronRight} label="下一关键帧" disabled={!after} onClick={() => after && go(after)} />
        <Tool
          icon={ClipboardCopy}
          label={current ? '复制此关键帧' : '复制全部关键帧'}
          disabled={!activeVisible.length}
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
            disabled={!keys.some((key) => selected.some((ch) => keyHasChannel(key, ch)))}
            onClick={() => update(removePropertyKey(item, at, selected, 'track'))}
          />
        )}
      </div>
      {showChannels && (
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
                  timecode(keyTime(k), fps) +
                  (k.channels ? ` (${k.channels.map((ch) => channelLabels[ch]).join('/')})` : '')
                }
                aria-label={'定位 ' + timecode(keyTime(k), fps)}
                aria-pressed={k === current}
                style={{ left: (100 * (keyTime(k) - item.start)) / (item.end - item.start) + '%' }}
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
                  value={curve?.easing ?? 'mixed'}
                  onChange={(e) => {
                    const easing = e.target.value as Keyframe['easing']
                    setCurve(easing, easing === 'bezier' ? curve?.handles ?? [0.15, 0.85] : undefined)
                  }}
                >
                  {!curve && <option disabled value="mixed">多种曲线</option>}
                  {Object.entries(names).map(([key, name]) => (
                    <option key={key} value={key}>
                      {name}
                    </option>
                  ))}
                </select>
              </label>
              {curve?.easing === 'bezier' && (
                <BezierCurvePreview
                  handles={curve.handles ?? [0, 1]}
                  onChange={(handles, group) => setCurve('bezier', handles, group)}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
