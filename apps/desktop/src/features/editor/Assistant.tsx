import {useEffect,useRef,useState} from 'react'
import {ArrowUp,Check,CloudDownload,LoaderCircle,Mic,RotateCcw,Settings2,Square} from 'lucide-react'
import {allClips,snapFrame,timecode,type AssistantSettings,type OnlineMedia,type Transcript,type AiJob} from '@lumia/core-schema'
import {assistantPatch,captions,proposalGroups,replace} from '@lumia/editor-core'
import {Button,Tool,Modal} from '../../components/ui'
import {commit,notify,seek,set,state,useEditor} from './state'
import {aiSet,analyze,ask,changes,decide,enqueue,propose,record,refresh,revert,useAI} from './assistantState'

function Progress({job}:{job:AiJob}){
  return <div className="ai-progress"><div className="grow"><p>{job.stage}</p><progress value={job.progress} max={1}/></div>
    <Tool icon={Square} label="取消任务" size={13} onClick={()=>window.lumia.stopAi(job.id)}/></div>
}
export function Copilot(){
  const {messages,pending,confirmed,recording,jobs,status,undoRevision,region}=useAI()
  const [text,edit]=useState('')
  const bottom=useRef<HTMLDivElement>(null)
  const project=useEditor(s=>s.project)
  const selected=useEditor(s=>s.selected)
  const conflict=pending && pending.baseRevision!==project.revision
  useEffect(()=>{bottom.current?.scrollIntoView({block:'nearest'})},[messages,pending])
  const action=(index:number)=> <div className="review-actions">
    <Button onClick={()=>decide(index,false)}>{index===-1?'全部拒绝':'拒绝'}</Button>
    <Button disabled={!!conflict} className="primary small" onClick={()=>decide(index,true)}><Check size={14}/>{confirmed===index?'确认修改':index===-1?'全部接受':'接受'}</Button>
  </div>
  return <div className="copilot">
    <div className="ai-scroll">
      {!messages.length&&!pending&&<div className="ai-welcome"><h3>{selected.length?'编辑选中片段':'常用操作'}</h3>
        {['在这里添加书签','分割当前片段','把当前片段后面两秒删掉'].map((command,i)=>
          <Button className="suggestion" key={command} disabled={i>0 && !selected.length && !project.tracks.main.clips.length} onClick={()=>ask(command)}>{command}</Button>)}
      </div>}
      {messages.map((m,i)=><div key={i} className={'bubble '+m.role}>{m.text}{m.source&&<p>{m.source}</p>}</div>)}
      {pending&&<div className="review"><h3>{pending.summary}</h3>
        {conflict&&<p className="conflict">工程已更新，请拒绝后重新提交</p>}
        {proposalGroups(pending).map((ops,i)=><div className="review-op" key={i}>
          {ops.map((op,n)=>{
            if(op.type==='addTrack')return null
            if(op.type==='generateSticker')return <p key={n}>{op.provider} / {op.prompt} / {timecode(op.at,project.fps)}</p>
            const item=op.type==='insert'||op.type==='replace'?op.clip:op.type==='remove'?allClips(project.tracks).find(c=>c.id===op.id):undefined
            return <p key={n}>{op.type==='remove'?'− 删除':op.type==='replace'?'修改':'+ 新增'} {item?timecode(item.start,project.fps)+' → '+timecode(item.end,project.fps):pending.intent}</p>
          })}{action(i)}
        </div>)}
        {proposalGroups(pending).length>1&&action(-1)}
      </div>}
      {undoRevision===project.revision&&<Tool label="撤销本次修改" icon={RotateCcw} onClick={revert}>撤销本次修改</Tool>}
      <div ref={bottom}/>
    </div>
    {jobs.map(job=><Progress key={job.id} job={job}/>)}
    <form className="chatbox" onSubmit={e=>{e.preventDefault();ask(text);edit('')}}>
      {region&&<Button type="button" title="移除圈选" onClick={()=>aiSet({region:undefined})}><img src={region.thumbnail} height={30} width={50} alt="圈选截图"/>{timecode(region.tick,project.fps)} ×</Button>}
      <textarea aria-label="剪辑指令" placeholder={recording?'正在听…':'输入剪辑指令'} value={text} maxLength={5000} onChange={e=>edit(e.target.value)}
        onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit()}}}/>
      <div className="flex items-center gap-1">
        <Tool icon={Settings2} label="AI 设置" onClick={()=>set({modal:'ai'})}/>
        <Tool icon={Mic} label="按住说话" aria-pressed={recording}
          onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);void record(true)}}
          onLostPointerCapture={()=>record(false)} onKeyDown={e=>{if(e.key===' ')void record(true)}} onKeyUp={e=>{if(e.key===' ')void record(false)}}>
          {recording?'正在听':status?.settings.hotkey??'F8'}</Tool>
        <div className="grow"/>
        <Button type="submit" className="primary small" disabled={!text.trim()||!!pending} aria-label="发送"><ArrowUp size={16}/></Button>
      </div>
    </form>
  </div>
}
export function Ghost({lane,zoom}:{lane:string,zoom:number}){
  const pending=useAI(s=>s.pending)
  if(!pending)return null
  return changes(pending).filter(c=>c.clip.trackId===lane).map(({clip,label,type})=>
    <div key={clip.id} className={'ghost '+type} style={{left:clip.start/120000*zoom,width:(clip.end-clip.start)/120000*zoom}}>{label}</div>)
}
export function GhostLanes({side,zoom}:{side:'overlay'|'audio',zoom:number}){
  const pending=useAI(s=>s.pending)
  if(!pending)return null
  const added=pending.operations.flatMap(op=>
    op.type==='addTrack' && ((side==='audio')===(op.track.kind==='audio')) ? [op.track] : []
  )
  if(!added.length)return null
  return <>
    {added.map(lane=><div key={lane.id} className={'lane ghost-lane '+lane.kind} data-ghost-lane={lane.id}>
      <div className="lane-name"><span className="track-label">+ 新轨</span></div>
      <div className="track"><Ghost lane={lane.id} zoom={zoom}/></div>
    </div>)}
  </>
}
function Notes({record}:{record:Transcript}){
  const a=record.analysis
  if(!a)return null
  const update=(summary:string,tags:string[])=>commit('编辑摘要',[{type:'transcript',record:{...record,analysis:{...a,summary,tags}}}])
  return <details open><summary>摘要和标签</summary><p>{a.source}</p>
    <textarea key={a.summary} aria-label="内容摘要" defaultValue={a.summary} onBlur={e=>{if(e.target.value!==a.summary)update(e.target.value,a.tags)}}/>
    <input key={a.tags.join()} aria-label="标签" defaultValue={a.tags.join('，')} onBlur={e=>{if(e.target.value!==a.tags.join('，'))update(a.summary,e.target.value.split(/[，,]/).filter(Boolean))}}/>
    {a.chapters.map((c,i)=><Button key={i} onClick={()=>seek(c.at)}>{c.title}</Button>)}
  </details>
}
export function TranscriptPanel(){
  const p=useEditor(s=>s.project)
  const selected=useEditor(s=>s.selected)
  const {jobs,assetId,autoTags}=useAI()
  const [language,change]=useState<'zh'|'en'|'auto'>('zh')
  const sources=p.assets.filter(a=>a.hasAudio)
  const id=sources.find(a=>a.id===assetId)?.id??sources[0]?.id
  const record=p.transcripts.find(t=>t.assetId===id)
  const job=jobs.find(j=>j.kind==='transcribe'||j.kind==='analyze')
  const linked=allClips(p.tracks).filter(c=>'assetId' in c&&c.assetId===id)
  const item=linked.find(c=>selected.includes(c.id))??linked[0]
  const offset=item?item.start-item.in:0
  const save=(format:'srt'|'ass')=>window.lumia.subtitles(format,p,id).then(ok=>{if(ok)notify('字幕已导出')}).catch(notify)
  if(!id)return <div className="empty"><p>选择带音频的素材</p><Button className="secondary" onClick={()=>set({modal:'import'})}>导入素材</Button></div>
  return <div className="transcript">
    <select aria-label="转写素材" value={id} onChange={e=>aiSet({assetId:e.target.value})}>{sources.map(a=><option key={a.id} value={a.id}>{a.name}</option>)}</select>
    <div className="flex gap-2 items-center">
      <select aria-label="转写语言" value={language} onChange={e=>change(e.target.value as typeof language)}><option value="zh">中文</option><option value="en">英语</option><option value="auto">自动识别</option></select>
      <Button className="small primary" disabled={!!job} onClick={()=>enqueue({type:'transcribe',assetId:id,language})}>{record?'重新转写':'开始转写'}</Button>
    </div>
    <label className="flex items-center gap-2"><input type="checkbox" checked={autoTags} onChange={e=>aiSet({autoTags:e.target.checked})}/>自动生成摘要和标签</label>
    {job&&<Progress job={job}/>}
    {record&&<>
      <div className="flex flex-wrap gap-1"><Button className="secondary" onClick={()=>{try {commit('生成字幕',captions(p,record,selected))}catch(e){notify(e)}}}>生成字幕</Button>
        <Button onClick={()=>save('srt')}>SRT</Button><Button onClick={()=>save('ass')}>ASS</Button>
        <Button disabled={!!job} onClick={()=>analyze(record)}>提取摘要</Button></div>
      <p>{record.source}</p><Notes key={id} record={record}/>
      {record.segments.map((s,i)=><div className="utterance" key={id+'-'+i+'-'+s.text}>
        <button className="time" onClick={()=>seek(s.start+offset)}>{timecode(s.start,p.fps)}</button>
        <textarea aria-label={'第'+(i+1)+'段'} defaultValue={s.text} maxLength={500} onBlur={e=>{
          const text=e.target.value.trim()
          if(!text){e.target.value=s.text;return}
          if(text===s.text)return
          const segments=record.segments.map((segment,index)=>index===i?{...segment,text,words:[]}:segment)
          const edits=allClips(p.tracks).flatMap(c=>c.kind==='text'&&c.caption?.assetId===id&&c.caption.segment===i&&c.text===s.text?[replace({...c,text})]:[])
          commit('修订逐字稿',[{type:'transcript',record:{...record,segments}},...edits])
        }}/>
        {s.words.length>0&&<details><summary>字级时间</summary>{s.words.map((word,n)=><button key={n} title={timecode(word.start,p.fps)} onClick={()=>seek(word.start+offset)}>{word.text}</button>)}</details>}
        {item&&s.start>=item.in&&s.end<=item.out&&<Button onClick={()=>{
          try{const at=snapFrame(s.start+offset,p.fps)
            if(at<=item.start||at>=item.end)throw Error('该段已位于片段边界')
            const start={...item,end:at,out:item.in+at-item.start}
            const end={...item,id:crypto.randomUUID(),start:at,in:start.out}
            propose(assistantPatch(p,'分割片段',[replace(start),{type:'insert',clip:end}]))
          }catch(error){notify(error)}
        }}>在此分割</Button>}
      </div>)}
    </>}
  </div>
}
const providers={local:'本地 Qwen',ollama:'Ollama',openai:'OpenAI 兼容',gemini:'Gemini',anthropic:'Anthropic'}
const sources={freesound:'Freesound 音效',pixabay:'Pixabay 图片',pexels:'Pexels 视频'}
type Service=keyof typeof sources
function Key({name}:{name:Service|'openai'|'gemini'|'anthropic'}){
  const configured=useAI(s=>s.status?.configured.includes(name))
  return <Button className="secondary" onClick={async()=>{try{await window.lumia.serviceKey(name);await refresh()}catch(error){notify(error)}}}>{configured?'管理密钥':'配置密钥'}</Button>
}
function Preferences({initial}:{initial:AssistantSettings}){
  const [config,change]=useState(initial)
  const status=useAI(s=>s.status)
  const setValue=(v:Partial<AssistantSettings>)=>change({...config,...v})
  const {provider}=config
  return <Modal title="AI 设置">
    <div className="config-list">
      <label>对话模型<select value={provider} onChange={e=>setValue({provider:e.target.value as typeof provider,model:''})}>{Object.entries(providers).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label>
      {provider!=='local'&&<label>模型名称<input value={config.model} onChange={e=>setValue({model:e.target.value})}/></label>}
      {provider==='openai'&&<label>接口地址<input placeholder="https://api.openai.com/v1" value={config.endpoint} onChange={e=>setValue({endpoint:e.target.value})}/></label>}
      {provider!=='local'&&provider!=='ollama'&&<><div className="flex items-center justify-between"><p>对话内容将发送给 {providers[provider]}</p><Key name={provider}/></div>
      <label>允许发送逐字稿<input type="checkbox" checked={config.shareTranscript} onChange={e=>setValue({shareTranscript:e.target.checked})}/></label>
      <label>允许发送技能总纲和命中凭证文字<input type="checkbox" checked={config.shareSkill??false} onChange={e=>setValue({shareSkill:e.target.checked})}/></label></>}
      <label>按住说话<select value={config.hotkey} onChange={e=>setValue({hotkey:e.target.value as typeof config.hotkey})}>{['F8','F9','F10'].map(key=><option key={key}>{key}</option>)}</select></label>
      <label>最长录音（秒）<input type="number" min={3} max={60} value={config.maxSeconds} onChange={e=>setValue({maxSeconds:+e.target.value})}/></label>
      <label>本地 MCP 服务<input type="checkbox" checked={config.mcp} onChange={e=>setValue({mcp:e.target.checked})}/></label>
      {status?.mcpPort&&<p>127.0.0.1:{status.mcpPort} / mcp</p>}
      {status?.models.map(m=><div key={m.name} className="flex justify-between"><span>{m.name}</span><p>{m.ready?'已安装':Math.ceil(m.bytes/1048576)+' MB，首次使用时下载'}</p></div>)}
    </div>
    <footer><Button onClick={()=>refresh(true)}>{status?.state==='ready'?'刷新模型状态':'启动本地服务'}</Button>
      <Button className="primary" onClick={async()=>{try{aiSet({status:await window.lumia.preferences(config)});set({modal:null})}catch(error){notify(error)}}}>保存设置</Button></footer>
  </Modal>
}
function Resources(){
  const [provider,change]=useState<Service>('freesound')
  const [items,show]=useState<OnlineMedia[]>([])
  const [term,search]=useState('')
  const [busy,wait]=useState(false)
  const configured=useAI(s=>s.status?.configured.includes(provider))
  return <Modal title="在线素材">
    <div className="flex items-center gap-1">{Object.entries(sources).map(([key,name])=><Button key={key} aria-pressed={provider===key} onClick={()=>{change(key as Service);show([])}}>{name}</Button>)}<Key name={provider}/></div>
    {configured&&<form className="flex gap-2" onSubmit={e=>{e.preventDefault();wait(true);void window.lumia.online(provider,term).then(show).catch(notify).finally(()=>wait(false))}}>
      <input aria-label="搜索在线素材" className="grow" placeholder="搜索素材" value={term} onChange={e=>search(e.target.value)}/>
      <Button className="primary" disabled={busy||!term.trim()}>{busy?<LoaderCircle/>:'搜索'}</Button></form>}
    <div className="config-list">{items.map(item=><div key={item.id}><h3>{item.title}</h3><p>{item.author} / {item.license}</p><p className="url">{item.url}</p>
      <Tool label="下载并导入" icon={CloudDownload} onClick={()=>{set({modal:null});void window.lumia.cacheMedia(item.id,state().project.settings.proxy).catch(notify)}}>下载并导入</Tool></div>)}</div>
  </Modal>
}
export function AssistantDialogs(){
  const modal=useEditor(s=>s.modal)
  const status=useAI(s=>s.status)
  useEffect(()=>{if(modal==='ai'||modal==='online')void refresh()},[modal])
  if(modal==='ai'&&status)return <Preferences initial={status.settings}/>
  if(modal==='online')return <Resources/>
  return null
}
