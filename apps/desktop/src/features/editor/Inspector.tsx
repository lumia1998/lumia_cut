import { useState } from 'react'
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
  bubbleCatalog,
  bubbleTemplate,
  channelFill,
  defaultTail,
  filterCatalog,
  presetFilter,
  filterPreset,
  initialTransform,
  isSubtitle,
  isGpuTransition,
  keywordStyle,
  lanes,
  maskShape,
  mouthRate,
  presenterExpression,
  presenterStyle,
  SECOND,
  timecode,
  transitionCatalog,
  transitionType,
  voicePreset,
  wordModes,
  wordMode,
  type BlendMode,
  type ChannelFill,
  type Clip,
  type ClipMask,
  type FilterPreset,
  type MaskKey,
  type MaskShape,
  type PictureClip,
  type PresenterExpression,
  type TextBubble,
  type TextClip,
  type TransitionType,
  type VoicePreset,
} from '@lumia/core-schema'
import {
  autoCutToBeats,
  autoDuckBgm,
  autoMatchSfx,
  copyCaptionStyle,
  createBeatScene,
  bubbleStyle,
  buildProportionalKaraokeWords,
  detachSound,
  detectBeatBookmarks,
  editText,
  followMedia,
  frameScale,
  insert,
  maskKeyAt,
  pictureLayout,
  replace,
  resolveMaskAt,
  setClipSpeed,
  slipEdit,
  speedRamp,
  transformAt,
  updateTransform,
  volumeFactorAt,
} from '@lumia/editor-core'
import { FxProperties, PortraitControls, BatchControls } from './VisualTools'
import { Keyframes } from './Keyframes'
import { CurveGraph } from './CurveGraph'
import { Button, Tool } from '../../components/ui'
import {
  commit,
  copyClipAttributes,
  freezeFrame,
  isBusy,
  notify,
  openPasteDialog,
  pasteClipAttributes,
  saveNow,
  seek,
  set,
  splitScenes,
  state,
  update,
  useEditor,
} from './state'
import { fontCatalog, fontFamily, swatches, renderGraphic } from './graphics'
import { presets } from './Effects'
import { applyProposalWithMedia, useAI } from './assistantState'
import { studio } from '../style-skills/client'

export const titles = { effect: '画面特效', text: '文字', video: '视频', image: '图片', audio: '音频', shape: '图形' }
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
import { Control } from './Control'

const maskControls = [
  ['centerX', '横向位置', 0, 100, 50],
  ['centerY', '纵向位置', 0, 100, 50],
  ['aspect', '蒙版宽度', 10, 300, 100],
  ['angle', '蒙版角度', -180, 180, 0],
  ['radius', '范围', 5, 100, 85],
  ['feather', '羽化', 0, 50, 6],
] as const

