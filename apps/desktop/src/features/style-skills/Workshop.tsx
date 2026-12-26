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
  techniqueCategory,
  type Evidence,
  type EvidenceIndex,
  type SkillView,
  type StudioCommand,
  type TechniqueAnnotation,
  type TechniqueCategory,
} from '@lumia/core-schema'
import { Button, Tool } from '../../components/ui'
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
  const seconds = Math.floor(ticks / SECOND)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((n) => String(n).padStart(2, '0'))
    .join(':')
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
  return (
    <aside className="panel skill-list">
      <div className="panel-title">
        <h2>我的风格技能</h2>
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
              onClick={() => select({ action: 'delete', skillId: view.manifest.id })}
            />
          </>
        )}
        <Tool label="新建风格技能" icon={Plus} onClick={() => start(true)} />
      </div>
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
        {techCount > 0 ? ` · ${techCount}技巧` : ''}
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
        id: crypto.randomUUID(),
        atTicks: Math.max(0, Math.round(techAt * SECOND)),
        category: techCat,
        technique: techName.trim(),
        note: techNote.trim(),
        source: 'manual',
      }
      const nextList = [...(item.annotations ?? []), nextAnn].sort((a, b) => a.atTicks - b.atTicks)
      const result = await invokeStudio({
        action: 'annotate',
        ...identity(studioState().view!),
        evidenceId: item.id,
        annotations: nextList,
      })
      if (result.item) refresh(result.item)
      setTechName('')
      setTechNote('')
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

      <h3>手动时间点打标（与 AI 学习平行）</h3>
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1">
          <input
            type="number"
            aria-label="技巧时间点(秒)"
            min={0}
            max={15}
            step={0.1}
            style={{ width: 68 }}
            value={techAt}
            onChange={(e) => setTechAt(+e.target.value)}
          />
          <Button
            className="small"
            title="取当前播放器时间"
            onClick={() => setTechAt(Math.round((playerRef.current?.currentTime ?? 0) * 10) / 10)}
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
            打标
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
              <strong>{(a.atTicks / SECOND).toFixed(1)}s</strong> [{categoryLabels[a.category]}/{a.source}] {a.technique}
              {a.note ? ' · ' + a.note : ''}
            </button>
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
  const operation = async (action: 'summarize' | 'export' | 'attach' | 'exportYaml' | 'exportJson') => {
    try {
      await saveDraft()
      const current = studioState().view!
      if (action === 'attach')
        await invokeStudio({ action, skillId: active?.id === loaded.id ? null : loaded.id })
      else if (action === 'export') await invokeStudio({ action, skillId: loaded.id })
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
        <h2>SKILL.md</h2>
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
      {loaded.summary && <p>{loaded.summary}</p>}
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
        <Button className="secondary" disabled={!!task} onClick={() => operation('export')}>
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
  const [playTick, setPlayTick] = useState(0)
  const video = useRef<HTMLVideoElement>(null)
  const scrubberRef = useRef<HTMLDivElement>(null)
  const busy = !!task
  const limit = source?.duration ?? 0
  const end = Math.min(limit, start + span)
  useEffect(() => {
    position(source?.offset ?? 0)
    setPlayTick(source?.offset ?? 0)
    length(
      Math.min(10, Math.floor(((source?.duration ?? 10 * SECOND) - (source?.offset ?? 0)) / SECOND)) *
        SECOND,
    )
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
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', () => window.removeEventListener('pointermove', move), { once: true })
  }
  const loadLink = (at: number, targetUrl?: string) =>
    studio({ action: 'link', url: (targetUrl ?? url).trim(), cookies, at })
  const loadPlaylist = () => studio({ action: 'playlist', url: url.trim(), cookies })
  const jump = (at: number) => {
    if (!source) return
    const next = Math.min(Math.max(0, at), limit - 5 * SECOND)
    position(next)
    if (video.current && next >= source.offset && next - source.offset < video.current.duration * SECOND)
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
  return (
    <section
      className="reference"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        if (e.dataTransfer.files.length) void load(e.dataTransfer.files[0])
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
            key={source.id}
            ref={video}
            controls
            preload="auto"
            src={'lumia://reference/' + source.preview}
            onTimeUpdate={(e) => setPlayTick(source.offset + Math.round(e.currentTarget.currentTime * SECOND))}
            onError={() => notify('预览失败，请重新载入本地文件')}
          />
        ) : (
          <button className="empty" onClick={() => load()} disabled={busy}>
            <Film size={34} />
            <h2>拖入参考视频</h2>
            <span>选取 5 至 15 秒保存为凭证（可手动打标、AI 蒸馏或在右侧用自然语言学习）</span>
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
              title={`高光候选 ${fmt(c.at)} · ${c.reason}`}
              onClick={(e) => {
                e.stopPropagation()
                jump(c.at)
                if (source.url) void loadLink(c.at)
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
            {source.url && (
              <Button disabled={busy} onClick={() => loadLink(start)}>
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
                  title={c.reason}
                  aria-pressed={start === c.at}
                  onClick={() => {
                    jump(c.at)
                    if (source.url) void loadLink(c.at)
                  }}
                >
                  <Play size={12} />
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
        <Button disabled={busy || !source} onClick={highlight}>
          <Sparkles size={15} />
          AI 推荐高光候选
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
          <span className={source ? 'done' : 'cur'}>① 导入博主视频或链接</span>
          <span aria-hidden>→</span>
          <span className={view && view.index.length ? 'done' : source ? 'cur' : ''}>
            ② 拖动区间手动打标 / 右侧 AI 对话学技巧
          </span>
          <span aria-hidden>→</span>
          <span>③ 导出 YAML 分享或挂载到剪辑台一键套用</span>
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
