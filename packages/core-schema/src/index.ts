import { z } from 'zod'
import { frame, projectRate, rate, ticks } from './time'
export * from './time'
import {studioCommand,type StudioCommand,type StudioEvent} from './studio'
export * from './studio'

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
const title = z.string().trim().min(1).max(260)
export const size = z.union([z.literal(720), z.literal(1080),z.literal(2160)])
export const proxySize = z.union([z.literal(720),z.literal(1080), z.literal(540)])
export type ProxySize = z.infer<typeof proxySize>
export const canvas = z.union([
  z.strictObject({ width: z.literal(1280), height: z.literal(720) }),
  z.strictObject({ width: z.literal(1920), height: z.literal(1080) }),
  z.strictObject({width:z.literal(3840),height:z.literal(2160)}),
])
const path = z
  .string()
  .min(1)
  .max(32767)
  .refine((p) => !p.includes('\0'))
export const asset = z.strictObject({
  id,
  name: title,
  kind: z.enum(['image', 'audio', 'video']),
  sourcePath: path,
  durationTicks: ticks.positive(),
  width: z.int().positive().optional(),
  height: z.int().positive().optional(),
  fps: rate.optional(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  hasAudio: z.boolean(),
  proxyPath: path.optional(),
  thumbnail: path.optional(),
  waveform: z.array(z.number().min(0).max(1)).max(2048).optional(),
})
export type MediaAsset = z.infer<typeof asset>
const timedText = z.strictObject({start:ticks,end:ticks,text:z.string().min(1).max(1000)})
const token = timedText.refine(t=>t.end>t.start)
export const speech = z.strictObject({
  language:z.string().max(12), source:z.string().max(120),
  segments:z.array(timedText.extend({words:z.array(token),speaker:z.string().optional()}).refine(t=>t.end>t.start))
})
export const annotation = z.strictObject({summary:z.string().max(5000),tags:z.array(z.string().max(100)).max(100),
  chapters:z.array(z.strictObject({at:ticks,title:z.string().max(300)})),source:title})
export const transcript = speech.extend({assetId:id,analysis:annotation.optional()})
export type Transcript = z.infer<typeof transcript>
export const voice = z.strictObject({text:z.string(),language:z.string(),emotion:z.string(),event:z.string()})
export const language = z.enum(['auto','zh','en'])
export const aiInput = z.discriminatedUnion('type',[
  z.strictObject({type:z.literal('voice'),pcm:z.instanceof(Uint8Array).refine(a=>a.length>0 && a.length<=1920000)}),
  z.strictObject({type:z.literal('transcribe'),assetId:id,language}),
  z.strictObject({type:z.literal('analyze'),assetId:id,text:z.string().min(1).max(500000)}),
  z.strictObject({type:z.literal('chat'),text:z.string().min(1).max(8192),image:z.string().max(500000).startsWith('data:image/jpeg;base64,').optional()})
])
export type AiInput = z.infer<typeof aiInput>
export const aiResult = z.union([voice,speech,annotation,z.strictObject({answer:z.string()})])
export const aiJob = z.strictObject({id, kind:z.enum(['voice','transcribe','analyze','chat']),
  status:z.enum(['queued','running','succeeded','failed','cancelled']),stage:z.string(),progress:z.number().min(0).max(1),
  message:z.string().optional(),result:aiResult.optional(),citations:z.array(z.string().max(220)).max(5).optional()})
export type AiJob = z.infer<typeof aiJob>
export const editorContext=z.strictObject({selected:z.array(id),tick:ticks})
export const assistantSettings=z.strictObject({provider:z.enum(['local','ollama','openai','gemini','anthropic']),
  model:z.string().max(100),endpoint:z.string().max(300),shareTranscript:z.boolean(),shareSkill:z.boolean().optional(),mcp:z.boolean(),
  hotkey:z.enum(['F8','F9','F10']),maxSeconds:z.int().min(3).max(60)})
export type AssistantSettings=z.infer<typeof assistantSettings>
export const assetService=z.enum(['freesound','pixabay','pexels'])
export type OnlineMedia={id:string,title:string,author:string,license:string,url:string}
export interface AiStatus {state:'offline'|'ready'|'starting';models:{name:string,ready:boolean,bytes:number}[];settings:AssistantSettings;configured:string[];mcpPort?:number}
export const transform = z.strictObject({
  x: z.number().min(-2).max(2),
  y: z.number().min(-2).max(2),
  scale: z.number().min(0.05).max(4),
  rotation: z.number().min(-360).max(360),
  opacity: z.number().min(0).max(1),
  volume: z.number().min(0).max(2),
})
export const initialTransform = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, volume: 1 }
export const palette = z.enum(['white', 'blue', 'amber', 'green', 'red', 'violet', 'black'])
export const easing=z.enum(['linear','ease-in','ease-out','ease-in-out','hold'])
export const pose=transform.omit({volume:true})
export const keyframe=z.strictObject({at:ticks,pose,easing})
export const keyframes=z.array(keyframe).max(128).refine(a=>a.every((key,i)=>!i||key.at>a[i-1].at),'关键帧必须按时间递增')
export type Keyframe=z.infer<typeof keyframe>
export const fxCatalog={
  pop:{label:'弹出',version:1,duration:54000},slide:{label:'滑入',version:1,duration:60000},
  pulse:{label:'强调',version:1,duration:72000},zoom:{label:'推进',version:1,duration:84000},
  rise:{label:'跃入',version:1,duration:60000},spin:{label:'旋入',version:1,duration:66000}
} as const
export const fxTemplate=z.enum(['pop','slide','pulse','zoom','rise','spin'])
export const effect=z.strictObject({version:z.literal(1),template:fxTemplate,seed:z.int().nonnegative(),
  sourceDuration:ticks.positive().max(7200000).optional(),
  enter:ticks.positive().max(360000).optional(),exit:ticks.max(360000).optional(),strength:z.number().min(.1).max(2).optional()})
