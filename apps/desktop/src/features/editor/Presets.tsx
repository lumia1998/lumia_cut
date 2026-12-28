import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, Plus, Trash2, Wand2 } from 'lucide-react'
import {
  SECOND,
  allClips,
  bubbleCatalog,
  bubbleTemplate,
  filterCatalog,
  filterPreset,
  initialTransform,
  isAdjustmentLayer,
  isGpuTransition,
  savedTextStyle,
  transitionCatalog,
  transitionType,
  wordModes,
  wordMode,
  type Clip,
  type FilterPreset,
  type SavedTextStyle,
  type TextClip,
  type TransitionType,
  type WordMode,
} from '@lumia/core-schema'
import { bubbleStyle, editableTexts, insert, replace, subtitleStyle, timedCaption, uid, type SubtitleStylePatch } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { commit, notify, state, useEditor } from './state'
import { paint } from './graphics'

type VisualClip = Exclude<Clip, { kind: 'audio' | 'effect' }>

function resolveTargetClips(): VisualClip[] {
  const { project, selected, tick } = state()
  const all = allClips(project.tracks).filter((c): c is VisualClip => c.kind !== 'audio' && c.kind !== 'effect')
  const picked = all.filter((c) => selected.includes(c.id))
  if (picked.length) return picked
  const atTick = project.tracks.main.clips.find((c) => c.kind !== 'audio' && c.kind !== 'effect' && tick >= c.start && tick < c.end)
  if (atTick && atTick.kind !== 'audio' && atTick.kind !== 'effect') return [atTick]
  const firstMain = project.tracks.main.clips.find((c): c is VisualClip => c.kind !== 'audio' && c.kind !== 'effect')
  return firstMain ? [firstMain] : []
}

