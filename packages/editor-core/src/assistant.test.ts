import {expect,test} from 'vitest'
import {allClips,karaokeStops,migrateProject,SECOND,type Transcript,type MediaAsset} from '@lumia/core-schema'
import {apply,batchSubtitleStyle,bubbleStyle,createProject,cut,detachSound,duplicate,History,insert,keywordRanges,makeTrack,patch,replace,speedRamp,timelineTick,uid} from './index'
import {
  buildProportionalKaraokeWords,
  buildRoughCutProposal,
  captions,
  copyCaptionStyle,
  createBeatScene,
  detectBeatBookmarks,
  editText,
  generateCutdownVersions,
  importSubtitlesOps,
  occurrenceWords,
  parseCommand,
  parseSubtitleFile,
  removeSilenceGaps,
  removeTranscriptOccurrence,
  splitClipAtSourceTicks,
  splitShortCaptions,
  subtitleFile,
  transcriptCues,
  transcriptOccurrences,
} from './assistant'
const a:MediaAsset={id:uid(),name:'录音',sourcePath:'test.wav',kind:'audio',durationTicks:5*SECOND,hash:'0'.repeat(64),hasAudio:true}
const base={...createProject(),assets:[a]}
const p=apply(base,patch(base,'测试',insert(base,a,0)))
const first=allClips(p.tracks)[0]

test('beat scene follows a trimmed music selection and keeps reverse, speed and source bounds across undo', () => {
  if (first.kind !== 'audio') throw Error('missing music')
  const video: MediaAsset = { ...a, kind: 'video', id: uid() }
  const photo: MediaAsset = { ...a, kind: 'image', id: uid(), hasAudio: false }
  const input = apply(p, patch(p, '布置素材', [
    { type: 'addAsset', asset: video }, { type: 'addAsset', asset: photo },
    ...insert(p, video, 0), ...insert(p, photo, 5 * SECOND),
    replace({ ...first, start: 2 * SECOND, end: 5 * SECOND, in: SECOND, out: 4 * SECOND, reversed: true }),
  ]))
  const shot = input.tracks.main.clips[0]
  if (shot.kind !== 'video') throw Error('missing shot')
  const project = apply(input, patch(input, '节拍书签', [
    replace({ ...shot, end: 2 * SECOND, in: SECOND, reversed: true, speed: 2, linkId: uid() }),
    ...[1, 2.001, 3, 3.001, 4, 5, 6].map((time) => ({
      type: 'bookmark' as const,
      bookmark: { id: uid(), at: Math.round(time * SECOND), color: 'amber' as const, note: '节拍' },
    })),
  ]))
  const history = new History(project)
  const edited = history.commit(createBeatScene(project, first.id))
  expect(edited.otherScenes[0].tracks).toEqual(project.tracks)
  expect(edited.tracks.main.muted).toBe(true)
  expect(edited.tracks.main.clips).toMatchObject([
    { start: 0, end: SECOND, in: 3 * SECOND, out: 5 * SECOND, reversed: true, speed: 2 },
    { start: SECOND, end: 2 * SECOND, kind: 'image', assetId: photo.id },
    { start: 2 * SECOND, end: 3 * SECOND, in: SECOND, out: 3 * SECOND, reversed: true, speed: 2 },
  ])
  expect(edited.tracks.main.clips.every((clip) => !clip.linkId)).toBe(true)
  expect(edited.tracks.audio[0].clips).toMatchObject([
    { start: 0, end: 3 * SECOND, in: SECOND, out: 4 * SECOND, reversed: true },
  ])
  expect(edited.bookmarks.map((mark) => mark.at)).toEqual([SECOND, 2 * SECOND])
  expect(history.undo().tracks).toEqual(project.tracks)
  expect(migrateProject(JSON.parse(JSON.stringify(history.redo()))).tracks).toEqual(edited.tracks)
})

