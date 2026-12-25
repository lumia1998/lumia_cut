import { test, expect } from '@playwright/test'
import { mkdir, unlink, symlink, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { button, launch, media, fixtures, loadAssets, selectOutput } from './helpers'

test('skill creation, local clip, note, filter, mount, ZIP and re-import without source', async ({}, info) => {
  const dir = info.outputPath('skills')
  const [movie] = await fixtures(dir, 8, 720)
  const profile = join(dir, 'profile')
  if (process.env.LUMIA_MODELS) {
    await mkdir(join(profile, 'lumiacut'), { recursive: true })
    await symlink(
      join(process.env.APPDATA!, 'LumiaCut/lumiacut/models'),
      join(profile, 'lumiacut/models'),
      'junction',
    )
  }
  const { app, page } = await launch(profile)
  try {
    await button(page, '风格技能坊').click()
    await page.getByLabel('技能名称').fill('日常切片')
    await button(page, '新建').click()
    await expect(page.getByLabel('技能总纲')).toHaveValue('# 日常切片')
    await page.getByLabel('技能总纲').fill('# 日常切片 严格保留反应镜头')
    await button(page, '保存').click()
    await expect(button(page, '保存')).toBeDisabled()
    await expect(page.locator('.studio-task')).toHaveCount(0)
    await app.evaluate(({ dialog }, video) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [video] })
    }, movie)
    await button(page, '本地视频').click()
    await expect(page.locator('.studio-task')).toHaveCount(0, { timeout: 20000 })
    await page.screenshot({ path: info.outputPath('reference.png') })
    await expect(page.locator('.problem')).toHaveCount(0)
    await expect(page.locator('.ref-player video')).toHaveJSProperty('readyState', 4)
    await page.getByLabel('起点（秒）').fill('1')
    await page.getByLabel('时长').selectOption('600000')
    await page.getByLabel('片段名称').fill('反应镜头')
    await button(page, '保存为凭证').click()
    await expect(page.locator('.evidence-card')).toHaveCount(1, { timeout: 20000 })
    if (await button(page, '取消任务').isVisible()) await button(page, '取消任务').click()
    await expect(button(page, '保存凭证')).toBeEnabled({ timeout: 30000 })
    await page.getByLabel('凭证标签').fill('反应，停顿')
    await page.getByLabel('凭证备注').fill('保留片尾半秒')
    await button(page, '保存凭证').click()
    await expect(page.getByLabel('技能总纲')).toHaveValue('# 日常切片 严格保留反应镜头')
    await page.getByLabel('搜索凭证').fill('保留片尾')
    await expect(page.locator('.evidence-card')).toHaveCount(1)
    await page.getByLabel('搜索凭证').fill('查无此项')
    await expect(page.locator('.evidence-card')).toHaveCount(0)
    await page.getByLabel('搜索凭证').fill('')
    await page.locator('.evidence-card').hover()
    await expect
      .poll(() => page.locator('.evidence-card video').evaluate((v) => (v as HTMLVideoElement).currentTime))
      .toBeGreaterThan(0.1)
    await button(page, '挂载到剪辑台').click()
    await expect(page.locator('.topbar .skill')).toContainText('日常切片')
    await page.screenshot({ path: info.outputPath('workshop.png') })
    const zip = join(dir, 'skill.zip')
    await selectOutput(app, zip)
    await button(page, '导出技能包').click()
    await expect(page.getByText('技能包已导出')).toBeVisible()
    await button(page, '返回剪辑台').click()
    await unlink(movie)
    await button(page, '风格技能坊').click()
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, zip)
    await button(page, '导入技能包').click()
    await expect(page.locator('.skill-row')).toHaveCount(2)
    await expect(page.locator('.skill-row').first()).toContainText('副本')
    await page.locator('.evidence-card').click()
    await expect(page.locator('.evidence-detail video')).toHaveJSProperty('readyState', 4)
    await expect(page.getByLabel('凭证备注')).toHaveValue('保留片尾半秒')
    await page.getByLabel('凭证备注').fill('副本独立备注')
    await button(page, '关闭详情').click()
    await expect(page.getByLabel('技能总纲')).toBeVisible()
    await page.locator('.evidence-card').click()
    await expect(page.getByLabel('凭证备注')).toHaveValue('副本独立备注')
    await button(page, '加入剪辑台').click()
    await expect(page.locator('.clip.video')).toHaveCount(1, { timeout: 15000 })
    await button(page, '技能资产').click()
    await page.getByLabel('检索凭证').fill('反应镜头')
    await button(page, '查找凭证').click()
    await page.locator('.skill-result button').first().click()
    await expect(page.locator('.skill-result video')).toHaveJSProperty('readyState', 4)
    await expect(page.locator('.skill-result')).toContainText('保留片尾半秒')
    if (process.env.LUMIA_MODELS) {
      await button(page, 'AI 副驾驶').click()
      await page.getByLabel('剪辑指令').fill('反应镜头怎么剪？')
      await button(page, '发送').click()
      await expect(page.locator('.bubble.assistant')).toContainText('[1] 反应镜头', { timeout: 90000 })
      await button(page, '风格技能坊').click()
      await button(page, '重新汇总总纲').click()
      await expect(page.getByLabel('技能总纲')).toHaveValue(/参考凭证 .*反应镜头/, { timeout: 90000 })
      await expect(page.getByLabel('技能总纲')).toHaveValue(/严格保留反应镜头/)
    }
    const id = await readFile(join(profile, 'lumiacut', 'skills', '.active'), 'utf8')
    const doc = await readFile(join(profile, 'lumiacut', 'skills', id, 'SKILL.md'), 'utf8')
    expect(doc).toContain('保留片尾半秒')
  } finally {
    await app.close()
  }
})

