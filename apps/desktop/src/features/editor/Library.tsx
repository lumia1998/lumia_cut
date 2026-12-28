import { useEffect, useRef, useState } from 'react'
import {
  AudioLines,
  Blend,
  Captions,
  FileImage,
  FileMusic,
  Film,
  FolderOpen,
  Grid2X2,
  Layers3,
  Link2,
  List,
  MessageSquareText,
  Palette,
  Plus,
  Search,
  Shapes,
  WandSparkles,
  Square,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react'
import { SECOND, type MediaAsset } from '@lumia/core-schema'
import { Button, ContextMenu, MediaArt, Tool, Waveform } from '../../components/ui'
import { add, commit, importMedia, isBusy, notify, relink, relinkMissingFolder, set, useEditor } from './state'

const pages = [
  { name: '素材与抓片', label: '素材', icon: FolderOpen },
  { name: '逐字稿', label: '逐字稿', icon: Captions },
  { name: '音效与 BGM', label: '音频', icon: AudioLines },
  { name: '特效与贴纸', label: '元素', icon: Shapes },
  { name: '画面特效与运镜', label: '特效', icon: WandSparkles },
  { name: '转场', label: '转场', icon: Blend },
  { name: '滤镜', label: '滤镜', icon: Palette },
  { name: '高能与批注', label: '批注', icon: MessageSquareText },
  { name: '技能资产', label: '技能', icon: Layers3 },
]
const icons = { video: Film, image: FileImage, audio: FileMusic }
function AssetCard({ asset }: { asset: MediaAsset }) {
  const version = useEditor((s) => s.mediaVersion)
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const [hoverVideo, setHoverVideo] = useState(false)
  const [failedThumbnail, setFailedThumbnail] = useState<number>()
  const hoverTimer = useRef<number | undefined>(undefined)
  const Icon = icons[asset.kind]
  const seconds = Math.ceil(asset.durationTicks / SECOND)
  const cancelHover = () => {
    clearTimeout(hoverTimer.current)
    setHoverVideo(false)
  }
  const remove = () => {
    if (commit('移除素材', [{ type: 'removeAsset', id: asset.id }])) {
      notify(`已移除素材「${asset.name}」（可按 Ctrl+Z 撤销）`, 'ok')
    }
  }
  useEffect(() => () => clearTimeout(hoverTimer.current), [])
  return (
    <div
      className={'asset ' + asset.kind}
      onContextMenu={(event) => {
        event.preventDefault()
        cancelHover()
        setMenu({ x: event.clientX, y: event.clientY })
      }}
      onPointerEnter={() => {
        if (!menu && asset.kind === 'video') {
          clearTimeout(hoverTimer.current)
          hoverTimer.current = window.setTimeout(() => setHoverVideo(true), 350)
        }
      }}
      onPointerLeave={cancelHover}
    >
      <button
        type="button"
        className="asset-main"
        title={[asset.name, asset.origin?.provider, asset.origin?.author, asset.origin?.license, asset.origin?.url].filter(Boolean).join('\n')}
        aria-label={'添加 ' + asset.name}
        draggable
        onDragStart={(event) => {
          cancelHover()
          event.dataTransfer.effectAllowed = 'copy'
          event.dataTransfer.setData('application/x-lumia', asset.id)
          set({ draggingAsset: asset })
        }}
        onDragEnd={() => set({ draggingAsset: undefined })}
        onClick={() => {
          cancelHover()
          add(asset)
        }}
      >
        <div className="thumb">
          {hoverVideo && asset.kind === 'video' ? (
            <video
              src={'lumia://preview/' + asset.id + '?v=' + version}
              muted
              autoPlay
              loop
              playsInline
              className="thumb-video"
            />
          ) : failedThumbnail === version ? (
            <Icon size={20} />
          ) : asset.thumbnail ? (
            <img
              src={'lumia://thumbnail/' + asset.id + '?v=' + version}
              alt=""
              draggable={false}
              onError={() => setFailedThumbnail(version)}
            />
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
          {asset.origin && (
            <span
              className="text-[10px] px-1 rounded shrink-0"
              style={{
                background:
                  asset.origin.redistribution === 'allowed'
                    ? 'rgba(34,197,94,0.18)'
                    : asset.origin.redistribution === 'private'
                      ? 'rgba(239,68,68,0.2)'
                      : 'rgba(245,158,11,0.2)',
                color: 'var(--ink)',
              }}
              title={`${asset.origin.provider} / ${asset.origin.license}`}
            >
              {asset.origin.redistribution === 'allowed'
                ? 'CC0'
                : asset.origin.redistribution === 'private'
                  ? '参考'
                  : '核条款'}
            </span>
          )}
        </div>
      </button>
      <div className="asset-actions">
        <button
          type="button"
          className="asset-delete"
          title="从工程移除素材（可 Ctrl+Z 撤销）"
          aria-label={'移除 ' + asset.name}
          onClick={remove}
        >
          <Trash2 size={12} />
        </button>
        <button
          type="button"
          className="asset-delete asset-relink"
          aria-label={'重新链接 ' + asset.name}
          title="重新链接原片"
          onClick={() => void relink(asset)}
        >
          <Link2 size={12} />
        </button>
      </div>
      {menu && (
        <ContextMenu label="素材快捷菜单" position={menu} onClose={() => setMenu(null)}>
          <button type="button" role="menuitem" onClick={() => { setMenu(null); add(asset) }}>
            <Plus size={14} /> 添加到时间线
          </button>
          <button type="button" role="menuitem" onClick={() => { setMenu(null); void relink(asset) }}>
            <Link2 size={14} /> 重新链接原片
          </button>
          <button type="button" role="menuitem" className="danger" onClick={() => { setMenu(null); remove() }}>
            <Trash2 size={14} /> 从工程移除
          </button>
        </ContextMenu>
      )}
    </div>
  )
}
import { TranscriptPanel } from './Assistant'
import { TtsPanel } from './CreatorTools'
import { Voiceover } from './Voiceover'
import { EffectTools } from './Effects'
import { VideoEffects } from './VisualTools'
import { FiltersPanel, SubtitleStylesStrip, TransitionsPanel } from './Presets'
import { SemanticAudio, SkillAssets } from '../style-skills/Assets'
export function Library() {
  const [index, change] = useState(0)
  const [list, toggle] = useState(false)
  const [query, search] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | 'video' | 'image' | 'audio'>('all')
  const [showSearch, setSearch] = useState(false)
  const [over, drop] = useState(false)
  const p = useEditor((s) => s.project)
  const busy = useEditor((s) => isBusy(s.job))
  const assets = p.assets.filter(
    (a) =>
      (index !== 2 ? kindFilter === 'all' || a.kind === kindFilter : a.kind === 'audio') &&
      a.name.toLowerCase().includes(query.toLowerCase()),
  )
  const browsing = index === 0 || index === 2
  const showFilters = index === 0 && (p.assets.length > 0 || kindFilter !== 'all')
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
        className={'resource-body' + (index === 2 ? ' audio-library' : '')}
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
            <h2>{index === 0 ? '素材库' : pages[index].label}</h2>
          )}
          <div className="grow" />
          {index === 2 && <Voiceover />}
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
        {index === 2 && <><TtsPanel key={p.id + ':' + p.sceneId} /><SemanticAudio /></>}
        {browsing&&<Button className="secondary mx-3 mb-3" onClick={()=>set({modal:'online'})}>在线素材</Button>}
        {browsing && (
          <div className={'shelf ' + (over ? 'over' : '')}>
            {!assets.length && !query && !showFilters ? (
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
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-1">
                    <Button
                      className="small primary"
                      disabled={busy}
                      onClick={() => set({ modal: 'import' })}
                    >
                      <Upload size={14} />
                      导入
                    </Button>
                    {index === 0 && (
                      <Tool
                        icon={Link2}
                        label="按文件夹批量重链素材"
                        size={14}
                        disabled={busy}
                        onClick={() => void relinkMissingFolder()}
                      />
                    )}
                  </div>
                  <span>{assets.length} 项</span>
                </div>
                {showFilters && (
                  <div className="asset-filters" role="group" aria-label="按类型筛选素材">
                    {(
                      [
                        ['all', '全部'],
                        ['video', '视频'],
                        ['image', '图片'],
                        ['audio', '音频'],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={kindFilter === k ? 'active' : ''}
                        aria-pressed={kindFilter === k}
                        onClick={() => setKindFilter(k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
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
            <div className="flex gap-2">
              <Button className="grow" onClick={() => add('text')}>
                <Type size={16} />
                添加文字
              </Button>
              <Button className="grow" onClick={() => add('shape')}>
                <Square size={16} />
                添加图形
              </Button>
            </div>
            <SubtitleStylesStrip />
            <EffectTools />
          </div>
        )}
        {index === 4 && <VideoEffects />}
        {index === 5 && <TransitionsPanel />}
        {index === 6 && <FiltersPanel />}
        {index === 7 && (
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
        {index === 8 && <SkillAssets />}
      </div>
    </section>
  )
}
