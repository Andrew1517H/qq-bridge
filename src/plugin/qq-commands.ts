// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * QQ 侧命令：在 QQ 聊天里直接敲的、**只服务这个机器人自己**的命令。
 *
 * 与 DSH 侧的 `/qq` 是两套东西，刻意不合并：
 *
 * - `/qq` 是 DSH 命令（`ctx.commands`）——在 DSH 的输入框里敲，管接入、白名单、配对码；
 * - 这里的命令从 QQ 消息进来，**在桥接核心里就地处理、不进模型**：所以既快又不烧 token，
 *   而且模型永远不会「看到」这条命令（否则它会照着命令再"执行"一次）。
 *
 * 能力刻意收窄成一个白名单：换代、换模型、换思考强度、看状态、打断。运维类命令
 * （allow / revoke / approve / bind）**不在这条路径上**——QQ 侧的文字直接来自外部用户，
 * 把运维面暴露出去没有任何好处。要哪些命令能从这里敲，看下面的 `BOT_COMMANDS` 表，
 * 一眼能读完。
 *
 * 依赖面很窄：桥对象只提供 `config` / `ctx` / `state` / `sessionIdFor` / `forgetChat` /
 * `chatContext` / `isBusy` / `deliver` / `queues` / `lastTurn` / `lastError` / `client`，
 * 模型相关的读写全部走 `sessionController` 服务（见下面的访问器，缺服务时命令照常回复
 * 一句"这个部署改不了模型"，而不是把插件拖崩）。
 */

/** `/help` 的展示顺序（也是命令表的权威列举）。 */
export const BOT_COMMAND_ORDER = ['help', 'status', 'new', 'model', 'think', 'stop']

/**
 * 命令前缀只认半角与全角斜杠。
 *
 * 不认 `!`：QQ 里 `!今天练什么` 这种开头太常见，认了就会把正常聊天当成命令。
 */
const SLASHES = new Set(['/', '／'])

/** 模型目录的缓存时长：让 `/model` 的序号在同一批命令之间保持稳定，也少打几次 provider。 */
const CATALOG_TTL_MS = 5 * 60 * 1000

/** `/model` 一次最多列多少个模型（QQ 里翻长列表没意义）。 */
const MODEL_LIST_LIMIT = 20

/**
 * 解析一条可能的命令。
 *
 * 只做形状判定（前缀 + 非空 + 拆出名字与参数），**不认识的名字照样返回**——
 * 是否处理由调用方按白名单决定，这样"未知命令回提示"与"照旧喂模型"两种策略
 * 都能落在同一个解析结果上。
 * @param text - 入站文本。
 * @returns `{ name, args, line }`，不是命令形状时返回 null。
 */
export function parseBotCommand(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0 || !SLASHES.has(trimmed[0])) return null
  const body = trimmed.slice(1).trim()
  if (body.length === 0) return null
  const [rawName, ...args] = body.split(/\s+/u)
  return { name: rawName.toLowerCase(), args, line: body }
}

/**
 * 这个名字像不像一个（敲错的）命令。
 *
 * 用来决定「未知命令」要不要回提示：`/modle` 该回提示，`/谢谢`、`/今天练什么` 不该
 * ——后者是正常聊天里以斜杠开头的内容，喂给模型才是对的。
 * @param name - 解析出的命令名。
 * @returns 是否按命令对待。
 */
export function looksLikeCommandName(name) {
  return /^[a-z][a-z0-9-]{0,11}$/u.test(String(name ?? ''))
}

/** 取 `sessionController`（可选依赖：没有它只禁用模型相关的命令）。 */
function controllerOf(bridge) {
  const ctx = bridge?.ctx
  if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') return null
  const service = ctx.get('sessionController')
  if (service === null || service === undefined || typeof service.selectModel !== 'function') return null
  return service
}

/** 把异常归一成一句话。 */
function reasonOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 读这个会话当前的模型选择（投影里的 `modelSelection`）。 */
async function readSelection(controller, sessionId) {
  try {
    const projections = await controller.projections({ sessionId })
    const value = projections?.values?.modelSelection
    if (value !== null && typeof value === 'object') return value
  } catch {
    // 读不到就按"未知"处理，让调用方决定怎么提示。
  }
  return null
}

