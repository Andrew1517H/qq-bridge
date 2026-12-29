// @ts-nocheck — legacy plugin path-config layer (runtime-validated, no external YAML dependency).
/**
 * Unified path configuration for the DSH plugin.
 *
 * - Path templates understand ${dshHome}, ${home}, ${configDir}, ${instanceRoot} and the
 *   other path-field names (upper-case aliases such as ${DSH_HOME} / ${SHARED_WORKSPACE} work too).
 * - "~" is expanded at the start of a path.
 * - Relative values are resolved against the directory containing the instance config file.
 * - The instance config file defaults to <dshHome>/qq-bridge/instance.yaml (or .yml / .json);
 *   QQ_BRIDGE_INSTANCE_CONFIG can point at an explicit file outside the repository.
 * - Priority for path fields: environment overrides (DSH_HOME, QQ_BRIDGE_INSTANCE_ROOT /
 *   INSTANCE_ROOT) > instance config file > plugin profile config > safe built-in defaults.
 *   The instance file also deep-merges non-path plugin settings over the profile.
 * - Resolved paths are still checked by tenancy's shared-workspace validation and permission guards.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

/** Environment variable pointing at an external instance config file. */
export const INSTANCE_CONFIG_ENV = 'QQ_BRIDGE_INSTANCE_CONFIG'
/** Environment variables overriding the instance root. */
export const INSTANCE_ROOT_ENVS = ['QQ_BRIDGE_INSTANCE_ROOT', 'INSTANCE_ROOT']
/** Default relative subdirectory for mapped OneBot history inside a chat workspace. */
export const DEFAULT_CHAT_HISTORY_DIR = 'chat-history/onebot'

/** Top-level path fields resolved by {@link preparePathConfig} (except dshHome/instanceRoot). */
export const PATH_FIELDS = [
  'dataRoot',
  'settingsFile',
  'legacySettingsFile',
  'stateFile',
  'archiveDir',
  'legacyArchiveDir',
  'mediaDir',
  'workspacePath',
  'workspaceRoot',
  'workspaceTemplateDir',
  'sharedWorkspacePath',
]

/** All top-level path fields exposed by the plugin config. */
export const ALL_PATH_FIELDS = ['dshHome', 'instanceRoot', ...PATH_FIELDS, 'chatHistoryDir']

/**
 * Safe built-in defaults. They contain only field names and relative subpaths / placeholders,
 * never a real machine path. workspaceRoot falls back to workspacePath when not configured.
 */
export const DEFAULT_PATH_TEMPLATES = Object.freeze({
  dataRoot: '${dshHome}/qq-bridge',
  settingsFile: '${dataRoot}/onebot-settings.json',
  legacySettingsFile: '${dataRoot}/llbot-settings.json',
  stateFile: '${dataRoot}/state.json',
  archiveDir: '${dataRoot}/onebot',
  legacyArchiveDir: '${dataRoot}/llbot',
  mediaDir: '${archiveDir}/media',
  workspacePath: '${instanceRoot}/workspace',
  workspaceRoot: '${instanceRoot}/workspaces',
  workspaceTemplateDir: '',
  sharedWorkspacePath: '',
})

/** Error raised for malformed path values/config files; messages name the offending field. */
export class PathConfigError extends Error {
  constructor(message, field = '', code = 'PATH_CONFIG') {
    super(message)
    this.name = 'PathConfigError'
    this.field = field
    this.code = code
  }
}

const VARIABLE_ALIASES = {
  dshhome: 'dshHome',
  home: 'home',
  configdir: 'configDir',
  instanceroot: 'instanceRoot',
  dataroot: 'dataRoot',
  settingsfile: 'settingsFile',
  legacysettingsfile: 'legacySettingsFile',
  statefile: 'stateFile',
  archivedir: 'archiveDir',
  legacyarchivedir: 'legacyArchiveDir',
  mediadir: 'mediaDir',
  workspacepath: 'workspacePath',
  workspaceroot: 'workspaceRoot',
  workspacetemplatedir: 'workspaceTemplateDir',
  sharedworkspacepath: 'sharedWorkspacePath',
  sharedworkspace: 'sharedWorkspacePath',
  chathistorydir: 'chatHistoryDir',
}

function normalizeVariableKey(name) {
  return String(name ?? '').replace(/[^A-Za-z0-9]/gu, '').toLowerCase()
}

function canonicalVariableName(name) {
  return VARIABLE_ALIASES[normalizeVariableKey(name)] ?? null
}

