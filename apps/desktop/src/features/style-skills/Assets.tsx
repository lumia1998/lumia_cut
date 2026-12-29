import { useEffect, useRef, useState } from 'react'
import { AudioLines, FileAudio, Layers3, Link2, Plus, Search, FolderOpen, Sparkles } from 'lucide-react'
import {
  SECOND,
  type BuiltinSfxItem,
  type Evidence,
  type SemanticHit,
  type SkillView,
} from '@lumia/core-schema'
import { Button, Tool, Modal } from '../../components/ui'
import { add, importLink, importMedia, isBusy, notify, set, state, useEditor } from '../editor/state'
import { TaskLine, soundName } from './Workshop'
import { addMedia, fileUrl, invokeStudio, studio, useFile, useStudio, failure } from './client'

function Sound({ src, name, place }: { src: string; name: string; place: () => void }) {
  return (
    <div className="sound-row">
      <div className="flex items-center gap-2">
        <FileAudio size={15} />
        <span className="truncate grow">{name}</span>
        <Tool icon={Plus} label={'添加音效 ' + name} onClick={place} />
      </div>
      <audio src={src} controls preload="none" />
    </div>
  )
}
export function SkillAssets() {
  const active = useStudio((s) => s.active)
  const skills = useStudio((s) => s.skills)
  const [view, show] = useState<SkillView>()
  const [loadError, setLoadError] = useState<string>()
  const [retrySeq, setRetrySeq] = useState(0)
  const [query, edit] = useState('')
  const [hits, results] = useState<Evidence[]>()
  const [item, select] = useState<string>()
  const searchSeq = useRef(0)
  useEffect(() => {
    searchSeq.current++
    show(undefined)
    setLoadError(undefined)
    edit('')
    results(undefined)
    select(undefined)
  }, [active?.id])
  useEffect(() => {
    let live = true
    if (active) {
      setLoadError(undefined)
      void invokeStudio({ action: 'assets', skillId: active.id }, undefined, true)
        .then((r) => {
          if (live) {
            setLoadError(undefined)
            show(r.library)
          }
        })
        .catch((err) => {
          if (live) {
            show(undefined)
            setLoadError(err instanceof Error ? err.message : String(err))
          }
          failure(err)
        })
    } else {
      show(undefined)
      setLoadError(undefined)
    }
    return () => {
      live = false
    }
  }, [active?.id, active?.revision, retrySeq])
  const mount = (skillId: string | null) => void studio({ action: 'attach', skillId })
  if (!active)
    return (
      <div className="studio-assets">
        <div className="empty">
          <Layers3 />
          未挂载风格技能
        </div>
        {skills.length > 0 && (
          <div className="flex flex-col gap-1">
            {skills.map((s) => (
              <div key={s.id} className="flex items-center justify-between gap-2 py-0.5">
                <span className="truncate">{s.name}</span>
                <Button className="small secondary" onClick={() => mount(s.id)}>
                  挂载
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  const loaded = view && view.manifest.id === active.id ? view : undefined
  return (
    <div className="studio-assets">
      <div className="flex items-center justify-between gap-2">
        <h3 className="truncate">{active.name}</h3>
        <Button className="small" onClick={() => mount(null)}>
          取消挂载
        </Button>
      </div>
      {skills.length > 1 && (
        <select
          aria-label="切换风格技能"
          value={active.id}
          onChange={(e) => mount(e.target.value)}
        >
          {skills.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      )}
      <p>{active.summary}</p>
      {!loaded ? (
        loadError ? (
          <div className="empty flex flex-col gap-2">
            <span>读取凭证失败：{loadError}</span>
            <Button className="small secondary" onClick={() => setRetrySeq((n) => n + 1)}>
              重试
            </Button>
          </div>
        ) : (
          <div className="empty">正在读取凭证</div>
        )
      ) : (
        <>
          <form
            className="sfx-tools"
            onSubmit={async (e) => {
              e.preventDefault()
              const seq = ++searchSeq.current
              const targetId = active.id
              const data = await studio({ action: 'retrieve', skillId: targetId, query, limit: 12 })
              if (data && searchSeq.current === seq) results(data.matches)
            }}
          >
            <input
              placeholder="检索凭证"
              aria-label="检索凭证"
              value={query}
              onChange={(e) => {
                searchSeq.current++
                edit(e.target.value)
                results(undefined)
              }}
            />
            <Tool type="submit" icon={Search} label="查找凭证" />
          </form>
          <TaskLine />
          {(hits ?? loaded.index).map((e) => {
            const number = active.evidenceIds.indexOf(e.id) + 1
            const expanded = item === e.id
            const anns = e.annotations ?? []
            return (
              <div key={e.id} className="skill-result">
                <button aria-expanded={expanded} onClick={() => select(expanded ? undefined : e.id)}>
                  <h3 className="truncate">
                    [{number}] {e.title}
                  </h3>
                  <p>{e.tags.join(' / ')}</p>
                </button>
                {expanded && (
                  <>
                    {e.previewClipPath && (
                      <video src={fileUrl(active.id, e.previewClipPath)} controls preload="metadata" />
                    )}
                    <p>{'notes' in e ? e.notes.userNote : e.note}</p>
                    <p>{'notes' in e ? e.notes.aiObservation : e.description}</p>
                    {anns.length > 0 && (
                      <div className="flex flex-col gap-1">
                        {anns.map((a) => (
                          <p key={a.id}>
                            {(a.atTicks / SECOND).toFixed(1)}s [{a.category}] {a.technique} {a.note}
                          </p>
                        ))}
                      </div>
                    )}
                    {e.previewClipPath && (
                      <Button className="secondary" onClick={() => useFile(active.id, e.id, e.previewClipPath!)}>
                        加入时间线
                      </Button>
                    )}
                    {e.extractedAssets.sfx.map((path) => (
                      <Sound
                        key={path}
                        name={soundName(path)}
                        src={fileUrl(active.id, path)}
                        place={() => useFile(active.id, e.id, path)}
                      />
                    ))}
                  </>
                )}
              </div>
            )
          })}
          {hits?.length === 0 && <p>没有匹配的凭证</p>}
        </>
      )}
    </div>
  )
}
export function SemanticAudio() {
  const sources = useEditor((s) => s.project.assets).filter((a) => a.hasAudio)
  const [id, select] = useState('')
  const [query, edit] = useState('')
  const [hits, show] = useState<SemanticHit[]>()
  const [builtin, setBuiltin] = useState<BuiltinSfxItem[]>([])
  const [addingSfx, setAddingSfx] = useState('')
  const busy = useStudio((s) => !!s.task)
  useEffect(() => {
    void window.lumia.builtinSfx().then(setBuiltin).catch(() => {})
  }, [])
  const search = async () => {
    const result = await studio({ action: 'search', query })
    if (!result?.hits) return
    show(result.hits)
  }
  const addBuiltin = async (item: BuiltinSfxItem) => {
    setAddingSfx(item.id)
    try {
      const { project } = state()
      const media = await window.lumia.useBuiltinSfx(item.id, project.settings.proxy)
      if (project.id !== state().project.id || project.sceneId !== state().project.sceneId)
        throw Error('工程或场景已更换，请重新添加音效')
      addMedia(media)
      notify('已添加内置音效 ' + item.name, 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setAddingSfx('')
    }
  }
  return (
    <div className="sound-tools">
      <form
        className="sfx-tools"
        onSubmit={(e) => {
          e.preventDefault()
          void search().catch(failure)
        }}
      >
        <input
          aria-label="语义搜索"
          placeholder="搜索声音，如掌声、人声"
          value={query}
          onChange={(e) => {
            edit(e.target.value)
            show(undefined)
          }}
        />
        <Tool type="submit" icon={Search} label="搜索声音" disabled={busy || !query.trim()} />
      </form>
      {sources.length > 0 && (
        <div className="sfx-tools">
          <select
            aria-label="索引素材"
            value={id || sources[0].id}
            onChange={(e) => select(e.target.value)}
          >
            {sources.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <Button
            className="secondary"
            disabled={busy}
            onClick={() => studio({ action: 'index', assetId: id || sources[0].id })}
          >
            <AudioLines size={14} />
            建索引
          </Button>
        </div>
      )}
      <TaskLine />
      {hits && (
        <div className="matches">
          {!hits.length && <p>暂无匹配，请先为本地音频建立索引</p>}
          {hits.map((h) => {
            const media = sources.find((a) => a.id === h.id)
            if (h.skillId && h.file)
              return (
                <Sound
                  key={h.skillId + h.file}
                  src={fileUrl(h.skillId, h.file)}
                  name={h.name + ' / ' + soundName(h.file)}
                  place={() => useFile(h.skillId!, h.id, h.file!)}
                />
              )
            if (!media) return null
            return (
              <Sound
                key={h.id}
                name={media.name}
                src={'lumia://preview/' + media.id}
                place={async () => {
                  if (media.kind === 'audio') return add(media, state().tick)
                  const result = await studio({ action: 'useSound', assetId: media.id })
                  if (result?.media) addMedia(result.media)
                }}
              />
            )
          })}
        </div>
      )}
      {builtin.length > 0 && (
        <details open>
          <summary className="flex items-center gap-1 cursor-pointer">
            <Sparkles size={13} />
            内置音效
          </summary>
          <div className="flex flex-col gap-1 mt-1">
            {builtin.map((item) => (
              <div key={item.id} className="flex items-center justify-between gap-2 py-0.5">
                <span className="truncate">
                  [{item.category}] {item.name} ({item.durationSeconds}s)
                </span>
                <Button
                  className="small secondary"
                  disabled={addingSfx === item.id}
                  onClick={() => void addBuiltin(item)}
                >
                  <Plus size={13} />
                  加入
                </Button>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  )
}
export function ImportDialog() {
  const [link, toggle] = useState(false)
  const [full, setFull] = useState(false)
  const [url, edit] = useState('')
  const [at, seek] = useState(0)
  const [span, length] = useState(10)
  const [cookies, check] = useState(false)
  const task = useStudio((s) => s.task)
  const busy = useEditor((s) => isBusy(s.job) || s.queueActive || s.restoring)
  const disabled = !!task || busy
  const [problem, error] = useState('')
  async function load(form: HTMLFormElement) {
    error('')
    try {
      const from = Math.round(at * SECOND)
      const source = { url: url.trim(), cookies }
      const imported = await importLink(() => invokeStudio(full
        ? { action: 'importFull', ...source }
        : { action: 'importRange', ...source, startTicks: from, endTicks: from + span * SECOND },
      ))
      if (imported && form.isConnected && state().modal === 'import') set({ modal: null })
    } catch (e) {
      error(e instanceof Error ? e.message : '链接导入失败，请使用本地导入')
    }
  }
  return (
    <Modal title="导入素材">
      <Button className="local-import" disabled={busy} onClick={() => importMedia()}>
        <FolderOpen size={24} />
        本地导入
      </Button>
      <Button className="secondary" aria-expanded={link} onClick={() => toggle(!link)}>
        <Link2 size={16} />
        链接导入
      </Button>
      {link && (
        <form
          className="link-form"
          onSubmit={(e) => {
            e.preventDefault()
            void load(e.currentTarget)
          }}
        >
          <input
            aria-label="视频链接"
            disabled={disabled}
            placeholder="B 站或 YouTube 链接"
            value={url}
            onChange={(e) => edit(e.target.value)}
          />
          <label>
            下载完整视频
            <input type="checkbox" disabled={disabled} checked={full} onChange={(e) => setFull(e.target.checked)} />
          </label>
          {full ? <p>取消后保留下载进度。在同一工程再次导入此链接时，支持续传的源会从断点继续。</p> : <>
          <label>
            起点（秒）
            <input
              type="number"
              min={0}
              max={86395}
              disabled={disabled}
              value={at}
              step={0.1}
              onChange={(e) => seek(+e.target.value)}
            />
          </label>
          <label>
            时长（秒，1–600）
            <input
              type="number"
              min={1}
              max={600}
              disabled={disabled}
              step={1}
              value={span}
              onChange={(e) => length(+e.target.value)}
            />
          </label>
          </>}
          <label>
            使用 cookies.txt
            <input type="checkbox" disabled={disabled} checked={cookies} onChange={(e) => check(e.target.checked)} />
          </label>
          <TaskLine />
          {problem && <p role="alert">{problem}</p>}
          <Button className="primary" disabled={disabled || !url.trim()}>
            {full ? '导入完整视频' : '导入选定片段'}
          </Button>
        </form>
      )}
    </Modal>
  )
}
