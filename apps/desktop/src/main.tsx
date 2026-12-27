import { createRoot } from 'react-dom/client'
import { useEffect, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react'
import { Workshop } from './features/style-skills/Workshop'
import { failure, invokeStudio, saveDraft, useStudio } from './features/style-skills/client'
import {
  ArrowUpFromLine,
  ArrowLeftRight,
  Check,
  ChevronDown,
  CircleAlert,
  Clapperboard,
  FolderKanban,
  Keyboard,
  Layers3,
  PlugZap,
  Save,
  Settings2,
  ShieldCheck,
  Sparkles,
  ImagePlus,
  WandSparkles,
} from 'lucide-react'
import { duration } from '@lumia/core-schema'
import { Button, Logo, Tool } from './components/ui'
import { Library } from './features/editor/Library'
import { Inspector } from './features/editor/Inspector'
import { Preview } from './features/editor/Preview'
import { Timeline } from './features/editor/Timeline'
import { Dialogs } from './features/export-hub/Dialogs'
import { useExportQueue } from './features/editor/exportQueueState'
import { commit, initialize, isBusy, saveNow, set, useEditor } from './features/editor/state'
import { loadFonts } from './features/editor/graphics'
import './styles/theme.css'
import { initAssistant, useAI } from './features/editor/assistantState'
import { AssistantDialogs } from './features/editor/Assistant'
import './styles/assistant.css'
import './styles/studio.css'
import './styles/visual.css'

type LayoutSizes = { left?: number; right?: number; timeline?: number }
const LAYOUT_KEY = 'lumiacut.layout.v1'
function loadLayout(): LayoutSizes {
  try {
    const parsed = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}') as LayoutSizes
    return {
      ...(typeof parsed.left === 'number' && parsed.left >= 240 && parsed.left <= 560 ? { left: parsed.left } : {}),
      ...(typeof parsed.right === 'number' && parsed.right >= 240 && parsed.right <= 560 ? { right: parsed.right } : {}),
      ...(typeof parsed.timeline === 'number' && parsed.timeline >= 180 && parsed.timeline <= 600
        ? { timeline: parsed.timeline }
        : {}),
    }
  } catch {
    return {}
  }
}

