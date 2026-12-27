import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { button, launch, media, selectOutput, verifyExport } from './helpers'

function yellowPixels(file: string, at: number) {
  const pixels = execFileSync(resolve('vendor/bin/ffmpeg.exe'), [
    '-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=640:360',
    '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], { windowsHide: true })
  let count = 0
  for (let i = 0; i < pixels.length; i += 3) {
    if (pixels[i] > 190 && pixels[i + 1] > 170 && pixels[i + 2] < 80) count++
  }
  return count
}

test('imported subtitles share editable bubbles and keep timed words in static and animated exports', async ({}, info) => {
  const dir = info.outputPath('captions')
  const { app, page } = await launch(dir)
  try {
    const file = join(dir, '台词.srt')
    await writeFile(file, '1\n00:00:00,000 --> 00:00:03,000\n旧台词\n\n2\n00:00:03,000 --> 00:00:04,000\n下一句\n')
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, file)
    await button(page, '项目设置').click()
    await page.getByLabel('画布比例与分辨率').selectOption('16:9-720')
    await page.getByLabel('帧率').selectOption('24')
    await button(page, '保存设置').click()
    await button(page, '添加文字').click()
    await button(page, '逐字稿').click()
    await button(page, '导入 SRT/LRC').click()
    await expect(page.locator('.clip.text')).toHaveCount(3)
    await button(page, '特效与贴纸').click()
    await button(page, '气泡').click()
    await expect(page.locator('.sub-card-main canvas')).toHaveCount(18)
    await button(page, '霓虹弹窗').hover()
    await button(page, '将霓虹弹窗应用到全部字幕').click()
    await expect(page.getByLabel('气泡样式')).toHaveValue('')
    await page.locator('.clip.text').filter({ hasText: '旧台词' }).click()
    await expect(page.getByLabel('气泡样式')).toHaveValue('neon')
    await page.getByLabel('气泡尾巴').selectOption('right')
    await page.getByLabel('卡拉 OK 逐字高亮').check()
    const text = page.getByLabel('文字内容')
    await text.fill('夜色亮起\n马上出发')
    await text.blur()
    await page.getByLabel('高亮关键词').fill('亮起，下一句')
    await page.getByLabel('高亮关键词').press('Enter')
    await page.getByLabel('文字渐变').check()
    await page.getByLabel('字间距', { exact: true }).fill('3')
    await page.getByLabel('行高', { exact: true }).fill('130')
    await button(page, '应用样式到全部字幕').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const clips = await page.evaluate(async () => (await window.lumia.open()).project.tracks.overlay.flatMap((lane) => lane.clips))
    expect(clips.filter((clip) => clip.kind === 'text' && clip.bubble?.template === 'neon' && clip.bubble.tail === 'right')).toHaveLength(2)
    expect(clips.find((clip) => clip.kind === 'text' && clip.text === '下一句')).toMatchObject({
      keywords: { terms: ['亮起', '下一句'] }, gradientColor: '#ff8a42', letterSpacing: 3, lineHeight: 1.3,
    })
    const subtitle = clips.find((clip) => clip.kind === 'text' && clip.karaoke?.enabled)
    expect(subtitle?.kind === 'text' && subtitle.karaoke?.words.map((word) => word.text).join('')).toBe('夜色亮起\n马上出发')
    await page.locator('.ruler-hit').click({ position: { x: 160, y: 10 } })
    await page.mouse.move(10, 10)
    await page.screenshot({ path: info.outputPath('bubbles.png') })
    const png = join(dir, '字幕.png')
    await selectOutput(app, png)
    await button(page, '透明 PNG').click()
    await verifyExport(page)
    const values = media(['-i', png, '-vf', 'alphaextract,signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'])
    expect(values).toContain('YMIN=0')
    expect(values).toContain('YMAX=255')
    const video = join(dir, '字幕.mp4')
    await selectOutput(app, video)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    expect(yellowPixels(video, 2.65)).toBeGreaterThan(yellowPixels(video, 0.55) + 220)
    await page.getByLabel('文字动效').selectOption('pop')
    await expect(page.locator('hyperframes-player')).toHaveJSProperty('ready', true, { timeout: 18000 })
    const mov = join(dir, '字幕.mov')
    await selectOutput(app, mov)
    await button(page, '透明 MOV').click()
    await verifyExport(page)
    expect(yellowPixels(mov, 2.65)).toBeGreaterThan(yellowPixels(mov, 0.55) + 220)
  } finally {
    await app.close()
  }
})

test('image queue survives panel changes, retries only failures and stops on scene changes', async ({}, info) => {
  const dir = info.outputPath('image-queue')
  const { app, page } = await launch(dir)
  const file = join(dir, 'batch.png')
  const requests: string[] = []
  let rejectSecond = true
  let release!: () => void
  const hold = new Promise<void>((resolve) => { release = resolve })
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url !== '/v1/images/generations') {
      return res.end(JSON.stringify({ data: [{ id: 'test/banana', kind: 'image' }] }))
    }
    let body = ''
    for await (const chunk of req) body += chunk.toString()
    const { prompt } = JSON.parse(body)
    requests.push(prompt)
    if (prompt === '第二张' && rejectSecond) return res.writeHead(400).end()
    if (prompt === '第三张') await hold
    res.end(JSON.stringify({ data: [{ b64_json: await readFile(file, 'base64') }] }))
  })
  try {
    media(['-y', '-f', 'lavfi', '-i', 'color=0x33dd99@0.8:s=240x160,format=rgba', '-frames:v', '1', file])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing port')
    await page.evaluate(async (port) => {
      const { settings } = await window.lumia.aiStatus(false)
      await window.lumia.preferences({
        ...settings, imageProvider: 'magpie', imageEndpoint: 'http://127.0.0.1:' + port, imageModel: 'test/banana',
      })
    }, address.port)
    await page.reload()
    const elements = button(page, '特效与贴纸')
    const batch = page.getByLabel('批量模式（每行一张）')
    const prompt = page.getByLabel('特效绘图提示词')
    const draw = button(page, '批量 AI 绘制贴纸')
    await elements.click()
    await page.getByLabel('生成结果去向').selectOption('library')
    await batch.check()
    await prompt.fill('第一张\n第二张')
    await draw.click()
    await button(page, '素材与抓片').click()
    await expect(page.locator('.asset.image')).toHaveCount(1, { timeout: 15000 })
    await elements.click()
    await expect(page.locator('.image-task-item .failed')).toHaveCount(1)
    expect(requests).toEqual(['第一张', '第二张'])
    await button(page, '清理已完成').click()
    await expect(page.locator('.image-task-item')).toHaveCount(1)
    rejectSecond = false
    await button(page, '重试失败项 (1)').click()
    await expect(page.locator('.image-task-item .succeeded')).toHaveCount(1, { timeout: 15000 })
    expect(requests).toEqual(['第一张', '第二张', '第二张'])
    await button(page, '清理已完成').click()
    await batch.check()
    await page.getByLabel('生成结果去向').selectOption('timeline')
    await prompt.fill('第三张\n第四张')
    await draw.click()
    await expect.poll(() => requests.at(-1)).toBe('第三张')
    const scene = page.getByLabel('场景', { exact: true })
    const original = await scene.inputValue()
    await scene.selectOption('new')
    await expect(scene).not.toHaveValue(original)
    release()
    await expect(draw).toBeEnabled({ timeout: 15000 })
    await expect(page.locator('.image-task-item')).toHaveCount(0)
    await expect(page.locator('.clip')).toHaveCount(0)
    await scene.selectOption(original)
    await expect(page.locator('.image-task-item .failed')).toHaveCount(1)
    expect(requests).toEqual(['第一张', '第二张', '第二张', '第三张'])
  } finally {
    release()
    server.close()
    await app.close()
  }
})