test('short shots fill beat intervals without adding fake beats or duplicating scene names', () => {
  const shot: MediaAsset = { ...a, kind: 'video', id: uid(), durationTicks: SECOND }
  const input = apply(p, patch(p, '短镜头', [
    { type: 'addAsset', asset: shot },
    ...[0, 1, 2, 3, 4].flatMap((n) => insert(p, shot, n * SECOND)),
    ...[2, 2.001, 4].map((time) => ({
      type: 'bookmark' as const, bookmark: { id: uid(), at: Math.round(time * SECOND), color: 'amber' as const, note: '' },
    })),
  ]))
  const result = apply(input, createBeatScene({ ...input, sceneName: '卡点场景' }, first.id))
  expect(result.sceneName).toBe('卡点场景 2')
  expect(result.tracks.main.clips.map((clip) => clip.start)).toEqual([0, SECOND, 2 * SECOND, 3 * SECOND, 4 * SECOND])
  expect(result.tracks.audio[0].clips[0].end).toBe(5 * SECOND)
  expect(result.bookmarks.map((mark) => mark.at)).toEqual([2 * SECOND, 4 * SECOND])
  const hidden = apply(input, patch(input, '隐藏', [{ type: 'track', id: input.tracks.main.id, field: 'hidden', value: true }]))
  expect(() => generateCutdownVersions(hidden)).toThrow(/可见主轨/)
  expect(() => createBeatScene(hidden, first.id)).toThrow(/可见主轨/)
})

test('automatic beats respect speed curves and shorten music when footage runs out', () => {
  const peaks = Array.from({ length: 100 }, (_, i) => i % 20 === 0 ? 1 : 0)
  const video: MediaAsset = { ...a, id: uid(), kind: 'video', durationTicks: 3 * SECOND }
  const base = { ...p, assets: [{ ...a, waveform: peaks }, video],
    bookmarks: [{ id: uid(), at: 1, color: 'amber' as const, note: '节拍' }] }
  const input = apply(base, patch(base, '主轨', insert(base, video, 0)))
  const clip = input.tracks.main.clips[0]
  if (clip.kind !== 'video') throw Error('expected video')
  const ramp = apply(input, patch(input, '曲线', speedRamp(input, { ...clip, reversed: true }, [0.5, 1, 1.5])))
  const result = apply(ramp, createBeatScene(ramp, first.id))
  expect(result.tracks.main.clips).toHaveLength(3)
  expect(result.tracks.main.clips[0]).toMatchObject({ speedCurve: { from: 0 }, reversed: true })
  expect(result.tracks.main.clips.at(-1)).toMatchObject({ speedCurve: { to: 1 }, in: 0 })
  expect(result.tracks.audio[0].clips[0]).toMatchObject({ start: 0, end: 3 * SECOND, out: 3 * SECOND })
  expect(() => createBeatScene(p, first.id)).toThrow(/可见主轨/)
  const brief = apply(input, patch(input, '短视频', cut(clip, SECOND / 2, 'right')))
  expect(() => createBeatScene(brief, first.id)).toThrow(/素材不足/)
})

