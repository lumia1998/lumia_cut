import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Camera,
  Check,
  Copy,
  FileStack,
  Layers2,
  LoaderCircle,
  Mic,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Smile,
  Sparkles,
  Trash2,
  Volume2,
  Wand2,
} from 'lucide-react'
import {
  allClips,
  duration,
  frame,
  initialTransform,
  isSubtitle,
  mouthRate,
  presenterExpression,
  presenterStyle,
  SECOND,
  snapFrame,
  storedTemplate,
  timecode,
  type Clip,
  type MediaAsset,
  type PresenterExpression,
  type PresenterStyle,
  type Scene,
  type SceneTemplate,
  type StoredTemplate,
  type TextClip,
  type TimelineOperation as Op,
} from '@lumia/core-schema'
import {
  commonRange,
  defaultReplacements,
  insert,
  instantiateTemplate,
  makeTrack,
  mouthsForClip,
  multicamScene,
  parseBatchCopy,
  replace,
  saveSceneTemplate,
  uid,
  waveformOffset,
  type Angle,
  type SwitchPoint,
} from '@lumia/editor-core'
import { Button, Modal, Tool } from '../../components/ui'
import { invokeStudio } from '../style-skills/client'
import { paintPresenter } from './presenter'
import { enqueueScenes } from './exportQueue'
import { commit, notify, set, state, useEditor } from './state'
import { useAI } from './assistantState'

const TEMPLATE_KEY = 'lumiacut.templates.v1'

async function loadStudioTemplates(): Promise<StoredTemplate[]> {
  const disk = await window.lumia.loadTemplates('catalog')
  if (disk.length) return disk
  const source = localStorage.getItem(TEMPLATE_KEY)
  if (source === null) return disk
  let raw: unknown
  try {
    raw = JSON.parse(source)
  } catch {
    throw Error('旧版模板库 JSON 损坏，原始数据已保留')
  }
  if (!Array.isArray(raw)) throw Error('旧版模板库格式异常，原始数据已保留')
  if (!raw.length) return disk
  const legacy: StoredTemplate[] = []
  const ids = new Set<string>()
  for (const item of raw) {
    const parsed = storedTemplate.safeParse({
      id: item?.id, savedAt: String(item?.savedAt ?? ''), template: item?.template,
    })
    if (!parsed.success || ids.has(parsed.data.id)) continue
    legacy.push(parsed.data)
    ids.add(parsed.data.id)
  }
  if (!legacy.length) throw Error('旧版模板库缺少有效模板，原始数据已保留')
  if (legacy.length > 40) throw Error('旧版模板库超过 40 个模板，原始数据已保留')
  const { catalog: migrated, missingLuts } = await window.lumia.saveTemplates(legacy, 'migrate')
  try {
    if (localStorage.getItem(TEMPLATE_KEY) === source) {
      if (legacy.length !== raw.length || missingLuts > 0) {
        localStorage.setItem(TEMPLATE_KEY + '.damaged.' + uid(), source)
        const reason = missingLuts > 0 ? `${missingLuts} 处 LUT 缺失或损坏` : '旧版模板库含异常记录'
        notify(`已迁移 ${legacy.length} 个模板，${reason}，原始数据已备份`)
      }
      localStorage.removeItem(TEMPLATE_KEY)
    }
  } catch {
    notify('模板已迁移，旧版原始数据仍保留在本地')
  }
  return migrated
}

function templateTexts(tpl: SceneTemplate): TextClip[] {
  return allClips(tpl.scene.tracks).filter((c): c is TextClip => c.kind === 'text')
}

interface StudioTaskProps {
  visible: boolean
  busy: boolean
  setBusy: (busy: boolean) => void
}

/* ===========================
 * 1. Multicam Editing Tab
 * =========================== */
