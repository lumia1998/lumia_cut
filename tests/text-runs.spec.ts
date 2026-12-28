import { expect, test, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { button, launch, selectOutput, verifyExport } from './helpers'

async function selectText(input: Locator, from: number, to: number) {
  await input.focus()
  await input.evaluate((el: HTMLTextAreaElement, range) => {
    el.setSelectionRange(range.from, range.to)
    document.dispatchEvent(new Event('selectionchange'))
  }, { from, to })
}

async function savedText(page: Page) {
  await page.keyboard.press('Control+s')
  await expect(page.locator('.save')).toContainText('已保存')
  return page.evaluate(async () => {
    const { project } = await window.lumia.open()
    return project.tracks.overlay.flatMap((lane) => lane.clips).filter((clip) => clip.kind === 'text')
  })
}

// Compare the same 720p frame in the preview and in the decoded video. Allow
// for color subsampling at glyph edges and exclude transparent PNG pixels.
function redBounds(source: string | Buffer) {
  const input = typeof source === 'string' ? ['-ss', '1', '-i', source] : ['-i', 'pipe:0']
  const pixels = execFileSync(resolve('vendor/bin/ffmpeg.exe'), [
    '-v', 'error', ...input, '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ], { input: Buffer.isBuffer(source) ? source : undefined, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  expect(pixels.length).toBe(1280 * 720 * 4)
  let left = 1280, right = 0, top = 720, bottom = 0
  let red = 0, white = 0
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 180 || pixels[i] < 180) continue
    if (pixels[i + 1] >= 180 && pixels[i + 2] >= 180) white++
    if (pixels[i + 1] > 65 || pixels[i + 2] > 65) continue
    red++
    const x = (i / 4) % 1280
    const y = Math.floor(i / 4 / 1280)
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  expect(red).toBeGreaterThan(500)
  expect(white).toBeGreaterThan(250)
  expect(bottom - top).toBeGreaterThan(55)
  return [left, top, right, bottom]
}

test('selected title characters keep their typography in the saved project, preview, MP4 and motion player', async ({}, info) => {
  const dir = info.outputPath('title')
  const { app, page } = await launch(dir)
  try {
    await button(page, '项目设置').click()
    await page.getByLabel('画布比例与分辨率').selectOption('16:9-720')
    await page.getByLabel('帧率').selectOption('24')
    await button(page, '保存设置').click()
    await button(page, '添加文字').click()
    const text = page.getByLabel('文字内容')
    await text.fill('甲ABC乙')
    await text.blur()
    await selectText(text, 2, 4)
    await expect(page.getByText('选中「BC」', { exact: true })).toBeVisible()
    await page.getByLabel('开源商用字体').selectOption('Noto Serif CJK SC')
    await page.getByLabel('字号', { exact: true }).fill('144')
    await button(page, '加粗').click()
    await page.getByLabel('自定义文字颜色').fill('#ff0000')
    await button(page, '取消选区').click()
    await expect(page.getByLabel('字号', { exact: true })).toHaveValue('80')
    const [title] = await savedText(page)
    expect(title).toMatchObject({
      text: '甲ABC乙', fontSize: 80, bold: true, color: 'white',
      textRuns: [{ from: 2, to: 4, fontFamily: 'Noto Serif CJK SC', fontSize: 144, bold: false, hexColor: '#ff0000' }],
    })
    const png = await page.locator('.plane.current .layer-source canvas').evaluate((el: HTMLCanvasElement) =>
      el.toDataURL().split(',')[1])
    const preview = redBounds(Buffer.from(png, 'base64'))
    const video = join(dir, '局部文字.mp4')
    await selectOutput(app, video)
    await button(page, '导出').click()
    await page.getByLabel('分辨率').selectOption('720')
    await page.getByLabel('帧率').selectOption('24')
    await page.getByLabel('硬件加速').uncheck()
    await button(page, '开始导出').click()
    await verifyExport(page)
    redBounds(video).forEach((edge, i) => expect(Math.abs(edge - preview[i])).toBeLessThanOrEqual(5))

    await page.getByLabel('文字动效').selectOption('pop')
    const player = page.locator('hyperframes-player')
    await expect(player).toHaveJSProperty('ready', true, { timeout: 18000 })
    const src = await player.getAttribute('src')
    await selectText(text, 2, 4)
    await button(page, '清除选区样式').click()
    await expect.poll(() => player.getAttribute('src'), { timeout: 18000 }).not.toBe(src)
    await expect(player).toHaveJSProperty('ready', true, { timeout: 18000 })
    expect((await savedText(page))[0].textRuns).toBeUndefined()
  } finally {
    await app.close()
  }
})

test('moving a repeated character commits its style position once even if the text is unchanged', async ({}, info) => {
  const { app, page } = await launch(info.outputPath('repeated'))
  try {
    await button(page, '添加文字').click()
    const text = page.getByLabel('文字内容')
    await text.fill('哈哈')
    await text.blur()
    await selectText(text, 0, 1)
    await button(page, '加粗').click()
    await button(page, '取消选区').click()
    const initial = [{ from: 0, to: 1, bold: false }]
    expect((await savedText(page))[0].textRuns).toEqual(initial)

    await text.press('Home')
    await page.keyboard.insertText('哈')
    await expect(text).toHaveValue('哈哈哈')
    await text.press('End')
    await text.press('Backspace')
    await text.blur()
    expect((await savedText(page))[0]).toMatchObject({ text: '哈哈', textRuns: [{ from: 1, to: 2, bold: false }] })

    // Typing and deleting the same suffix should leave no empty undo step.
    await text.press('End')
    await page.keyboard.insertText('哈')
    await text.press('Backspace')
    await text.blur()
    await button(page, '撤销 Ctrl+Z').click()
    expect((await savedText(page))[0].textRuns).toEqual(initial)
  } finally {
    await app.close()
  }
})

test('an inline Unicode selection stays local to one timed subtitle after editing and batch styling', async ({}, info) => {
  const dir = info.outputPath('subtitles')
  const { app, page } = await launch(dir)
  try {
    const file = join(dir, '两行.srt')
    await writeFile(file, '1\n00:00:00,000 --> 00:00:03,000\n甲👩🏽‍💻乙\n\n2\n00:00:03,000 --> 00:00:05,000\n下一句\n')
    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
    }, file)
    await button(page, '逐字稿').click()
    await button(page, '导入 SRT/LRC').click()
    await expect(page.locator('.clip.text')).toHaveCount(2)
    await page.locator('.clip.text').filter({ hasText: '甲' }).click()
    await page.getByLabel('卡拉 OK 逐字高亮').check()
    await page.locator('.plane.current .layer-target').dblclick()
    const inline = page.getByLabel('画布内编辑文字')
    await selectText(inline, 3, 5)
    await expect(page.getByText('选中「👩🏽‍💻」', { exact: true })).toBeVisible()
    await button(page, '蓝色').click()
    await expect(inline).toHaveCount(0)
    await expect(button(page, '清除选区样式')).toBeVisible()
    const text = page.getByLabel('文字内容')
    await text.fill('新甲👩🏽‍💻乙')
    await text.blur()
    await button(page, '应用样式到全部字幕').click()
    const [first, second] = await savedText(page)
    expect(first.textRuns).toEqual([{ from: 2, to: 9, hexColor: expect.stringMatching(/^#[0-9a-f]{6}$/i) }])
    expect(first.karaoke?.words.map((w) => w.text)).toEqual(['新', '甲', '👩🏽‍💻', '乙'])
    expect(second.text).toBe('下一句')
    expect(second.textRuns).toBeUndefined()
    await text.fill('短')
    await text.blur()
    await expect(button(page, '清除局部样式')).toHaveCount(0)
    expect((await savedText(page))[0].textRuns).toBeUndefined()
  } finally {
    await app.close()
  }
})
