import { test,expect, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { join } from 'node:path'
import {execFileSync} from 'node:child_process'
import { readFile } from 'node:fs/promises'
import {button,fixtures,launch,loadAssets,media,selectOutput,useInstalledModels,verifyExport} from './helpers'
import { assertCleanLayout } from './ui-diagnostics'
import { SECOND, timecode } from '../packages/core-schema/src/time'

test('transcript edits preview, reject, ripple, undo and reopen with the remaining timed words', async ({}, info) => {
  const dir = info.outputPath('speech-edit')
  const [, , sound] = await fixtures(dir, 5, 360)
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    await loadAssets(app, page, [sound])
    await button(page, '添加 静音.wav').click()
    const saved = async () => {
      await page.keyboard.press('Control+s')
      await expect(page.locator('.save')).toContainText('已保存')
      return page.evaluate(async () => (await window.lumia.open()).project)
    }
    const project = await saved()
    project.transcripts = [{
      assetId: project.assets[0].id, language: 'en', source: 'WhisperX',
      segments: [
        { text: 'First short cut.', start: 0, end: 3 * SECOND, words:
          ['First', 'short', 'cut'].map((text, i) => ({ text, start: i * SECOND, end: (i + 1) * SECOND })) },
        { text: 'Second.', start: 3 * SECOND, end: 5 * SECOND, words: [{ text: 'Second', start: 3 * SECOND, end: 5 * SECOND }] },
      ],
    }]
    project.revision++
    await page.evaluate((p) => window.lumia.save(p, true), project)
    await page.reload()
    await button(page, '逐字稿').click()
    await page.getByLabel('生成卡拉 OK 逐字高亮字幕').check()
    await button(page, '生成字幕').click()
    await expect(page.locator('.clip.text')).toHaveCount(2)
    const baseline = await saved()
    const removeSentence = button(page, '剪除这句').first()
    await removeSentence.click()
    await button(page, '预览提案').click()
    await expect(button(page, '查看原片')).toBeVisible()
    await button(page, '拒绝').click()
    expect((await saved()).tracks).toEqual(baseline.tracks)
    await button(page, '逐字稿').click()
    await removeSentence.click()
    await button(page, '接受').click()
    await button(page, '确认修改').click()
    await expect(page.locator('.clip.text')).toHaveCount(1)
    const clipped = await saved()
    expect(clipped.tracks.audio[0].clips).toMatchObject([{ start: 0, end: 2 * SECOND, in: 3 * SECOND }])
    expect(clipped.tracks.overlay[0].clips).toMatchObject([{ start: 0, end: 2 * SECOND, text: 'Second.' }])
    await button(page, '撤销本次修改').click()
    expect((await saved()).tracks).toEqual(baseline.tracks)
    await button(page, '逐字稿').click()
    await page.locator('.utterance summary').first().click()
    await button(page, 'short').click()
    await expect(button(page, 'short')).toHaveAttribute('aria-pressed', 'true')
    await assertCleanLayout(page, info, 'word-selection')
    await button(page, '剪除所选字词').click()
    await button(page, '接受').click()
    await button(page, '确认修改').click()
    const edited = await saved()
    expect(edited.tracks.overlay[0].clips).toMatchObject([
      { text: 'First cut.', start: 0, end: 2 * SECOND, karaoke: { words: [{ text: 'First' }, { text: 'cut', start: SECOND }] } },
      { text: 'Second.', start: 2 * SECOND, end: 4 * SECOND },
    ])
    await page.reload()
    await expect(page.locator('.clip.audio')).toHaveCount(2)
    expect((await saved()).tracks).toEqual(edited.tracks)
  } finally {
    await app.close()
  }
})

