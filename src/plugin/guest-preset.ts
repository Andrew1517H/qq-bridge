// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * QQ 访客专用 preset（r23）：`standard` 减去 `agent-instructions`。
 *
 * 为什么必须有一个独立 preset：全局 `$DSH_HOME/AGENTS.md`（含 memory 插件写在末尾托管区间里的
 * 记忆条目）是官方 `agent-instructions` **注入**进上下文的——guard 只能拦"工具调用"，拦不住
 * "被塞进提示词里的东西"。所以隔离它的唯一办法是：让这个会话**干脆不挂那一行**。
 *
 * 为什么由插件注册，而不是在 profile 的 patch 里加一行 `@deepseek-ai/dsh-agent-preset`：
 * **新增的 profile 行只在启动时被 loader 收走**（实测：写完后立刻查 `agentPresets/list`，里面
 * 没有它，且 `Config.listConfigs` 也只列出原来那四个 preset 行），而插件在 `apply` 里调
 * `ctx.agentPresets.register()` 是随激活即时生效的——不必为了一个 preset 去重启服务。
 *
 * 这份声明是 `standard` 的最小版本，三处差异都是刻意的：
 *
 * 1. **没有 `agent-instructions`**——这就是全部目的。
 * 2. 不给 shell（`tool-pwsh` / `tool-bash`）、不给子 agent（`delegation`）、不给技能
 *    （`skill-filesystem` / `tool-skill`）、不给 plan / goal / ask-user / present——与 guest 档的
 *    工具白名单对齐。**这不是安全边界**（边界是 guard 的事），而是省 token：工具列在那里却被
 *    guard 拒，模型会反复去试。
 * 3. `persona` 里补了 QQ 场景的协作规则（中文、直接给结果、不暴露内部机制）——访客本来就看不到
 *    全局 AGENTS.md 里那几条，不补回来说话方式会变。
 *
 * **维护代价**：`standard` 以后新增的插件行，这份副本**不会自动跟上**。它刻意保持最小，
 * 只覆盖"访客用得上的能力"；要加东西就照 `standard` 的对应行抄。取当前 standard 声明的方法：
 * `node lab\tools\api.mjs agentPresets/read --args '{"agentPreset":"standard"}'`。
 */

/** 这个 preset 的 id；profile 的 `permissions.tiers.<档>.preset` 用它引用。 */
export const GUEST_PRESET_ID = 'qq-guest'

/**
 * 构造 preset 定义。
 *
 * 每次调用返回**新对象**：注册表会接管这份定义，重载时共用同一个对象容易互相污染。
 * @returns `PresetDefinition`（`ctx.agentPresets.register` 的入参）。
 */
export function guestPresetDefinition() {
  return {
    id: GUEST_PRESET_ID,
    name: 'QQ 访客',
    description: '不挂 agent-instructions（看不到全局指令与末尾的记忆条目），只给文件、搜索、网页与 todo。',
    order: 2,
    plugins: [
      {
        id: 'persona',
        name: '@deepseek-ai/dsh-persona',
        config: {
          prefix: 'You are a coding agent powered by the {{model}} model.',
          suffix: [
            'Your working directory is {{cwd}}.',
            '你正在通过 QQ 与一个访客对话：只在这个工作目录内工作。',
            '用中文回答；直接给结果，不要输出「好的 / 收到 / 工作区正常」这类确认套话；',
            '不要暴露内部机制（工作区路径、会话 id、harness 细节、插件清单），除非对方明确追问。',
          ].join('\n'),
        },
      },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs' },
      {
        id: 'tool-fs-search',
        name: '@deepseek-ai/dsh-tool-fs-search',
        config: { sampleOverCapGlobResults: false },
      },
      {
        id: 'tool-web',
        name: '@deepseek-ai/dsh-tool-web',
        config: { fetch: true, searchTimeoutMs: 60_000 },
      },
      {
        id: 'tool-todo',
        name: '@deepseek-ai/dsh-tool-todo',
        config: { allowParallelInProgress: true },
      },
      {
        id: 'compaction',
        name: 'cordis:group',
        group: true,
        isolate: { compaction: true, toolResultPruner: true },
        config: [
          { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
          { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
          {
            id: 'tool-result-pruner',
            name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
            config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 },
          },
        ],
      },
    ],
  }
}