function lookupTemplateVariable(name, variables, field) {
  const canonical = canonicalVariableName(name)
  if (canonical === null) {
    throw new PathConfigError(`${labelFor(field)} 使用了未定义路径变量 \${${name}}`, field, 'UNDEFINED_VARIABLE')
  }
  let value
  if (typeof variables === 'function') {
    value = variables(canonical)
  } else if (variables !== null && typeof variables === 'object') {
    if (typeof variables[canonical] === 'string') value = variables[canonical]
    else {
      const wanted = normalizeVariableKey(canonical)
      for (const [key, candidate] of Object.entries(variables)) {
        if (normalizeVariableKey(key) === wanted) { value = candidate; break }
      }
    }
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PathConfigError(`${labelFor(field)} 使用了未定义路径变量 \${${name}}`, field, 'UNDEFINED_VARIABLE')
  }
  return value
}

function labelFor(field) {
  return field ? `路径字段 ${field}` : '路径'
}

/**
 * Expand a path template and return an absolute normalized path.
 *
 * Supported variables: ${dshHome}, ${home}, ${configDir}, ${instanceRoot} plus all path-field
 * names and case/underscore-insensitive aliases (e.g. ${DSH_HOME}, ${SHARED_WORKSPACE}).
 * "~" / "~/..." uses ${home}. Relative values need an absolute baseDir (the config file directory).
 *
 * @param value - raw template value.
 * @param variables - plain object or function (canonical name -> string) supplying variables.
 * @param options - { field, baseDir, allowEmpty, label }
 * @returns absolute resolved path.
 */
export function expandPathTemplate(value, variables, options = {}) {
  const field = options.field ?? 'path'
  const label = options.label ?? labelFor(field)
  const baseDir = options.baseDir
  const raw = typeof value === 'string' ? value.trim() : String(value ?? '').trim()
  if (raw.length === 0) {
    if (options.allowEmpty === true) return ''
    throw new PathConfigError(`${label} 不能为空`, field, 'EMPTY_PATH')
  }
  if (baseDir !== undefined && baseDir !== null && !isAbsolute(String(baseDir))) {
    throw new PathConfigError(`${label} 的相对路径基准目录不是绝对路径：${String(baseDir)}`, field, 'INVALID_BASE')
  }
  let expanded = raw.replace(/\$\{([^}]*)\}/gu, (_match, name) => lookupTemplateVariable(name, variables, field))
  if (expanded.includes('${')) {
    throw new PathConfigError(`${label} 的路径变量语法错误（未闭合或格式非法）`, field, 'MALFORMED_VARIABLE')
  }
  if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    const homeDir = lookupTemplateVariable('home', variables, field)
    expanded = expanded === '~' ? homeDir : join(homeDir, expanded.slice(2))
  } else if (expanded.startsWith('~')) {
    throw new PathConfigError(`${label} 不支持 ~user 形式，仅支持 ~ 或 ~/ 开头`, field, 'INVALID_TILDE')
  }
  expanded = expanded.trim()
  if (expanded.length === 0) throw new PathConfigError(`${label} 不能为空`, field, 'EMPTY_PATH')
  if (/[\u0000-\u001f\u007f]/u.test(expanded)) {
    throw new PathConfigError(`${label} 含有非法控制字符`, field, 'INVALID_PATH')
  }
  if (process.platform !== 'win32' && /^[A-Za-z]:/u.test(expanded)) {
    throw new PathConfigError(`${label} 不是当前系统支持的绝对路径（不能使用 Windows 盘符路径）：${expanded}`, field, 'INVALID_PATH')
  }
  let resolved
  if (isAbsolute(expanded)) {
    resolved = resolve(expanded)
  } else {
    if (baseDir === undefined || baseDir === null) {
      throw new PathConfigError(`${label} 解析后不是绝对路径（相对路径需要配置文件目录作为基准）：${expanded}`, field, 'NOT_ABSOLUTE')
    }
    resolved = resolve(baseDir, expanded)
  }
  if (!isAbsolute(resolved)) {
    throw new PathConfigError(`${label} 解析后不是绝对路径：${expanded}`, field, 'NOT_ABSOLUTE')
  }
  return resolved
}

/**
 * Validate a relative subpath inside a chat workspace (for example chatHistoryDir).
 * Absolute paths, "." / ".." segments and control characters are rejected.
 */