export type Effect=z.infer<typeof effect>
export const selectionRegion=z.strictObject({tick:ticks,ids:z.array(id),x:z.number().min(0).max(1),y:z.number().min(0).max(1),
  width:z.number().positive().max(1),height:z.number().positive().max(1),thumbnail:z.string().max(500000).startsWith('data:image/jpeg;base64,')})
export type SelectionRegion=z.infer<typeof selectionRegion>
const base = z.strictObject({
  id,
  trackId: id,
  start: ticks,
  end: ticks,
  in: ticks,
  out: ticks,
  transform,
  keyframes:keyframes.optional(),
})
export const clip = z.discriminatedUnion('kind', [
  base.extend({ kind: z.literal('video'), assetId: id }),
  base.extend({ kind: z.literal('audio'), assetId: id }),
  base.extend({ kind: z.literal('image'), assetId: id }),
  base.extend({
    kind: z.literal('text'),
    effect:effect.optional(),
    caption:z.strictObject({assetId:id,segment:z.int().nonnegative()}).optional(),
    version: z.literal(1),
    text: z.string().max(500),
    fontSize: z.int().min(12).max(240),
    bold: z.boolean(),
    color: palette,
    align: z.enum(['left', 'center', 'right']),
  }),
  base.extend({
    kind: z.literal('shape'),
    version: z.literal(1),
    shape: z.enum(['rectangle', 'ellipse']),
    color: palette,
  }),
])
export type Clip = z.infer<typeof clip>
export const kind = z.enum(['video', 'image', 'text', 'shape', 'audio'])
export type Kind = z.infer<typeof kind>
export function trackKind(kind: Kind) {
  return kind === 'image' ? 'video' : kind
}
export const track = z.strictObject({
  id,
  kind,
  hidden: z.boolean(),
  muted: z.boolean(),
  locked: z.boolean(),
  clips: z.array(clip),
})
export type Track = z.infer<typeof track>
export const tracks = z.strictObject({
  main: track,
  overlay: z.array(track),
  audio: z.array(track),
})
export type SceneTracks = z.infer<typeof tracks>
export const bookmark = z.strictObject({
  id,
  at: ticks,
  note: z.string().max(500),
  color: palette,
  duration: ticks.optional(),
})
export type Bookmark = z.infer<typeof bookmark>
export const scene = z.strictObject({ id, name: title, tracks, bookmarks: z.array(bookmark) })
export type Scene = z.infer<typeof scene>
export const exchangeFormat = z.enum(['otio', 'fcpxml', 'jianying'])
export type ExchangeFormat = z.infer<typeof exchangeFormat>
export const timelinePreview = z.strictObject({
  token: id, format: exchangeFormat, name: title, fps: projectRate, canvas,
  trackCount: z.int().nonnegative(), clipCount: z.int().positive(), duration: ticks,
  sources: z.array(z.strictObject({ name: title, path, missing: z.boolean() })),
  warnings: z.array(z.string()),
})
export type TimelinePreview = z.infer<typeof timelinePreview>
export const importedTimeline = z.strictObject({
  scene, assets: z.array(asset), fps: projectRate, canvas, warnings: z.array(z.string()),
})
export type ImportedTimeline = z.infer<typeof importedTimeline>
export const settings = z.strictObject({ snapping: z.boolean(), ripple: z.boolean(), proxy: proxySize })
export const schemaVersion = 5
const document = z.strictObject({
  schemaVersion: z.literal(schemaVersion),
  id,
  name: title,
  revision: z.int().nonnegative(),
  canvas,
  fps: projectRate,
  assets: z.array(asset),
  transcripts:z.array(transcript).default([]),
  tracks,
  bookmarks: z.array(bookmark),
  settings,
  sceneId: id,
  sceneName: title,
  otherScenes: z.array(scene),
})
export type Project = z.infer<typeof document>

