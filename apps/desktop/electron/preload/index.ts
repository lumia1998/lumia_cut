import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { request, type Desktop, type Job } from '@lumia/core-schema'

function invoke(name: keyof typeof request, ...params: unknown[]) {
  const args = request[name].parse(params)
  return ipcRenderer.invoke('lumia:' + name, ...args)
}
function listen<T>(name:string,listener:(payload:T)=>void) {
  const handler=(_event:Electron.IpcRendererEvent,payload:T)=>listener(payload)
  ipcRenderer.on(name,handler)
  return ()=>ipcRenderer.off(name,handler)
}
const api: Desktop = {
  exportTimeline:(id,p,format)=>invoke('exportTimeline',id,p,format),
  studio:(id,command)=>invoke('studio',id,command),
  studioFile:(id,file,kind)=>invoke('studioFile',id,webUtils.getPathForFile(file),kind),
  stopStudio:id=>invoke('stopStudio',id),
  onStudio:listener=>listen('lumia:studio',listener),
  alpha:(p,id,tick,format,layer)=>invoke('alpha',p,id,tick,format,layer),
  sticker:height=>invoke('sticker',height),
  ai:input=>invoke('ai',input),
  stopAi:id=>invoke('stopAi',id),
  aiStatus:start=>invoke('aiStatus',start),
  preferences:config=>invoke('preferences',config),
  subtitles:(format,project,id)=>invoke('subtitles',format,project,id),
  context:(project,context)=>invoke('context',project,context),
  serviceKey:provider=>invoke('serviceKey',provider),
  online:(provider,query)=>invoke('online',provider,query),
  cacheMedia:(id,resolution)=>invoke('cacheMedia',id,resolution),
  cutout:(id,tick,resolution)=>invoke('cutout',id,tick,resolution),
  fx:(clip,image)=>invoke('fx',clip,image),
  releaseFx:id=>invoke('releaseFx',id),
  generateImage:(provider,prompt,resolution)=>invoke('generateImage',provider,prompt,resolution),
  thumbnail:rect=>invoke('thumbnail',rect),
  onAi:listener=>listen('lumia:ai',listener),
  onProposal:listener=>listen('lumia:proposal',listener),
  onVoice:listener=>listen('lumia:voice',listener),
  open: () => invoke('open'),
  ready: () => invoke('ready'),
  restoreMedia: (ids) => invoke('restoreMedia', ids),
  save: (project, important) => invoke('save', project, important),
  importMedia: (files, resolution) =>
    invoke(
      'importMedia',
      files.map((file) => webUtils.getPathForFile(file)),
      resolution,
    ),
  exportVideo: (project, options, layers) => invoke('exportVideo', project, options, layers),
  cancel: (id) => invoke('cancel', id),
  errors: () => invoke('errors'),
  closeReady: (ok) => invoke('closeReady', ok),
  onClose(listener) {
    const handler = () => listener()
    ipcRenderer.on('lumia:closing', handler)
    return () => ipcRenderer.off('lumia:closing', handler)
  },
  onJob(listener) {
    const handler = (_event: Electron.IpcRendererEvent, job: Job) => listener(job)
    ipcRenderer.on('lumia:job', handler)
    return () => ipcRenderer.off('lumia:job', handler)
  },
}
contextBridge.exposeInMainWorld('lumia', api)
