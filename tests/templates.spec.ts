import { expect, test } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { button, launch, loadAssets, media } from './helpers'

function makeColorVideo(dir: string, name: string, color: string) {
  const file = join(dir, name)
  media([
    '-y',
    '-f', 'lavfi', '-i', `color=${color}:s=640x360:r=24:d=3`,
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=3',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    file,
  ])
  return file
}

test('template engineering and batch production create independent editable scenes with replaced media and copy', async ({}, info) => {
  const dir = info.outputPath('templates')
  await mkdir(dir, { recursive: true })
  const v1 = makeColorVideo(dir, 'base-a.mp4', 'red')
  const v2 = makeColorVideo(dir, 'alt-b.mp4', 'green')
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [v1, v2])
    await button(page, '添加 base-a.mp4').click()
    await button(page, '添加 alt-b.mp4').click()
    await page.keyboard.press('Home')
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('原始标题')
    await page.getByLabel('文字内容').blur()

    // 1. Save current scene as reusable template
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '模板工程' }).click()
    await page.getByLabel('新模板名称').fill('口播标准模板')
    await button(page, '保存当前场景为模板').click()
    await expect(page.locator('.prod-card')).toContainText('口播标准模板')

    // Apply template with replaced video & copy
    await page.getByLabel('模板目标场景名').fill('模板实例场景')
    await page.getByLabel('替换占位素材 base-a.mp4').selectOption({ label: 'alt-b.mp4' })
    await page.getByLabel('模板文字变量 1').fill('模板替换文案')
    await button(page, '套用模板并新建场景').click()
    await expect(page.locator('.modal')).toBeHidden()

    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const afterApply = await page.evaluate(async () => (await window.lumia.open()).project)
    expect(afterApply.sceneName).toBe('模板实例场景')
    const textClip = afterApply.tracks.overlay.flatMap((l) => l.clips).find((c) => c.kind === 'text')
    expect(textClip && textClip.kind === 'text' ? textClip.text : '').toBe('模板替换文案')

    // 2. Batch production using saved template + bulk copy paste -> generates independent scenes
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '批量成片' }).click()
    await page.getByLabel('批量成片模板').selectOption({ label: '模板：口播标准模板' })
    await page.getByLabel('批量文案列表').fill('第一条爆款标题\n第二条爆款标题\n第三条爆款标题')
    await button(page, '按行填充方案').click()
    await expect(page.locator('.batch-row')).toHaveCount(3)
    for (const index of [1, 2, 3]) {
      const row = page.locator('.batch-row').nth(index - 1)
      const names = await row.locator('select option:checked').allTextContents()
      expect(names.sort()).toEqual(['alt-b.mp4', 'base-a.mp4'])
    }
    await page.getByRole('button', { name: /批量生成 3 个场景/ }).click()
    await expect(page.locator('.toast')).toContainText('已批量生成 3 个独立可编辑场景')
    await page.getByRole('button', { name: /全部加入导出队列/ }).click()
    await expect(page.locator('.queue-item')).toHaveCount(3)
    await expect(page.locator('.queue-item strong')).toHaveText([
      '成片 1 · 第一条爆款标题', '成片 2 · 第二条爆款标题', '成片 3 · 第三条爆款标题',
    ])

    // Verify scenes added to project
    await button(page, '关闭').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const afterBatch = await page.evaluate(async () => (await window.lumia.open()).project)
    // Original + 1 template instance + 3 batch scenes = 5 total scenes (1 active + 4 otherScenes)
    expect(afterBatch.otherScenes).toHaveLength(4)
    for (const scene of afterBatch.otherScenes.slice(1)) {
      const ids = scene.tracks.main.clips.map((c) => 'assetId' in c && c.assetId)
      expect(new Set(ids).size).toBe(2)
      const title = scene.tracks.overlay.flatMap((lane) => lane.clips).find((c) => c.kind === 'text')
      expect(title?.text).toBe(scene.name.split(' · ')[1])
    }
  } finally {
    await app.close()
  }
})