export function TransitionsPanel() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const [side, setSide] = useState<'in' | 'out' | 'bridge'>('in')
  const [seconds, setSeconds] = useState(0.5)
  const activeClip = allClips(project.tracks).find(
    (c): c is VisualClip => c.kind !== 'audio' && c.kind !== 'effect' && !isAdjustmentLayer(c) && selected.includes(c.id),
  )
  const currentType = activeClip
    ? side !== 'out'
      ? activeClip.transitionIn?.type
      : activeClip.transitionOut?.type
    : undefined

  const applyTransition = (type: TransitionType | null) => {
    const field = side === 'out' ? 'transitionOut' : 'transitionIn'
    const candidates = resolveTargetClips()
    const targets = candidates.filter((clip) => {
      if (isAdjustmentLayer(clip)) return !type && side !== 'bridge' && Boolean(clip[field])
      const picture = clip.kind === 'image' || clip.kind === 'video'
      if (side !== 'bridge') return picture || !isGpuTransition(type ?? undefined)
      const track = [project.tracks.main, ...project.tracks.overlay].find((t) => t.id === clip.trackId)
      return picture && track?.clips.some((c) => c.end === clip.start)
    })
    if (!targets.length && candidates.some(isAdjustmentLayer)) return notify('调节图层仅用于调色，请选择画面片段应用转场')
    if (!targets.length && side === 'bridge') return notify('请选中紧接上一段的画面片段')
    if (!targets.length) return notify('请先在时间线上添加视频或图片片段')
    const tr = type ? { type, durationTicks: Math.round(seconds * SECOND), bridge: side === 'bridge' } : undefined
    const label = { in: '入场', out: '退场', bridge: '片间' }[side]
    const ops = targets.map((c) => replace({ ...c, [field]: tr }))
    if (!commit(type ? `应用${label}转场` : '清除转场', ops)) return
    notify(
      type
        ? `已为 ${targets.length} 个片段应用${label}「${transitionCatalog[type].label}」`
        : '已清除转场',
      'ok',
    )
  }

  return (
    <div className="preset-panel">
      <div className="visual-row">
        <div className="text-family">
          <Button className="small" aria-label="入场转场" aria-pressed={side === 'in'} onClick={() => setSide('in')}>
            入场
          </Button>
          <Button className="small" aria-label="退场转场" aria-pressed={side === 'out'} onClick={() => setSide('out')}>
            退场
          </Button>
          <Button className="small" aria-label="片间转场" aria-pressed={side === 'bridge'} onClick={() => setSide('bridge')}>片间</Button>
        </div>
        <select
          aria-label="转场时长"
          value={seconds}
          onChange={(e) => setSeconds(+e.target.value)}
        >
          {[0.3, 0.5, 0.8, 1.0, 1.5].map((s) => (
            <option key={s} value={s}>
              {s}s
            </option>
          ))}
        </select>
      </div>
      <p className="preset-tip">{side === 'bridge' ? '选中后一段，使用前一段尾帧衔接。' : '点击卡片应用到选中片段或播放头处。'}</p>
      <div className="visual-card-grid">
        <button
          type="button"
          className={'visual-card tr-none' + (!currentType ? ' active' : '')}
          onClick={() => applyTransition(null)}
        >
          <span className="visual-swatch tr-preview none">
            <i>A</i>
            <i>B</i>
          </span>
          <span className="visual-label">无转场</span>
        </button>
        {transitionType.options.map((t) => (
          <button
            type="button"
            key={t}
            aria-label={transitionCatalog[t].label}
            className={'visual-card' + (currentType === t ? ' active' : '')}
            onClick={() => applyTransition(t)}
          >
            <span className={'visual-swatch tr-preview ' + t}>
              <i>A</i>
              <i>B</i>
              {currentType === t && <Check size={13} className="swatch-check" />}
            </span>
            <span className="visual-label">{transitionCatalog[t].label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

const filterPreviewStyle: Record<FilterPreset, string> = {
  none: 'none',
  cinematic: 'contrast(1.16) saturate(0.92) sepia(0.18)',
  vintage: 'brightness(1.03) contrast(0.92) saturate(0.75) sepia(0.32)',
  bw: 'contrast(1.18) saturate(0)',
  vivid: 'brightness(1.04) contrast(1.12) saturate(1.45)',
  warm: 'brightness(1.03) contrast(1.04) saturate(1.15) sepia(0.28)',
  cool: 'contrast(1.06) saturate(0.95) hue-rotate(-18deg)',
  cyber: 'contrast(1.22) saturate(1.4) hue-rotate(-24deg)',
}

export function FiltersPanel() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const activeClip = allClips(project.tracks).find(
    (c): c is VisualClip => c.kind !== 'audio' && c.kind !== 'effect' && selected.includes(c.id),
  )
  const currentPreset: FilterPreset = activeClip?.filter?.preset ?? 'none'

  const applyFilter = (preset: FilterPreset, toAll = false) => {
    const targets = toAll
      ? allClips(project.tracks).filter((c): c is VisualClip => c.kind === 'video' || c.kind === 'image')
      : resolveTargetClips()
    if (!targets.length) return notify('请先在时间线上添加视频或图片片段')
    const base = filterCatalog[preset]
    const nextFilter =
      preset === 'none'
        ? undefined
        : {
            preset,
            brightness: base.brightness,
            contrast: base.contrast,
            saturation: base.saturation,
            temperature: base.temperature,
            vignette: base.vignette,
          }
    if (!commit(
      toAll ? '全片应用滤镜' : '应用滤镜预设',
      targets.map((c) => replace({ ...c, filter: nextFilter })),
    )) return
    notify(`已为 ${targets.length} 个片段应用「${base.label}」滤镜`, 'ok')
  }

  return (
    <div className="preset-panel">
      <div className="preset-bar">
        <span className="preset-tip grow">调色预设</span>
        <Button
          className="small secondary"
          onClick={() => applyFilter(currentPreset, true)}
          title="将当前选中滤镜应用到所有画面片段"
        >
          <Wand2 size={13} />
          应用全片
        </Button>
      </div>
      <div className="visual-card-grid">
        {filterPreset.options.map((preset) => (
          <button
            type="button"
            key={preset}
            className={'visual-card' + (currentPreset === preset ? ' active' : '')}
            onClick={() => applyFilter(preset)}
          >
            <span
              className="visual-swatch filter-preview"
              style={{ filter: filterPreviewStyle[preset] }}
            >
              <span className="filter-sun" />
              <span className="filter-hill" />
              {currentPreset === preset && <Check size={13} className="swatch-check" />}
            </span>
            <span className="visual-label">{filterCatalog[preset].label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

export interface SubtitleStylePreset {
  id: string
  label: string
  sample: string
  fontSize: number
  bold: boolean
  hexColor: string
  gradientColor?: string
  strokeWidth: number
  strokeColor?: string
  shadowBlur: number
  shadowColor?: string
  backgroundColor?: string
  letterSpacing?: number
}

export const subtitleStylePresets: SubtitleStylePreset[] = [
  {
    id: 'sunset',
    label: '落日橘金',
    sample: '今日热榜',
    fontSize: 68,
    bold: true,
    hexColor: '#fff7b2',
    gradientColor: '#ff7738',
    strokeWidth: 5,
    strokeColor: '#481b2f',
    shadowBlur: 6,
    shadowColor: '#ff6b3780',
  },
  {
    id: 'glacier',
    label: '冰川蓝调',
    sample: '灵感上线',
    fontSize: 66,
    bold: true,
    hexColor: '#e5fffc',
    gradientColor: '#56baff',
    strokeWidth: 4,
    strokeColor: '#17348a',
    shadowBlur: 10,
    shadowColor: '#2b6cf9cc',
  },
  {
    id: 'variety-yellow',
    label: '综艺黄字',
    sample: '高能预警',
    fontSize: 64,
    bold: true,
    hexColor: '#FFE600',
    strokeWidth: 4,
    strokeColor: '#000000',
    shadowBlur: 6,
    shadowColor: '#000000cc',
  },
  {
    id: 'hot-red',
    label: '爆款红边',
    sample: '太绝了！',
    fontSize: 68,
    bold: true,
    hexColor: '#FFFFFF',
    strokeWidth: 5,
    strokeColor: '#E11D48',
    shadowBlur: 8,
    shadowColor: '#881337cc',
  },
  {
    id: 'cinema-clean',
    label: '电影字幕',
    sample: '故事开始',
    fontSize: 44,
    bold: false,
    hexColor: '#F8FAFC',
    strokeWidth: 0,
    shadowBlur: 10,
    shadowColor: '#000000ee',
    letterSpacing: 3,
  },
  {
    id: 'capsule-dark',
    label: '黑底胶囊',
    sample: '划重点啦',
    fontSize: 52,
    bold: true,
    hexColor: '#FFFFFF',
    strokeWidth: 0,
    shadowBlur: 0,
    backgroundColor: '#000000cc',
  },
  {
    id: 'mint-tech',
    label: '科技青光',
    sample: 'AI 剪辑',
    fontSize: 60,
    bold: true,
    hexColor: '#5EEAD4',
    strokeWidth: 3,
    strokeColor: '#0F172A',
    shadowBlur: 8,
    shadowColor: '#0D9488bb',
  },
  {
    id: 'neon-violet',
    label: '赛博紫霓',
    sample: '丝滑转场',
    fontSize: 62,
    bold: true,
    hexColor: '#F3E8FF',
    strokeWidth: 4,
    strokeColor: '#7C3AED',
    shadowBlur: 12,
    shadowColor: '#6D28D9cc',
  },
  {
    id: 'vlog-warm',
    label: '暖调 Vlog',
    sample: '今日碎片',
    fontSize: 48,
    bold: true,
    hexColor: '#FDE68A',
    strokeWidth: 0,
    shadowBlur: 4,
    shadowColor: '#000000aa',
    backgroundColor: '#1C1917cc',
    letterSpacing: 2,
  },
  {
    id: 'paper-card',
    label: '极简白卡',
    sample: '干货总结',
    fontSize: 50,
    bold: true,
    hexColor: '#111827',
    strokeWidth: 0,
    shadowBlur: 0,
    backgroundColor: '#FFFFFFee',
  },
]

interface TextPreset {
  id: string
  label: string
  sample: string
  style: SubtitleStylePatch
  missingImage?: boolean
  timing?: { mode: WordMode; highlight: string }
}

const letterDesigns: [string, string, string, string, string, number, number][] = [
  ['蜜桃汽水', '有点甜', '#fff6ef', '#ff859d', '#9b2749', 5, 2],
  ['海盐苏打', '夏日出逃', '#ffffff', '#69eee7', '#106c82', 4, 3],
  ['午夜电台', '晚安世界', '#dab9ff', '#937aff', '#271355', 3, 7],
  ['青柠跳糖', '够新鲜', '#ffffbd', '#b6ff4e', '#327244', 5, 0],
  ['玫瑰金', '浪漫日落', '#fff7d8', '#fe879a', '#883958', 2, 6],
  ['琥珀高光', '终于等到', '#fffee2', '#eda855', '#661713', 6, 1],
  ['银幕光泽', '重启计划', '#ffffff', '#889fba', '#101723', 3, 6],
  ['红黑冲击', '最后一秒', '#ff735b', '#eb143b', '#110915', 7, -2],
  ['奶油可可', '下午三点', '#ffeed5', '#ffc483', '#714733', 4, 3],
  ['天际蓝', '追风日记', '#cbeafe', '#4a90fe', '#112368', 6, 1],
  ['果冻紫', '开心加倍', '#fff4fe', '#e998fd', '#9639a4', 4, 0],
  ['酸性绿', '继续加载', '#ceff24', '#1bf369', '#112316', 3, 3],
]
const designs: SubtitleStylePreset[] = letterDesigns.map(([label, sample, hexColor, gradientColor, strokeColor, strokeWidth, letterSpacing], i) => ({
  id: 'ink-' + i, label, sample, fontSize: 68, bold: true, hexColor, gradientColor,
  strokeColor, strokeWidth, letterSpacing, shadowColor: strokeColor, shadowBlur: 9,
}))
const lowerThirds: SubtitleStylePreset[] = [
  ['纪录片', '山河之间', '#ffffff', '#10111396'],
  ['新闻蓝', '现场报道', '#ffffff', '#0c409c'],
  ['草木绿', '生活片段', '#ebffe4', '#1c5949ec'],
  ['枣红片头', '好戏开场', '#ffdc9b', '#7c1928'],
  ['便签黄', '划重点', '#152331', '#fee758'],
  ['焦点红', '限时速报', '#ffffff', '#ed3347'],
  ['柔雾灰', '街角一刻', '#343740', '#f6f6f6e0'],
  ['晴空蓝', '出发咯', '#17264a', '#beeafa'],
  ['萤火黑', '寻找微光', '#edff91', '#101805ef'],
  ['樱花粉', '周末计划', '#92225a', '#ffdaea'],
].map(([label, sample, hexColor, backgroundColor], i) => ({
  id: 'strip-' + i, label, sample, hexColor, backgroundColor, fontSize: 52,
  bold: i !== 0 && i !== 6, strokeWidth: 0, shadowBlur: 0, letterSpacing: i === 0 ? 7 : 1,
}))
const textPresets: TextPreset[] = [...subtitleStylePresets, ...designs, ...lowerThirds].map(({ id, label, sample, ...style }) => ({
  id, label, sample,
  style: {
    bubble: undefined, gradientColor: undefined, backgroundColor: undefined,
    shadowColor: undefined, strokeColor: undefined, letterSpacing: 0, ...style,
  },
}))
const bubbles: TextPreset[] = bubbleTemplate.options.map((template) => ({
  id: template,
  label: bubbleCatalog[template].label,
  sample: bubbleCatalog[template].sample,
  style: { ...bubbleStyle({ template }), bold: true, fontSize: 62, letterSpacing: 1 },
}))

const animatedPresets: TextPreset[] = wordMode.options.flatMap((mode) =>
  (['夜幕', '晴日'] as const).map((theme) => {
    const dark = theme === '夜幕'
    const block = mode === 'block'
    return {
      id: mode + theme, label: wordModes[mode] + ' · ' + theme, sample: '边听边看',
      timing: { mode, highlight: dark ? (block ? '#ab338d' : '#ffdf49') : (block ? '#87f0ca' : '#e34242') },
      style: { ...textPresets[dark ? 5 : 9].style, backgroundColor: dark ? '#141a32ed' : '#fff6e6f5',
        fontSize: 60, letterSpacing: 2, hexColor: dark ? '#ffffff' : '#132233' },
    }
  }),
)

const Sample = memo(function Sample({ preset }: { preset: TextPreset }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const controller = new AbortController()
    const clip: TextClip = {
      kind: 'text', version: 1, id: preset.id, trackId: 'sample', start: 0, in: 0, out: SECOND, end: SECOND,
      text: preset.sample, transform: initialTransform, fontSize: 62, color: 'white', align: 'center', bold: true,
      ...preset.style,
    }
    const sheet = document.createElement('canvas')
    const sampleScale = 62 / clip.fontSize
    clip.fontSize = 62
    if (clip.letterSpacing) clip.letterSpacing *= sampleScale
    if (clip.strokeWidth) clip.strokeWidth *= sampleScale
    const sample = preset.timing ? timedCaption(clip, preset.timing.mode, preset.timing.highlight) : clip
    void paint(sheet, sample, { width: 1280, height: 720 }, SECOND * .55, controller.signal, true).then(() => {
      const canvas = ref.current
      if (!canvas || controller.signal.aborted) return
      const ctx = canvas.getContext('2d')!
      const zoom = clip.bubble?.template === 'image' ? 1.23 : 1
      const width = 300 * zoom
      const height = 160 * zoom
      ctx.drawImage(sheet, (sheet.width - width) / 2, (sheet.height - height) / 2, width, height, 0, 0, 300, 160)
    }).catch(notify)
    return () => controller.abort()
  }, [preset])
  return <canvas ref={ref} width={300} height={160} aria-hidden="true" />
})

const savedStylesKey = 'lumiacut.text-styles.v1'
function readStyles(): SavedTextStyle[] {
  try {
    const raw = JSON.parse(localStorage.getItem(savedStylesKey) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw.flatMap((value) => {
      const parsed = savedTextStyle.safeParse(value)
      return parsed.success ? [parsed.data] : []
    })
  } catch {
    return []
  }
}

export function SubtitleStylesStrip() {
  const [tab, setTab] = useState<'text' | 'bubble' | 'saved' | 'timed'>('text')
  const [query, setQuery] = useState('')
  const [saved, setSaved] = useState(readStyles)
  const [name, setName] = useState('')
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const picked = allClips(project.tracks).filter(
    (c): c is TextClip => c.kind === 'text' && selected.includes(c.id),
  )
  const active = picked[0]?.bubble?.template
  const custom = useMemo<TextPreset[]>(() => saved.map(({ id, label, style, timing, imageHash }) => {
    const patch = subtitleStyle(style)
    if (patch.bubble?.template === 'image') {
      const asset = project.assets.find((asset) => asset.kind === 'image' && asset.hash === imageHash)
      patch.bubble = asset ? { template: 'image', assetId: asset.id } : undefined
    }
    return { id, label, style: patch, timing, sample: '文字样式', missingImage: !!imageHash && !patch.bubble }
  }), [saved, project.assets])
  const categories = { text: textPresets, bubble: bubbles, saved: custom, timed: animatedPresets }
  const presets = query.trim()
    ? Object.values(categories).flat().filter((preset) => (preset.label + preset.sample).toLowerCase().includes(query.trim().toLowerCase()))
    : categories[tab]
  function changeTab(value: typeof tab) {
    setTab(value)
    setQuery('')
  }

  function storeStyles(next: SavedTextStyle[]) {
    try {
      localStorage.setItem(savedStylesKey, JSON.stringify(next))
      setSaved(next)
      setName('')
    } catch {
      notify('本机样式保存失败，请检查可用空间')
    }
  }

  function saveStyle() {
    const current = picked[0]
    if (!current || !name.trim()) return
    const style = subtitleStyle(current)
    const bubble = style.bubble
    const imageHash = bubble?.template === 'image'
      ? project.assets.find((asset) => asset.id === bubble.assetId)?.hash
      : undefined
    const timing = current.karaoke?.enabled
      ? { mode: current.karaoke.mode ?? 'classic' as const, highlight: current.karaoke.highlightColor }
      : undefined
    storeStyles([{ id: uid(), label: name.trim(), style, timing, imageHash }, ...saved])
  }

  function applyPreset(preset: TextPreset, applyAll = false) {
    const { project, tick } = state()
    function style(clip: TextClip) {
      const next = { ...clip, ...preset.style }
      return preset.timing ? timedCaption(next, preset.timing.mode, preset.timing.highlight) : next
    }
    if (applyAll) {
      const ops = editableTexts(project).map((clip) => replace(style(clip)))
      if (!ops.length) return notify('请先生成、导入字幕或解锁字幕轨，也可以多选文字后点击样式')
      if (commit('批量套用字幕样式', ops)) notify(`已将「${preset.label}」应用到 ${ops.length} 条字幕`, 'ok')
      return
    }
    if (picked.length) {
      const ops = picked.map((clip) => replace(style(clip)))
      if (commit('套用文字样式', ops)) notify(`已为 ${picked.length} 段文字套用「${preset.label}」`, 'ok')
      return
    }
    const ops = insert(project, 'text', tick)
    const last = ops.at(-1)
    if (last?.type === 'insert' && last.clip.kind === 'text') {
      last.clip = style({ ...last.clip, text: preset.sample })
      commit('添加预设样式文字', ops, [last.clip.id])
    }
  }

  return (
    <div className="subtitle-preset-box">
      <div className="text-family" role="group" aria-label="文字预设">
        <button type="button" aria-pressed={tab === 'text'} onClick={() => changeTab('text')}>
          字幕样式
        </button>
        <button type="button" aria-pressed={tab === 'bubble'} onClick={() => changeTab('bubble')}>
          气泡
        </button>
        <button type="button" aria-pressed={tab === 'timed'} onClick={() => changeTab('timed')}>
          逐字
        </button>
        <button type="button" aria-pressed={tab === 'saved'} onClick={() => changeTab('saved')}>
          我的样式
        </button>
      </div>
      <input aria-label="搜索文字模板" placeholder="搜索字幕、气泡和逐字模板" value={query} onChange={(e) => setQuery(e.target.value)} />
      {tab === 'saved' && (
        <div className="style-save">
          <input
            aria-label="样式名称"
            placeholder={picked.length ? '输入样式名称' : '先选中一段文字'}
            disabled={!picked.length}
            maxLength={40}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveStyle()
            }}
          />
          <button type="button" disabled={!picked.length || !name.trim()} onClick={saveStyle}>
            <Plus size={13} /> 保存样式
          </button>
        </div>
      )}
      <div className="subtitle-preset-grid" key={tab + query}>
        {presets.map((preset) => (
          <div key={preset.id} className="sub-card">
            <button
              type="button"
              className="sub-card-main"
              disabled={preset.missingImage}
              aria-pressed={tab === 'bubble' ? preset.id === active : undefined}
              onClick={() => applyPreset(preset)}
              title={picked.length ? `应用到选中的 ${picked.length} 段文字` : '在播放头处插入该样式文字'}
            >
              <Sample preset={preset} />
              <span className="sub-label">{preset.label}</span>
              {preset.missingImage && (
                <span className="text-[10px]">导入原图后可用底图</span>
              )}
            </button>
            {saved.some((entry) => entry.id === preset.id) && (
              <button type="button" className="sub-card-all remove-style" aria-label={`删除样式${preset.label}`}
                onClick={() => storeStyles(saved.filter((entry) => entry.id !== preset.id))}>
                <Trash2 size={12} />
              </button>
            )}
            <button
              type="button"
              className="sub-card-all"
              disabled={preset.missingImage}
              aria-label={`将${preset.label}应用到全部字幕`}
              title="一键套用到全部字幕"
              onClick={() => applyPreset(preset, true)}
            >
              全字幕
            </button>
          </div>
        ))}
      </div>
      {!presets.length && query && <p>没有匹配的模板</p>}
    </div>
  )
}