export function lanes(value: SceneTracks) {
  return [value.main, ...value.overlay, ...value.audio]
}
export function allClips(value: SceneTracks) {
  return lanes(value).flatMap((lane) => lane.clips)
}
export function duration(value: SceneTracks) {
  return allClips(value).reduce((end, item) => Math.max(end, item.end), 0)
}

function validateProject(p: Project, ctx: z.RefinementCtx) {
  const identifiers = new Set<string>()
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
  function unique(key: string) {
    if (identifiers.has(key)) fail('工程中存在重复 ID')
    identifiers.add(key)
  }
  const sources = new Map(p.assets.map((a) => [a.id, a]))
  p.assets.forEach((a) => unique(a.id))
  const indexed=new Set<string>()
  for(const record of p.transcripts){
    const media=sources.get(record.assetId)
    if(!media || indexed.has(record.assetId)) fail('逐字稿来源无效')
    indexed.add(record.assetId)
    let previous=0
    for(const part of record.segments){
      if(part.start<previous || part.end>(media?.durationTicks??0) || part.words.some(w=>w.start<part.start || w.end>part.end)) fail('逐字稿时间越界')
      previous=part.start
    }
  }
  for (const s of [{ id: p.sceneId, tracks: p.tracks, bookmarks: p.bookmarks }, ...p.otherScenes]) {
    unique(s.id)
    s.bookmarks.forEach((b) => unique(b.id))
    const { main, overlay, audio } = s.tracks
    if (
      main.kind !== 'video' ||
      overlay.some((t) => t.kind === 'audio' || t.kind === 'image') ||
      audio.some((t) => t.kind !== 'audio')
    ) {
      fail('轨道类型错误')
    }
    for (const lane of lanes(s.tracks)) {
      unique(lane.id)
      let end = 0
      for (const c of [...lane.clips].sort((a, b) => a.start - b.start)) {
        unique(c.id)
        if(c.kind==='audio'&&c.keyframes?.length)fail('音轨无法使用画面关键帧')
        if(c.kind==='text'&&c.effect && c.out>7200000)fail('单个动效最长 60 秒')
        if (lane.id !== c.trackId || lane.kind !== trackKind(c.kind)) fail('片段与轨道不匹配')
        if (c.start < end || c.end - c.start < frame(p.fps) || c.end - c.start !== c.out - c.in) {
          fail('片段重叠或时间范围无效')
        }
        if ('assetId' in c) {
          const source = sources.get(c.assetId)
          if (!source || source.kind !== c.kind || (c.kind !== 'image' && c.out > source.durationTicks)) {
            fail('素材丢失或超出源范围')
          }
        }
        end = c.end
      }
    }
  }
}
export const project = document.superRefine(validateProject)