/** 把模型目录摊平成一行一个模型。 */
function flattenCatalog(catalog) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const flat = []
  for (const group of groups) {
    const provider = String(group?.id ?? '')
    const providerName = String(group?.name ?? provider)
    const models = Array.isArray(group?.models) ? group.models : []
    for (const model of models) {
      const efforts = Array.isArray(model?.reasoning?.efforts) ? model.reasoning.efforts : []
      flat.push({
        provider,
        providerName,
        model: String(model?.id ?? ''),
        name: String(model?.name ?? model?.id ?? ''),
        efforts: efforts.map(effort => ({
          id: String(effort?.id ?? ''),
          name: String(effort?.name ?? effort?.id ?? ''),
        })).filter(effort => effort.id.length > 0),
        defaultEffort: typeof model?.reasoning?.defaultEffort === 'string' ? model.reasoning.defaultEffort : null,
      })
    }
  }
  return flat.filter(entry => entry.provider.length > 0 && entry.model.length > 0)
}

/**
 * 读模型目录（带 TTL 缓存；缓存挂在桥对象上，插件重新激活即失效）。
 * @returns `{ flat, error }`——两者不会同时有意义。
 */
async function readCatalog(bridge, controller) {
  const cached = bridge.commandCatalog
  if (cached !== undefined && cached !== null && Date.now() - Number(cached.at ?? 0) < CATALOG_TTL_MS) {
    return { flat: cached.flat, error: null }
  }
  try {
    const catalog = await controller.modelCatalog()
    const flat = flattenCatalog(catalog)
    bridge.commandCatalog = { at: Date.now(), flat }
    return { flat, error: null }
  } catch (error) {
    return { flat: [], error: reasonOf(error) }
  }
}

/** 按序号 / `provider/model` / 模型 id / 名字唯一匹配找一个模型。 */
function findModel(flat, token) {
  const wanted = String(token ?? '').trim().toLowerCase()
  if (wanted.length === 0) return null
  const byFull = flat.find(entry => `${entry.provider}/${entry.model}`.toLowerCase() === wanted)
  if (byFull !== undefined) return byFull
  for (const key of ['model', 'name']) {
    const hits = flat.filter(entry => entry[key].toLowerCase() === wanted)
    if (hits.length === 1) return hits[0]
  }
  const partial = flat.filter(entry =>
    entry.name.toLowerCase().includes(wanted) || entry.model.toLowerCase().includes(wanted))
  return partial.length === 1 ? partial[0] : null
}

/** 按 id 或显示名匹配一个思考强度。 */
function findEffort(entry, token) {
  const wanted = String(token ?? '').trim().toLowerCase()
  if (wanted.length === 0) return null
  return entry.efforts.find(effort =>
    effort.id.toLowerCase() === wanted || effort.name.toLowerCase() === wanted) ?? null
}

/** 一行的当前选择展示文本。 */
function selectionLabel(selection) {
  if (selection === null || selection === undefined) return '（未知）'
  const model = typeof selection.model === 'string' ? selection.model : '?'
  const provider = typeof selection.provider === 'string' ? selection.provider : '?'
  const effort = typeof selection.reasoningEffort === 'string' && selection.reasoningEffort.length > 0
    ? ` ｜ 思考 ${selection.reasoningEffort}`
    : ''
  return `${provider} / ${model}${effort}`
}

/**
 * 写回一个模型选择。
 *
 * 先继承投影里已有的字段（将来 ModelSelection 多出来的键不要被抹掉），再叠加本次要改的：
 * `undefined` = 不动，`null` = **显式删掉这个键**（换到不支持思考档的模型时要真的把
 * `reasoningEffort` 去掉——只"不赋值"会让它从 current 里被继承回来，那是这个函数最容易写错的地方）。
 * @param controller - sessionController 服务。
 * @param sessionId - 会话 id。
 * @param current - 投影里读到的当前选择（可能为 null）。
 * @param next - 本次要改的字段。
 * @returns 服务返回的已安装选择。
 */
async function applySelection(controller, sessionId, current, next) {
  const request = { sessionId }
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    if (typeof current?.[key] === 'string') request[key] = current[key]
  }
  for (const [key, value] of Object.entries(next)) {
    if (value === null) delete request[key]
    else if (value !== undefined) request[key] = value
  }
  if (request.provider === undefined || request.model === undefined) {
    throw new Error('拿不到当前模型，无法只改其中一个字段')
  }
  const result = await controller.selectModel(request)
  return result?.selected ?? request
}

/** `/help` */
async function runHelp({ chat }) {
  const rows = BOT_COMMAND_ORDER.map(name => {
    const definition = BOT_COMMANDS[name]
    return `| /${name} | ${definition.summary} | ${definition.mutation ? '主人' : '全部'} |`
  })
  return [
    '## QQ 指令',
    '| 命令 | 作用 | 谁能用 |',
    '|---|---|---|',
    ...rows,
    '',
    `当前档位：**${chat.tierName}**${chat.tierName === 'owner' ? '' : '（改档位的命令只对主人开放）'}`,
    '运维类（放行、白名单、扫码接入）在 DSH 侧的 /qq，不在 QQ 里。',
  ].join('\n')
}

