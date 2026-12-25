import { test,expect } from '@playwright/test'
import { join } from 'node:path'
import {execFileSync} from 'node:child_process'
import { mkdir,readFile,symlink } from 'node:fs/promises'
import {button,fixtures,launch,loadAssets,media,selectOutput,verifyExport} from './helpers'

test('proposals must be confirmed, can be rejected, conflict, and undo',async ({},info)=>{
  const {app,page}=await launch(info.outputPath('profile'))
  try{
    await button(page,'添加文字').click()
    await button(page,'AI 副驾驶').click()
    const command=button(page,'把当前片段后面两秒删掉')
    await command.click()
    await expect(page.locator('.ghost')).toBeVisible()
    await button(page,'拒绝').click()
    await expect(page.locator('.clip')).toHaveCSS('width','252px')
    const ask=async()=>{
      await page.getByLabel('剪辑指令').fill('把当前片段后面2秒删掉')
      await button(page,'发送').click()
    }
    await ask()
    await button(page,'吸附').click()
    await button(page,'AI 副驾驶').click()
    await expect(page.getByText(/工程已更新/)).toBeVisible()
    await button(page,'拒绝').click()
    await ask()
    await button(page,'接受').click()
    await expect(page.locator('.clip')).toHaveCSS('width','252px')
    await button(page,'确认修改').click()
    await expect(page.locator('.clip')).toHaveCSS('width','84px')
    await button(page,'撤销本次修改').click()
    await expect(page.locator('.clip')).toHaveCSS('width','252px')
    await button(page,'AI 设置').click()
    await page.getByLabel('本地 MCP 服务').check()
    await button(page,'保存设置').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    const connection=JSON.parse(await readFile(join(info.outputPath('profile'),'lumiacut','mcp.json'),'utf8'))
    const request={method:'POST',body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'get_project_summary',arguments:{}}})}
    expect((await fetch(connection.url,request)).status).toBe(403)
    await expect.poll(async()=>{
      const result=await (await fetch(connection.url,{...request,headers:connection.headers})).json()
      return result.result?.content?.[0]?.text
    }).toContain('输入文字')
  }finally{await app.close()}
})
test('new-track proposals render a ghost lane on an empty timeline',async ({},info)=>{
  const {app,page}=await launch(info.outputPath('ghost-lane'))
  try{
    await page.getByLabel('剪辑指令').fill('添加文字 经典毒奶')
    await button(page,'发送').click()
    await expect(page.locator('.ghost-lane .ghost.insert')).toBeVisible()
    await button(page,'拒绝').click()
    await expect(page.locator('.ghost-lane')).toHaveCount(0)
  }finally{await app.close()}
})

test('local voice, WhisperX alignment, Qwen, editable captions, sidecar recovery and export',async ({},info)=>{
  test.skip(!process.env.LUMIA_SPEECH_SAMPLE,'Set LUMIA_SPEECH_SAMPLE to a Mandarin wav for the integration test')
  test.setTimeout(300000)
  const dir=info.outputPath('speech')
  const profile=join(dir,'profile')
  await mkdir(join(profile,'lumiacut'),{recursive:true})
  await symlink(join(process.env.APPDATA!,'LumiaCut/lumiacut/models'),join(profile,'lumiacut/models'),'junction')
  const [source]=await fixtures(dir,6,720)
  const video=join(dir,'voice.mp4')
  media(['-y','-i',source,'-i',process.env.LUMIA_SPEECH_SAMPLE!,'-c:v','copy','-c:a','aac',video])
  const {app,page}=await launch(profile)
  try{
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.setAudioMuted(true))
    await loadAssets(app,page,[video])
    await button(page,'添加 voice.mp4').click()
    await button(page,'逐字稿').click()
    await page.evaluate(()=>{window.lumia.onAi(j=>console.log(j.status,j.stage,j.message??''))})
    let previous=''
    page.on('console',m=>{if(m.text()!==previous){previous=m.text();console.log(previous.slice(0,300))}})
    await button(page,'开始转写').click()
    await expect(page.locator('.utterance').first()).toBeVisible({timeout:150000})
    await expect(page.locator('.utterance details button').first()).toBeAttached()
    await page.getByLabel('第1段').fill('开放时间早上九点至下午五点')
    await page.getByLabel('第1段').blur()
    await button(page,'生成字幕').click()
    await expect(page.locator('.clip.text').first()).toBeVisible()
    for(const format of ['SRT','ASS']){
      const path=join(dir,'out.'+format.toLowerCase())
      await selectOutput(app,path)
      await button(page,format).click()
      await expect.poll(()=>readFile(path,'utf8').catch(()=>'' )).toContain('开放时间')
    }
    await button(page,'提取摘要').click()
    await expect(page.getByLabel('内容摘要')).toHaveValue(/.+/,{timeout:90000})
    await page.screenshot({path:info.outputPath('transcript.png')})
    const mainPid=await app.evaluate(()=>process.pid)
    const command='Get-CimInstance Win32_Process -Filter "ParentProcessId = '+mainPid+'" | Where-Object { $_.Name -eq \'python.exe\' } | Select-Object -ExpandProperty ProcessId'
    const child=Number(execFileSync('pwsh',['-NoProfile','-Command',command],{windowsHide:true,timeout:10000,encoding:'utf8'}).trim())
    expect(child).toBeGreaterThan(0)
    process.kill(child,'SIGKILL')
    await button(page,'播放').click()
    await expect(button(page,'暂停')).toBeVisible()
    await button(page,'暂停').click()
    await page.keyboard.press('Control+s')
    await selectOutput(app,join(dir,'after.mp4'))
    await button(page,'Export').click()
    await page.getByLabel('硬件加速').uncheck()
    await button(page,'开始导出').click()
    await verifyExport(page)
    await expect.poll(()=>page.evaluate(async()=> (await window.lumia.aiStatus(false)).state),{timeout:20000}).toBe('ready')
    const pcm=await readFile(process.env.LUMIA_SPEECH_SAMPLE!)
    const voice=await page.evaluate(async raw=>new Promise<string>((resolve,reject)=>{
      const off=window.lumia.onAi(j=>{
        if(j.kind!=='voice')return
        if(j.status==='failed'){off();reject(Error(j.message))}
        if(j.result && 'emotion' in j.result){off();resolve(j.result.text)}
      })
      void window.lumia.ai({type:'voice',pcm:Uint8Array.from(atob(raw),s=>s.charCodeAt(0))}).catch(reject)
    }),pcm.subarray(44).toString('base64'))
    expect(voice.length).toBeGreaterThan(2)
  }finally{await app.close()}
})
