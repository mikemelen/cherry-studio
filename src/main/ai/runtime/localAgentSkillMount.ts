import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { application } from '@application'
import { buildSkillCommandPrompt, skillCommand, type RuntimeSkillCommand } from '@cherrystudio/agent-runtime'
import { loggerService } from '@logger'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import { skillService } from '@main/ai/skills/SkillService'
import { findSkillMdPath } from '@main/utils/markdownParser'
import { isAgentSkillName, parseAgentSlashCommand } from '@shared/ai/agentSessionSlashCommands'
import { getLocalAgentPreset } from '@shared/ai/localAgent'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'

import { expandComposerSkillChips } from './skillCommands'

const logger = loggerService.withContext('LocalAgentSkillMount')

export type LocalAgentSkillMountResult =
  | { mode: 'none' }
  | { mode: 'claude-plugin'; pluginPath: string }
  | { mode: 'home-overlay'; envOverrides: Record<string, string> }
  | { mode: 'fallback'; reason: string }

function symlinkType(isDirectory: boolean): 'junction' | 'dir' | 'file' {
  if (process.platform === 'win32') return isDirectory ? 'junction' : 'file'
  return isDirectory ? 'dir' : 'file'
}

async function ensureSymlink(target: string, linkPath: string, isDirectory: boolean): Promise<void> {
  try {
    const stat = await fs.lstat(linkPath)
    if (stat.isSymbolicLink()) {
      const existing = await fs.readlink(linkPath)
      if (path.resolve(path.dirname(linkPath), existing) === path.resolve(target)) return
    }
    await fs.rm(linkPath, { recursive: true, force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  await fs.symlink(target, linkPath, symlinkType(isDirectory))
}

async function pruneDirEntries(dir: string, keep: ReadonlySet<string>): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) {
    if (keep.has(entry.name)) continue
    await fs.rm(path.join(dir, entry.name), { recursive: true, force: true })
  }
}

function isSymlinkPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EPERM' || code === 'EACCES'
}

/** Resolve all globally-enabled and agent-enabled Cherry skills for a custom local Agent. */
export async function resolveCustomLocalAgentSkills(agentId: string): Promise<AttachedLocalSkillDescriptor[]> {
  const skills = await skillService.list({ agentId })
  return skills
    .filter((skill) => skill.isEnabled)
    .map((skill) => ({
      id: skill.id,
      name: skill.name,
      folderName: skill.folderName,
      description: skill.description ?? '',
      directory: skillService.getInstalledSkillDirectory(skill)
    }))
}