function MaskControls({ item, mask, tick, locked }: {
  item: PictureClip
  mask: ClipMask
  tick: number
  locked: boolean
}) {
  const local = tick - item.start
  const keys = mask.keys ?? []
  const current = maskKeyAt(mask, local)
  const keyed = keys.some((k) => k.at === local)
  const previous = keys.findLast((k) => k.at < local)
  const next = keys.find((k) => k.at > local && k.at < item.end - item.start)
  const full = keys.length >= 64 && !keyed
  const blocked = locked || tick < item.start || tick >= item.end || full
  const save = (value: ClipMask, group?: string) =>
    update({ ...item, mask: value }, group ? item.id + ':' + group : undefined)
  const put = (key: MaskKey, group?: string) => {
    if (blocked) return
    const ordered = [...keys.filter((k) => k.at !== local), key].sort((a, b) => a.at - b.at)
    save({ ...mask, keys: ordered }, group)
  }
  const clear = () => save({ ...resolveMaskAt(mask, local)!, keys: undefined })
  return <>
    {maskControls.map(([field, label, min, max, defaultValue]) => {
      const factor = field === 'angle' ? 1 : 100
      return <Control key={field} label={label} value={current[field] * factor}
        min={min} max={max} defaultValue={defaultValue} disabled={keys.length ? blocked : locked}
        unit={field === 'angle' ? '°' : '%'} onChange={(number, group) => {
          const value = number / factor
          if (keys.length) put({ ...current, [field]: value }, group)
          else save({ ...mask, [field]: value }, group)
        }} />
    })}
    <div className="flex items-center flex-wrap gap-1 pt-1 border-t border-[var(--slate-4)] text-xs">
      <span className="grow">蒙版关键帧 ({keys.length})</span>
      <Button className="small" aria-label="上一蒙版关键帧" disabled={!previous}
        onClick={() => previous && seek(item.start + previous.at)}>‹</Button>
      {keyed ? <Button className="small" disabled={blocked} onClick={() => {
        if (keys.length === 1) clear()
        else save({ ...mask, keys: keys.filter((k) => k.at !== local) })
      }}>删点</Button> :
        <Button className="small" disabled={blocked} onClick={() => put(current)}>+ 打点</Button>}
      <Button className="small" aria-label="下一蒙版关键帧" disabled={!next}
        onClick={() => next && seek(item.start + next.at)}>›</Button>
      {!!keys.length && <Button className="small" disabled={locked} onClick={clear}>清空</Button>}
    </div>
    {full && <span className="text-xs">已达 64 个关键帧，请先选择已有帧修改或删点。</span>}
  </>
}

function VolumeControls({ item, tick, locked }: {
  item: Extract<Clip, { kind: 'video' | 'audio' }>
  tick: number
  locked: boolean
}) {
  const local = tick - item.start
  const keys = item.volumeKeys ?? []
  const value = volumeFactorAt(keys, local)
  const keyed = keys.some((k) => k.at === local)
  const previous = keys.findLast((k) => k.at < local && k.at < item.end - item.start)
  const next = keys.find((k) => k.at > local && k.at < item.end - item.start)
  const full = keys.length >= 512 && !keyed
  const blocked = locked || tick < item.start || tick >= item.end || full
  const put = (gain: number, group?: string) => {
    if (blocked || (keyed && gain === value)) return
    const volumeKeys = [...keys.filter((key) => key.at !== local), { at: local, value: gain }]
      .sort((a, b) => a.at - b.at)
    update({ ...item, volumeKeys }, group ? item.id + ':' + group : undefined)
  }
  return <>
    <Control label="关键帧增益" value={value * 100} min={0} max={200} unit="%" defaultValue={100}
      disabled={blocked} onChange={(n, group) => put(n / 100, group)} />
    <div className="flex items-center flex-wrap gap-1 pt-1 border-t border-[var(--slate-4)] text-xs">
      <span className="grow">音量关键帧 ({keys.length})</span>
      <Button className="small" aria-label="上一音量关键帧" disabled={!previous}
        onClick={() => previous && seek(item.start + previous.at)}>‹</Button>
      {keyed ? <Button className="small" aria-label="删除音量关键帧" disabled={blocked}
        onClick={() => update({ ...item, volumeKeys: keys.length === 1 ? undefined : keys.filter((k) => k.at !== local) })}>
        删点
      </Button> : <Button className="small" aria-label="添加音量关键帧" disabled={blocked}
        onClick={() => put(value)}>+ 打点</Button>}
      <Button className="small" aria-label="下一音量关键帧" disabled={!next}
        onClick={() => next && seek(item.start + next.at)}>›</Button>
      {!!keys.length && <Button className="small" aria-label="清空音量关键帧" disabled={locked}
        onClick={() => update({ ...item, volumeKeys: undefined })}>清空</Button>}
    </div>
    {full && <span className="text-xs">已达 512 个关键帧，请先选择已有帧修改或删点。</span>}
  </>
}

