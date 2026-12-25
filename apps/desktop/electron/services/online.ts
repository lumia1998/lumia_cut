import {safeStorage,dialog,type BrowserWindow} from 'electron'
import {randomUUID} from 'node:crypto'
import {readFile,writeFile,mkdir,open,rename,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {z} from 'zod'
import {annotation,assistantSettings,type AiInput,type AiJob,type OnlineMedia,type AssistantSettings,type PatchProposal} from '@lumia/core-schema'
import type {Mcp} from './mcp'

const defaults:AssistantSettings={provider:'local',model:'',endpoint:'',mcp:false,shareTranscript:false,hotkey:'F8',maxSeconds:25}
const link=z.url().refine(s=>s.startsWith('https://'))
const user=z.union([z.string(),z.number()]).transform(s=>String(s))
const pixabay=z.object({hits:z.array(z.object({id:user,user,pageURL:link,webformatURL:link,tags:z.string()}))})
const pexels=z.object({videos:z.array(z.object({id:user,user:z.object({name:user}),url:link,video_files:z.array(z.object({width:z.number(),link:z.string(),file_type:z.string()}))}))})
const freesound=z.object({results:z.array(z.object({id:user,name:user,username:user,license:user,url:link,previews:z.record(z.string(),z.string())}))})
function cleanSchema(value:unknown):unknown{
  if(Array.isArray(value))return value.map(cleanSchema)
  if(!value||typeof value!=='object')return value
  const out:Record<string,unknown>={}
  for(const [k,v] of Object.entries(value)){
    if(k==='$schema'||k==='additionalProperties')continue
    out[k]=cleanSchema(v)
  }
  return out
}
export class Online {
  settings={...defaults}
  private credentials:Record<string,string>={}
  private downloads=new Map<string,{url:string,ext:string}>()
  constructor(readonly root:string){}
  get configured(){return Object.keys(this.credentials)}
  private key(provider:string){
    const value=this.credentials[provider]
    if(!value)throw Error('请先配置 '+provider+' 密钥')
    return safeStorage.decryptString(Buffer.from(value,'base64'))
  }
  async load(){
    const data=await readFile(join(this.root,'assistant.json'),'utf8').catch(error=>{if(error.code!=='ENOENT')throw error})
    if(!data)return
    const config=z.object({settings:assistantSettings,credentials:z.record(z.string(),z.string())}).parse(JSON.parse(data))
    this.settings=config.settings
    this.credentials=config.credentials
  }
  async save(settings:AssistantSettings){
    const path=join(this.root,'assistant.json')
    const temp=path+'.'+randomUUID()
    await writeFile(temp,JSON.stringify({settings,credentials:this.credentials}))
    await rename(temp,path)
    this.settings=settings
  }
  async keyFile(window:BrowserWindow,name:string){
    if(!safeStorage.isEncryptionAvailable())throw Error('系统安全存储不可用')
    const {response}=await dialog.showMessageBox(window,{type:'question',message:name+' 密钥',detail:'从本机文本文件读取单行密钥，并使用 Windows 安全存储加密。',buttons:['选择文件','移除密钥','取消'],cancelId:2})
    if(response===2)return
    if(response===1)delete this.credentials[name]
    else {
      const selection=await dialog.showOpenDialog(window,{properties:['openFile'],title:'选择密钥文件'})
      if(selection.canceled)return
      const text=(await readFile(selection.filePaths[0],'utf8')).trim()
      if(!text||text.length>4096||text.includes('\n'))throw Error('请选择只含一行密钥的文件')
      this.credentials[name]=safeStorage.encryptString(text).toString('base64')
    }
    await this.save(this.settings)
  }
  async search(provider:string,q:string){
    const key=this.key(provider)
    const query=encodeURIComponent(q)
    const headers:Record<string,string>={}
    let endpoint=''
    if(provider==='freesound'){
      endpoint='https://freesound.org/apiv2/search/text/?fields=id,name,username,url,license,previews&filter=license:%22Creative+Commons+0%22&query='+query
      headers.Authorization='Token '+key
    }else if(provider==='pexels'){
      endpoint='https://api.pexels.com/videos/search?per_page=12&query='+query
      headers.Authorization=key
    }else endpoint='https://pixabay.com/api/?per_page=12&key='+encodeURIComponent(key)+'&q='+query
    const response=await fetch(endpoint,{headers,signal:AbortSignal.timeout(12000),redirect:'error'}).catch(()=>{throw Error('素材服务连接失败')})
    if(!response.ok)throw Error('素材服务返回 '+response.status)
    const result=await response.json()
    const items:OnlineMedia[]=[]
    const register=(title:string,author:string,license:string,url:string,media:string,ext:string)=>{
      if(!link.safeParse(media).success)return
      const id=randomUUID()
      this.downloads.set(id,{url:media,ext})
      items.push({id,title,author,license,url})
    }
    if(provider==='freesound')for(const r of freesound.parse(result).results)register(r.name,r.username,r.license,r.url,r.previews['preview-hq-mp3'],'mp3')
    if(provider==='pixabay')for(const r of pixabay.parse(result).hits)register(r.tags,r.user,'Pixabay Content License',r.pageURL,r.webformatURL,'jpg')
    if(provider==='pexels')for(const r of pexels.parse(result).videos){
      const file=r.video_files.filter(f=>f.file_type==='video/mp4'&&f.width<=1920).sort((a,b)=>b.width-a.width)[0]
      if(file)register(q+' '+r.id,r.user.name,'Pexels License',r.url,file.link,'mp4')
    }
    return items
  }
  async download(id:string,signal:AbortSignal){
    const item=this.downloads.get(id)
    if(!item)throw Error('请重新搜索素材')
    const folder=join(this.root,'assets-cache')
    await mkdir(folder,{recursive:true})
    const file=join(folder,id+'.'+item.ext)
    const response=await fetch(item.url,{signal:AbortSignal.any([signal,AbortSignal.timeout(90000)]),redirect:'error'})
    if(!response.ok||!response.body)throw Error('素材下载失败')
    const temp=file+'.part'
    const handle=await open(temp,'w')
    try{
      let size=0
      for await(const chunk of response.body as unknown as AsyncIterable<Uint8Array>){
        size+=chunk.length
        if(size>200*1024*1024)throw Error('文件超过 200 MB')
        await handle.write(chunk)
      }
      await handle.close()
      await rename(temp,file)
    }finally{await handle.close().catch(()=>{});await rm(temp,{force:true})}
    return file
  }
  async image(provider:'openai'|'gemini',prompt:string,signal:AbortSignal){
    const key=this.key(provider)
    const headers:Record<string,string>={'Content-Type':'application/json'}
    const gemini=provider==='gemini'
    const endpoint=gemini?'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent':
      link.parse(this.settings.endpoint||'https://api.openai.com/v1').replace(/\/$/,'')+'/images/generations'
    if(gemini)headers['x-goog-api-key']=key
    else headers.Authorization='Bearer '+key
    const body=gemini?{contents:[{parts:[{text:prompt}]}],generationConfig:{responseModalities:['IMAGE']}}:
      {model:'gpt-image-1',size:'1024x1024',prompt,background:'transparent'}
    const response=await fetch(endpoint,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(180000)])})
    if(!response.ok)throw Error('生成图片失败 '+response.status)
    const json=await response.json()
    const data=gemini?json.candidates?.[0]?.content?.parts?.find((p:{inlineData?:unknown})=>p.inlineData)?.inlineData?.data:json.data?.[0]?.b64_json
    if(typeof data!=='string'||!data.length||data.length>40000000)throw Error('无效的图片响应')
    const image=Buffer.from(data,'base64')
    const png=image.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))
    const jpeg=image.subarray(0,3).equals(Buffer.from('ffd8ff','hex'))
    const webp=image.toString('ascii',0,4)==='RIFF'&&image.toString('ascii',8,12)==='WEBP'
    if(!png&&!jpeg&&!webp)throw Error('无法识别图片格式')
    return image
  }
  async generate(
    input:Extract<AiInput,{type:'chat'|'analyze'}>,
    signal:AbortSignal,
    mcp?:Mcp,
    publish?:(change:PatchProposal)=>void,
  ):Promise<AiJob['result']>{
    const {provider,model,endpoint,shareTranscript}=this.settings
    if(input.type==='analyze' && provider!=='ollama'&&!shareTranscript)throw Error('请先在设置中允许发送逐字稿')
    if(!model)throw Error('请填写模型名称')
    const headers:Record<string,string>={'Content-Type':'application/json'}
    const isChat=input.type==='chat'
    const ctx=isChat?mcp?.summary(provider==='ollama'||!!this.settings.shareSkill):null
    const specs=isChat&&mcp&&ctx?mcp.toolSpecs(true):[]
    const basePrompt=isChat
      ? (ctx?'你是 LumiaCut 剪辑助手。若用户明确要求编辑时间线，优先调用 propose_* 工具生成可审核提案；否则简洁回复建议。\n当前工程上下文：'+JSON.stringify(ctx)+'\n':'你是剪辑助手。只提供建议，不声称执行。\n')+input.text.slice(0,60000)
      : '请用中文总结以下逐字稿，返回 JSON {"summary":"摘要","tags":["关键词"],"chapters":[{"at":整数时间戳,"title":"标题"}]}。每行第一列是时间戳，请直接沿用。\n'+input.text.slice(0,60000)
    const imageUrl=input.type==='chat'?input.image:undefined
    const jpegBase64=imageUrl?imageUrl.replace(/^data:image\/jpeg;base64,/,''):undefined
    let url:string
    let body:Record<string,unknown>
    if(provider==='ollama'){
      url='http://127.0.0.1:11434/api/chat'
      const msg:Record<string,unknown>={role:'user',content:basePrompt,...(jpegBase64?{images:[jpegBase64]}:{})}
      body={model,stream:false,messages:[msg],...(specs.length?{tools:specs.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.inputSchema}}))}:{})}
    }else if(provider==='anthropic'){
      url='https://api.anthropic.com/v1/messages'
      headers['x-api-key']=this.key(provider)
      headers['anthropic-version']='2023-06-01'
      const content=jpegBase64
        ? [{type:'image',source:{type:'base64',media_type:'image/jpeg',data:jpegBase64}},{type:'text',text:basePrompt}]
        : basePrompt
      body={model,max_tokens:1500,messages:[{role:'user',content}],...(specs.length?{tools:specs.map(t=>({name:t.name,description:t.description,input_schema:t.inputSchema}))}:{})}
    }else if(provider==='gemini'){
      url='https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent'
      headers['x-goog-api-key']=this.key(provider)
      const parts:Record<string,unknown>[]=[...(jpegBase64?[{inlineData:{mimeType:'image/jpeg',data:jpegBase64}}]:[]),{text:basePrompt}]
      body={contents:[{parts}],...(specs.length?{tools:[{functionDeclarations:specs.map(t=>({name:t.name,description:t.description,parameters:cleanSchema(t.inputSchema)}))}]}:{})}
    }else{
      const base=link.parse(endpoint||'https://api.openai.com/v1')
      url=base.replace(/\/$/,'')+'/chat/completions'
      headers.Authorization='Bearer '+this.key(provider)
      const content=imageUrl
        ? [{type:'text',text:basePrompt},{type:'image_url',image_url:{url:imageUrl}}]
        : basePrompt
      body={model,stream:false,messages:[{role:'user',content}],...(specs.length?{tools:specs.map(t=>({type:'function',function:{name:t.name,description:t.description,parameters:t.inputSchema}}))}:{})}
    }
    const response=await fetch(url,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(90000)])})
    if(!response.ok)throw Error(provider+' 请求失败 '+response.status)
    const data=await response.json()
    if(isChat&&mcp&&publish){
      const openAiCall=data.choices?.[0]?.message?.tool_calls?.[0]?.function ?? data.message?.tool_calls?.[0]?.function
      const geminiCall=data.candidates?.[0]?.content?.parts?.find((p:{functionCall?:unknown})=>p.functionCall)?.functionCall
      const anthropicCall=data.content?.find((b:{type?:string})=>b.type==='tool_use')
      const call=openAiCall
        ? {name:openAiCall.name,args:typeof openAiCall.arguments==='string'?JSON.parse(openAiCall.arguments):openAiCall.arguments}
        : geminiCall
          ? {name:geminiCall.name,args:geminiCall.args}
          : anthropicCall
            ? {name:anthropicCall.name,args:anthropicCall.input}
            : null
      if(call&&typeof call.name==='string'&&call.name.startsWith('propose_')){
        const proposed=mcp.call(call.name,call.args) as PatchProposal
        publish(proposed)
        return {answer:'已生成修改提案：'+proposed.summary}
      }
    }
    const answer=z.string().parse(
      data.choices?.[0]?.message?.content ??
      data.message?.content ??
      data.content?.find((b:{type?:string,text?:string})=>b.type==='text')?.text ??
      data.content?.[0]?.text ??
      data.candidates?.[0]?.content?.parts?.find((p:{text?:string})=>p.text)?.text
    )
    if(isChat)return {answer}
    return annotation.parse({...JSON.parse(answer.slice(answer.indexOf('{'),answer.lastIndexOf('}')+1)),source:provider+' / '+model})
  }
}
