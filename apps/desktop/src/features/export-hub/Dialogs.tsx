import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Check,
  Download,
  ExternalLink,
  FileUp,
  FolderOpen,
  FolderPlus,
  HardDrive,
  History,
  Link2,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import { sceneAssetIds, scenesOf, uid } from '@lumia/editor-core'
import { version } from '../../../package.json'
import {
  allClips,
  canvasPresets,
  duration,
  exportOptions,
  frame,
  lanes,
  outputDimensions,
  rates,
  schemaVersion,
  SECOND,
  timecode,
  type Bookmark,
  type CanvasSize,
  type ExportOptions,
  type FrameRate,
  type ProjectSummary,
  type SnapshotInfo,
  type StorageCategory,
  type StorageStats,
} from '@lumia/core-schema'
import { estimateExport } from '../../../shared/exportEstimate'
import { Button, MessageToast, Modal, Tool } from '../../components/ui'
import {
  acceptRecovery,
  allPasteCategories,
  commit,
  dismissRecovery,
  switchProject,
  isBusy,
  notify,
  pasteCategories,
  pasteClipAttributes,
  relinkMissingFolder,
  restoreDefaultShortcuts,
  restoreSnapshot,
  saveNow,
  set,
  state,
  updateShortcuts,
  useEditor,
  type PasteCategory,
} from '../editor/state'
import {
  eventToCombo,
  findShortcutConflict,
  shortcutCatalog,
  type ShortcutAction,
} from '../editor/shortcuts'
import {
  cancelActiveQueueItem,
  clearFinishedQueue,
  enqueueScenes,
  latestCompletedExport,
  pauseQueue,
  removeQueueItem,
  retryFailedQueue,
  startExportQueue,
} from '../editor/exportQueue'
import { flushQueue, setQueue, useExportQueue } from '../editor/exportQueueState'
import { ImportDialog } from '../style-skills/Assets'
import { Colors } from '../editor/Inspector'
import { fontFamily, renderLayers } from '../editor/graphics'

