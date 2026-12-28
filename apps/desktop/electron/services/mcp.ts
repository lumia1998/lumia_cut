import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { version } from '../../package.json'
import {
  allClips,
  duration,
  SECOND,
  type PatchProposal,
  type Project,
  type StoredTemplate,
  type WorkshopChatContext,
} from '@lumia/core-schema'
import type { Studio } from './studio'
import type { AgentToolSpec } from './agent'
import type { HindsightMemory } from './memory'
import type { CapturedFrame, McpToolDef, PrivacyFlags } from './mcp/types'
import { workshopTools } from './mcp/workshopTools'
import { timelineTools } from './mcp/timelineTools'
import { visualTools } from './mcp/visualTools'
import { audioTools } from './mcp/audioTools'
import { studioTools } from './mcp/studioTools'

export type { CapturedFrame }

const allTools: McpToolDef[] = [
  ...workshopTools,
  ...timelineTools,
  ...visualTools,
  ...audioTools,
  ...studioTools,
]

const toolRegistry = new Map<string, McpToolDef>(allTools.map((tool) => [tool.name, tool]))

function safeToken(header: string | undefined, secret: string) {
  if (!header || !secret) return false
  const expected = Buffer.from('Bearer ' + secret)
  const actual = Buffer.from(header)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function privacyBlocked(tool: McpToolDef, prefs?: PrivacyFlags): string | null {
  if (!prefs || !tool.privacy) return null
  if (tool.privacy === 'transcript' && !prefs.shareTranscript) {
    return '已在 AI 隐私设置中关闭逐字稿共享，MCP 禁止访问逐字稿'
  }
  if (tool.privacy === 'frames' && !prefs.shareFrames) {
    return '已在 AI 隐私设置中关闭画面共享，MCP 禁止截取预览帧'
  }
  if (tool.privacy === 'skill' && !prefs.shareSkill) {
    return '已在 AI 隐私设置中关闭风格资料共享，MCP 禁止访问风格配方或凭证'
  }
  return null
}

export class Mcp {
  studio?: Studio
  memory?: HindsightMemory
  loadTemplates?: () => Promise<StoredTemplate[]>
  captureFrame?: (at: number, project: Project, maxWidth?: number) => Promise<CapturedFrame>
  privacy?: () => PrivacyFlags
  private server?: Server
  private secret = ''
  port?: number
  project?: Project
  selection = { selected: [] as string[], tick: 0 }
  constructor(
    private root: string,
    private publish: (change: PatchProposal) => void,
  ) {}

  toolSpecs(proposalsOnly = false) {
    return allTools
      .filter((tool) => !proposalsOnly || tool.name.startsWith('propose_'))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: z.toJSONSchema(tool.schema),
        annotations: {
          readOnlyHint: tool.readOnly,
        },
      }))
  }

  agentToolSpecs(scope: 'editor' | 'workshop'): AgentToolSpec[] {
    return allTools
      .filter((tool) => tool.scopes.includes(scope))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
        readOnly: tool.readOnly,
      }))
  }

  summary(includeSkill = true, workshop?: WorkshopChatContext, includeTranscript = true) {
    const p = this.project
    const ref = workshop?.referenceId ? this.studio?.media.getReference(workshop.referenceId) : undefined
    const skillInfo = includeSkill
      ? workshop?.skillId
        ? { id: workshop.skillId, name: this.studio?.skills.attached?.id === workshop.skillId ? this.studio?.skills.attached.name : workshop.skillId }
        : this.studio?.skills.attached
          ? { id: this.studio.skills.attached.id, name: this.studio.skills.attached.name }
          : undefined
      : undefined
    if (!p && !workshop) return null
    return {
      ...(p
        ? {
            name: p.name,
            revision: p.revision,
            canvas: p.canvas,
            fps: p.fps,
            settings: p.settings,
            ticksPerSecond: 120000,
            duration: duration(p.tracks),
            selection: this.selection,
            assets: p.assets.map(({ id, kind, name }) => ({ id, kind, name })),
            clips: allClips(p.tracks).map((c) => ({
              id: c.id,
              kind: c.kind,
              trackId: c.trackId,
              start: c.start,
              end: c.end,
              ...(c.unlinked ? { unlinked: true } : {}),
              ...('text' in c && includeTranscript ? { text: c.text } : {}),
              ...('assetId' in c ? { assetId: c.assetId } : {}),
              ...('speed' in c && c.speed ? { speed: c.speed } : {}),
              ...('transitionIn' in c && c.transitionIn ? { transitionIn: c.transitionIn.type } : {}),
              ...('filter' in c && c.filter ? { filter: c.filter.preset } : {}),
            })),
          }
        : {}),
      skill: skillInfo?.name,
      skillId: skillInfo?.id,
      ...(ref
        ? {
            referenceVideo: {
              id: ref.id,
              name: ref.name,
              durationSeconds: Math.round((ref.duration / SECOND) * 100) / 100,
              candidates: ref.candidates.map((c) => ({
                atSeconds: Math.round((c.at / SECOND) * 100) / 100,
                reason: c.reason,
              })),
            },
          }
        : {}),
      ...(workshop?.evidenceId ? { evidenceId: workshop.evidenceId } : {}),
    }
  }

  call(name: string, input: unknown, overrideProject?: Project, workshop?: WorkshopChatContext) {
    const tool = toolRegistry.get(name)
    if (!tool) throw Error('未知工具')
    return tool.execute(input, {
      runtime: this,
      project: overrideProject ?? this.project,
      workshop,
    })
  }

  async configure(enabled: boolean) {
    const file = join(this.root, 'mcp.json')
    if (!enabled) {
      this.server?.close()
      this.server?.closeAllConnections()
      this.server = undefined
      this.port = undefined
      this.secret = ''
      await rm(file, { force: true })
      return
    }
    if (this.server) return
    this.secret = randomBytes(32).toString('hex')
    const server = createServer(async (req, res) => {
      if (
        !safeToken(req.headers.authorization, this.secret) ||
        req.url !== '/mcp' ||
        (req.headers.origin && req.headers.origin !== 'lumia://desktop')
      ) {
        res.writeHead(403).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      let messageId: unknown = null
      res.setHeader('Content-Type', 'application/json')
      try {
        let body = ''
        req.setEncoding('utf8')
        for await (const chunk of req) {
          body += chunk
          if (body.length > 64000) throw Error('请求过大')
        }
        const message = JSON.parse(body)
        messageId = message.id
        let result
        if (message.method === 'initialize')
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'LumiaCut', version },
          }
        else if (message.method === 'notifications/initialized') {
          res.writeHead(202).end()
          return
        } else if (message.method === 'ping') result = {}
        else if (message.method === 'tools/list') {
          const prefs = this.privacy?.()
          const filtered = allTools
            .filter((tool) => !privacyBlocked(tool, prefs))
            .map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: z.toJSONSchema(tool.schema),
              annotations: { readOnlyHint: tool.readOnly },
            }))
          result = { tools: filtered }
        } else if (message.method === 'tools/call') {
          const { name, arguments: args } = message.params
          const tool = toolRegistry.get(name)
          const prefs = this.privacy?.()
          const blocked = tool ? privacyBlocked(tool, prefs) : null
          if (blocked) throw Error(blocked)
          let value: unknown = await this.call(name, args)
          if (prefs && !prefs.shareTranscript && name === 'get_project_summary' && value && typeof value === 'object' && 'clips' in value) {
            const summaryObj = value as { clips: Record<string, unknown>[] }
            value = {
              ...summaryObj,
              clips: summaryObj.clips.map((c) =>
                c.kind === 'text' && (c.caption || c.subtitle)
                  ? { ...c, text: '[已隐藏逐字稿]', karaoke: undefined, keywords: undefined }
                  : c,
              ),
            }
          }
          if (name.startsWith('propose_')) this.publish(value as PatchProposal)
          if (name === 'preview_frame' && value && typeof value === 'object' && 'base64' in value && 'mimeType' in value) {
            const frame = value as CapturedFrame
            result = {
              content: [
                { type: 'image', data: frame.base64, mimeType: frame.mimeType },
                { type: 'text', text: JSON.stringify({ at: frame.at, width: frame.width, height: frame.height }) },
              ],
            }
          } else {
            result = { content: [{ type: 'text', text: JSON.stringify(value) }] }
          }
        } else throw Error('未知方法')
        res.end(JSON.stringify({ jsonrpc: '2.0', id: messageId, result }))
      } catch (error) {
        res.end(
          JSON.stringify({ jsonrpc: '2.0', id: messageId, error: { code: -32602, message: String(error).slice(0, 300) } }),
        )
      }
    })
    server.requestTimeout = 10000
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('MCP 启动失败')
    this.port = address.port
    this.server = server
    try {
      await writeFile(
        file,
        JSON.stringify({
          url: 'http://127.0.0.1:' + this.port + '/mcp',
          headers: { Authorization: 'Bearer ' + this.secret },
        }),
        { mode: 0o600 },
      )
    } catch (error) {
      await this.configure(false)
      throw error
    }
  }
}
