import {expect,test} from 'vitest'
import {allClips,SECOND,type Transcript,type MediaAsset} from '@lumia/core-schema'
import {apply,createProject,History,insert,patch,uid} from './index'
import {captions,parseCommand,subtitleFile} from './assistant'
const a:MediaAsset={id:uid(),name:'录音',sourcePath:'test.wav',kind:'audio',durationTicks:5*SECOND,hash:'0'.repeat(64),hasAudio:true}
const base={...createProject(),assets:[a]}
const p=apply(base,patch(base,'测试',insert(base,a,0)))
const first=allClips(p.tracks)[0]
test('Chinese voice command is a reversible proposal with stale revision protection',()=>{
  const h=new History(p)
  const change=parseCommand(p,[first.id],0,'把当前片段后面两秒删掉。')!
  expect(h.current.revision).toEqual(1)
  expect(allClips(h.current.tracks)[0].end).toEqual(SECOND*5)
  expect(allClips(h.commit(change).tracks)[0].end).toEqual(SECOND*3)
  expect(h.undo().tracks).toEqual(p.tracks)
  expect(()=>h.commit(change)).toThrow(/冲突/)
  expect(parseCommand(p,[first.id],0,'帮我删掉不合适的内容')).toBeUndefined()
})
test('caption files respect real timeline edits and frame bounds',()=>{
  const t:Transcript={assetId:a.id,source:'WhisperX',language:'zh',segments:[{start:SECOND,end:SECOND*2,text:'原文',words:[]}]}
  const record=apply(p,patch(p,'转写',[{type:'transcript',record:t},...captions(p,t,[])]))
  const c=record.tracks.overlay[0].clips[0]
  if(c.kind!=='text') throw Error('没有字幕')
  const edited=apply(record,patch(record,'修改',[{type:'replace',clip:{...c,text:'你好'}}]))
  expect(subtitleFile(edited,a.id,'srt','OPPO Sans')).toContain('00:00:01,000 --> 00:00:02,000\r\n你好')
  expect(subtitleFile(edited,a.id,'ass','OPPO Sans')).toContain('OPPO Sans')
  expect(()=>apply(p,patch(p,'越界',[{type:'transcript',record:{...t,segments:[{...t.segments[0],end:SECOND*10}]}}]))).toThrow(/越界/)
})
