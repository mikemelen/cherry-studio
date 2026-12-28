# Agent Note：自定义本地运行时智能体档案与能力叠加

Status: implemented

[English](2026-12-28-local-agent-custom-runtime.md) | 中文

## Problem

本地 CLI 智能体（Claude Code、Codex、OpenCode / Antigravity / Devin 等 ACP harness 以及 Cursor）此前只能以每个预设一个自动创建的单例形式存在。在 Cherry Studio 中创建自定义智能体时，用户只能选择内置运行时（如 `pi-durable`、`claude-code`），无法把系统提示词、记忆文件、回复语言、环境变量、知识库、技能、MCP 服务、频道和定时任务叠加到本地 CLI 运行时之上。

编辑自定义或自动创建的本地智能体也与标准 Cherry 智能体不一致：弹窗缺少完整能力对齐且保留了运行时设置跳转而非只读运行时标识，自定义本地智能体无法使用区别于预设单例的独立头像，且会话顶部栏在侧边栏展开时隐藏了当前智能体底层的具体本地运行时预设。

## Decision

复用现有的 N:1 `agent_provider` / `agent_provider_binding` 数据模型，在不引入任何数据库迁移的前提下解耦自定义智能体创建与能力档案配置。底层 provider/binding 架构参见 [Desktop agent runtime capabilities](../architecture/2026-11-26-desktop-agent-runtime-capabilities.md)。

1. **数据模型与共享能力（`configuration.local_profile: true`）。** 自动创建的本地单例保留其确定性预设 ID、`LocalAgentIcon` 标识以及原有默认技能逻辑。用户创建的自定义本地运行时智能体获得独立的 UUIDv4 身份、数据目录和不可变标记 `configuration.local_profile: true`，通过 N:1 `agent_provider_binding` 行共享所选的 `agent_provider`。创建新绑定时会从同一 provider 的已有绑定继承 `model` 和 `browserControl`，且不会覆盖兄弟智能体。本地智能体开放可写的 Cherry 能力字段（`instructions`、`mcps`、`knowledgeBaseIds`、`skillIds`、`disabledTools`、`configuration.env_vars`、`configuration.language`），同时继续禁止写入 `model`、`planModel`、`smallModel` 和 `scheduler_enabled`。
2. **无损 MCP 桥接与原生技能挂载。** `LocalAgentMcpBridgeService` 通过 `issueServerLease` 泛化按会话鉴权的回环 HTTP 租约。`localAgentCapabilityBridge` 挂载已启用的 Cherry 内置领域 MCP 服务（遵循 `disabledTools`，在无头运行中排除 `gen_ui`）、用户附加的 `agent.mcps` 以及带 `realpath` 边界校验的 `cherry_skills` 服务（提供 `list_skills`、`read_skill`、`read_skill_file`，单文件上限 256 KB）。原生技能挂载为 Claude 生成本地 SDK 插件（`plugins: [{ type: 'local', path }]`）、为 Codex 生成 `CODEX_HOME` 符号链接叠加目录，均不修改用户真实的 CLI 主目录；缺少原生叠加机制的运行时回退到 `cherry_skills` 与提示词附录。
3. **运行时协议接入与实时对账。** `LocalRuntimeDriver` 以及 Claude Code、Codex、ACP 和 Cursor 适配器在交互式和定时任务回合中注入解析后的系统指令、`<agent_identity>` 记忆快照（当 `SOUL.md`、`USER.md` 或 `memory/FACT.md` 存在时）、回复语言、非侵入式 `env_vars`、桥接 MCP 租约和挂载技能。不支持 HTTP MCP 的 ACP 对端回退至 stdio HTTP MCP shim；不支持原生 `systemPrompt` 的对端仅在显式开启 `allowSystemPromptFallback` 且非恢复会话时回退至首轮 `<agent_instructions>` 块。`computeLocalAgentProfileSignature` 跟踪档案变化，在签名变动时自动对账空闲连接并使斜杠命令缓存失效。
4. **创建向导与统一编辑弹窗对齐。** 智能体创建向导新增显式的“运行时引擎”选择器，列出“默认”选项以及已启用的本地 CLI 预设；选择本地运行时时隐藏通用模型与权限控件，同时保留带本地继承提示的完整 7 步能力向导，且不在结果页渲染空模型徽章。自定义本地智能体和自动创建的本地单例均打开 `AgentEditDialog`，顶部展示只读本地运行时徽章（不支持动态切换运行时），并提供除计算机控制外的完整能力配置对齐。
5. **头像区分与顶部栏常驻运行时徽章。** 自动创建的本地单例在应用内与远程访问中保留 `LocalAgentIcon`，自定义本地运行时智能体渲染其配置的 Cherry IP、emoji 或上传头像。会话顶部栏即使在智能体侧边栏展开时也始终展示当前智能体选择器及其具体的本地运行时预设标识（而非泛化的“本地”标签）。

