import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  BookmarkPlus,
  Bot,
  Check,
  Download,
  FileArchive,
  FileCode2,
  FileText,
  Film,
  FolderOpen,
  Layers3,
  Link2,
  ListVideo,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Tag,
  Trash2,
  X,
  Pin,
  Play,
  Scissors,
  Music2,
  SlidersHorizontal,
} from 'lucide-react'
import {
  SECOND,
  defaultStyleTuning,
  styleTrigger,
  styleTriggerLabels,
  techniqueCategory,
  type Evidence,
  type EvidenceIndex,
  type SkillView,
  type StyleRule,
  type StyleTuning,
  type StudioCommand,
  type TechniqueAnnotation,
  type TechniqueCategory,
} from '@lumia/core-schema'
import { Button, Tool } from '../../components/ui'
import { trackPointer } from '../../components/pointer'
import { describeAction } from '@lumia/editor-core'
import { notify, useEditor } from '../editor/state'
import { Copilot } from '../editor/Assistant'
import {
  change,
  failure,
  fileUrl,
  invokeStudio,
  saveDraft,
  studio,
  studioState,
  useFile,
  useStudio,
} from './client'

const fmt = (ticks: number) => {
  const wholeSec = Math.floor(ticks / SECOND)
  const tenths = Math.round((ticks % SECOND) / (SECOND / 10))
  const carry = tenths === 10 ? 1 : 0
  const total = wholeSec + carry
  const base = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
  return tenths > 0 && tenths < 10 ? `${base}.${tenths}` : base
}
const audioNames: Record<string, string> = {
  original: '原音',
  vocals: '人声',
  drums: '鼓',
  bass: '贝斯',
  other: '其他',
}
const categoryLabels: Record<TechniqueCategory, string> = {
  cut: '剪辑切点',
  transition: '转场',
  motion: '运镜/关键帧',
  text: '花字/字幕',
  sfx: '音效/卡点',
  color: '调色/滤镜',
  pacing: '节奏结构',
  other: '其他',
}
export const soundName = (file: string) => audioNames[file.split('-').at(-1)!.split('.')[0]] ?? '音效'
const identity = (view: SkillView) => ({ skillId: view.manifest.id, revision: view.manifest.revision })

