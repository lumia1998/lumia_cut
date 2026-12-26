import {expect,test} from 'vitest'
import {allClips,SECOND,type Transcript,type MediaAsset} from '@lumia/core-schema'
import {apply,createProject,History,insert,patch,uid} from './index'
import {
  buildProportionalKaraokeWords,
  buildRoughCutProposal,
  captions,
  detectBeatBookmarks,
  importSubtitlesOps,
  parseCommand,
  parseSubtitleFile,
  removeSilenceGaps,
  splitClipAtSourceTicks,
  splitShortCaptions,
  subtitleFile,
} from './assistant'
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
test('removeSilenceGaps trims dead air and ripples speaking clips cleanly',()=>{
  const longAsset:MediaAsset={...a,id:uid(),durationTicks:10*SECOND}
  const proj0={...createProject(),assets:[longAsset]}
  const proj=apply(proj0,patch(proj0,'导入',insert(proj0,longAsset,0)))
  const t:Transcript={
    assetId:longAsset.id,
    source:'WhisperX',
    language:'zh',
    segments:[
      {start:0,end:2*SECOND,text:'第一句',words:[]},
      {start:5*SECOND,end:7*SECOND,text:'第二句',words:[]},
    ],
  }
  const proposal=removeSilenceGaps(proj,t,[])
  const trimmed=apply(proj,proposal)
  const clips=allClips(trimmed.tracks)
  expect(clips).toHaveLength(2)
  expect(clips[0].start).toBe(0)
  expect(clips[1].start).toBe(clips[0].end)
  expect(clips[1].end).toBeLessThan(6*SECOND)
})
test('detectBeatBookmarks detects drum peaks and removeAsset cleanly cascades and undoes',()=>{
  const waveform=Array.from({length:384},(_,i)=>i%48===12?0.95:0.08)
  const beatAsset:MediaAsset={...a,id:uid(),durationTicks:8*SECOND,waveform}
  const proj0={...createProject(),assets:[beatAsset]}
  const proj=apply(proj0,patch(proj0,'导入',insert(proj0,beatAsset,0)))
  const clip=allClips(proj.tracks)[0]
  if(clip.kind!=='audio') throw Error('audio expected')
  const marks=detectBeatBookmarks(proj,clip,beatAsset)
  expect(marks.length).toBeGreaterThanOrEqual(4)
  expect(marks[0].note).toContain('节拍卡点')

  const h=new History(proj)
  const afterRemove=h.commit(patch(proj,'移除素材',[{type:'removeAsset',id:beatAsset.id}]))
  expect(afterRemove.assets).toHaveLength(0)
  expect(allClips(afterRemove.tracks)).toHaveLength(0)
  expect(h.undo().assets).toHaveLength(1)
})
test('SRT/LRC import, short caption splitting, scene splitting, karaoke ASS, and rough-cut proposal work end-to-end',()=>{
  const srt='1\n00:00:00,500 --> 00:00:03,500\n第一句话很长需要拆分成短句，第二句话也是短句。\n\n2\n00:00:04,000 --> 00:00:06,000\n收尾总结\n'
  const entries=parseSubtitleFile(srt)
  expect(entries).toHaveLength(2)
  const withSub=apply(p,patch(p,'导入字幕',importSubtitlesOps(p,entries)))
  expect(allClips(withSub.tracks).filter(c=>c.kind==='text')).toHaveLength(2)
  const split=apply(withSub,patch(withSub,'拆短句',splitShortCaptions(withSub,10)))
  expect(allClips(split.tracks).filter(c=>c.kind==='text').length).toBeGreaterThanOrEqual(3)

  const lrc='[00:01.00]第一行歌词\n[00:03.50]第二行歌词\n'
  expect(parseSubtitleFile(lrc)).toHaveLength(2)

  // Karaoke word timings + ASS \kf export
  const kWords=buildProportionalKaraokeWords('你好世界',2*SECOND)
  expect(kWords).toHaveLength(4)
  const t:Transcript={assetId:a.id,source:'WhisperX',language:'zh',segments:[
    {start:0,end:SECOND,text:'嗯那个',words:[]},
    {start:SECOND,end:3*SECOND,text:'正式内容',words:[{start:SECOND,end:2*SECOND,text:'正式'},{start:2*SECOND,end:3*SECOND,text:'内容'}]},
  ]}
  const withK=apply(p,patch(p,'卡拉OK字幕',[{type:'transcript',record:t},...captions(p,t,[],{karaoke:true})]))
  expect(subtitleFile(withK,a.id,'ass','OPPO Sans')).toContain('{\\kf')

  // Rough-cut drops index 0 ("嗯那个") and keeps index 1
  const rough=apply(p,buildRoughCutProposal(p,t,[0],[]))
  expect(allClips(rough.tracks)).toHaveLength(1)
  expect(allClips(rough.tracks)[0].end).toBeLessThan(3*SECOND)

  // Scene split on video clip
  const vid:MediaAsset={...a,id:uid(),kind:'video',durationTicks:6*SECOND}
  const vp0={...createProject(),assets:[vid]}
  const vp=apply(vp0,patch(vp0,'视频',insert(vp0,vid,0)))
  const vc=vp.tracks.main.clips[0]
  if(vc.kind!=='video') throw Error('video expected')
  const shots=apply(vp,patch(vp,'智能分镜',splitClipAtSourceTicks(vp,vc,[2*SECOND,4*SECOND])))
  expect(shots.tracks.main.clips).toHaveLength(3)
})