test('closing the client commits the latest workshop draft', async ({}, info) => {
  const dir = info.outputPath('profile')
  const { app, page } = await launch(dir)
  try {
    await button(page, '风格技能坊').click()
    await page.getByLabel('技能名称').fill('关窗测试')
    await button(page, '新建').click()
    await button(page, '挂载到剪辑台').click()
    await expect(page.locator('.topbar .skill')).toContainText('关窗测试')
    await page.getByLabel('技能总纲').fill('关窗前编辑的风格')
    const file = join(dir, 'lumiacut', 'skills')
    const id = await readFile(join(file, '.active'), 'utf8')
    const close = app.waitForEvent('close')
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await close
    expect(await readFile(join(file, id, 'SKILL.md'), 'utf8')).toBe('关窗前编辑的风格')
  } finally {
    if (!page.isClosed()) await app.close()
  }
})

test('invalid link keeps local import usable', async ({}, info) => {
  const dir = info.outputPath('fallback')
  const [file] = await fixtures(dir, 1, 720)
  const { app, page } = await launch(join(dir, 'profile'))
  try {
    await button(page, '导入素材').click()
    await button(page, '链接导入').click()
    await page.getByLabel('视频链接').fill('file:///invalid')
    await button(page, '导入选定片段').click()
    await expect(page.locator('[role=alert]')).toContainText('HTTP')
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, file)
    await button(page, '本地导入').click()
    await expect(page.locator('.asset.video')).toHaveCount(1, { timeout: 15000 })
  } finally {
    await app.close()
  }
})

test('cover uploads, frame extraction, templates, PNG aspect ratios and local cutout', async ({}, info) => {
  const dir = info.outputPath('cover')
  const [movie, image] = await fixtures(dir, 6, 720)
  const profile = join(dir, 'profile')
  if (process.env.LUMIA_MODELS) {
    await mkdir(join(profile, 'lumiacut'), { recursive: true })
    await symlink(
      join(process.env.APPDATA!, 'LumiaCut/lumiacut/models'),
      join(profile, 'lumiacut/models'),
      'junction',
    )
  }
  const { app, page } = await launch(profile)
  try {
    await loadAssets(app, page, [movie])
    await button(page, '添加 测试 片段.mp4').click()
    await button(page, '封面工坊').click()
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
    }, image)
    await button(page, '上传封面').click()
    await expect(button(page, '保存封面')).toBeEnabled({ timeout: 10000 })
    await page.getByLabel('封面标题').fill('夏夜的回声')
    await page.getByRole('button', { name: /色块标题/ }).click()
    for (const [label, w, h] of [
      ['16:9', 1920, 1080],
      ['9:16', 1080, 1920],
    ] as const) {
      if (h > w) {
        await button(page, '高能帧').click()
        await expect(page.getByText(/素材时间/)).toBeVisible()
        if (process.env.LUMIA_MODELS) {
          await button(page, '主体抠图').click()
          await expect(button(page, '隐藏主体')).toBeVisible({ timeout: 60000 })
        }
      }
      await button(page, label).click()
      const output = join(dir, 'cover-' + w + '.png')
      await selectOutput(app, output)
      await expect(button(page, '保存封面')).toBeEnabled()
      await page.screenshot({ path: info.outputPath('cover-' + w + '.png') })
      await button(page, '保存封面').click()
      await expect
        .poll(() =>
          readFile(output)
            .then((b) => b.length)
            .catch(() => 0),
        )
        .toBeGreaterThan(1000)
      const meta = JSON.parse(media(['-show_streams', '-of', 'json', output], 'ffprobe')).streams[0]
      expect([meta.width, meta.height]).toEqual([w, h])
    }
    await button(page, '关闭封面工坊').click()
  } finally {
    await app.close()
  }
})
