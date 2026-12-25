import { expect, test } from '@playwright/test'
import { join } from 'node:path'
import { button, fixtures, launch } from './helpers'

test('drop local files, reuse mixed picture lane, detach a clip onto a new lane and undo', async ({}, info) => {
  const dir = info.outputPath('files')
  const [video, image, audio] = await fixtures(dir, 2, 720)
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    const target = page.locator('.track-space.below')
    const rect = await target.boundingBox()
    if (!rect) throw Error('找不到空白拖放区')
    const client = await page.context().newCDPSession(page)
    const data = { items: [], files: [video, image, audio], dragOperationsMask: 1 }
    const point = { x: rect.x + 117, y: rect.y + 10, data }
    await client.send('Input.dispatchDragEvent', { type: 'dragEnter', ...point })
    await client.send('Input.dispatchDragEvent', { type: 'dragOver', ...point })
    await expect(page.locator('.drop-guide')).toBeVisible()
    await client.send('Input.dispatchDragEvent', { type: 'drop', ...point })
    await expect(page.locator('.clip')).toHaveCount(3, { timeout: 15000 })
    await expect(page.locator('.lane.video')).toHaveCount(1)
    await expect(page.locator('.lane.video .clip.image')).toHaveCSS('left', '168px')
    await expect(page.locator('.lane.audio .clip')).toHaveCSS('left', '0px')
    await button(page, '撤销 Ctrl+Z').click()
    await expect(page.locator('.clip')).toHaveCount(0)
    await expect(page.locator('.asset')).toHaveCount(0)
    await button(page, '重做 Ctrl+Y').click()
    await page.locator('.clip.image').click()
    const clip = await page.locator('.clip.image').boundingBox()
    const area = await page.locator('.track-space.above').boundingBox()
    if (!clip || !area) throw Error('找不到拖动目标')
    await page.mouse.move(clip.x + 35, clip.y + 20)
    await page.mouse.down()
    await page.mouse.move(clip.x + 35 - 84, area.y + 12, { steps: 12 })
    await expect(page.locator('.drop-guide.new-track')).toBeVisible()
    await page.mouse.up()
    await expect(page.locator('.lane.video')).toHaveCount(2)
    await expect(page.locator('.lane.video').first().locator('.clip.image')).toHaveCSS('left', '84px')
    await button(page, '撤销 Ctrl+Z').click()
    await expect(page.locator('.lane.video')).toHaveCount(1)
    const main = page.locator('.lane.video .track')
    await button(page, '添加 画面.png').dragTo(main, { targetPosition: { x: 589, y: 24 } })
    await expect(page.locator('.lane.video .clip.image')).toHaveCount(2)
    await expect(page.locator('.lane.video')).toHaveCount(1)
    await expect(page.locator('.lane.video .clip.image').last()).toHaveCSS('left', '588px')
  } finally {
    await app.close()
  }
})
