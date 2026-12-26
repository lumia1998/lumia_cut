import { useEffect, useRef, useState } from 'react'
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  Camera,
  Check,
  ClipboardCopy,
  ClipboardPaste,
  FlipHorizontal2,
  FlipVertical2,
  MousePointer2,
  Music2,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react'
import {
  allClips,
  blendMode,
  channelFill,
  filterCatalog,
  presetFilter,
  filterPreset,
  initialTransform,
  maskShape,
  SECOND,
  timecode,
  transitionCatalog,
  transitionType,
  voicePreset,
  type BlendMode,
  type ChannelFill,
  type Clip,
  type FilterPreset,
  type MaskShape,
  type TransitionType,
  type VoicePreset,
} from '@lumia/core-schema'
import {
  autoCutToBeats,
  autoDuckBgm,
  autoMatchSfx,
  batchSubtitleStyle,
  buildProportionalKaraokeWords,
  detectBeatBookmarks,
  followMedia,
  insert,
  replace,
  setClipSpeed,
  slipEdit,
  speedRamp,
  sourceTick,
  splitClipAtSourceTicks,
  uid,
  transformAt,
  updateTransform,
} from '@lumia/editor-core'
import { Keyframes } from './Keyframes'
import { CurveGraph } from './CurveGraph'
import { Button, Tool } from '../../components/ui'
import {
  commit,
  copyClipAttributes,
  isBusy,
  notify,
  pasteClipAttributes,
  saveNow,
  set,
  state,
  update,
  useEditor,
} from './state'
import { fontCatalog, fontFamily, swatches, renderGraphic } from './graphics'
import { presets } from './Effects'
import { applyProposalWithMedia, useAI } from './assistantState'
import { addMedia, studio } from '../style-skills/client'

