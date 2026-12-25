import {test,expect} from '@playwright/test'
import {mkdir,symlink} from 'node:fs/promises'
import {join} from 'node:path'
import {launch,button,fixtures,loadAssets,selectOutput,verifyExport,media} from './helpers'

test('opaque HyperFrames title, region, transparent render and timed export',async ({},info)=>{
  const dir=info.outputPath('fx')
  const {app,page}=await launch(dir)
  try{
    await button(page,'特效与贴纸').click()
    await button(page,'弹出花字').click()
    const player=page.locator('hyperframes-player')
    await expect(player).toBeAttached()
    await expect(player.locator('iframe')).toHaveAttribute('sandbox',/allow-scripts/)
    expect(await player.locator('iframe').getAttribute('sandbox')).not.toContain('allow-same-origin')
    await page.locator('.ruler-hit').click({position:{x:84,y:12}})
    await expect(player).toHaveJSProperty('ready',true,{timeout:15000})
    const iframe=page.frames().find(frame=>frame.url().startsWith('lumia://fx/'))
    expect(iframe).toBeDefined()
    const isolation=await iframe!.evaluate(async()=>{
      const denied=async(url:string)=>fetch(url).then(()=>false,()=>true)
      let isolated=false
      try {void window.parent.document}catch{isolated=true}
      return {isolated,node:typeof window.require,bridge:typeof window.lumia,local:await denied('lumia://font/default'),network:await denied('https://example.invalid/')}
    })
    expect(isolation).toEqual({isolated:true,node:'undefined',bridge:'undefined',local:true,network:true})
    await player.evaluate(el=>{(el as HTMLElement & {__kept?:boolean}).__kept=true})
    await button(page,'属性').click()
    await page.getByLabel('缩放',{exact:true}).fill('120')
    expect(await player.evaluate(el=>(el as HTMLElement & {__kept?:boolean}).__kept)).toBe(true)
    await page.getByLabel('缩放',{exact:true}).fill('100')
    const preview=info.outputPath('fx.png')
    await page.locator('.screen').screenshot({path:preview})
    await button(page,'圈选给 AI').click()
    const frame=await page.locator('.screen').boundingBox()
    if(!frame)throw Error('无预览区')
    await page.mouse.move(frame.x+frame.width*.3,frame.y+frame.height*.3)
    await page.mouse.down()
    await page.mouse.move(frame.x+frame.width*.7,frame.y+frame.height*.7,{steps:5})
    await page.mouse.up()
    await expect(page.getByAltText('圈选截图')).toBeVisible()
    const file=join(dir,'fx.mp4')
    await selectOutput(app,file)
    await button(page,'Export').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率',{exact:false}).selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page,'开始导出').click()
    await verifyExport(page)
    const hash=(time:string)=>media(['-ss',time,'-i',file,'-vf','crop=500:140','-frames:v','1','-an','-f','hash','-'])
    expect(hash('0')).not.toBe(hash('1'))
    const brightness=(path:string,at:string)=>Number(media(['-ss',at,'-i',path,'-vf','crop=100:80:4:4,format=yuv420p,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-','-frames:v','1','-f','null','-']).match(/YAVG=([0-9.]+)/)?.[1])
    expect(brightness(file,'1')).toBeLessThan(25)
    expect(brightness(preview,'0')).toBeLessThan(25)
  }finally{await app.close()}
})
test('BiRefNet returns a transparent PNG from a local frame',async ({},info)=>{
  test.skip(!process.env.LUMIA_MODELS,'Set LUMIA_MODELS to enable model tests')
  const dir=info.outputPath('images')
  const profile=join(dir,'profile')
  await mkdir(join(profile,'lumiacut'),{recursive:true})
  await symlink(join(process.env.APPDATA!,'LumiaCut/lumiacut/models'),join(profile,'lumiacut/models'),'junction')
  const [video]=await fixtures(dir,2,720)
  const {app,page}=await launch(profile)
  try{
    await loadAssets(app,page,[video])
    await button(page,'添加 测试 片段.mp4').click()
    await button(page,'特效与贴纸').click()
    await button(page,'主体抠图').click()
    await button(page,'素材与抓片').click()
    await expect(page.locator('.asset.image,.toast')).toHaveCount(1,{timeout:40000})
    await expect(page.locator('.asset.image')).toHaveCount(1,{timeout:40000})
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const asset=await page.evaluate(async()=>(await window.lumia.open()).project.assets.find(a=>a.kind==='image'))
    expect(asset).toBeDefined()
    expect(media(['-show_entries','stream=pix_fmt','-of','csv=p=0',asset!.sourcePath],'ffprobe')).toContain('rgba')
    await page.locator('.asset.image').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    expect(await page.evaluate(async()=>window.lumia.errors())).toEqual([])
    const denied=await page.evaluate(async()=>{
      const {project}=await window.lumia.open()
      project.assets[0].sourcePath+='-altered'
      return window.lumia.save(project,true).then(()=>false,()=>true)
    })
    expect(denied).toBe(true)
  }finally{await app.close()}
})