function KeywordOptions({ item }: { item: TextClip }) {
  const [draft, setDraft] = useState<string>()
  const color = item.keywords?.color ?? '#ff6348'
  const saved = item.keywords?.terms.join('，') ?? ''
  return (
    <div className="bubble-options">
      <span>关键词</span>
      <input
        type="text"
        className="flex-1"
        aria-label="高亮关键词"
        placeholder="多个词用逗号分隔"
        value={draft ?? saved}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur()
        }}
        onBlur={(e) => {
          setDraft(undefined)
          if (e.target.value === saved) return
          const terms = [...new Set(e.target.value.split(/[,，、]/).map((term) => term.trim()).filter(Boolean))]
          if (!terms.length) return update({ ...item, keywords: undefined })
          const parsed = keywordStyle.safeParse({ terms, color })
          if (!parsed.success) return notify('支持 40 个关键词，每个词最多 80 字')
          update({ ...item, keywords: parsed.data })
        }}
      />
      <input
        aria-label="关键词颜色"
        type="color"
        disabled={!item.keywords}
        value={color.slice(0, 7)}
        onChange={(e) => {
          if (item.keywords) update({ ...item, keywords: { ...item.keywords, color: e.target.value } })
        }}
      />
    </div>
  )
}

function BubbleOptions({ item }: { item: TextClip }) {
  const assets = useEditor((s) => s.project.assets)
  const imageId = item.bubble?.template === 'image' ? item.bubble.assetId : undefined
  const bubble = item.bubble?.template === 'image' ? undefined : item.bubble
  const preset = bubble && bubbleCatalog[bubble.template]
  function customize(patch: Partial<TextBubble>) {
    if (bubble) update({ ...item, bubble: { ...bubble, ...patch } })
  }
  return (
    <>
      <div className="bubble-options">
        <span>气泡</span>
        <select
          aria-label="气泡样式"
          value={imageId ? 'image:' + imageId : bubble?.template ?? ''}
          onChange={(e) => {
            if (!e.target.value) return update({ ...item, bubble: undefined })
            if (e.target.value.startsWith('image:')) {
              const assetId = e.target.value.slice(6)
              return update({ ...item, ...bubbleStyle({ template: 'image', assetId }) })
            }
            const template = bubbleTemplate.parse(e.target.value)
            update({ ...item, ...bubbleStyle({ template }) })
          }}
        >
          <option value="">无气泡</option>
          {bubbleTemplate.options.map((id) => <option key={id} value={id}>{bubbleCatalog[id].label}</option>)}
          {assets.some((a) => a.kind === 'image') && (
            <optgroup label="用素材图片做气泡">
              {assets.filter((a) => a.kind === 'image').map((a) => (
                <option key={a.id} value={'image:' + a.id}>{a.name}</option>
              ))}
            </optgroup>
          )}
        </select>
        {bubble && (
          <select
            aria-label="气泡尾巴"
            value={bubble.tail ?? defaultTail(bubble.template)}
            onChange={(e) => customize({ tail: e.target.value as TextBubble['tail'] })}
          >
            <option value="left">左尾巴</option>
            <option value="right">右尾巴</option>
            <option value="none">无尾巴</option>
          </select>
        )}
      </div>
      <div className="bubble-options">
        {bubble && preset && (
          <>
            <label>底色<input aria-label="气泡底色" type="color" value={(bubble.fill ?? preset.fill).slice(0, 7)}
              onChange={(e) => customize({ fill: e.target.value })} /></label>
            <label>点缀<input aria-label="气泡点缀色" type="color" value={(bubble.accent ?? preset.accent).slice(0, 7)}
              onChange={(e) => customize({ accent: e.target.value })} /></label>
          </>
        )}
        <label>
          <input type="checkbox" checked={!!item.gradientColor}
            onChange={(e) => update({ ...item, gradientColor: e.target.checked ? '#ff8a42' : undefined })} />
          文字渐变
        </label>
        {item.gradientColor && (
          <input type="color" aria-label="渐变结束色" value={item.gradientColor.slice(0, 7)}
            onChange={(e) => update({ ...item, gradientColor: e.target.value })} />
        )}
      </div>
    </>
  )
}