export function TaskLine() {
  const task = useStudio((s) => s.task)
  if (!task) return null
  return (
    <div className="studio-task" role="status">
      <span className="truncate">{task.stage}</span>
      <progress value={task.progress} max={1} />
      <Tool icon={X} label="取消任务" onClick={() => window.lumia.stopStudio(task.id)} />
    </div>
  )
}
function SkillList({ back, select }: { back: () => void; select: (c: StudioCommand) => void }) {
  const { skills, view, active, task } = useStudio()
  const [name, edit] = useState('')
  const [creating, start] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [newName, setNewName] = useState('')
  const [removing, setRemoving] = useState('')
  return (
    <aside className="panel skill-list">
      <div className="panel-title">
        <h2>风格技能</h2>
        <div className="grow" />
        {view && (
          <>
            <Tool
              label="重命名技能"
              icon={Pencil}
              disabled={!!task}
              onClick={() => {
                setNewName(view.manifest.name)
                setRenaming(!renaming)
              }}
            />
            <Tool
              label="删除技能"
              icon={Trash2}
              disabled={!!task}
              onClick={() => setRemoving(view.manifest.id)}
            />
          </>
        )}
        <Tool label="新建风格技能" icon={Plus} onClick={() => start(true)} />
      </div>
      {view && removing === view.manifest.id && (
        <div className="problem">
          <span>删除此风格及全部切片？</span>
          <Button onClick={() => setRemoving('')}>取消</Button>
          <Button onClick={() => {
            setRemoving('')
            select({ action: 'delete', skillId: view.manifest.id })
          }}>确认删除</Button>
        </div>
      )}
      {renaming && view && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (newName.trim()) {
              select({ action: 'rename', ...identity(view), name: newName.trim() })
              setRenaming(false)
            }
          }}
        >
          <input
            aria-label="新技能名称"
            placeholder="新技能名称"
            maxLength={80}
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
          />
          <Button className="primary small" disabled={!newName.trim() || !!task}>
            改名
          </Button>
        </form>
      )}
      {(creating || !skills.length) && (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (name.trim()) {
              select({ action: 'create', name })
              edit('')
              start(false)
            }
          }}
        >
          <input
            aria-label="技能名称"
            placeholder="技能名称"
            maxLength={80}
            autoFocus={creating}
            value={name}
            onChange={(e) => edit(e.target.value)}
          />
          <Button className="primary small" disabled={!name.trim() || !!task}>
            新建
          </Button>
        </form>
      )}
      <div className="skill-rows">
        {skills.map((skill) => (
          <button
            key={skill.id}
            className="skill-row"
            disabled={!!task}
            aria-pressed={skill.id === view?.manifest.id}
            onClick={() => select({ action: 'load', skillId: skill.id })}
          >
            {active?.id === skill.id ? <Pin size={16} /> : <Layers3 size={16} />}
            <span className="truncate">{skill.name}</span>
            <span>{skill.evidenceIds.length}</span>
          </button>
        ))}
      </div>
      <div className="skill-foot">
        <Button disabled={!!task} onClick={() => select({ action: 'importRecipe' })}>
          <FileCode2 size={16} />
          导入配方 (YAML/JSON)
        </Button>
        <Button disabled={!!task} onClick={() => select({ action: 'import' })}>
          <FileArchive size={16} />
          导入技能包
        </Button>
        <Button onClick={back}>
          <ArrowLeft size={16} />
          返回剪辑台
        </Button>
      </div>
    </aside>
  )
}
function EvidenceCard({
  item,
  skillId,
  chosen,
  onClick,
}: {
  item: EvidenceIndex
  skillId: string
  chosen: boolean
  onClick: () => void
}) {
  const ref = useRef<HTMLButtonElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [visible, show] = useState(false)
  useEffect(() => {
    const element = ref.current!
    const observer = new IntersectionObserver((entries) => show(entries[0].isIntersecting), {
      root: element.closest('.evidence-wall'),
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const play = () => {
    if (video.current) void video.current.play().catch(() => {})
  }
  const pause = () => video.current?.pause()
  const techCount = item.annotations?.length ?? 0
  return (
    <button
      ref={ref}
      onPointerEnter={play}
      onFocus={play}
      onPointerLeave={pause}
      onBlur={pause}
      onClick={onClick}
      className="evidence-card"
      aria-pressed={chosen}
    >
      <div className="evidence-frame">
        {visible && item.previewClipPath ? (
          <video
            ref={video}
            muted
            playsInline
            loop
            preload="metadata"
            src={fileUrl(skillId, item.previewClipPath)}
            onLoadedMetadata={(e) => {
              if (ref.current?.matches(':hover,:focus')) play()
              else e.currentTarget.currentTime = 0.05
            }}
          />
        ) : (
          <div className="empty">
            <FileCode2 size={20} />
            <span>{techCount ? techCount + ' 条技巧' : '纯配方'}</span>
          </div>
        )}
        <span>{((item.source.endTicks - item.source.startTicks) / SECOND).toFixed(1)}s</span>
      </div>
      <strong className="truncate">{item.title}</strong>
      <span className="truncate">
        {item.tags.join(' / ') || item.note || item.source.platform}
        {techCount > 0 ? ` / ${techCount}技巧` : ''}
      </span>
    </button>
  )
}
function Wall({
  view,
  current,
  select,
}: {
  view?: SkillView
  current?: string
  select: (id: string) => void
}) {
  const [query, search] = useState('')
  const [tag, filter] = useState('')
  const items = view?.index ?? []
  const matched = items.filter(
    (e) =>
      (!tag || e.tags.includes(tag)) &&
      [
        e.title,
        e.note,
        e.description,
        ...e.tags,
        ...(e.annotations ?? []).map((a) => a.technique + ' ' + a.note),
      ]
        .join(' ')
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
  )
  const tags = [...new Set(items.flatMap((e) => e.tags))]
  const ref = useRef<HTMLDivElement>(null)
  const [layout, resize] = useState({ columns: 3, top: 0, height: 300 })
  useEffect(() => {
    const el = ref.current!
    const measure = () =>
      resize({
        columns: Math.max(2, Math.floor((el.clientWidth - 20) / 168)),
        top: el.scrollTop,
        height: el.clientHeight,
      })
    const obs = new ResizeObserver(measure)
    obs.observe(el)
    el.addEventListener('scroll', measure)
    return () => {
      obs.disconnect()
      el.removeEventListener('scroll', measure)
    }
  }, [])
  useEffect(() => {
    ref.current?.scrollTo(0, 0)
  }, [query, tag, view?.manifest.id])
  const rowHeight = 160
  const first = Math.max(0, Math.floor(layout.top / rowHeight) - 1)
  const last = first + Math.ceil(layout.height / rowHeight) + 3
  return (
    <section className="wall-panel">
      <div className="wall-head">
        <h2>凭证库</h2>
        <span>{matched.length}</span>
        <div className="grow" />
        {tags.length > 0 && (
          <select value={tag} onChange={(e) => filter(e.target.value)} aria-label="筛选标签">
            <option value="">全部标签</option>
            {tags.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </select>
        )}
        <div className="search-input">
          <Search size={14} />
          <input
            aria-label="搜索凭证"
            placeholder="搜索标题、标签、技巧或备注"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </div>
      </div>
      <div ref={ref} className="evidence-wall">
        {!matched.length ? (
          <div className="empty">
            <BookmarkPlus size={24} />
            {items.length ? '没有匹配的凭证' : '暂无凭证'}
          </div>
        ) : (
          <div
            style={{ height: Math.ceil(matched.length / layout.columns) * rowHeight, position: 'relative' }}
          >
            <div
              className="card-grid"
              style={{
                top: first * rowHeight,
                gridTemplateColumns: 'repeat(' + layout.columns + ',minmax(0,1fr))',
              }}
            >
              {matched.slice(first * layout.columns, last * layout.columns).map((e) => (
                <EvidenceCard
                  key={e.id}
                  item={e}
                  skillId={view!.manifest.id}
                  chosen={current === e.id}
                  onClick={() => select(e.id)}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
function Details({
  view,
  item,
  close,
  refresh,
  back,
}: {
  view: SkillView
  item: Evidence
  close: () => void
  refresh: (e: Evidence) => void
  back: () => void
}) {
  const draft = useStudio((s) => s.note)
  const record = view.index.find((e) => e.id === item.id)
  const title = draft?.title ?? record?.title ?? item.title
  const tags = draft?.tags ?? (record?.tags ?? item.tags).join('，')
  const note = draft?.body ?? record?.note ?? item.notes.userNote
  const edit = (field: 'title' | 'tags' | 'body', value: string) =>
    change((s) => ({ note: { ...s.note, id: item.id, [field]: value } }))
  const [sound, pick] = useState(item.extractedAssets.sfx[0])
  const task = useStudio((s) => s.task)
  const playerRef = useRef<HTMLVideoElement>(null)
  // Manual timepoint technique annotation inputs (parallel to AI learning!)
  const [techAt, setTechAt] = useState(0)
  const [techCat, setTechCat] = useState<TechniqueCategory>('transition')
  const [techName, setTechName] = useState('')
  const [techNote, setTechNote] = useState('')
  const [editing, setEditing] = useState<TechniqueAnnotation>()
  const durationSeconds = (item.source.endTicks - item.source.startTicks) / SECOND

  const useAsset = async (file: string) => {
    if (await useFile(view.manifest.id, item.id, file)) back()
  }
  const save = async () => {
    try {
      await saveDraft()
      notify('凭证已保存')
      close()
    } catch (error) {
      failure(error)
    }
  }
  const analyze = async (mode: 'all' | 'vlm' | 'local') => {
    try {
      await saveDraft()
      const result = await invokeStudio({
        action: 'analysis',
        ...identity(studioState().view!),
        evidenceId: item.id,
        mode,
      })
      if (result.item) refresh(result.item)
    } catch (error) {
      failure(error)
    }
  }
  const addManualAnnotation = async () => {
    if (!techName.trim()) return
    try {
      await saveDraft()
      const nextAnn: TechniqueAnnotation = {
        ...editing,
        id: editing?.id ?? crypto.randomUUID(),
        atTicks: Math.max(0, Math.round(Math.min(durationSeconds, techAt) * SECOND)),
        category: techCat,
        technique: techName.trim(),
        note: techNote.trim(),
        source: 'manual',
      }
      if (nextAnn.endTicks !== undefined && nextAnn.atTicks > nextAnn.endTicks) delete nextAnn.endTicks
      const nextList = [...item.annotations.filter((entry) => entry.id !== nextAnn.id), nextAnn].sort((a, b) => a.atTicks - b.atTicks)
      const result = await invokeStudio({
        action: 'annotate',
        ...identity(studioState().view!),
        evidenceId: item.id,
        annotations: nextList,
      })
      if (result.item) refresh(result.item)
      setTechName('')
      setTechNote('')
      setEditing(undefined)
    } catch (error) {
      failure(error)
    }
  }
  const removeAnnotation = async (annId: string) => {
    try {
      await saveDraft()
      const nextList = (item.annotations ?? []).filter((a) => a.id !== annId)
      const result = await invokeStudio({
        action: 'annotate',
        ...identity(studioState().view!),
        evidenceId: item.id,
        annotations: nextList,
      })
      if (result.item) refresh(result.item)
    } catch (error) {
      failure(error)
    }
  }
  const deleteThisEvidence = async () => {
    try {
      await invokeStudio({
        action: 'deleteEvidence',
        ...identity(studioState().view!),
        evidenceId: item.id,
      })
      close()
    } catch (error) {
      failure(error)
    }
  }
  return (
    <div className="evidence-detail">
      <div className="flex items-center justify-between gap-1">
        <h2>凭证详情</h2>
        <div className="flex items-center gap-1">
          <Tool icon={Trash2} label="删除凭证" disabled={!!task} onClick={() => void deleteThisEvidence()} />
          <Tool icon={X} label="关闭详情" onClick={() => void saveDraft().then(close).catch(failure)} />
        </div>
      </div>
      {item.previewClipPath && (
        <video
          ref={playerRef}
          src={fileUrl(view.manifest.id, item.previewClipPath)}
          controls
          playsInline
          preload="metadata"
          onTimeUpdate={(e) => setTechAt(Math.round(e.currentTarget.currentTime * 10) / 10)}
        />
      )}
      <p>
        {item.source.platform} / {fmt(item.source.startTicks)} – {fmt(item.source.endTicks)}
      </p>
      <input
        aria-label="凭证标题"
        value={title}
        disabled={!!task}
        onChange={(e) => edit('title', e.target.value)}
        maxLength={180}
      />
      <input
        aria-label="凭证标签"
        value={tags}
        disabled={!!task}
        placeholder="标签，用逗号分隔"
        onChange={(e) => edit('tags', e.target.value)}
      />
      <textarea
        aria-label="凭证备注"
        value={note}
        disabled={!!task}
        placeholder="记录剪辑节奏、转场或音效"
        maxLength={4000}
        onChange={(e) => edit('body', e.target.value)}
      />
      <div className="flex justify-between gap-2">
        {item.previewClipPath && (
          <Button disabled={!!task} onClick={() => useAsset(item.previewClipPath!)}>
            加入剪辑台
          </Button>
        )}
        <Button className="primary small" disabled={!!task || !title.trim()} onClick={save}>
          保存凭证
        </Button>
      </div>

      <h3>技巧标注</h3>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1">
          <input
            type="number"
            aria-label="技巧时间点(秒)"
            min={0}
            max={durationSeconds}
            step={0.01}
            style={{ width: 68 }}
            value={techAt}
            onChange={(e) => setTechAt(+e.target.value)}
          />
          <Button
            className="small"
            title="取当前播放器时间"
            onClick={() => setTechAt(Math.round((playerRef.current?.currentTime ?? 0) * 100) / 100)}
          >
            取当前点
          </Button>
          <select
            aria-label="技巧分类"
            className="grow"
            value={techCat}
            onChange={(e) => setTechCat(e.target.value as TechniqueCategory)}
          >
            {techniqueCategory.options.map((cat) => (
              <option key={cat} value={cat}>
                {categoryLabels[cat]}
              </option>
            ))}
          </select>
        </div>
        <div className="flex gap-1">
          <input
            aria-label="技巧名称"
            className="grow"
            placeholder="如：闪白转场、缩放卡点 115%"
            value={techName}
            onChange={(e) => setTechName(e.target.value)}
          />
          <Button
            className="secondary small"
            disabled={!!task || !techName.trim()}
            onClick={() => void addManualAnnotation()}
          >
            <Tag size={13} />
            {editing ? '确认标注' : '打标'}
          </Button>
        </div>
        <input
          aria-label="技巧说明"
          placeholder="可选补充参数或心得"
          value={techNote}
          onChange={(e) => setTechNote(e.target.value)}
        />
        {(item.annotations ?? []).map((a) => (
          <div key={a.id} className="flex items-center justify-between gap-1 text-xs py-1 border-t border-[var(--slate-4)]">
            <button
              className="text-left truncate grow"
              onClick={() => {
                if (playerRef.current) playerRef.current.currentTime = a.atTicks / SECOND
              }}
            >
              <strong>{(a.atTicks / SECOND).toFixed(2)}s</strong> [{categoryLabels[a.category]}/{a.source === 'manual' ? '人工' : 'AI'}] {a.technique}
              {a.note ? ' / ' + a.note : ''}
            </button>
            <Tool icon={Pencil} label="修正技巧" size={12} onClick={() => {
              setEditing(a)
              setTechAt(a.atTicks / SECOND)
              setTechCat(a.category)
              setTechName(a.technique)
              setTechNote(a.note)
            }} />
            <Tool icon={X} label="删除标注" size={12} onClick={() => void removeAnnotation(a.id)} />
          </div>
        ))}
      </div>

      {item.previewClipPath && (
        <>
          <div className="flex items-center justify-between gap-1">
            <h3>AI 辅助学习（可选）</h3>
            <div className="flex gap-1">
              <Button className="small secondary" disabled={!!task} onClick={() => void analyze('vlm')}>
                视觉蒸馏
              </Button>
              <Button className="small" disabled={!!task} onClick={() => void analyze('all')}>
                {item.notes.aiObservation ? '全量重析' : '全量分析'}
              </Button>
            </div>
          </div>
          {item.visualSummary && <p>{item.visualSummary}</p>}
          <p>{item.notes.aiObservation}</p>
        </>
      )}
      {item.cuts.length > 0 && (
        <p>切点 {item.cuts.map((t) => (t / SECOND).toFixed(2) + 's').join(' / ')}</p>
      )}
      {item.transitions.length > 0 && (
        <p>转场候选 {item.transitions.map((t) => (t / SECOND).toFixed(2) + 's').join(' / ')}</p>
      )}
      {item.speech && <p className="speech">{item.speech}</p>}
      {sound && (
        <>
          <h3>音轨</h3>
          <div className="stem-list">
            {item.extractedAssets.sfx.map((file) => (
              <Button key={file} aria-pressed={sound === file} onClick={() => pick(file)}>
                {soundName(file)}
              </Button>
            ))}
          </div>
          <audio src={fileUrl(view.manifest.id, sound)} controls preload="none" />
          <div className="flex gap-2">
            <Button className="secondary grow" disabled={!!task} onClick={() => useAsset(sound)}>
              <Music2 size={15} />
              加入音轨
            </Button>
            <Button
              className="secondary"
              disabled={!!task}
              onClick={() =>
                studio({ action: 'indexStem', skillId: view.manifest.id, evidenceId: item.id, file: sound })
              }
            >
              建立索引
            </Button>
            <Tool
              icon={Download}
              label="导出音轨"
              disabled={!!task}
              onClick={() =>
                studio({
                  action: 'exportStem',
                  skillId: view.manifest.id,
                  evidenceId: item.id,
                  file: sound,
                })
              }
            />
          </div>
        </>
      )}
    </div>
  )
}
function Outline({ view, select }: { view: SkillView; select: (id: string) => void }) {
  const { draft, active, task } = useStudio()
  const loaded = view.manifest
  const profile = loaded.profile
  const quality = profile?.quality
  const [tuning, setTuning] = useState<StyleTuning>(() => ({ ...defaultStyleTuning, ...(loaded.tuning ?? {}) }))
  useEffect(() => {
    setTuning({ ...defaultStyleTuning, ...(loaded.tuning ?? {}) })
  }, [loaded.id, loaded.revision])

  async function saveTuning(nextTuning = tuning, overrideRules?: StyleRule[]) {
    try {
      await saveDraft()
      const current = studioState().view!
      await invokeStudio({
        action: 'updateStyle',
        ...identity(current),
        author: current.manifest.author ?? '',
        license: current.manifest.license ?? 'All rights reserved',
        rules: overrideRules ?? current.manifest.profile?.rules ?? [],
        tuning: nextTuning,
      })
    } catch (error) {
      failure(error)
    }
  }

  async function saveRules(form: HTMLFormElement) {
    const data = new FormData(form)
    try {
      await saveDraft()
      const current = studioState().view!
      const rules = (profile?.rules ?? []).map((rule, index) => {
        const rawExclude = String(data.get('exclude-' + index) ?? '').trim()
        const offsetMs = Number(data.get('offset-' + index) ?? rule.timing?.offsetMs ?? 0)
        const durationMs = Number(data.get('dur-' + index) ?? rule.timing?.durationMs ?? 240)
        return {
          ...rule,
          enabled: data.has('rule-' + index),
          cooldownMs: Number(data.get('gap-' + index)) * 1000,
          trigger: (data.get('trigger-' + index) as StyleRule['trigger']) ?? rule.trigger,
          maxPerMinute: Number(data.get('limit-' + index) ?? rule.maxPerMinute),
          timing: {
            offsetMs: Number.isFinite(offsetMs) ? Math.max(-3000, Math.min(3000, offsetMs)) : 0,
            durationMs: Number.isFinite(durationMs) ? Math.max(40, Math.min(10000, durationMs)) : 240,
          },
          exclude: rawExclude
            ? rawExclude.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean).slice(0, 16)
            : [],
        }
      })
      await invokeStudio({
        action: 'updateStyle',
        ...identity(current),
        author: String(data.get('author')),
        license: String(data.get('license')),
        rules,
        tuning,
      })
    } catch (error) {
      failure(error)
    }
  }
  const operation = async (action: 'summarize' | 'export' | 'exportShare' | 'attach' | 'exportYaml' | 'exportJson') => {
    try {
      await saveDraft()
      const current = studioState().view!
      if (action === 'attach')
        await invokeStudio({ action, skillId: active?.id === loaded.id ? null : loaded.id })
      else if (action === 'export') await invokeStudio({ action, skillId: loaded.id })
      else if (action === 'exportShare') await invokeStudio({ action: 'exportShare', skillId: loaded.id })
      else if (action === 'exportYaml')
        await invokeStudio({ action: 'exportRecipe', skillId: loaded.id, format: 'yaml' })
      else if (action === 'exportJson')
        await invokeStudio({ action: 'exportRecipe', skillId: loaded.id, format: 'json' })
      else await invokeStudio({ action, ...identity(current) })
    } catch (error) {
      failure(error)
    }
  }
  return (
    <div className="outline-editor">
      <div className="panel-title">
        <FileText size={16} />
        <h2>风格总纲</h2>
        <div className="grow" />
        <Button
          className="small"
          disabled={draft === undefined || !!task}
          onClick={() => void saveDraft().catch(failure)}
        >
          <Check size={14} />
          保存
        </Button>
      </div>
      {quality && (
        <section className="p-2 rounded-md border border-[var(--slate-5)] bg-[var(--base)] flex flex-col gap-1.5 text-xs">
          <div className="flex items-center justify-between">
            <strong>学习质量评分</strong>
            <span className="ai-chip">
              稳定性 {Math.round(quality.stabilityScore * 100)}%
              {quality.holdoutValidated ? ' · 留出已验证' : ' · 待多片验证'}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1 text-[var(--muted)]">
            <span>已分析视频：{quality.analyzedVideos} 条</span>
            <span>有效时长：{quality.effectiveSeconds}s</span>
            <span>已确认技巧：{quality.confirmedTechniques} 项</span>
            <span>跨视频复用：{quality.crossVideoRecurring} 项</span>
            <span>可执行规则：{Math.round(quality.executableRatio * 100)}%</span>
            <span>平均镜长：{profile?.meanShot}s</span>
          </div>
          {quality.weakEvidenceRules.length > 0 && (
            <p className="text-[11px] text-amber-400">
              证据不足规则（{quality.weakEvidenceRules.length}）：{quality.weakEvidenceRules.slice(0, 4).join('、')}
            </p>
          )}
          {quality.conflictingRules.length > 0 && (
            <p className="text-[11px] text-red-400">
              冲突提示：{quality.conflictingRules[0].ruleA} 与 {quality.conflictingRules[0].ruleB}（{quality.conflictingRules[0].reason}）
            </p>
          )}
        </section>
      )}
      {profile && (
        <details className="style-rules" open>
          <summary>风格直观调节（无需编辑 YAML）</summary>
          <div className="flex flex-col gap-2 mt-2 text-xs">
            <label className="flex items-center justify-between gap-2">
              <span>风格强度 ({tuning.intensity}%)</span>
              <input
                type="range"
                aria-label="风格强度调节"
                min={0}
                max={100}
                value={tuning.intensity}
                onChange={(e) => setTuning((t) => ({ ...t, intensity: +e.target.value }))}
              />
            </label>
            <div className="flex items-center justify-between gap-1">
              <span>剪辑节奏</span>
              <div className="flex gap-1">
                {([
                  ['relaxed', '舒缓'],
                  ['balanced', '适中'],
                  ['tight', '紧凑'],
                ] as const).map(([val, label]) => (
                  <Button
                    key={val}
                    className="small"
                    aria-pressed={tuning.pacing === val}
                    onClick={() => setTuning((t) => ({ ...t, pacing: val }))}
                  >
                    {label}
                  </Button>
                ))}
              </div>
            </div>
            <label className="flex items-center justify-between gap-2">
              <span>转场频率 ({tuning.transitionFreq}%)</span>
              <input
                type="range"
                aria-label="转场频率"
                min={0}
                max={100}
                value={tuning.transitionFreq}
                onChange={(e) => setTuning((t) => ({ ...t, transitionFreq: +e.target.value }))}
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span>音效密度 ({tuning.sfxDensity}%)</span>
              <input
                type="range"
                aria-label="音效密度"
                min={0}
                max={100}
                value={tuning.sfxDensity}
                onChange={(e) => setTuning((t) => ({ ...t, sfxDensity: +e.target.value }))}
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={tuning.subtitleEmphasis}
                  onChange={(e) => setTuning((t) => ({ ...t, subtitleEmphasis: e.target.checked }))}
                />
                字幕强调 ({tuning.subtitleIntensity}%)
              </span>
              <input
                type="range"
                aria-label="字幕强调强度"
                min={0}
                max={100}
                disabled={!tuning.subtitleEmphasis}
                value={tuning.subtitleIntensity}
                onChange={(e) => setTuning((t) => ({ ...t, subtitleIntensity: +e.target.value }))}
              />
            </label>
            <label className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={tuning.cameraZoom}
                  onChange={(e) => setTuning((t) => ({ ...t, cameraZoom: e.target.checked }))}
                />
                镜头缩放 ({Math.round(tuning.zoomAmplitude * 100)}%)
              </span>
              <input
                type="range"
                aria-label="镜头缩放幅度"
                min={100}
                max={140}
                disabled={!tuning.cameraZoom}
                value={Math.round(tuning.zoomAmplitude * 100)}
                onChange={(e) => setTuning((t) => ({ ...t, zoomAmplitude: +e.target.value / 100 }))}
              />
            </label>
            <div className="flex flex-wrap gap-3">
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={tuning.preserveNaturalPauses}
                  onChange={(e) => setTuning((t) => ({ ...t, preserveNaturalPauses: e.target.checked }))}
                />
                保留自然停顿
              </label>
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={tuning.preserveOriginalColor}
                  onChange={(e) => setTuning((t) => ({ ...t, preserveOriginalColor: e.target.checked }))}
                />
                保留原始色彩
              </label>
            </div>
            {profile.rules.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-1 border-t border-[var(--slate-4)]">
                {profile.rules.map((rule, idx) => (
                  <button
                    key={rule.id ?? idx}
                    type="button"
                    className="ai-chip"
                    style={{ opacity: rule.enabled ? 1 : 0.45 }}
                    title={`${rule.triggerContext ?? styleTriggerLabels[rule.trigger]} · 置信度 ${Math.round(rule.confidence * 100)}%`}
                    onClick={() => {
                      const nextRules = profile.rules.map((r, i) => (i === idx ? { ...r, enabled: !r.enabled } : r))
                      void saveTuning(tuning, nextRules)
                    }}
                  >
                    {rule.enabled ? '✓ ' : '○ '}
                    {rule.name ?? describeAction(rule.action)}
                    {rule.stability === 'weak' ? ' (弱)' : ''}
                  </button>
                ))}
              </div>
            )}
            <Button className="primary small" disabled={!!task} onClick={() => void saveTuning()}>
              保存风格调节
            </Button>
          </div>
        </details>
      )}
      <textarea
        aria-label="技能总纲"
        value={draft ?? view.markdown}
        disabled={!!task}
        maxLength={150000}
        onChange={(e) => change({ draft: e.target.value })}
        onKeyDown={(e) => {
          if (e.ctrlKey && e.key === 's') {
            e.preventDefault()
            e.stopPropagation()
            void saveDraft().catch(failure)
          }
        }}
      />
      {profile && (
        <details className="style-rules">
          <summary>高级规则编辑器 {profile.rules.length} 项 / {profile.sources} 个来源</summary>
          <p>{profile.samples} 条凭证，平均镜长 {profile.meanShot} 秒，人工标注 {profile.manualCount} 条</p>
          <form key={loaded.id + loaded.revision} onSubmit={(event) => {
            event.preventDefault()
            void saveRules(event.currentTarget)
          }}>
            {profile.rules.map((rule, index) => (
              <div key={rule.id ?? index} className="style-rule">
                <label>
                  <input type="checkbox" name={'rule-' + index} defaultChecked={rule.enabled} />
                  <strong>{rule.name ?? describeAction(rule.action)}</strong>
                  <span> · {describeAction(rule.action)}</span>
                </label>
                <label>触发场景
                  <select name={'trigger-' + index} defaultValue={rule.trigger}>
                    {styleTrigger.options.map((tr) => (
                      <option key={tr} value={tr}>
                        {styleTriggerLabels[tr]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>偏移(ms)
                  <input type="number" name={'offset-' + index} min={-3000} max={3000} step={10} defaultValue={rule.timing?.offsetMs ?? 0} />
                </label>
                <label>时长(ms)
                  <input type="number" name={'dur-' + index} min={40} max={10000} step={20} defaultValue={rule.timing?.durationMs ?? 240} />
                </label>
                <label>每分钟上限
                  <input type="number" name={'limit-' + index} min={1} max={150} required defaultValue={rule.maxPerMinute} />次
                </label>
                <label>最小间隔
                  <input type="number" name={'gap-' + index} min={0} max={120} step="any"
                    defaultValue={rule.cooldownMs / 1000} />秒
                </label>
                <label>排除条件
                  <input name={'exclude-' + index} maxLength={200} defaultValue={(rule.exclude ?? []).join(', ')} placeholder="如 short_shot, already_zoomed" />
                </label>
                <div>
                  {rule.evidenceIds.length
                    ? `统计置信度 ${Math.round(rule.confidence * 100)}% · ${rule.sourceCount ?? 1}片 · ${rule.stability === 'stable' ? '稳定规律' : rule.stability === 'emerging' ? '新兴技巧' : '弱证据'}`
                    : '总纲指定'}
                  {rule.evidenceIds.slice(0, 4).map((id) =>
                    loaded.evidenceIds.includes(id) && <button type="button" key={id} onClick={() => select(id)}>
                      [{loaded.evidenceIds.indexOf(id) + 1}]
                    </button>)}
                </div>
              </div>
            ))}
            <label>作者<input name="author" maxLength={120} defaultValue={loaded.author ?? ''} /></label>
            <label>配方许可<input name="license" maxLength={80} defaultValue={loaded.license ?? 'All rights reserved'} /></label>
            <Button type="submit" disabled={!!task}>保存规则与署名</Button>
          </form>
        </details>
      )}
      <h3>凭证索引</h3>
      <div className="evidence-index">
        {view.index.map((e, i) => (
          <button key={e.id} onClick={() => select(e.id)}>
            <span>{String(i + 1).padStart(2, '0')}</span>
            <span className="truncate">{e.title}</span>
            <span className="truncate">{e.tags.join(' / ')}</span>
          </button>
        ))}
      </div>
      <div className="outline-actions">
        <Button
          className="secondary"
          disabled={!view.index.length || !!task}
          onClick={() => operation('summarize')}
        >
          <Sparkles size={15} />
          重新汇总总纲
        </Button>
        <Button className="secondary" disabled={!!task} onClick={() => operation('exportYaml')}>
          <FileCode2 size={15} />
          导出 YAML
        </Button>
        <Button className="secondary" disabled={!!task} onClick={() => operation('exportJson')}>
          JSON
        </Button>
      </div>
      <div className="outline-actions">
        <Button className="secondary" title="工坊公开分享包（不含参考视频、原声、音轨与逐字稿）" disabled={!!task} onClick={() => operation('exportShare')}>
          <FileArchive size={15} />
          公开分享包
        </Button>
        <Button className="secondary" title="包含参考切片、音轨与逐字稿的完整技能备份" disabled={!!task} onClick={() => operation('export')}>
          <Download size={15} />
          导出技能包
        </Button>
        <Button disabled={!!task} className="primary" onClick={() => operation('attach')}>
          <Pin size={15} />
          {active?.id === loaded.id ? '取消挂载' : '挂载到剪辑台'}
        </Button>
      </div>
    </div>
  )
}
function Source({
  select,
  refresh,
}: {
  select: (item: Evidence) => void
  refresh: (item: Evidence) => void
}) {
  const { source, playlist, task, view } = useStudio()
  const assets = useEditor((s) => s.project.assets).filter((a) => a.kind === 'video')
  const [url, editUrl] = useState(source?.url ?? '')
  const [cookies, authorize] = useState(false)
  const [start, position] = useState(source?.offset ?? 0)
  const [span, length] = useState(10 * SECOND)
  const [title, rename] = useState('')
  const [autoAnalyze, setAutoAnalyze] = useState(false)
  const batchFiles = useRef<HTMLInputElement>(null)
  const [batch, setBatch] = useState('')
  const stopBatch = useRef(false)
  const [playTick, setPlayTick] = useState(0)
  const video = useRef<HTMLVideoElement>(null)
  const scrubberRef = useRef<HTMLDivElement>(null)
  const pendingSpan = useRef<number | undefined>(undefined)
  const busy = !!task || !!batch
  const limit = source?.duration ?? 0
  const end = Math.min(limit, start + span)
  useEffect(() => {
    const nextOffset = source?.offset ?? 0
    position(nextOffset)
    setPlayTick(nextOffset)
    const maxAvail = Math.max(5 * SECOND, (source?.duration ?? 10 * SECOND) - nextOffset)
    const carried = pendingSpan.current
    pendingSpan.current = undefined
    if (carried !== undefined) {
      length(Math.min(15 * SECOND, Math.max(5 * SECOND, Math.min(maxAvail, carried))))
    } else {
      length(Math.min(10, Math.floor(maxAvail / SECOND)) * SECOND)
    }
    rename('')
  }, [source?.id])
  const startScrub = (mode: 'move' | 'left' | 'right') => (e: React.PointerEvent) => {
    if (e.button !== 0 || !source || limit <= 0 || !scrubberRef.current) return
    e.preventDefault()
    e.stopPropagation()
    const rect = scrubberRef.current.getBoundingClientRect()
    const originX = e.clientX
    const initStart = start
    const initSpan = span
    const minSpan = 5 * SECOND
    const maxSpan = Math.min(15 * SECOND, limit)
    const move = (ev: PointerEvent) => {
      const deltaTicks = Math.round(((ev.clientX - originX) / Math.max(1, rect.width)) * limit)
      if (mode === 'move') {
        const nextStart = Math.max(0, Math.min(limit - initSpan, initStart + deltaTicks))
        position(nextStart)
      } else if (mode === 'left') {
        const fixedEnd = Math.min(limit, initStart + initSpan)
        const nextStart = Math.max(0, Math.min(fixedEnd - minSpan, Math.max(fixedEnd - maxSpan, initStart + deltaTicks)))
        position(nextStart)
        length(fixedEnd - nextStart)
      } else {
        const nextSpan = Math.max(minSpan, Math.min(maxSpan, Math.min(limit - initStart, initSpan + deltaTicks)))
        length(nextSpan)
      }
    }
    trackPointer(e.pointerId, move, (event) => {
      if (!event) {
        position(initStart)
        length(initSpan)
      }
    })
  }
  const loadLink = async (at: number, targetUrl?: string, carriedSpan?: number) => {
    pendingSpan.current = carriedSpan
    try {
      const result = await studio({ action: 'link', url: (targetUrl ?? url).trim(), cookies, at })
      if (!result?.reference) pendingSpan.current = undefined
      return result
    } catch (error) {
      pendingSpan.current = undefined
      throw error
    }
  }
  const loadPlaylist = () => studio({ action: 'playlist', url: url.trim(), cookies })
  const jump = (at: number, endAt?: number) => {
    if (!source) return
    const next = Math.min(Math.max(0, at), limit - 5 * SECOND)
    position(next)
    if (endAt !== undefined && endAt > next) {
      const nextSpan = Math.min(15 * SECOND, Math.max(5 * SECOND, Math.min(limit - next, endAt - next)))
      length(nextSpan)
    }
    if (
      video.current &&
      next >= source.offset &&
      Number.isFinite(video.current.duration) &&
      next - source.offset < video.current.duration * SECOND
    )
      video.current.currentTime = (next - source.offset) / SECOND
  }
  const save = async () => {
    if (!view || !source) return
    try {
      await saveDraft()
      const current = studioState().view!
      const result = await invokeStudio({
        action: 'capture',
        ...identity(current),
        referenceId: source.id,
        startTicks: start,
        endTicks: end,
        title: title.trim() || source.name.slice(0, 145) + ' ' + fmt(start),
        tags: [],
        note: '',
      })
      if (!result.item || !result.skill) return
      select(result.item)
      rename('')
      // AI analysis is strictly optional & parallel to manual tagging!
      if (autoAnalyze) {
        const analyzed = await invokeStudio({
          action: 'analysis',
          ...identity(result.skill),
          evidenceId: result.item.id,
          mode: 'all',
        })
        if (analyzed.item) refresh(analyzed.item)
      }
    } catch (error) {
      failure(error)
    }
  }
  const highlight = async () => {
    if (!source) return
    const result = await studio({ action: 'recommend', referenceId: source.id })
    if (result?.candidates && !result.candidates.length && !result.notice)
      notify('未找到明显的高光，可手动选择区间')
  }
  const load = (file?: File) => studio({ action: 'reference' }, file)
  const learn = async (entries: (File | string | undefined)[]) => {
    if (!view || busy) return
    stopBatch.current = false
    let completed = 0
    try {
      await saveDraft()
      for (const [index, entry] of entries.entries()) {
        if (stopBatch.current) break
        setBatch('学习中 ' + (index + 1) + ' / ' + entries.length)
        const reference = typeof entry === 'string'
          ? (await invokeStudio({ action: 'link', url: entry, cookies, at: 0 })).reference
          : entry ? (await invokeStudio({ action: 'reference' }, entry)).reference : source
        if (!reference || stopBatch.current) break
        const current = studioState().view!
        const learned = await invokeStudio({ action: 'learn', ...identity(current), referenceId: reference.id, count: 4 })
        if ((learned.completed ?? 0) > 0) completed++
      }
      if (completed > 1) notify('已学习 ' + completed + ' 条参考视频', 'ok')
    } catch (error) {
      await invokeStudio({ action: 'load', skillId: view.manifest.id }, undefined, true).catch(failure)
      failure(error)
    } finally { setBatch('') }
  }
  return (
    <section
      className="reference"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        if (e.dataTransfer.files.length > 1) void learn(Array.from(e.dataTransfer.files))
        else if (e.dataTransfer.files.length) void load(e.dataTransfer.files[0])
      }}
    >
      <form
        className="source-bar"
        onSubmit={(e) => {
          e.preventDefault()
          void loadLink(0)
        }}
      >
        <Button type="button" className="secondary" disabled={busy} onClick={() => load()}>
          <FolderOpen size={16} />
          本地视频
        </Button>
        <input type="file" hidden multiple accept="video/*" ref={batchFiles} onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          if (files.length) void learn(files)
        }} />
        {batch ? <Button type="button" onClick={() => {
          stopBatch.current = true
          if (task) void window.lumia.stopStudio(task.id)
        }}>停止 {batch}</Button> :
          <Button type="button" disabled={!view || busy} onClick={() => batchFiles.current?.click()}>批量学习</Button>}
        {!!assets.length && (
          <select
            value=""
            aria-label="选择工程视频"
            onChange={(e) => void studio({ action: 'reference', assetId: e.target.value })}
          >
            <option disabled value="">
              工程素材
            </option>
            {assets.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        )}
        <div className="search-input grow">
          <Link2 size={15} />
          <input
            aria-label="视频链接"
            placeholder="粘贴 B 站 / YouTube 视频或作者合集链接"
            value={url}
            onChange={(e) => editUrl(e.target.value)}
          />
        </div>
        <Tool
          icon={SlidersHorizontal}
          label="使用 cookies.txt"
          aria-pressed={cookies}
          onClick={() => authorize(!cookies)}
        />
        <Tool
          icon={ListVideo}
          label="解析合集/作者视频列表"
          disabled={busy || !url.trim()}
          onClick={() => void loadPlaylist()}
        />
        <Button type="submit" className="secondary" disabled={busy || !url.trim()}>
          载入
        </Button>
      </form>
      {cookies && <p>载入时选择 cookies.txt</p>}
      {playlist.length > 0 && (
        <div className="candidate-row">
          <Button disabled={busy || !view} onClick={() => void learn(playlist.map((entry) => entry.url))}>学习合集</Button>
          {playlist.map((entry) => (
            <Button
              key={entry.url}
              className="small"
              onClick={() => {
                editUrl(entry.url)
                void loadLink(0, entry.url)
              }}
            >
              <Play size={12} />
              {entry.title.slice(0, 26)}
            </Button>
          ))}
        </div>
      )}
      <div className="ref-player">
        {source ? (
          <video
            key={source.preview ?? source.id}
            ref={video}
            controls
            preload="auto"
            src={'lumia://reference/' + source.preview}
            onLoadedMetadata={(e) => {
              if (start > source.offset && start - source.offset < e.currentTarget.duration * SECOND)
                e.currentTarget.currentTime = (start - source.offset) / SECOND
            }}
            onTimeUpdate={(e) => setPlayTick(source.offset + Math.round(e.currentTarget.currentTime * SECOND))}
            onError={() => notify('预览失败，请重新载入本地文件')}
          />
        ) : (
          <button className="empty" onClick={() => load()} disabled={busy}>
            <Film size={34} />
            <h2>拖入参考视频</h2>
            <span>拖入多条视频可批量提炼风格</span>
          </button>
        )}
      </div>
      {source && limit > 0 && (
        <div
          ref={scrubberRef}
          className="range-scrubber"
          aria-label="可视化切片区间"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest('.range-window, .range-pin')) return
            const rect = e.currentTarget.getBoundingClientRect()
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
            jump(Math.round(ratio * limit))
          }}
        >
          <div className="range-playhead" style={{ left: `${Math.min(100, (playTick / limit) * 100)}%` }} />
          {source.candidates.map((c) => (
            <button
              key={c.at}
              type="button"
              className="range-pin"
              style={{ left: `${Math.min(100, (c.at / limit) * 100)}%` }}
              title={`${c.source === 'ai' ? 'AI 审美高光' : '本地候选'} ${fmt(c.at)}${c.end ? '–' + fmt(c.end) : ''} · ${c.reason}${c.note ? '\n' + c.note : ''}`}
              onClick={(e) => {
                e.stopPropagation()
                jump(c.at, c.end)
                const desiredEnd = c.end && c.end > c.at ? c.end : Math.min(limit, c.at + 5 * SECOND)
                const inLoadedPreview = source.full || (c.at >= source.offset && desiredEnd <= source.offset + 15 * SECOND)
                if (source.url && !inLoadedPreview) {
                  void loadLink(c.at, source.url, c.end && c.end > c.at ? c.end - c.at : undefined)
                }
              }}
            />
          ))}
          <div
            className="range-window"
            style={{
              left: `${(start / limit) * 100}%`,
              width: `${Math.max(2, ((end - start) / limit) * 100)}%`,
            }}
            onPointerDown={startScrub('move')}
            title={`拖拽移动 5–15 秒学习区间（${fmt(start)} → ${fmt(end)}）`}
          >
            <i className="range-handle left" onPointerDown={startScrub('left')} title="拖拽调整起点" />
            <span>{((end - start) / SECOND).toFixed(1)}s</span>
            <i className="range-handle right" onPointerDown={startScrub('right')} title="拖拽调整时长" />
          </div>
        </div>
      )}
      {source && (
        <>
          <div className="range-line">
            <span className="truncate">{source.name}</span>
            <span className="time">{fmt(limit)}</span>
            <div className="grow" />
            <Button
              className="small"
              onClick={() => jump(Math.round((video.current?.currentTime ?? 0) * SECOND) + source.offset)}
            >
              设为起点
            </Button>
            {source.url && !source.full && (
              <Button disabled={busy} onClick={() => void loadLink(start, source.url, span)}>
                预览此段
              </Button>
            )}
          </div>
          <div className="range-line">
            <label>
              起点（秒）
              <input
                type="number"
                min={0}
                max={(limit - 5 * SECOND) / SECOND}
                step={0.1}
                value={+(start / SECOND).toFixed(3)}
                onChange={(e) => jump(Math.round(+e.target.value * SECOND))}
              />
            </label>
            <input
              className="grow"
              type="range"
              aria-label="凭证起点"
              min={0}
              max={limit - 5 * SECOND}
              step={1200}
              value={start}
              onChange={(e) => jump(+e.target.value)}
            />
            <label>
              时长
              <select value={Math.min(span, limit - start)} onChange={(e) => length(+e.target.value)}>
                {Array.from({ length: 11 }, (_, i) => i + 5)
                  .filter((s) => s * SECOND <= limit - start)
                  .map((s) => (
                    <option key={s} value={s * SECOND}>
                      {s} 秒
                    </option>
                  ))}
                {span < limit - start && span % SECOND !== 0 && (
                  <option value={span}>{(span / SECOND).toFixed(1)} 秒</option>
                )}
                {(limit - start) % SECOND !== 0 && limit - start < 15 * SECOND && (
                  <option value={limit - start}>{((limit - start) / SECOND).toFixed(2)} 秒</option>
                )}
              </select>
            </label>
            <span className="time">到 {fmt(end)}</span>
          </div>
          {source.candidates.length > 0 && (
            <div className="candidate-row">
              {source.candidates.map((c) => (
                <Button
                  key={c.at}
                  title={c.note ? `${c.reason}\n${c.note}` : c.reason}
                  aria-pressed={start === c.at}
                  onClick={() => {
                    jump(c.at, c.end)
                    const desiredEnd = c.end && c.end > c.at ? c.end : Math.min(limit, c.at + 5 * SECOND)
                    const inLoadedPreview = source.full || (c.at >= source.offset && desiredEnd <= source.offset + 15 * SECOND)
                    if (source.url && !inLoadedPreview) {
                      void loadLink(c.at, source.url, c.end && c.end > c.at ? c.end - c.at : undefined)
                    }
                  }}
                >
                  {c.source === 'ai' ? <Sparkles size={12} /> : <Play size={12} />}
                  {fmt(c.at)} {c.reason}
                </Button>
              ))}
            </div>
          )}
        </>
      )}
      <div className="source-actions">
        <input
          aria-label="片段名称"
          maxLength={180}
          placeholder="片段名称"
          value={title}
          onChange={(e) => rename(e.target.value)}
        />
        <label className="flex items-center gap-1 text-xs shrink-0" title="勾选后保存凭证时自动运行 AI 分析；不勾选则快速保存直接手动打标">
          <input
            type="checkbox"
            checked={autoAnalyze}
            onChange={(e) => setAutoAnalyze(e.target.checked)}
          />
          自动 AI 分析
        </label>
        <Button disabled={busy || !source || !view} onClick={() => void learn([undefined])}>
          自动提炼
        </Button>
        <Button
          disabled={busy || !source}
          onClick={highlight}
          title="由多模态 AI 通看视频按剪辑审美挑选高光区间（Magpie Gemini 支持原生视频直传，GPT 自动使用带时间戳 3×3 高清故事板）"
        >
          <Sparkles size={15} />
          AI 审美高光
        </Button>
        <Button
          className="primary"
          disabled={!view || !source || busy || end - start < 5 * SECOND}
          onClick={save}
        >
          <Scissors size={15} />
          保存为凭证
        </Button>
      </div>
    </section>
  )
}
export function Workshop({ back }: { back: () => void }) {
  const { view, skills, source, task, failure: problem } = useStudio()
  const [item, detail] = useState<Evidence>()
  const [sideTab, setSideTab] = useState<'outline' | 'chat'>('outline')
  const refresh = (updated: Evidence) =>
    detail((previous) => (previous?.id === updated.id ? updated : previous))
  const switchTo = async (command: StudioCommand) => {
    try {
      await saveDraft()
      const result = await invokeStudio(command)
      if (result.skill || command.action === 'delete') detail(undefined)
    } catch (error) {
      failure(error)
    }
  }
  useEffect(() => {
    if (!studioState().view && !studioState().task && skills.length)
      void switchTo({ action: 'load', skillId: skills[0].id })
  }, [skills])
  const select = async (id: string) => {
    if (!view || task) return
    try {
      await saveDraft()
      const result = await invokeStudio({ action: 'evidence', skillId: view.manifest.id, evidenceId: id })
      detail(result.item)
      setSideTab('outline')
    } catch (error) {
      failure(error)
    }
  }
  return (
    <div
      className="workshop studio"
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.ctrlKey && e.key.toLowerCase() === 's') {
          e.preventDefault()
          void saveDraft().catch(failure)
        }
      }}
    >
      <SkillList back={back} select={switchTo} />
      <div className="panel studio-center">
        <div className="studio-guide" aria-label="风格学习三步指南">
          <span className={source ? 'done' : 'cur'}>导入参考视频</span>
          <span aria-hidden>→</span>
          <span className={view && view.index.length ? 'done' : source ? 'cur' : ''}>
            自动提炼或手动标注
          </span>
          <span aria-hidden>→</span>
          <span>应用风格或分享配方</span>
        </div>
        <Source select={(e) => { detail(e); setSideTab('outline') }} refresh={refresh} />
        <TaskLine />
        {problem && (
          <div className="problem" role="alert">
            <span>{problem}</span>
            <Tool icon={X} label="关闭提示" onClick={() => change({ failure: undefined })} />
          </div>
        )}
        <Wall view={view} current={item?.id} select={select} />
      </div>
      <aside className="panel">
        <div className="segmented" style={{ margin: '10px 12px 0' }}>
          <Button aria-pressed={sideTab === 'outline'} onClick={() => setSideTab('outline')}>
            <FileText size={14} />
            {item ? '凭证打标' : '总纲与导出'}
          </Button>
          <Button aria-pressed={sideTab === 'chat'} onClick={() => setSideTab('chat')}>
            <Bot size={14} />
            AI 学习对话
          </Button>
        </div>
        {sideTab === 'chat' ? (
          <Copilot
            scope="workshop"
            workshop={{
              skillId: view?.manifest.id,
              referenceId: source?.id,
              evidenceId: item?.id,
            }}
          />
        ) : !view ? (
          <div className="empty">
            <Layers3 size={28} />
            新建或导入一个风格技能
          </div>
        ) : item ? (
          <Details
            key={item.id}
            view={view}
            item={item}
            close={() => detail(undefined)}
            refresh={refresh}
            back={back}
          />
        ) : (
          <Outline view={view} select={select} />
        )}
      </aside>
    </div>
  )
}