export function normalizeRelativeSubpath(value, options = {}) {
  const field = options.field ?? 'chatHistoryDir'
  const fallback = options.defaultValue ?? DEFAULT_CHAT_HISTORY_DIR
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw.length === 0) return fallback
  if (/[\u0000-\u001f\u007f]/u.test(raw)) {
    throw new PathConfigError(`${labelFor(field)} 含有非法控制字符`, field, 'INVALID_PATH')
  }
  if (raw.includes('${')) {
    throw new PathConfigError(`${labelFor(field)} 必须是工作区内的相对子路径，不支持变量占位符`, field, 'INVALID_PATH')
  }
  if (isAbsolute(raw) || /^[A-Za-z]:/u.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new PathConfigError(`${labelFor(field)} 必须是工作区内的相对子路径，不能是绝对路径：${raw}`, field, 'INVALID_PATH')
  }
  const parts = raw.split(/[\\/]+/u).filter((part) => part.length > 0 && part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '..')) {
    throw new PathConfigError(`${labelFor(field)} 必须是工作区内的安全相对子路径（不能包含 ..）：${raw}`, field, 'INVALID_PATH')
  }
  return parts.join('/')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = cloneValue(entry)
    return out
  }
  return value
}

function deepMerge(base, override) {
  if (!isPlainObject(override)) return cloneValue(override)
  const out = isPlainObject(base) ? cloneValue(base) : {}
  for (const [key, value] of Object.entries(override)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value)
    else out[key] = cloneValue(value)
  }
  return out
}

/** True when a raw value is exactly the schema-visible built-in default template. */
function isDefaultTemplateValue(field, value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw.length === 0) return false
  if (field === 'chatHistoryDir') return raw === DEFAULT_CHAT_HISTORY_DIR
  return typeof DEFAULT_PATH_TEMPLATES[field] === 'string' && raw === DEFAULT_PATH_TEMPLATES[field]
}

/** Normalize the legacy llbot key inside one config layer so layer merge follows onebot precedence. */
function canonicalizeLayer(layer) {
  if (!isPlainObject(layer)) return {}
  const out = cloneValue(layer)
  if (isPlainObject(out.llbot)) {
    out.onebot = isPlainObject(out.onebot) ? deepMerge(out.llbot, out.onebot) : cloneValue(out.llbot)
    delete out.llbot
  }
  return out
}

function layerText(layer, field) {
  if (!isPlainObject(layer)) return ''
  const value = layer[field]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return ''
  return value.trim()
}

function pathRaw(merged, field) {
  const value = merged[field]
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new PathConfigError(`${labelFor(field)} 必须是字符串路径`, field, 'INVALID_PATH')
  }
  return value.trim()
}

function onebotDataRaw(merged) {
  const onebot = isPlainObject(merged.onebot) ? merged.onebot : null
  if (onebot === null) return ''
  const value = onebot.dataDir
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new PathConfigError('路径字段 onebot.dataDir 必须是字符串路径', 'onebot.dataDir', 'INVALID_PATH')
  }
  return value.trim()
}

function stringifyList(value) {
  if (!Array.isArray(value)) return value
  return value.map((entry) => String(entry ?? '').trim()).filter((entry) => entry.length > 0)
}

function coerceStringLists(config) {
  for (const key of ['ignoreSenders', 'allowFrom']) {
    if (Array.isArray(config[key])) config[key] = stringifyList(config[key])
  }
  if (isPlainObject(config.onebot)) {
    for (const key of ['ignoreSenders', 'ignoreUserIds', 'groups', 'users', 'triggerWords', 'messageTypes']) {
      if (Array.isArray(config.onebot[key])) config.onebot[key] = stringifyList(config.onebot[key])
    }
  }
}

function splitYamlKeyValue(text, line) {
  let quote = null
  let escaped = false
  let depth = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (char === "'") {
        if (text[index + 1] === "'") index++
        else quote = null
      }
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '[' || char === '{') { depth++; continue }
    if (char === ']' || char === '}') { if (depth > 0) depth--; continue }
    if (char === ':' && depth === 0) {
      const rawKey = text.slice(0, index).trim()
      if (rawKey.length === 0) throw new PathConfigError(`YAML 第 ${line} 行缺少键名`, 'instanceConfig', 'INVALID_YAML')
      return { key: unquoteYamlKey(rawKey, line), value: text.slice(index + 1).trim() }
    }
  }
  throw new PathConfigError(`YAML 第 ${line} 行缺少冒号（应为 key: value）`, 'instanceConfig', 'INVALID_YAML')
}