## Alternatives considered

- 为自定义本地档案新增数据库表或迁移。否决：`agent_provider_binding` 已经支持多个智能体 N:1 绑定到同一 `agent_provider`，通过 `configuration.local_profile: true` 即可清晰区分自定义档案且无迁移风险。
- 直接复制或修改用户原生的 `~/.codex` 或 `~/.claude` 目录。否决：这会污染或损坏用户的 CLI 状态；Claude 本地插件、`CODEX_HOME` 符号链接叠加目录和回环 `cherry_skills` MCP 桥接可保持原生环境完整。
- 允许在 `AgentEditDialog` 内动态切换运行时。否决：在会话中途切换不兼容的 harness 会破坏恢复语义，且按智能体/项目分组已能清晰隔离会话。
- 在 `sessionCapabilities.systemPrompt` 缺失时无条件将 ACP `systemPrompt` 吞并到首轮用户消息。否决：直接调用 `connectAcp` 的调用方仍需保留协议能力拒绝契约，除非显式开启回退开关。

## Consequences

- 多个自定义本地运行时智能体可共享同一已配置的 CLI provider，无需重复登录或覆盖兄弟智能体配置，且无需数据库迁移。
- 桥接的领域 MCP 工具依赖 CLI 支持按会话 HTTP MCP 或 stdio HTTP shim；拒绝按会话 `mcpServers` 的 harness 会优雅降级而不阻断回合。
- 对缺少原生 `systemPrompt` 的 ACP 对端，首轮 `<agent_instructions>` 回退仅作用于新建会话（`!resume`）；恢复的旧会话在重新发起前沿用原有原生上下文。
- `CODEX_HOME` 符号链接叠加目录隔离在 Cherry 托管的智能体启动叠加存储中，不修改用户真实 CLI 主目录。

## Verification

- AC1 — `src/shared/ai/__tests__/agentCreateCommand.test.ts`、`src/main/ai/agents/__tests__/createAgent.test.ts` 与 `src/main/data/services/__tests__/AgentService.customLocal.test.ts`（第 2 层）：已验证 N:1 共享 `agent_provider`、继承 `nativeModel`/`browserControl`、删除保留兄弟智能体、可写 Cherry 能力字段、base 与 custom 默认技能启用差异以及 `local_profile` 不可变校验。
- AC2 — `src/main/ai/mcp/__tests__/LocalAgentMcpBridgeService.test.ts`、`src/main/ai/mcp/servers/__tests__/localAgentSkillsServer.test.ts`、`src/main/ai/mcp/__tests__/localAgentCapabilityBridge.test.ts` 与 `src/main/ai/runtime/__tests__/localAgentSkillMount.test.ts`（第 3 层）：已验证回环 HTTP 租约、领域/用户/`cherry_skills` 桥接、无头排除 `gen_ui`、`realpath` 逃逸拒绝、Claude/Codex 技能挂载以及斜杠命令与芯片展开。
- AC3 — `src/main/data/services/__tests__/LocalAgent.test.ts`、`src/main/ai/runtime/acp/__tests__/AcpConnection.customProfile.test.ts`、`src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts`、`src/main/ai/runtime/codex/__tests__/CodexSessionHost.test.ts`、`src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts` 与 `src/main/ai/runtime/__tests__/connections.test.ts`（第 4 层，381/381 通过）：已验证 `env_vars` 合并、`<agent_identity>` 快照、回复语言、ACP HTTP/stdio 与 `allowSystemPromptFallback` 开关、Codex `mcpToolCall` 规范化以及 `computeLocalAgentProfileSignature` 失效。
- AC4 — `src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/BasicInfoStep.test.tsx` 与 `src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx`（第 5 层，79/79 通过）及隔离 Electron 截图：已验证运行时引擎选择器、本地运行时隐藏模型/权限控件、7 步继承提示以及结果页无空模型徽章。
- AC5 — `src/renderer/components/resourceCatalog/dialogs/edit/__tests__/ResourceEditDialogHost.test.tsx`（第 5 层，8/8 通过）及隔离 Electron 截图：已验证自定义与自动创建的本地智能体均打开 `AgentEditDialog`，展示只读本地运行时徽章及除计算机控制外的完整能力对齐。
- AC6 — `src/main/services/remoteAccess/__tests__/localAgentAvatars.test.ts`、`src/renderer/components/chat/resourceList/base/__tests__/resourceEntityIcon.test.tsx` 与 `src/renderer/pages/agents/__tests__/AgentChatWorkspaceIdentity.test.tsx`（第 6 层）及隔离 Electron 截图：已验证 base `LocalAgentIcon` 与自定义头像区分以及顶部栏常驻智能体选择器与具体本地运行时预设徽章。
