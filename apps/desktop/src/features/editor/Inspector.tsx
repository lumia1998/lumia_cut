import { useEffect, useRef, useState } from 'react'
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Check,
  MousePointer2,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'
import { allClips, initialTransform, timecode, type Clip } from '@lumia/core-schema'
import { uid, transformAt, updateTransform } from '@lumia/editor-core'
import { Keyframes } from './Keyframes'
import { Button, Tool } from '../../components/ui'
import { set, update, useEditor, state, notify, isBusy, saveNow } from './state'
import { fontFamily, swatches, renderGraphic } from './graphics'
import { presets } from './Effects'

export const titles = { text: '文字', video: '视频', image: '图片', audio: '音频', shape: '图形' }
export function Colors({
  value,
  onChange,
}: {
  value: keyof typeof swatches
  onChange: (v: keyof typeof swatches) => void
}) {
  const names = {
    white: '白色',
    blue: '蓝色',
    amber: '琥珀色',
    green: '绿色',
    red: '红色',
    violet: '紫色',
    black: '黑色',
  }
  return (
    <div className="colors">
      {(Object.keys(swatches) as (keyof typeof swatches)[]).map((key) => (
        <button
          key={key}
          aria-label={names[key]}
          aria-pressed={key === value}
          style={{ background: swatches[key] }}
          onClick={() => onChange(key)}
          type="button"
        >
          {key === value && <Check size={14} />}
        </button>
      ))}
    </div>
  )
}
function Control({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  disabled = false,
  commitOnRelease = false,
  onChange,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  unit?: string
  disabled?: boolean
  commitOnRelease?: boolean
  onChange: (n: number, group?: string) => void
}) {
  const gesture = useRef<string | undefined>(undefined)
  const dragging = useRef(false)
  const draftRef = useRef<number | undefined>(undefined)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const [draft, setDraft] = useState<number>()
  const rounded = Math.round(value * 10) / 10
  const shown = disabled ? rounded : (draft ?? rounded)
  useEffect(() => {
    const clear = () => {
      const active = gesture.current
      const pending = draftRef.current
      dragging.current = false
      draftRef.current = undefined
      if (pending !== undefined) {
        setDraft(undefined)
        if (!disabledRef.current) onChangeRef.current(pending, active)
      }
      if (!active) return
      window.setTimeout(() => {
        if (gesture.current === active) gesture.current = undefined
      }, 0)
    }
    window.addEventListener('pointerup', clear)
    window.addEventListener('pointercancel', clear)
    return () => {
      window.removeEventListener('pointerup', clear)
      window.removeEventListener('pointercancel', clear)
    }
  }, [])
  return (
    <label className="control">
      <span>{label}</span>
      <input
        type="range"
        aria-label={label}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={shown}
        onPointerDown={() => {
          if (disabled) return
          gesture.current = label + ':' + uid()
          dragging.current = true
          draftRef.current = undefined
        }}
        onChange={(e) => {
          const next = +e.target.value
          if (commitOnRelease && dragging.current) {
            draftRef.current = next
            setDraft(next)
            return
          }
          onChange(next, gesture.current)
        }}
      />
      <output>
        {shown}
        {unit}
      </output>
    </label>
  )
}
function Properties({ item }: { item: Clip }) {
  const p = useEditor((s) => s.project)
  const asset = 'assetId' in item ? p.assets.find((a) => a.id === item.assetId) : undefined
  const at = useEditor((s) => (item.keyframes?.length ? s.tick : item.start))
  const keyOutOfRange = !!item.keyframes?.length && (at < item.start || at >= item.end)
  const t = transformAt(item, at)
  const transform = (key: keyof typeof t, value: number, group?: string) => {
    if (keyOutOfRange || t[key] === value) return
    update(updateTransform(item, at, { ...t, [key]: value }), group ? item.id + ':' + group : undefined)
  }
  const [editing, edit] = useState<string>()
  const busy = useEditor((s) => isBusy(s.job))
  const [saving, setSaving] = useState(false)
  async function alpha(format: 'mov' | 'png') {
    if (item.kind !== 'text' || !item.effect) return
    const tick = state().tick
    if (format === 'png' && (tick < item.start || tick >= item.end))
      return notify('请将播放头移到动效范围内')
    setSaving(true)
    set({ playing: false })
    try {
      if (await saveNow()) await window.lumia.alpha(p, item.id, tick, format, await renderGraphic(item))
    } catch (error) {
      notify(error)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="properties">
      <section>
        <div className="flex items-center justify-between gap-2">
          <h3 className="truncate">{asset?.name ?? titles[item.kind]}</h3>
          <span className="time">{timecode(item.end - item.start, p.fps)}</span>
        </div>
        {item.kind === 'text' && (
          <>
            <select
              aria-label="文字动效"
              value={item.effect?.template ?? ''}
              onChange={(e) =>
                update({
                  ...item,
                  effect: e.target.value
                    ? { version: 1, seed: 1, template: e.target.value as keyof typeof presets }
                    : undefined,
                })
              }
            >
              <option value="">无动效</option>
              {Object.entries(presets).map(([key, preset]) => (
                <option key={key} value={key}>
                  {preset.label}
                </option>
              ))}
            </select>
            {item.effect && (
              <>
                <Control
                  label="入场"
                  min={50}
                  max={3000}
                  step={10}
                  unit="ms"
                  commitOnRelease
                  value={(item.effect.enter ?? presets[item.effect.template].duration) / 120}
                  onChange={(n, g) => {
                    const enter = Math.round(n * 120)
                    if ((item.effect!.enter ?? presets[item.effect!.template].duration) === enter) return
                    update({ ...item, effect: { ...item.effect!, enter } }, g ? item.id + ':' + g : undefined)
                  }}
                />
                <Control
                  label="退场"
                  min={0}
                  max={3000}
                  step={10}
                  unit="ms"
                  commitOnRelease
                  value={(item.effect.exit ?? 21600) / 120}
                  onChange={(n, g) => {
                    const exit = Math.round(n * 120)
                    if ((item.effect!.exit ?? 21600) === exit) return
                    update({ ...item, effect: { ...item.effect!, exit } }, g ? item.id + ':' + g : undefined)
                  }}
                />
                <Control
                  label="幅度"
                  min={10}
                  max={200}
                  unit="%"
                  commitOnRelease
                  value={(item.effect.strength ?? 1) * 100}
                  onChange={(n, g) => {
                    const strength = n / 100
                    if ((item.effect!.strength ?? 1) === strength) return
                    update({ ...item, effect: { ...item.effect!, strength } }, g ? item.id + ':' + g : undefined)
                  }}
                />
                <div className="flex gap-2">
                  <Button
                    className="secondary grow"
                    disabled={busy || saving}
                    onClick={() => alpha('png')}
                    title="导出播放头所在帧"
                  >
                    透明 PNG
                  </Button>
                  <Button
                    className="secondary grow"
                    disabled={busy || saving}
                    onClick={() => alpha('mov')}
                    title="导出 ProRes 4444 透明动效"
                  >
                    透明 MOV
                  </Button>
                </div>
              </>
            )}
            <textarea
              aria-label="文字内容"
              value={editing ?? item.text}
              onChange={(e) => edit(e.target.value)}
              maxLength={500}
              onBlur={(e) => {
                if (e.target.value !== item.text) update({ ...item, text: e.target.value })
                edit(undefined)
              }}
            />
            <div className="flex items-center gap-1">
              <span className="font-name">{fontFamily}</span>
              <Tool
                icon={Bold}
                label="加粗"
                aria-pressed={item.bold}
                onClick={() => update({ ...item, bold: !item.bold })}
              />
              {(['left', 'center', 'right'] as const).map((align, i) => (
                <Tool
                  key={align}
                  label={['左对齐', '居中', '右对齐'][i]}
                  icon={[AlignLeft, AlignCenter, AlignRight][i]}
                  aria-pressed={item.align === align}
                  onClick={() => update({ ...item, align })}
                />
              ))}
            </div>
            <Control
              label="字号"
              value={item.fontSize}
              min={12}
              max={240}
              commitOnRelease={!!item.effect}
              onChange={(fontSize, group) => {
                if (fontSize === item.fontSize) return
                update({ ...item, fontSize }, group ? item.id + ':' + group : undefined)
              }}
            />
          </>
        )}
        {item.kind === 'shape' && (
          <select
            aria-label="图形"
            value={item.shape}
            onChange={(e) => update({ ...item, shape: e.target.value as typeof item.shape })}
          >
            <option value="rectangle">矩形</option>
            <option value="ellipse">圆形</option>
          </select>
        )}
        {(item.kind === 'text' || item.kind === 'shape') && (
          <Colors value={item.color} onChange={(color) => update({ ...item, color })} />
        )}
      </section>
      {item.kind !== 'audio' && (
        <section>
          <div className="flex items-center justify-between">
            <h3>变换</h3>
            <Tool
              icon={RotateCcw}
              label="还原变换"
              size={14}
              disabled={keyOutOfRange}
              onClick={() => {
                if (keyOutOfRange) return
                update(updateTransform(item, at, { ...initialTransform, volume: t.volume }))
              }}
            />
          </div>
          <Keyframes item={item} />
          {keyOutOfRange && <p>请将播放头移到片段范围内编辑关键帧</p>}
          <Control
            label="缩放"
            min={5}
            max={400}
            value={t.scale * 100}
            unit="%"
            disabled={keyOutOfRange}
            onChange={(n, group) => transform('scale', n / 100, group)}
          />
          <Control
            label="水平"
            min={-100}
            max={100}
            step={0.1}
            value={t.x * 100}
            unit="%"
            disabled={keyOutOfRange}
            onChange={(n, group) => transform('x', n / 100, group)}
          />
          <Control
            label="垂直"
            min={-100}
            max={100}
            step={0.1}
            value={t.y * 100}
            unit="%"
            disabled={keyOutOfRange}
            onChange={(n, group) => transform('y', n / 100, group)}
          />
          <Control
            label="旋转"
            min={-180}
            max={180}
            value={t.rotation}
            unit="°"
            disabled={keyOutOfRange}
            onChange={(n, group) => transform('rotation', n, group)}
          />
          <Control
            label="不透明度"
            min={0}
            max={100}
            value={t.opacity * 100}
            unit="%"
            disabled={keyOutOfRange}
            onChange={(n, group) => transform('opacity', n / 100, group)}
          />
        </section>
      )}
      {asset?.hasAudio && (
        <section>
          <h3>音频</h3>
          <Control
            label="音量"
            min={0}
            max={200}
            value={item.transform.volume * 100}
            unit="%"
            onChange={(n, group) => {
              const volume = n / 100
              if (item.transform.volume === volume) return
              update(
                { ...item, transform: { ...item.transform, volume } },
                group ? item.id + ':' + group : undefined,
              )
            }}
          />
        </section>
      )}
    </div>
  )
}
import { Copilot } from './Assistant'
export function Inspector() {
  const panel = useEditor((s) => s.panel)
  const selected = useEditor((s) => s.selected)
  const tracks = useEditor((s) => s.project.tracks)
  const item = allClips(tracks).find((c) => c.id === selected[0])
  return (
    <aside className="panel inspector">
      <div className="segmented">
        <Button aria-pressed={panel === 'ai'} onClick={() => set({ panel: 'ai' })}>
          <Sparkles size={15} />
          AI 副驾驶
        </Button>
        <Button aria-pressed={panel === 'properties'} onClick={() => set({ panel: 'properties' })}>
          <SlidersHorizontal size={15} />
          属性
        </Button>
      </div>
      {panel === 'ai' ? (
        <Copilot />
      ) : item ? (
        <Properties key={item.id} item={item} />
      ) : (
        <div className="empty">
          <MousePointer2 />
          选择片段以编辑属性
        </div>
      )}
    </aside>
  )
}