export function migrateProject(value: unknown): Project {
  // Version zero was the single-scene draft.
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 0) {
    return migrateProject({
      ...value,
      schemaVersion: 1,
      sceneId: 'first',
      sceneName: '主场景',
      otherScenes: [],
    })
  }
  if (value && typeof value === 'object' && 'schemaVersion' in value && value.schemaVersion === 1) {
    const old = document.extend({ schemaVersion: z.literal(1) }).parse(value)
    for (const scene of [old, ...old.otherScenes]) {
      for (const lane of scene.tracks.overlay) lane.kind = trackKind(lane.kind)
      scene.tracks.overlay = scene.tracks.overlay.filter((lane) => lane.clips.length || lane.locked)
      scene.tracks.audio = scene.tracks.audio.filter((lane) => lane.clips.length || lane.locked)
    }
    return project.parse({ ...old, schemaVersion })
  }
  if (value && typeof value==='object' && 'schemaVersion' in value && value.schemaVersion===2) {
    return project.parse({...value,schemaVersion,transcripts:[]})
  }
  if(value && typeof value==='object'&&'schemaVersion' in value&&(value.schemaVersion===3||value.schemaVersion===4))return project.parse({...value,schemaVersion})
  return project.parse(value)
}

export const operation = z.discriminatedUnion('type', [
  z.strictObject({type:z.literal('generateSticker'),prompt:z.string().trim().min(1).max(2000),provider:z.enum(['openai','gemini']),at:ticks}),
  z.strictObject({ type: z.literal('insert'), clip }),
  z.strictObject({ type: z.literal('replace'), clip }),
  z.strictObject({ type: z.literal('remove'), id }),
  z.strictObject({ type: z.literal('addAsset'), asset }),
  z.strictObject({type:z.literal('transcript'),record:transcript}),
  z.strictObject({ type: z.literal('addTrack'), track, index: z.int().nonnegative().optional() }),
  z.strictObject({
    type: z.literal('track'),
    id,
    field: z.enum(['locked', 'muted', 'hidden']),
    value: z.boolean(),
  }),
  z.strictObject({ type: z.literal('bookmark'), bookmark }),
  z.strictObject({ type: z.literal('unmark'), id }),
  z.strictObject({ type: z.literal('settings'), settings }),
  z.strictObject({ type: z.literal('rename'), name: title }),
  z.strictObject({ type: z.literal('format'), canvas, fps: projectRate }),
  z.strictObject({ type: z.literal('newScene'), id, name: title }),
  z.strictObject({ type: z.literal('importScene'), scene }),
  z.strictObject({ type: z.literal('switchScene'), id }),
])
export type TimelineOperation = z.infer<typeof operation>
export const proposal = z.strictObject({
  id,
  baseRevision: z.int().nonnegative(),
  actor: z.enum(['user', 'agent', 'system']),
  intent: title,
  summary: title,
  createdAt: z.iso.datetime(),
  operations: z.array(operation).min(1),
})
export type PatchProposal = z.infer<typeof proposal>
export const exportOptions = z.strictObject({
  codec:z.enum(['h264','hevc']).optional(),
  resolution: size,
  fps: projectRate,
  bitrate: z.int().min(1).max(100),
  audio: z.boolean(),
  hardware: z.boolean(),
})
export type ExportOptions = z.infer<typeof exportOptions>
export const still = z.strictObject({
  id,
  png: z.instanceof(Uint8Array).refine((a) => a.byteLength <= 16_777_216),
})
export type Still = z.infer<typeof still>
export const job = z.strictObject({
  id,
  kind: z.enum(['import', 'export']),
  status: z.enum(['queued', 'running', 'cancelled', 'succeeded', 'failed']),
  stage: z.string(),
  progress: z.number().min(0).max(1),
  message: z.string().optional(),
  assets: z.array(asset).optional(),
  output: path.optional(),
  encoder: z.string().optional(),
  warnings: z.array(z.string()).optional(),
})
export type Job = z.infer<typeof job>
export const request = {
  exportTimeline: z.tuple([id, project, exchangeFormat]),
  studio:z.tuple([id,studioCommand]),
  studioFile:z.tuple([id,path,z.enum(['reference','cover'])]),
  stopStudio:z.tuple([id]),
  alpha:z.tuple([project,id,ticks,z.enum(['mov','png']),still]),
  sticker:z.tuple([proxySize]),
  ai:z.tuple([aiInput]),
  stopAi:z.tuple([id]),
  aiStatus:z.tuple([z.boolean()]),
  subtitles:z.tuple([z.enum(['srt','ass']),project,id]),
  preferences:z.tuple([assistantSettings]),
  context:z.tuple([project,editorContext]),
  serviceKey:z.tuple([z.enum(['openai','anthropic','gemini','freesound','pixabay','pexels'])]),
  online:z.tuple([assetService,z.string().trim().min(1).max(120)]),
  cacheMedia:z.tuple([id,proxySize]),
  cutout:z.tuple([id,ticks,proxySize]),
  fx:z.tuple([clip,still]),
  releaseFx:z.tuple([id]),
  generateImage:z.tuple([z.enum(['openai','gemini']),z.string().trim().min(1).max(2000),proxySize]),
  thumbnail:z.tuple([z.strictObject({x:z.int(),y:z.int(),width:z.int().min(1).max(8192),height:z.int().min(1).max(8192)})]),
  open: z.tuple([]),
  ready: z.tuple([]),
  save: z.tuple([project, z.boolean()]),
  importMedia: z.tuple([z.array(path).max(100), proxySize]),
  restoreMedia: z.tuple([z.array(id).min(1)]),
  exportVideo: z.tuple([project, exportOptions, z.array(still)]),
  cancel: z.tuple([id]),
  closeReady: z.tuple([z.boolean()]),
  errors: z.tuple([]),
}
export interface Desktop {
  exportTimeline(id: string, project: Project, format: ExchangeFormat): Promise<void>
  studio(id:string,command:StudioCommand):Promise<void>
  studioFile(id:string,file:File,kind:'reference'|'cover'):Promise<void>
  stopStudio(id:string):Promise<void>
  onStudio(listener:(event:StudioEvent)=>void):()=>void
  alpha(project:Project,clipId:string,tick:number,format:'mov'|'png',layer:Still):Promise<string|null>
  sticker(height:ProxySize):Promise<string|null>
  ai(input:AiInput):Promise<string>
  stopAi(id:string):Promise<void>
  aiStatus(start:boolean):Promise<AiStatus>
  preferences(settings:AssistantSettings):Promise<AiStatus>
  subtitles(format:'srt'|'ass',project:Project,assetId:string):Promise<boolean>
  context(project:Project,context:z.infer<typeof editorContext>):Promise<void>
  serviceKey(provider:z.infer<typeof request.serviceKey>[0]):Promise<void>
  online(provider:z.infer<typeof assetService>,query:string):Promise<OnlineMedia[]>
  cacheMedia(id:string,height:ProxySize):Promise<string>
  cutout(id:string,tick:number,height:ProxySize):Promise<string>
  fx(clip:Clip,image:Still):Promise<string>
  releaseFx(id:string):Promise<void>
  generateImage(provider:'openai'|'gemini',prompt:string,height:ProxySize):Promise<string>
  thumbnail(rect:{x:number,y:number,width:number,height:number}):Promise<string>
  onAi(listener:(job:AiJob)=>void):()=>void
  onProposal(listener:(proposal:PatchProposal)=>void):()=>void
  onVoice(listener:(down:boolean)=>void):()=>void
  open(): Promise<{ project: Project; warning?: string; missing: string[] }>
  ready(): Promise<void>
  save(p: Project, important: boolean): Promise<void>
  importMedia(files: File[], height: ProxySize): Promise<string | null>
  restoreMedia(ids: string[]): Promise<string>
  exportVideo(p: Project, settings: ExportOptions, layers: Still[]): Promise<string | null>
  cancel(id: string): Promise<void>
  errors(): Promise<string[]>
  onJob(listener: (event: Job) => void): () => void
  onClose(listener: () => void): () => void
  closeReady(ok: boolean): Promise<void>
}
