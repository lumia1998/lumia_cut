import type { z } from 'zod'
import type { Project, StoredTemplate, TemplateSelection, WorkshopChatContext } from '@lumia/core-schema'
import type { Studio } from '../studio'
import type { HindsightMemory } from '../memory'

export interface CapturedFrame {
  at: number
  width: number
  height: number
  mimeType: 'image/jpeg'
  base64: string
  dataUrl: string
}

export interface PrivacyFlags {
  shareTranscript: boolean
  shareSkill?: boolean
  shareFrames?: boolean
}

export interface McpRuntime {
  studio?: Studio
  memory?: HindsightMemory
  loadTemplates?: (selection?: TemplateSelection) => Promise<StoredTemplate[]>
  captureFrame?: (at: number, project: Project, maxWidth?: number) => Promise<CapturedFrame>
  privacy?: () => PrivacyFlags
  selection: { selected: string[]; tick: number }
}

export interface McpToolContext {
  runtime: McpRuntime
  project?: Project
  workshop?: WorkshopChatContext
}

export type ToolPrivacy = 'transcript' | 'frames' | 'skill'

export interface McpToolDef {
  name: string
  description: string
  schema: z.ZodType
  scopes: ('editor' | 'workshop')[]
  readOnly: boolean
  privacy?: ToolPrivacy
  requiresProject?: boolean
  execute: (args: unknown, ctx: McpToolContext) => unknown
}

export function defineTool<S extends z.ZodType>(spec: {
  name: string
  description: string
  schema: S
  scopes: ('editor' | 'workshop')[]
  readOnly?: boolean
  privacy?: ToolPrivacy
  requiresProject?: boolean
  handler: (args: z.infer<S>, ctx: McpToolContext) => unknown
}): McpToolDef {
  const readOnly = spec.readOnly ?? !spec.name.startsWith('propose_')
  return {
    name: spec.name,
    description: spec.description,
    schema: spec.schema,
    scopes: spec.scopes,
    readOnly,
    privacy: spec.privacy,
    requiresProject: spec.requiresProject,
    execute(input, ctx) {
      if (spec.requiresProject && !ctx.project) throw Error('工程尚未打开')
      const parsed = spec.schema.parse(input)
      return spec.handler(parsed, ctx)
    },
  }
}

export function requireProject(ctx: McpToolContext): Project {
  if (!ctx.project) throw Error('工程尚未打开')
  return ctx.project
}
