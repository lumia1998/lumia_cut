import { useState } from 'react'
import { Check, Sparkles, Wand2 } from 'lucide-react'
import {
  SECOND,
  allClips,
  filterCatalog,
  filterPreset,
  transitionCatalog,
  transitionType,
  type Clip,
  type FilterPreset,
  type TransitionType,
} from '@lumia/core-schema'
import { batchSubtitleStyle, insert, replace } from '@lumia/editor-core'
import { Button } from '../../components/ui'
import { commit, notify, state, update, useEditor } from './state'

type VisualClip = Exclude<Clip, { kind: 'audio' }>

function resolveTargetClips(): VisualClip[] {
  const { project, selected, tick } = state()
  const all = allClips(project.tracks).filter((c): c is VisualClip => c.kind !== 'audio')
  const picked = all.filter((c) => selected.includes(c.id))
  if (picked.length) return picked
  const atTick = project.tracks.main.clips.find((c) => c.kind !== 'audio' && tick >= c.start && tick < c.end)
  if (atTick && atTick.kind !== 'audio') return [atTick]
  const firstMain = project.tracks.main.clips.find((c): c is VisualClip => c.kind !== 'audio')
  return firstMain ? [firstMain] : []
}

export function TransitionsPanel() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const [side, setSide] = useState<'in' | 'out'>('in')
  const [seconds, setSeconds] = useState(0.5)
  const activeClip = allClips(project.tracks).find(
    (c): c is VisualClip => c.kind !== 'audio' && selected.includes(c.id),
  )
  const currentType = activeClip
    ? side === 'in'
      ? activeClip.transitionIn?.type
      : activeClip.transitionOut?.type
    : undefined

  const applyTransition = (type: TransitionType | null) => {
    const targets = resolveTargetClips()
    if (!targets.length) return notify('请先在时间线上添加视频或图片片段')
    const field = side === 'in' ? 'transitionIn' : 'transitionOut'
    const tr = type ? { type, durationTicks: Math.round(seconds * SECOND) } : undefined
    const ops = targets.map((c) => replace({ ...c, [field]: tr }))
    commit(type ? `应用${side === 'in' ? '入场' : '退场'}转场` : '清除转场', ops)
    notify(
      type
        ? `已为 ${targets.length} 个片段应用${side === 'in' ? '入场' : '退场'}「${transitionCatalog[type].label}」`
        : '已清除转场',
      'ok',
    )
  }

  return (
    <div className="preset-panel">
      <div className="preset-bar">
        <div className="segmented grow">
          <Button className="small" aria-pressed={side === 'in'} onClick={() => setSide('in')}>
            入场转场
          </Button>
          <Button className="small" aria-pressed={side === 'out'} onClick={() => setSide('out')}>
            退场转场
          </Button>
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
      <p className="preset-tip">点击卡片立即应用到选中片段（未选中时自动作用于播放头所在主轨片段）</p>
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
    (c): c is VisualClip => c.kind !== 'audio' && selected.includes(c.id),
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
    commit(
      toAll ? '全片应用滤镜' : '应用滤镜预设',
      targets.map((c) => replace({ ...c, filter: nextFilter })),
    )
    notify(`已为 ${targets.length} 个片段应用「${base.label}」滤镜`, 'ok')
  }

  return (
    <div className="preset-panel">
      <div className="preset-bar">
        <span className="preset-tip grow">开源 FFmpeg 实时调色预设（导出像素一致）</span>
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
  strokeWidth: number
  strokeColor?: string
  shadowBlur: number
  shadowColor?: string
  backgroundColor?: string
  letterSpacing?: number
}

export const subtitleStylePresets: SubtitleStylePreset[] = [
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

export function SubtitleStylesStrip() {
  const project = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const selectedText = allClips(project.tracks).find(
    (c): c is Extract<Clip, { kind: 'text' }> => c.kind === 'text' && selected.includes(c.id),
  )

  const applyPreset = (preset: SubtitleStylePreset, applyAll = false) => {
    const stylePatch = {
      fontSize: preset.fontSize,
      bold: preset.bold,
      hexColor: preset.hexColor,
      strokeWidth: preset.strokeWidth,
      strokeColor: preset.strokeColor,
      shadowBlur: preset.shadowBlur,
      shadowColor: preset.shadowColor,
      backgroundColor: preset.backgroundColor,
      letterSpacing: preset.letterSpacing ?? 0,
    }
    if (applyAll) {
      const ops = batchSubtitleStyle(state().project, stylePatch)
      if (!ops.length) return notify('时间线上还没有文字/字幕片段')
      commit('批量套用字幕样式', ops)
      notify(`已将「${preset.label}」应用到全部 ${ops.length} 条字幕`, 'ok')
      return
    }
    if (selectedText) {
      update({ ...selectedText, ...stylePatch })
      notify(`已套用文字样式「${preset.label}」`, 'ok')
      return
    }
    const { project: p, tick } = state()
    const ops = insert(p, 'text', tick)
    const last = ops.at(-1)
    if (last?.type === 'insert' && last.clip.kind === 'text') {
      Object.assign(last.clip, { ...stylePatch, text: preset.sample })
      commit('添加预设样式文字', ops, [last.clip.id])
    }
  }

  return (
    <div className="subtitle-preset-box">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--ink)] flex items-center gap-1">
          <Sparkles size={13} />
          爆款文字 / 字幕样式（OPPO Sans 商用）
        </span>
      </div>
      <div className="subtitle-preset-grid">
        {subtitleStylePresets.map((preset) => (
          <div key={preset.id} className="sub-card">
            <button
              type="button"
              className="sub-card-main"
              onClick={() => applyPreset(preset, false)}
              title={selectedText ? '应用到当前选中文字' : '在播放头处插入该样式文字'}
            >
              <span
                className="sub-sample"
                style={{
                  color: preset.hexColor,
                  fontWeight: preset.bold ? 750 : 450,
                  background: preset.backgroundColor || 'transparent',
                  padding: preset.backgroundColor ? '2px 7px' : undefined,
                  borderRadius: preset.backgroundColor ? 4 : undefined,
                  WebkitTextStroke: preset.strokeWidth
                    ? `${Math.min(1.5, preset.strokeWidth * 0.35)}px ${preset.strokeColor ?? '#000'}`
                    : undefined,
                  textShadow: preset.shadowBlur
                    ? `0 2px ${Math.min(8, preset.shadowBlur)}px ${preset.shadowColor ?? '#000'}`
                    : undefined,
                }}
              >
                {preset.sample}
              </span>
              <span className="sub-label">{preset.label}</span>
            </button>
            <button
              type="button"
              className="sub-card-all"
              title="一键套用到全部字幕"
              onClick={() => applyPreset(preset, true)}
            >
              全字幕
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}