function Properties({ item }: { item: Exclude<Clip, { kind: 'effect' }> }) {
  const p = useEditor((s) => s.project)
  const locked = Boolean(lanes(p.tracks).find((lane) => lane.id === item.trackId)?.locked)
  const asset = 'assetId' in item ? p.assets.find((a) => a.id === item.assetId) : undefined
  const currentTick = useEditor((s) => s.tick)
  const at = item.keyframes?.length ? currentTick : item.start
  const keyOutOfRange = locked || (!!item.keyframes?.length && (at < item.start || at >= item.end))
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
  const [speaking, setSpeaking] = useState(false)
  const [visionBusy, setVisionBusy] = useState(false)
  const [stabLevel, setStabLevel] = useState<'low' | 'medium' | 'high'>('medium')
  const [hslChannel, setHslChannel] = useState<'all' | 'red' | 'yellow' | 'green' | 'cyan' | 'blue' | 'magenta'>('all')
  const [curveChannel, setCurveChannel] = useState<'master' | 'red' | 'green' | 'blue'>('master')
  const [trackTargetId, setTrackTargetId] = useState<string>('')
  const [curve, setCurve] = useState(() => 'speedCurve' in item && item.speedCurve ? item.speedCurve.speeds : [1, 2, 0.5, 1])
  async function alpha(format: 'mov' | 'png') {
    if (item.kind !== 'text') return
    const tick = state().tick
    if (format === 'png' && (tick < item.start || tick >= item.end))
      return notify('请将播放头移到文字片段内')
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
  const framePicture = (mode: 'fit' | 'fill') => {
    if (keyOutOfRange || !asset?.width || !asset.height) return
    const picture = pictureLayout({ width: asset.width, height: asset.height }, p.canvas, cropVal)
    const requested = frameScale(picture, p.canvas, t.rotation, mode)
    const scale = Math.max(0.05, Math.min(4, requested))
    update(updateTransform(item, at, { ...t, x: 0, y: 0, scale }))
    if (scale !== requested) notify('已达到缩放范围限制，当前画面无法完全' + (mode === 'fill' ? '填满' : '适配') + '画布')
  }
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
          <h3 className="truncate">{item.kind === 'shape' && item.presenter ? '数字人角色' : (asset?.name ?? titles[item.kind])}</h3>
          <span className="time">{timecode(item.end - item.start, p.fps)}</span>
        </div>
        {locked && <p className="text-xs text-[var(--amber-11)]">所在轨道已锁定，解锁后可编辑属性。</p>}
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
              </>
            )}
            <textarea
              aria-label="文字内容"
              value={editing ?? item.text}
              onChange={(e) => edit(e.target.value)}
              maxLength={500}
              onBlur={(e) => {
                if (e.target.value !== item.text) update(editText(item, e.target.value))
                edit(undefined)
              }}
            />
            <BubbleOptions item={item} />
            <KeywordOptions item={item} />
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
              label="字间距"
              min={-4}
              max={40}
              defaultValue={0}
              unit="px"
              value={item.letterSpacing ?? 0}
              commitOnRelease={!!item.effect}
              onChange={(letterSpacing, group) => update({ ...item, letterSpacing }, group)}
            />
            <Control
              label="行高"
              min={80}
              max={250}
              defaultValue={125}
              unit="%"
              value={(item.lineHeight ?? 1.25) * 100}
              commitOnRelease={!!item.effect}
              onChange={(value, group) => update({ ...item, lineHeight: value / 100 }, group)}
            />
            <Control
              label="描边"
              value={item.strokeWidth ?? 0}
              min={0}
              max={20}
              defaultValue={0}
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
              defaultValue={0}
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
              {!item.bubble && (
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
              )}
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
                      : buildProportionalKaraokeWords(item.text, item.end - item.start, item.in)
                    update({
                      ...item,
                      karaoke: enabled
                        ? { ...item.karaoke, enabled: true, highlightColor: item.karaoke?.highlightColor ?? '#FFE600', words }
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
                    value={item.karaoke.highlightColor.slice(0, 7)}
                    onChange={(e) =>
                      update({ ...item, karaoke: { ...item.karaoke!, highlightColor: e.target.value } })
                    }
                  />
                </label>
              )}
            </div>
            {item.karaoke?.enabled && (
              <select aria-label="逐字动画" value={item.karaoke.mode ?? 'classic'}
                onChange={(e) => update({ ...item, karaoke: { ...item.karaoke!, mode: wordMode.parse(e.target.value) } })}>
                {wordMode.options.map((mode) => <option key={mode} value={mode}>{wordModes[mode]}</option>)}
              </select>
            )}
            <Button
              className="secondary small"
              disabled={busy || speaking || !item.text.trim()}
              onClick={async () => {
                setSpeaking(true)
                try {
                  const asset = await window.lumia.synthesizeSpeech(
                    item.text.trim(),
                    { provider: 'local', speed: 1 },
                    p.settings.proxy,
                  )
                  if (state().project !== p) throw Error('工程已变化，配音文件已保存在原工程')
                  const ops = [{ type: 'addAsset' as const, asset }, ...insert(p, asset, item.start)]
                  if (commit('文本朗读配音', ops)) notify('已为当前文字生成朗读配音', 'ok')
                } catch (err) {
                  notify(err)
                } finally {
                  setSpeaking(false)
                }
              }}
            >
              <Music2 size={14} />
              一键文本朗读 (TTS)
            </Button>
            <div className="flex gap-2">
              <Button className="secondary grow" disabled={busy || saving} onClick={() => alpha('png')}
                title="导出播放头所在帧">透明 PNG</Button>
              <Button className="secondary grow" disabled={busy || saving} onClick={() => alpha('mov')}
                title="导出 ProRes 4444 透明文字图层">透明 MOV</Button>
            </div>
            {p.tracks.overlay.some((lane) => lane.id === item.trackId && lane.clips.length > 1) && (
              <Button
                className="secondary small"
                onClick={() => {
                  const ops = copyCaptionStyle(p, item, true)
                  if (commit('套用本轨文字样式', ops)) notify('已将样式应用到本轨文字', 'ok')
                }}
              >
                应用样式到本轨文字
              </Button>
            )}
            {isSubtitle(item) && (
              <Button
                className="secondary small"
                onClick={() => {
                  const ops = copyCaptionStyle(p, item, false)
                  if (!ops.length) return notify('当前场景只有这一条字幕', 'ok')
                  if (commit('批量更新字幕样式', ops)) notify('已批量更新字幕样式')
                }}
              >
                应用样式到全部字幕
              </Button>
            )}
          </>
        )}
        {item.kind === 'shape' && item.presenter && (
          <div className="flex flex-col gap-2">
            <div className="flex gap-2">
              <select
                aria-label="数字人角色"
                className="grow"
                value={item.presenter.style}
                onChange={(e) =>
                  update({ ...item, presenter: { ...item.presenter!, style: presenterStyle.parse(e.target.value) } })
                }
              >
                <option value="host">原创二维 · 时尚主播</option>
                <option value="cat">原创二维 · 萌系猫咪</option>
                <option value="robot">原创二维 · 赛博小智</option>
              </select>
              <select
                aria-label="数字人表情"
                value={item.presenter.expression ?? 'neutral'}
                onChange={(e) =>
                  update({
                    ...item,
                    presenter: { ...item.presenter!, expression: presenterExpression.parse(e.target.value) as PresenterExpression },
                  })
                }
              >
                <option value="neutral">自然微笑</option>
                <option value="happy">开心欢笑</option>
                <option value="surprised">惊讶张目</option>
                <option value="serious">专注认真</option>
                <option value="wink">俏皮眨眼</option>
              </select>
            </div>
            <select
              aria-label="自定义角色透明底图"
              value={item.presenter.customAssetId ?? ''}
              onChange={(e) =>
                update({
                  ...item,
                  presenter: { ...item.presenter!, customAssetId: e.target.value || undefined },
                })
              }
            >
              <option value="">使用内置二维角色</option>
              {p.assets
                .filter((a) => a.kind === 'image')
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    自定义角色：{a.name}
                  </option>
                ))}
            </select>
            {(() => {
              const localTick = Math.max(0, Math.min(item.out - 1, item.in + Math.max(0, currentTick - item.start)))
              const frameIdx = Math.min(item.presenter.mouths.length - 1, Math.floor((localTick * mouthRate) / SECOND))
              const curMouth = Number(item.presenter.mouths[frameIdx] ?? '0')
              const setMouthRange = (mouth: number) => {
                const chars = item.presenter!.mouths.split('')
                const radius = 2
                for (let i = Math.max(0, frameIdx - radius); i <= Math.min(chars.length - 1, frameIdx + radius); i++) {
                  chars[i] = String(mouth)
                }
                update({ ...item, presenter: { ...item.presenter!, mouths: chars.join('') } })
              }
              return (
                <div className="flex flex-col gap-1 pt-1 border-t border-[var(--slate-4)]">
                  <span className="text-xs text-[var(--muted)]">
                    口型手动修正（当前第 {frameIdx + 1} 格 · 状态 {curMouth}）
                  </span>
                  <div className="flex gap-1" role="group" aria-label="手动修正口型">
                    {(['闭嘴', '微张', '中开', '大张', '圆唇'] as const).map((label, m) => (
                      <Button
                        key={m}
                        className="small grow"
                        aria-pressed={curMouth === m}
                        onClick={() => setMouthRange(m)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
              )
            })()}
          </div>
        )}
        {item.kind === 'shape' && !item.presenter && (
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
        {(item.kind === 'text' || (item.kind === 'shape' && !item.presenter)) && (
          <Colors value={item.color} onChange={(color) => update({ ...item, color, hexColor: undefined })} />
        )}
      </section>
      {(item.kind === 'video' || item.kind === 'image') && <PortraitControls clip={item} />}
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
            {locked ? <p>轨道已锁定</p> : keyOutOfRange && <p>请将播放头移到片段范围内编辑关键帧</p>}
            {(item.kind === 'video' || item.kind === 'image') && (
              <div className="flex flex-wrap gap-2">
                <Button className="small" disabled={keyOutOfRange || !asset?.width || !asset.height}
                  onClick={() => framePicture('fit')}>适配画布</Button>
                <Button className="small" disabled={keyOutOfRange || !asset?.width || !asset.height}
                  onClick={() => framePicture('fill')}>填满画布</Button>
              </div>
            )}
            <Control
              label="缩放"
              min={5}
              max={400}
              defaultValue={100}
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
              defaultValue={0}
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
              defaultValue={0}
              value={t.y * 100}
              unit="%"
              disabled={keyOutOfRange}
              onChange={(n, group) => transform('y', n / 100, group)}
            />
            <Control
              label="旋转"
              min={-180}
              max={180}
              defaultValue={0}
              value={t.rotation}
              unit="°"
              disabled={keyOutOfRange}
              onChange={(n, group) => transform('rotation', n, group)}
            />
            <Control
              label="不透明度"
              min={0}
              max={100}
              defaultValue={100}
              value={t.opacity * 100}
              unit="%"
              disabled={keyOutOfRange}
              onChange={(n, group) => transform('opacity', n / 100, group)}
            />
            <div className="flex flex-wrap gap-1 pt-1">
              <Button
                className="small"
                aria-pressed={!!item.flipH}
                disabled={locked}
                title="水平镜像翻转"
                onClick={() => update({ ...item, flipH: !item.flipH })}
              >
                <FlipHorizontal2 size={13} />
                镜像
              </Button>
              <Button
                className="small"
                aria-pressed={!!item.flipV}
                disabled={locked}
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
                disabled={!hasCopied || locked}
                title="粘贴已复制的全部样式属性"
                onClick={() => pasteClipAttributes(item)}
              >
                <ClipboardPaste size={13} />
                粘贴属性
              </Button>
              {hasCopied && !locked && (
                <Button
                  className="small"
                  title="选择仅粘贴变换、调色、特效、音频或关键帧"
                  onClick={() => openPasteDialog([item])}
                >
                  选择性粘贴…
                </Button>
              )}
              {item.kind === 'video' && (
                <>
                  <Button
                    className="small"
                    disabled={busy}
                    title="提取播放头当前帧作为定格画面加入时间线"
                    onClick={() => void freezeFrame(item)}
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
                        await splitScenes(item)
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
                    {transitionType.options.filter((k) => item.kind === 'video' || item.kind === 'image' || !isGpuTransition(k)).map((k) => (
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
                    {transitionType.options.filter((k) => item.kind === 'video' || item.kind === 'image' || !isGpuTransition(k)).map((k) => (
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
                  defaultValue={0}
                  value={filterVal.brightness * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ brightness: n / 100 }, g)}
                />
                <Control
                  label="对比度"
                  min={40}
                  max={200}
                  defaultValue={100}
                  value={filterVal.contrast * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ contrast: n / 100 }, g)}
                />
                <Control
                  label="饱和度"
                  min={0}
                  max={200}
                  defaultValue={100}
                  value={filterVal.saturation * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ saturation: n / 100 }, g)}
                />
                <Control
                  label="色温"
                  min={-50}
                  max={50}
                  defaultValue={0}
                  value={filterVal.temperature * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ temperature: n / 100 }, g)}
                />
                <Control
                  label="暗角"
                  min={0}
                  max={100}
                  defaultValue={0}
                  value={filterVal.vignette * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ vignette: n / 100 }, g)}
                />
                <Control
                  label="高光"
                  min={-50}
                  max={50}
                  defaultValue={0}
                  value={(filterVal.highlights ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ highlights: n / 100 }, g)}
                />
                <Control
                  label="阴影"
                  min={-50}
                  max={50}
                  defaultValue={0}
                  value={(filterVal.shadows ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ shadows: n / 100 }, g)}
                />
                <Control
                  label="色调"
                  min={-50}
                  max={50}
                  defaultValue={0}
                  value={(filterVal.tint ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ tint: n / 100 }, g)}
                />
                <Control
                  label="锐化"
                  min={0}
                  max={100}
                  defaultValue={0}
                  value={(filterVal.sharpen ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ sharpen: n / 100 }, g)}
                />
                <Control
                  label="褪色"
                  min={0}
                  max={100}
                  defaultValue={0}
                  value={(filterVal.fade ?? 0) * 100}
                  unit="%"
                  onChange={(n, g) => updateFilter({ fade: n / 100 }, g)}
                />
                <Control
                  label="颗粒"
                  min={0}
                  max={100}
                  defaultValue={0}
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
                  disabled={locked}
                  defaultValue={0}
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.top * 100}
                  onChange={(n, g) => updateCrop({ top: n / 100 }, g)}
                />
                <Control
                  label="下裁"
                  disabled={locked}
                  defaultValue={0}
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.bottom * 100}
                  onChange={(n, g) => updateCrop({ bottom: n / 100 }, g)}
                />
                <Control
                  label="左裁"
                  disabled={locked}
                  defaultValue={0}
                  min={0}
                  max={45}
                  unit="%"
                  value={cropVal.left * 100}
                  onChange={(n, g) => updateCrop({ left: n / 100 }, g)}
                />
                <Control
                  label="右裁"
                  disabled={locked}
                  defaultValue={0}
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
                    disabled={locked}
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
                      {item.mask.shape !== 'pen' &&
                        <MaskControls item={item} mask={item.mask} tick={currentTick} locked={locked} />}
                      <label className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={!!item.mask.invert}
                          disabled={locked}
                          onChange={(e) => update({ ...item, mask: { ...item.mask!, invert: e.target.checked } })}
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
                      {item.mask.shape === 'pen' && (
                        <fieldset disabled={locked} className="min-w-0 flex flex-col gap-1.5 p-2 rounded border border-[var(--slate-5)] bg-[var(--base)]">
                          <Control label="羽化" value={item.mask.feather * 100} min={0} max={50} unit="%"
                            defaultValue={6} disabled={locked} onChange={(n, g) =>
                              update({ ...item, mask: { ...item.mask!, feather: n / 100 } }, g ? item.id + ':' + g : undefined)} />
                          <span className="text-xs text-[var(--muted)]">钢笔多边形顶点（点击画板加点 / 右键删点）</span>
                          <svg
                            viewBox="0 0 160 100"
                            preserveAspectRatio="none"
                            style={{ width: '100%', height: 100, background: 'var(--slate-2)', borderRadius: 4, cursor: 'crosshair' }}
                            onClick={(e) => {
                              const rect = e.currentTarget.getBoundingClientRect()
                              const x = Math.max(0.02, Math.min(0.98, Number(((e.clientX - rect.left) / rect.width).toFixed(3))))
                              const y = Math.max(0.02, Math.min(0.98, Number(((e.clientY - rect.top) / rect.height).toFixed(3))))
                              if (locked) return
                              const cur = item.mask?.points ?? [[.25, .25], [.75, .25], [.75, .75], [.25, .75]]
                              if (cur.length >= 64) return
                              update({ ...item, mask: { ...item.mask!, points: [...cur, [x, y]] } })
                            }}
                          >
                            {(() => {
                              const pts = item.mask?.points ?? [[.25, .25], [.75, .25], [.75, .75], [.25, .75]]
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
                                        if (locked || pts.length <= 3) return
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
                        </fieldset>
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
                    disabled={busy || visionBusy || locked}
                    title="根据画布比例按镜头跟随主体，横向或纵向取景，替换当前片段的变换关键帧"
                    onClick={async () => {
                      setVisionBusy(true)
                      try {
                        const res = await window.lumia.autoReframe(item.assetId, item.in, item.out, p.canvas)
                        if (state().project !== p) throw Error('分析期间工程已变化，请重新执行智能转比例')
                        if (!res.keyframes.length) throw Error('未能生成转比例轨迹')
                        const mapped = res.keyframes.map((k) => ({
                          ...k, at: item.in + k.at,
                          pose: { ...k.pose, opacity: item.transform.opacity, rotation: item.transform.rotation },
                        }))
                        if (commit('智能转比例', [replace({ ...item, keyframes: mapped })]))
                          notify(`智能转比例完成，已写入 ${mapped.length} 个追踪关键帧`, 'ok')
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
                              if (state().project !== p) throw Error('追踪期间工程已变化，请重新执行目标追踪')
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
                    title={`使用本地 MODNet 和 DirectML 处理完整素材选区（${((item.out - item.in) / SECOND).toFixed(2)} 秒），输出透明 ProRes 4444 · 24 fps · 长边最多 1280 px`}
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
                      title="Lanczos 等比放大、保边降噪和细节锐化，最高 2 倍，横屏上限 3840×2160，竖屏上限 2160×3840"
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
                defaultValue={1}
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
            disabled={locked}
            min={0}
            max={200}
            defaultValue={100}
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
            defaultValue={0}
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
            defaultValue={0}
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
              <VolumeControls item={item} tick={currentTick} locked={locked} />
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
            {item.kind === 'audio' && (
              <Button
                className="secondary small grow"
                title="按选中音乐的节拍书签或波形重新编排主轨视频和图片，原声静音，画面不足时裁短配乐"
                onClick={() => {
                  try {
                    const prop = createBeatScene(state().project, item.id)
                    if (commit(prop.summary, prop.operations, [])) notify(prop.summary, 'ok')
                  } catch (err) {
                    notify(err)
                  }
                }}
              >
                生成卡点场景
              </Button>
            )}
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
              disabled={locked}
              onClick={async () => {
                try {
                  const res = await studio({ action: 'useSound', assetId: asset.id })
                  if (res?.media) {
                    const ops = detachSound(state().project, item, res.media)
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
      ) : selected.length > 1 ? (
        <BatchControls />
      ) : item?.kind === 'effect' ? (
        <FxProperties key={item.id} item={item} />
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