function unquoteYamlKey(raw, line) {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) return raw.slice(1, -1).replace(/''/gu, "'")
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try { return JSON.parse(raw) } catch { throw new PathConfigError(`YAML 第 ${line} 行键名格式非法`, 'instanceConfig', 'INVALID_YAML') }
  }
  return raw
}

function splitFlowItems(text, line) {
  const items = []
  let start = 0
  let quote = null
  let escaped = false
  let depth = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quote === '"') {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quote = null
      continue
    }
    if (quote === "'") {
      if (char === "'") {
        if (text[index + 1] === "'") index++
        else quote = null
      }
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '[' || char === '{') { depth++; continue }
    if (char === ']' || char === '}') { if (depth > 0) depth--; continue }
    if (char === ',' && depth === 0) {
      const piece = text.slice(start, index).trim()
      if (piece.length > 0) items.push(piece)
      start = index + 1
    }
  }
  const tail = text.slice(start).trim()
  if (tail.length > 0) items.push(tail)
  return items
}

function parseYamlScalar(value, line) {
  const text = value.trim()
  if (text.length === 0) return null
  if (text.startsWith("'")) {
    if (!text.endsWith("'") || text.length < 2) throw new PathConfigError(`YAML 第 ${line} 行单引号未闭合`, 'instanceConfig', 'INVALID_YAML')
    return text.slice(1, -1).replace(/''/gu, "'")
  }
  if (text.startsWith('"')) {
    if (!text.endsWith('"') || text.length < 2) throw new PathConfigError(`YAML 第 ${line} 行双引号未闭合`, 'instanceConfig', 'INVALID_YAML')
    try { return JSON.parse(text) } catch { throw new PathConfigError(`YAML 第 ${line} 行双引号字符串格式非法`, 'instanceConfig', 'INVALID_YAML') }
  }
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) throw new PathConfigError(`YAML 第 ${line} 行数组未闭合`, 'instanceConfig', 'INVALID_YAML')
    const inner = text.slice(1, -1).trim()
    if (inner.length === 0) return []
    return splitFlowItems(inner, line).map((item) => parseYamlScalar(item, line))
  }
  if (text.startsWith('{')) {
    if (!text.endsWith('}')) throw new PathConfigError(`YAML 第 ${line} 行内联对象未闭合`, 'instanceConfig', 'INVALID_YAML')
    const inner = text.slice(1, -1).trim()
    const out = {}
    if (inner.length === 0) return out
    for (const item of splitFlowItems(inner, line)) {
      const split = splitYamlKeyValue(item, line)
      out[split.key] = parseYamlScalar(split.value, line)
    }
    return out
  }
  if (/^(?:true|false)$/iu.test(text)) return text.toLowerCase() === 'true'
  if (/^(?:null|~)$/iu.test(text)) return null
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(text)) return Number(text)
  return text
}

function lexYaml(text) {
  const lines = []
  const rawLines = String(text).split(/\r?\n/u)
  for (let index = 0; index < rawLines.length; index++) {
    let line = rawLines[index]
    if (index === 0) line = line.replace(/^\uFEFF/u, '')
    let quote = null
    let escaped = false
    let depth = 0
    let cut = line.length
    for (let cursor = 0; cursor < line.length; cursor++) {
      const char = line[cursor]
      if (quote === '"') {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quote = null
        continue
      }
      if (quote === "'") {
        if (char === "'") {
          if (line[cursor + 1] === "'") cursor++
          else quote = null
        }
        continue
      }
      if (char === '"' || char === "'") { quote = char; continue }
      if (char === '[' || char === '{') { depth++; continue }
      if (char === ']' || char === '}') { if (depth > 0) depth--; continue }
      if (char === '#' && (cursor === 0 || /\s/u.test(line[cursor - 1]))) { cut = cursor; break }
    }
    line = line.slice(0, cut).replace(/\s+$/u, '')
    if (line.trim().length === 0) continue
    const indentMatch = /^([ \t]*)/u.exec(line)
    const indentText = indentMatch === null ? '' : indentMatch[1]
    if (indentText.includes('\t')) {
      throw new PathConfigError(`YAML 第 ${index + 1} 行缩进不能使用制表符`, 'instanceConfig', 'INVALID_YAML')
    }
    lines.push({ indent: indentText.length, text: line.slice(indentText.length).trimStart(), line: index + 1 })
  }
  return lines
}