async function enableMcp(page: Page, profile: string) {
  await button(page, 'AI 设置').click()
  await page.getByLabel('本地 MCP 服务').check()
  await button(page, '保存设置').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const connection = JSON.parse(await readFile(join(profile, 'lumiacut', 'mcp.json'), 'utf8'))
  return async (name: string, args = {}, authorized = true) => {
    const response = await fetch(connection.url, {
      method: 'POST', headers: authorized ? connection.headers : undefined,
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }),
    })
    if (!authorized) return response.status
    const body = await response.json()
    expect(body.error).toBeUndefined()
    return JSON.parse(body.result.content[0].text)
  }
}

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
    const call = await enableMcp(page, info.outputPath('profile'))
    expect(await call('get_project_summary', {}, false)).toBe(403)
    const summary = () => call('get_project_summary')
    // The first read after service startup must include the undo, even with a pending context debounce.
    const initial = await summary()
    expect(initial.clips).toMatchObject([{ kind: 'text', end: 3 * SECOND }])
    expect(JSON.stringify(initial)).not.toContain('输入文字')
    const proposed = await call('propose_magnetic_settings', { magnetic: true })
    expect(proposed).toEqual({ queued: true, operationCount: 1 })
    await expect(page.locator('.review-line')).toContainText('开启主轨磁吸联动')
    await button(page, '接受').click()
    expect((await summary()).settings.magnetic).toBeFalsy()
    await button(page, '确认修改').click()
    const saved = async () => {
      await page.keyboard.press('Control+s')
      await expect(page.locator('.save')).toContainText('已保存')
      return page.evaluate(async () => (await window.lumia.open()).project)
    }
    const accepted = await saved()
    expect(accepted.revision).toBe(initial.revision + 1)
    expect(accepted.settings.magnetic).toBe(true)
    await button(page, '撤销本次修改').click()
    const reverted = await saved()
    expect(reverted.settings.magnetic).toBeFalsy()
    await app.evaluate(({ BrowserWindow }, p) => {
      BrowserWindow.getAllWindows()[0].webContents.send('lumia:proposal', {
        id: 'outside_settings', projectId: p.id, baseRevision: p.revision, actor: 'agent',
        summary: '调整代理', intent: '调整代理', createdAt: new Date().toISOString(),
        operations: [{ type: 'settings', settings: { ...p.settings, proxy: p.settings.proxy === 540 ? 720 : 540 } }],
      })
    }, reverted)
    await expect(page.locator('.toast')).toContainText('只能调整磁吸')
    await expect(page.locator('.review')).toHaveCount(0)
  }finally{await app.close()}
})

test('MCP follows a new edit during continuous playback and matches the paused frame', async ({}, info) => {
  const profile = info.outputPath('profile')
  const { app, page } = await launch(profile)
  try {
    const call = await enableMcp(page, profile)
    const selection = () => call('get_timeline_selection')
    await button(page, '添加文字').click()
    await button(page, '播放').click()
    await expect.poll(async () => (await selection()).tick, { timeout: 2000 }).toBeGreaterThan(SECOND / 4)
    const current = await call('get_project_summary')
    expect(current.clips).toMatchObject([{ kind: 'text' }])
    const moving = await selection()
    expect(moving.selected).toEqual([current.clips[0].id])
    await expect.poll(async () => (await selection()).tick, { timeout: 1100 }).toBeGreaterThan(moving.tick)
    await button(page, '暂停').click()
    const stopped = await page.locator('.counter strong').innerText()
    await expect.poll(async () => timecode((await selection()).tick, current.fps)).toBe(stopped)
  } finally {
    await app.close()
  }
})

test('frame capture restores playback, ignores late completions after a seek and rejects obstructed frames', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('profile'))
  try {
    await button(page, '添加文字').click()
    const counter = page.locator('.counter strong')
    const capture = (requestId: string) => app.evaluate(async ({ BrowserWindow, ipcMain }, input) => {
      const win = BrowserWindow.getAllWindows()[0]
      const ready = new Promise<string>((resolve) => {
        ipcMain.once('lumia:captureFrameReady', async (_event, id, rect, error) => {
          if (error || id !== input.requestId) return resolve(error ?? 'wrong request')
          const image = await win.webContents.capturePage(rect)
          resolve(image.isEmpty() ? 'empty frame' : 'ok')
        })
      })
      win.webContents.send('lumia:captureFrame', input)
      return ready
    }, { requestId, at: 2 * SECOND })
    const done = async (requestId: string) => {
      await app.evaluate(({ BrowserWindow }, id) =>
        BrowserWindow.getAllWindows()[0].webContents.send('lumia:captureFrameDone', id), requestId)
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    }
    await button(page, '播放').click()
    await expect(button(page, '暂停')).toBeVisible()
    expect(await capture('playing')).toBe('ok')
    await expect(counter).toHaveText('00:00:02:00')
    await done('playing')
    await expect(button(page, '暂停')).toBeVisible()
    await button(page, '暂停').click()
    expect(await counter.textContent()).toMatch(/^00:00:0[01]:/)

    expect(await capture('seeking')).toBe('ok')
    await done('playing')
    await expect(counter).toHaveText('00:00:02:00')
    await button(page, '下一帧').click()
    await done('seeking')
    await expect(counter).toHaveText('00:00:02:01')
    await button(page, '项目设置').click()
    expect(await capture('dialog')).toContain('弹窗')
    await done('dialog')
    await expect(counter).toHaveText('00:00:02:01')
  } finally {
    await app.close()
  }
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

