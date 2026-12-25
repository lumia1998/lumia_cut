import { useState } from 'react'
import {
  AudioLines,
  Captions,
  FileImage,
  FileMusic,
  Film,
  FolderOpen,
  Grid2X2,
  Layers3,
  List,
  MessageSquareText,
  Plus,
  Search,
  Shapes,
  Square,
  Type,
  Upload,
  X,
} from 'lucide-react'
import { SECOND, type MediaAsset } from '@lumia/core-schema'
import { Button, MediaArt, Tool, Waveform } from '../../components/ui'
import { add, importMedia, isBusy, set, useEditor } from './state'

const pages = [
  { name: '素材与抓片', label: '素材', icon: FolderOpen },
  { name: '逐字稿', label: '逐字稿', icon: Captions },
  { name: '音效与 BGM', label: '音频', icon: AudioLines },
  { name: '特效与贴纸', label: '元素', icon: Shapes },
  { name: '高能与批注', label: '批注', icon: MessageSquareText },
  { name: '技能资产', label: '技能', icon: Layers3 },
]
const icons = { video: Film, image: FileImage, audio: FileMusic }
function AssetCard({ asset }: { asset: MediaAsset }) {
  const version = useEditor((s) => s.mediaVersion)
  const Icon = icons[asset.kind]
  const seconds = Math.ceil(asset.durationTicks / SECOND)
  return (
    <button
      className={'asset ' + asset.kind}
      title={asset.name}
      aria-label={'添加 ' + asset.name}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'copy'
        event.dataTransfer.setData('application/x-lumia', asset.id)
        set({ draggingAsset: asset })
      }}
      onDragEnd={() => set({ draggingAsset: undefined })}
      onClick={() => add(asset)}
    >
      <div className="thumb">
        {asset.thumbnail ? (
          <img src={'lumia://thumbnail/' + asset.id + '?v=' + version} alt="" draggable={false} />
        ) : (
          <Waveform peaks={asset.waveform ?? []} />
        )}
        {asset.kind !== 'image' && (
          <span className="duration">
            {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
          </span>
        )}
        <span className="asset-plus">
          <Plus size={14} />
        </span>
      </div>
      <div className="asset-name">
        <Icon size={14} />
        <span className="truncate">{asset.name}</span>
      </div>
    </button>
  )
}
import {TranscriptPanel} from './Assistant'
import {EffectTools} from './Effects'
import {SemanticAudio,SkillAssets} from '../style-skills/Assets'
export function Library() {
  const [index, change] = useState(0)
  const [list, toggle] = useState(false)
  const [query, search] = useState('')
  const [showSearch, setSearch] = useState(false)
  const [over, drop] = useState(false)
  const p = useEditor((s) => s.project)
  const busy = useEditor((s) => isBusy(s.job))
  const assets = p.assets.filter(
    (a) => (index !== 2 || a.kind === 'audio') && a.name.toLowerCase().includes(query.toLowerCase()),
  )
  const browsing = index === 0 || index === 2
  return (
    <section className="panel library" aria-label="资源区">
      <nav className="rail">
        {pages.map(({ name, label, icon: Icon }, i) => (
          <Button
            key={name}
            title={name}
            aria-label={name}
            aria-pressed={i === index}
            onClick={() => {
              change(i)
              search('')
              setSearch(false)
            }}
          >
            <Icon size={20} />
            {label}
          </Button>
        ))}
      </nav>
      <div
        className="resource-body"
        onDragOver={(e) => {
          e.preventDefault()
          if (e.dataTransfer.types.includes('Files')) drop(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node)) drop(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          drop(false)
          if (e.dataTransfer.files.length) {
            change(0)
            void importMedia([...e.dataTransfer.files])
          }
        }}
      >
        <div className="panel-title">
          {showSearch ? (
            <input
              aria-label="搜索素材"
              placeholder="搜索素材"
              value={query}
              autoFocus
              onChange={(e) => search(e.target.value)}
            />
          ) : (
            <h2>{index === 0 ? '素材库' : pages[index].name}</h2>
          )}
          <div className="grow" />
          {browsing && (
            <>
              <Tool
                label={showSearch ? '关闭搜索' : '搜索素材'}
                icon={showSearch ? X : Search}
                onClick={() => {
                  setSearch(!showSearch)
                  search('')
                }}
              />
              <Tool
                label={list ? '卡片视图' : '列表视图'}
                icon={list ? Grid2X2 : List}
                onClick={() => toggle(!list)}
              />
            </>
          )}
        </div>
        {index===1&&<TranscriptPanel/>}
        {index===2&&<SemanticAudio/>}
        {browsing&&<Button className="secondary mx-3 mb-3" onClick={()=>set({modal:'online'})}>在线素材</Button>}
        {browsing && (
          <div className={'shelf ' + (over ? 'over' : '')}>
            {!assets.length && !query ? (
              <div className="dropzone">
                <MediaArt />
                <Button className="primary" disabled={busy} onClick={() => set({ modal: 'import' })}>
                  <Plus size={17} />
                  导入素材
                </Button>
                <p>或拖入{index === 2 ? '音频文件' : '视频、图片和音频'}</p>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between mb-3">
                  <Button
                    className="small primary"
                    disabled={busy}
                    onClick={() => set({ modal: 'import' })}
                  >
                    <Upload size={14} />
                    导入
                  </Button>
                  <span>{assets.length} 项</span>
                </div>
                <div className={'assets ' + (list ? 'list' : '')}>
                  {assets.map((a) => (
                    <AssetCard key={a.id} asset={a} />
                  ))}
                </div>
                {!assets.length && <p className="empty">未找到素材</p>}
              </>
            )}
          </div>
        )}
        {index === 3 && (
          <div className="tool-library">
            <Button onClick={() => add('text')}>
              <Type />
              添加文字
            </Button>
            <Button onClick={() => add('shape')}>
              <Square />
              添加图形
            </Button>
            <EffectTools/>
          </div>
        )}
        {index === 4 && (
          <div className="notes">
            <Button className="secondary" onClick={() => set({ modal: 'bookmark', bookmarkId: undefined })}>
              <Plus size={16} />
              添加书签
            </Button>
            {p.bookmarks.map((b, i) => (
              <Button
                key={b.id}
                onClick={() => set({ tick: b.at, playing: false, bookmarkId: b.id, modal: 'bookmark' })}
              >
                <MessageSquareText size={16} />
                <span className="truncate">{b.note || '书签 ' + (i + 1)}</span>
              </Button>
            ))}
          </div>
        )}
        {index === 5 && <SkillAssets/>}
      </div>
    </section>
  )
}
