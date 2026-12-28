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
  selectionRegion,
  type PatchProposal,
  type Project,
  type WorkshopChatContext,
} from '@lumia/core-schema'
import type { Studio } from './studio'
import type { AgentToolSpec } from './agent'
import { sharingKey, type HindsightMemory } from './memory'
import type { CapturedFrame, McpRuntime, McpToolDef, PrivacyFlags } from './mcp/types'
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
const privateDefaults: PrivacyFlags = { shareTranscript: false, shareSkill: false, shareFrames: false }
const regionMetadata = selectionRegion.omit({ thumbnail: true })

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
  loadTemplates?: McpRuntime['loadTemplates']
  captureFrame?: (at: number, project: Project, maxWidth?: number) => Promise<CapturedFrame>
  privacy?: () => PrivacyFlags
  private server?: Server
  private secret = ''
  port?: number
  private activeProject?: Project
  private contextRevision = 0
  private regionCapture?: { context: string; image: string; layers: Map<string, string> }
  get project() {
    return this.activeProject
  }
  set project(project: Project | undefined) {
    if (project?.id !== this.activeProject?.id || project?.sceneId !== this.activeProject?.sceneId) {
      this.invalidateRequests()
      this.selection = { selected: [], tick: 0 }
    }
    this.activeProject = project
  }
  invalidateRequests() {
    this.contextRevision++
    this.regionCapture = undefined
  }
  get contextKey() {
    return JSON.stringify([
      this.contextRevision, this.project?.id, this.studio?.skills.attached?.id,
      this.memory?.revision, sharingKey(this.privacy?.()),
    ])
  }

  rememberRegion(context: string, image: string) {
    if (context !== this.contextKey) throw Error('圈选画面已失效，请在当前工程重新圈选')
    if (!this.project) return
    const layers = new Map(allClips(this.project.tracks).map((clip) => [clip.id, clip.kind]))
    this.regionCapture = { context, image, layers }
  }

  regionContext(image: string, text: string, shareTranscript: boolean) {
    const capture = this.regionCapture
    if (!capture || capture.context !== this.contextKey || capture.image !== image)
      throw Error('圈选画面已失效，请在当前工程重新圈选')
    const suffix = text.match(/\n选区 (\{[^\r\n]*\})$/)?.[1]
    let metadata: unknown
    try {
      metadata = JSON.parse(suffix ?? '')
    } catch {
      throw Error('圈选信息无效，请重新圈选')
    }
    const region = regionMetadata.safeParse(metadata)
    if (!region.success || region.data.ids.some((id) => !capture.layers.has(id)))
      throw Error('圈选图层已变化，请重新圈选')
    if (!shareTranscript && region.data.ids.some((id) => capture.layers.get(id) === 'text'))
      throw Error('圈选包含可编辑文字，请移除圈选或允许发送逐字稿')
    return region.data
  }

  // A caller may further restrict sharing, never expand the desktop policy.
  permissions(requested: PrivacyFlags): PrivacyFlags {
    const current = this.privacy?.() ?? requested
    return {
      shareTranscript: requested.shareTranscript === true && current.shareTranscript === true,
      shareSkill: requested.shareSkill === true && current.shareSkill === true,
      shareFrames: requested.shareFrames === true && current.shareFrames === true,
    }
  }

  selection = { selected: [] as string[], tick: 0 }
  constructor(
    private root: string,
    private publish: (change: PatchProposal) => void,
  ) {}

  toolSpecs(proposalsOnly = false, prefs = this.privacy?.()) {
    return allTools
      .filter((tool) => (!proposalsOnly || tool.name.startsWith('propose_')) && !privacyBlocked(tool, prefs))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: z.toJSONSchema(tool.schema),
        annotations: {
          readOnlyHint: tool.readOnly,
        },
      }))
  }

  agentToolSpecs(scope: 'editor' | 'workshop', prefs = this.privacy?.()): AgentToolSpec[] {
    return allTools
      .filter((tool) => tool.scopes.includes(scope) && !privacyBlocked(tool, prefs))
      .map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: z.toJSONSchema(tool.schema) as Record<string, unknown>,
        readOnly: tool.readOnly,
      }))
  }

  summary(includeSkill = true, workshop?: WorkshopChatContext, includeTranscript = true) {
    const prefs = this.privacy?.()
    if (prefs) {
      includeSkill = includeSkill && prefs.shareSkill === true
      includeTranscript = includeTranscript && prefs.shareTranscript === true
    }
    const p = this.project
    const ref = includeSkill && workshop?.referenceId ? this.studio?.media.getReference(workshop.referenceId) : undefined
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
            ...(includeTranscript ? { name: p.name } : {}),
            revision: p.revision,
            canvas: p.canvas,
            fps: p.fps,
            settings: p.settings,
            ticksPerSecond: 120000,
            duration: duration(p.tracks),
            selection: { selected: [...this.selection.selected], tick: this.selection.tick },
            assets: p.assets.map(({ id, kind, name }) => ({ id, kind, ...(includeTranscript ? { name } : {}) })),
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
              ...(includeTranscript ? { name: ref.name } : {}),
              durationSeconds: Math.round((ref.duration / SECOND) * 100) / 100,
              candidates: ref.candidates.map((c) => ({
                atSeconds: Math.round((c.at / SECOND) * 100) / 100,
                reason: c.reason,
              })),
            },
          }
        : {}),
      ...(includeSkill && workshop?.evidenceId ? { evidenceId: workshop.evidenceId } : {}),
    }
  }

  call(name: string, input: unknown, overrideProject?: Project, workshop?: WorkshopChatContext, requested = this.privacy?.()) {
    const tool = toolRegistry.get(name)
    if (!tool) throw Error('未知工具')
    const prefs = requested && this.permissions(requested)
    const blocked = privacyBlocked(tool, prefs)
    if (blocked) throw Error(blocked)
    const { studio, memory, captureFrame, loadTemplates, selection } = this
    if (prefs && tool.privacy === 'skill' && input && typeof input === 'object') {
      const activeSkill = workshop?.skillId ?? studio?.skills.attached?.id
      if ('skillId' in input && input.skillId && input.skillId !== activeSkill) throw Error('仅可访问当前风格')
      if ('referenceId' in input && input.referenceId && input.referenceId !== workshop?.referenceId)
        throw Error('仅可访问当前参考视频')
    }
    return tool.execute(input, {
      runtime: { studio, memory, captureFrame, loadTemplates, selection, privacy: prefs ? () => prefs : undefined },
      project: overrideProject ?? this.project,
      workshop: prefs && !prefs.shareSkill ? undefined : workshop,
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
      const context = this.contextKey
      const prefs = this.permissions(this.privacy?.() ?? privateDefaults)
      const stale = () => context !== this.contextKey || this.server !== server
      let calledTool: McpToolDef | undefined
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
          result = { tools: this.toolSpecs(false, this.privacy?.() ?? privateDefaults) }
        } else if (message.method === 'tools/call') {
          const { name, arguments: args } = message.params
          calledTool = toolRegistry.get(name)
          if (stale()) throw Error('工程或共享设置已变化，请重新发送')
          let value = await this.call(name, args, undefined, undefined, prefs)
          if (stale()) throw Error('工程或共享设置已变化，请重新发送')
          if (name.startsWith('propose_')) {
            const proposal = value as PatchProposal
            this.publish(proposal)
            if (sharingKey(prefs) !== '111') value = { queued: true, operationCount: proposal.operations.length }
          }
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
        // Tool diagnostics may quote local names, transcript lines and paths.
        let message = String(error).slice(0, 300)
        if (stale()) message = '工程或共享设置已变化，请重新发送'
        else if (calledTool && sharingKey(prefs) !== '111') {
          message = privacyBlocked(calledTool, prefs) ?? '工具执行失败，请检查参数和共享设置'
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: messageId, error: { code: -32602, message } }))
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