test('partial previews follow the checked steps, reverse application undoes as a single change', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('review-steps'))
  try {
    await button(page, '添加文字').click()
    const saved = async () => {
      await page.keyboard.press('Control+s')
      await expect(page.locator('.save')).toContainText('已保存')
      return page.evaluate(async () => (await window.lumia.open()).project)
    }
    const base = await saved()
    await app.evaluate(({ BrowserWindow }, p) => {
      const lane = p.tracks.overlay[0]
      const operations = ['第一步', '第二步'].flatMap((text, index) => {
        const trackId = 'step_track_' + index
        return [
          { type: 'addTrack', track: { ...lane, id: trackId, clips: [] }, index: p.tracks.overlay.length + index },
          { type: 'insert', clip: { ...lane.clips[0], id: 'step_clip_' + index, trackId, text } },
        ]
      })
      BrowserWindow.getAllWindows()[0].webContents.send('lumia:proposal', {
        id: 'two_titles', projectId: p.id, baseRevision: p.revision, actor: 'agent',
        summary: '添加两层标题', intent: '添加两层标题', createdAt: new Date().toISOString(), operations,
      })
    }, base)
    const first = page.getByLabel('选择修改项 1')
    const second = page.getByLabel('选择修改项 2')
    await second.uncheck()
    await button(page, '接受已选 (1/2)').click()
    await expect(button(page, '确认应用已选 (1/2)')).toBeVisible()
    await first.uncheck()
    await expect(page.locator('.ghost')).toHaveCount(0)
    await second.check()
    await expect(page.locator('[data-ghost-lane="step_track_1"] .ghost')).toHaveCount(1)
    await button(page, '预览已选 (1/2)').click()
    await expect(button(page, '查看原片')).toBeVisible()
    await expect(page.locator('.preview .layer-target')).toHaveCount(0)
    await expect(button(page, '圈选给 AI')).toBeDisabled()
    await button(page, '接受已选 (1/2)').click()
    await expect(page.locator('.clip.text')).toHaveCount(1)
    await button(page, '确认应用已选 (1/2)').click()
    await expect(first).not.toBeChecked()
    await expect(button(page, '接受')).toBeDisabled()
    expect((await saved()).tracks.overlay.map((t) => t.id)).toEqual([base.tracks.overlay[0].id, 'step_track_1'])
    await first.check()
    await button(page, '接受').click()
    await button(page, '确认修改').click()
    expect((await saved()).tracks.overlay.map((t) => t.id)).toEqual([base.tracks.overlay[0].id, 'step_track_0', 'step_track_1'])
    await button(page, '撤销本次修改').click()
    expect((await saved()).tracks).toEqual(base.tracks)
  } finally {
    await app.close()
  }
})

