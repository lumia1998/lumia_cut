import { expect, test as base, type Page, type TestInfo } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { launch } from './helpers'

// Fixture teardown runs before Electron closes, including on action and assertion timeouts.
export const test = base.extend<{ openEditor: typeof launch }>({
  openEditor: async ({}, use, info) => {
    let editor: Awaited<ReturnType<typeof launch>> | undefined
    await use(async (folder, flags) => {
      editor = await launch(folder, flags)
      return editor
    })
    if (!editor) return
    const { app, page } = editor
    try {
      const saved = info.attachments.some((item) => item.name.endsWith('-report'))
      if (!saved && info.status !== info.expectedStatus && !page.isClosed()) {
        const audit = await auditPageLayout(page, { skipPreviewCheck: true })
        await captureFailureDiagnostics(page, info, 'ui-failure', audit)
      }
    } finally {
      await app.close()
    }
  },
})

export interface RectInfo {
  selector: string
  text: string
  x: number
  y: number
  width: number
  height: number
}

export interface LayoutViolation {
  rule:
    | 'viewport-overflow'
    | 'sibling-overlap'
    | 'text-clipping'
    | 'hit-target'
    | 'hit-blocked'
    | 'modal-bounds'
    | 'preview-bounds'
    | 'subpixel-border'
  message: string
  rect: RectInfo
  other?: RectInfo
}

export interface LayoutAuditResult {
  viewport: { width: number; height: number; dpr: number }
  violations: LayoutViolation[]
  controls: RectInfo[]
}