function parseYamlSequence(lines, index, indent) {
  const out = []
  while (index < lines.length && lines[index].indent === indent && (lines[index].text === '-' || lines[index].text.startsWith('- '))) {
    const line = lines[index]
    const rest = line.text.slice(1).trim()
    index++
    if (rest.length === 0) {
      if (index < lines.length && lines[index].indent > indent) {
        const [child, next] = parseYamlBlock(lines, index, lines[index].indent)
        out.push(child)
        index = next
      } else {
        out.push(null)
      }
    } else {
      out.push(parseYamlScalar(rest, line.line))
    }
  }
  return [out, index]
}

function parseYamlMap(lines, index, indent) {
  const out = {}
  while (index < lines.length) {
    const line = lines[index]
    if (line.indent < indent) break
    if (line.indent > indent) {
      throw new PathConfigError(`YAML 第 ${line.line} 行缩进不一致`, 'instanceConfig', 'INVALID_YAML')
    }
    if (line.text === '-' || line.text.startsWith('- ')) break
    const split = splitYamlKeyValue(line.text, line.line)
    index++
    if (split.value.length > 0) {
      out[split.key] = parseYamlScalar(split.value, line.line)
    } else if (index < lines.length && lines[index].indent > indent) {
      const [child, next] = parseYamlBlock(lines, index, lines[index].indent)
      out[split.key] = child
      index = next
    } else {
      out[split.key] = null
    }
  }
  return [out, index]
}

function parseYamlBlock(lines, index, indent) {
  const first = lines[index]
  if (first === undefined) return [null, index]
  if (first.text === '-' || first.text.startsWith('- ')) return parseYamlSequence(lines, index, indent)
  return parseYamlMap(lines, index, indent)
}

function ensureConfigObject(value, source) {
  if (value === null || value === undefined || typeof value !== 'object' || Array.isArray(value)) {
    throw new PathConfigError(`配置文件 ${source} 顶层必须是对象（键值映射）`, 'instanceConfig', 'INVALID_CONFIG')
  }
  return value
}

/** Parse a JSON or a small YAML subset (maps, nested maps, inline/block scalar lists). */
export function parseConfigText(text, source = 'instance config') {
  const trimmed = String(text ?? '').trim()
  if (trimmed.length === 0) return {}
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return ensureConfigObject(JSON.parse(trimmed), source)
    } catch (error) {
      if (source.endsWith('.json')) {
        throw new PathConfigError(`解析配置文件 ${source} 失败：${error instanceof Error ? error.message : String(error)}`, 'instanceConfig', 'INVALID_CONFIG')
      }
      // Try YAML flow syntax (for example "{ dshHome: '~/dsh' }").
      try {
        return ensureConfigObject(parseYamlScalar(trimmed, 1), source)
      } catch (yamlError) {
        throw new PathConfigError(`解析配置文件 ${source} 失败：${yamlError instanceof Error ? yamlError.message : String(yamlError)}`, 'instanceConfig', 'INVALID_CONFIG')
      }
    }
  }
  const lines = lexYaml(text)
  if (lines.length === 0) return {}
  const first = lines[0]
  const [value, next] = parseYamlBlock(lines, 0, first.indent)
  if (next < lines.length) {
    throw new PathConfigError(`YAML 第 ${lines[next].line} 行无法解析（缩进不一致）`, 'instanceConfig', 'INVALID_YAML')
  }
  return ensureConfigObject(value, source)
}

function resolveEnvPath(env, keys, context) {
  for (const key of keys) {
    const value = typeof env?.[key] === 'string' ? env[key].trim() : ''
    if (value.length === 0) continue
    return expandPathTemplate(value, { home: context.home }, { field: `环境变量 ${key}`, baseDir: context.cwd })
  }
  return undefined
}

function resolveHome(env, options, cwd) {
  const fromOption = typeof options.home === 'string' ? options.home.trim() : ''
  const fromEnv = typeof env.HOME === 'string' ? env.HOME.trim() : ''
  const raw = fromOption.length > 0 ? fromOption : (fromEnv.length > 0 ? fromEnv : homedir())
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw)
}

function bootstrapDshHome(env, rawProfile, home, cwd, envDshHome) {
  if (envDshHome) return envDshHome
  const profileHome = layerText(rawProfile, 'dshHome')
  if (profileHome.length > 0) {
    try {
      return expandPathTemplate(profileHome, { home }, { field: 'dshHome', baseDir: cwd })
    } catch {
      return join(home, '.dsh')
    }
  }
  return join(home, '.dsh')
}

