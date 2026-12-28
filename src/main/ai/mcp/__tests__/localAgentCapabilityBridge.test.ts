import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { BaseService, Emitter } from '@main/core/lifecycle'

import { acquireLocalAgentCapabilityLeases } from '../localAgentCapabilityBridge'
import { LocalAgentMcpBridgeService } from '../LocalAgentMcpBridgeService'

describe('acquireLocalAgentCapabilityLeases builtin plugin servers', () => {
  const dbh = setupTestDatabase()
  let tempDir: string
  let bridge: LocalAgentMcpBridgeService
  let terminal: Emitter<never>
  let idle: Emitter<never>

  beforeEach(async () => {
    BaseService.resetInstances()
    tempDir = await mkdtemp(path.join(tmpdir(), 'cherry-local-cap-bridge-'))
    terminal = new Emitter()
    idle = new Emitter()

    vi.mocked(application.getPath).mockReturnValue(tempDir)
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-local-1',
        type: 'local',
        name: 'Local Full Parity',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    dbh.db.transaction((tx) =>
      agentProviderService.setBindingTx(tx, 'agent-local-1', { presetId: 'opencode', enabled: true })
    )
    dbh.db.insert(agentWorkspaceTable).values({ id: 'ws-1', name: 'Workspace', path: tempDir, orderKey: 'a0' }).run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', agentId: 'agent-local-1', workspaceId: 'ws-1', name: 'Task', orderKey: 'a0' })
      .run()

    const get = application.getContainer().get.bind(application.getContainer())
    const prefs = {
      get: (key: string) => {
        if (key === 'chat.gen_ui.enabled') return true
        return undefined
      }
    }
    const runtimeService = {
      getTurnTrustedNotifyChannels: () => undefined,
      getLiveAssistantMessageId: () => 'assistant-1',
      onTurnTerminal: terminal.event,
      onRuntimeIdle: idle.event
    }

    bridge = new LocalAgentMcpBridgeService()
    await bridge._doInit()

    vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'PreferenceService') return prefs
      if (name === 'AgentSessionRuntimeService') return runtimeService
      if (name === 'LocalAgentMcpBridgeService') return bridge
      return get(name as Parameters<typeof get>[0])
    }) as typeof application.get)
    vi.spyOn(application, 'getExisting').mockImplementation(((name: string) => {
      if (name === 'PreferenceService') return prefs
      if (name === 'AgentSessionRuntimeService') return runtimeService
      if (name === 'LocalAgentMcpBridgeService') return bridge
      return get(name as Parameters<typeof get>[0])
    }) as typeof application.getExisting)
  })

  afterEach(async () => {
    await bridge._doStop()
    terminal.dispose()
    idle.dispose()
    vi.restoreAllMocks()
    await rm(tempDir, { recursive: true, force: true })
  })

  async function listToolsForLease(lease: { url: string; headers: Readonly<Record<string, string>> }) {
    const client = new Client({ name: 'test-cap-client', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(lease.url), {
      requestInit: { headers: { ...lease.headers } }
    })
    await client.connect(transport)
    try {
      const listed = await client.listTools()
      return listed.tools.map((tool) => tool.name)
    } finally {
      await transport.close().catch(() => {})
    }
  }

  it('bridges builtin MCP servers, respects knowledgeBaseIds and disabledTools, and omits gen-ui headlessly', async () => {
    const initial = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: false,
      signal: new AbortController().signal,
      includeSkillBridge: false
    })
    try {
      const names = initial.leases.map((lease) => lease.name)
      expect(names).toContain('cherry_workspace')
      expect(names).toContain('cherry_schedules')
      expect(names).toContain('cherry_files')
      expect(names).toContain('cherry_gen_ui')
      expect(names).not.toContain('cherry_knowledge')

      const workspaceLease = initial.leases.find((lease) => lease.name === 'cherry_workspace')!
      const workspaceTools = await listToolsForLease(workspaceLease)
      expect(workspaceTools).toContain('memory')
      expect(workspaceTools).toContain('config')

      const schedulesLease = initial.leases.find((lease) => lease.name === 'cherry_schedules')!
      expect(await listToolsForLease(schedulesLease)).toContain('cron')

      const filesLease = initial.leases.find((lease) => lease.name === 'cherry_files')!
      expect(await listToolsForLease(filesLease)).toContain('to_markdown')
    } finally {
      await initial.dispose()
    }

    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id: 'kb-1',
        name: 'Docs',
        status: 'completed',
        chunkSize: 1000,
        chunkOverlap: 200,
        orderKey: 'a0'
      })
      .run()
    agentService.updateAgent('agent-local-1', {
      knowledgeBaseIds: ['kb-1'],
      disabledTools: ['mcp__workspace__memory']
    })

    const headless = await acquireLocalAgentCapabilityLeases({
      sessionId: 'session-1',
      agentId: 'agent-local-1',
      headless: true,
      signal: new AbortController().signal,
      includeSkillBridge: true,
      attachedSkills: [
        {
          id: 'skill-1',
          name: 'Test Skill',
          folderName: 'test-skill',
          description: 'A test skill',
          directory: tempDir
        }
      ]
    })
    try {
      const names = headless.leases.map((lease) => lease.name)
      expect(names).toContain('cherry_knowledge')
      expect(names).toContain('cherry_workspace')
      expect(names).toContain('cherry_skills')
      expect(names).not.toContain('cherry_gen_ui')

      const workspaceLease = headless.leases.find((lease) => lease.name === 'cherry_workspace')!
      const workspaceTools = await listToolsForLease(workspaceLease)
      expect(workspaceTools).not.toContain('memory')
    } finally {
      await headless.dispose()
    }
  })
})