test('Magpie creates a reusable bubble image behind the editable text without sending it', async ({}, info) => {
  const dir = info.outputPath('image')
  const { app, page } = await launch(dir)
  const file = join(dir, '气泡.png')
  const model = 'example/nano-banana'
  let request: Record<string, string> | undefined
  let available = false
  let draws = 0
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/v1/images/generations') {
      draws++
      let body = ''
      for await (const chunk of req) body += chunk.toString()
      request = JSON.parse(body)
      res.end(JSON.stringify({ data: [{ b64_json: await readFile(file, 'base64') }] }))
    } else if (req.url === '/v1/models?kind=image') {
      if (!available) {
        res.writeHead(503).end()
        return
      }
      res.end(JSON.stringify({ data: [{ id: model, kind: 'image' }] }))
    } else res.end(JSON.stringify({ data: [{ id: 'example/chat' }] }))
  })
  try {
    media(['-y', '-f', 'lavfi', '-i', 'color=0x33dd99@0.8:s=240x160,format=rgba', '-frames:v', '1', file])
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing port')
    await page.evaluate(async (port) => {
      const { settings } = await window.lumia.aiStatus(false)
      await window.lumia.preferences({ ...settings, imageProvider: 'magpie', imageEndpoint: 'http://127.0.0.1:' + port })
    }, address.port)
    await page.reload()
    await button(page, '添加文字').click()
    await button(page, '特效与贴纸').click()
    const refresh = button(page, '刷新绘图模型')
    const picker = page.getByLabel('选择 Magpie 生图模型')
    await expect(page.getByText('获取绘图模型失败（HTTP 503）')).toBeVisible()
    await page.getByLabel('特效绘图提示词').fill('绿色信封')
    available = true
    await refresh.click()
    await picker.selectOption(model)
    available = false
    await refresh.click()
    await expect(page.getByText('获取绘图模型失败（HTTP 503）')).toBeVisible()
    await expect(page.getByLabel('生图模型名')).toHaveValue(model)
    available = true
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(picker).toHaveValue(model)
    await expect(page.getByLabel('特效绘图提示词')).toHaveValue('绿色信封')
    expect(draws).toBe(0)
    await button(page, '绘制并套用气泡').click()
    await expect(page.getByLabel('气泡样式')).toHaveValue(/^image:/, { timeout: 15000 })
    expect(request).toMatchObject({ model, background: 'transparent', output_format: 'png' })
    expect(draws).toBe(1)
    expect(request?.prompt).toContain('绿色信封')
    expect(request?.prompt).not.toContain('输入文字')
    await expect(page.locator('.clip')).toHaveCount(1)
    await page.getByLabel('文字内容').fill('改词')
    await page.getByLabel('文字内容').blur()
    await button(page, '我的样式').click()
    await page.getByLabel('样式名称').fill('绿信封')
    await button(page, '保存样式').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    await page.reload()
    await page.locator('.clip.text').click()
    await page.getByLabel('气泡样式').selectOption('comic')
    await button(page, '特效与贴纸').click()
    await button(page, '我的样式').click()
    await button(page, '绿信封').click()
    await expect(page.getByLabel('气泡样式')).toHaveValue(/^image:/)
    await expect(page.getByLabel('文字内容')).toHaveValue('改词')
    await button(page, '删除样式绿信封').click()
    await expect(button(page, '绿信封')).toHaveCount(0)
    const layer = join(dir, 'result.png')
    await selectOutput(app, layer)
    await button(page, '透明 PNG').click()
    await verifyExport(page)
    const alpha = media(['-i', layer, '-vf', 'alphaextract,signalstats,metadata=print:file=-', '-frames:v', '1', '-f', 'null', '-'])
    expect(Number(alpha.match(/YAVG=([0-9.]+)/)?.[1])).toBeGreaterThan(5)
    await button(page, '素材与抓片').click()
    await page.locator('.asset.image').hover()
    await page.getByRole('button', { name: /^移除 特效贴纸/ }).click()
    await expect(page.getByLabel('气泡样式')).toHaveValue('')
    await page.keyboard.press('Control+z')
    await expect(page.getByLabel('气泡样式')).toHaveValue(/^image:/)
    await expect(page.getByLabel('文字内容')).toHaveValue('改词')
  } finally {
    await app.close()
    server.close()
  }
})