test('Magpie local gateway discovers multi-channel models, handles empty catalog, and persists per-route protocol',async ({},info)=>{
  let emptyMode=true
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','application/json')
    if(req.url==='/v1/models?kind=image'){
      if(emptyMode){
        res.end(JSON.stringify({object:'list',data:[]}))
      }else{
        res.end(JSON.stringify({
          object:'list',
          data:[
            {id:'google/gemini-2.5-flash-image',display_name:'Nano Banana',owned_by:'google',magpie_label:'Nano Banana · Google',kind:'image',modalities:{output:['image']}},
            {id:'openai/gpt-image-2',display_name:'GPT Image 2',owned_by:'openai',magpie_label:'GPT Image 2 · OpenAI',kind:'image'},
          ],
        }))
      }
      return
    }
    if(req.url==='/v1/models'){
      if(emptyMode){
        res.end(JSON.stringify({object:'list',data:[]}))
      }else{
        res.end(JSON.stringify({
          object:'list',
          data:[
            {id:'chatgpt/foo',display_name:'Foo',owned_by:'chatgpt',magpie_label:'Foo · ChatGPT',supported_reasoning_levels:['low','medium','high'],default_reasoning_level:'medium',pricing:{prompt:'0.000003',completion:'0.000015'}},
            {id:'foo',display_name:'Foo',owned_by:'direct',magpie_label:'Foo · Direct'},
            {id:'xai/foo',display_name:'Foo',owned_by:'xai',magpie_label:'Foo · xAI'},
            {id:'channel-a/claude-sonnet',display_name:'Claude Sonnet',owned_by:'anthropic',magpie_label:'Claude Sonnet · Channel A'},
          ],
        }))
      }
      return
    }
    if(req.url==='/api/hello'){
      res.end(JSON.stringify({name:'magpie',version:'0.10.0'}))
      return
    }
    res.statusCode=404
    res.end(JSON.stringify({error:'not_found'}))
  })
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const addr=server.address()
  const port=typeof addr==='object'&&addr?addr.port:0
  const {app,page}=await launch(info.outputPath('magpie-ui'))
  try{
    await button(page,'AI 设置').click()
    const dialog=page.getByRole('dialog')
    await dialog.getByLabel('对话引擎').selectOption('magpie')
    await dialog.getByLabel('接口地址').fill(`http://127.0.0.1:${port}`)
    await button(page,'探测/拉模型').click()
    await expect(dialog.getByText(/当前模型目录为空/)).toBeVisible()

    emptyMode=false
    await button(page,'探测/拉模型').click()
    const listbox=dialog.getByRole('listbox',{name:'发现的模型'})
    const options=listbox.getByRole('option')
    await expect(options).toHaveCount(4)
    await expect(listbox.getByText('Foo · ChatGPT')).toBeVisible()
    await expect(listbox.getByText('Foo · Direct')).toBeVisible()
    await expect(listbox.getByText('Foo · xAI')).toBeVisible()

    // Bind distinct protocols for same-named models across channels
    await listbox.getByRole('option',{name:/Foo · ChatGPT/}).click()
    await dialog.getByLabel(/路由协议格式|接口协议格式/).selectOption('responses')
    await dialog.getByLabel('推理强度 (Reasoning)').selectOption('high')
    await listbox.getByRole('option',{name:/Foo · xAI/}).click()
    await dialog.getByLabel(/路由协议格式|接口协议格式/).selectOption('chat-completions')
    await listbox.getByRole('option',{name:/Foo · ChatGPT/}).click()
    await expect(dialog.getByLabel(/路由协议格式|接口协议格式/)).toHaveValue('responses')

    // Magpie image model discovery (`?kind=image`) and selection
    await dialog.getByLabel('默认绘图接口').selectOption('magpie')
    const imgListbox=dialog.getByRole('listbox',{name:'发现的生图模型'})
    await expect(imgListbox.getByRole('option')).toHaveCount(2)
    await imgListbox.getByRole('option',{name:/Nano Banana/}).click()

    await button(page,'保存设置').click()
    await expect(page.getByRole('dialog')).toHaveCount(0)

    const saved=JSON.parse(await readFile(join(info.outputPath('magpie-ui'),'lumiacut','assistant.json'),'utf8'))
    expect(saved.settings.provider).toBe('magpie')
    expect(saved.settings.model).toBe('chatgpt/foo')
    expect(saved.settings.imageProvider).toBe('magpie')
    expect(saved.settings.imageModel).toBe('google/gemini-2.5-flash-image')
    expect(saved.settings.routeProtocols[JSON.stringify(['magpie-route','chatgpt/foo'])]).toBe('responses')
    expect(saved.settings.routeProtocols[JSON.stringify(['magpie-route','xai/foo'])]).toBe('chat-completions')
  }finally{
    await app.close()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
  }
})