/**
 * Locate and parse the external instance config. Default candidates are
 * <dshHome>/qq-bridge/instance.yaml, then .yml and .json. A missing default file is allowed;
 * an explicitly pointed-at file (QQ_BRIDGE_INSTANCE_CONFIG or options.instanceConfigPath) must exist.
 */
export function loadInstanceConfig(options = {}) {
  const env = options.env ?? process.env
  const cwd = resolve(options.cwd ?? process.cwd())
  const home = resolveHome(env, options, cwd)
  const envDshHome = resolveEnvPath(env, ['DSH_HOME'], { home, cwd })
  const rawProfile = isPlainObject(options.rawConfig) ? options.rawConfig : {}
  const bootstrap = options.bootstrapDshHome ?? bootstrapDshHome(env, rawProfile, home, cwd, envDshHome)
  let explicitPath
  if (options.instanceConfigPath !== undefined && options.instanceConfigPath !== null) {
    const raw = String(options.instanceConfigPath).trim()
    explicitPath = raw.length > 0 ? resolve(cwd, raw) : null
  } else {
    explicitPath = resolveEnvPath(env, [INSTANCE_CONFIG_ENV], { home, cwd })
  }
  const defaultBase = join(bootstrap, 'qq-bridge')
  const candidates = explicitPath ? [explicitPath] : [join(defaultBase, 'instance.yaml'), join(defaultBase, 'instance.yml'), join(defaultBase, 'instance.json')]
  let file = null
  for (const candidate of candidates) {
    if (existsSync(candidate)) { file = candidate; break }
  }
  if (file === null) {
    if (explicitPath) {
      throw new PathConfigError(`实例配置文件不存在：${explicitPath}`, 'instanceConfig', 'MISSING_INSTANCE_CONFIG')
    }
    return {
      path: null,
      exists: false,
      dir: defaultBase,
      config: {},
      home,
      envDshHome,
    }
  }
  let config
  try {
    const text = readFileSync(file, 'utf8')
    config = parseConfigText(text, file)
  } catch (error) {
    if (error instanceof PathConfigError) throw error
    throw new PathConfigError(`读取实例配置文件 ${file} 失败：${error instanceof Error ? error.message : String(error)}`, 'instanceConfig', 'INVALID_CONFIG')
  }
  return {
    path: file,
    exists: true,
    dir: dirname(file),
    config,
    home,
    envDshHome,
  }
}

function isWithin(directory, target) {
  const key = (value) => String(value).replace(/[\\/]+/gu, sep).replace(/[\\/]+$/u, '').toLowerCase()
  const root = key(directory)
  const value = key(target)
  return value === root || value.startsWith(`${root}${sep}`)
}

function validateSharedWorkspace(shared, workspaceRoot, dshHome) {
  if (!shared) return
  if (dirname(shared) === shared) {
    throw new PathConfigError(`路径字段 sharedWorkspacePath 不能指向文件系统根目录：${shared}`, 'sharedWorkspacePath', 'UNSAFE_SHARED_WORKSPACE')
  }
  if (workspaceRoot && (isWithin(workspaceRoot, shared) || isWithin(shared, workspaceRoot))) {
    throw new PathConfigError(`路径字段 sharedWorkspacePath（${shared}）与 workspaceRoot（${workspaceRoot}）重叠或互相包含，已拒绝`, 'sharedWorkspacePath', 'SHARED_WORKSPACE_OVERLAP')
  }
  if (dshHome && (isWithin(dshHome, shared) || isWithin(shared, dshHome))) {
    throw new PathConfigError(`路径字段 sharedWorkspacePath（${shared}）与 dshHome（${dshHome}）重叠或互相包含，已拒绝`, 'sharedWorkspacePath', 'SHARED_WORKSPACE_OVERLAP')
  }
}

/**
 * Resolve the complete path config and merge the external instance file over the profile config.
 *
 * Returned `config` is a new object (input objects are never mutated) with resolved path fields
 * and deep-merged non-path settings; `paths` contains resolved paths; `meta` describes the
 * config file and which layer supplied each path.
 */