export const titles = { text: '文字', video: '视频', image: '图片', audio: '音频', shape: '图形' }
const maskLabels: Record<MaskShape, string> = {
  none: '无蒙版',
  circle: '圆形 / 椭圆',
  rect: '矩形画框',
  rounded: '圆角矩形',
  linear: '线性渐变遮罩',
  diamond: '菱形',
  mirror: '镜面条带',
  pen: '钢笔自由蒙版',
}
const blendLabels: Record<BlendMode, string> = {
  normal: '正常',
  screen: '滤色 (去黑底光效)',
  multiply: '正片叠底',
  overlay: '叠加',
  lighten: '变亮',
  darken: '变暗',
  'hard-light': '强光',
  'soft-light': '柔光',
  'color-dodge': '颜色减淡',
  difference: '差值',
}
const voiceLabels: Record<VoicePreset, string> = {
  none: '原声',
  enhance: '人声清晰增强',
  deep: '低沉大叔',
  chipmunk: '萝莉 / 花栗鼠',
  robot: '电子机器人',
  echo: '大厅回声',
  telephone: '电话音',
  radio: '广播电台',
}
const channelLabels: Record<ChannelFill, string> = {
  stereo: '原始立体声',
  left: '左声道填充双声道',
  right: '右声道填充双声道',
  mono: '合并为单声道',
}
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
  const hasCopied = useEditor((s) => !!s.copiedStyle)
  const [saving, setSaving] = useState(false)
  const [splitting, setSplitting] = useState(false)
  const [visionBusy, setVisionBusy] = useState(false)
  const [stabLevel, setStabLevel] = useState<'low' | 'medium' | 'high'>('medium')
  const [hslChannel, setHslChannel] = useState<'all' | 'red' | 'yellow' | 'green' | 'cyan' | 'blue' | 'magenta'>('all')
  const [curveChannel, setCurveChannel] = useState<'master' | 'red' | 'green' | 'blue'>('master')
  const [trackTargetId, setTrackTargetId] = useState<string>('')
  const [curve, setCurve] = useState(() => 'speedCurve' in item && item.speedCurve ? item.speedCurve.speeds : [1, 2, 0.5, 1])
  async function alpha(format: 'mov' | 'png') {
    if (item.kind !== 'text' || !item.effect) return
    const tick = state().tick
    if (format === 'png' && (tick < item.start || tick >= item.end))
      return notify('请将播放头移到动效范围内')
    setSaving(true)
    set({ playing: false })
    try {
      if (await saveNow())
        await window.lumia.alpha(p, item.id, tick, format, await renderGraphic(item, p.canvas))
    } catch (error) {
      notify(error)
    } finally {
      setSaving(false)
    }
  }
  const filterVal =
    'filter' in item && item.filter
      ? item.filter
      : { preset: 'none' as FilterPreset, brightness: 0, contrast: 1, saturation: 1, temperature: 0, vignette: 0 }
  const cropVal = 'crop' in item && item.crop ? item.crop : { top: 0, right: 0, bottom: 0, left: 0 }
  const updateFilter = (patchFilter: Partial<typeof filterVal>, group?: string) => {
    if (item.kind === 'audio') return
    const next = { ...filterVal, ...patchFilter }
    update({ ...item, filter: next }, group ? item.id + ':' + group : undefined)
  }
  const updateCrop = (patchCrop: Partial<typeof cropVal>, group?: string) => {
    if (item.kind === 'audio') return
    const next = { ...cropVal, ...patchCrop }
    if (next.top + next.bottom >= 0.94 || next.left + next.right >= 0.94) return
    update({ ...item, crop: next }, group ? item.id + ':' + group : undefined)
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
              <select
                aria-label="开源商用字体"
                className="font-name"
                value={item.fontFamily ?? fontFamily}
                onChange={(e) => update({ ...item, fontFamily: e.target.value })}
              >
                {fontCatalog.map((f) => (
                  <option key={f.id} value={f.family}>
                    {f.label}
                  </option>
                ))}
              </select>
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
            <Control
              label="描边"
              value={item.strokeWidth ?? 0}
              min={0}
              max={20}
              step={1}
              unit="px"
              onChange={(strokeWidth, group) =>
                update(
                  { ...item, strokeWidth, strokeColor: item.strokeColor ?? '#000000' },
                  group ? item.id + ':' + group : undefined,
                )
              }
            />
            <Control
              label="阴影"
              value={item.shadowBlur ?? 0}
              min={0}
              max={32}
              step={1}
              unit="px"
              onChange={(shadowBlur, group) =>
                update(
                  { ...item, shadowBlur, shadowColor: item.shadowColor ?? '#000000' },
                  group ? item.id + ':' + group : undefined,
                )
              }
            />
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={!!item.backgroundColor}
                  onChange={(e) =>
                    update({ ...item, backgroundColor: e.target.checked ? '#000000b3' : undefined })
                  }
                />
                底色框
              </label>
              <label className="flex items-center gap-1">
                描边色
                <input
                  type="color"
                  aria-label="描边颜色"
                  value={(item.strokeColor ?? '#000000').slice(0, 7)}
                  onChange={(e) => update({ ...item, strokeColor: e.target.value })}
                />
              </label>
              <label className="flex items-center gap-1">
                自定义色
                <input
                  type="color"
                  aria-label="自定义文字颜色"
                  value={(item.hexColor ?? swatches[item.color]).slice(0, 7)}
                  onChange={(e) => update({ ...item, hexColor: e.target.value })}
                />
              </label>
            </div>
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={!!item.karaoke?.enabled}
                  onChange={(e) => {
                    const enabled = e.target.checked
                    const words = item.karaoke?.words?.length
                      ? item.karaoke.words
                      : buildProportionalKaraokeWords(item.text, item.end - item.start)
                    update({
                      ...item,
                      karaoke: enabled
                        ? { enabled: true, highlightColor: item.karaoke?.highlightColor ?? '#FFE600', words }
                        : item.karaoke
                          ? { ...item.karaoke, enabled: false }
                          : undefined,
                    })
                  }}
                />
                卡拉 OK 逐字高亮
              </label>
              {item.karaoke?.enabled && (
                <label className="flex items-center gap-1">
                  高亮色
                  <input
                    type="color"
                    aria-label="卡拉OK高亮色"
                    value={item.karaoke.highlightColor}
                    onChange={(e) =>
                      update({ ...item, karaoke: { ...item.karaoke!, highlightColor: e.target.value } })
                    }
                  />
                </label>
              )}
            </div>
            <Button
              className="secondary small"
              disabled={busy || !item.text.trim()}
              onClick={async () => {
                try {
                  const asset = await window.lumia.synthesizeSpeech(
                    item.text.trim(),
                    { provider: 'local', speed: 1 },
                    p.settings.proxy,
                  )
                  const ops = [{ type: 'addAsset' as const, asset }, ...insert(state().project, asset, item.start)]
                  if (commit('文本朗读配音', ops)) notify('已为当前文字生成朗读配音', 'ok')
                } catch (err) {
                  notify(err)
                }
              }}
            >
              <Music2 size={14} />
              一键文本朗读 (TTS)
            </Button>
            {item.caption && (
              <Button
                className="secondary small"
                onClick={() => {
                  const ops = batchSubtitleStyle(p, {
                    fontFamily: item.fontFamily,
                    fontSize: item.fontSize,
                    bold: item.bold,
                    color: item.color,
                    hexColor: item.hexColor,
                    strokeColor: item.strokeColor,
                    strokeWidth: item.strokeWidth,
                    shadowColor: item.shadowColor,
                    shadowBlur: item.shadowBlur,
                    backgroundColor: item.backgroundColor,
                    align: item.align,
                  })
                  if (commit('批量更新字幕样式', ops)) notify('已批量更新字幕样式')
                }}
              >
                应用样式到全部字幕
              </Button>
            )}
          </>
        )}
        {item.kind === 'shape' && (
          <div className="flex items-center gap-2">
            <select
              aria-label="图形"
              className="grow"
              value={item.shape}
              onChange={(e) => update({ ...item, shape: e.target.value as typeof item.shape })}
            >
              <option value="rectangle">矩形</option>
              <option value="ellipse">圆形</option>
            </select>
            <input
              type="color"
              aria-label="图形自定义颜色"
              value={(item.hexColor ?? swatches[item.color]).slice(0, 7)}
              onChange={(e) => update({ ...item, hexColor: e.target.value })}
            />
          </div>
        )}
        {(item.kind === 'text' || item.kind === 'shape') && (
          <Colors value={item.color} onChange={(color) => update({ ...item, color, hexColor: undefined })} />
        )}
      </section>
      {item.kind !== 'audio' && (
        <>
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
            <div className="flex flex-wrap gap-1 pt-1">
              <Button
                className="small"
                aria-pressed={!!item.flipH}
                title="水平镜像翻转"
                onClick={() => update({ ...item, flipH: !item.flipH })}
              >
                <FlipHorizontal2 size={13} />
                镜像
              </Button>
              <Button
                className="small"
                aria-pressed={!!item.flipV}
                title="垂直翻转"
                onClick={() => update({ ...item, flipV: !item.flipV })}
              >
                <FlipVertical2 size={13} />
                翻转
              </Button>
              <Button className="small" title="复制当前片段样式属性" onClick={() => copyClipAttributes(item)}>
                <ClipboardCopy size={13} />
                复制属性
              </Button>
              <Button
                className="small"
                disabled={!hasCopied}
                title="粘贴已复制的样式属性"
                onClick={() => pasteClipAttributes(item)}
              >
                <ClipboardPaste size={13} />
                粘贴属性
              </Button>
              {item.kind === 'video' && (
                <>
                  <Button
                    className="small"
                    disabled={busy}
                    title="提取播放头当前帧作为定格画面加入时间线"
                    onClick={async () => {
                      try {
                        const srcTick = sourceTick(item, state().tick)
                        const frozen = await window.lumia.freezeFrame(item.assetId, srcTick, p.settings.proxy)
                        const ops = [{ type: 'addAsset' as const, asset: frozen }, ...insert(state().project, frozen, state().tick)]
                        if (commit('定格画面', ops)) notify('已提取定格画面并插入时间线', 'ok')
                      } catch (err) {
                        notify(err)
                      }
                    }}
                  >
                    <Camera size={13} />
                    定格画面
                  </Button>
                  <Button
                    className="small"
                    disabled={busy || splitting}
                    title="用 FFmpeg 场景切换检测自动将视频按镜头切开"
                    onClick={async () => {
                      setSplitting(true)
                      try {
                        const cuts = await window.lumia.detectScenes(item.assetId, 0.32)
                        const ops = splitClipAtSourceTicks(state().project, item, cuts)
                        if (commit('智能镜头分割', ops)) {
                          notify(`检测到 ${cuts.length} 个切点，已自动拆分镜头`, 'ok')
                        }
                      } catch (err) {
                        notify(err)
                      } finally {
                        setSplitting(false)
                      }
                    }}
                  >
                    <Scissors size={13} />
                    {splitting ? '检测中…' : '智能分镜'}
                  </Button>
                </>
              )}
            </div>
          </section>
          <section>
            <details open={Boolean(item.transitionIn || item.transitionOut)}>
              <summary className="cursor-pointer font-medium">转场</summary>
              <div className="flex flex-col gap-2 mt-2">
                <div className="flex gap-2">
                  <select
                    aria-label="入场转场"
                    className="grow"
                    value={item.transitionIn?.type ?? ''}
                    onChange={(e) => {
                      const val = e.target.value as TransitionType | ''
                      update({
                        ...item,
                        transitionIn: val
                          ? { type: val, durationTicks: transitionCatalog[val].defaultDuration }
                          : undefined,
                      })
                    }}
                  >
                    <option value="">入场：无</option>
                    {transitionType.options.map((k) => (
                      <option key={k} value={k}>
                        入场：{transitionCatalog[k].label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="退场转场"
                    className="grow"
                    value={item.transitionOut?.type ?? ''}
                    onChange={(e) => {
                      const val = e.target.value as TransitionType | ''
                      update({
                        ...item,
                        transitionOut: val
                          ? { type: val, durationTicks: transitionCatalog[val].defaultDuration }
                          : undefined,
                      })
                    }}
                  >
                    <option value="">退场：无</option>
                    {transitionType.options.map((k) => (
                      <option key={k} value={k}>
                        退场：{transitionCatalog[k].label}
                      </option>
                    ))}
                  </select>
                </div>
                {item.transitionIn && (
                  <Control
                    label="入场时长"
                    min={100}
                    max={2000}
                    step={50}
                    unit="ms"
                    value={item.transitionIn.durationTicks / 120}
                    onChange={(ms, g) =>
                      update(
                        { ...item, transitionIn: { ...item.transitionIn!, durationTicks: Math.round(ms * 120) } },
                        g ? item.id + ':' + g : undefined,
                      )
                    }
                  />
                )}
              </div>
            </details>
            <details open={Boolean(item.filter && item.filter.preset !== 'none')}>
              <summary className="cursor-pointer font-medium">滤镜与调色</summary>
              <div className="flex flex-col gap-2 mt-2">
                <select
                  aria-label="开源滤镜预设"
                  value={filterVal.preset}
                  onChange={(e) => {
                    const preset = e.target.value as FilterPreset
                    update({ ...item, filter: presetFilter(preset) })
                  }}
                >
                  {filterPreset.options.map((k) => (
                    <option key={k} value={k}>
                      {filterCatalog[k].label}
                    </option>
                  ))}
                </select>
                <Control
                  label="亮度"
                  min={-50}
                  max={50}
                  value={filterVal.brightness * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ brightness: n / 100 }, g)}
                />
                <Control
                  label="对比度"
                  min={40}
                  max={200}
                  value={filterVal.contrast * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ contrast: n / 100 }, g)}
                />
                <Control
                  label="饱和度"
                  min={0}
                  max={200}
                  value={filterVal.saturation * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ saturation: n / 100 }, g)}
                />
                <Control
                  label="色温"
                  min={-50}
                  max={50}
                  value={filterVal.temperature * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ temperature: n / 100 }, g)}
                />
                <Control
                  label="暗角"
                  min={0}
                  max={100}
                  value={filterVal.vignette * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ vignette: n / 100 }, g)}
                />
                <Control
                  label="高光"
                  min={-50}
                  max={50}
                  value={(filterVal.highlights ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ highlights: n / 100 }, g)}
                />
                <Control
                  label="阴影"
                  min={-50}
                  max={50}
                  value={(filterVal.shadows ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ shadows: n / 100 }, g)}
                />
                <Control
                  label="色调"
                  min={-50}
                  max={50}
                  value={(filterVal.tint ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ tint: n / 100 }, g)}
                />
                <Control
                  label="锐化"
                  min={0}
                  max={100}
                  value={(filterVal.sharpen ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ sharpen: n / 100 }, g)}
                />
                <Control
                  label="褪色"
                  min={0}
                  max={100}
                  value={(filterVal.fade ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ fade: n / 100 }, g)}
                />
                <Control
                  label="颗粒"
                  min={0}
                  max={100}
                  value={(filterVal.grain ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ grain: n / 100 }, g)}
                />
                <div className="flex items-center gap-1 pt-1">
                  <Button
                    className="secondary small grow"
                    onClick={async () => {
                      try {
                        const lut = await window.lumia.pickLut()
                        if (lut) {
                          updateFilter({ lutPath: lut.path, lutName: lut.name })
                          notify(`已加载 3D LUT：${lut.name}`, 'ok')
                        }
                      } catch (err) {
                        notify(err)
                      }
                    }}
                  >
                    {filterVal.lutName ? `LUT: ${filterVal.lutName}` : '导入 .cube 3D LUT'}
                  </Button>
                  {filterVal.lutPath && (
                    <Button
                      className="small"
                      onClick={() => updateFilter({ lutPath: undefined, lutName: undefined })}
                    >
                      清除
                    </Button>
                  )}
                </div>
                <details className="pt-1 border-t border-[var(--slate-5)]">
                  <summary className="cursor-pointer text-xs font-medium">HSL 7色分色调色 & RGB 曲线</summary>
                  <div className="flex flex-col gap-2 mt-2">
                    <div className="flex flex-wrap gap-1">
                      {([
                        ['all', '全图'],
                        ['red', '红'],
                        ['yellow', '黄'],
                        ['green', '绿'],
                        ['cyan', '青'],
                        ['blue', '蓝'],
                        ['magenta', '品红'],
                      ] as const).map(([ch, label]) => (
                        <Button
                          key={ch}
                          className="small"
                          aria-pressed={hslChannel === ch}
                          onClick={() => setHslChannel(ch)}
                        >
                          {label}
                        </Button>
                      ))}
                    </div>
                    {(() => {
                      const band = filterVal.hsl?.find((h) => h.channel === hslChannel) ?? {
                        channel: hslChannel,
                        hue: 0,
                        saturation: 0,
                        lightness: 0,
                      }
                      const setBand = (patchBand: Partial<typeof band>, g?: string) => {
                        const nextBand = { ...band, ...patchBand }
                        const rest = (filterVal.hsl ?? []).filter((h) => h.channel !== hslChannel)
                        const isNeutral =
                          Math.abs(nextBand.hue) < 0.5 &&
                          Math.abs(nextBand.saturation) < 0.01 &&
                          Math.abs(nextBand.lightness) < 0.01
                        updateFilter({ hsl: isNeutral ? (rest.length ? rest : undefined) : [...rest, nextBand] }, g)
                      }
                      return (
                        <>
                          <Control label="色相" min={-180} max={180} unit="°" value={band.hue} onChange={(n, g) => setBand({ hue: n }, g)} />
                          <Control label="饱和" min={-100} max={100} unit="%" value={band.saturation * 100} onChange={(n, g) => setBand({ saturation: n / 100 }, g)} />
                          <Control label="明度" min={-100} max={100} unit="%" value={band.lightness * 100} onChange={(n, g) => setBand({ lightness: n / 100 }, g)} />
                        </>
                      )
                    })()}
                    <div className="flex items-center justify-between gap-1 pt-1 border-t border-[var(--slate-4)]">
                      <div className="flex gap-1">
                        {([
                          ['master', '主曲线', 'var(--ink)'],
                          ['red', '红', '#ef4444'],
                          ['green', '绿', '#22c55e'],
                          ['blue', '蓝', '#3b82f6'],
                        ] as const).map(([ch, label]) => (
                          <Button
                            key={ch}
                            className="small"
                            aria-pressed={curveChannel === ch}
                            onClick={() => setCurveChannel(ch)}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                      <Button
                        className="small"
                        onClick={() => {
                          const next = { ...(filterVal.curves ?? {}) }
                          delete next[curveChannel]
                          updateFilter({ curves: Object.keys(next).length ? next : undefined })
                        }}
                      >
                        重置
                      </Button>
                    </div>
                    <CurveGraph
                      values={[...(filterVal.curves?.[curveChannel] ?? [0, 0.25, 0.5, 0.75, 1])]}
                      minimum={0}
                      maximum={1}
                      color={
                        curveChannel === 'red'
                          ? '#ef4444'
                          : curveChannel === 'green'
                            ? '#22c55e'
                            : curveChannel === 'blue'
                              ? '#3b82f6'
                              : 'var(--mint-9)'
                      }
                      onChange={(vals) => {
                        const tuple = vals.slice(0, 5) as [number, number, number, number, number]
                        updateFilter({ curves: { ...(filterVal.curves ?? {}), [curveChannel]: tuple } })
                      }}
                    />
                  </div>
                </details>
              </div>
            </details>
            <details open={Boolean(item.blendMode && item.blendMode !== 'normal')}>
              <summary className="cursor-pointer font-medium">裁剪与混合模式</summary>
              <div className="flex flex-col gap-2 mt-2">
                <select
                  aria-label="混合模式"
                  value={item.blendMode ?? 'normal'}
                  onChange={(e) => update({ ...item, blendMode: e.target.value as BlendMode })}
                >
                  {blendMode.options.map((m) => (
                    <option key={m} value={m}>
                      混合模式：{blendLabels[m]}
                    </option>
                  ))}
                </select>
                <Control
                  label="上裁"
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.top * 100}
                  onChange={(n, g) => updateCrop({ top: n / 100 }, g)}
                />
                <Control
                  label="下裁"
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.bottom * 100}
                  onChange={(n, g) => updateCrop({ bottom: n / 100 }, g)}
                />
                <Control
                  label="左裁"
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.left * 100}
                  onChange={(n, g) => updateCrop({ left: n / 100 }, g)}
                />
                <Control
                  label="右裁"
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.right * 100}
                  onChange={(n, g) => updateCrop({ right: n / 100 }, g)}
                />
              </div>
            </details>
            {(item.kind === 'video' || item.kind === 'image') && (
              <details open={Boolean(item.chromaKey?.enabled || (item.mask && item.mask.shape !== 'none'))}>
                <summary className="cursor-pointer font-medium">蒙版与绿幕抠像</summary>
                <div className="flex flex-col gap-2 mt-2">
                  <select
                    aria-label="画中画蒙版"
                    value={item.mask?.shape ?? 'none'}
                    onChange={(e) => {
                      const shape = e.target.value as MaskShape
                      update({
                        ...item,
                        mask:
                          shape === 'none'
                            ? undefined
                            : {
                                ...item.mask,
                                shape,
                                radius: item.mask?.radius ?? 0.85,
                                feather: item.mask?.feather ?? 0.06,
                                invert: item.mask?.invert,
                              },
                      })
                    }}
                  >
                    {maskShape.options.map((m) => (
                      <option key={m} value={m}>
                        蒙版：{maskLabels[m]}
                      </option>
                    ))}
                  </select>
                  {item.mask && item.mask.shape !== 'none' && (
                    <>
                      {(['centerX', 'centerY', 'aspect', 'angle'] as const).map((field) => {
                        const rotation = field === 'angle'
                        const label = { centerX: '横向位置', centerY: '纵向位置', aspect: '蒙版宽度', angle: '蒙版角度' }[field]
                        const value = item.mask?.[field] ?? (rotation ? 0 : field === 'aspect' ? 1 : 0.5)
                        return <Control key={field} label={label} value={rotation ? value : value * 100}
                          min={rotation ? -180 : field === 'aspect' ? 10 : 0} max={rotation ? 180 : field === 'aspect' ? 300 : 100}
                          unit={rotation ? '°' : '%'} onChange={(number, group) => update({
                            ...item, mask: { ...item.mask!, [field]: rotation ? number : number / 100 },
                          }, group ? item.id + group : undefined)} />
                      })}
                      <Control
                        label="范围"
                        min={10}
                        max={100}
                        unit="%"
                        value={item.mask.radius * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, mask: { ...item.mask!, radius: n / 100 } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                      <Control
                        label="羽化"
                        min={0}
                        max={50}
                        unit="%"
                        value={item.mask.feather * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, mask: { ...item.mask!, feather: n / 100 } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={!!item.mask.invert}
                          onChange={(e) => update({ ...item, mask: { ...item.mask!, invert: e.target.checked } })}
                        />
                        反转蒙版区域
                      </label>
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={!!item.localGrade}
                          onChange={(e) => update({ ...item, localGrade: e.target.checked || undefined })}
                        />
                        仅在蒙版区域局部调色 (Local Grade)
                      </label>
                      {item.mask.shape === 'pen' && (
                        <div className="flex flex-col gap-1.5 p-2 rounded border border-[var(--slate-5)] bg-[var(--base)]">
                          <span className="text-xs text-[var(--muted)]">钢笔多边形顶点（点击画板加点 / 右键删点）</span>
                          <svg
                            viewBox="0 0 160 100"
                            style={{ width: '100%', height: 100, background: 'var(--slate-2)', borderRadius: 4, cursor: 'crosshair' }}
                            onClick={(e) => {
                              const rect = e.currentTarget.getBoundingClientRect()
                              const x = Math.max(0.02, Math.min(0.98, Number(((e.clientX - rect.left) / rect.width).toFixed(3))))
                              const y = Math.max(0.02, Math.min(0.98, Number(((e.clientY - rect.top) / rect.height).toFixed(3))))
                              const cur = item.mask?.points ?? [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
                              if (cur.length >= 64) return
                              update({ ...item, mask: { ...item.mask!, points: [...cur, [x, y]] } })
                            }}
                          >
                            {(() => {
                              const pts = item.mask?.points ?? [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
                              return (
                                <>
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
                                      r={4}
                                      fill="#fff"
                                      stroke="var(--mint-9)"
                                      strokeWidth={1.5}
                                      onContextMenu={(ev) => {
                                        ev.preventDefault()
                                        ev.stopPropagation()
                                        if (pts.length <= 3) return
                                        update({ ...item, mask: { ...item.mask!, points: pts.filter((_, i) => i !== idx) } })
                                      }}
                                    />
                                  ))}
                                </>
                              )
                            })()}
                          </svg>
                          <div className="flex gap-1">
                            <Button
                              className="small grow"
                              onClick={() => update({ ...item, mask: { ...item.mask!, points: [[0.5, 0.12], [0.88, 0.85], [0.12, 0.85]] } })}
                            >
                              三角形
                            </Button>
                            <Button
                              className="small grow"
                              onClick={() => update({ ...item, mask: { ...item.mask!, points: [[0.25, 0.15], [0.75, 0.15], [0.9, 0.85], [0.1, 0.85]] } })}
                            >
                              梯形
                            </Button>
                            <Button
                              className="small grow"
                              onClick={() => update({ ...item, mask: { ...item.mask!, points: [[0.3, 0.1], [0.7, 0.1], [0.9, 0.5], [0.7, 0.9], [0.3, 0.9], [0.1, 0.5]] } })}
                            >
                              六边形
                            </Button>
                          </div>
                        </div>
                      )}
                      {item.mask.shape !== 'pen' && (
                        <div className="flex items-center justify-between gap-1 pt-1 border-t border-[var(--slate-4)] text-xs">
                          <span>蒙版关键帧 ({item.mask.keys?.length ?? 0})</span>
                          <div className="flex gap-1">
                            <Button
                              className="small"
                              disabled={state().tick < item.start || state().tick >= item.end}
                              onClick={() => {
                                const localAt = Math.max(0, state().tick - item.start)
                                const cur = item.mask!
                                const nextKey = {
                                  at: localAt,
                                  centerX: cur.centerX ?? 0.5,
                                  centerY: cur.centerY ?? 0.5,
                                  angle: cur.angle ?? 0,
                                  radius: cur.radius,
                                  feather: cur.feather,
                                  aspect: cur.aspect ?? 1,
                                }
                                const nextKeys = [...(cur.keys ?? []).filter((k) => k.at !== localAt), nextKey].sort((a, b) => a.at - b.at)
                                update({ ...item, mask: { ...cur, keys: nextKeys } })
                                notify(`已记录蒙版关键帧（共 ${nextKeys.length} 帧）`, 'ok')
                              }}
                            >
                              + 打点
                            </Button>
                            {!!item.mask.keys?.length && (
                              <Button
                                className="small"
                                onClick={() => update({ ...item, mask: { ...item.mask!, keys: undefined } })}
                              >
                                清空
                              </Button>
                            )}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                  <label className="flex items-center gap-2 pt-1 border-t border-[var(--slate-5)]">
                    <input
                      type="checkbox"
                      checked={!!item.chromaKey?.enabled}
                      onChange={(e) =>
                        update({
                          ...item,
                          chromaKey: e.target.checked
                            ? {
                                enabled: true,
                                color: item.chromaKey?.color ?? '#00b140',
                                similarity: item.chromaKey?.similarity ?? 0.22,
                                blend: item.chromaKey?.blend ?? 0.08,
                              }
                            : undefined,
                        })
                      }
                    />
                    启用绿幕 / 色度抠像
                  </label>
                  {item.chromaKey?.enabled && (
                    <>
                      <div className="flex items-center gap-1">
                        {[
                          ['绿幕', '#00b140'],
                          ['纯绿', '#00ff00'],
                          ['蓝幕', '#0047bb'],
                        ].map(([label, hex]) => (
                          <Button
                            key={hex}
                            className="small"
                            aria-pressed={item.chromaKey?.color.toLowerCase() === hex}
                            onClick={() => update({ ...item, chromaKey: { ...item.chromaKey!, color: hex } })}
                          >
                            {label}
                          </Button>
                        ))}
                        <input
                          type="color"
                          aria-label="自定义抠像颜色"
                          value={item.chromaKey.color}
                          onChange={(e) =>
                            update({ ...item, chromaKey: { ...item.chromaKey!, color: e.target.value } })
                          }
                        />
                      </div>
                      <Control
                        label="相似度"
                        min={5}
                        max={65}
                        unit="%"
                        value={item.chromaKey.similarity * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, chromaKey: { ...item.chromaKey!, similarity: n / 100 } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                      <Control
                        label="边缘平滑"
                        min={0}
                        max={45}
                        unit="%"
                        value={item.chromaKey.blend * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, chromaKey: { ...item.chromaKey!, blend: n / 100 } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                    </>
                  )}
                </div>
              </details>
            )}
            {item.kind === 'video' && (
              <details
                open={Boolean(
                  item.enhance?.deflicker ||
                    item.enhance?.motionBlur ||
                    item.enhance?.slowMoInterpolate ||
                    item.enhance?.delogo,
                )}
              >
                <summary className="cursor-pointer font-medium">画质增强（防抖 / 去频闪 / 补帧 / 去水印）</summary>
                <div className="flex flex-col gap-2 mt-2">
                  <div className="flex items-center gap-1">
                    <select
                      aria-label="防抖强度"
                      value={stabLevel}
                      onChange={(e) => setStabLevel(e.target.value as typeof stabLevel)}
                    >
                      <option value="low">轻度防抖</option>
                      <option value="medium">标准防抖</option>
                      <option value="high">强力防抖</option>
                    </select>
                    <Button
                      className="secondary small grow"
                      disabled={busy}
                      onClick={() => void window.lumia.stabilizeAsset(item.assetId, stabLevel, p.settings.proxy).catch(notify)}
                    >
                      生成防抖视频
                    </Button>
                  </div>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={!!item.enhance?.deflicker}
                      onChange={(e) =>
                        update({ ...item, enhance: { ...item.enhance, deflicker: e.target.checked } })
                      }
                    />
                    去除灯光频闪 (deflicker)
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={!!item.enhance?.motionBlur}
                      onChange={(e) =>
                        update({ ...item, enhance: { ...item.enhance, motionBlur: e.target.checked } })
                      }
                    />
                    导出运动模糊 (Motion Blur)
                  </label>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={!!item.enhance?.slowMoInterpolate}
                      onChange={(e) =>
                        update({ ...item, enhance: { ...item.enhance, slowMoInterpolate: e.target.checked } })
                      }
                    />
                    慢动作光流补帧 (倍速 &lt; 1x 时生效)
                  </label>
                  <label className="flex items-center gap-2 pt-1 border-t border-[var(--slate-5)]">
                    <input
                      type="checkbox"
                      checked={!!item.enhance?.delogo}
                      onChange={(e) =>
                        update({
                          ...item,
                          enhance: {
                            ...item.enhance,
                            delogo: e.target.checked ? { x: 0.78, y: 0.04, w: 0.18, h: 0.08 } : undefined,
                          },
                        })
                      }
                    />
                    固定区域去水印 / 台标 (delogo)
                  </label>
                  {item.enhance?.delogo && (
                    <>
                      <Control
                        label="X 位置"
                        min={0}
                        max={90}
                        unit="%"
                        value={item.enhance.delogo.x * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, enhance: { ...item.enhance, delogo: { ...item.enhance!.delogo!, x: n / 100 } } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                      <Control
                        label="Y 位置"
                        min={0}
                        max={90}
                        unit="%"
                        value={item.enhance.delogo.y * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, enhance: { ...item.enhance, delogo: { ...item.enhance!.delogo!, y: n / 100 } } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                      <Control
                        label="宽度"
                        min={2}
                        max={50}
                        unit="%"
                        value={item.enhance.delogo.w * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, enhance: { ...item.enhance, delogo: { ...item.enhance!.delogo!, w: n / 100 } } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                      <Control
                        label="高度"
                        min={2}
                        max={40}
                        unit="%"
                        value={item.enhance.delogo.h * 100}
                        onChange={(n, g) =>
                          update(
                            { ...item, enhance: { ...item.enhance, delogo: { ...item.enhance!.delogo!, h: n / 100 } } },
                            g ? item.id + ':' + g : undefined,
                          )
                        }
                      />
                    </>
                  )}
                </div>
              </details>
            )}
            {item.kind === 'video' && (
              <details>
                <summary className="cursor-pointer font-medium">AI 智能视觉（转比例 / 追踪 / 动态抠像 / 超分）</summary>
                <div className="flex flex-col gap-2 mt-2">
                  <Button
                    className="secondary small"
                    disabled={busy || visionBusy}
                    title="检测视频中人像/主体水平位置，自动生成平滑追踪关键帧（横屏转 9:16 竖屏必备）"
                    onClick={async () => {
                      setVisionBusy(true)
                      try {
                        const res = await window.lumia.autoReframe(item.assetId, item.in, item.out, p.canvas)
                        if (!res.keyframes.length) throw Error('未能生成转比例轨迹')
                        const mapped = res.keyframes.map((k) => ({ ...k, at: item.in + k.at }))
                        update({ ...item, keyframes: mapped })
                        notify(`智能转比例完成，已写入 ${mapped.length} 个平滑追踪关键帧`, 'ok')
                      } catch (err) {
                        notify(err)
                      } finally {
                        setVisionBusy(false)
                      }
                    }}
                  >
                    <Sparkles size={13} />
                    {visionBusy ? '分析中…' : '智能转比例 (Auto Reframe)'}
                  </Button>
                  {(() => {
                    const trackables = allClips(p.tracks).filter(
                      (c) => c.id !== item.id && (c.kind === 'text' || c.kind === 'image' || c.kind === 'shape'),
                    )
                    return (
                      <>
                        {trackables.length > 0 && (
                          <select
                            aria-label="跟踪绑定图层"
                            value={trackTargetId}
                            onChange={(e) => setTrackTargetId(e.target.value)}
                          >
                            <option value="">自动新建追踪文字标签</option>
                            {trackables.map((c) => (
                              <option key={c.id} value={c.id}>
                                绑定已有图层：{c.kind === 'text' ? c.text.slice(0, 18) : p.assets.find((a) => 'assetId' in c && a.id === c.assetId)?.name ?? titles[c.kind]}
                              </option>
                            ))}
                          </select>
                        )}
                        <Button
                          className="secondary small"
                          disabled={busy || visionBusy}
                          title="追踪预览区「圈选给 AI」框选的目标（未圈选则追踪画面中心），自动绑定到文字/贴纸图层"
                          onClick={async () => {
                            setVisionBusy(true)
                            try {
                              const region = useAI.getState().region
                              const box = region
                                ? { x: region.x, y: region.y, w: region.width, h: region.height }
                                : { x: 0.4, y: 0.35, w: 0.2, h: 0.2 }
                              const res = await window.lumia.trackObject(item.assetId, item.in, item.out, box)
                              if (!res.keyframes.length) throw Error('未追踪到有效运动轨迹')
                              const target = trackTargetId
                                ? allClips(state().project.tracks).find((c) => c.id === trackTargetId)
                                : undefined
                              if (target && target.kind !== 'audio') {
                                const remapped = res.keyframes.map((k) => ({ ...k, at: Math.min(target.out - 1, target.in + k.at) }))
                                  .filter((k, i, arr) => i === 0 || k.at > arr[i - 1].at)
                                if (commit('绑定文字/贴纸跟踪轨迹', [replace({ ...target, keyframes: remapped })], [target.id])) {
                                  notify(`已将 ${remapped.length} 个跟踪关键帧绑定到选中图层`, 'ok')
                                }
                              } else {
                                const ops = insert(state().project, 'text', item.start)
                                const last = ops.at(-1)
                                if (last?.type === 'insert' && last.clip.kind === 'text') {
                                  last.clip.end = item.end
                                  last.clip.out = item.end - item.start
                                  last.clip.text = '追踪标签'
                                  last.clip.hexColor = '#FFE600'
                                  last.clip.strokeColor = '#000000'
                                  last.clip.strokeWidth = 3
                                  last.clip.keyframes = res.keyframes
                                  if (commit('目标运动追踪', ops, [last.clip.id])) {
                                    notify(`目标追踪完成，已生成跟随标签（${res.keyframes.length} 关键帧）`, 'ok')
                                  }
                                }
                              }
                            } catch (err) {
                              notify(err)
                            } finally {
                              setVisionBusy(false)
                            }
                          }}
                        >
                          {trackTargetId ? '应用运动跟踪到选中文字/贴纸' : '目标运动追踪（生成跟随标签）'}
                        </Button>
                      </>
                    )
                  })()}
                  <Button
                    className="secondary small"
                    disabled={busy || visionBusy}
                    title="使用本地开源 BiRefNet + 时序平滑生成带透明通道的 ProRes 4444 视频（单段最长 15s）"
                    onClick={() =>
                      void window.lumia.videoMatting(item.assetId, item.in, item.out, p.settings.proxy).catch(notify)
                    }
                  >
                    视频动态人像抠像（透明 MOV）
                  </Button>
                  <div className="flex gap-1">
                    <Button
                      className="secondary small grow"
                      disabled={busy || visionBusy}
                      title="Lanczos + 保边降噪 + 细节锐化 2x 超清放大"
                      onClick={() => void window.lumia.upscaleAsset(item.assetId, '2x', p.settings.proxy).catch(notify)}
                    >
                      2x 画质超清
                    </Button>
                    <Button
                      className="secondary small grow"
                      disabled={busy || visionBusy}
                      title="光流运动补偿生成 60fps 2x 丝滑慢动作"
                      onClick={() =>
                        void window.lumia.interpolateAsset(item.assetId, '2x', p.settings.proxy).catch(notify)
                      }
                    >
                      光流 2x 慢放
                    </Button>
                  </div>
                </div>
              </details>
            )}
          </section>
        </>
      )}
      {(item.kind === 'video' || item.kind === 'audio') && (
        <section>
          <details open={Boolean((item.speed && item.speed !== 1) || item.reversed || item.speedCurve)}>
            <summary className="cursor-pointer font-medium">变速与倒放</summary>
            <div className="flex flex-col gap-2 mt-2">
              <Control
                label="倍速"
                min={0.25}
                max={4}
                step={0.05}
                unit="x"
                commitOnRelease
                value={item.speed ?? 1}
                onChange={(n) => {
                  try {
                    commit('调整速度', setClipSpeed(p, item, n, item.reversed))
                  } catch (error) {
                    notify(error)
                  }
                }}
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex gap-1">
                  {[0.5, 1, 1.5, 2].map((s) => (
                    <Button
                      key={s}
                      className="small"
                      aria-pressed={(item.speed ?? 1) === s}
                      onClick={() => {
                        try {
                          commit('调整速度', setClipSpeed(p, item, s, item.reversed))
                        } catch (error) {
                          notify(error)
                        }
                      }}
                    >
                      {s}x
                    </Button>
                  ))}
                </div>
                <label className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={!!item.reversed}
                    onChange={(event) => {
                      try {
                        const reversed = event.target.checked
                        const next = { ...item, reversed }
                        commit('倒放', [replace(next), ...followMedia(p, item, [next])])
                      }
                      catch (error) { notify(error) }
                    }}
                  />
                  倒放
                </label>
              </div>
              <div className="flex items-center justify-between gap-1 text-xs pt-1 border-t border-[var(--slate-4)]">
                <span>滑移入出点 (Alt+拖)</span>
                <div className="flex gap-1">
                  <Button
                    className="small"
                    onClick={() => {
                      try {
                        const ops = slipEdit(p, item, -Math.round(0.2 * SECOND))
                        if (ops.length) commit('滑移 -0.2s', ops)
                      } catch (e) { notify(e) }
                    }}
                  >
                    −0.2s
                  </Button>
                  <Button
                    className="small"
                    onClick={() => {
                      try {
                        const ops = slipEdit(p, item, Math.round(0.2 * SECOND))
                        if (ops.length) commit('滑移 +0.2s', ops)
                      } catch (e) { notify(e) }
                    }}
                  >
                    +0.2s
                  </Button>
                </div>
              </div>
              <details open={!!item.speedCurve}>
                <summary>曲线变速</summary>
                <div className="flex gap-1 mt-2">
                  <Button onClick={() => setCurve([1, 2, 0.5, 1])}>快慢交替</Button>
                  <Button onClick={() => setCurve([0.5, 1, 2, 3])}>渐快</Button>
                  <Button onClick={() => setCurve([2, 1, 0.5, 0.25])}>渐慢</Button>
                </div>
                <CurveGraph values={curve} minimum={0.1} maximum={8} onChange={setCurve} />
                {curve.map((speed, index) => <Control key={index} label={'速度点 ' + (index + 1)}
                  value={speed} min={0.1} max={8} unit="x" step={0.05}
                  onChange={(value) => setCurve((values) => values.map((old, key) => key === index ? value : old))} />)}
                <div className="flex gap-1">
                  <Button disabled={curve.length >= 12} onClick={() => setCurve([...curve, 1])}>加点</Button>
                  <Button disabled={curve.length <= 2} onClick={() => setCurve(curve.slice(0, -1))}>减点</Button>
                  <Button className="primary" onClick={() => {
                    try { commit('连续曲线变速', speedRamp(p, item, curve), [item.id]) }
                    catch (error) { notify(error) }
                  }}>应用连续曲线</Button>
                </div>
                <Button className="secondary" onClick={() => {
                  try {
                    const changes = speedRamp(p, item, curve, true)
                    commit('曲线变速', changes, [item.id, ...changes.flatMap((op) => op.type === 'insert' ? [op.clip.id] : [])])
                  } catch (error) { notify(error) }
                }}>应用为可编辑分段</Button>
              </details>
            </div>
          </details>
        </section>
      )}
      {asset?.hasAudio && (item.kind === 'video' || item.kind === 'audio') && (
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
          <Control
            label="淡入"
            min={0}
            max={5}
            step={0.1}
            unit="s"
            value={(item.audioFade?.fadeIn ?? 0) / SECOND}
            onChange={(s, g) =>
              update(
                { ...item, audioFade: { fadeIn: Math.round(s * SECOND), fadeOut: item.audioFade?.fadeOut ?? 0 } },
                g ? item.id + ':' + g : undefined,
              )
            }
          />
          <Control
            label="淡出"
            min={0}
            max={5}
            step={0.1}
            unit="s"
            value={(item.audioFade?.fadeOut ?? 0) / SECOND}
            onChange={(s, g) =>
              update(
                { ...item, audioFade: { fadeIn: item.audioFade?.fadeIn ?? 0, fadeOut: Math.round(s * SECOND) } },
                g ? item.id + ':' + g : undefined,
              )
            }
          />
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={!!item.audioFx?.denoise}
              onChange={(e) =>
                update({
                  ...item,
                  audioFx: { ...item.audioFx, denoise: e.target.checked, denoiseStrength: item.audioFx?.denoiseStrength ?? 0.6 },
                })
              }
            />
            音频智能降噪 (FFT 去底噪)
          </label>
          {item.audioFx?.denoise && (
            <Control
              label="降噪度"
              min={10}
              max={100}
              unit="%"
              value={(item.audioFx.denoiseStrength ?? 0.6) * 100}
              onChange={(n, g) =>
                update(
                  { ...item, audioFx: { ...item.audioFx, denoiseStrength: n / 100 } },
                  g ? item.id + ':' + g : undefined,
                )
              }
            />
          )}
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={!!item.audioFx?.loudnorm}
              onChange={(e) => update({ ...item, audioFx: { ...item.audioFx, loudnorm: e.target.checked } })}
            />
            响度统一 (EBU R128 -16 LUFS)
          </label>
          <select
            aria-label="声道填充"
            value={item.audioFx?.channelFill ?? 'stereo'}
            onChange={(e) =>
              update({ ...item, audioFx: { ...item.audioFx, channelFill: e.target.value as ChannelFill } })
            }
          >
            {channelFill.options.map((ch) => (
              <option key={ch} value={ch}>
                声道：{channelLabels[ch]}
              </option>
            ))}
          </select>
          <select
            aria-label="趣味变声与人声增强"
            value={item.audioFx?.voice ?? 'none'}
            onChange={(e) =>
              update({ ...item, audioFx: { ...item.audioFx, voice: e.target.value as VoicePreset } })
            }
          >
            {voicePreset.options.map((vp) => (
              <option key={vp} value={vp}>
                声音效果：{voiceLabels[vp]}
              </option>
            ))}
          </select>
          <details className="pt-1 border-t border-[var(--slate-5)]">
            <summary className="cursor-pointer text-xs font-medium">3段均衡器 (EQ) / 压缩器 / 限制器 / 音量关键帧</summary>
            <div className="flex flex-col gap-2 mt-2">
              {(() => {
                const eq = item.audioFx?.eq ?? [0, 0, 0]
                const setBand = (idx: 0 | 1 | 2, val: number, g?: string) => {
                  const next: [number, number, number] = [eq[0], eq[1], eq[2]]
                  next[idx] = val
                  const isZero = next.every((v) => Math.abs(v) < 0.1)
                  update({ ...item, audioFx: { ...item.audioFx, eq: isZero ? undefined : next } }, g ? item.id + ':eq' + idx + g : undefined)
                }
                return (
                  <>
                    <Control label="低频 120Hz" min={-15} max={15} step={0.5} unit="dB" value={eq[0]} onChange={(n, g) => setBand(0, n, g)} />
                    <Control label="中频 1kHz" min={-15} max={15} step={0.5} unit="dB" value={eq[1]} onChange={(n, g) => setBand(1, n, g)} />
                    <Control label="高频 6kHz" min={-15} max={15} step={0.5} unit="dB" value={eq[2]} onChange={(n, g) => setBand(2, n, g)} />
                  </>
                )
              })()}
              <Control
                label="压缩比"
                min={1}
                max={12}
                step={0.5}
                unit=":1"
                value={item.audioFx?.compression ?? 1}
                onChange={(n, g) =>
                  update(
                    { ...item, audioFx: { ...item.audioFx, compression: n <= 1.05 ? undefined : n } },
                    g ? item.id + ':comp' + g : undefined,
                  )
                }
              />
              <Control
                label="限制阈值"
                min={-18}
                max={0}
                step={0.5}
                unit="dB"
                value={item.audioFx?.limiter ?? 0}
                onChange={(n, g) =>
                  update(
                    { ...item, audioFx: { ...item.audioFx, limiter: n >= -0.1 ? undefined : n } },
                    g ? item.id + ':lim' + g : undefined,
                  )
                }
              />
              <div className="flex items-center justify-between gap-1 text-xs pt-1 border-t border-[var(--slate-4)]">
                <span>音量关键帧 ({item.volumeKeys?.length ?? 0})</span>
                <div className="flex gap-1">
                  <Button
                    className="small"
                    disabled={state().tick < item.start || state().tick >= item.end}
                    onClick={() => {
                      const localAt = Math.max(0, state().tick - item.start)
                      const nextKeys = [
                        ...(item.volumeKeys ?? []).filter((k) => k.at !== localAt),
                        { at: localAt, value: Math.max(0, Math.min(2, item.transform.volume)) },
                      ].sort((a, b) => a.at - b.at)
                      update({ ...item, volumeKeys: nextKeys })
                      notify(`已添加音量关键帧（共 ${nextKeys.length} 个）`, 'ok')
                    }}
                  >
                    + 记录当前音量
                  </Button>
                  {!!item.volumeKeys?.length && (
                    <Button className="small" onClick={() => update({ ...item, volumeKeys: undefined })}>
                      清空
                    </Button>
                  )}
                </div>
              </div>
            </div>
          </details>
          <div className="flex flex-wrap gap-1 pt-1">
            <Button
              className="secondary small grow"
              title="根据人声逐字稿或主轨波形自动在 BGM 音轨上添加平滑音量闪避关键帧"
              onClick={() => {
                try {
                  const prop = autoDuckBgm(state().project)
                  if (commit(prop.summary, prop.operations)) notify(prop.summary, 'ok')
                } catch (err) {
                  notify(err)
                }
              }}
            >
              自动压低背景音
            </Button>
            <Button
              className="secondary small grow"
              title="根据音乐节拍自动切分主轨画面"
              onClick={() => {
                try {
                  const prop = autoCutToBeats(state().project)
                  if (commit(prop.summary, prop.operations)) notify(prop.summary, 'ok')
                } catch (err) {
                  notify(err)
                }
              }}
            >
              自动踩点切镜
            </Button>
            <Button
              className="secondary small grow"
              title="根据转场、推近关键帧与花字自动匹配内置 CC0 音效"
              onClick={() => {
                try {
                  const prop = autoMatchSfx(state().project)
                  void applyProposalWithMedia(prop).catch(notify)
                } catch (err) {
                  notify(err)
                }
              }}
            >
              自动匹配音效
            </Button>
          </div>
          {asset?.waveform && (
            <Button
              className="secondary small"
              onClick={() => {
                try {
                  const marks = detectBeatBookmarks(p, item, asset)
                  commit(
                    '自动打节拍卡点',
                    marks.map((bm) => ({ type: 'bookmark', bookmark: bm })),
                  )
                  notify(`已自动标记 ${marks.length} 个节拍卡点（时间线拖拽自动吸附）`, 'ok')
                } catch (err) {
                  notify(err)
                }
              }}
            >
              <Sparkles size={14} />
              自动打节拍卡点
            </Button>
          )}
          {item.kind === 'video' && (
            <Button
              className="secondary small"
              onClick={async () => {
                const res = await studio({ action: 'useSound', assetId: asset.id })
                if (res?.media) {
                  update({ ...item, transform: { ...item.transform, volume: 0 } })
                  addMedia(res.media)
                  notify('已分离音频')
                }
              }}
            >
              <Music2 size={14} />
              分离音频到音轨
            </Button>
          )}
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