test('bubble styles target imported captions, preserve timing and find literal overlapping keywords', () => {
  const titled = apply(p, patch(p, '标题', insert(p, 'text', 0)))
  const lines = parseSubtitleFile('[00:00.00]上车上车！[A+B]\n[00:02.00]出发')
  const imported = apply(titled, patch(titled, '歌词', importSubtitlesOps(titled, lines)))
  const ops = batchSubtitleStyle(imported, {
    ...bubbleStyle({ template: 'chat', tail: 'right' }),
    keywords: { terms: ['上', '上车', '[A+B]'], color: '#fa0000' },
  })
  expect(ops).toHaveLength(2)
  const history = new History(imported)
  const styled = history.commit(patch(imported, '气泡', ops))
  const [title, lyric] = allClips(styled.tracks).filter((clip) => clip.kind === 'text')
  expect(title.bubble).toBeUndefined()
  expect(lyric).toMatchObject({ start: 0, end: 2 * SECOND, bubble: { template: 'chat', tail: 'right' } })
  expect(keywordRanges(lyric)).toEqual([{ from: 0, to: 2 }, { from: 2, to: 4 }, { from: 5, to: 10 }])
  expect(history.undo().tracks).toEqual(imported.tracks)
  const words = buildProportionalKaraokeWords('一二三四', 2 * SECOND)
  const [, right] = cut({ ...lyric, karaoke: { enabled: true, words, highlightColor: '#FFE600' } }, SECOND, 'split')
  if (right.type !== 'insert' || right.clip.kind !== 'text') throw Error('missing second half')
  expect(karaokeStops(right.clip)).toEqual([1.5 * SECOND])
  const edited = editText(right.clip, '新词\n' + '甲'.repeat(470))
  expect(edited.karaoke?.words[0].start).toBe(SECOND)
  expect(edited.karaoke?.words.at(-1)?.end).toBe(edited.out)
  expect(edited.karaoke?.words.map((word) => word.text).join('')).toBe(edited.text)
  expect(edited.karaoke?.words.length).toBeLessThanOrEqual(160)
})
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
  const backwards = detectBeatBookmarks(proj, { ...clip, reversed: true }, beatAsset)
  expect(backwards).toHaveLength(marks.length)
  expect(backwards[1].at).toBeGreaterThan(backwards[0].at)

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

const words: Transcript = {
  assetId: a.id, source: 'WhisperX', language: 'en',
  segments: [{
    start: SECOND, end: 3 * SECOND, text: 'Hello, world!',
    words: [
      { start: 1.2 * SECOND, end: 1.8 * SECOND, text: 'Hello' },
      { start: 2.2 * SECOND, end: 2.8 * SECOND, text: 'world' },
    ],
  }],
}

test('split and style editable subtitles without changing locked tracks or ordinary titles', () => {
  const titled = apply(p, patch(p, '标题', insert(p, 'text', 0)))
  const imported = apply(titled, patch(titled, '歌词', importSubtitlesOps(titled, [
    { text: '长字幕🎥演示', start: 0, end: SECOND },
    { text: '字幕', start: SECOND, end: 2 * SECOND },
  ])))
  const title = imported.tracks.overlay[0].clips[0]
  if (title.kind !== 'text') throw Error('expected text')
  const locked = apply(imported, patch(imported, '锁定', [
    { type: 'track', id: imported.tracks.overlay[1].id, field: 'locked', value: true },
    replace({ ...title, text: '普通标题不能被修改' }),
  ]))
  const sub = apply(locked, patch(locked, '字幕', captions(locked, words, [], { karaoke: true })))
  const source = sub.tracks.overlay[1].clips[0]
  if (source.kind !== 'text') throw Error('expected text')
  expect(copyCaptionStyle(sub, source, false)).toHaveLength(1)
  expect(batchSubtitleStyle(sub, { fontSize: 52 })).toHaveLength(1)
  expect(() => splitShortCaptions(sub, 0)).toThrow(/正整数/)
  const history = new History(sub)
  const result = history.commit(patch(sub, '拆句', splitShortCaptions(sub, 6)))
  const reopened = migrateProject(JSON.parse(JSON.stringify(result)))
  expect(reopened.tracks.overlay.slice(0, 2)).toEqual(sub.tracks.overlay.slice(0, 2))
  expect(reopened.tracks.overlay[2].clips).toMatchObject([
    { text: 'Hello,', start: SECOND, end: 2.2 * SECOND, karaoke: { words: [{ start: .2 * SECOND, end: .8 * SECOND }] } },
    { text: 'world!', start: 2.2 * SECOND, end: 3 * SECOND, karaoke: { words: [{ start: 1.2 * SECOND, end: 1.8 * SECOND }] } },
  ])
  expect(history.undo().tracks).toEqual(sub.tracks)
  const emoji = apply(imported, patch(imported, '拆句', splitShortCaptions(imported, 2)))
  expect(emoji.tracks.overlay[1].clips).toMatchObject([{ text: '长字' }, { text: '幕🎥' }, { text: '演示' }, { text: '字幕' }])
})

