import { useEffect, useState, type ReactNode } from 'react'
import {
  AlertTriangle,
  Check,
  CircleX,
  FileUp,
  LoaderCircle,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react'
import { uid } from '@lumia/editor-core'
import {
  SECOND,
  duration,
  rates,
  timecode,
  type Bookmark,
  type ExportOptions,
  type FrameRate,
} from '@lumia/core-schema'
import { Button, Modal, Tool } from '../../components/ui'
import { commit, isBusy, notify, saveNow, set, state, useEditor } from '../editor/state'
import {ImportDialog} from '../style-skills/Assets'
import { Colors } from '../editor/Inspector'
import {Cover} from './Cover'
import {ExchangeDialog} from './Exchange'
import { fontFamily, renderLayers } from '../editor/graphics'

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  )
}
type Size=ExportOptions['resolution']
function Resolution({ value, change }: { value: Size; change: (v: Size) => void }) {
  return (
    <select value={value} onChange={(e) => change(+e.target.value as Size)}>
      <option value={2160}>3840 × 2160 (4K)</option>
      <option value={1080}>1920 × 1080</option>
      <option value={720}>1280 × 720</option>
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
  const [resolution, size] = useState(p.canvas.height)
  const [proxy, height] = useState(p.settings.proxy)
  return (
    <Modal title="项目设置">
      <Field label="画布">
        <Resolution value={resolution} change={size} />
      </Field>
      <Field label="帧率">
        <Rate value={fps} change={rate} />
      </Field>
      <Field label="新导入素材的代理">
        <select value={proxy} onChange={(e) => height(+e.target.value as typeof proxy)}>
          <option value={1080}>1920 × 1080</option>
          <option value={720}>1280 × 720</option>
          <option value={540}>960 × 540</option>
        </select>
      </Field>
      <Field label="界面与文字字体">
        <span>{fontFamily} 4.0</span>
      </Field>
      <footer>
        <Button onClick={() => set({ modal: 'errors' })}>查看错误日志</Button>
        <Button
          className="primary"
          onClick={() => {
            const canvas =
              resolution===2160 ? ({width:3840,height:2160} as const) : resolution === 1080
                ? ({ width: 1920, height: 1080 } as const)
                : ({ width: 1280, height: 720 } as const)
            if (
              commit('修改项目设置', [
                { type: 'format', fps, canvas },
                { type: 'settings', settings: { ...p.settings, proxy } },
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
let lastCanvas:Size|undefined
function Export() {
  const p = useEditor((s) => s.project)
  const [options, change] = useState<ExportOptions>(
    lastCanvas===p.canvas.height && previous ? previous : {
      fps: p.fps,
      resolution: p.canvas.height,
      hardware: true,
      audio: true,
      bitrate: p.canvas.height===2160?50:16,
    },
  )
  const [pending, busy] = useState(false)
  const end = duration(p.tracks)
  const submit = async () => {
    busy(true)
    previous = options
    lastCanvas=p.canvas.height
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
      <Field label="格式">
        <select aria-label="编码格式" value={options.codec??'h264'} onChange={e=>change({...options,codec:e.target.value as ExportOptions['codec']})}>
          <option value="h264">MP4 / H.264</option><option value="hevc">MP4 / HEVC</option>
        </select>
      </Field>
      <Field label="分辨率">
        <Resolution
          value={options.resolution}
          change={(resolution) => change({ ...options, resolution,bitrate:resolution===2160?50:resolution===1080?16:8 })}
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
      {modal === 'exchange' && <ExchangeDialog/>}
      {modal === 'cover' && <Cover/>}
      {modal === 'errors' && <Errors />}
      {modal === 'export' && <Export />}
      {modal === 'bookmark' && <Mark />}
      {modal === 'import' && <ImportDialog/>}
      <Status />
    </>
  )
}
