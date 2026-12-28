import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import {
  buildLocalAgentSkillPromptAppendix,
  expandCustomLocalSkillPrompt,
  prepareLocalAgentSkillMount
} from '../localAgentSkillMount'

describe('prepareLocalAgentSkillMount', () => {
  let root: string
  let agentsDataRoot: string
  let homeDir: string
  let cherrySkillDir: string
  let overrideSkillDir: string

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-skill-mount-'))
    agentsDataRoot = path.join(root, 'agents')
    homeDir = path.join(root, 'home')
    cherrySkillDir = path.join(root, 'cherry-skills', 'react-review')
    overrideSkillDir = path.join(root, 'cherry-skills', 'shared-skill')
    await fs.mkdir(cherrySkillDir, { recursive: true })
    await fs.mkdir(overrideSkillDir, { recursive: true })
    await fs.writeFile(path.join(cherrySkillDir, 'SKILL.md'), '# Cherry React Review', 'utf8')
    await fs.writeFile(path.join(overrideSkillDir, 'SKILL.md'), '# Cherry Override', 'utf8')
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('returns none when no skills are attached', async () => {
    await expect(
      prepareLocalAgentSkillMount({
        agentId: 'agent-1',
        presetId: 'claude',
        baseEnv: {},
        skills: [],
        agentsDataRoot,
        homeDir
      })
    ).resolves.toEqual({ mode: 'none' })
  })

  it('stages a Claude local plugin directory and prunes stale links', async () => {
    const staleDir = path.join(agentsDataRoot, 'agent-claude', 'local-skill-plugin', 'skills', 'stale-skill')
    await fs.mkdir(staleDir, { recursive: true })

    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-claude',
      presetId: 'claude',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(result.mode).toBe('claude-plugin')
    if (result.mode !== 'claude-plugin') return
    const manifest = JSON.parse(
      await fs.readFile(path.join(result.pluginPath, '.claude-plugin', 'plugin.json'), 'utf8')
    )
    expect(manifest.name).toBe('cherry-agent-skills')
    const entries = await fs.readdir(path.join(result.pluginPath, 'skills'))
    expect(entries).toEqual(['react-review'])
    expect(await fs.readFile(path.join(result.pluginPath, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
  })

  it('builds a CODEX_HOME overlay merging native and Cherry skills with Cherry override precedence', async () => {
    const realCodexHome = path.join(homeDir, '.codex')
    const nativeSharedSkill = path.join(realCodexHome, 'skills', 'shared-skill')
    const nativeOnlySkill = path.join(realCodexHome, 'skills', 'native-only')
    await fs.mkdir(nativeSharedSkill, { recursive: true })
    await fs.mkdir(nativeOnlySkill, { recursive: true })
    await fs.writeFile(path.join(realCodexHome, 'auth.json'), '{"token":"abc"}', 'utf8')
    await fs.writeFile(path.join(nativeSharedSkill, 'SKILL.md'), '# Native Shared', 'utf8')
    await fs.writeFile(path.join(nativeOnlySkill, 'SKILL.md'), '# Native Only', 'utf8')

    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-codex',
      presetId: 'codex',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        },
        {
          id: 's2',
          name: 'Shared Skill',
          folderName: 'shared-skill',
          description: 'Override native skill',
          directory: overrideSkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })

    expect(result.mode).toBe('home-overlay')
    if (result.mode !== 'home-overlay') return
    const overlayHome = result.envOverrides.CODEX_HOME
    expect(overlayHome).toBeTruthy()
    expect(await fs.readFile(path.join(overlayHome, 'auth.json'), 'utf8')).toBe('{"token":"abc"}')
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'native-only', 'SKILL.md'), 'utf8')).toBe('# Native Only')
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'react-review', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry React Review'
    )
    expect(await fs.readFile(path.join(overlayHome, 'skills', 'shared-skill', 'SKILL.md'), 'utf8')).toBe(
      '# Cherry Override'
    )
  })

  it('falls back to MCP skills bridge for presets without a native skillMount spec', async () => {
    const result = await prepareLocalAgentSkillMount({
      agentId: 'agent-acp',
      presetId: 'devin',
      baseEnv: {},
      skills: [
        {
          id: 's1',
          name: 'React Review',
          folderName: 'react-review',
          description: 'Review React code',
          directory: cherrySkillDir
        }
      ],
      agentsDataRoot,
      homeDir
    })
    expect(result).toEqual({ mode: 'fallback', reason: 'no-native-mount-spec' })

    const appendix = buildLocalAgentSkillPromptAppendix([
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      }
    ])
    expect(appendix).toContain('<attached_skills>')
    expect(appendix).toContain('cherry_skills')
    expect(appendix).toContain('React Review')
  })

  it('expands slash commands and composer skill chips for bridge and native modes and skips unmatched skills', async () => {
    const attached = [
      {
        id: 's1',
        name: 'React Review',
        folderName: 'react-review',
        description: 'Review React code',
        directory: cherrySkillDir
      }
    ]
    const makeMessage = (text: string, metadata?: Record<string, unknown>) =>
      ({
        id: 'm1',
        role: 'user',
        data: { parts: [{ type: 'text', text, ...(metadata ? { providerMetadata: metadata } : {}) }] }
      }) as unknown as AgentSessionMessageEntity

    const firstText = (message: AgentSessionMessageEntity) => {
      const part = message.data.parts?.[0]
      if (!part || part.type !== 'text') throw new Error('Expected text part')
      return part.text
    }

    const slashBridge = await expandCustomLocalSkillPrompt(
      makeMessage('/skill:react-review check hooks'),
      attached,
      true
    )
    expect(firstText(slashBridge)).toContain('`cherry_skills` MCP server')
    expect(firstText(slashBridge)).toContain('"react-review"')
    expect(firstText(slashBridge)).toContain('check hooks')

    const slashNative = await expandCustomLocalSkillPrompt(
      makeMessage('/skill:react-review check hooks'),
      attached,
      false
    )
    expect(firstText(slashNative)).toContain(JSON.stringify(path.join(cherrySkillDir, 'SKILL.md')))
    expect(firstText(slashNative)).toContain('check hooks')

    const chipMessage = makeMessage('Use /react-review here', {
      cherry: {
        composer: {
          version: 1,
          tokens: [
            {
              index: 0,
              kind: 'skill',
              id: 'skill:react-review',
              label: 'React Review',
              promptText: '/react-review',
              textOffset: 4
            }
          ]
        }
      }
    })
    const chipBridge = await expandCustomLocalSkillPrompt(chipMessage, attached, true)
    expect(firstText(chipBridge)).toContain('`cherry_skills` MCP server')
    expect(firstText(chipBridge)).toContain('Use ')
    expect(firstText(chipBridge)).toContain(' here')

    const chipNative = await expandCustomLocalSkillPrompt(chipMessage, attached, false)
    expect(firstText(chipNative)).toContain(JSON.stringify(path.join(cherrySkillDir, 'SKILL.md')))

    const unmatched = makeMessage('/skill:workspace-only run')
    await expect(expandCustomLocalSkillPrompt(unmatched, attached, true)).resolves.toBe(unmatched)
  })
})