function App() {
  const [workshop, show] = useState(false)
  const [layout, setLayout] = useState<LayoutSizes>(loadLayout)
  const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight })
  useEffect(() => {
    const update = () => setViewport({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])
  // Outer margins (16px) and two splitters (14px) take 30px. Never let sidebars squeeze preview below minimum.
  const minPreview = viewport.width < 1180 ? 300 : 360
  const available = Math.max(480, viewport.width - 30 - minPreview)
  const compact = viewport.width <= 1280
  const maxLeft = Math.max(240, Math.min(520, available - 240))
  const left = Math.max(
    240,
    Math.min(layout.left ?? (compact ? 286 : Math.min(420, Math.round(viewport.width * 0.24))), maxLeft),
  )
  const maxRight = Math.max(240, Math.min(520, available - left))
  const right = Math.max(
    240,
    Math.min(layout.right ?? (compact ? 256 : Math.min(370, Math.round(viewport.width * 0.22))), maxRight),
  )
  const maxTimeline = Math.max(180, viewport.height - 360)
  const active = useStudio((s) => s.active)
  const aiStatus = useAI((s) => s.status)
  useEffect(() => {
    void invokeStudio({ action: 'list' }, undefined, true).catch(failure)
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout))
    } catch {
      // ignore storage failure
    }
  }, [layout])
  const startResize =
    (axis: 'left' | 'right' | 'timeline') => (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      const handle = e.currentTarget
      const prevEl = handle.previousElementSibling as HTMLElement | null
      const nextEl = handle.nextElementSibling as HTMLElement | null
      const startX = e.clientX
      const startY = e.clientY
      const startSize =
        axis === 'left'
          ? (prevEl?.getBoundingClientRect().width ?? left)
          : axis === 'right'
            ? (nextEl?.getBoundingClientRect().width ?? right)
            : (nextEl?.getBoundingClientRect().height ?? 290)
      document.body.classList.add(axis === 'timeline' ? 'resizing-y' : 'resizing-x')
      const move = (ev: PointerEvent) => {
        if (axis === 'left') {
          const max = Math.max(240, Math.min(520, available - right))
          setLayout((s) => ({ ...s, left: Math.round(Math.max(240, Math.min(max, startSize + (ev.clientX - startX)))) }))
        } else if (axis === 'right') {
          const max = Math.max(240, Math.min(520, available - left))
          setLayout((s) => ({ ...s, right: Math.round(Math.max(240, Math.min(max, startSize - (ev.clientX - startX)))) }))
        } else {
          const max = Math.min(600, maxTimeline)
          setLayout((s) => ({
            ...s,
            timeline: Math.round(Math.max(180, Math.min(max, startSize - (ev.clientY - startY)))),
          }))
        }
      }
      const stop = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
        window.removeEventListener('blur', stop)
        document.body.classList.remove('resizing-x', 'resizing-y')
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
      window.addEventListener('blur', stop)
    }
  const back = async () => {
    try {
      await saveDraft()
      show(false)
    } catch (error) {
      failure(error)
    }
  }
  const project = useEditor((s) => s.project)
  const projectSave = useEditor((s) => s.save)
  const dirty = useStudio((s) => !!s.note || (s.draft !== undefined && s.draft !== s.view?.markdown))
  const save = workshop && dirty ? '待保存' : projectSave
  const busy = useEditor((s) => isBusy(s.job) || !!s.queueActive)
  const hasQueue = useExportQueue((s) => s.running || s.items.length > 0)
  const queueActive = useEditor((s) => s.queueActive)
  const Status = save === '已保存' ? Check : save === '保存失败' ? CircleAlert : Save
  const aiProvider = aiStatus?.settings.provider ?? 'local'
  const magpieReady = Boolean(aiStatus?.magpie?.ok)
  const aiReady =
    aiProvider === 'magpie'
      ? magpieReady
      : aiProvider === 'local'
        ? aiStatus?.state === 'ready'
        : Boolean(aiStatus?.settings.model)
  const aiChipLabel =
    aiProvider === 'magpie'
      ? magpieReady
        ? `Magpie (${aiStatus?.magpie?.models.length ?? 0})`
        : 'Magpie 未连'
      : aiProvider === 'local'
        ? magpieReady
          ? '本地 AI / Magpie 可用'
          : '本地 AI'
        : `${aiProvider.toUpperCase()}`
  const mainStyle = {
    '--left-pane': `${left}px`,
    '--right-pane': `${right}px`,
    '--timeline-height': layout.timeline ? `${Math.min(maxTimeline, layout.timeline)}px` : undefined,
  } as CSSProperties
  return (
    <main style={mainStyle} className={workshop ? 'in-workshop' : undefined}>
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <Logo />
            <span className="brand-text">LumiaCut</span>
          </div>
          <span className="divider" />
          <Tool
            label="项目草稿箱"
            icon={FolderKanban}
            size={16}
            disabled={busy}
            onClick={() => set({ modal: 'projects', playing: false })}
          />
          <input
            className="project-name"
            aria-label="项目名"
            key={project.id + ':' + project.name}
            defaultValue={project.name}
            maxLength={80}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
            onBlur={(e) => {
              const name = e.target.value.trim()
              if (name && name !== project.name) commit('重命名', [{ type: 'rename', name }])
              else e.target.value = project.name
            }}
          />
          <Button
            className="save"
            title="保存 Ctrl+S"
            onClick={() => {
              void saveNow()
              if (workshop) void saveDraft().catch(failure)
            }}
          >
            <Status size={14} />
            <span className="save-text">{save}</span>
          </Button>
        </div>
        <div className="workspace">
          <Button aria-pressed={!workshop} onClick={back}>
            <Clapperboard size={16} />
            剪辑台
          </Button>
          <Button
            aria-pressed={workshop}
            onClick={() => {
              set({ playing: false })
              show(true)
            }}
          >
            <Layers3 size={16} />
            风格技能坊
          </Button>
        </div>
        <div className="topbar-right">
          <Button
            className={'ai-pill' + (aiReady || magpieReady ? ' ready' : '')}
            title="点击配置 AI 对话引擎、Magpie 网关与生图模型"
            onClick={() => set({ modal: 'ai', playing: false })}
          >
            <span className={'status-dot' + (aiReady || magpieReady ? ' on' : '')} aria-hidden />
            {aiProvider === 'magpie' || magpieReady ? <PlugZap size={13} /> : <Sparkles size={13} />}
            <span className="truncate">{aiChipLabel}</span>
          </Button>
          <Button
            className="skill"
            onClick={() => {
              set({ playing: false })
              show(true)
            }}
          >
            <Layers3 size={15} />
            <span className="truncate">{active?.name ?? '未挂载'}</span>
            <ChevronDown size={13} />
          </Button>
          {!workshop && (
            <Tool
              label="创作工作台"
              icon={WandSparkles}
              size={17}
              onClick={() => set({ modal: 'production', productionTab: 'multicam', playing: false })}
            />
          )}
          {!workshop && (
            <Tool
              label="封面工坊"
              icon={ImagePlus}
              size={17}
              onClick={() => set({ modal: 'cover', playing: false })}
            />
          )}
          {!workshop && (
            <Tool
              label="时间线互导"
              icon={ArrowLeftRight}
              disabled={busy}
              onClick={() => set({ modal: 'exchange', playing: false })}
            />
          )}
          <Tool
            label="快捷键一览"
            icon={Keyboard}
            size={16}
            onClick={() => set({ modal: 'shortcuts' })}
          />
          <Tool
            label="版权与许可声明"
            icon={ShieldCheck}
            size={16}
            onClick={() => set({ modal: 'licenses' })}
          />
          <Tool label="项目设置" icon={Settings2} size={17} onClick={() => set({ modal: 'settings' })} />
          <Button
            className="primary export"
            disabled={(busy && !queueActive) || (!hasQueue && !duration(project.tracks))}
            onClick={() => {
              set({ playing: false, modal: 'export' })
            }}
          >
            <ArrowUpFromLine size={16} />
            导出
          </Button>
        </div>
      </header>
      {workshop ? (
        <Workshop back={back} />
      ) : (
        <>
          <div className="upper">
            <Library />
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整左侧资源栏宽度"
              className="split-handle vertical"
              title="拖拽调整宽度，双击恢复默认"
              onPointerDown={startResize('left')}
              onDoubleClick={() => setLayout((s) => ({ ...s, left: undefined }))}
            />
            <Preview />
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="调整右侧属性与 AI 栏宽度"
              className="split-handle vertical"
              title="拖拽调整宽度，双击恢复默认"
              onPointerDown={startResize('right')}
              onDoubleClick={() => setLayout((s) => ({ ...s, right: undefined }))}
            />
            <Inspector />
          </div>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="调整时间线高度"
            className="split-handle horizontal"
            title="拖拽调整时间线高度，双击恢复默认"
            onPointerDown={startResize('timeline')}
            onDoubleClick={() => setLayout((s) => ({ ...s, timeline: undefined }))}
          />
          <Timeline />
        </>
      )}
      <Dialogs />
      <AssistantDialogs />
    </main>
  )
}
const root = createRoot(document.getElementById('root')!)
Promise.all([initialize(saveDraft), loadFonts()])
  .then(() => {
    initAssistant()
    root.render(<App />)
  })
  .catch((error) => {
    root.render(
      <div className="empty">
        <CircleAlert />
        <h2>无法加载工作台</h2>
        <p>{String(error)}</p>
      </div>,
    )
  })
