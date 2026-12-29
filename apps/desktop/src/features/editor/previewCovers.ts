import type { FilterPreset, TransitionType, VideoEffectType } from '@lumia/core-schema'

const modules = import.meta.glob('../../assets/previews/*/*.jpg', {
  eager: true,
  import: 'default',
}) as Record<string, string>

function lookup(group: 'filters' | 'effects' | 'transitions', name: string): string {
  return modules[`../../assets/previews/${group}/${name}.jpg`] ?? ''
}

export const filterCover = (preset: FilterPreset) => lookup('filters', preset)
export const effectCover = (type: VideoEffectType) => lookup('effects', type)
export const transitionCover = (type: TransitionType | 'none') => lookup('transitions', type)