test('local voice, WhisperX alignment, Qwen, editable captions, sidecar recovery and export',async ({},info)=>{
  test.skip(!process.env.LUMIA_SPEECH_SAMPLE,'Set LUMIA_SPEECH_SAMPLE to a Mandarin wav for the integration test')
  test.setTimeout(300000)
  const dir=info.outputPath('speech')
  const profile=join(dir,'profile')
  await useInstalledModels(profile)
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
    await button(page,'导出').click()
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

test('built-in AI runs unified API tools, captures live preview_frame, supports selective proposal apply, multi-turn history and Hindsight memory', async ({}, info) => {
  const dir = info.outputPath('agent-closed-loop')
  const [video] = await fixtures(dir, 3, 360)
  const calls: { messages: { role: string; content: unknown }[]; tools?: { function?: { name: string } }[] }[] = []
  let stage = 0
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-agent', display_name: 'Mock Agent', owned_by: 'openai', magpie_label: 'Mock Agent' }] }))
      return
    }
    if (req.url === '/v1/models?kind=image' || req.url === '/v1/models?kind=speech') {
      res.end(JSON.stringify({ object: 'list', data: [] }))
      return
    }
    if (req.url === '/api/hello') {
      res.end(JSON.stringify({ name: 'magpie', version: '0.10.0' }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      let body = ''
      for await (const chunk of req) body += chunk
      const parsed = JSON.parse(body) as { messages: { role: string; content: unknown }[]; tools?: { function?: { name: string } }[] }
      calls.push(parsed)
      stage++
      if (stage === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: '',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'propose_add_text', arguments: JSON.stringify({ at: 0, text: '开场主标题' }) } },
                { id: 'c2', type: 'function', function: { name: 'propose_video_effect', arguments: JSON.stringify({ type: 'bloom', at: 0, durationTicks: 240000, intensity: 0.7 }) } },
              ],
            },
          }],
        }))
        return
      }
      if (stage === 2) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: '',
              tool_calls: [
                { id: 'c3', type: 'function', function: { name: 'get_clips_bounds', arguments: JSON.stringify({ at: 60000 }) } },
                { id: 'c4', type: 'function', function: { name: 'preview_frame', arguments: JSON.stringify({ at: 60000, maxWidth: 480 }) } },
              ],
            },
          }],
        }))
        return
      }
      if (stage === 3) {
        res.end(JSON.stringify({
          choices: [{ message: { content: '已完成开场标题与柔光编排，并检查了实时合成画面。' } }],
        }))
        return
      }
      const replies = [
        '已记住你的字幕白字偏好，后续自动生效。',
        '已将字幕字号调整为 48 号。',
        '仅查看当前时间线结构。',
      ]
      res.end(JSON.stringify({ choices: [{ message: { content: replies[stage - 4] } }] }))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const profile = join(dir, 'profile')
  const { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, [video])
    await button(page, '添加 测试 片段.mp4').click()
    await button(page, 'AI 副驾驶').click()
    await page.evaluate(async (p) => {
      const status = await window.lumia.aiStatus(false)
      await window.lumia.preferences({
        ...status.settings,
        provider: 'magpie',
        protocol: 'chat-completions',
        endpoint: `http://127.0.0.1:${p}`,
        model: 'mock-agent',
        shareTranscript: true,
        shareSkill: true,
        shareFrames: true,
      })
    }, port)

    // Turn 1: built-in AI calls unified tools + live Electron preview_frame capture
    await page.getByLabel('剪辑指令').fill('帮我策划开场标题和柔光氛围，并自检画面构图')
    await button(page, '发送').click()
    await expect(page.locator('.review')).toBeVisible({ timeout: 20000 })
    await expect(page.getByText('已完成开场标题与柔光编排')).toBeVisible({ timeout: 20000 })

    // Verify step 3 received real captured JPEG frame from Electron preview
    expect(calls).toHaveLength(3)
    const toolNames = (calls[0].tools ?? []).map((t) => t.function?.name)
    expect(toolNames).toEqual(expect.arrayContaining(['get_clips_bounds', 'preview_frame', 'memory_recall', 'propose_video_effect', 'propose_camera_move', 'propose_add_clip']))
    const visionTurn = calls[2].messages.at(-1)
    expect(visionTurn?.role).toBe('user')
    expect(Array.isArray(visionTurn?.content)).toBe(true)
    const imgPart = (visionTurn?.content as { type: string; image_url?: { url: string } }[]).find((part) => part.type === 'image_url')
    expect(imgPart?.image_url?.url).toMatch(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]{100,}$/)

    // Selective proposal acceptance: uncheck group 2 (bloom effect), apply only group 1 (title)
    await page.getByLabel('选择修改项 2').uncheck()
    await expect(page.locator('.ghost')).toHaveCount(1)
    await expect(page.locator('.ghost-lane.text')).toHaveCount(1)
    await expect(page.locator('.ghost-lane.effect')).toHaveCount(0)
    await button(page, '预览已选 (1/2)').click()
    await expect(button(page, '查看原片')).toBeVisible()
    await expect(page.locator('.clip.text')).toHaveCount(0)
    await button(page, '接受已选 (1/2)').click()
    await button(page, '确认应用已选 (1/2)').click()
    await expect(page.locator('.clip.text')).toHaveCount(1)
    await expect(page.locator('.clip.effect')).toHaveCount(0)
    await expect(page.locator('.ghost')).toHaveCount(0)
    await button(page, '拒绝').click()

    // Turn 2: verify multi-turn conversation history + Hindsight memory persistence & recall
    const original = '记住以后做教程的字幕统一用36号简洁白字加两像素黑色描边'
    const correction = original.replace('36号', '48号')
    await page.getByLabel('剪辑指令').fill(original)
    await button(page, '发送').click()
    await expect(page.getByText('已记住你的字幕白字偏好')).toBeVisible({ timeout: 15000 })
    expect(calls).toHaveLength(4)
    const turn2 = calls[3]
    // Multi-turn history carries Turn 1 user & assistant messages into Turn 2
    expect(turn2.messages.some((m) => m.role === 'user' && String(m.content).includes('帮我策划开场标题'))).toBe(true)
    expect(turn2.messages.some((m) => m.role === 'assistant' && String(m.content).includes('已完成开场标题与柔光编排'))).toBe(true)
    // System prompt recalls Hindsight experience from Turn 1 partial/rejected feedback
    expect(String(turn2.messages[0].content)).toContain('Hindsight')

    // Verify creator memory bank persisted atomically on disk
    await expect.poll(async () => readFile(join(profile, 'lumiacut', 'memory', 'creator.json'), 'utf8').catch(() => '')).toContain(original)
    await page.getByLabel('剪辑指令').fill(correction)
    await button(page, '发送').click()
    await expect(page.getByText('已将字幕字号调整为 48 号。')).toBeVisible()
    expect(calls[4].messages[0].content).toContain(original)

    // The next request must exclude earlier messages, memory and tool access after revocation.
    await page.evaluate(async () => {
      const { settings } = await window.lumia.aiStatus(false)
      await window.lumia.preferences({ ...settings, shareTranscript: false, shareSkill: false, shareFrames: false })
    })
    await page.getByLabel('剪辑指令').fill('请检查一下时间线结构')
    await button(page, '发送').click()
    await expect(page.getByText('仅查看当前时间线结构。')).toBeVisible({ timeout: 15000 })
    expect(calls).toHaveLength(6)
    const privateTurn = calls[5]
    expect(JSON.stringify(privateTurn.messages)).not.toMatch(/测试 片段|开场主标题|简洁白字|开场标题与柔光|字幕白字偏好|data:image/)
    const allowed = privateTurn.tools!.map((tool) => tool.function?.name)
    expect(allowed).toContain('get_project_summary')
    for (const tool of ['read_transcript', 'preview_frame', 'load_skill_evidences', 'evaluate_style_fidelity']) {
      expect(allowed).not.toContain(tool)
    }
    await button(page, 'AI 设置').click()
    await page.getByText('查看与清除本地 AI 记忆', { exact: true }).click()
    const filter = page.getByLabel('按工程筛选记忆')
    const memories = page.getByRole('list', { name: '本地 AI 记忆' })
    await expect(memories).toContainText('用户部分接受了提案')
    await expect(memories).not.toContainText(correction)
    const projectOption = await filter.inputValue()
    expect(projectOption).toMatch(/^project:/)
    await filter.selectOption('creator')
    await expect(memories).toContainText(correction)
    await expect(memories).not.toContainText(original)
    await expect(memories).not.toContainText('用户部分接受了提案')
    await button(page, '固定记忆').click()
    await expect(memories).toContainText('已固定')
    await button(page, '修改记忆').click()
    const edited = correction.replace('48号', '42号')
    await page.getByLabel('记忆内容').fill(edited)
    await button(page, '保存记忆').click()
    await expect(memories).toContainText(edited)
    await filter.selectOption(projectOption)
    await expect(memories).toContainText('用户部分接受了提案')
    await expect(memories).not.toContainText(edited)
    await filter.selectOption('creator')
    await expect(memories).toContainText(edited)
    await button(page, '取消固定').click()
    await expect(button(page, '固定记忆')).toBeVisible()
    await button(page, '删除记忆').click()
    await button(page, '确认删除这条记忆').click()
    await expect(page.getByRole('dialog')).toContainText('长期偏好共 0 条有效记忆')
    await filter.selectOption(projectOption)
    await expect(memories).toContainText('用户部分接受了提案')
    await button(page, '清除全部本地记忆').click()
    await button(page, '确认清除全部本地记忆').click()
    await expect(page.getByRole('dialog')).toContainText('全部工程共 0 条有效记忆')
    await expect(readFile(join(profile, 'lumiacut', 'memory', 'creator.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await app.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
