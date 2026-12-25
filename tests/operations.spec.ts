import { expect, test } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, launch, media, selectOutput, verifyExport } from './helpers'

test('bad import, scene switching, multiselect, trimming and graphical export', async ({}, info) => {
  const dir = info.outputPath('profile')
  const { app, page } = await launch(dir)
  try {
    const bad = join(dir, 'broken.mp4')
    await writeFile(bad, 'invalid')
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, bad)
    await button(page, '导入素材').click()
    await button(page, '本地导入').click()
    await expect(page.locator('.toast')).toContainText('处理失败')
    await expect(page.locator('.asset')).toHaveCount(0)
    await button(page, '关闭通知').click()
    await button(page, '添加图形').click()
    const scaleSlider = page.getByLabel('缩放', { exact: true })
    const sliderBox = await scaleSlider.boundingBox()
    if (!sliderBox) throw Error('找不到缩放滑块')
    await page.mouse.move(sliderBox.x + sliderBox.width * 0.24, sliderBox.y + sliderBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(sliderBox.x + sliderBox.width * 0.6, sliderBox.y + sliderBox.height / 2, {
      steps: 8,
    })
    await page.mouse.up()
    expect(Number(await scaleSlider.inputValue())).toBeGreaterThan(150)
    await button(page, '撤销 Ctrl+Z').click()
    await expect(scaleSlider).toHaveValue('100')
    await page.getByLabel('旋转').fill('45')
    await page.getByLabel('不透明度').fill('70')
    await button(page, '添加文字').click()
    await page.locator('.clip.shape').click({ modifiers: ['Control'] })
    await expect(page.locator('.clip[aria-pressed=true]')).toHaveCount(2)
    await button(page, '复制 Ctrl+D').click()
    await expect(page.locator('.clip')).toHaveCount(4)
    await button(page, '删除 Delete').click()
    await expect(page.locator('.clip')).toHaveCount(2)
    await page.getByLabel('场景', { exact: true }).selectOption('new')
    await expect(page.locator('.clip')).toHaveCount(0)
    await page.getByLabel('场景', { exact: true }).selectOption({ label: '主场景' })
    await expect(page.locator('.clip')).toHaveCount(2)
    await page.locator('.clip.text').click()
    await page.locator('.ruler-hit').click({ position: { x: 84, y: 15 } })
    await button(page, '裁掉左侧').click()
    await expect(page.locator('.clip.text')).toHaveCSS('left', '84px')
    const file = join(dir, 'graphics.mp4')
    await selectOutput(app, file)
    await button(page, 'Export').click()
    await page.getByLabel('硬件加速').uncheck()
    await page.getByLabel('AAC 音频').uncheck()
    await page.getByLabel('分辨率').selectOption('720')
    await button(page, '开始导出').click()
    await verifyExport(page)
    const streams = JSON.parse(media(['-show_streams', '-of', 'json', file], 'ffprobe')).streams
    expect(streams).toHaveLength(1)
    expect(streams[0].nb_frames).toBe('180')
    const frame = (at: string) =>
      media(['-ss', at, '-i', file, '-frames:v', '1', '-vf', 'crop=320:130', '-f', 'hash', '-'])
    expect(frame('0.5')).not.toBe(frame('1.5'))
    await page.getByLabel('项目名').fill('关闭时提交')
  } finally {
    await app.close()
  }
  const restored = await launch(dir)
  try {
    await expect(restored.page.getByLabel('项目名')).toHaveValue('关闭时提交')
  } finally {
    await restored.app.close()
  }
})