const Cover = lazy(() => import('./Cover').then((m) => ({ default: m.Cover })))
const ExchangeDialog = lazy(() => import('./Exchange').then((m) => ({ default: m.ExchangeDialog })))
const ScriptToVideoModal = lazy(() =>
  import('../editor/CreatorTools').then((m) => ({ default: m.ScriptToVideoModal })),
)
const StyleCompareModal = lazy(() =>
  import('../editor/StyleCompareModal').then((m) => ({ default: m.StyleCompareModal })),
)
const ProductionStudioModal = lazy(() =>
  import('../editor/ProductionStudio').then((m) => ({ default: m.ProductionStudioModal })),
)

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  )
}
type Size = ExportOptions['resolution']
function Resolution({
  canvas,
  value,
  change,
}: {
  canvas: CanvasSize
  value: Size
  change: (v: Size) => void
}) {
  const labelFor = (res: Size) => {
    const dims = outputDimensions(canvas, res)
    return `${dims.width} × ${dims.height}${res === 2160 ? ' (4K)' : ''}`
  }
  return (
    <select value={value} onChange={(e) => change(+e.target.value as Size)}>
      <option value={2160}>{labelFor(2160)}</option>
      <option value={1080}>{labelFor(1080)}</option>
      <option value={720}>{labelFor(720)}</option>
    </select>
  )
}
function Rate({ value, change }: { value: FrameRate; change: (v: FrameRate) => void }) {
  return (
    <select value={value.num} onChange={(e) => change(rates.find((r) => r.num === +e.target.value)!)}>
      {rates.map((r) => (
        <option key={r.num} value={r.num}>
          {+(r.num / r.den).toFixed(3)} fps
        </option>
      ))}
    </select>
  )
}
function Settings() {
  const p = useEditor((s) => s.project)
  const [fps, rate] = useState(p.fps)
  const initialKey =
    canvasPresets.find((c) => c.width === p.canvas.width && c.height === p.canvas.height)?.key ?? '16:9-1080'
  const [presetKey, setPresetKey] = useState<string>(initialKey)
  const [proxy, height] = useState(p.settings.proxy)
  const [bgMode, setBgMode] = useState<'black' | 'color' | 'blur' | 'extend'>(p.settings.background?.mode ?? 'black')
  const [bgColor, setBgColor] = useState(p.settings.background?.color ?? '#111827')
  const [bgBlur, setBgBlur] = useState(p.settings.background?.blur ?? 24)
  const runtimeVersion = useEditor((s) => s.updateState?.currentVersion) ?? version
  return (
    <Modal title="项目设置">
      <Field label="画布比例与分辨率">
        <select value={presetKey} onChange={(e) => setPresetKey(e.target.value)}>
          {canvasPresets.map((c) => (
            <option key={c.key} value={c.key}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="帧率">
        <Rate value={fps} change={rate} />
      </Field>
      <Field label="画布背景填充">
        <select value={bgMode} onChange={(e) => setBgMode(e.target.value as typeof bgMode)}>
          <option value="black">纯黑（默认）</option>
          <option value="blur">高斯模糊填充（横转竖推荐）</option>
          <option value="extend">智能背景扩展（边缘柔和延展）</option>
          <option value="color">自定义纯色背景</option>
        </select>
      </Field>
      {bgMode === 'color' && (
        <Field label="背景颜色">
          <input type="color" value={bgColor} onChange={(e) => setBgColor(e.target.value)} />
        </Field>
      )}
      {bgMode === 'blur' && (
        <Field label="模糊强度">
          <input
            type="range"
            min={5}
            max={60}
            value={bgBlur}
            onChange={(e) => setBgBlur(+e.target.value)}
          />
        </Field>
      )}
      <Field label="新导入素材的代理">
        <select value={proxy} onChange={(e) => height(+e.target.value as typeof proxy)}>
          <option value={1080}>1920 × 1080</option>
          <option value={720}>1280 × 720</option>
          <option value={540}>960 × 540</option>
        </select>
      </Field>
      <Field label="默认字体">
        <span>{fontFamily} 4.0</span>
      </Field>
      <Field label="软件版本">
        <div className="flex items-center justify-between gap-2 grow">
          <span className="time">v{runtimeVersion}</span>
          <Button className="small secondary" onClick={() => set({ modal: 'updates' })}>
            <RefreshCw size={13} />
            检查更新
          </Button>
        </div>
      </Field>
      <footer>
        <Button onClick={() => set({ modal: 'storage' })}>
          <HardDrive size={14} />
          缓存与备份
        </Button>
        <Button onClick={() => set({ modal: 'licenses' })}>
          <ShieldCheck size={14} />
          开源许可
        </Button>
        <Button onClick={() => set({ modal: 'errors' })}>错误日志</Button>
        <Button
          className="primary"
          onClick={() => {
            const chosen = canvasPresets.find((c) => c.key === presetKey) ?? canvasPresets[0]
            const canvas = { width: chosen.width, height: chosen.height } as CanvasSize
            const background =
              bgMode === 'black'
                ? undefined
                : bgMode === 'color'
                  ? { mode: 'color' as const, color: bgColor }
                  : bgMode === 'extend'
                    ? { mode: 'extend' as const }
                    : { mode: 'blur' as const, blur: bgBlur }
            if (
              commit('修改项目设置', [
                { type: 'format', fps, canvas },
                { type: 'settings', settings: { ...p.settings, proxy, background } },
              ])
            )
              set({ modal: null })
          }}
        >
          保存设置
        </Button>
      </footer>
    </Modal>
  )
}
let previous: ExportOptions | undefined
let lastCanvasKey: string | undefined
function Export() {
  const p = useEditor((s) => s.project)
  const queue = useExportQueue()
  const shortSide = Math.min(p.canvas.width, p.canvas.height)
  const defaultRes: Size = shortSide >= 2160 ? 2160 : shortSide >= 1080 ? 1080 : 720
  const canvasKey = [p.id, p.canvas.width, p.canvas.height, p.fps.num, p.fps.den].join('-')
  const [tab, setTab] = useState<'single' | 'queue'>(() => (queue.items.length > 0 ? 'queue' : 'single'))
  const [options, change] = useState<ExportOptions>(
    queue.items.length ? queue.options : lastCanvasKey === canvasKey && previous
      ? previous
      : {
          fps: p.fps,
          resolution: defaultRes,
          hardware: true,
          audio: true,
          bitrate: defaultRes === 2160 ? 50 : 16,
        },
  )
  const [pending, busy] = useState(false)
  const [diskInfo, setDiskInfo] = useState<{ freeBytes: number; path: string }>()
  const [selectedSceneId, setSelectedSceneId] = useState<string>(p.sceneId)
  const end = duration(p.tracks)
  const allScenes = useMemo(() => scenesOf(p), [p])
  const folder = tab === 'queue' ? queue.folder : ''
  const validOptions = exportOptions.safeParse(options).success
  const summary = useMemo(() => {
    const byId = new Map(allScenes.map((scene) => [scene.id, scene.tracks]))
    const tracks = tab === 'single' ? [p.tracks] : queue.items.flatMap((item) => {
      if (item.status !== 'queued' && item.status !== 'running') return []
      const scene = byId.get(item.sceneId)
      return scene ? [scene] : []
    })
    const usedIds = new Set(tracks.flatMap((scene) => [...sceneAssetIds(scene)]))
    const clips = tracks.flatMap((scene) => lanes(scene).filter((t) => !t.hidden).flatMap((t) => t.clips))
    const step = frame(options.fps)
    const length = tracks.reduce((sum, scene) => sum + Math.ceil(duration(scene) / step) * step, 0)
    return {
      ...estimateExport(p.canvas, tracks, options),
      count: tracks.length, length, usedIds,
      pictures: clips.filter((clip) => clip.kind === 'video' || clip.kind === 'image').length,
      texts: clips.filter((clip) => clip.kind === 'text').length,
    }
  }, [allScenes, options, p, queue.items, tab])

  useEffect(() => {
    let current = true
    setDiskInfo(undefined)
    void window.lumia
      .diskSpace(folder || undefined)
      .then((info) => { if (current) setDiskInfo(info) })
      .catch(() => {})
    return () => { current = false }
  }, [folder, summary.count])

  const lowDisk = validOptions && diskInfo && diskInfo.freeBytes < summary.requiredBytes
  const submit = async () => {
    busy(true)
    previous = options
    lastCanvasKey = canvasKey
    try {
      if (!(await saveNow())) return
      const layers = await renderLayers(p)
      const id = await window.lumia.exportVideo(p, options, layers)
      if (id) set({ modal: null })
    } catch (error) {
      notify(error)
    } finally {
      busy(false)
    }
  }
  const hasFailed = queue.items.some((it) => it.status === 'failed' || it.status === 'cancelled')
  const hasQueued = queue.items.some((it) => it.status === 'queued')
  const hasActiveItem = queue.items.some((it) => it.status === 'running')
  const hasSucceeded = queue.items.some((it) => it.status === 'succeeded')
  const lastDone = latestCompletedExport(queue.items)
  return (
    <Modal title="导出视频与队列" className={tab === 'queue' ? 'export-modal modal-wide' : 'export-modal'}>
      <div className="ai-tabs" role="tablist" aria-label="导出模式">
        <button type="button" role="tab" aria-selected={tab === 'single'} className="ai-tab" onClick={() => setTab('single')}>
          单场景导出
        </button>
        <button type="button" role="tab" aria-selected={tab === 'queue'} className="ai-tab" onClick={() => setTab('queue')}>
          导出队列 ({queue.items.length})
        </button>
      </div>
      <div className="export-summary" role="status" aria-label="导出摘要">
        <div>
          <strong className="truncate" title={tab === 'single' ? p.sceneName : undefined}>
            {tab === 'single' ? p.sceneName : `待导出 ${summary.count} 个场景`}
          </strong>
          <span>{summary.pictures} 个画面 · {summary.texts} 条文字</span>
          <span className="time">{timecode(summary.length, options.fps)}</span>
        </div>
        {validOptions ? (
          <div>
            <span>预计成片 {formatBytes(summary.outputBytes)}</span>
            <span>预估输出与临时空间 {formatBytes(summary.requiredBytes)}</span>
          </div>
        ) : <span role="alert">码率须为 1 至 100 之间的整数</span>}
        <div className="disk-estimate">
          <span className="truncate" title={diskInfo?.path}>
            {folder ? '输出目录' : '默认目录'} {diskInfo?.path}
          </span>
          {diskInfo && (
            <span className={lowDisk ? 'text-[var(--red-11)] font-medium' : ''}>
              可用空间 {formatBytes(diskInfo.freeBytes)}
            </span>
          )}
        </div>
      </div>
      {lowDisk && (
        <div className="problem" role="alert">
          <AlertTriangle size={15} />
          <span>目标磁盘可用空间可能不足，请清理缓存或更换输出盘符。</span>
        </div>
      )}
      <fieldset disabled={queue.running || pending} className="export-settings">
        <Field label="格式">
          <select
            aria-label="编码格式"
            value={options.codec ?? 'h264'}
            onChange={(e) => {
              const codec = e.target.value as ExportOptions['codec']
              const next: ExportOptions = { ...options, codec, bitDepth: codec === 'h264' ? 8 : options.bitDepth }
              change(next)
              setQueue({ options: next })
            }}
          >
            <option value="h264">MP4 / H.264</option>
            <option value="hevc">MP4 / HEVC</option>
            <option value="av1">MP4 / AV1</option>
          </select>
        </Field>
        {(options.codec === 'av1' || options.codec === 'hevc') && (
          <Field label="编码位深">
            <select
              aria-label="编码位深"
              value={options.bitDepth ?? 8}
              onChange={(e) => {
                const next: ExportOptions = { ...options, bitDepth: e.target.value === '10' ? 10 : 8 }
                change(next)
                setQueue({ options: next })
              }}
            >
              <option value="8">8 位</option>
              <option value="10">10 位 · SDR</option>
            </select>
          </Field>
        )}
        <Field label="分辨率">
          <Resolution
            canvas={p.canvas}
            value={options.resolution}
            change={(resolution) => {
              const next = { ...options, resolution, bitrate: resolution === 2160 ? 50 : resolution === 1080 ? 16 : 8 }
              change(next)
              setQueue({ options: next })
            }}
          />
        </Field>
        <Field label="帧率">
          <Rate
            value={options.fps}
            change={(fps) => {
              const next = { ...options, fps }
              change(next)
              setQueue({ options: next })
            }}
          />
        </Field>
        <Field label="码率 (Mbps)">
          <input
            type="number"
            min={1}
            max={100}
            value={options.bitrate}
            onChange={(e) => {
              const next = { ...options, bitrate: +e.target.value }
              change(next)
              setQueue({ options: next })
            }}
          />
        </Field>
        <Field label="AAC 音频">
          <input
            type="checkbox"
            checked={options.audio}
            onChange={(e) => {
              const next = { ...options, audio: e.target.checked }
              change(next)
              setQueue({ options: next })
            }}
          />
        </Field>
        <Field label="硬件加速">
          <input
            type="checkbox"
            checked={options.hardware}
            onChange={(e) => {
              const next = { ...options, hardware: e.target.checked }
              change(next)
              setQueue({ options: next })
            }}
          />
        </Field>
      </fieldset>
      {tab === 'single' ? (
        <footer>
          <div className="flex gap-2">
            <Button
              className="secondary"
              disabled={!end || queue.running || pending || !validOptions}
              onClick={() => {
                enqueueScenes([p.sceneId], options)
                setTab('queue')
              }}
            >
              加入队列
            </Button>
            <Button
              className="primary"
              disabled={queue.running || !end || pending || !validOptions}
              onClick={submit}
            >
              <FileUp size={15} />
              开始导出
            </Button>
          </div>
        </footer>
      ) : (
        <div className="flex flex-col gap-2 pt-2 border-t border-[var(--slate-5)]">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="选择要加入队列的场景"
              className="grow"
              value={selectedSceneId}
              onChange={(e) => setSelectedSceneId(e.target.value)}
            >
              {allScenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({timecode(duration(s.tracks), p.fps)})
                </option>
              ))}
            </select>
            <Button
              className="secondary small"
              disabled={queue.running || !validOptions || !allScenes.some((scene) => scene.id === selectedSceneId && duration(scene.tracks))}
              onClick={() => enqueueScenes([selectedSceneId], options)}
            >
              <Plus size={13} />
              加入场景
            </Button>
            <Button
              className="secondary small"
              disabled={queue.running || !validOptions}
              onClick={() => {
                const count = enqueueScenes(
                  allScenes.filter((s) => duration(s.tracks) > 0).map((s) => s.id),
                  options,
                )
                notify(`已加入 ${count} 个非空场景到导出队列`, 'ok')
              }}
            >
              全部场景入队
            </Button>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="text-[var(--muted)] shrink-0">输出目录：</span>
            <span className="truncate grow text-[var(--ink)]" title={queue.folder || '尚未选择'}>
              {queue.folder || '尚未选择（开始队列时弹出选择）'}
            </span>
            <Button
              className="secondary small"
              disabled={queue.running}
              onClick={async () => {
                const folder = await window.lumia.exportFolder()
                if (folder) setQueue({ folder })
              }}
            >
              <FolderOpen size={13} />
              选择目录
            </Button>
          </div>

          <div className="queue-list" role="list" aria-label="导出队列列表">
            {queue.items.length === 0 ? (
              <p className="text-xs text-[var(--muted)] py-3 text-center">导出队列为空，请先加入一个或多个场景。</p>
            ) : (
              queue.items.map((item) => (
                <div key={item.id} className="queue-item" role="listitem">
                  <div className="min-w-0 grow">
                    <div className="flex items-center justify-between gap-2">
                      <strong className="truncate" title={item.output ?? item.sceneName}>
                        {item.output?.split(/[\\/]/).pop() ?? item.sceneName}
                      </strong>
                      <span className={'queue-status ' + item.status}>
                        {item.status === 'queued'
                          ? '排队中'
                          : item.status === 'running'
                            ? `${item.stage ?? '导出中'} ${Math.round(item.progress * 100)}%`
                            : item.status === 'succeeded'
                              ? '已完成'
                              : item.status === 'cancelled'
                                ? '已取消'
                                : '失败'}
                      </span>
                    </div>
                    {item.status === 'running' && <progress max={1} value={item.progress} className="w-full" />}
                    {item.error && <p className="text-[11px] text-[var(--red-11)] truncate" title={item.error}>{item.error}</p>}
                  </div>
                  <Tool
                    icon={Trash2}
                    label={`移除队列项 ${item.sceneName}`}
                    size={13}
                    disabled={item.status === 'running'}
                    onClick={() => removeQueueItem(item.id)}
                  />
                </div>
              ))
            )}
          </div>

          <footer>
            <div className="flex flex-wrap gap-1.5">
              {lastDone && (
                <Button className="secondary small" onClick={() => void window.lumia.revealExport(lastDone.id).catch(notify)}>
                  <FolderOpen size={13} />
                  打开目录
                </Button>
              )}
              {hasFailed && (
                <Button className="secondary small" disabled={queue.running || !validOptions} onClick={retryFailedQueue}>
                  <RotateCcw size={13} />
                  重试失败项
                </Button>
              )}
              {hasSucceeded && (
                <Button className="small" onClick={clearFinishedQueue}>
                  清除已完成
                </Button>
              )}
            </div>
            <div className="flex gap-2">
              {queue.running ? (
                <>
                  {!queue.paused && (
                    <Button className="secondary" disabled={!hasActiveItem} onClick={pauseQueue}>
                      <Pause size={14} />
                      暂停队列
                    </Button>
                  )}
                  <Button className="secondary" disabled={!hasActiveItem} onClick={() => void cancelActiveQueueItem()}>
                    <Square size={14} />
                    取消当前
                  </Button>
                </>
              ) : (
                <Button
                  className="primary"
                  disabled={!hasQueued || !validOptions}
                  onClick={() => {
                    setQueue({ options })
                    void startExportQueue()
                  }}
                >
                  <Play size={14} />
                  {queue.paused ? '继续队列' : '开始队列导出'}
                </Button>
              )}
            </div>
          </footer>
        </div>
      )}
    </Modal>
  )
}
function ProjectsModal() {
  const [list, setList] = useState<ProjectSummary[]>([])
  const [name, setName] = useState('')
  const [presetKey, setPresetKey] = useState('9:16-1080')
  const [operation, setOperation] = useState<'switch' | 'delete'>()
  const busy = !!operation
  const switching = operation === 'switch'
  useEffect(() => {
    void window.lumia.listProjects().then(setList).catch(notify)
  }, [])
  const createNew = () => {
    const chosen = canvasPresets.find((c) => c.key === presetKey) ?? canvasPresets[0]
    return window.lumia.createProject(name.trim() || '未命名项目', {
      width: chosen.width,
      height: chosen.height,
    } as CanvasSize)
  }
  const changeProject = async (id?: string) => {
    const project = state().project
    setOperation('switch')
    try {
      if (!(await saveNow())) return
      await flushQueue()
      if (state().modal !== 'projects') return
      if (state().project !== project) return notify('工程已更新，请重新操作')
      const res = await switchProject(id ? () => window.lumia.switchProject(id) : createNew)
      if (!res.warning) notify(id ? '已切换工程' : '已新建工程', 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setOperation(undefined)
    }
  }
  const removeProject = async (id: string) => {
    setOperation('delete')
    try {
      setList(await window.lumia.deleteProject(id))
    } catch (error) {
      notify(error)
    } finally {
      setOperation(undefined)
    }
  }
  return (
    <Modal title="项目草稿箱" className="modal-wide" closeDisabled={switching}>
      <div className="flex flex-col gap-2 min-h-0">
        <div className="new-project flex gap-2 shrink-0">
          <input
            aria-label="新工程名"
            placeholder="新建项目名称"
            className="grow"
            disabled={switching}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select aria-label="新工程画布" disabled={switching} value={presetKey} onChange={(e) => setPresetKey(e.target.value)}>
            {canvasPresets.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <Button className="primary small" disabled={busy} onClick={() => void changeProject()}>
            <FolderPlus size={14} />
            新建
          </Button>
        </div>
        <div className="config-list">
          {list.map((p) => (
            <div key={p.id} className="flex items-center justify-between gap-2 py-1 border-t border-[var(--slate-4)]">
              <div className="min-w-0 grow">
                <strong className="truncate block">
                  {p.name} {p.current ? '（当前）' : ''}
                </strong>
                <p>
                  {p.canvas.width}×{p.canvas.height} / rev {p.revision}
                </p>
              </div>
              {!p.current && (
                <>
                  <Button className="secondary small" disabled={busy} onClick={() => void changeProject(p.id)}>
                    打开
                  </Button>
                  <Tool icon={Trash2} label="删除项目" disabled={busy} onClick={() => void removeProject(p.id)} />
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </Modal>
  )
}
function LicensesModal() {
  const runtimeVersion = useEditor((s) => s.updateState?.currentVersion) ?? version
  const [docs, setDocs] = useState<{ title: string; license: string; text: string }[]>([])
  useEffect(() => {
    void window.lumia.licenses().then(setDocs).catch(notify)
  }, [])
  return (
    <Modal title="开源许可">
      <div className="config-list">
        <p>LumiaCut v{runtimeVersion} · 工程格式 v{schemaVersion}</p>
        <p>本软件内置 OPPO Sans 4.0 字体，并包含以下第三方组件许可信息。</p>
        {docs.map((d) => (
          <details key={d.title} open={d.title.includes('OPPO')}>
            <summary>
              {d.title} — {d.license}
            </summary>
            <pre style={{ whiteSpace: 'pre-wrap', fontSize: 11, maxHeight: 200, overflow: 'auto' }}>{d.text}</pre>
          </details>
        ))}
      </div>
    </Modal>
  )
}
function formatReleaseNotes(notes: string) {
  return notes
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line, index) => {
      if (/^#{1,6}\s+/.test(line)) {
        return (
          <strong key={index} className="block text-[13px] text-[var(--ink)] mt-1">
            {line.replace(/^#{1,6}\s+/, '')}
          </strong>
        )
      }
      if (/^[-*]\s+/.test(line)) {
        return (
          <p key={index} className="text-[12px] leading-relaxed text-[var(--muted)] pl-2">
            • {line.replace(/^[-*]\s+/, '')}
          </p>
        )
      }
      return (
        <p key={index} className="text-[12px] leading-relaxed text-[var(--muted)]">
          {line}
        </p>
      )
    })
}
function UpdatesModal() {
  const info = useEditor((s) => s.updateState)
  const [submittingInstall, setSubmittingInstall] = useState(false)
  useEffect(() => {
    void window.lumia
      .updateState()
      .then((cur) => {
        set({ updateState: cur })
        if (cur.status === 'idle' || cur.status === 'up-to-date' || cur.status === 'error') {
          return window.lumia.checkUpdate()
        }
      })
      .catch(notify)
  }, [])

  const status = info?.status ?? 'idle'
  const installing = status === 'installing' || submittingInstall
  const busy = status === 'checking' || status === 'downloading' || status === 'verifying' || installing
  const pct = Math.round((info?.progress ?? 0) * 100)
  const downloaded = info?.downloadedBytes ? (info.downloadedBytes / 1048576).toFixed(1) : '0.0'
  const total = info?.totalBytes ? (info.totalBytes / 1048576).toFixed(1) : ''

  const runCheck = () => void window.lumia.checkUpdate().catch(notify)
  const runDownload = () => void window.lumia.downloadUpdate().catch(notify)
  const runCancel = () => void window.lumia.cancelUpdate().catch(notify)
  const runInstall = async () => {
    if (installing) return
    setSubmittingInstall(true)
    try {
      await window.lumia.installUpdate()
    } catch (error) {
      setSubmittingInstall(false)
      notify(error)
    }
  }

  return (
    <Modal title="软件更新">
      <div className="export-summary" role="status">
        <div>
          <strong>当前版本</strong>
          <span className="time">v{info?.currentVersion ?? version}</span>
        </div>
        <div>
          <span>更新源</span>
          <span className="truncate">{info?.repo ?? 'lumia1998/lumia_cut'}（GitHub Releases）</span>
        </div>
        {info?.latestVersion && (
          <div>
            <span>GitHub 最新版本</span>
            <span className="time">v{info.latestVersion}</span>
          </div>
        )}
      </div>

      {status === 'checking' && (
        <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
          <LoaderCircle size={14} className="spin" />
          正在从 GitHub 检查最新版本…
        </p>
      )}
      {status === 'up-to-date' && (
        <p className="flex items-center gap-2 text-xs text-[var(--mint-11)]">
          <Check size={14} />
          当前已是最新版本（v{info?.currentVersion ?? version}）
        </p>
      )}
      {status === 'available' && (
        <p className="text-xs text-[var(--mint-11)]">
          发现新版本 v{info?.latestVersion}
          {info?.assetSize ? `（安装包约 ${(info.assetSize / 1048576).toFixed(1)} MB）` : ''}。第一步先下载并校验安装包，完成后再一键重启升级。
        </p>
      )}
      {status === 'downloading' && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between text-xs text-[var(--muted)]">
            <span>正在下载安装包…</span>
            <span className="time">
              {pct}% · {downloaded}
              {total ? ` / ${total}` : ''} MB
            </span>
          </div>
          <progress value={info?.progress ?? 0} max={1} style={{ width: '100%' }} />
        </div>
      )}
      {status === 'verifying' && (
        <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
          <LoaderCircle size={14} className="spin" />
          正在校验安装包 SHA-256 完整性…
        </p>
      )}
      {status === 'installing' && (
        <p className="flex items-center gap-2 text-xs text-[var(--muted)]">
          <LoaderCircle size={14} className="spin" />
          正在保存工程、工作坊草稿与导出队列并启动升级安装程序…
        </p>
      )}
      {status === 'ready' && (
        <p className="flex items-center gap-2 text-xs text-[var(--mint-11)]">
          <Check size={14} />
          安装包 SHA-256 校验通过，点击下方按钮将完整保存工程、工作坊草稿与队列后静默升级并重启。
        </p>
      )}
      {status === 'error' && info?.error && (
        <div className="problem" role="alert">
          <AlertTriangle size={15} />
          <span>{info.error}</span>
        </div>
      )}

      {info?.releaseNotes && (
        <details open={status === 'available' || status === 'ready'}>
          <summary className="cursor-pointer text-xs">更新说明</summary>
          <div className="flex flex-col gap-1 mt-2 max-h-[180px] overflow-auto pr-1">
            {formatReleaseNotes(info.releaseNotes)}
          </div>
        </details>
      )}

      <footer className="flex-wrap">
        <Button onClick={() => void window.lumia.openReleasePage().catch(notify)}>
          <ExternalLink size={14} />
          GitHub 发布页
        </Button>
        {(status === 'available' || status === 'ready') && (
          <Button disabled={busy} onClick={runCheck}>
            <RefreshCw size={14} />
            重新检查
          </Button>
        )}
        {status === 'downloading' || status === 'verifying' ? (
          <Button className="secondary" onClick={runCancel}>
            <X size={14} />
            取消
          </Button>
        ) : status === 'ready' || status === 'installing' ? (
          <Button className="primary" disabled={installing} onClick={() => void runInstall()}>
            <Download size={14} />
            {installing ? '正在保存并启动升级…' : '立即重启并升级'}
          </Button>
        ) : status === 'available' ? (
          <Button className="primary" disabled={busy} onClick={runDownload}>
            <Download size={14} />
            下载安装包
          </Button>
        ) : (
          <Button className="primary" disabled={busy} onClick={runCheck}>
            <RefreshCw size={14} />
            重新检查
          </Button>
        )}
      </footer>
    </Modal>
  )
}
function Mark() {
  const { project: p, tick, bookmarkId } = state()
  const [b, change] = useState<Bookmark>(
    () => p.bookmarks.find((b) => b.id === bookmarkId) ?? { at: tick, id: uid(), note: '', color: 'amber' },
  )
  return (
    <Modal title="时间线书签">
      <Field label="时间码">
        <span className="time">{timecode(b.at, p.fps)}</span>
      </Field>
      <textarea
        aria-label="备注"
        placeholder="填写备注"
        value={b.note}
        maxLength={500}
        onChange={(e) => change({ ...b, note: e.target.value })}
      />
      <Colors value={b.color} onChange={(color) => change({ ...b, color })} />
      <Field label="时长（秒）">
        <input
          type="number"
          min={0}
          step={0.1}
          value={(b.duration ?? 0) / SECOND}
          onChange={(e) => change({ ...b, duration: Math.round(+e.target.value * SECOND) })}
        />
      </Field>
      <footer>
        {bookmarkId && (
          <Tool
            icon={Trash2}
            label="删除书签"
            onClick={() => {
              commit('删除书签', [{ type: 'unmark', id: b.id }])
              set({ modal: null })
            }}
          />
        )}
        <Button
          className="primary ml-auto"
          onClick={() => {
            if (commit('书签', [{ type: 'bookmark', bookmark: b }])) set({ modal: null })
          }}
        >
          保存书签
        </Button>
      </footer>
    </Modal>
  )
}
function PasteModal() {
  const project = useEditor((s) => s.project)
  const targetIds = useEditor((s) => s.pasteTargets) ?? []
  const copied = useEditor((s) => s.copiedStyle)
  const targets = allClips(project.tracks).filter((c) => targetIds.includes(c.id))
  const available = new Set(targets.flatMap((clip) => pasteCategories(copied, clip)))
  const choices = allPasteCategories.filter((key) => available.has(key))
  const [selected, setSelected] = useState<PasteCategory[]>(choices)

  const toggle = (cat: PasteCategory) => {
    setSelected((prev) => (prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]))
  }

  const options: { id: PasteCategory; label: string; desc: string }[] = [
    { id: 'transform', label: '变换（位置 / 缩放 / 旋转 / 不透明度）', desc: '复制画面布局与透明度' },
    { id: 'color', label: '调色与滤镜（亮度 / 对比度 / HSL / LUT）', desc: '仅套用色彩参数' },
    { id: 'visual', label: '画面特效与裁剪蒙版（裁剪 / 蒙版 / 抠像 / 混合 / 翻转）', desc: '复制视觉遮罩与混合模式' },
    { id: 'transitions', label: '转场（入场 / 退场转场）', desc: '复制转场类型与时长' },
    { id: 'audio', label: '音频属性（音量 / 降噪 / EQ / 淡入淡出 / 音量关键帧）', desc: '仅应用音频相关参数' },
    { id: 'keyframes', label: '变换与特效关键帧', desc: '按目标片段长度映射变换或特效强度与速度曲线' },
    { id: 'text', label: '文字样式（字体 / 描边 / 气泡 / 关键词）', desc: '仅作用于文字片段' },
  ]

  const applySelected = () => {
    pasteClipAttributes(targets, selected)
    set({ modal: null })
  }

  return (
    <Modal title="选择性粘贴属性">
      {!copied ? (
        <p className="text-xs text-[var(--muted)]">尚未复制片段属性。</p>
      ) : (
        <>
          {choices.length > 1 && (
            <div className="flex flex-wrap gap-1">
              <Button className="small" onClick={() => setSelected(choices)}>全选</Button>
              {available.has('color') && <Button className="small" onClick={() => setSelected(['color'])}>仅调色</Button>}
              {available.has('transform') && <Button className="small" onClick={() => setSelected(['transform'])}>仅变换</Button>}
              {available.has('keyframes') && <Button className="small" onClick={() => setSelected(['keyframes'])}>仅关键帧</Button>}
              {available.has('audio') && <Button className="small" onClick={() => setSelected(['audio'])}>仅音频</Button>}
            </div>
          )}
          <div className="flex flex-col gap-2">
            {options.filter((opt) => available.has(opt.id)).map((opt) => (
              <label key={opt.id} className="flex items-start gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={selected.includes(opt.id)}
                  onChange={() => toggle(opt.id)}
                />
                <span className="flex flex-col">
                  <strong className="text-[var(--ink)]">{opt.label}</strong>
                  <span className="text-[var(--muted)]">{opt.desc}</span>
                </span>
              </label>
            ))}
          </div>
          <footer>
            <span className="text-xs text-[var(--muted)]">目标：{targetIds.length} 个片段</span>
            <Button className="primary" disabled={!selected.length} onClick={applySelected}>
              <Check size={14} />
              应用所选属性
            </Button>
          </footer>
        </>
      )}
    </Modal>
  )
}

function StorageModal() {
  const [stats, setStats] = useState<StorageStats>()
  const [snaps, setSnaps] = useState<SnapshotInfo[]>()
  const [busy, setBusy] = useState(true)
  const [restoring, setRestoring] = useState(false)

  const refreshData = async () => {
    setBusy(true)
    try {
      // Saving rotates the oldest snapshot. List only versions still available.
      await saveNow()
      // An unreadable project can block safe cache cleanup while backups are still accessible.
      const [info, list] = await Promise.allSettled([window.lumia.cacheInfo(false), window.lumia.snapshots()])
      setStats(info.status === 'fulfilled' ? info.value : undefined)
      setSnaps(list.status === 'fulfilled' ? list.value : undefined)
      if (list.status === 'rejected') notify(list.reason)
      else if (info.status === 'rejected') notify(info.reason)
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void refreshData()
  }, [])

  const clean = async (target: boolean | StorageCategory[]) => {
    setBusy(true)
    try {
      const info = await window.lumia.cacheInfo(target)
      setStats(info)
      set({ mediaVersion: state().mediaVersion + 1 })
      notify('缓存清理完成', 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }

  const restore = async (name: string) => {
    setBusy(true)
    setRestoring(true)
    try {
      await restoreSnapshot(name)
      if (state().modal === 'storage') setSnaps(await window.lumia.snapshots())
    } catch (error) {
      notify(error)
    } finally {
      setRestoring(false)
      setBusy(false)
    }
  }

  const rows: { key: StorageCategory; label: string; desc: string }[] = [
    { key: 'proxies', label: '代理文件缓存', desc: '保留原片缺失的代理，重新打开工程时重建其余代理' },
    { key: 'thumbnails', label: '缩略图缓存', desc: '保留原片缺失的缩略图，重新打开工程时重建其余缩略图' },
    { key: 'renders', label: '渲染与下载临时文件', desc: '清理工程内的导出临时文件和未完成的下载' },
    { key: 'models', label: '本地 AI 模型缓存', desc: '已下载的本地 AI 模型权重（清理后需重新下载）' },
  ]

  return (
    <Modal title="存储、缓存管理与工程备份" className="modal-wide" closeDisabled={restoring}>
      <div className="config-list">
        <div className="flex items-center justify-between gap-2">
          <h3>分类缓存统计</h3>
          <Button className="secondary small shrink-0" disabled={busy || !stats} onClick={() => void clean(true)}>
            <Trash2 size={13} />
            清理全部安全缓存
          </Button>
        </div>
        {!busy && (!stats || !snaps) && (
          <div className="flex items-center justify-between gap-2" role="alert">
            <p>{!stats ? '缓存统计读取失败，已暂停清理。' : '备份列表读取失败。'}</p>
            <Button className="secondary small shrink-0" onClick={() => void refreshData()}>重新读取</Button>
          </div>
        )}
        {rows.map((row) => {
          const item = stats?.[row.key]
          return (
            <div key={row.key} className="storage-row">
              <div className="min-w-0 grow">
                <strong>{row.label}</strong>
                <p>{row.desc}</p>
              </div>
              <span className="time shrink-0">
                {item ? `${item.count} 项 · ${formatBytes(item.bytes)}` : busy ? '统计中…' : '不可用'}
              </span>
              <Button
                className="small shrink-0"
                disabled={busy || !item?.removable}
                onClick={() => void clean([row.key])}
              >
                清理
              </Button>
            </div>
          )
        })}

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-[var(--slate-5)]">
          <div className="min-w-0">
            <h3>缺失素材批量重新链接</h3>
            <p>选择原片所在文件夹，按文件内容匹配素材。</p>
          </div>
          <Button className="secondary small shrink-0" disabled={busy} onClick={() => void relinkMissingFolder()}>
            <Link2 size={13} />
            按文件夹批量重链
          </Button>
        </div>

        <div className="pt-2 border-t border-[var(--slate-5)]">
          <h3>工程历史备份快照{snaps && `（最近 ${snaps.length} 个版本）`}</h3>
          {!snaps ? (
            <p className="text-xs text-[var(--muted)]">{busy ? '读取中…' : '备份列表不可用。'}</p>
          ) : snaps.length === 0 ? (
            <p className="text-xs text-[var(--muted)]">暂无历史快照。</p>
          ) : (
            <div className="flex flex-col gap-1.5 mt-2">
              {snaps.map((snap) => (
                <div key={snap.name} className="flex items-center justify-between gap-2 text-xs py-1 border-b border-[var(--slate-4)]">
                  <span>
                    <History size={12} className="inline mr-1" />
                    版本 rev {snap.revision} · {new Date(snap.updatedAt).toLocaleString()}
                  </span>
                  <Button className="small shrink-0" disabled={busy} onClick={() => void restore(snap.name)}>
                    恢复此版本
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}

function ShortcutsModal() {
  const shortcuts = useEditor((s) => s.shortcuts)
  const [recording, setRecording] = useState<ShortcutAction | null>(null)
  const [conflict, setConflict] = useState<{ action: ShortcutAction; combo: string; withLabel: string } | null>(null)

  useEffect(() => {
    if (!recording) return
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecording(null)
        setConflict(null)
        return
      }
      const combo = eventToCombo(e)
      if (!combo) return
      const hit = findShortcutConflict(shortcuts, recording, combo)
      if (hit) {
        setConflict({ action: recording, combo, withLabel: hit.label })
        return
      }
      updateShortcuts({ ...shortcuts, [recording]: combo })
      setRecording(null)
      setConflict(null)
      notify(`快捷键已更新为 ${combo}`, 'ok')
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [recording, shortcuts])

  const groups = ['播放与预览', '时间线编辑', '工程与工作流'] as const
  const tips: [string, string][] = [
    ['按住 Alt / Shift 拖动片段', '临时关闭时间线磁吸吸附'],
    ['双击参数滑块或数值', '恢复该参数默认值'],
    ['方向键 / 滚轮（+Shift）', '在属性数值上微调或 10 倍大幅调整'],
    ['Ctrl + 滚轮', '围绕鼠标指向时间点缩放时间线'],
    ['Shift + 拖拽轨道空白', '跨轨框选多个片段'],
    ['F8 / F9 / F10', '按住说话语音指令（可在 AI 设置中修改）'],
  ]

  return (
    <Modal title="快捷键自定义与交互一览" className="modal-wide">
      {conflict && (
        <div className="problem" role="alert">
          <AlertTriangle size={15} />
          <span>
            快捷键 <strong>{conflict.combo}</strong> 与「{conflict.withLabel}」冲突，请换一个组合键。
          </span>
          <Button
            className="small"
            onClick={() => {
              const target = shortcutCatalog.find((item) => item.label === conflict.withLabel)
              const next = { ...shortcuts, [conflict.action]: conflict.combo }
              if (target) next[target.id] = ''
              updateShortcuts(next)
              setRecording(null)
              setConflict(null)
            }}
          >
            仍要覆盖
          </Button>
        </div>
      )}
      <div className="shortcuts-grid">
        {groups.map((groupName) => (
          <div key={groupName} className="shortcut-group">
            <h3>{groupName}</h3>
            {shortcutCatalog
              .filter((item) => item.group === groupName)
              .map((item) => {
                const isRec = recording === item.id
                return (
                  <div key={item.id} className="shortcut-row">
                    <span>{item.label}</span>
                    <button
                      type="button"
                      className={'shortcut-key' + (isRec ? ' recording' : '')}
                      aria-label={`修改快捷键 ${item.label}`}
                      onClick={() => {
                        setConflict(null)
                        setRecording(isRec ? null : item.id)
                      }}
                    >
                      <kbd>{isRec ? '按下按键…' : shortcuts[item.id] || '未绑定'}</kbd>
                    </button>
                  </div>
                )
              })}
          </div>
        ))}
        <div className="shortcut-group">
          <h3>指针与修饰键技巧</h3>
          {tips.map(([key, desc]) => (
            <div key={key} className="shortcut-row">
              <span>{desc}</span>
              <kbd>{key}</kbd>
            </div>
          ))}
        </div>
      </div>
      <footer>
        <span className="text-xs text-[var(--muted)]">点击任意按键胶囊即可重新录制，自动检查快捷键冲突。</span>
        <Button
          className="secondary small"
          onClick={() => {
            setRecording(null)
            setConflict(null)
            restoreDefaultShortcuts()
          }}
        >
          <RotateCcw size={13} />
          恢复默认快捷键
        </Button>
      </footer>
    </Modal>
  )
}
function Errors() {
  const [errors, show] = useState<string[]>([])
  useEffect(() => {
    void window.lumia.errors().then(show).catch(notify)
  }, [])
  return (
    <Modal title="错误日志">
      <div className="errors">{errors.length ? errors.map((e, i) => <p key={i}>{e}</p>) : '暂无错误'}</div>
    </Modal>
  )
}
function Status() {
  const job = useEditor((s) => s.job)
  const hasMissing = useEditor((s) => s.missing.length > 0)
  const modal = useEditor((s) => s.modal)
  const recovery = useEditor((s) => s.recovery)
  const restoring = useEditor((s) => s.restoring)
  const queueActive = useEditor((s) => s.queueActive)
  const busy = isBusy(job)
  const failed = job?.status === 'failed'
  const Icon = busy ? LoaderCircle : failed ? AlertTriangle : Check
  return (
    <div className="notifications" role="status">
      {recovery && (
        <div className="toast recovery-toast" role="alert">
          <History size={16} />
          <div className="grow min-w-0">
            <h3>检测到异常退出前的未保存编辑</h3>
            <p>检查点时间：{new Date(recovery.savedAt).toLocaleString()}（rev {recovery.project.revision}）</p>
          </div>
          <Button className="primary small" disabled={busy || queueActive || restoring} onClick={() => void acceptRecovery()}>
            {restoring ? '恢复中…' : '立即恢复'}
          </Button>
          <Button className="small" disabled={restoring} onClick={() => void dismissRecovery()}>
            忽略
          </Button>
        </div>
      )}
      {!modal && <MessageToast />}
      {job && (
        <div className="toast">
          <Icon size={16} />
          <div className="grow min-w-0">
            <h3>
              {job.stage} {job.encoder}
            </h3>
            {busy && <progress max={1} value={job.progress} />}
            {job.message && <p>{job.message}</p>}
            {job.output && <p>{job.output}</p>}
            {job.warnings?.map((w, i) => (
              <p key={i}>{w}</p>
            ))}
          </div>
          {job.status === 'succeeded' && job.kind === 'export' && (
            <Button className="secondary small" onClick={() => void window.lumia.revealExport()}>
              <FolderOpen size={13} />
              打开目录
            </Button>
          )}
          {(failed || (job.restoredIds && hasMissing)) && (
            <Tool
              icon={RotateCcw}
              label="重试"
              onClick={() => {
                if (job.kind === 'import' && state().missing.length)
                  void window.lumia.restoreMedia(state().missing).catch(notify)
                else set({ modal: job.kind })
              }}
            />
          )}
          {busy ? (
            <Button onClick={() => window.lumia.cancel(job.id)}>取消</Button>
          ) : (
            <Tool icon={X} label="关闭通知" onClick={() => set({ job: undefined })} />
          )}
        </div>
      )}
    </div>
  )
}
export function Dialogs() {
  const modal = useEditor((s) => s.modal)
  return (
    <>
      {modal === 'settings' && <Settings />}
      {modal === 'updates' && <UpdatesModal />}
      {modal === 'projects' && <ProjectsModal />}
      {modal === 'licenses' && <LicensesModal />}
      {modal === 'shortcuts' && <ShortcutsModal />}
      <Suspense fallback={null}>
        {modal === 'script2video' && <ScriptToVideoModal />}
        {modal === 'styleCompare' && <StyleCompareModal />}
        {modal === 'production' && <ProductionStudioModal />}
        {modal === 'exchange' && <ExchangeDialog />}
        {modal === 'cover' && <Cover />}
      </Suspense>
      {modal === 'storage' && <StorageModal />}
      {modal === 'paste' && <PasteModal />}
      {modal === 'errors' && <Errors />}
      {modal === 'export' && <Export />}
      {modal === 'bookmark' && <Mark />}
      {modal === 'import' && <ImportDialog />}
      <Status />
    </>
  )
}