/** `/status` */
async function runStatus({ bridge, message, chat }) {
  const sessionId = bridge.sessionIdFor(message)
  const controller = controllerOf(bridge)
  let selection = null
  let selectionNote = null
  if (controller === null) selectionNote = '这个部署没有 sessionController 服务'
  else selection = await readSelection(controller, sessionId)
  const client = bridge.client === null || bridge.client === undefined ? null : bridge.client.snapshot?.() ?? null
  const last = bridge.lastTurn
  const rows = [
    ['聊天', chat.key],
    ['权限档', chat.tierName],
    ['工作区', chat.dir],
    ['会话', sessionId],
    ['模型', selection === null ? (selectionNote ?? '（未知）') : selectionLabel(selection)],
    ['gateway', client === null ? '未连接' : `${client.state ?? '?'} ｜ 收 ${client.messagesSeen ?? '?'} / 发 ${client.messagesSent ?? '?'}`],
    ['上一轮', last === null || last === undefined
      ? '（还没有）'
      : `${new Date(Number(last.at ?? 0)).toLocaleTimeString('zh-CN', { hour12: false })} ${last.endReason?.kind ?? '?'} ${Math.round(Number(last.elapsedMs ?? 0) / 100) / 10}s${last.replied === true ? '' : '（无回复文本）'}`],
    ['在跑', bridge.isBusy(chat.key) === true ? '是' : '否'],
  ]
  const lines = ['## 当前状态', '| 项 | 值 |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${v} |`)]
  if (bridge.lastError !== null && bridge.lastError !== undefined) {
    lines.push('', `最近错误：${String(bridge.lastError?.message ?? bridge.lastError).slice(0, 200)}`)
  }
  return lines.join('\n')
}

/** `/new` */
async function runNew({ bridge, message, chat }) {
  if (bridge.isBusy(chat.key) === true) {
    return '这一轮还在跑，先等它结束（或 /stop）再换代——换代会把老会话换成新的，正在跑的那一轮结束时会把它记回来。'
  }
  const previous = bridge.sessionIdFor(message)
  const result = await bridge.forgetChat(chat.key, { detach: true })
  if (result?.ok !== true) return `换代失败：${result?.error ?? '未知原因'}`
  const next = bridge.sessionIdFor(message)
  return [
    `已换代：老会话 ${previous} 的日志留在磁盘上${result.detached === true ? '，已从侧边栏项目里摘掉' : ''}。`,
    `下一条消息会落到新会话 **${next}**（上下文从零）。`,
    '工作区目录与你在库里记的东西（笔记、索引、档案）都不受影响。',
  ].join('\n')
}

/** `/model` */
async function runModel({ bridge, message, chat, args }) {
  const controller = controllerOf(bridge)
  if (controller === null) return '这个部署没有 sessionController 服务，改不了模型。'
  const sessionId = bridge.sessionIdFor(message)
  const { flat, error } = await readCatalog(bridge, controller)
  if (error !== null) return `拿不到模型目录：${error}`
  if (flat.length === 0) return '模型目录是空的：这个部署现在没有可路由的模型。'

  const current = await readSelection(controller, sessionId)
  const token = (args[0] ?? '').trim()

  if (token.length === 0) {
    const shown = flat.slice(0, MODEL_LIST_LIMIT)
    const rows = shown.map((entry, index) => {
      const isCurrent = current !== null && current.provider === entry.provider && current.model === entry.model
      const efforts = entry.efforts.length === 0 ? '—' : entry.efforts.map(effort => effort.id).join('/')
      return `| ${index + 1} | ${isCurrent ? `**${entry.name}**（当前）` : entry.name} | ${entry.provider} | ${efforts} |`
    })
    const lines = [
      '## 可选模型',
      '| # | 模型 | provider | 思考档 |',
      '|---|---|---|---|',
      ...rows,
      '',
      token.length === 0 ? `当前：${selectionLabel(current)}` : '',
      `改：\`/model <序号>\` 或 \`/model <provider/model>\`${flat.length > shown.length ? `（共 ${flat.length} 个，只列前 ${shown.length} 个）` : ''}`,
    ].filter(line => line !== '')
    return lines.join('\n')
  }

  const picked = /^\d+$/u.test(token) ? flat[Number(token) - 1] ?? null : findModel(flat, token)
  if (picked === null) return `没有匹配「${token}」的模型。发 \`/model\` 看编号列表。`

  // 换模型时思考强度怎么办：新模型支持就沿用，不支持就用它的默认档，都没有就显式去掉
  //（`null` = 从请求里删掉这个键，不能只是"不赋值"，否则会从 current 继承回来）。
  const kept = current !== null && typeof current.reasoningEffort === 'string'
    && picked.efforts.some(effort => effort.id === current.reasoningEffort)
    ? current.reasoningEffort
    : null
  const effort = kept ?? picked.defaultEffort ?? null
  try {
    await applySelection(controller, sessionId, current, {
      provider: picked.provider,
      model: picked.model,
      reasoningEffort: effort,
    })
  } catch (error) {
    return `切换失败：${reasonOf(error)}`
  }
  const dropped = current !== null && typeof current.reasoningEffort === 'string' && kept === null
  return [
    `模型已切到 **${picked.provider} / ${picked.model}**${effort === null ? '' : `（思考 ${effort}）`}，下一条消息生效。`,
    dropped ? `原思考档 ${current.reasoningEffort} 这个模型没有，已改用它自己的默认档。` : '',
  ].filter(line => line !== '').join('\n')
}

/** `/think` */
async function runThink({ bridge, message, args }) {
  const controller = controllerOf(bridge)
  if (controller === null) return '这个部署没有 sessionController 服务，改不了思考强度。'
  const sessionId = bridge.sessionIdFor(message)
  const current = await readSelection(controller, sessionId)
  if (current === null || typeof current.provider !== 'string' || typeof current.model !== 'string') {
    return '拿不到这个会话当前的模型；先发一句普通消息让它跑起来，或先 /model 指定一个。'
  }
  const { flat, error } = await readCatalog(bridge, controller)
  if (error !== null) return `拿不到模型目录：${error}`
  const entry = findModel(flat, `${current.provider}/${current.model}`)
  if (entry === null || entry.efforts.length === 0) {
    return `当前模型 ${current.provider}/${current.model} 没有可选的思考强度档。`
  }
  const token = (args[0] ?? '').trim()
  if (token.length === 0) {
    const rows = entry.efforts.map(effort => {
      const isCurrent = effort.id === current.reasoningEffort
      return `| ${isCurrent ? `**${effort.id}**（当前）` : effort.id} | ${effort.name} |`
    })
    return [
      '## 思考强度',
      `当前模型：${current.provider} / ${current.model}`,
      '| 档 | 名称 |',
      '|---|---|',
      ...rows,
      '',
      '改：`/think <档>`',
    ].join('\n')
  }
  const effort = findEffort(entry, token)
  if (effort === null) {
    return `「${token}」不是这个模型的思考档。可选：${entry.efforts.map(item => item.id).join(' / ')}`
  }
  try {
    await applySelection(controller, sessionId, current, { reasoningEffort: effort.id })
  } catch (error) {
    return `切换失败：${reasonOf(error)}`
  }
  return `思考强度已切到 **${effort.id}**（${current.provider} / ${current.model}），下一条消息生效。`
}

/** `/stop` */
async function runStop({ bridge, message, chat }) {
  if (bridge.isBusy(chat.key) !== true) return '当前没有在跑的回合。'
  const controller = controllerOf(bridge)
  if (controller === null || typeof controller.cancel !== 'function') {
    return '这个部署没有 sessionController 服务，打断不了这一轮。'
  }
  try {
    controller.cancel({ sessionId: bridge.sessionIdFor(message) })
  } catch (error) {
    return `打断失败：${reasonOf(error)}`
  }
  return '已请求打断当前回合。'
}

/**
 * 命令表。
 *
 * `mutation: true` 表示会改动这个聊天的状态，只对 `owner` 档开放；
 * `mutation: false` 的命令是否对访客开放由 `commands.guest` 决定。
 */
export const BOT_COMMANDS = {
  help: { mutation: false, summary: '列出可用命令', run: runHelp },
  status: { mutation: false, summary: '档位 / 工作区 / 模型 / 上一轮', run: runStatus },
  new: { mutation: true, summary: '换代：新会话、上下文从零', run: runNew },
  model: { mutation: true, summary: '看或换本会话模型', run: runModel },
  think: { mutation: true, summary: '看或换思考强度', run: runThink },
  stop: { mutation: true, summary: '打断正在跑的回合', run: runStop },
}

/**
 * 执行一条已识别的命令。
 * @param input - `{ bridge, message, chat, command }`。
 * @returns 要发回 QQ 的文本。
 */
export async function executeBotCommand({ bridge, message, chat, command }) {
  const definition = BOT_COMMANDS[command.name]
  if (definition === undefined) throw new Error(`未知命令 ${command.name}`)
  return await definition.run({ bridge, message, chat, args: command.args, command })
}

/** 未知命令的提示文本。 */
export function unknownCommandHint(name) {
  return `未知命令 **/${name}**。发 \`/help\` 看可用命令。`
}
