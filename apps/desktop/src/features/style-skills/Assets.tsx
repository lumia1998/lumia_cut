import { useEffect, useState } from 'react'
import { AudioLines, FileAudio, Layers3, Link2, Plus, Search, FolderOpen } from 'lucide-react'
import { SECOND, type Evidence, type SemanticHit, type SkillView } from '@lumia/core-schema'
import { Button, Tool, Modal } from '../../components/ui'
import { add, commit, importMedia, set, state, useEditor } from '../editor/state'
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
  const [view, show] = useState<SkillView>()
  const [query, edit] = useState('')
  const [hits, results] = useState<Evidence[]>()
  const [item, select] = useState<string>()
  useEffect(() => {
    let live = true
    if (active)
      void invokeStudio({ action: 'assets', skillId: active.id }, undefined, true)
        .then((r) => {
          if (live) show(r.library)
        })
        .catch(failure)
    return () => {
      live = false
    }
  }, [active?.id, active?.revision])
  if (!active)
    return (
      <div className="empty">
        <Layers3 />
        未挂载风格技能
      </div>
    )
  if (!view) return <div className="empty">正在读取凭证</div>
  return (
    <div className="studio-assets">
      <h3>{active.name}</h3>
      <p>{active.summary}</p>
      <form
        className="sfx-tools"
        onSubmit={async (e) => {
          e.preventDefault()
          const data = await studio({ action: 'retrieve', skillId: active.id, query, limit: 12 })
          if (data) results(data.matches)
        }}
      >
        <input
          placeholder="检索凭证"
          aria-label="检索凭证"
          value={query}
          onChange={(e) => {
            edit(e.target.value)
            results(undefined)
          }}
        />
        <Tool type="submit" icon={Search} label="查找凭证" />
      </form>
      <TaskLine />
      {(hits ?? view.index).map((e) => {
        const number = active.evidenceIds.indexOf(e.id) + 1
        const expanded = item === e.id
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
                <video src={fileUrl(active.id, e.previewClipPath)} controls preload="metadata" />
                <p>{'notes' in e ? e.notes.userNote : e.note}</p>
                <p>{'notes' in e ? e.notes.aiObservation : e.description}</p>
                <Button className="secondary" onClick={() => useFile(active.id, e.id, e.previewClipPath)}>
                  加入时间线
                </Button>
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
    </div>
  )
}
export function SemanticAudio() {
  const sources = useEditor((s) => s.project.assets).filter((a) => a.hasAudio)
  const [id, select] = useState('')
  const [query, edit] = useState('')
  const [hits, show] = useState<SemanticHit[]>()
  const busy = useStudio((s) => !!s.task)
  const search = async () => {
    const result = await studio({ action: 'search', query })
    if (!result?.hits) return
    show(result.hits)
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
    </div>
  )
}
export function ImportDialog() {
  const [link, toggle] = useState(false)
  const [url, edit] = useState('')
  const [at, seek] = useState(0)
  const [span, length] = useState(10)
  const [cookies, check] = useState(false)
  const task = useStudio((s) => s.task)
  const [problem, error] = useState('')
  async function load() {
    error('')
    try {
      const from = Math.round(at * SECOND)
      const { media } = await invokeStudio({
        action: 'importRange',
        url: url.trim(),
        startTicks: from,
        endTicks: from + span * SECOND,
        cookies,
      })
      if (media) {
        if (!state().project.assets.some((a) => a.hash === media.hash))
          commit('导入链接片段', [{ type: 'addAsset', asset: media }])
        set({ modal: null })
      }
    } catch (e) {
      error(e instanceof Error ? e.message : '链接导入失败，请使用本地导入')
    }
  }
  return (
    <Modal title="导入素材">
      <Button className="local-import" onClick={() => importMedia()}>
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
            void load()
          }}
        >
          <input
            aria-label="视频链接"
            placeholder="B 站或 YouTube 链接"
            value={url}
            onChange={(e) => edit(e.target.value)}
          />
          <label>
            起点（秒）
            <input
              type="number"
              min={0}
              max={86395}
              value={at}
              step={0.1}
              onChange={(e) => seek(+e.target.value)}
            />
          </label>
          <label>
            时长（秒）
            <input
              type="number"
              min={5}
              max={15}
              step={1}
              value={span}
              onChange={(e) => length(+e.target.value)}
            />
          </label>
          <label>
            使用 cookies.txt
            <input type="checkbox" checked={cookies} onChange={(e) => check(e.target.checked)} />
          </label>
          <TaskLine />
          {problem && <p role="alert">{problem}</p>}
          <Button className="primary" disabled={!!task || !url.trim()}>
            导入选定片段
          </Button>
        </form>
      )}
    </Modal>
  )
}