export async function auditPageLayout(
  page: Page,
  options: { checkHitTargets?: boolean; skipPreviewCheck?: boolean } = {},
): Promise<LayoutAuditResult> {
  return page.evaluate(({ checkHitTargets, skipPreviewCheck }) => {
    const vw = window.innerWidth
    const vh = window.innerHeight
    const dpr = window.devicePixelRatio || 1
    // Blink quantizes layout to 1/64 of a device pixel at the effective zoom.
    const tolerance = 1 / (64 * dpr) + 0.001
    const violations: LayoutViolation[] = []
    const controls: RectInfo[] = []

    const isVisible = (el: Element): el is HTMLElement => {
      if (!(el instanceof HTMLElement)) return false
      if (el.hidden) return false
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
      const rect = el.getBoundingClientRect()
      return rect.width > 0.5 && rect.height > 0.5
    }

    const describe = (el: HTMLElement): RectInfo => {
      const r = el.getBoundingClientRect()
      const tag = el.tagName.toLowerCase()
      const aria = el.getAttribute('aria-label')
      const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''
      const selector = `${tag}${cls ? '.' + cls : ''}${aria ? `[aria-label="${aria}"]` : ''}`
      const text = (aria || el.innerText || (el as HTMLInputElement).placeholder || '').trim().slice(0, 40)
      return {
        selector,
        text,
        x: Math.round(r.left * 10) / 10,
        y: Math.round(r.top * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
      }
    }

    const outsideScrollArea = (el: HTMLElement, x: number, y: number) => {
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent)
        const r = parent.getBoundingClientRect()
        // The sticky ruler and track names cover scrolled content, not the selected track.
        if (parent.matches('.track-scroll') && el.closest('.lane')) {
          if (parent.scrollTop > 0 && y < r.top + parseFloat(style.scrollPaddingTop)) return true
          if (parent.scrollLeft > 0 && el.closest('.track')) {
            const gutter = el.closest('.lane')?.querySelector('.lane-name')
            if (gutter && x < gutter.getBoundingClientRect().right) return true
          }
        }
        if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(style.overflowY) &&
          (y < r.top || y >= r.bottom)) return true
        if (parent.scrollWidth > parent.clientWidth && /auto|scroll/.test(style.overflowX) &&
          (x < r.left || x >= r.right)) return true
      }
      return false
    }

    // 1. Horizontal document overflow
    if (document.documentElement.scrollWidth > vw) {
      violations.push({
        rule: 'viewport-overflow',
        message: `页面出现水平溢出: scrollWidth=${document.documentElement.scrollWidth} > innerWidth=${vw}`,
        rect: { selector: 'html', text: '', x: 0, y: 0, width: document.documentElement.scrollWidth, height: vh },
      })
    }

    // 2. Preview viewport bounds
    if (!skipPreviewCheck) {
      const preview = document.querySelector('.preview')
      const viewport = document.querySelector('.viewport')
      const screen = document.querySelector('.screen')
      if (preview && isVisible(preview)) {
        const pr = preview.getBoundingClientRect()
        if (pr.width < 240 || pr.height < 140) {
          violations.push({
            rule: 'preview-bounds',
            message: `预览区域被过度挤压: ${Math.round(pr.width)}×${Math.round(pr.height)}`,
            rect: describe(preview),
          })
        }
        if (viewport && screen && isVisible(viewport) && isVisible(screen)) {
          const vr = viewport.getBoundingClientRect()
          const sr = screen.getBoundingClientRect()
          if (sr.left < vr.left - tolerance || sr.right > vr.right + tolerance ||
            sr.top < vr.top - tolerance || sr.bottom > vr.bottom + tolerance) {
            violations.push({
              rule: 'preview-bounds',
              message: `预览画布超出视口容器边界`,
              rect: describe(screen),
              other: describe(viewport),
            })
          }
        }
      }
    }

    // 3. Top-layer menus and dialogs must fit even near the window edges.
    const modal = document.querySelector('.modal')
    const menu = document.querySelector('.context-menu:popover-open, .project-tools:popover-open')
    for (const surface of [modal, menu]) {
      if (!surface || !isVisible(surface)) continue
      const mr = surface.getBoundingClientRect()
      if (mr.left < -tolerance || mr.top < -tolerance || mr.right > vw + tolerance || mr.bottom > vh + tolerance) {
        violations.push({
          rule: 'modal-bounds',
          message: `弹窗超出窗口边界: (${Math.round(mr.left)},${Math.round(mr.top)})-(${Math.round(mr.right)},${Math.round(mr.bottom)}) in ${vw}×${vh}`,
          rect: describe(surface),
        })
      }
    }

    // 4. Check key interactive bars for sibling overlap & clipping
    const barSelectors = [
      '.topbar',
      '.topbar-left',
      '.topbar-right',
      '.compact-panels',
      '.workspace',
      '.timeline-tools',
      '.timeline-zoom-controls',
      '.panel-title',
      '.transport',
      '.asset-actions',
      '.asset-filters',
      '.context-menu',
      '.modal footer',
      '.ai-tabs',
      '.magpie-status-row',
      '.lane-name',
      '.source-bar',
      '.range-line',
      '.prod-toolbar',
      '.prod-footer',
      '.dub-row',
      '.visual-tabs',
      '.image-task-list',
    ]
    for (const sel of barSelectors) {
      for (const bar of document.querySelectorAll(sel)) {
        if (!isVisible(bar)) continue
        const items = [...bar.children].filter(
          (child): child is HTMLElement =>
            isVisible(child) &&
            child.matches('button, input, select, a, [role="tab"], [role="button"]'),
        )
        for (let i = 0; i < items.length; i++) {
          const a = items[i]
          const ar = a.getBoundingClientRect()
          if (ar.left < -tolerance || ar.right > vw + tolerance || ar.top < -tolerance || ar.bottom > vh + tolerance) {
            if (!outsideScrollArea(a, ar.left + ar.width / 2, ar.top + ar.height / 2)) {
              violations.push({
                rule: 'viewport-overflow',
                message: `控件超出窗口边界: ${describe(a).selector}`,
                rect: describe(a),
              })
            }
          }
          for (let j = i + 1; j < items.length; j++) {
            const b = items[j]
            const br = b.getBoundingClientRect()
            const ox = Math.min(ar.right, br.right) - Math.max(ar.left, br.left)
            const oy = Math.min(ar.bottom, br.bottom) - Math.max(ar.top, br.top)
            if (ox > tolerance && oy > tolerance) {
              violations.push({
                rule: 'sibling-overlap',
                message: `同组控件重叠 (${Math.round(ox)}×${Math.round(oy)}px): ${describe(a).text || describe(a).selector} 与 ${describe(b).text || describe(b).selector}`,
                rect: describe(a),
                other: describe(b),
              })
            }
          }
        }
      }
    }

    for (const badges of document.querySelectorAll<HTMLElement>('.clip-badges')) {
      const name = badges.parentElement?.querySelector<HTMLElement>('.clip-name')
      if (!name || !isVisible(badges) || !isVisible(name)) continue
      if (name.getBoundingClientRect().bottom > badges.getBoundingClientRect().top + tolerance) {
        violations.push({
          rule: 'sibling-overlap',
          message: '时间线片段名称与状态标签重叠',
          rect: describe(name),
          other: describe(badges),
        })
      }
    }

    // 5. Text clipping check on visible non-ellipsis buttons
    for (const btn of document.querySelectorAll<HTMLElement>('button.button, button.ai-tab, button.asset-delete')) {
      if (!isVisible(btn)) continue
      const style = getComputedStyle(btn)
      if (btn.querySelector('.truncate') || style.textOverflow === 'ellipsis') continue
      const overflowX = btn.scrollWidth - btn.clientWidth
      const overflowY = btn.scrollHeight - btn.clientHeight
      if (overflowX > 0 || overflowY > 0) {
        violations.push({
          rule: 'text-clipping',
          message: `按钮内容溢出 ${overflowX}×${overflowY}px: ${describe(btn).text}`,
          rect: describe(btn),
        })
      }
    }

    // 6. CSS hit area and actual pointer target inside the active surface.
    if (checkHitTargets !== false) {
      const targetContainers = '.topbar .button, .timeline-tools .button, .panel-title .button, .lane-name .button, .transport .button, .asset-delete, .dropzone .button, .prod-body .button'
      for (const el of document.querySelectorAll<HTMLElement>(targetContainers)) {
        if (!isVisible(el)) continue
        const r = el.getBoundingClientRect()
        if (r.width < 28 - tolerance || r.height < 28 - tolerance) {
          violations.push({
            rule: 'hit-target',
            message: `图标/按钮点击区域小于标准 (${r.width.toFixed(3)}×${r.height.toFixed(3)}px): ${describe(el).selector}`,
            rect: describe(el),
          })
        }
      }
      const scope = menu ?? (modal && isVisible(modal) ? modal : document)
      for (const el of scope.querySelectorAll<HTMLElement>('button, select, textarea, input, [role="tab"]')) {
        if (!isVisible(el)) continue
        controls.push(describe(el))
        if (el.matches(':disabled, [aria-disabled="true"]') || el.closest('[inert], .toast')) continue
        const r = el.getBoundingClientRect()
        let x = r.left + r.width / 2
        // Probe the visible portion of long clips, excluding the sticky lane name and scrollbar.
        if (el.matches('.clip')) {
          const scroll = el.closest('.track-scroll')!
          const gutter = el.closest('.lane')!.querySelector('.lane-name')!
          const left = Math.max(r.left, gutter.getBoundingClientRect().right)
          const right = Math.min(r.right, scroll.getBoundingClientRect().left + scroll.clientWidth)
          if (right <= left) continue
          x = (left + right) / 2
        }
        const y = r.top + r.height / 2
        if (outsideScrollArea(el, x, y)) continue
        const hit = document.elementsFromPoint(x, y).find((item) => !item.closest('.toast, [role="tooltip"]'))
        if (!hit || !el.contains(hit)) {
          violations.push({
            rule: 'hit-blocked',
            message: `控件中心无法点击: ${describe(el).text}，命中 ${hit?.tagName ?? '窗口外'}`,
            rect: describe(el),
            other: hit instanceof HTMLElement ? describe(hit) : undefined,
          })
        }
      }
    }

    // 7. Subpixel border check on primary containers (must resolve to at least 1 physical device pixel)
    for (const el of document.querySelectorAll<HTMLElement>('.panel, .modal, .toast')) {
      if (!isVisible(el)) continue
      const bw = parseFloat(getComputedStyle(el).borderTopWidth)
      if (bw > 0 && bw * dpr < 0.95) {
        violations.push({
          rule: 'subpixel-border',
          message: `检测到半像素模糊边框 (${bw}px @ ${dpr}x = ${(bw * dpr).toFixed(2)} phys px): ${describe(el).selector}`,
          rect: describe(el),
        })
      }
    }

    return { viewport: { width: vw, height: vh, dpr }, violations, controls }
  }, options)
}

