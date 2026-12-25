import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  BookmarkPlus,
  Check,
  Download,
  FileArchive,
  FileText,
  Film,
  FolderOpen,
  Layers3,
  Link2,
  Plus,
  Search,
  Sparkles,
  X,
  Pin,
  Play,
  Scissors,
  Music2,
  SlidersHorizontal,
} from 'lucide-react'
import {
  SECOND,
  type Evidence,
  type EvidenceIndex,
  type SkillView,
  type StudioCommand,
} from '@lumia/core-schema'
import { Button, Tool } from '../../components/ui'
import { notify, useEditor } from '../editor/state'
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
  return (
    <aside className="panel skill-list">
      <div className="panel-title">
        <h2>我的风格技能</h2>
        <div className="grow" />
        <Tool label="新建风格技能" icon={Plus} onClick={() => start(true)} />
      </div>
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
        {visible && (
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
        )}
        <span>{((item.source.endTicks - item.source.startTicks) / SECOND).toFixed(1)}s</span>
      </div>
      <strong className="truncate">{item.title}</strong>
      <span className="truncate">{item.tags.join(' / ') || item.note || item.source.platform}</span>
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
      [e.title, e.note, e.description, ...e.tags]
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
            placeholder="搜索标题、标签或备注"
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
  const record = view.index.find((e) => e.id === item.id)!
  const title = draft?.title ?? record.title
  const tags = draft?.tags ?? record.tags.join('，')
  const note = draft?.body ?? record.note
  const edit = (field: 'title' | 'tags' | 'body', value: string) =>
    change((s) => ({ note: { ...s.note, id: item.id, [field]: value } }))
  const [sound, pick] = useState(item.extractedAssets.sfx[0])
  const task = useStudio((s) => s.task)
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
  const analyze = async () => {
    try {
      await saveDraft()
      const result = await invokeStudio({
        action: 'analysis',
        ...identity(studioState().view!),
        evidenceId: item.id,
      })
      if (result.item) refresh(result.item)
    } catch (error) {
      failure(error)
    }
  }
  return (
    <div className="evidence-detail">
      <div className="flex items-center justify-between">
        <h2>凭证详情</h2>
        <Tool icon={X} label="关闭详情" onClick={() => void saveDraft().then(close).catch(failure)} />
      </div>
      <video
        src={fileUrl(view.manifest.id, item.previewClipPath)}
        controls
        playsInline
        preload="metadata"
      />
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
      <div className="flex justify-between">
        <Button disabled={!!task} onClick={() => useAsset(item.previewClipPath)}>
          加入剪辑台
        </Button>
        <Button className="primary small" disabled={!!task || !title.trim()} onClick={save}>
          保存凭证
        </Button>
      </div>
      <div className="flex items-center justify-between">
        <h3>片段分析</h3>
        <Button disabled={!!task} onClick={analyze}>
          {item.notes.aiObservation ? '重新分析' : '开始分析'}
        </Button>
      </div>
      <p>{item.notes.aiObservation}</p>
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
  const operation = async (action: 'summarize' | 'export' | 'attach') => {
    try {
      await saveDraft()
      const current = studioState().view!
      if (action === 'attach')
        await invokeStudio({ action, skillId: active?.id === loaded.id ? null : loaded.id })
      else if (action === 'export') await invokeStudio({ action, skillId: loaded.id })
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
        <Button className="secondary" disabled={!!task} onClick={() => operation('export')}>
          <Download size={15} />
          导出技能包
        </Button>
      </div>
      <Button disabled={!!task} className="primary" onClick={() => operation('attach')}>
        <Pin size={15} />
        {active?.id === loaded.id ? '取消挂载' : '挂载到剪辑台'}
      </Button>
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
  const { source, task, view } = useStudio()
  const assets = useEditor((s) => s.project.assets).filter((a) => a.kind === 'video')
  const [url, editUrl] = useState(source?.url ?? '')
  const [cookies, authorize] = useState(false)
  const [start, position] = useState(source?.offset ?? 0)
  const [span, length] = useState(10 * SECOND)
  const [title, rename] = useState('')
  const video = useRef<HTMLVideoElement>(null)
  const busy = !!task
  const limit = source?.duration ?? 0
  const end = Math.min(limit, start + span)
  useEffect(() => {
    position(source?.offset ?? 0)
    length(
      Math.min(10, Math.floor(((source?.duration ?? 10 * SECOND) - (source?.offset ?? 0)) / SECOND)) *
        SECOND,
    )
    rename('')
  }, [source?.id])
  const loadLink = (at: number) => studio({ action: 'link', url: url.trim(), cookies, at })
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
      const analyzed = await invokeStudio({
        action: 'analysis',
        ...identity(result.skill),
        evidenceId: result.item.id,
      })
      if (analyzed.item) refresh(analyzed.item)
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
            placeholder="粘贴 B 站或 YouTube 链接"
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
        <Button type="submit" className="secondary" disabled={busy || !url.trim()}>
          载入
        </Button>
      </form>
      {cookies && <p>载入时选择 cookies.txt</p>}
      <div className="ref-player">
        {source ? (
          <video
            key={source.id}
            ref={video}
            controls
            preload="auto"
            src={'lumia://reference/' + source.preview}
            onError={() => notify('预览失败，请重新载入本地文件')}
          />
        ) : (
          <button className="empty" onClick={() => load()} disabled={busy}>
            <Film size={34} />
            <h2>拖入参考视频</h2>
            <span>选取 5 至 15 秒保存为凭证</span>
          </button>
        )}
      </div>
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
  const { view, skills, task, failure: problem } = useStudio()
  const [item, detail] = useState<Evidence>()
  const refresh = (updated: Evidence) =>
    detail((previous) => (previous?.id === updated.id ? updated : previous))
  const switchTo = async (command: StudioCommand) => {
    try {
      await saveDraft()
      const result = await invokeStudio(command)
      if (result.skill) detail(undefined)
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
      <div className="studio-center panel">
        <Source select={detail} refresh={refresh} />
        <TaskLine />
        {!task && problem && (
          <div className="problem">
            <span>{problem}</span>
            <Tool label="关闭错误" icon={X} onClick={() => change({ failure: undefined })} />
          </div>
        )}
        <Wall key={view?.manifest.id} view={view} current={item?.id} select={select} />
      </div>
      <aside className="panel studio-side">
        {view ? (
          item && view.manifest.evidenceIds.includes(item.id) ? (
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
          )
        ) : (
          <div className="empty">
            <FileText size={28} />
            新建或导入技能后编辑总纲
          </div>
        )}
      </aside>
    </div>
  )
}
