export type ShortcutAction =
  | 'save'
  | 'undo'
  | 'redo'
  | 'import'
  | 'export'
  | 'duplicate'
  | 'selectAll'
  | 'delete'
  | 'playPause'
  | 'split'
  | 'bookmark'
  | 'prevFrame'
  | 'nextFrame'
  | 'nudgeLeft'
  | 'nudgeRight'
  | 'start'
  | 'end'
  | 'clearSelection'
  | 'production'

export interface ShortcutMeta {
  id: ShortcutAction
  group: '播放与预览' | '时间线编辑' | '工程与工作流'
  label: string
  defaultKey: string
}

export const shortcutCatalog: ShortcutMeta[] = [
  { id: 'playPause', group: '播放与预览', label: '播放 / 暂停', defaultKey: 'Space' },
  { id: 'prevFrame', group: '播放与预览', label: '上一帧', defaultKey: 'ArrowLeft' },
  { id: 'nextFrame', group: '播放与预览', label: '下一帧', defaultKey: 'ArrowRight' },
  { id: 'start', group: '播放与预览', label: '跳至场景开头', defaultKey: 'Home' },
  { id: 'end', group: '播放与预览', label: '跳至场景结尾', defaultKey: 'End' },
  { id: 'split', group: '时间线编辑', label: '在播放头位置分割选中片段', defaultKey: 'B' },
  { id: 'delete', group: '时间线编辑', label: '删除选中片段', defaultKey: 'Delete' },
  { id: 'duplicate', group: '时间线编辑', label: '复制选中片段', defaultKey: 'Ctrl+D' },
  { id: 'selectAll', group: '时间线编辑', label: '全选当前场景片段', defaultKey: 'Ctrl+A' },
  { id: 'clearSelection', group: '时间线编辑', label: '取消选择', defaultKey: 'Escape' },
  { id: 'nudgeLeft', group: '时间线编辑', label: '选中片段左移一帧（+Shift 十帧）', defaultKey: 'Alt+ArrowLeft' },
  { id: 'nudgeRight', group: '时间线编辑', label: '选中片段右移一帧（+Shift 十帧）', defaultKey: 'Alt+ArrowRight' },
  { id: 'bookmark', group: '时间线编辑', label: '在播放头处添加书签', defaultKey: 'M' },
  { id: 'undo', group: '工程与工作流', label: '撤销', defaultKey: 'Ctrl+Z' },
  { id: 'redo', group: '工程与工作流', label: '重做', defaultKey: 'Ctrl+Y' },
  { id: 'save', group: '工程与工作流', label: '立即保存工程', defaultKey: 'Ctrl+S' },
  { id: 'import', group: '工程与工作流', label: '导入素材', defaultKey: 'Ctrl+I' },
  { id: 'export', group: '工程与工作流', label: '打开导出窗口', defaultKey: 'Ctrl+E' },
  { id: 'production', group: '工程与工作流', label: '打开创作工作台（多机位/模板/配音）', defaultKey: 'Ctrl+Shift+P' },
]

export type ShortcutMap = Record<ShortcutAction, string>

const STORAGE_KEY = 'lumiacut.shortcuts.v1'

export function defaultShortcuts(): ShortcutMap {
  return Object.fromEntries(shortcutCatalog.map((item) => [item.id, item.defaultKey])) as ShortcutMap
}

export function loadShortcuts(): ShortcutMap {
  const base = defaultShortcuts()
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, unknown>
    for (const item of shortcutCatalog) {
      if (typeof parsed[item.id] === 'string' && parsed[item.id]) {
        base[item.id] = parsed[item.id] as string
      }
    }
  } catch {
    // ignore storage errors
  }
  return base
}

export function saveShortcuts(map: ShortcutMap) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // ignore storage errors
  }
}

export function resetShortcuts(): ShortcutMap {
  const base = defaultShortcuts()
  saveShortcuts(base)
  return base
}

export function normalizeKey(key: string): string {
  if (key === ' ') return 'Space'
  if (key === 'Del') return 'Delete'
  if (key.length === 1) return key.toUpperCase()
  return key
}

export function eventToCombo(e: KeyboardEvent): string | null {
  const ignored = new Set(['Control', 'Shift', 'Alt', 'Meta', 'OS', 'CapsLock', 'NumLock', 'ScrollLock'])
  if (ignored.has(e.key)) return null
  const parts: string[] = []
  if (e.ctrlKey || e.metaKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  parts.push(normalizeKey(e.key))
  return parts.join('+')
}

export function findShortcutConflict(map: ShortcutMap, target: ShortcutAction, combo: string): ShortcutMeta | undefined {
  const normalized = combo.trim().toLowerCase()
  return shortcutCatalog.find((item) => item.id !== target && map[item.id].trim().toLowerCase() === normalized)
}

export function matchAction(e: KeyboardEvent, map: ShortcutMap): { action: ShortcutAction; tenFrames?: boolean } | null {
  const combo = eventToCombo(e)
  if (!combo) return null
  const lower = combo.toLowerCase()
  // Allow Alt+Shift+Arrow for 10-frame nudge even when base binding is Alt+Arrow
  if (e.shiftKey) {
    const withoutShift = combo.replace(/\+Shift\+/i, '+').replace(/^Shift\+/i, '').toLowerCase()
    if (map.nudgeLeft.toLowerCase() === withoutShift) return { action: 'nudgeLeft', tenFrames: true }
    if (map.nudgeRight.toLowerCase() === withoutShift) return { action: 'nudgeRight', tenFrames: true }
  }
  for (const item of shortcutCatalog) {
    if (map[item.id].toLowerCase() === lower) return { action: item.id }
  }
  // Standard secondary aliases
  if (lower === 'ctrl+shift+z' && map.redo.toLowerCase() === 'ctrl+y') return { action: 'redo' }
  if (lower === 'backspace' && map.delete.toLowerCase() === 'delete') return { action: 'delete' }
  return null
}