async function captureFailureDiagnostics(
  page: Page,
  testInfo: TestInfo,
  label: string,
  audit: LayoutAuditResult,
) {
  const safe = label.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80)
  const dir = resolve('test-results', 'ui-diagnostics', `${safe}-${Date.now()}`)
  await mkdir(dir, { recursive: true })
  const screenshotPath = join(dir, 'screenshot.png')
  const reportPath = join(dir, 'report.json')
  await page.screenshot({ path: screenshotPath, fullPage: false, timeout: 5000 }).catch(() => {})
  const payload = {
    label,
    testTitle: testInfo.title,
    timestamp: new Date().toISOString(),
    viewport: audit.viewport,
    violationCount: audit.violations.length,
    violations: audit.violations,
    controls: audit.controls,
    errors: testInfo.errors.map((error) => error.message ?? error.value),
  }
  await writeFile(reportPath, JSON.stringify(payload, null, 2), 'utf8')
  await testInfo.attach(`${safe}-screenshot`, { path: screenshotPath, contentType: 'image/png' }).catch(() => {})
  await testInfo.attach(`${safe}-report`, { path: reportPath, contentType: 'application/json' }).catch(() => {})
  return { screenshotPath, reportPath }
}

export async function assertCleanLayout(
  page: Page,
  testInfo: TestInfo,
  label: string,
  options?: { checkHitTargets?: boolean; skipPreviewCheck?: boolean },
) {
  const audit = await auditPageLayout(page, options)
  if (audit.violations.length > 0) {
    const saved = await captureFailureDiagnostics(page, testInfo, label, audit)
    const detail = audit.violations
      .map((v) => `[${v.rule}] ${v.message} @ (${v.rect.x},${v.rect.y},${v.rect.width}×${v.rect.height})`)
      .join('\n')
    expect(
      audit.violations,
      `UI 布局巡检失败 (${label})，诊断包已保存至 ${saved.reportPath}:\n${detail}`,
    ).toEqual([])
  }
  return audit
}
