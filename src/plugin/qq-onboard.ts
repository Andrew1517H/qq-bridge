// @ts-nocheck — legacy plugin code migrated from JavaScript; typed API wrappers live in src/core.
/**
 * QQ 扫码接入（bind task）协议层。
 *
 * 这是 QQ 给机器人做「扫码即接入」的流程，也是 Hermes 当初拿到凭据的方式：
 *
 * 1. `POST https://q.qq.com/lite/create_bind_task` 带一个本地生成的 AES-256 密钥，
 *    拿到 `task_id`；
 * 2. 让用户用手机 QQ 打开 `connect.html?task_id=…` 并确认；
 * 3. `POST /lite/poll_bind_result` 轮询：status 1=等待 2=完成 3=过期；
 * 4. 完成时返回 `bot_appid` 与 `bot_encrypt_secret`，用第 1 步的密钥解出
 *    `client_secret`（`base64(IV(12) ‖ 密文 ‖ tag(16))` 的 AES-256-GCM）。
 *
 * 密钥只在本进程内存里，从不外发或落盘；解出来的 secret 只经手一次就交给凭据服务。
 *
 * 只用 Node 内置能力（fetch + node:crypto）。
 */

import { createDecipheriv, randomBytes } from 'node:crypto'

/** 扫码接入的 portal 主机。 */
export const PORTAL_HOST = 'q.qq.com'
const CREATE_PATH = '/lite/create_bind_task'
const POLL_PATH = '/lite/poll_bind_result'
const TIMEOUT_MS = 10_000
const USER_AGENT = 'dsh-qq-bridge/0.1 (+DSH)'

/** 轮询状态：0 未知、1 等待、2 完成、3 过期。 */
export const BindStatus = Object.freeze({ NONE: 0, PENDING: 1, COMPLETED: 2, EXPIRED: 3 })

/**
 * 生成传给 `create_bind_task` 的 256 位密钥。
 * @returns base64 编码的密钥。
 */
export function generateBindKey() {
  return randomBytes(32).toString('base64')
}

/**
 * 解出扫码流程返回的 `bot_encrypt_secret`。
 * @param encryptedBase64 - `base64(IV(12) ‖ 密文 ‖ tag(16))`。
 * @param keyBase64 - 创建任务时用的密钥。
 * @returns 明文的 client_secret。
 */
export function decryptSecret(encryptedBase64, keyBase64) {
  const raw = Buffer.from(String(encryptedBase64 ?? ''), 'base64')
  if (raw.byteLength <= 28) throw new Error('绑定的密钥密文长度不足')
  const iv = raw.subarray(0, 12)
  const tag = raw.subarray(raw.byteLength - 16)
  const ciphertext = raw.subarray(12, raw.byteLength - 16)
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(String(keyBase64), 'base64'), iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
}

/**
 * 拼出给用户扫码/打开的链接。
 * @param taskId - 绑定任务 id。
 * @returns 手机 QQ 应打开的 URL。
 */
export function bindUrl(taskId) {
  return `https://${PORTAL_HOST}/qqbot/openclaw/connect.html?task_id=${encodeURIComponent(String(taskId))}&_wv=2&source=dsh`
}

/**
 * 调一次 portal 接口。
 *
 * `Accept: application/json` 是必需的：少了它 `q.qq.com` 会返回一页 JavaScript
 * 反爬挑战而不是 JSON。
 * @param path - portal 路径。
 * @param payload - JSON 请求体。
 * @param signal - 可选取消信号。
 * @returns 响应里的 `data` 字段。
 */
async function postPortal(path, payload, signal) {
  const response = await fetch(`https://${PORTAL_HOST}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': USER_AGENT,
    },
    body: JSON.stringify(payload),
    signal: signal ?? AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`${path} HTTP ${response.status}：${text.slice(0, 200)}`)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${path} 返回的不是 JSON（可能被反爬拦了）：${text.slice(0, 200)}`)
  }
  if (parsed?.retcode !== 0) {
    throw new Error(`${path} 失败：${String(parsed?.msg ?? parsed?.retcode ?? 'unknown')}`)
  }
  return parsed.data ?? {}
}

/**
 * 创建一个绑定任务。
 * @param signal - 可选取消信号。
 * @returns 任务 id、本地密钥与给用户打开的链接。
 */
export async function createBindTask(signal) {
  const key = generateBindKey()
  const data = await postPortal(CREATE_PATH, { key }, signal)
  const taskId = String(data?.task_id ?? '')
  if (taskId.length === 0) throw new Error('create_bind_task 没有返回 task_id')
  return { taskId, key, url: bindUrl(taskId) }
}

/**
 * 轮询一次绑定结果。
 * @param taskId - 绑定任务 id。
 * @param signal - 可选取消信号。
 * @returns 状态与（完成时的）appId / 加密 secret / 扫码者 openid。
 */
export async function pollBindResult(taskId, signal) {
  const data = await postPortal(POLL_PATH, { task_id: String(taskId) }, signal)
  return {
    status: Number(data?.status ?? 0),
    appId: String(data?.bot_appid ?? ''),
    encryptedSecret: String(data?.bot_encrypt_secret ?? ''),
    openId: String(data?.user_openid ?? ''),
  }
}