test('cutdown copies detached audio, fades, volume keys, imported and timed captions across separate ranges', () => {
  const movie: MediaAsset = { ...a, id: uid(), kind: 'video' }
  const record = { ...words, assetId: movie.id, segments: [
    { start: 0, end: SECOND, text: 'Intro!', words: [] },
    { start: 2 * SECOND, end: 3 * SECOND, text: 'Middle', words: [] },
    { start: 3 * SECOND, end: 5 * SECOND, text: 'End here!', words: [
      { start: 3 * SECOND, end: 4 * SECOND, text: 'End' },
      { start: 4 * SECOND, end: 5 * SECOND, text: 'here' },
    ] },
  ] }
  const empty = { ...createProject(), assets: [movie], transcripts: [record] }
  const project = apply(empty, patch(empty, '视频', insert(empty, movie, 0)))
  const video = project.tracks.main.clips[0]
  if (video.kind !== 'video') throw Error('expected video')
  const detached = apply(project, patch(project, '分离', detachSound(project, {
    ...video, audioFade: { fadeIn: SECOND / 2, fadeOut: SECOND / 2 },
    volumeKeys: [{ at: 0, value: 0 }, { at: 5 * SECOND, value: 1 }],
  }, a)))
  const sub = apply(detached, patch(detached, '双语字幕', [
    ...captions(detached, record, [], { karaoke: true }),
    ...importSubtitlesOps(detached, [{ start: 0, end: 5 * SECOND, text: '译文' }]),
  ]))
  const history = new History(sub)
  const result = history.commit(generateCutdownVersions(sub, [2, 3]))
  const [short, longer] = migrateProject(JSON.parse(JSON.stringify(result))).otherScenes
  const { main, audio, overlay } = short.tracks
  expect(main.id).not.toBe(sub.tracks.main.id)
  expect(main.clips.map((c) => [c.start, c.in])).toEqual([[0, 0], [SECOND, 3 * SECOND]])
  expect(main.clips[0].linkId).toBeTruthy()
  expect(main.clips[0].linkId).not.toBe(main.clips[1].linkId)
  expect(main.clips[0].linkId).not.toBe(longer.tracks.main.clips[0].linkId)
  expect(audio[0].clips).toMatchObject([
    { start: 0, end: SECOND, linkId: main.clips[0].linkId, audioFade: { fadeIn: SECOND / 2, fadeOut: 0 } },
    { start: SECOND, end: 2 * SECOND, in: 3 * SECOND, out: 4 * SECOND, linkId: main.clips[1].linkId,
      volumeKeys: [{ at: 0, value: .6 }, { at: SECOND, value: .8 }] },
  ])
  expect(overlay[0].clips).toMatchObject([
    { text: 'Intro!', caption: { sourceTrackId: main.id } },
    { text: 'End', start: SECOND, end: 2 * SECOND, caption: { sourceTrackId: main.id },
      karaoke: { words: [{ text: 'End', start: 0, end: SECOND }] } },
  ])
  expect(overlay[1].clips).toMatchObject([{ text: '译文', start: 0 }, { text: '译文', start: SECOND }])
  expect(longer.tracks.audio[0].clips.at(-1)).toMatchObject({ audioFade: { fadeOut: SECOND / 2 } })
  expect(result.tracks).toEqual(sub.tracks)
  expect(history.undo().otherScenes).toEqual([])
  expect(history.redo().otherScenes).toEqual(result.otherScenes)
})