export function preparePathConfig(options = {}) {
  const env = options.env ?? process.env
  const cwd = resolve(options.cwd ?? process.cwd())
  const home = resolveHome(env, options, cwd)
  const envDshHome = resolveEnvPath(env, ['DSH_HOME'], { home, cwd })
  const envInstanceRoot = resolveEnvPath(env, INSTANCE_ROOT_ENVS, { home, cwd })
  const rawProfile = isPlainObject(options.rawConfig) ? options.rawConfig : {}
  const bootstrap = bootstrapDshHome(env, rawProfile, home, cwd, envDshHome)
  const loaded = loadInstanceConfig({
    env,
    home,
    cwd,
    rawConfig: rawProfile,
    instanceConfigPath: options.instanceConfigPath,
    bootstrapDshHome: bootstrap,
  })
  const configDir = loaded.dir
  const profile = canonicalizeLayer(rawProfile)
  const instance = canonicalizeLayer(loaded.config)
  // DSH's schema hands the plugin a config object that already carries default templates.
  // Do not mistake those injected defaults for user-provided path values: otherwise they hide
  // the legacy onebot.dataDir alias and make archiveDir/mediaDir look explicitly configured.
  for (const field of [...PATH_FIELDS, 'chatHistoryDir']) {
    if (isDefaultTemplateValue(field, profile[field])) delete profile[field]
  }
  const merged = deepMerge(profile, instance)

  // Environment path overrides are highest priority. Keep their values already expanded against cwd.
  if (envDshHome) merged.dshHome = envDshHome
  if (envInstanceRoot) merged.instanceRoot = envInstanceRoot

  const instanceHasDsh = layerText(instance, 'dshHome').length > 0
  const profileHasDsh = layerText(profile, 'dshHome').length > 0
  const instanceHasRoot = layerText(instance, 'instanceRoot').length > 0
  const profileHasRoot = layerText(profile, 'instanceRoot').length > 0

  let dshHome
  let dshHomeSource
  if (envDshHome) {
    dshHome = envDshHome
    dshHomeSource = 'env'
  } else if (instanceHasDsh) {
    dshHome = expandPathTemplate(layerText(instance, 'dshHome'), { home, configDir }, { field: 'dshHome', baseDir: configDir })
    dshHomeSource = 'instance'
  } else if (profileHasDsh) {
    const profileDshRaw = layerText(profile, 'dshHome')
    dshHome = expandPathTemplate(profileDshRaw, { home, configDir }, {
      field: 'dshHome',
      baseDir: loaded.exists || options.instanceConfigPath !== undefined ? configDir : cwd,
    })
    dshHomeSource = 'profile'
  } else {
    dshHome = join(home, '.dsh')
    dshHomeSource = 'default'
  }

  let instanceRoot
  let instanceRootSource
  if (envInstanceRoot) {
    instanceRoot = envInstanceRoot
    instanceRootSource = 'env'
  } else if (instanceHasRoot) {
    instanceRoot = expandPathTemplate(layerText(instance, 'instanceRoot'), { home, configDir, dshHome }, { field: 'instanceRoot', baseDir: configDir })
    instanceRootSource = 'instance'
  } else if (profileHasRoot) {
    instanceRoot = expandPathTemplate(layerText(profile, 'instanceRoot'), { home, configDir, dshHome }, { field: 'instanceRoot', baseDir: configDir })
    instanceRootSource = 'profile'
  } else {
    instanceRoot = dshHome
    instanceRootSource = 'default'
  }

  const onebotData = onebotDataRaw(merged)
  const chatHistoryRaw = pathRaw(merged, 'chatHistoryDir')
  const chatHistoryDir = normalizeRelativeSubpath(chatHistoryRaw, { field: 'chatHistoryDir', defaultValue: DEFAULT_CHAT_HISTORY_DIR })

  const resolved: Record<string, string> = {}
  const resolving = []
  const baseVariables = { home, configDir, dshHome, instanceRoot, chatHistoryDir }

  const variableProvider = (canonical) => {
    if (Object.prototype.hasOwnProperty.call(baseVariables, canonical)) return baseVariables[canonical]
    if (PATH_FIELDS.includes(canonical)) return resolveField(canonical)
    return undefined
  }

  const rawForField = (field) => {
    if (field === 'archiveDir') {
      const direct = pathRaw(merged, 'archiveDir')
      if (direct.length > 0) return direct
      if (onebotData.length > 0) return onebotData
      return DEFAULT_PATH_TEMPLATES.archiveDir
    }
    if (field === 'workspaceRoot') return pathRaw(merged, 'workspaceRoot')
    const direct = pathRaw(merged, field)
    if (direct.length > 0) return direct
    if (field === 'workspaceTemplateDir' || field === 'sharedWorkspacePath') return ''
    return DEFAULT_PATH_TEMPLATES[field]
  }

  function resolveField(field) {
    if (Object.prototype.hasOwnProperty.call(resolved, field)) return resolved[field]
    if (resolving.includes(field)) {
      throw new PathConfigError(`路径字段存在变量循环引用：${[...resolving, field].join(' -> ')}`, field, 'PATH_CYCLE')
    }
    resolving.push(field)
    let value
    if (field === 'workspaceRoot' && rawForField(field).length === 0) {
      value = resolveField('workspacePath')
    } else {
      const raw = rawForField(field)
      if (raw.length === 0) value = ''
      else value = expandPathTemplate(raw, variableProvider, { field, baseDir: configDir })
    }
    resolving.pop()
    resolved[field] = value
    return value
  }

  for (const field of PATH_FIELDS) resolveField(field)

  // onebot.dataDir stays a legacy alias. Resolve it too and keep it consistent when it supplied archiveDir.
  if (onebotData.length > 0 && isPlainObject(merged.onebot)) {
    if (pathRaw(merged, 'archiveDir').length === 0) {
      merged.onebot.dataDir = resolved.archiveDir
    } else {
      merged.onebot.dataDir = expandPathTemplate(onebotData, variableProvider, { field: 'onebot.dataDir', baseDir: configDir })
    }
  }

  const explicit: Record<string, boolean> = {}
  const sources: Record<string, string> = {}
  for (const field of PATH_FIELDS) {
    if (field === 'archiveDir') {
      const instanceField = layerText(instance, 'archiveDir') || layerText(instance.onebot, 'dataDir')
      const profileField = layerText(profile, 'archiveDir') || layerText(profile.onebot, 'dataDir')
      explicit[field] = merged.archiveDir !== undefined && merged.archiveDir !== null && String(merged.archiveDir).trim().length > 0
        || onebotData.length > 0
      sources[field] = instanceField ? 'instance' : (profileField ? 'profile' : 'default')
    } else if (field === 'workspaceRoot') {
      explicit[field] = pathRaw(merged, 'workspaceRoot').length > 0
      sources[field] = layerText(instance, 'workspaceRoot') ? 'instance' : (layerText(profile, 'workspaceRoot') ? 'profile' : 'workspacePath')
    } else {
      explicit[field] = pathRaw(merged, field).length > 0
      sources[field] = layerText(instance, field) ? 'instance' : (layerText(profile, field) ? 'profile' : 'default')
    }
  }
  explicit.dshHome = dshHomeSource !== 'default'
  explicit.instanceRoot = instanceRootSource !== 'default'
  explicit.chatHistoryDir = chatHistoryRaw.length > 0
  sources.dshHome = dshHomeSource
  sources.instanceRoot = instanceRootSource
  sources.chatHistoryDir = chatHistoryRaw.length > 0 ? (layerText(instance, 'chatHistoryDir') ? 'instance' : 'profile') : 'default'

  for (const field of PATH_FIELDS) merged[field] = resolved[field]
  merged.dshHome = dshHome
  merged.instanceRoot = instanceRoot
  merged.chatHistoryDir = chatHistoryDir
  coerceStringLists(merged)

  // Defaults that merely resolve to the canonical built-in path must keep their fallback
  // semantics. Only a custom archiveDir/mediaDir is truly explicit for the archive service.
  const defaultArchiveDir = join(joinedOr(resolved.dataRoot, dshHome, 'qq-bridge'), 'onebot')
  if (explicit.archiveDir && resolved.archiveDir === defaultArchiveDir) explicit.archiveDir = false
  if (explicit.mediaDir && resolved.mediaDir === join(resolved.archiveDir, 'media')) explicit.mediaDir = false

  validateSharedWorkspace(resolved.sharedWorkspacePath, resolved.workspaceRoot, dshHome)

  const paths: Record<string, string> = { ...resolved, dshHome, instanceRoot, chatHistoryDir }
  const meta: any = {
    instanceConfigFile: loaded.path,
    configDir,
    variables: { home, configDir, dshHome, instanceRoot },
    explicit,
    sources,
  }
  return { config: merged, paths, meta }
}

function joinedOr(value, fallback, subpath) {
  return typeof value === 'string' && value.trim().length > 0 ? value : join(fallback, subpath)
}
