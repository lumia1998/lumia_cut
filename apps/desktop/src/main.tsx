import { createRoot } from 'react-dom/client'
import { useEffect,useState } from 'react'
import {Workshop} from './features/style-skills/Workshop'
import {failure,invokeStudio,saveDraft,useStudio} from './features/style-skills/client'
import {
  ArrowUpFromLine,
  ArrowLeftRight,
  Check,
  ChevronDown,
  CircleAlert,
  Clapperboard,
  Layers3,
  Save,
  Settings2,
  ImagePlus,
} from 'lucide-react'
import { duration } from '@lumia/core-schema'
import { Button, Logo, Tool } from './components/ui'
import { Library } from './features/editor/Library'
import { Inspector } from './features/editor/Inspector'
import { Preview } from './features/editor/Preview'
import { Timeline } from './features/editor/Timeline'
import { Dialogs } from './features/export-hub/Dialogs'
import { commit, initialize, isBusy, saveNow, set, useEditor } from './features/editor/state'
import { loadFonts } from './features/editor/graphics'
import './styles/theme.css'
import {initAssistant} from './features/editor/assistantState'
import {AssistantDialogs} from './features/editor/Assistant'
import './styles/assistant.css'
import './styles/studio.css'

function App() {
  const [workshop, show] = useState(false)
  const active=useStudio(s=>s.active)
  useEffect(()=>{void invokeStudio({action:'list'},undefined,true).catch(failure)},[])
  const back=async()=>{
    try {await saveDraft();show(false)}catch(error){failure(error)}
  }
  const project = useEditor((s) => s.project)
  const projectSave = useEditor((s) => s.save)
  const dirty=useStudio(s=>!!s.note || (s.draft!==undefined && s.draft!==s.view?.markdown))
  const save=workshop&&dirty?'待保存':projectSave
  const busy = useEditor((s) => isBusy(s.job))
  const Status = save === '已保存' ? Check : save === '保存失败' ? CircleAlert : Save
  return (
    <main>
      <header className="topbar">
        <div className="brand">
          <Logo />
          LumiaCut
        </div>
        <span className="divider" />
        <input
          className="project-name"
          aria-label="项目名"
          key={project.name}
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
        <Button className="save" title="保存 Ctrl+S" onClick={() => {void saveNow();if(workshop)void saveDraft().catch(failure)}}>
          <Status size={14} />
          {save}
        </Button>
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
        <div className="grow" />
        <Button
          className="skill"
          onClick={() => {
            set({ playing: false })
            show(true)
          }}
        >
          <Layers3 size={15} />
          <span className="truncate">技能: {active?.name??'未挂载'}</span>
          <ChevronDown size={13} />
        </Button>
        {!workshop&&<Tool label="封面工坊" icon={ImagePlus} size={18} onClick={()=>set({modal:'cover',playing:false})}/>}
        {!workshop&&<Tool label="时间线互导" icon={ArrowLeftRight} disabled={busy} onClick={()=>set({modal:'exchange',playing:false})}/>}
        <Tool label="项目设置" icon={Settings2} size={18} onClick={() => set({ modal: 'settings' })} />
        <Button
          className="primary export"
          disabled={busy || !duration(project.tracks)}
          onClick={() => {
            set({ playing: false, modal: 'export' })
          }}
        >
          <ArrowUpFromLine size={16} />
          Export
        </Button>
      </header>
      {workshop ? (
        <Workshop back={back}/>
      ) : (
        <>
          <div className="upper">
            <Library />
            <Preview />
            <Inspector />
          </div>
          <Timeline />
        </>
      )}
      <Dialogs />
      <AssistantDialogs/>
    </main>
  )
}
const root = createRoot(document.getElementById('root')!)
Promise.all([initialize(saveDraft), loadFonts()])
  .then(() => {initAssistant();root.render(<App />)})
  .catch((error) => {
    root.render(
      <div className="empty">
        <CircleAlert />
        <h2>无法加载工作台</h2>
        <p>{String(error)}</p>
      </div>,
    )
  })
