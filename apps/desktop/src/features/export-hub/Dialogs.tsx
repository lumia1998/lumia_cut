import { useEffect, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Check,
  CircleX,
  FileUp,
  FolderPlus,
  LoaderCircle,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react'
import { uid } from '@lumia/editor-core'
import {
  canvasPresets,
  duration,
  outputDimensions,
  rates,
  SECOND,
  timecode,
  type Bookmark,
  type CanvasSize,
  type ExportOptions,
  type FrameRate,
  type ProjectSummary,
} from '@lumia/core-schema'
import { Button, Modal, Tool } from '../../components/ui'
import {
  commit,
  hydrateLoadedProject,
  isBusy,
  notify,
  saveNow,
  set,
  state,
  useEditor,
} from '../editor/state'
import { ImportDialog } from '../style-skills/Assets'
import { Colors } from '../editor/Inspector'
import { Cover } from './Cover'
import { ExchangeDialog } from './Exchange'
import { ScriptToVideoModal } from '../editor/CreatorTools'
import { StyleCompareModal } from '../editor/StyleCompareModal'
import { fontFamily, renderLayers } from '../editor/graphics'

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
      <Field label="默认商用字体">
        <span>{fontFamily} 4.0（免费商用）</span>
      </Field>
      <footer>
        <Button onClick={() => set({ modal: 'licenses' })}>
          <ShieldCheck size={14} />
          版权与许可声明
        </Button>
        <Button onClick={() => set({ modal: 'errors' })}>查看错误日志</Button>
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
                { type: 'settings', settings: { ...p.settings, proxy, ...(background ? { background } : {}) } },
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
  const shortSide = Math.min(p.canvas.width, p.canvas.height)
  const defaultRes: Size = shortSide >= 2160 ? 2160 : shortSide >= 1080 ? 1080 : 720
  const canvasKey = p.canvas.width + 'x' + p.canvas.height
  const [options, change] = useState<ExportOptions>(
    lastCanvasKey === canvasKey && previous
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
  const end = duration(p.tracks)
  const usedIds = new Set(
    [p.tracks.main, ...p.tracks.overlay, ...p.tracks.audio]
      .flatMap((l) => l.clips)
      .flatMap((c) => ('assetId' in c ? [c.assetId] : [])),
  )
  const privateAssets = p.assets.filter((a) => usedIds.has(a.id) && a.origin?.redistribution === 'private')
  const reviewAssets = p.assets.filter((a) => usedIds.has(a.id) && a.origin?.redistribution === 'review')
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
  return (
    <Modal title="导出视频">
      {privateAssets.length > 0 && (
        <div className="problem" role="alert">
          <AlertTriangle size={15} />
          <span>
            时间线包含 {privateAssets.length} 个参考/非公开再分发素材（{privateAssets.map((a) => a.name).slice(0, 2).join('、')}），公开或商业发布前请确认已获授权。
          </span>
        </div>
      )}
      {reviewAssets.length > 0 && !privateAssets.length && (
        <p className="text-xs text-[var(--muted)]">
          包含 {reviewAssets.length} 个在线/AI生成素材，商用请遵守对应供应商条款（详见「版权与许可声明」）。
        </p>
      )}
      <Field label="格式">
        <select
          aria-label="编码格式"
          value={options.codec ?? 'h264'}
          onChange={(e) => change({ ...options, codec: e.target.value as ExportOptions['codec'] })}
        >
          <option value="h264">MP4 / H.264</option>
          <option value="hevc">MP4 / HEVC</option>
        </select>
      </Field>
      <Field label="分辨率">
        <Resolution
          canvas={p.canvas}
          value={options.resolution}
          change={(resolution) =>
            change({ ...options, resolution, bitrate: resolution === 2160 ? 50 : resolution === 1080 ? 16 : 8 })
          }
        />
      </Field>
      <Field label="帧率">
        <Rate value={options.fps} change={(fps) => change({ ...options, fps })} />
      </Field>
      <Field label="码率 (Mbps)">
        <input
          type="number"
          min={1}
          max={100}
          value={options.bitrate}
          onChange={(e) => change({ ...options, bitrate: +e.target.value })}
        />
      </Field>
      <Field label="AAC 音频">
        <input
          type="checkbox"
          checked={options.audio}
          onChange={(e) => change({ ...options, audio: e.target.checked })}
        />
      </Field>
      <Field label="硬件加速">
        <input
          type="checkbox"
          checked={options.hardware}
          onChange={(e) => change({ ...options, hardware: e.target.checked })}
        />
      </Field>
      <footer>
        <span className="time">{timecode(end, p.fps)}</span>
        <Button
          className="primary"
          disabled={!end || pending || options.bitrate < 1 || options.bitrate > 100}
          onClick={submit}
        >
          <FileUp size={15} />
          开始导出
        </Button>
      </footer>
    </Modal>
  )
}
function ProjectsModal() {
  const [list, setList] = useState<ProjectSummary[]>([])
  const [name, setName] = useState('')
  const [presetKey, setPresetKey] = useState('9:16-1080')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    void window.lumia.listProjects().then(setList).catch(notify)
  }, [])
  const createNew = async () => {
    setBusy(true)
    try {
      await saveNow()
      const chosen = canvasPresets.find((c) => c.key === presetKey) ?? canvasPresets[0]
      const res = await window.lumia.createProject(name.trim() || '未命名项目', {
        width: chosen.width,
        height: chosen.height,
      } as CanvasSize)
      hydrateLoadedProject(res)
      notify('已新建工程', 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }
  const openProject = async (id: string) => {
    setBusy(true)
    try {
      await saveNow()
      const res = await window.lumia.switchProject(id)
      hydrateLoadedProject(res)
      notify('已切换工程', 'ok')
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }
  const removeProject = async (id: string) => {
    setBusy(true)
    try {
      setList(await window.lumia.deleteProject(id))
    } catch (error) {
      notify(error)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="项目草稿箱">
      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          <input
            aria-label="新工程名"
            placeholder="新建项目名称"
            className="grow"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <select aria-label="新工程画布" value={presetKey} onChange={(e) => setPresetKey(e.target.value)}>
            {canvasPresets.map((c) => (
              <option key={c.key} value={c.key}>
                {c.label}
              </option>
            ))}
          </select>
          <Button className="primary small" disabled={busy} onClick={() => void createNew()}>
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
                  <Button className="secondary small" disabled={busy} onClick={() => void openProject(p.id)}>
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
  const [docs, setDocs] = useState<{ title: string; license: string; text: string }[]>([])
  useEffect(() => {
    void window.lumia.licenses().then(setDocs).catch(notify)
  }, [])
  return (
    <Modal title="字体版权与第三方开源许可声明">
      <div className="config-list">
        <p>
          <strong>显著声明：</strong>本软件界面与默认视频文字使用 <strong>OPPO Sans 4.0</strong> 免费商用字体，并仅提供开源/免费商用字体白名单与 CC0 合成音效。
        </p>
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
function ShortcutsModal() {
  const groups = [
    {
      title: '播放与预览',
      items: [
        ['Space', '播放 / 暂停'],
        ['← / →', '上一帧 / 下一帧'],
        ['双击画布文字', '直接在预览画面上编辑文字内容'],
        ['滚轮 + 拖拽', '放大预览后平移查看画面细节'],
      ],
    },
    {
      title: '时间线编辑',
      items: [
        ['B', '在播放头位置分割选中片段'],
        ['Delete / Backspace', '删除选中片段'],
        ['Ctrl + D', '复制选中片段'],
        ['Ctrl + Z / Ctrl + Y', '撤销 / 重做'],
        ['Ctrl + S', '立即保存工程与风格草稿'],
        ['M', '在播放头处添加时间线书签'],
        ['Ctrl + 滚轮', '缩放时间线视野'],
        ['右键片段 / 轨道', '打开快捷操作菜单（变速/转场/分离音频/删除）'],
      ],
    },
    {
      title: 'AI 与语音',
      items: [
        ['F8 / F9 / F10', '按住说话输入剪辑指令（可在 AI 设置中修改）'],
        ['Shift + 框选画面', '圈选画面区域发给 AI 副驾驶'],
      ],
    },
  ]
  return (
    <Modal title="快捷键与交互一览" className="modal-wide">
      <div className="shortcuts-grid">
        {groups.map((g) => (
          <div key={g.title} className="shortcut-group">
            <h3>{g.title}</h3>
            {g.items.map(([key, desc]) => (
              <div key={key} className="shortcut-row">
                <kbd>{key}</kbd>
                <span>{desc}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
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
  const message = useEditor((s) => s.message)
  const messageTone = useEditor((s) => s.messageTone)
  const busy = isBusy(job)
  const failed = job?.status === 'failed'
  const Icon = busy ? LoaderCircle : failed ? AlertTriangle : Check
  return (
    <div className="notifications" role="status">
      {message && (
        <div className="toast">
          {messageTone === 'ok' ? <Check size={16} /> : <CircleX size={16} />}
          <span>{message}</span>
          <Tool icon={X} label="忽略" onClick={() => set({ message: undefined, messageTone: undefined })} />
        </div>
      )}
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
          {failed && (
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
      {modal === 'projects' && <ProjectsModal />}
      {modal === 'licenses' && <LicensesModal />}
      {modal === 'shortcuts' && <ShortcutsModal />}
      {modal === 'script2video' && <ScriptToVideoModal />}
      {modal === 'styleCompare' && <StyleCompareModal />}
      {modal === 'exchange' && <ExchangeDialog />}
      {modal === 'cover' && <Cover />}
      {modal === 'errors' && <Errors />}
      {modal === 'export' && <Export />}
      {modal === 'bookmark' && <Mark />}
      {modal === 'import' && <ImportDialog />}
      <Status />
    </>
  )
}
