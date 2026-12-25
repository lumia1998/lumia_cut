import {randomBytes,timingSafeEqual} from 'node:crypto'
import {createServer,type Server} from 'node:http'
import {writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {z} from 'zod'
import {allClips,duration,id,palette,ticks,fxTemplate,keyframes,frame,type Project,type PatchProposal} from '@lumia/core-schema'
import {assistantPatch,cut,insert,patch,replace} from '@lumia/editor-core'
import {fxCatalog,skillId} from '@lumia/core-schema'
import type {Studio} from './studio'

const tools = {
  load_skill_evidences:z.strictObject({skillId:skillId.optional(),query:z.string().max(400),limit:z.int().min(1).max(12).default(3)}),
  search_sfx_semantic:z.strictObject({query:z.string().trim().min(1).max(180)}),
  search_fx_templates:z.strictObject({query:z.string().max(100)}),
  propose_hyperframe_fx:z.strictObject({at:ticks,text:z.string().min(1).max(500),template:fxTemplate,duration:ticks.positive().max(7200000),color:palette.optional()}),
  propose_generate_sticker:z.strictObject({at:ticks,prompt:z.string().trim().min(1).max(2000),provider:z.enum(['gemini','openai'])}),
  propose_transform_keyframes:z.strictObject({clipId:id,keyframes:keyframes.refine(keys=>keys.length>0)}),
  get_project_summary:z.strictObject({}),
  read_transcript:z.strictObject({assetId:id}),
  get_timeline_selection:z.strictObject({}),
  propose_cut:z.strictObject({clipId:id,at:ticks}),
  propose_trim:z.strictObject({clipId:id,at:ticks,side:z.enum(['left','right'])}),
  propose_add_text:z.strictObject({text:z.string().min(1).max(500),at:ticks,color:palette.optional()}),
  propose_transcript_edit:z.strictObject({clipId:id,text:z.string().min(1).max(500)}),
  propose_attach_sfx:z.strictObject({assetId:id,at:ticks})
}
const descriptions:Record<keyof typeof tools,string>={
  load_skill_evidences:'按摘要检索并读取命中的风格凭证',
  search_sfx_semantic:'搜索已索引的本地音效与凭证音轨',
  search_fx_templates:'按名称检索内置动效模板',
  propose_hyperframe_fx:'添加透明花字动效，at 和 duration 的单位为 tick',
  propose_generate_sticker:'提议生成并叠加贴纸，用户接受之后才调用图片模型',
  propose_transform_keyframes:'设置画面关键帧，at 为从片段起点计算的整数 tick，pose 包含 x、y、scale、rotation、opacity',
  get_project_summary:'读取当前工程摘要、素材列表与轨道片段',
  read_transcript:'读取指定素材的逐字稿',
  get_timeline_selection:'读取当前选中的片段 ID 与播放头时间刻度(1秒=120000)',
  propose_cut:'在时间刻度 at 处分割指定片段',
  propose_trim:'裁掉片段在 at 左侧(left)或右侧(right)的部分',
  propose_add_text:'在指定时间刻度 at 添加文字/花字片段',
  propose_transcript_edit:'修改字幕片段的文字内容',
  propose_attach_sfx:'在指定时间刻度 at 插入音频/音效素材'
}
function safeToken(header:string|undefined,secret:string){
  if(!header||!secret)return false
  const expected=Buffer.from('Bearer '+secret)
  const actual=Buffer.from(header)
  return actual.length===expected.length && timingSafeEqual(actual,expected)
}
export class Mcp {
  studio?:Studio
  private server?:Server
  private secret=''
  port?:number
  project?:Project
  selection={selected:[] as string[],tick:0}
  constructor(private root:string,private publish:(change:PatchProposal)=>void){}
  toolSpecs(proposalsOnly=false){
    return (Object.entries(tools) as [keyof typeof tools,z.ZodType][])
      .filter(([name])=>!proposalsOnly||name.startsWith('propose_'))
      .map(([name,schema])=>({
        name,
        description:descriptions[name],
        inputSchema:z.toJSONSchema(schema),
        annotations:{readOnlyHint:!name.startsWith('propose_')}
      }))
  }
  summary(includeSkill=true){
    const p=this.project
    if(!p)return null
    return {
      name:p.name,
      revision:p.revision,
      fps:p.fps,
      ticksPerSecond:120000,
      duration:duration(p.tracks),
      selection:this.selection,
      skill:includeSkill?this.studio?.skills.attached?.name:undefined,
      assets:p.assets.map(({id,kind,name})=>({id,kind,name})),
      clips:allClips(p.tracks).map(c=>({
        id:c.id,kind:c.kind,trackId:c.trackId,start:c.start,end:c.end,
        ...('text' in c?{text:c.text}:{}),...('assetId' in c?{assetId:c.assetId}:{})
      })),
    }
  }
  call(name:string,input:unknown){
    const p=this.project
    if(!p)throw Error('工程尚未打开')
    const clips=allClips(p.tracks)
    switch(name){
      case 'load_skill_evidences':{
        const args=tools.load_skill_evidences.parse(input)
        const key=args.skillId??this.studio?.skills.attached?.id
        if(!this.studio||!key)throw Error('请先挂载风格技能')
        return this.studio.skills.search(key,args.query,args.limit)
      }
      case 'search_sfx_semantic':{
        if(!this.studio)throw Error('音效库不可用')
        const args=tools.search_sfx_semantic.parse(input)
        return this.studio.search(args.query,{signal:AbortSignal.timeout(120000),report:()=>{}})
      }
      case 'search_fx_templates':{
        const {query}=tools.search_fx_templates.parse(input)
        return Object.entries(fxCatalog).filter(([key,fx])=>(key+' '+fx.label+'花字').includes(query)).map(([template,fx])=>({template,...fx}))
      }
      case 'propose_hyperframe_fx':{
        const args=tools.propose_hyperframe_fx.parse(input)
        const interval=frame(p.fps)
        const maxSpan=Math.floor(7200000/interval)*interval
        const span=Math.min(maxSpan,Math.max(interval,Math.round(args.duration/interval)*interval))
        const ops=insert(p,'text',args.at,undefined,span)
        const last=ops.at(-1)
        if(last?.type!=='insert'||last.clip.kind!=='text')throw Error('无法创建动效')
        last.clip.text=args.text
        last.clip.effect={template:args.template,version:1,seed:1}
        last.clip.color=args.color??'amber'
        return assistantPatch(p,'添加动效',ops)
      }
      case 'propose_generate_sticker':{
        const args=tools.propose_generate_sticker.parse(input)
        return {...patch(p,'生成贴纸',[{type:'generateSticker',...args}]),actor:'agent' as const}
      }
      case 'propose_transform_keyframes':{
        const args=tools.propose_transform_keyframes.parse(input)
        const clip=clips.find(c=>c.id===args.clipId)
        if(!clip||clip.kind==='audio')throw Error('需要画面片段')
        const points=args.keyframes.map(k=>({...k,at:k.at+clip.in}))
        if(points.some(k=>k.at>=clip.out))throw Error('关键帧超出片段范围')
        return assistantPatch(p,'修改关键帧',[replace({...clip,keyframes:points})])
      }
      case 'get_project_summary':return {name:p.name,revision:p.revision,duration:duration(p.tracks),
        assets:p.assets.map(({id,kind,name})=>({id,kind,name})),clips}
      case 'read_transcript':{
        const args=tools.read_transcript.parse(input)
        return p.transcripts.find(t=>t.assetId===args.assetId)??null
      }
      case 'get_timeline_selection':return this.selection
      case 'propose_cut':{
        const args=tools.propose_cut.parse(input)
        const clip=clips.find(c=>c.id===args.clipId)
        if(!clip)throw Error('片段不存在')
        return assistantPatch(p,'分割片段',cut(clip,args.at,'split'))
      }
      case 'propose_trim':{
        const args=tools.propose_trim.parse(input)
        const clip=clips.find(c=>c.id===args.clipId)
        if(!clip)throw Error('片段不存在')
        return assistantPatch(p,args.side==='left'?'裁掉左侧':'裁掉右侧',cut(clip,args.at,args.side))
      }
      case 'propose_add_text':{
        const args=tools.propose_add_text.parse(input)
        const ops=insert(p,'text',args.at)
        const last=ops.at(-1)
        if(last?.type==='insert'&&last.clip.kind==='text'){
          last.clip.text=args.text
          if(args.color)last.clip.color=args.color
        }
        return assistantPatch(p,'添加文字',ops)
      }
      case 'propose_transcript_edit':{
        const args=tools.propose_transcript_edit.parse(input)
        const clip=clips.find(c=>c.id===args.clipId)
        if(clip?.kind!=='text'||!clip.caption)throw Error('字幕不存在')
        return assistantPatch(p,'修改字幕',[replace({...clip,text:args.text})])
      }
      case 'propose_attach_sfx':{
        const args=tools.propose_attach_sfx.parse(input)
        const asset=p.assets.find(a=>a.id===args.assetId)
        if(asset?.kind!=='audio')throw Error('音频不存在')
        return assistantPatch(p,'添加音效',insert(p,asset,args.at))
      }
      default:throw Error('未知工具')
    }
  }
  async configure(enabled:boolean){
    const file=join(this.root,'mcp.json')
    if(!enabled){
      this.server?.close()
      this.server?.closeAllConnections()
      this.server=undefined
      this.port=undefined
      this.secret=''
      await rm(file,{force:true})
      return
    }
    if(this.server)return
    this.secret=randomBytes(32).toString('hex')
    const server=createServer(async(req,res)=>{
      if(!safeToken(req.headers.authorization,this.secret) || req.url!=='/mcp' ||
        req.headers.origin && req.headers.origin!=='lumia://desktop') {res.writeHead(403).end();return}
      if(req.method!=='POST'){res.writeHead(405).end();return}
      let messageId:unknown=null
      res.setHeader('Content-Type','application/json')
      try {
        let body=''
        req.setEncoding('utf8')
        for await(const chunk of req){body+=chunk;if(body.length>64000)throw Error('请求过大')}
        const message=JSON.parse(body)
        messageId=message.id
        let result
        if(message.method==='initialize')result={protocolVersion:'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'LumiaCut',version:'0.2.0'}}
        else if(message.method==='notifications/initialized'){res.writeHead(202).end();return}
        else if(message.method==='ping')result={}
        else if(message.method==='tools/list')result={tools:this.toolSpecs()}
        else if(message.method==='tools/call'){
          const {name,arguments:args}=message.params
          const value=await this.call(name,args)
          if(name.startsWith('propose_')) this.publish(value as PatchProposal)
          result={content:[{type:'text',text:JSON.stringify(value)}]}
        }else throw Error('未知方法')
        res.end(JSON.stringify({jsonrpc:'2.0',id:messageId,result}))
      }catch(error){res.end(JSON.stringify({jsonrpc:'2.0',id:messageId,error:{code:-32602,message:String(error).slice(0,300)}}))}
    })
    server.requestTimeout=10000
    await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    const address=server.address()
    if(!address||typeof address==='string') throw Error('MCP 启动失败')
    this.port=address.port
    this.server=server
    try{await writeFile(file,JSON.stringify({url:'http://127.0.0.1:'+this.port+'/mcp',headers:{Authorization:'Bearer '+this.secret}}),{mode:0o600})}
    catch(error){await this.configure(false);throw error}
  }
}