test('cutdown maps overlay footage and subtitles, including legacy captions and a repeated take', () => {
  const video: MediaAsset = { ...a, id: uid(), kind: 'video' }
  const empty = { ...createProject(), assets: [video] }
  const base = apply(empty, patch(empty, '主轨', insert(empty, video, 0)))
  const overlay = apply(base, patch(base, '叠加', insert(base, video, 0)))
  const source = overlay.tracks.overlay[0]
  const record = { ...words, assetId: video.id }
  const sub = apply(overlay, patch(overlay, '字幕', captions(overlay, record, [source.clips[0].id])))
  const line = sub.tracks.overlay.find((lane) => lane.kind === 'text')!.clips[0]
  if (line.kind !== 'text' || !line.caption) throw Error('missing caption')
  expect(line.caption.sourceTrackId).toBe(source.id)
  const project = apply(sub, patch(sub, '旧字幕', [
    { type: 'track', id: source.id, field: 'locked', value: true },
    { type: 'insert', clip: { ...line, start: 3 * SECOND, end: 5 * SECOND, id: uid(),
      caption: { assetId: video.id, segment: 0 } } },
  ]))
  const { tracks } = apply(project, generateCutdownVersions(project, [4])).otherScenes[0]
  const copied = tracks.overlay.find((lane) => lane.kind === 'video')!
  expect(copied.locked).toBe(true)
  expect(copied.id).not.toBe(source.id)
  expect(copied.clips[0]).toMatchObject({ assetId: video.id, start: 0, end: 4 * SECOND })
  expect(tracks.overlay.find((lane) => lane.kind === 'text')?.clips).toMatchObject([
    { caption: { sourceTrackId: copied.id } }, { start: 3 * SECOND, end: 4 * SECOND },
  ])
})

test('duplicating a caption with its source into a new audio lane updates the source track', () => {
  const sub = apply(p, patch(p, '字幕', captions(p, words, [])))
  const occupied = apply(sub, patch(sub, '占用', [
    { type: 'insert', clip: { ...first, id: uid(), start: 5 * SECOND, end: 10 * SECOND } },
  ]))
  const result = apply(occupied, patch(occupied, '复制', duplicate(occupied, [first.id, sub.tracks.overlay[0].clips[0].id])))
  expect(result.tracks.overlay[0].clips[1]).toMatchObject({ caption: { sourceTrackId: result.tracks.audio[1].id } })
})

test('ASS preserves punctuation and gaps, and trimmed or reversed words use playback time', () => {
  if (first.kind !== 'audio') throw Error('expected audio')
  const withTranscript = apply(p, patch(p, '转写', [{ type: 'transcript', record: words }]))
  const accelerated = apply(withTranscript, patch(withTranscript, '变速', [
    replace({ ...first, start: SECOND, end: 3.5 * SECOND, speed: 2 }),
  ]))
  const sub = apply(accelerated, patch(accelerated, '字幕', captions(accelerated, words, [], { karaoke: true })))
  const ass = subtitleFile(sub, a.id, 'ass', 'OPPO Sans')
  expect(ass).toContain('0:00:01.50,0:00:02.50')
  expect(ass).toContain('{\\1c&H00E6FF&}{\\k10}{\\kf30}Hello{\\k20}, {\\kf30}world!')
  const rev = apply(withTranscript, patch(withTranscript, '倒放', [replace({ ...first, reversed: true })]))
  expect(subtitleFile(rev, a.id, 'srt', 'OPPO Sans')).toContain('00:00:02,000 --> 00:00:04,000')
  const [line] = transcriptCues(rev, words, [])
  expect(line.words.map((word) => word.text)).toEqual(['Hello', 'world'])
  expect(line.words[0].start).toBeGreaterThan(line.words[1].start)
  const reverseSub = apply(rev, patch(rev, '字幕', captions(rev, words, [], { karaoke: true })))
  expect(subtitleFile(reverseSub, a.id, 'ass', 'OPPO Sans')).toContain('{\\kt20}{\\kf60}world!')
  const trimmed = apply(withTranscript, patch(withTranscript, '裁剪', cut(first, 2 * SECOND, 'left')))
  expect(transcriptCues(trimmed, words, [first.id])[0]).toMatchObject({
    text: 'world!', start: 2 * SECOND, end: 3 * SECOND, words: [{ index: 1, start: 2.2 * SECOND }],
  })
})