/** Stage native skill mounts (Claude local plugin or HOME overlay) or fall back to the MCP skills bridge. */
export async function prepareLocalAgentSkillMount({
  agentId,
  presetId,
  baseEnv,
  skills,
  agentsDataRoot,
  homeDir = os.homedir()
}: {
  agentId: string
  presetId: string | undefined
  baseEnv: Readonly<Record<string, string | undefined>>
  skills: readonly AttachedLocalSkillDescriptor[]
  agentsDataRoot?: string
  homeDir?: string
}): Promise<LocalAgentSkillMountResult> {
  if (skills.length === 0) return { mode: 'none' }
  const preset = getLocalAgentPreset(presetId)
  const spec = preset?.skillMount
  if (!spec) return { mode: 'fallback', reason: 'no-native-mount-spec' }

  const dataRoot = agentsDataRoot ?? application.getPath('feature.agents.data')
  try {
    if (spec.kind === 'claude-plugin') {
      const pluginPath = path.join(dataRoot, agentId, 'local-skill-plugin')
      const manifestDir = path.join(pluginPath, '.claude-plugin')
      const skillsDir = path.join(pluginPath, 'skills')
      await fs.mkdir(manifestDir, { recursive: true })
      await fs.mkdir(skillsDir, { recursive: true })
      await fs.writeFile(
        path.join(manifestDir, 'plugin.json'),
        `${JSON.stringify({ name: 'cherry-agent-skills' }, null, 2)}\n`,
        'utf8'
      )
      const keep = new Set<string>()
      for (const skill of skills) {
        keep.add(skill.folderName)
        await ensureSymlink(skill.directory, path.join(skillsDir, skill.folderName), true)
      }
      await pruneDirEntries(skillsDir, keep)
      return { mode: 'claude-plugin', pluginPath }
    }

    const envHome = baseEnv[spec.envVar]?.trim()
    const realHome = envHome || path.join(homeDir, ...spec.defaultHomeSegments)
    const overlayRoot = path.join(dataRoot, agentId, `home-overlay-${spec.envVar.toLowerCase()}`)
    const overlaySkillsDir = path.join(overlayRoot, spec.skillsSubdir)
    await fs.mkdir(overlaySkillsDir, { recursive: true })

    // Mirror top-level entries from realHome (auth, config, sessions) except the skills subdir.
    const keepTopLevel = new Set<string>([spec.skillsSubdir])
    try {
      const dirents = await fs.readdir(realHome, { withFileTypes: true })
      for (const entry of dirents) {
        if (entry.name === spec.skillsSubdir) continue
        keepTopLevel.add(entry.name)
        await ensureSymlink(path.join(realHome, entry.name), path.join(overlayRoot, entry.name), entry.isDirectory())
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await pruneDirEntries(overlayRoot, keepTopLevel)

    // Merge real native skills first, then let explicit Cherry selections override same-named entries.
    const keepSkills = new Set<string>()
    const realSkillsDir = path.join(realHome, spec.skillsSubdir)
    try {
      const nativeEntries = await fs.readdir(realSkillsDir, { withFileTypes: true })
      for (const entry of nativeEntries) {
        keepSkills.add(entry.name)
        await ensureSymlink(
          path.join(realSkillsDir, entry.name),
          path.join(overlaySkillsDir, entry.name),
          entry.isDirectory()
        )
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    for (const skill of skills) {
      keepSkills.add(skill.folderName)
      await ensureSymlink(skill.directory, path.join(overlaySkillsDir, skill.folderName), true)
    }
    await pruneDirEntries(overlaySkillsDir, keepSkills)

    return { mode: 'home-overlay', envOverrides: { [spec.envVar]: overlayRoot } }
  } catch (error) {
    if (isSymlinkPermissionError(error)) {
      logger.warn('Falling back to MCP skills bridge due to symlink permissions', { agentId, presetId, error })
      return { mode: 'fallback', reason: 'symlink-permission' }
    }
    logger.warn('Falling back to MCP skills bridge after native mount failure', { agentId, presetId, error })
    return { mode: 'fallback', reason: 'mount-error' }
  }
}

/** Build a compact system-prompt appendix directing a local Agent to read attached skills via `cherry_skills`. */
export function buildLocalAgentSkillPromptAppendix(skills: readonly AttachedLocalSkillDescriptor[]): string {
  if (skills.length === 0) return ''
  const lines = skills.map((skill) => {
    const desc = skill.description.trim()
    return desc
      ? `- **${skill.name}** (\`${skill.folderName}\`): ${desc}`
      : `- **${skill.name}** (\`${skill.folderName}\`)`
  })
  return [
    '<attached_skills>',
    'The following Cherry Studio skills are attached to this Agent profile.',
    'When a task matches a skill, call the `cherry_skills` MCP server (`read_skill` and, if needed, `read_skill_file`) to load its instructions and supporting files before proceeding:',
    ...lines,
    '</attached_skills>'
  ].join('\n')
}

function buildCustomLocalSkillBridgePrompt(folderName: string, args: string): string {
  const instruction = `Use the \`cherry_skills\` MCP server (\`read_skill\` with name ${JSON.stringify(folderName)}, and \`read_skill_file\` if needed) to load the Skill instructions and follow them for this request.`
  return args ? `${instruction}\n\n${args}` : instruction
}

/** List Cherry-attached skills as offline `/skill:<folderName>` commands for a custom local Agent. */
export async function listCustomLocalAgentSkillCommands(agentId: string): Promise<RuntimeSkillCommand[]> {
  const skills = await resolveCustomLocalAgentSkills(agentId)
  const seen = new Set<string>()
  const commands: RuntimeSkillCommand[] = []
  for (const skill of skills) {
    const skillMdPath = await findSkillMdPath(skill.directory)
    if (!skillMdPath) continue
    const command = skillCommand({
      name: skill.folderName,
      description: skill.description,
      filePath: skillMdPath
    })
    if (!command || seen.has(command.name)) continue
    seen.add(command.name)
    commands.push(command)
  }
  return commands
}

/** Expand `/skill:<folderName>` slash commands and composer skill chips for Cherry-attached local Agent skills. */
export async function expandCustomLocalSkillPrompt(
  message: AgentSessionMessageEntity,
  attachedSkills: readonly AttachedLocalSkillDescriptor[] | undefined,
  useSkillBridge: boolean
): Promise<AgentSessionMessageEntity> {
  if (!attachedSkills?.length || message.delivery || !message.data.parts?.length) return message

  const byFolderName = new Map(attachedSkills.map((skill) => [skill.folderName, skill]))
  const formatForSkill = async (skill: AttachedLocalSkillDescriptor, args: string): Promise<string | undefined> => {
    if (useSkillBridge) return buildCustomLocalSkillBridgePrompt(skill.folderName, args)
    const skillMdPath = await findSkillMdPath(skill.directory)
    return skillMdPath ? buildSkillCommandPrompt(skillMdPath, args) : undefined
  }

  let current = message
  const first = current.data.parts?.find((part) => part.type === 'text')
  const invocation = first && parseAgentSlashCommand(first.text)
  if (invocation && isAgentSkillName(invocation.name)) {
    const skill = byFolderName.get(invocation.name.slice('skill:'.length))
    const expanded = skill ? await formatForSkill(skill, invocation.args) : undefined
    if (expanded && first && current.data.parts) {
      current = {
        ...current,
        data: {
          ...current.data,
          parts: current.data.parts.map((part) => (part === first ? { ...first, text: expanded } : part))
        }
      }
    }
  }

  return expandComposerSkillChips(
    current,
    async () => async (folderName) => {
      const skill = byFolderName.get(folderName)
      if (!skill) return undefined
      if (useSkillBridge) return skill.folderName
      return (await findSkillMdPath(skill.directory)) ?? undefined
    },
    (descriptor) =>
      useSkillBridge ? buildCustomLocalSkillBridgePrompt(descriptor, '') : buildSkillCommandPrompt(descriptor, '')
  )
}