function MulticamTab({ visible, busy: building, setBusy: setBuilding }: StudioTaskProps) {
  const p = useEditor((s) => s.project)
  const videos = useMemo(() => p.assets.filter((a) => a.kind === 'video'), [p.assets])
  const audios = useMemo(() => p.assets.filter((a) => a.kind === 'audio'), [p.assets])
  const [angles, setAngles] = useState<Angle[]>(() =>
    videos.slice(0, Math.min(4, videos.length)).map((media) => ({ media, offset: 0 })),
  )
  const [points, setPoints] = useState<SwitchPoint[]>([])
  const [soundId, setSoundId] = useState<string>('')
  const masterCamera = angles.find((angle) => angle.media.id === soundId)
  const [offsetDraft, setOffsetDraft] = useState<{ id: string; value: string }>()
  const [playing, setPlaying] = useState(false)
  const [position, setCursor] = useState(0)
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([])
  const masterAudioRef = useRef<HTMLAudioElement | null>(null)
  const panel = useRef<HTMLDivElement>(null)

  const range = useMemo(
    () => (angles.length >= 2 ? commonRange(p, angles) : { start: 0, length: 0 }),
    [p, angles],
  )
  const cursor = Math.min(position, range.length)
  // Timeline positions clamp to zero. A camera can start on either side of the reference.
  const snapOffset = (ticks: number) => Math.sign(ticks) * snapFrame(Math.abs(ticks), p.fps)

  const activeAssetId = useMemo(() => {
    if (!angles.length) return ''
    let current = angles[0].media.id
    for (const pt of [...points].sort((a, b) => a.at - b.at)) {
      if (pt.at <= cursor) current = pt.assetId
    }
    return current
  }, [angles, points, cursor])

  // Synchronized multi-angle playback loop
  useEffect(() => {
    if (!visible || range.length <= 0) {
      setPlaying(false)
      return
    }
    if (!playing) return
    // React clears refs before the effect cleanup when the monitors are detached.
    const monitors = videoRefs.current.slice()
    const master = masterAudioRef.current
    const startedAt = performance.now()
    const baseTick = cursor >= range.length ? 0 : cursor
    let raf = 0
    for (let i = 0; i < angles.length; i++) {
      const el = monitors[i]
      if (!el) continue
      const targetSec = Math.max(0, (range.start + angles[i].offset + baseTick) / SECOND)
      if (Math.abs(el.currentTime - targetSec) > 0.12) el.currentTime = targetSec
      void el.play().catch(() => {})
    }
    if (master) {
      const targetSec = Math.max(0, (range.start + baseTick) / SECOND)
      if (Math.abs(master.currentTime - targetSec) > 0.12) master.currentTime = targetSec
      void master.play().catch(() => {})
    }
    const tick = () => {
      const elapsedTicks = Math.round(((performance.now() - startedAt) / 1000) * SECOND)
      const next = baseTick + elapsedTicks
      if (next >= range.length) {
        setCursor(range.length)
        setPlaying(false)
        return
      }
      setCursor(snapFrame(next, p.fps))
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      for (const el of monitors) el?.pause()
      master?.pause()
    }
  }, [visible, playing, angles, range.length, range.start, p.fps, soundId])

  // Seek video previews when scrubbing paused
  useEffect(() => {
    if (!visible || playing) return
    for (let i = 0; i < angles.length; i++) {
      const el = videoRefs.current[i]
      if (!el) continue
      const targetSec = Math.max(0, (range.start + angles[i].offset + cursor) / SECOND)
      if (Number.isFinite(targetSec)) el.currentTime = targetSec
    }
    if (soundId && masterAudioRef.current) {
      const targetSec = Math.max(0, (range.start + cursor) / SECOND)
      if (Number.isFinite(targetSec)) masterAudioRef.current.currentTime = targetSec
    }
  }, [visible, cursor, playing, angles, range.start, soundId])

  // Keep angle metadata aligned when assets are relinked or removed while the modal is open.
  useEffect(() => {
    const byId = new Map(videos.map((v) => [v.id, v]))
    setAngles((prev) => {
      const next = prev
        .filter((a) => byId.has(a.media.id))
        .map((a) => {
          const latest = byId.get(a.media.id)!
          return latest === a.media ? a : { ...a, media: latest }
        })
      return next.length === prev.length && next.every((a, i) => a === prev[i]) ? prev : next
    })
  }, [videos])

  const recordSwitch = (assetId: string) => {
    if (!range.length || building) return
    const at = snapFrame(Math.min(Math.max(0, cursor), Math.max(0, range.length - frame(p.fps))), p.fps)
    setPoints((prev) => {
      const filtered = prev.filter((pt) => pt.at !== at)
      return [...filtered, { at, assetId }].sort((a, b) => a.at - b.at)
    })
  }

  const hotkeyState = useRef({ building: false, hasRange: false, angles, recordSwitch })
  hotkeyState.current = { building, hasRange: range.length > 0, angles, recordSwitch }

  // Hotkeys 1-4 for instant camera switching
  useEffect(() => {
    if (!visible) return
    const onKey = (e: KeyboardEvent) => {
      const { building: isBuilding, hasRange, angles: currentAngles, recordSwitch: applySwitch } = hotkeyState.current
      if (isBuilding || !hasRange || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return
      if ((e.target as HTMLElement)?.closest('input,select,textarea')) return
      if (e.key === ' ') {
        e.preventDefault()
        setPlaying((v) => !v)
        return
      }
      const num = Number(e.key)
      if (num >= 1 && num <= currentAngles.length) {
        e.preventDefault()
        applySwitch(currentAngles[num - 1].media.id)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible])

  if (!visible) return null

  const autoSync = () => {
    if (angles.length < 2) return
    const reference = angles[0]
    let synced = 0
    const aligned = angles.map((angle, i) => {
      if (i === 0) return angle
      const off = waveformOffset(reference.media, angle.media)
      if (off === undefined) return angle
      synced++
      return { ...angle, offset: reference.offset + snapOffset(off) }
    })
    if (synced) {
      setPlaying(false)
      setAngles(aligned)
    }
    notify(synced ? `已按音轨波形自动同步 ${synced} 路机位偏移` : '所选视频无明显波形差异，请手动微调同步偏移', 'ok')
  }

  const addAngle = (assetId: string) => {
    const media = videos.find((v) => v.id === assetId)
    if (!media || angles.some((a) => a.media.id === media.id) || angles.length >= 4) return
    setAngles((prev) => [...prev, { media, offset: 0 }])
  }

  const buildScene = async () => {
    if (building) return
    setPlaying(false)
    setBuilding(true)
    try {
      const ops: Op[] = []
      let masterAudio = audios.find((a) => a.id === soundId)
      if (masterCamera) {
        const result = await invokeStudio({ action: 'useSound', assetId: masterCamera.media.id })
        if (!panel.current) return
        if (state().project !== p) throw Error('工程已变化，请确认机位和切点后重试')
        if (!result.media) throw Error('未能提取机位原声')
        masterAudio = result.media
        ops.push({ type: 'addAsset', asset: masterAudio })
      }
      const built = multicamScene(p, angles, points, masterAudio, masterCamera?.offset)
      ops.push({ type: 'importScene', scene: built })
      if (commit('生成多机位剪辑场景', ops, [])) {
        notify(`已生成多机位可编辑场景「${built.name}」`, 'ok')
        set({ modal: null })
      }
    } catch (error) {
      notify(error)
    } finally {
      setBuilding(false)
    }
  }

  const availableToAdd = videos.filter((v) => !angles.some((a) => a.media.id === v.id))

  return (
    <div className="prod-body" ref={panel} inert={building}>
      {videos.length < 2 ? (
        <div className="prod-empty">
          <Camera size={24} />
          <p>多机位剪辑需要至少 2 个视频素材，请先在素材库导入多路视频。</p>
        </div>
      ) : (
        <>
          <div className="prod-toolbar">
            <Button className="secondary small" onClick={autoSync}>
              <RefreshCw size={13} />
              波形自动同步
            </Button>
            {availableToAdd.length > 0 && angles.length < 4 && (
              <select
                aria-label="添加机位视频"
                value=""
                onChange={(e) => {
                  if (e.target.value) addAngle(e.target.value)
                }}
              >
                <option value="">+ 添加机位 ({angles.length}/4)</option>
                {availableToAdd.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            )}
            <label className="prod-inline-field">
              主音轨
              <select aria-label="多机位主音轨" value={soundId} onChange={(e) => setSoundId(e.target.value)}>
                <option value="">跟随切换机位原声</option>
                {angles.map(({ media }, index) => media.hasAudio && (
                  <option key={media.id} value={media.id}>
                    机位 {index + 1} 原声：{media.name}
                  </option>
                ))}
                {audios.map((a) => (
                  <option key={a.id} value={a.id}>
                    独立音频：{a.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="grow" />
            <span className="time">
              公共区间 {timecode(range.length, p.fps)} · 快捷键 1-{angles.length} 实时切机位
            </span>
          </div>

          <div className="multicam-grid" data-angles={angles.length}>
            {angles.map((angle, i) => {
              const active = activeAssetId === angle.media.id
              return (
                <div key={angle.media.id} className={'multicam-tile' + (active ? ' active' : '')}>
                  <button
                    type="button"
                    className="multicam-monitor"
                    aria-label={`切换到机位 ${i + 1} ${angle.media.name}`}
                    aria-pressed={active}
                    onClick={() => recordSwitch(angle.media.id)}
                  >
                    <video
                      ref={(el) => {
                        videoRefs.current[i] = el
                      }}
                      src={'lumia://preview/' + angle.media.id}
                      muted={soundId ? soundId !== angle.media.id : !active}
                      playsInline
                    />
                    <span className="multicam-badge">
                      机位 {i + 1} · {angle.media.name}
                    </span>
                    {active && <span className="multicam-live">当前画面</span>}
                  </button>
                  <div className="multicam-offset">
                    <label>
                      偏移 (ms)
                      <input
                        type="number"
                        aria-label={`机位 ${i + 1} 同步偏移`}
                        step={Math.round((frame(p.fps) * 1000) / SECOND)}
                        title="正值从素材较晚的位置读取，负值从较早的位置读取，按工程帧率取整"
                        value={offsetDraft?.id === angle.media.id ? offsetDraft.value : Math.round((angle.offset / SECOND) * 1000)}
                        onBlur={() => setOffsetDraft(undefined)}
                        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                        onChange={(e) => {
                          const value = e.target.value
                          const ms = Number(value)
                          if (!Number.isFinite(ms) || Math.abs(ms) > 86400000) return
                          setOffsetDraft({ id: angle.media.id, value })
                          setPlaying(false)
                          const ticks = snapOffset((ms / 1000) * SECOND)
                          setAngles((prev) =>
                            prev.map((item, idx) => (idx === i ? { ...item, offset: ticks } : item)),
                          )
                        }}
                      />
                    </label>
                    {angles.length > 2 && (
                      <Tool
                        icon={Trash2}
                        label={`移除机位 ${i + 1}`}
                        size={13}
                        onClick={() => {
                          if (soundId === angle.media.id) setSoundId('')
                          setAngles((prev) => prev.filter((_, idx) => idx !== i))
                          setPoints((prev) => prev.filter((pt) => pt.assetId !== angle.media.id))
                        }}
                      />
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="prod-transport">
            {soundId && !masterCamera && <audio ref={masterAudioRef} src={'lumia://preview/' + soundId} preload="auto" />}
            <Button className="small" onClick={() => setPlaying((v) => !v)} disabled={range.length <= 0}>
              {playing ? <Pause size={14} /> : <Play size={14} />}
              {playing ? '暂停预览' : '同步播放'}
            </Button>
            <input
              type="range"
              aria-label="多机位预览时间"
              className="grow"
              min={0}
              max={Math.max(1, range.length)}
              step={frame(p.fps)}
              value={Math.min(cursor, range.length)}
              onChange={(e) => {
                setPlaying(false)
                setCursor(+e.target.value)
              }}
            />
            <span className="time">
              {timecode(cursor, p.fps)} / {timecode(range.length, p.fps)}
            </span>
          </div>

          <div className="prod-list-box">
            <div className="prod-list-head">
              <strong>机位切换记录（{points.length} 处）</strong>
              {points.length > 0 && (
                <Button className="small" onClick={() => setPoints([])}>
                  清空切换点
                </Button>
              )}
            </div>
            <div className="prod-chip-list">
              {points.length === 0 ? (
                <p>点击上方任意机位画面或按数字键 1–{angles.length} 添加切点，默认从机位 1 开始。</p>
              ) : (
                points.map((pt, idx) => {
                  const angleIndex = angles.findIndex((a) => a.media.id === pt.assetId)
                  return (
                    <span key={pt.at + ':' + idx} className="prod-chip">
                      <button type="button" disabled={pt.at >= range.length} onClick={() => {
                        setPlaying(false)
                        setCursor(pt.at)
                      }}>
                        {timecode(pt.at, p.fps)} → 机位 {angleIndex + 1}
                      </button>
                      <button
                        type="button"
                        aria-label={`删除切点 ${idx + 1}`}
                        onClick={() => setPoints((prev) => prev.filter((_, i) => i !== idx))}
                      >
                        ×
                      </button>
                    </span>
                  )
                })
              )}
            </div>
          </div>

          <div className="prod-footer">
            <span className="text-xs text-[var(--muted)]">
              生成独立场景后，可在时间线上自由微调切点、调色、字幕和转场（支持 Ctrl+Z 撤销）。
            </span>
            <Button className="primary" disabled={building || angles.length < 2 || range.length <= 0} onClick={buildScene}>
              <Layers2 size={15} />
              {building ? '正在提取主音轨…' : '生成可编辑多机位时间线'}
            </Button>
          </div>
        </>
      )}
    </div>
  )
}

/* ===========================
 * 2. Template Projects Tab
 * =========================== */
interface TemplateTabProps {
  visible: boolean
  templates: StoredTemplate[]
  busy: boolean
  resolveTemplate: (templateId: string) => Promise<StoredTemplate | undefined>
}

function TemplatesTab({
  visible,
  templates,
  busy,
  resolveTemplate,
  saving,
  onSaveTemplates,
}: TemplateTabProps & {
  saving: boolean
  onSaveTemplates: (transform: (current: StoredTemplate[]) => StoredTemplate[]) => Promise<boolean>
}) {
  const p = useEditor((s) => s.project)
  const [tplName, setTplName] = useState(() => p.sceneName + ' 模板')
  const [selectedId, setSelectedId] = useState<string>(() => templates[0]?.id ?? '')
  const [sceneName, setSceneName] = useState('套用模板场景')
  const [replacements, setReplacements] = useState<Record<string, string>>({})
  const [texts, setTexts] = useState<Record<string, string>>({})

  const active = useMemo(
    () => templates.find((t) => t.id === selectedId) ?? templates[0],
    [templates, selectedId],
  )
  const textSlots = useMemo(() => (active ? templateTexts(active.template) : []), [active])

  useEffect(() => {
    if (!active) return
    setReplacements(defaultReplacements(active.template, p.assets))
    const nextTxt: Record<string, string> = {}
    for (const t of templateTexts(active.template)) nextTxt[t.id] = t.text
    setTexts(nextTxt)
    setSceneName(active.template.scene.name + ' · 实例')
  }, [active?.id])

  if (!visible) return null

  const saveCurrent = async () => {
    try {
      const tpl = saveSceneTemplate(p, tplName.trim() || p.sceneName)
      const entry: StoredTemplate = { id: uid(), savedAt: new Date().toISOString(), template: tpl }
      if (!(await onSaveTemplates((current) => [entry, ...current]))) return
      setSelectedId(entry.id)
      notify(`已保存模板「${tpl.scene.name}」（含 ${tpl.sources.length} 个素材占位符）`, 'ok')
    } catch (error) {
      notify(error)
    }
  }

  const applyTemplate = async () => {
    if (!active) return
    try {
      const entry = await resolveTemplate(active.id)
      if (!entry) return
      const built = instantiateTemplate(p, entry.template, replacements, texts, sceneName)
      if (commit('套用模板工程', [{ type: 'importScene', scene: built }], [])) {
        notify(`已按模板生成新场景「${built.name}」`, 'ok')
        set({ modal: null })
      }
    } catch (error) {
      notify(error)
    }
  }

  return (
    <div className="prod-body" inert={busy}>
      <div className="prod-toolbar">
        <input
          aria-label="新模板名称"
          className="grow"
          placeholder="输入模板名称…"
          value={tplName}
          onChange={(e) => setTplName(e.target.value)}
        />
        <Button className="primary small" disabled={saving || !duration(p.tracks)} onClick={() => void saveCurrent()}>
          <Plus size={14} />
          保存当前场景为模板
        </Button>
      </div>

      <div className="prod-two-col">
        <div className="prod-list-col">
          <strong>已保存模板（{templates.length}）</strong>
          {templates.length === 0 ? (
            <p className="text-xs text-[var(--muted)]">
              暂无模板。先在时间线编排好镜头、文字与配乐，再点击上方「保存当前场景为模板」。
            </p>
          ) : (
            <div className="prod-cards">
              {templates.map((item) => {
                const isSelected = item.id === active?.id
                const tCount = templateTexts(item.template).length
                return (
                  <div key={item.id} className={'prod-card' + (isSelected ? ' active' : '')}>
                    <button
                      type="button"
                      className="prod-card-main"
                      aria-pressed={isSelected}
                      onClick={() => setSelectedId(item.id)}
                    >
                      <div className="flex items-center gap-1">
                        {isSelected && <Check size={14} className="shrink-0" />}
                        <strong className="truncate" title={item.template.scene.name}>{item.template.scene.name}</strong>
                      </div>
                      <span>
                        {timecode(duration(item.template.scene.tracks), p.fps)} ·{' '}
                        {item.template.sources.length} 占位素材 · {tCount} 文字变量
                      </span>
                    </button>
                    <Tool
                      icon={Trash2}
                      label={`删除模板 ${item.template.scene.name}`}
                      size={13}
                      disabled={saving}
                      onClick={() => {
                        void onSaveTemplates((current) => current.filter((t) => t.id !== item.id)).then((ok) => {
                          if (ok && selectedId === item.id) {
                            setSelectedId(templates.find((t) => t.id !== item.id)?.id ?? '')
                          }
                        })
                      }}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="prod-detail-col">
          {active ? (
            <>
              <div className="prod-list-head">
                <strong>模板套用预览：{active.template.scene.name}</strong>
                <span className="time">{timecode(duration(active.template.scene.tracks), p.fps)}</span>
              </div>
              <label className="prod-field">
                <span>目标场景名称</span>
                <input
                  aria-label="模板目标场景名"
                  value={sceneName}
                  onChange={(e) => setSceneName(e.target.value)}
                />
              </label>

              {active.template.sources.length > 0 && (
                <div className="prod-section">
                  <h4>素材占位符替换</h4>
                  {active.template.sources.map((slot) => {
                    const candidates = p.assets.filter((a) => a.kind === slot.kind)
                    return (
                      <label key={slot.id} className="prod-field">
                        <span className="truncate" title={slot.name}>
                          [{slot.kind === 'video' ? '视频' : slot.kind === 'image' ? '图片' : '音频'}] {slot.name}
                        </span>
                        <select
                          aria-label={`替换占位素材 ${slot.name}`}
                          value={replacements[slot.id] ?? ''}
                          onChange={(e) => setReplacements((prev) => ({ ...prev, [slot.id]: e.target.value }))}
                        >
                          <option value="">请选择同类型素材</option>
                          {candidates.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )
                  })}
                </div>
              )}

              {textSlots.length > 0 && (
                <div className="prod-section">
                  <h4>文字变量</h4>
                  {textSlots.map((clip, i) => (
                    <label key={clip.id} className="prod-field">
                      <span>文案变量 {i + 1}</span>
                      <input
                        aria-label={`模板文字变量 ${i + 1}`}
                        value={texts[clip.id] ?? clip.text}
                        onChange={(e) => setTexts((prev) => ({ ...prev, [clip.id]: e.target.value }))}
                      />
                    </label>
                  ))}
                </div>
              )}

              <div className="prod-footer">
                <span className="text-xs text-[var(--muted)]">套用后将作为新场景加入当前工程，不影响原场景。</span>
                <Button className="primary" disabled={saving} onClick={applyTemplate}>
                  <Wand2 size={14} />
                  套用模板并新建场景
                </Button>
              </div>
            </>
          ) : (
            <div className="prod-empty">
              <FileStack size={22} />
              <p>选择左侧模板查看占位素材与文字变量。</p>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/* ===========================
 * 3. Batch Production Tab
 * =========================== */
interface BatchRow {
  id: string
  name: string
  replacements: Record<string, string>
  texts: Record<string, string>
}

function BatchTab({ templates, visible, busy, resolveTemplate }: TemplateTabProps) {
  const p = useEditor((s) => s.project)
  const queueActive = useEditor((s) => s.queueActive)
  const [selectedTemplate, setSelectedTemplate] = useState<StoredTemplate>()
  const [rows, changeRows] = useState<BatchRow[]>([])
  const [generatedIds, setGeneratedIds] = useState<string[]>([])
  const [bulkLines, setBulkLines] = useState('')
  const setRows: typeof changeRows = (next) => {
    setGeneratedIds([])
    changeRows(next)
  }

  const activeTemplate = useMemo<SceneTemplate | null>(() => {
    if (selectedTemplate) return selectedTemplate.template
    try {
      return saveSceneTemplate(p, p.sceneName)
    } catch {
      return null
    }
  }, [selectedTemplate, p])

  const textSlots = useMemo(() => (activeTemplate ? templateTexts(activeTemplate) : []), [activeTemplate])

  const createDefaultRow = (index: number, tpl: SceneTemplate): BatchRow => {
    const replacements = defaultReplacements(tpl, p.assets, index)
    const texts: Record<string, string> = {}
    for (const t of templateTexts(tpl)) texts[t.id] = t.text
    return { id: uid(), name: `批量成片 ${index + 1}`, replacements, texts }
  }

  useEffect(() => {
    if (!activeTemplate) {
      setRows([])
      return
    }
    setRows([createDefaultRow(0, activeTemplate), createDefaultRow(1, activeTemplate)])
  }, [selectedTemplate, activeTemplate?.scene.id])

  if (!visible) return null

  const chooseTemplate = async (templateId: string) => {
    if (templateId === 'current') {
      setSelectedTemplate(undefined)
      return
    }
    // Keep the resolved draft usable if its library entry is subsequently deleted.
    const entry = await resolveTemplate(templateId)
    if (entry) setSelectedTemplate(entry)
  }

  const applyBulkCopy = () => {
    if (!activeTemplate) return
    const lines = bulkLines
      .split(/\r?\n/)
      .filter((line) => line.trim())
    if (!lines.length) return
    try {
      setRows(lines.map((line, idx) => {
        const base = createDefaultRow(idx, activeTemplate)
        const { title, texts } = parseBatchCopy(textSlots, line)
        Object.assign(base.texts, texts)
        base.name = `成片 ${idx + 1} · ${title}`
        return base
      }))
    } catch (error) {
      notify(error)
      return
    }
    setBulkLines('')
    notify(`已按文案快速生成 ${lines.length} 条待成片方案`, 'ok')
  }

  const generateAll = () => {
    if (!activeTemplate || !rows.length) return
    try {
      const scenes: Scene[] = rows.map((row) =>
        instantiateTemplate(p, activeTemplate, row.replacements, row.texts, row.name),
      )
      const ops: Op[] = scenes.map((sc) => ({ type: 'addScene', scene: sc }))
      if (commit('批量生成场景', ops)) {
        setGeneratedIds(scenes.map((sc) => sc.id))
        notify(`已批量生成 ${scenes.length} 个独立可编辑场景`, 'ok')
      }
    } catch (error) {
      notify(error)
    }
  }

  const sendToExportQueue = () => {
    const count = enqueueScenes(generatedIds)
    notify(count ? `已将 ${count} 个场景加入导出队列` : '没有新增导出任务', 'ok')
    set({ modal: 'export' })
  }

  return (
    <div className="prod-body" inert={busy}>
      <div className="prod-toolbar">
        <label className="prod-inline-field grow">
          基础模板
          <select
            aria-label="批量成片模板"
            value={selectedTemplate?.id ?? 'current'}
            onChange={(e) => void chooseTemplate(e.target.value)}
          >
            <option value="current">使用当前场景 ({p.sceneName})</option>
            {selectedTemplate && !templates.some((t) => t.id === selectedTemplate.id) && (
              <option value={selectedTemplate.id}>已移除模板的草稿：{selectedTemplate.template.scene.name}</option>
            )}
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                模板：{t.template.scene.name}
              </option>
            ))}
          </select>
        </label>
        <Button
          className="secondary small"
          disabled={!activeTemplate}
          onClick={() => activeTemplate && setRows((prev) => [...prev, createDefaultRow(prev.length, activeTemplate)])}
        >
          <Plus size={14} />
          新增一条
        </Button>
      </div>

      {!activeTemplate ? (
        <div className="prod-empty">
          <Copy size={22} />
          <p>请先在时间线添加至少一个片段，或在「模板工程」中保存模板。</p>
        </div>
      ) : (
        <>
          <div className="prod-bulk-paste">
            <textarea
              aria-label={textSlots.length ? '批量文案列表' : '批量场景名称'}
              rows={2}
              placeholder={textSlots.length
                ? `每行一条方案，可从表格粘贴。用 Tab 分隔最多 ${textSlots.length} 列文案`
                : '每行一个场景名称，按行轮换素材'}
              value={bulkLines}
              onChange={(e) => setBulkLines(e.target.value)}
            />
            <Button className="secondary small" disabled={!bulkLines.trim()} onClick={applyBulkCopy}>
              按行填充方案
            </Button>
          </div>

          <div className="batch-list">
            {rows.map((row, idx) => (
              <div key={row.id} className="batch-row">
                <div className="batch-row-head">
                  <input
                    aria-label={`批量方案 ${idx + 1} 名称`}
                    value={row.name}
                    onChange={(e) =>
                      setRows((prev) => prev.map((r) => (r.id === row.id ? { ...r, name: e.target.value } : r)))
                    }
                  />
                  <Button
                    className="small"
                    onClick={() =>
                      setRows((prev) => [
                        ...prev,
                        {
                          ...structuredClone(row),
                          id: uid(),
                          name: row.name + ' 副本',
                        },
                      ])
                    }
                  >
                    复制
                  </Button>
                  <Tool
                    icon={Trash2}
                    label={`移除方案 ${idx + 1}`}
                    size={13}
                    disabled={rows.length <= 1}
                    onClick={() => setRows((prev) => prev.filter((r) => r.id !== row.id))}
                  />
                </div>
                <div className="batch-fields">
                  {activeTemplate.sources.map((slot) => {
                    const candidates = p.assets.filter((a) => a.kind === slot.kind)
                    return (
                      <label key={slot.id}>
                        <span>{slot.kind === 'video' ? '视频' : slot.kind === 'image' ? '图片' : '音乐'}</span>
                        <select
                          aria-label={`方案 ${idx + 1} 替换 ${slot.name}`}
                          value={row.replacements[slot.id] ?? ''}
                          onChange={(e) =>
                            setRows((prev) =>
                              prev.map((r) =>
                                r.id === row.id
                                  ? { ...r, replacements: { ...r.replacements, [slot.id]: e.target.value } }
                                  : r,
                              ),
                            )
                          }
                        >
                          <option value="">请选择同类型素材</option>
                          {candidates.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )
                  })}
                  {textSlots.map((clip, tIdx) => (
                    <label key={clip.id}>
                      <span>文案 {tIdx + 1}</span>
                      <input
                        aria-label={`方案 ${idx + 1} 文案 ${tIdx + 1}`}
                        value={row.texts[clip.id] ?? ''}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((r) =>
                              r.id === row.id ? { ...r, texts: { ...r.texts, [clip.id]: e.target.value } } : r,
                            ),
                          )
                        }
                      />
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div className="prod-footer">
            <span className="text-xs text-[var(--muted)]">
              共 {rows.length} 条方案 · 每个方案都会生成独立场景，可随时单独精修或队列导出。
            </span>
            <div className="flex gap-2">
              {generatedIds.length > 0 && (
                <Button className="secondary" disabled={queueActive} onClick={sendToExportQueue}>
                  <Layers2 size={14} />
                  全部加入导出队列 ({generatedIds.length})
                </Button>
              )}
              <Button className="primary" disabled={!rows.length} onClick={generateAll}>
                <Sparkles size={14} />
                批量生成 {rows.length} 个场景
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

/* ===========================
 * 4. Smart Batch Dubbing Tab
 * =========================== */
interface DubLine {
  id: string
  clipId?: string
  start: number
  end: number
  text: string
  voice: string
  speech?: { key: string; asset: MediaAsset }
  audioId?: string
  status: 'idle' | 'running' | 'done' | 'failed'
  error?: string
}

function DubbingTab({ visible, busy, setBusy }: StudioTaskProps) {
  const p = useEditor((s) => s.project)
  const { status } = useAI()
  const [provider, setProvider] = useState<'local' | 'magpie' | 'openai'>(
    status?.settings.provider === 'magpie' && status.magpie?.speechModels?.length ? 'magpie' : 'local',
  )
  const [localVoices, setLocalVoices] = useState<string[]>(['默认系统语音'])
  const [speed, setSpeed] = useState(1)
  const [volume, setVolume] = useState(100)
  const [durationMode, setDurationMode] = useState<'fit' | 'extend' | 'keep'>('fit')
  const stopAfterLine = useRef(false)
  const [stopping, setStopping] = useState(false)
  const [laneId] = useState(uid)
  const removedSubtitles = useRef(new Map<string, DubLine>())
  const mounted = useRef(false)

  useEffect(() => {
    mounted.current = true
    void window.lumia
      .localVoices()
      .then((list) => {
        if (mounted.current && list.length) setLocalVoices(list)
      })
      .catch(() => {})
    return () => {
      mounted.current = false
    }
  }, [])

  const voiceList =
    provider === 'local' ? localVoices : ['alloy', 'nova', 'shimmer', 'echo', 'fable', 'onyx', 'coral', 'sage']

  const sceneSubtitles = useMemo(() => {
    const texts = allClips(p.tracks)
      .filter((c): c is TextClip => c.kind === 'text')
      .sort((a, b) => a.start - b.start)
    const subs = texts.filter((c) => isSubtitle(c))
    return subs.length ? subs : texts
  }, [p.tracks])

  const [lines, setLines] = useState<DubLine[]>(() =>
    sceneSubtitles.map((c, i) => ({
      id: c.id,
      clipId: c.id,
      start: c.start,
      end: c.end,
      text: c.text,
      voice: voiceList[i % voiceList.length] ?? '默认系统语音',
      status: 'idle',
    })),
  )

  useEffect(() => {
    setLines((prev) =>
      prev.map((line, i) => {
        if (voiceList.includes(line.voice)) return line
        return { ...line, voice: voiceList[i % voiceList.length], status: 'idle', error: undefined }
      }),
    )
  }, [provider, localVoices.join('|')])

  if (!visible) return null

  const invalidate = () => {
    setLines((prev) => prev.map((line) => ({ ...line, status: 'idle', error: undefined })))
  }

  const removeLine = (line: DubLine) => {
    // Removing a row leaves its committed audio on the timeline. Re-sync must
    // update that clip and may reuse its speech if the text and voice match.
    if (line.clipId && (line.audioId || line.speech)) removedSubtitles.current.set(line.clipId, line)
    setLines((prev) => prev.filter((l) => l.id !== line.id))
  }

  const reloadSubtitles = () => {
    const previous = new Map(lines.map((line) => [line.id, line]))
    const synced: DubLine[] = sceneSubtitles.map((c, i) => {
      const current = previous.get(c.id)
      if (current && current.text === c.text && current.start === c.start && current.end === c.end) return current
      const line = current ?? removedSubtitles.current.get(c.id)
      removedSubtitles.current.delete(c.id)
      return {
        ...line, id: c.id, clipId: c.id, start: c.start, end: c.end, text: c.text,
        voice: line && voiceList.includes(line.voice) ? line.voice : voiceList[i % voiceList.length],
        status: 'idle', error: undefined,
      }
    })
    const manual = lines.filter((line) => !line.clipId)
    setLines([...synced, ...manual].sort((a, b) => a.start - b.start))
  }

  const addCustomLine = () => {
    const lane = p.tracks.audio.find((track) => track.id === laneId)
    const lastEnd = lines.reduce((m, l) => Math.max(m, l.end), Math.max(state().tick, lane?.clips.at(-1)?.end ?? 0))
    setLines((prev) => [
      ...prev,
      {
        id: uid(),
        start: lastEnd,
        end: lastEnd + 3 * SECOND,
        text: '在这里输入配音台词',
        voice: voiceList[prev.length % voiceList.length] ?? voiceList[0],
        status: 'idle',
      },
    ])
  }

  const targets = lines.filter((line) => line.text.trim())
  const pending = targets.some((line) => line.status !== 'done')
  const synthesizeAll = async () => {
    if (!pending || busy) return
    stopAfterLine.current = false
    setStopping(false)
    setBusy(true)
    const ops: Op[] = []
    const lane = p.tracks.audio.find((track) => track.id === laneId)
    if (!lane) ops.push({ type: 'addTrack', track: { ...makeTrack('audio'), id: laneId } })
    const replacedIds = new Set(targets.map((line) => line.audioId))
    const reserved = lane?.clips.filter((clip) => !replacedIds.has(clip.id)) ?? []
    const clips = new Map(allClips(p.tracks).map((clip) => [clip.id, clip]))
    const fps = p.fps
    const step = frame(fps)
    let cursor = 0
    const prepared = new Map<string, DubLine>()
    const updatedSubById = new Map<string, TextClip>()
    const trackCursors = new Map<string, number>()

    const availableStart = (earliest: number, length: number) => {
      let start = Math.max(earliest, cursor)
      for (const kept of reserved) {
        if (kept.start >= start + length) break
        if (kept.end > start) start = kept.end
      }
      return start
    }
    // A longer take may run into an earlier recording of a failed or stopped
    // line. Keep its audio and timing relative to the preceding voice.
    const keepRecording = (line: DubLine) => {
      const previous = line.audioId && clips.get(line.audioId)
      if (!previous || previous.trackId !== laneId) return
      const length = previous.end - previous.start
      const start = availableStart(previous.start, length)
      cursor = start + length
      if (start !== previous.start) ops.push(replace({ ...previous, start, end: cursor }))
    }

    const checkProject = () => {
      if (!mounted.current || state().project !== p) throw Error('工程已变化，已停止本批配音')
    }
    try {
      if (lane?.locked) throw Error('配音轨已锁定')
      let failed = 0
      let onlineError = ''
      for (const line of targets) {
        checkProject()
        if (stopAfterLine.current || onlineError) {
          keepRecording(line)
          continue
        }
        const key = JSON.stringify([line.text.trim(), provider, line.voice, speed])
        let speech = line.speech
        try {
          if (speech?.key !== key) {
            setLines((prev) =>
              prev.map((l) => (l.id === line.id ? { ...l, status: 'running', error: undefined } : l)),
            )
            const asset = await window.lumia.synthesizeSpeech(line.text.trim(), {
              provider,
              sourceClipId: line.clipId,
              voice: line.voice === '默认系统语音' ? undefined : line.voice,
              speed,
            }, p.settings.proxy)
            if (asset.durationTicks < step) throw Error('配音时长短于一帧')
            speech = { key, asset }
            // An unrelated edit can invalidate the timeline transaction after a paid request.
            if (mounted.current) {
              const result = speech
              setLines((prev) => prev.map((l) => l.id === line.id ? { ...l, speech: result } : l))
            }
            checkProject()
          }
          const { asset } = speech
          if (!p.assets.some((a) => a.id === asset.id)) ops.push({ type: 'addAsset', asset })
          const rawDur = Math.floor(asset.durationTicks / step) * step
          const source = line.clipId ? clips.get(line.clipId) : undefined
          const subClip = source?.kind === 'text' ? source : undefined
          const trackMin = subClip ? (trackCursors.get(subClip.trackId) ?? 0) : 0
          const earliest = snapFrame(Math.max(line.start, durationMode === 'extend' ? trackMin : 0), fps)
          const targetSlot = Math.max(step, line.end - line.start)
          let clipSpeed: number | undefined
          let clipDuration = rawDur

          if (durationMode === 'fit' && line.clipId && rawDur > targetSlot) {
            const ratio = Math.min(2, Math.max(0.5, rawDur / targetSlot))
            const candidateSpeed = Math.round(ratio * 100) / 100
            if (rawDur / candidateSpeed >= step) {
              clipSpeed = candidateSpeed
              clipDuration = Math.max(step, snapFrame(Math.round(rawDur / clipSpeed), fps))
            }
          }
          const start = availableStart(earliest, clipDuration)
          const clipEnd = start + clipDuration
          if (durationMode === 'extend' && subClip) {
            updatedSubById.set(subClip.id, {
              ...subClip,
              start,
              end: clipEnd,
              out: subClip.in + clipDuration,
            })
            trackCursors.set(subClip.trackId, clipEnd)
          }

          const existing = line.audioId && clips.get(line.audioId)
          const audio: Clip = {
            id: existing ? existing.id : uid(),
            kind: 'audio',
            assetId: asset.id,
            trackId: laneId,
            start,
            end: clipEnd,
            in: 0,
            out: rawDur,
            ...(clipSpeed && clipSpeed !== 1 ? { speed: clipSpeed } : {}),
            transform: { ...initialTransform, volume: volume / 100 },
          }
          if (!existing || line.status !== 'done' || existing.start !== start || existing.end !== clipEnd) {
            ops.push(existing ? replace(audio) : { type: 'insert', clip: audio })
          }
          cursor = clipEnd
          prepared.set(line.id, { ...line, speech, audioId: audio.id, status: 'done', error: undefined })
        } catch (err) {
          checkProject()
          failed++
          const msg = err instanceof Error ? err.message : String(err)
          keepRecording(line)
          setLines((prev) => prev.map((l) => (l.id === line.id ? { ...l, status: 'failed', error: msg } : l)))
          if (provider !== 'local') onlineError = '已停止本批在线配音，' + msg
        }
      }

      checkProject()
      if (durationMode === 'extend' && updatedSubById.size > 0) {
        for (const lane of p.tracks.overlay) {
          if (lane.kind !== 'text' || lane.locked) continue
          let prevEnd = 0
          for (const clip of [...lane.clips].sort((a, b) => a.start - b.start)) {
            if (clip.kind !== 'text') continue
            const edited = updatedSubById.get(clip.id) ?? clip
            if (edited.start < prevEnd) {
              const span = edited.end - edited.start
              ops.push(replace({ ...edited, start: prevEnd, end: prevEnd + span }))
              prevEnd += span
            } else {
              if (updatedSubById.has(clip.id)) ops.push(replace(edited))
              prevEnd = edited.end
            }
          }
        }
      }

      if (!prepared.size) return notify(onlineError || '配音失败，请检查语音引擎设置')
      const applied = !ops.length || commit('字幕批量智能配音', ops)
      setLines((prev) => prev.map((line) => {
        const ready = prepared.get(line.id)
        if (!ready) return line
        if (applied) return ready
        return { ...line, speech: ready.speech, status: 'failed', error: '配音未入轨，可重试入轨' }
      }))
      if (!applied) return
      if (onlineError) return notify(onlineError)
      const completed = `已完成 ${prepared.size}/${targets.length} 条字幕配音并对齐入轨`
      if (failed) return notify(`${completed}，${failed} 条失败，可重试`)
      notify(prepared.size < targets.length ? '已停止批量配音，' + completed : completed, 'ok')
    } catch (error) {
      if (mounted.current) {
        setLines((prev) => prev.map((line) => line.status === 'running' ? { ...line, status: 'idle' } : line))
        notify(error)
      }
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  return (
    <div className="prod-body">
      <div className="prod-toolbar">
        <label className="prod-inline-field">
          引擎
          <select aria-label="批量配音引擎" disabled={busy} value={provider} onChange={(e) => {
            setProvider(e.target.value as typeof provider)
            invalidate()
          }}>
            <option value="local">本机离线多角色</option>
            <option value="magpie" disabled={status?.magpie?.speechModels?.length === 0}>
              {status?.magpie?.speechModels?.length === 0 ? 'Magpie · 未启用语音' : 'Magpie TTS'}
            </option>
            <option value="openai">OpenAI TTS</option>
          </select>
        </label>
        <label className="prod-inline-field">
          语速
          <select aria-label="批量配音语速" disabled={busy} value={speed} onChange={(e) => {
            setSpeed(+e.target.value)
            invalidate()
          }}>
            {[0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75].map((s) => (
              <option key={s} value={s}>
                {s}x
              </option>
            ))}
          </select>
        </label>
        <label className="prod-inline-field">
          音量
          <input
            type="number"
            aria-label="批量配音音量"
            disabled={busy}
            min={0}
            max={200}
            step={10}
            style={{ width: 68 }}
            value={volume}
            onChange={(e) => {
              setVolume(Math.max(0, Math.min(200, +e.target.value)))
              invalidate()
            }}
          />
          %
        </label>
        <label className="prod-inline-field">
          时长匹配
          <select
            aria-label="配音时长匹配"
            disabled={busy}
            value={durationMode}
            onChange={(e) => {
              setDurationMode(e.target.value as typeof durationMode)
              invalidate()
            }}
          >
            <option value="fit">自动变速匹配字幕</option>
            <option value="extend">按配音调整字幕时长</option>
            <option value="keep">保留配音原时长</option>
          </select>
        </label>
        <div className="grow" />
        <Button className="secondary small" disabled={busy} onClick={reloadSubtitles}>
          <RefreshCw size={13} />
          同步字幕
        </Button>
        <Button className="secondary small" disabled={busy} onClick={addCustomLine}>
          <Plus size={13} />
          加一行
        </Button>
      </div>

      <div className="dub-list">
        {lines.length === 0 ? (
          <div className="prod-empty">
            <Volume2 size={22} />
            <p>当前场景暂无字幕片段，可点击「加一行」手动输入台词，或先在逐字稿中生成字幕。</p>
          </div>
        ) : (
          lines.map((line, i) => (
            <div key={line.id} className="dub-row">
              <span className="time">{timecode(line.start, p.fps)}</span>
              <select
                aria-label={`第 ${i + 1} 句配音角色`}
                title={line.voice}
                disabled={busy}
                value={line.voice}
                onChange={(e) =>
                  setLines((prev) => prev.map((l) => (l.id === line.id ? { ...l, voice: e.target.value, status: 'idle', error: undefined } : l)))
                }
              >
                {voiceList.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
              <input
                aria-label={`第 ${i + 1} 句配音台词`}
                disabled={busy}
                className="grow"
                value={line.text}
                onChange={(e) =>
                  setLines((prev) => prev.map((l) => (l.id === line.id ? { ...l, text: e.target.value, status: 'idle', error: undefined } : l)))
                }
              />
              <span className={'dub-badge ' + line.status} title={line.error}>
                {line.status === 'idle'
                  ? '待合成'
                  : line.status === 'running'
                    ? '合成中'
                    : line.status === 'done'
                      ? '完成'
                      : '失败'}
              </span>
              <Tool
                icon={Trash2}
                label={`删除配音行 ${i + 1}`}
                disabled={busy}
                size={13}
                onClick={() => removeLine(line)}
              />
            </div>
          ))
        )}
      </div>

      <div className="prod-footer">
        <span className="text-xs text-[var(--muted)]">
          共 {lines.length} 条台词 · 支持本机离线多角色分配，生成后自动加入独立配音轨。
        </span>
        {busy && (
          <Button className="secondary" disabled={stopping} onClick={() => {
            stopAfterLine.current = true
            setStopping(true)
          }}>
            {stopping ? '正在等待本句完成…' : '本句完成后停止'}
          </Button>
        )}
        <Button className="primary" disabled={busy || !pending} onClick={() => void synthesizeAll()}>
          {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Mic size={14} />}
          {busy ? '正在批量合成…' : '批量合成配音并入轨'}
        </Button>
      </div>
    </div>
  )
}

/* ===========================
 * 5. Digital Human & Lip Sync Tab
 * =========================== */
const sampleMouths = '001234321000123321000012432100'

function PresenterTab({ visible, busy: analyzing, setBusy: setAnalyzing }: StudioTaskProps) {
  const p = useEditor((s) => s.project)
  const selected = useEditor((s) => s.selected)
  const tick = useEditor((s) => s.tick)
  const [style, setStyle] = useState<PresenterStyle>('host')
  const [expression, setExpression] = useState<PresenterExpression>('neutral')
  const [customAssetId, setCustomAssetId] = useState<string>('')
  const [previewMouth, setPreviewMouth] = useState<number>(2)
  const [mouths, setMouths] = useState(sampleMouths)
  const [sourceAssetId, setSourceAssetId] = useState<string>(() => {
    const current = allClips(p.tracks).find((c) => selected.includes(c.id))
    if (current?.kind === 'audio' || (current?.kind === 'video' && p.assets.find((a) => a.id === current.assetId)?.hasAudio))
      return current.assetId
    const first = p.assets.find((a) => a.kind === 'audio' || (a.kind === 'video' && a.hasAudio))
    return first?.id ?? ''
  })
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const imageAssets = useMemo(() => p.assets.filter((a) => a.kind === 'image'), [p.assets])
  const audioCapableAssets = useMemo(
    () => p.assets.filter((a) => a.kind === 'audio' || (a.kind === 'video' && a.hasAudio)),
    [p.assets],
  )
  const audioClip = useMemo(() => {
    const matches = allClips(p.tracks).filter(
      (c): c is Extract<Clip, { kind: 'audio' | 'video' }> =>
        (c.kind === 'audio' || c.kind === 'video') && c.assetId === sourceAssetId,
    )
    return matches.find((c) => selected.includes(c.id)) ?? matches.find((c) => c.start <= tick && tick < c.end) ?? matches[0]
  }, [p.tracks, selected, sourceAssetId, tick])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const controller = new AbortController()
    const ctx = canvas.getContext('2d', { alpha: true })!
    ctx.resetTransform()
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.translate(canvas.width / 2, canvas.height / 2)
    void paintPresenter(
      ctx,
      {
        id: 'preview',
        trackId: 'preview',
        kind: 'shape',
        version: 1,
        shape: 'rectangle',
        color: 'white',
        start: 0,
        end: SECOND,
        in: 0,
        out: SECOND,
        transform: initialTransform,
        presenter: {
          style,
          expression,
          ...(customAssetId ? { customAssetId } : {}),
          mouths,
        },
      },
      { width: 1080, height: 1080 },
      previewMouth,
      controller.signal,
    ).catch((error) => {
      if (!controller.signal.aborted) notify(error)
    })
    return () => controller.abort()
  }, [visible, style, expression, customAssetId, previewMouth, mouths])

  const analyzeAudio = async () => {
    if (!sourceAssetId) return notify('请先选择一个带声音的音频或视频素材')
    setAnalyzing(true)
    try {
      const raw = await window.lumia.speechMouths(sourceAssetId)
      const result = audioClip ? mouthsForClip(raw, audioClip) : raw
      setMouths(result)
      let silentFrames = 0
      for (const mouth of result) if (mouth === '0') silentFrames++
      const ratio = Math.round((silentFrames / result.length) * 100)
      const source = audioCapableAssets.find((a) => a.id === sourceAssetId)
      const method = source?.visemes ? '系统语音视素' : '音频能量'
      notify(`已完成口型同步分析（${method} · ${result.length} 帧 · 闭嘴 ${ratio}%）`, 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setAnalyzing(false)
    }
  }

  const smoothMouths = () => {
    const arr = mouths.split('').map(Number)
    const next = arr.map((v, i) => {
      if (v === 0) return 0
      const prev = arr[i - 1] ?? v
      const nxt = arr[i + 1] ?? v
      return Math.round(prev * 0.25 + v * 0.5 + nxt * 0.25)
    })
    setMouths(next.join(''))
    notify('已对口型序列执行平滑处理', 'ok')
  }

  const addToTimeline = () => {
    const audioAsset = audioCapableAssets.find((a) => a.id === sourceAssetId)
    const start = audioClip?.start ?? state().tick
    const length = audioClip
      ? audioClip.end - audioClip.start
      : audioAsset
        ? audioAsset.durationTicks
        : Math.max(2 * SECOND, Math.round((mouths.length / mouthRate) * SECOND))
    const ops = insert(p, 'shape', start, { boundary: 0 }, length)
    const last = ops.at(-1)
    if (last?.type === 'insert' && last.clip.kind === 'shape') {
      last.clip.transform = { ...initialTransform, x: 0.28, y: 0.14, scale: 0.72 }
      last.clip.presenter = {
        style,
        expression,
        ...(customAssetId ? { customAssetId } : {}),
        mouths: mouths || '0',
      }
      if (commit('添加数字人口型同步图层', ops, [last.clip.id])) {
        notify('已将透明背景数字人添加到时间线（可在属性面板随时修正表情和口型）', 'ok')
        set({ modal: null })
      }
    }
  }

  // Sample up to 60 visual mouth bars for preview & click-to-edit
  const sampleStep = Math.max(1, Math.ceil(mouths.length / 48))
  const sampled = useMemo(() => {
    const list: { index: number; value: number }[] = []
    for (let i = 0; i < mouths.length; i += sampleStep) {
      list.push({ index: i, value: Number(mouths[i] ?? '0') })
    }
    return list
  }, [mouths, sampleStep])

  if (!visible) return null

  return (
    <div className="prod-body">
      <div className="prod-two-col">
        <div className="presenter-preview-col">
          <div className="presenter-stage" title="棋盘格代表完全透明背景">
            <canvas ref={canvasRef} width={560} height={640} aria-label="数字人透明背景预览" />
          </div>
          <div className="flex items-center justify-center gap-1" role="group" aria-label="口型状态预览">
            {(['闭嘴 0', '微张 1', '中开 2', '大张 3', '圆唇 4'] as const).map((label, idx) => (
              <Button
                key={idx}
                className="small"
                aria-pressed={previewMouth === idx}
                onClick={() => setPreviewMouth(idx)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>

        <div className="prod-detail-col">
          <label className="prod-field">
            <span>内置二维角色</span>
            <select
              aria-label="选择数字人角色"
              value={style}
              onChange={(e) => {
                setStyle(presenterStyle.parse(e.target.value))
                setCustomAssetId('')
              }}
            >
              <option value="host">时尚主播（原创二维矢量）</option>
              <option value="cat">萌系猫咪（原创二维矢量）</option>
              <option value="robot">赛博小智（原创二维矢量）</option>
            </select>
          </label>
          <label className="prod-field">
            <span>角色表情</span>
            <select
              aria-label="选择数字人表情"
              value={expression}
              onChange={(e) => setExpression(presenterExpression.parse(e.target.value))}
            >
              <option value="neutral">自然微笑</option>
              <option value="happy">开心欢笑</option>
              <option value="surprised">惊讶张目</option>
              <option value="serious">专注认真</option>
              <option value="wink">俏皮眨眼</option>
            </select>
          </label>
          <label className="prod-field">
            <span>自定义透明角色</span>
            <select
              aria-label="自定义角色素材"
              value={customAssetId}
              onChange={(e) => setCustomAssetId(e.target.value)}
            >
              <option value="">不使用（采用上方内置角色）</option>
              {imageAssets.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </label>

          <div className="prod-section">
            <h4>音频驱动口型同步</h4>
            <div className="flex gap-2">
              <select
                aria-label="驱动口型音轨素材"
                className="grow"
                disabled={analyzing}
                value={sourceAssetId}
                onChange={(e) => {
                  setSourceAssetId(e.target.value)
                  setMouths(sampleMouths)
                }}
              >
                <option value="">请选择人声/配音素材</option>
                {audioCapableAssets.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
              <Button className="secondary small" disabled={analyzing || !sourceAssetId} onClick={() => void analyzeAudio()}>
                {analyzing ? <LoaderCircle size={13} className="animate-spin" /> : <Sparkles size={13} />}
                {analyzing ? '分析中…' : '音频驱动口型'}
              </Button>
            </div>
            <div className="mouth-strip" aria-label="口型开合曲线（点击手动修正）">
              {sampled.map((bar) => (
                <button
                  key={bar.index}
                  type="button"
                  className="mouth-bar"
                  disabled={analyzing}
                  title={`第 ${bar.index + 1} 帧：状态 ${bar.value}（点击循环切换 0–4）`}
                  onClick={() => {
                    const nextVal = (bar.value + 1) % 5
                    const chars = mouths.split('')
                    for (let k = bar.index; k < Math.min(chars.length, bar.index + sampleStep); k++) {
                      chars[k] = String(nextVal)
                    }
                    setMouths(chars.join(''))
                    setPreviewMouth(nextVal)
                  }}
                >
                  <i style={{ height: `${Math.max(12, bar.value * 24)}%` }} />
                </button>
              ))}
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-[var(--muted)]">
                静音停顿自动闭嘴（0），点击上方能量柱可手动修正局部口型。
              </span>
              <Button className="small" disabled={analyzing} onClick={smoothMouths}>
                平滑口型
              </Button>
            </div>
          </div>

          <div className="prod-footer">
            <span className="text-xs text-[var(--muted)]">导出 MP4 时自动渲染透明背景逐帧口型动画。</span>
            <Button className="primary" disabled={analyzing} onClick={addToTimeline}>
              <Check size={14} />
              添加到时间线
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ===========================
 * Main Production Studio Modal
 * =========================== */
type ProductionTab = 'multicam' | 'templates' | 'batch' | 'dubbing' | 'presenter'

export function ProductionStudioModal() {
  const initialTab = useEditor((s) => s.productionTab) ?? 'multicam'
  const [tab, setTab] = useState<ProductionTab>(initialTab)
  // Keep drafts for this dialog only. Inactive tabs release their DOM and media.
  const [opened, setOpened] = useState(() => new Set<ProductionTab>([initialTab]))
  const [busy, setBusy] = useState(false)
  const [templates, setTemplates] = useState<StoredTemplate[]>()
  const [templateError, setTemplateError] = useState('')
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [loadingTemplates, setLoadingTemplates] = useState(true)
  const needsTemplates = opened.has('templates') || opened.has('batch')

  useEffect(() => {
    if (!needsTemplates) return
    let active = true
    void loadStudioTemplates()
      .then((loaded) => {
        if (active) setTemplates(loaded)
      })
      .catch((error) => {
        if (active) setTemplateError('模板库读取失败。' + (error instanceof Error ? error.message : String(error)))
      })
      .finally(() => {
        if (active) setLoadingTemplates(false)
      })
    return () => { active = false }
  }, [needsTemplates, loadAttempt])

  const reloadTemplates = () => {
    setTemplateError('')
    setLoadingTemplates(true)
    setLoadAttempt((value) => value + 1)
  }

  const resolveTemplate = async (templateId: string) => {
    if (busy || loadingTemplates) return
    const project = state().project
    setBusy(true)
    try {
      const [entry] = await window.lumia.loadTemplates({ templateId, projectId: project.id })
      if (state().project !== project) throw Error('工程已变化，请重新选择模板')
      if (!entry) throw Error('模板已移除，请重新加载模板库')
      return entry
    } catch (error) {
      setTemplateError('模板读取失败。' + (error instanceof Error ? error.message : String(error)))
    } finally {
      setBusy(false)
    }
  }

  const updateTemplates = async (transform: (current: StoredTemplate[]) => StoredTemplate[]) => {
    if (!templates || templateError || loadingTemplates || busy) return false
    const next = transform(templates)
    if (next.length > 40) {
      notify('模板库已满，请先删除不再使用的模板')
      return false
    }
    setBusy(true)
    try {
      const { catalog } = await window.lumia.saveTemplates(next)
      setTemplates(catalog)
      return true
    } catch (error) {
      setTemplateError('模板库保存失败。' + (error instanceof Error ? error.message : String(error)))
      return false
    } finally {
      setBusy(false)
    }
  }

  const tabs: { id: ProductionTab; label: string; icon: typeof Camera }[] = [
    { id: 'multicam', label: '多机位剪辑', icon: Camera },
    { id: 'templates', label: '模板工程', icon: FileStack },
    { id: 'batch', label: '批量成片', icon: Copy },
    { id: 'dubbing', label: '智能配音', icon: Mic },
    { id: 'presenter', label: '数字人与口型', icon: Smile },
  ]

  return (
    <Modal title="专业创作工作台" className="modal-ai" closeDisabled={busy}>
      <div className="ai-tabs" role="tablist" aria-label="专业创作模块">
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            className="ai-tab flex items-center gap-1.5"
            disabled={busy && id !== tab}
            onClick={() => {
              if (!opened.has(id)) setOpened(new Set(opened).add(id))
              setTab(id)
            }}
          >
            <Icon size={14} />
            {label}
          </button>
        ))}
      </div>
      {opened.has('multicam') && (
        <MulticamTab visible={tab === 'multicam'} busy={busy} setBusy={setBusy} />
      )}
      {(tab === 'templates' || tab === 'batch') && templateError && (
        <div className="prod-toolbar" role="alert">
          <p className="min-w-0 flex-1 break-all text-xs">{templateError}</p>
          <Button className="small" onClick={reloadTemplates}>
            <RefreshCw size={14} />
            重新加载模板库
          </Button>
        </div>
      )}
      {tab === 'templates' && loadingTemplates && <p role="status">正在读取模板库…</p>}
      {opened.has('templates') && templates && (
        <TemplatesTab
          visible={tab === 'templates'}
          templates={templates}
          busy={busy}
          resolveTemplate={resolveTemplate}
          saving={busy || loadingTemplates || !!templateError}
          onSaveTemplates={updateTemplates}
        />
      )}
      {opened.has('batch') && (
        <BatchTab visible={tab === 'batch'} templates={templates ?? []} busy={busy} resolveTemplate={resolveTemplate} />
      )}
      {opened.has('dubbing') && (
        <DubbingTab visible={tab === 'dubbing'} busy={busy} setBusy={setBusy} />
      )}
      {opened.has('presenter') && (
        <PresenterTab visible={tab === 'presenter'} busy={busy} setBusy={setBusy} />
      )}
    </Modal>
  )
}