test('one transcript edit spans cuts and ripples detached sound and captions while preserving a repeated take', () => {
  const movie: MediaAsset = { ...a, id: uid(), kind: 'video' }
  const record = { ...words, assetId: movie.id }
  const empty = { ...createProject(), assets: [movie] }
  const project = apply(empty, patch(empty, '视频', insert(empty, movie, 0)))
  const video = project.tracks.main.clips[0]
  if (video.kind !== 'video') throw Error('expected video')
  const detached = apply(project, patch(project, '分离', detachSound(project, video, a)))
  const [linked] = detached.tracks.main.clips
  const replay = { ...video, id: uid(), start: 5 * SECOND, end: 10 * SECOND }
  const takes = apply(detached, patch(detached, '切点', [
    ...cut(linked, 2 * SECOND, 'split'), { type: 'insert', clip: replay },
  ]))
  const projectWithText = apply(takes, patch(takes, '字幕', captions(takes, record, [])))
  const cues = transcriptCues(projectWithText, record, [])
  expect(cues.map((c) => c.text)).toEqual(['Hello,', 'world!', 'Hello, world!'])
  expect(transcriptCues(projectWithText, record, [replay.id])).toHaveLength(1)
  const groups = transcriptOccurrences(cues).get(0)!
  expect(groups.map((g) => g.length)).toEqual([2, 1])
  const history = new History(projectWithText)
  const edit = removeTranscriptOccurrence(projectWithText, groups[0])
  expect(edit.atomic).toBe(true)
  const result = history.commit(edit)
  expect(result.tracks.main.clips.map((c) => [c.start / SECOND, c.end / SECOND])).toEqual([[0, 1], [1, 3], [3, 8]])
  expect(result.tracks.audio[0].clips.map((c) => [c.start / SECOND, c.end / SECOND])).toEqual([[0, 1], [1, 3]])
  expect(result.tracks.overlay[0].clips).toMatchObject([{ start: 4 * SECOND, end: 6 * SECOND, text: 'Hello, world!' }])
  expect(history.undo().tracks).toEqual(projectWithText.tracks)
  const locked = apply(projectWithText, patch(projectWithText, '锁定', [
    { type: 'track', id: detached.tracks.audio[0].id, field: 'locked', value: true },
  ]))
  expect(() => removeTranscriptOccurrence(locked, groups[0])).toThrow(/锁定/)
})

test('a reverse speed ramp keeps its time map and motion keys through silence cuts and shorter versions', () => {
  const movie: MediaAsset = { ...a, id: uid(), kind: 'video' }
  const record = { ...words, assetId: movie.id }
  const empty = { ...createProject(), assets: [movie], transcripts: [record] }
  const project = apply(empty, patch(empty, '视频', insert(empty, movie, 0)))
  const video = project.tracks.main.clips[0]
  if (video.kind !== 'video') throw Error('expected video')
  const ramp = apply(project, patch(project, '曲线变速', speedRamp(project, {
    ...video, reversed: true,
    keyframes: [{ at: SECOND, pose: { x: 0, y: 0, scale: 1.1, rotation: 0, opacity: 1 }, easing: 'linear' }],
  }, [0.5, 2.5, 1])))
  const clip = ramp.tracks.main.clips[0]
  const [cue] = transcriptCues(ramp, record, [])
  expect(Math.abs(cue.start - timelineTick(clip, 3 * SECOND))).toBeLessThanOrEqual(1000)
  const shorter = apply(ramp, generateCutdownVersions(ramp, [1]))
  expect(shorter.otherScenes[0].tracks.main.clips[0]).toMatchObject({
    reversed: true, speedCurve: { speeds: [0.5, 2.5, 1] }, keyframes: clip.keyframes,
  })
  const trimmed = apply(ramp, removeSilenceGaps(ramp, record, [], { minGapTicks: SECOND / 4, paddingTicks: 0 }))
  expect(trimmed.tracks.main.clips).toHaveLength(2)
  const [firstPart, secondPart] = trimmed.tracks.main.clips
  expect(firstPart.in).toBeGreaterThan(secondPart.out)
  expect(firstPart.end).toBe(secondPart.start)
  expect(firstPart).toMatchObject({ reversed: true, speedCurve: { speeds: [0.5, 2.5, 1] } })
})

