import { allClips,frame,initialTransform,SECOND,snapFrame, type Clip,type Project,type Transcript,type TimelineOperation as Op,type PatchProposal } from '@lumia/core-schema'
import { apply,cut,insert,makeTrack,patch,remove,replace,uid } from './index'
import {transformAt,updateTransform} from './motion'

export function assistantPatch(p:Project,intent:string,ops:Op[]):PatchProposal {
  if(!ops.length) throw Error('当前选区无法执行这个操作')
  const change:PatchProposal={...patch(p,intent,ops),actor:'agent'}
  apply(p,change)
  return change
}
export function parseCommand(p:Project,selected:string[],tick:number,text:string) {
  const normalized=text.replace(/[。，！？、：\s]/g,'').replaceAll('两','二')
  const items=allClips(p.tracks)
  const target=items.find(c=>c.id===selected[0]) ?? p.tracks.main.clips.find(c=>tick>=c.start && tick<c.end)
  if (/书签|打[个]?标记/.test(normalized)) return assistantPatch(p,'添加书签',[{type:'bookmark',bookmark:{id:uid(),at:tick,note:text.slice(0,200),color:'amber'}}])
  if (/^(插入|添加)(文字|标题)/.test(normalized)) {
    const ops=insert(p,'text',tick)
    const last=ops.at(-1)
    if(last?.type==='insert' && last.clip.kind==='text') last.clip.text=text.replace(/^(插入|添加)(文字|标题)[：: ]*/,'').slice(0,500)
    return assistantPatch(p,'添加文字',ops)
  }
  if (!/删除|删掉|删去|去掉|剪掉|裁掉|分割|切开|静音|放大|缩小|音量/.test(normalized)) return
  if (!target) throw Error('请先选中片段')
  const number=normalized.match(/([0-9.]+|[一二三四五六七八九十]+)(秒|%|倍)/)
  const digits='零一二三四五六七八九十'
  const n=number ? Number(number[1])||digits.indexOf(number[1]) : 0
  if(/分割|切开/.test(normalized)) return assistantPatch(p,'分割片段',cut(target,tick,'split'))
  if(/静音|音量|放大|缩小/.test(normalized)) {
    const transform={...transformAt(target,tick)}
    if(normalized.includes('静音')) transform.volume=normalized.includes('取消')?1:0
    else if(normalized.includes('音量')) transform.volume=n/100
    else transform.scale=number?.[2]==='%' ? n/100 : transform.scale * (normalized.includes('缩小')?1/(n||2):n||2)
    const next=/静音|音量/.test(normalized)?{...target,transform:{...target.transform,volume:transform.volume}}:updateTransform(target,tick,transform)
    return assistantPatch(p,'修改片段属性',[replace(next)])
  }
  if(number?.[2]==='秒' && n>0){
    const amount=snapFrame(n*SECOND,p.fps)
    const head=/前面|开头|前[0-9一二三四五六七八九十]/.test(normalized)
    return assistantPatch(p,'裁掉'+(head?'开头':'末尾')+n+'秒',cut(target,head?target.start+amount:target.end-amount,head?'left':'right'))
  }
  if (!/^(把)?(删除|删掉)(当前|选中|所选)?(的)?片段$|^(把)?(当前|选中|所选)(的)?片段(删除|删掉)$/.test(normalized)) return
  return assistantPatch(p,'删除片段',remove(p,selected.length?selected:[target.id]))
}

export function proposalGroups(change:PatchProposal) {
  const groups:Op[][]=[]
  const pending:Op[]=[]
  for(const op of change.operations){
    if(op.type==='addTrack') pending.push(op)
    else groups.push([...pending.splice(0),op])
  }
  if(pending.length) groups.push(pending)
  if(change.intent==='分割片段'||change.operations.some(op=>op.type==='remove')&&change.operations.some(op=>op.type==='replace')) return [change.operations]
  return groups
}
export function captions(p:Project,t:Transcript,selected:string[]) {
  const source=allClips(p.tracks).filter(c=>'assetId' in c && c.assetId===t.assetId)
  const media=source.find(c=>selected.includes(c.id)) ?? source[0]
  const offset=media ? media.start-media.in:0
  const lane=makeTrack('text')
  const ops:Op[]=[{type:'addTrack',track:lane}]
  let last=0
  for(const [i,segment] of t.segments.entries()) {
    const start=Math.max(last,media?.start??0,snapFrame(segment.start+offset,p.fps))
    const end=Math.min(media?.end??Infinity,snapFrame(segment.end+offset,p.fps))
    if(end-start<frame(p.fps)) continue
    ops.push({type:'insert',clip:{id:uid(),kind:'text',version:1,caption:{assetId:t.assetId,segment:i},trackId:lane.id,
      start,end,in:0,out:end-start,transform:{...initialTransform,y:.35},text:segment.text.slice(0,500),
      color:'white',bold:true,fontSize:60,align:'center'}})
    last=end
  }
  if(ops.length===1) throw Error('所选区间没有字幕')
  return ops
}
function formatTime(tick:number,ass:boolean){
  const unit=ass?100:1000
  const total=Math.round(tick*unit/SECOND)
  const sec=Math.floor(total/unit)
  const two=(n:number)=>String(n).padStart(2,'0')
  const hour=Math.floor(sec/3600)
  return (ass?hour:two(hour))+':'+two(Math.floor(sec/60)%60)+':'+two(sec%60)+(ass?'.':',')+String(total%unit).padStart(ass?2:3,'0')
}
export function subtitleFile(p:Project,assetId:string,format:'srt'|'ass',font:string){
  const transcript=p.transcripts.find(t=>t.assetId===assetId)
  if(!transcript) throw Error('逐字稿不存在')
  const edited=allClips(p.tracks).filter((c):c is Extract<Clip,{kind:'text'}>=>c.kind==='text'&&c.caption?.assetId===assetId).sort((a,b)=>a.start-b.start)
  const lines=edited.length?edited:transcript.segments
  if(format==='srt') return lines.map((s,i)=>[String(i+1),formatTime(s.start,false)+' --> '+formatTime(s.end,false),s.text.trim(),''].join('\r\n')).join('\r\n')
  const header=['[Script Info]','ScriptType: v4.00+','PlayResX: 1920','PlayResY: 1080','','[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,'+font+',60,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,2,20,20,110,1','','[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text']
  return [...header,...lines.map(s=>{
    const style='fontSize' in s?'{\\fs'+s.fontSize+'\\b'+Number(s.bold)+'}':''
    const text=s.text.replace(/[{}]/g,'').replaceAll('\\','＼').replace(/\r?\n/g,'\\N')
    return 'Dialogue: 0,'+formatTime(s.start,true)+','+formatTime(s.end,true)+',Default,,0,0,0,,'+style+text
  })].join('\r\n')
}
