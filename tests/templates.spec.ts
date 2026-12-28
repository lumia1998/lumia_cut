import { expect, test } from '@playwright/test'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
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

test('a truncated template library retains A when saving B and archives the original bytes', async ({}, info) => {
  const dir = info.outputPath('template-recovery')
  const root = join(dir, 'lumiacut')
  const file = join(root, 'templates.json')
  const { app, page } = await launch(dir)
  try {
    await button(page, '添加文字').click()
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '模板工程' }).click()
    await page.getByLabel('新模板名称').fill('模板 A')
    await button(page, '保存当前场景为模板').click()
    await expect(page.locator('.prod-card')).toContainText('模板 A')
    await button(page, '关闭').click()
    const damaged = (await readFile(file, 'utf8')).slice(0, -1)
    await writeFile(file, damaged)
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '模板工程' }).click()
    await expect(page.locator('.prod-card')).toContainText('模板 A')
    expect(await readFile(file, 'utf8')).toBe(damaged)
    await page.getByLabel('新模板名称').fill('模板 B')
    await button(page, '保存当前场景为模板').click()
    await expect(page.locator('.prod-card strong')).toHaveText(['模板 B', '模板 A'])
    const archive = (await readdir(root)).find((name) => name.startsWith('templates-damaged-'))!
    expect(await readFile(join(root, archive), 'utf8')).toBe(damaged)
    const saved = await page.evaluate(() => window.lumia.loadTemplates())
    expect(saved.map((t) => t.template.scene.name)).toEqual(['模板 B', '模板 A'])
  } finally {
    await app.close()
  }
})

test('unreadable disk data blocks legacy migration until retry and partial legacy records remain recoverable', async ({}, info) => {
  const dir = info.outputPath('template-legacy')
  const file = join(dir, 'lumiacut', 'templates.json')
  const key = 'lumiacut.templates.v1'
  const { app, page } = await launch(dir)
  try {
    await button(page, '添加文字').click()
    await page.keyboard.press('Control+s')
    await expect(page.locator('.save')).toContainText('已保存')
    const legacy = await page.evaluate(async (key) => {
      const { project } = await window.lumia.open()
      const scene = { id: project.sceneId, name: '旧版模板', tracks: project.tracks, bookmarks: [] }
      const data = JSON.stringify([{ id: 'old', template: { scene, sources: [] } }, null])
      localStorage.setItem(key, data)
      return data
    }, key)
    await writeFile(file, '{broken')
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '模板工程' }).click()
    await expect(page.locator('.modal [role="alert"]')).toContainText('模板库读取失败')
    await expect(button(page, '保存当前场景为模板')).toBeHidden()
    expect(await readFile(file, 'utf8')).toBe('{broken')
    expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBe(legacy)
    await writeFile(file, '[]')
    await button(page, '重新加载模板库').click()
    await expect(page.locator('.prod-card')).toContainText('旧版模板')
    expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBeNull()
    const preserved = await page.evaluate((key) => {
      const backup = Object.keys(localStorage).find((k) => k.startsWith(key + '.damaged.'))
      return backup && localStorage.getItem(backup)
    }, key)
    expect(preserved).toBe(legacy)
    const saved = await page.evaluate(() => window.lumia.loadTemplates())
    expect(saved.map((t) => t.template.scene.name)).toEqual(['旧版模板'])
  } finally {
    await app.close()
  }
})

test('template engineering and batch production create independent editable scenes with replaced media and copy', async ({}, info) => {
  const dir = info.outputPath('templates')
  await mkdir(dir, { recursive: true })
  const v1 = makeColorVideo(dir, 'base-a.mp4', 'red')
  const v2 = makeColorVideo(dir, 'alt-b.mp4', 'green')
  const { app, page } = await launch(dir)
  try {
    await loadAssets(app, page, [v1, v2])
    await button(page, '添加 base-a.mp4').click()
    await button(page, '创作工作台').click()
    await page.getByRole('tab', { name: '批量成片' }).click()
    await page.getByLabel('批量场景名称').fill('横版\n方版')
    await button(page, '按行填充方案').click()
    await expect(page.getByLabel('批量方案 2 名称')).toHaveValue('成片 2 · 方版')
    await expect(page.locator('.batch-row select option:checked')).toHaveText(['base-a.mp4', 'alt-b.mp4'])
    await button(page, '关闭').click()
    await button(page, '添加 alt-b.mp4').click()
    await page.keyboard.press('Home')
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('原始标题')
    await page.getByLabel('文字内容').blur()
    await button(page, '添加文字').click()
    await page.getByLabel('文字内容').fill('原始副标题')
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
    await page.getByRole('tab', { name: '批量成片' }).click()
    await page.getByRole('tab', { name: '模板工程' }).click()
    await expect(page.getByLabel('模板目标场景名')).toHaveValue('模板实例场景')
    await expect(page.getByLabel('模板文字变量 1')).toHaveValue('模板替换文案')
    await expect(page.getByLabel('替换占位素材 base-a.mp4').locator('option:checked')).toHaveText('alt-b.mp4')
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
    await page.getByLabel('批量文案列表').fill('第一条爆款标题\t副标题甲\n第二条爆款标题\n第三条爆款标题\t')
    await button(page, '按行填充方案').click()
    await page.getByLabel('批量文案列表').fill('下一批待处理文案')
    await page.getByRole('tab', { name: '数字人与口型' }).click()
    await page.getByRole('tab', { name: '批量成片' }).click()
    await expect(page.getByLabel('批量文案列表')).toHaveValue('下一批待处理文案')
    await expect(page.getByLabel('批量成片模板').locator('option:checked')).toHaveText('模板：口播标准模板')
    await expect(page.locator('.batch-row')).toHaveCount(3)
    await expect(page.getByLabel('方案 1 文案 2')).toHaveValue('副标题甲')
    await expect(page.getByLabel('方案 2 文案 2')).toHaveValue('原始副标题')
    await expect(page.getByLabel('方案 3 文案 2')).toHaveValue('')
    for (const index of [1, 2, 3]) {
      const row = page.locator('.batch-row').nth(index - 1)
      const names = await row.locator('select option:checked').allTextContents()
      expect(names.sort()).toEqual(['alt-b.mp4', 'base-a.mp4'])
    }
    await page.getByRole('button', { name: /批量生成 3 个场景/ }).click()
    await expect(page.locator('.toast')).toContainText('已批量生成 3 个独立可编辑场景')
    await page.getByRole('tab', { name: '模板工程' }).click()
    await button(page, '删除模板 口播标准模板').click()
    await expect(page.locator('.prod-card')).toHaveCount(0)
    await page.getByRole('tab', { name: '批量成片' }).click()
    await expect(page.getByLabel('批量成片模板').locator('option:checked')).toContainText('已移除模板的草稿')
    await expect(page.getByLabel('方案 1 文案 2')).toHaveValue('副标题甲')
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
    for (const [index, scene] of afterBatch.otherScenes.slice(1).entries()) {
      const ids = scene.tracks.main.clips.map((c) => 'assetId' in c && c.assetId)
      expect(new Set(ids).size).toBe(2)
      const [title, subtitle] = scene.tracks.overlay.flatMap((lane) => lane.clips).filter((c) => c.kind === 'text')
      expect(title?.text).toBe(scene.name.split(' · ')[1])
      expect(subtitle.text).toBe(['副标题甲', '原始副标题', ''][index])
    }
  } finally {
    await app.close()
  }
})