test('word removal crosses split points, respects overlapping tracks and updates only its own caption', () => {
  const other = makeTrack('audio')
  const duplicate = { ...first, id: uid(), trackId: other.id }
  const input = apply(p, patch(p, '叠音', [
    { type: 'addTrack', track: other }, { type: 'insert', clip: duplicate },
    { type: 'transcript', record: words },
  ]))
  const both = [first.id, duplicate.id]
  const sub = apply(input, patch(input, '双轨字幕', captions(input, words, both, { karaoke: true })))
  expect(sub.tracks.overlay).toHaveLength(2)
  const split = apply(sub, patch(sub, '切在词中间', cut(first, 1.5 * SECOND, 'split')))
  const cues = transcriptCues(split, words, split.tracks.audio.flatMap((t) => t.clips.map((c) => c.id)))
  const groups = transcriptOccurrences(cues).get(0)!
  expect(groups).toHaveLength(2)
  const group = groups.find((g) => g[0].media?.trackId === first.trackId)!
  expect(occurrenceWords(group)[0]).toMatchObject({ text: 'Hello', start: 1.2 * SECOND, end: 1.8 * SECOND })
  const result = apply(split, removeTranscriptOccurrence(split, group, [0]))
  const titles = result.tracks.overlay.flatMap((lane) => lane.clips)
  expect(titles).toContainEqual(expect.objectContaining({
    text: 'world!', start: SECOND, end: 2.4 * SECOND,
    karaoke: expect.objectContaining({ words: [{ text: 'world', start: 0.6 * SECOND, end: 1.2 * SECOND }] }),
  }))
  expect(titles).toContainEqual(expect.objectContaining({ text: 'Hello, world!', start: SECOND, end: 3 * SECOND }))
  expect(result.tracks.audio.find((lane) => lane.id === other.id)?.clips).toEqual([duplicate])
  expect(subtitleFile(result, a.id, 'ass', 'OPPO Sans')).toContain('{\\k60}{\\kf60}world!')
})

test('non-contiguous words are removed in one edit, with frame-aligned gaps and one remaining title', () => {
  const record: Transcript = { ...words, segments: [{
    start: 0, end: 3 * SECOND, text: 'One two three.',
    words: ['One', 'two', 'three'].map((text, i) => ({ text, start: i * SECOND + 1, end: (i + 1) * SECOND - 1 })),
  }] }
  const sub = apply(p, patch(p, '字幕', captions(p, record, [], { karaoke: true })))
  const edit = removeTranscriptOccurrence(sub, transcriptCues(sub, record, []), [0, 2])
  const history = new History(sub)
  const after = history.commit(edit)
  expect(after.tracks.overlay[0].clips).toMatchObject([{ start: 0, end: SECOND, text: 'two' }])
  expect(after.tracks.audio[0].clips.map((c) => [c.start, c.end])).toEqual([[0, SECOND], [SECOND, 3 * SECOND]])
  expect(history.undo().tracks).toEqual(sub.tracks)
})
