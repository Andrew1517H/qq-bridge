import type { OneBotActionResponse, OneBotMessageEvent } from './types.js'

export type EventHandler = (event: OneBotMessageEvent) => void | Promise<void>

/**
 * Some OneBot v11 forward WebSocket implementations only accept the access token via the Authorization header
 * or the `access_token` query parameter. Node's global WebSocket cannot send custom
 * headers, so the token is appended as a query parameter (never logged).
 */
export function buildWebSocketUrl(wsUrl: string, accessToken?: string): string {
  if (!accessToken) return wsUrl
  const hashIndex = wsUrl.indexOf('#')
  const base = hashIndex >= 0 ? wsUrl.slice(0, hashIndex) : wsUrl
  const hash = hashIndex >= 0 ? wsUrl.slice(hashIndex) : ''
  if (/[?&]access_token=/.test(base)) return wsUrl
  const sep = base.includes('?') ? '&' : '?'
  return `${base}${sep}access_token=${encodeURIComponent(accessToken)}${hash}`
}

export interface OneBotClientOptions {
  /** HTTP API base, e.g. http://127.0.0.1:3000 */
  apiBase: string
  /** Optional WS event URL, e.g. ws://127.0.0.1:3001 */
  wsUrl?: string
  accessToken?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  reconnectMs?: number
}

/** Minimal OneBot 11 HTTP action client + WebSocket event subscription with reconnect. Uses global fetch/WebSocket (Node >= 22). */
export class OneBotClient {
  private readonly apiBase: string
  private readonly wsUrl?: string
  private readonly token?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly reconnectMs: number
  private handlers = new Set<EventHandler>()
  private socket?: WebSocket
  private stopped = true
  private reconnectTimer?: NodeJS.Timeout
  private echoCounter = 1

  constructor(options: OneBotClientOptions) {
    this.apiBase = options.apiBase.replace(/\/+$/, '')
    this.wsUrl = options.wsUrl
    this.token = options.accessToken || undefined
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.timeoutMs = options.timeoutMs ?? 15000
    this.reconnectMs = options.reconnectMs ?? 3000
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return this.token ? { ...extra, Authorization: `Bearer ${this.token}` } : extra
  }

  async call<T = unknown>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.apiBase}/${action}`, {
      method: 'POST',
      headers: this.authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!res.ok) throw new Error(`OneBot ${action} HTTP ${res.status}`)
    const body = await res.json() as OneBotActionResponse<T>
    if (body.status === 'failed' || (typeof body.retcode === 'number' && body.retcode !== 0)) {
      throw new Error(`OneBot ${action} failed: ${body.message || body.wording || `retcode ${body.retcode}`}`)
    }
    return body.data as T
  }

  async getLoginInfo(): Promise<{ user_id: number; nickname?: string }> {
    return this.call('get_login_info')
  }

  async getGroupInfo(groupId: string | number) {
    return this.call('get_group_info', { group_id: Number(groupId) })
  }

  async getGroupList(): Promise<Array<{ group_id: number; group_name?: string; member_count?: number; max_member_count?: number }>> {
    return this.call('get_group_list')
  }

  async getGroupMemberInfo(groupId: string | number, userId: string | number) {
    return this.call('get_group_member_info', { group_id: Number(groupId), user_id: Number(userId) })
  }

  async getMsg(messageId: string | number) {
    return this.call('get_msg', { message_id: Number(messageId) })
  }

  async getGroupMsgHistory(groupId: string | number, options: { messageId?: number | string; messageSeq?: number; count?: number; reverseOrder?: boolean } = {}) {
    const params: Record<string, unknown> = {
      group_id: Number(groupId),
      count: options.count ?? 20,
      reverse_order: options.reverseOrder ?? false,
    }
    // NowLuma pages by message_id; older OneBot implementations may use message_seq.
    if (options.messageId !== undefined) params.message_id = Number(options.messageId)
    if (options.messageSeq !== undefined) params.message_seq = options.messageSeq
    return this.call('get_group_msg_history', params)
  }

  async getImage(file: string) {
    return this.call<{ file?: string; url?: string; base64?: string }>('get_image', { file })
  }

  async deleteMsg(messageId: string | number) {
    return this.call('delete_msg', { message_id: Number(messageId) })
  }

  async setGroupWholeBan(groupId: string | number, enable: boolean) {
    return this.call('set_group_whole_ban', { group_id: Number(groupId), enable })
  }

  onEvent(handler: EventHandler): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  private dispatch(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return
    const event = raw as OneBotMessageEvent
    if (!event.post_type) return
    for (const handler of this.handlers) {
      try { const r = handler(event); if (r && typeof (r as Promise<void>).catch === 'function') (r as Promise<void>).catch(() => {}) } catch { /* isolate handler errors */ }
    }
  }

  start(): void {
    if (!this.wsUrl) throw new Error('wsUrl is required to start event subscription')
    this.stopped = false
    this.connect()
  }

  private connect(): void {
    if (this.stopped) return
    let socket: WebSocket
    try {
      socket = new WebSocket(buildWebSocketUrl(this.wsUrl!, this.token))
    } catch {
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.addEventListener('message', (evt: MessageEvent) => {
      try {
        const text = typeof evt.data === 'string' ? evt.data : String(evt.data)
        const payload = JSON.parse(text)
        if (payload && typeof payload === 'object' && 'post_type' in payload) this.dispatch(payload)
      } catch { /* ignore malformed frame */ }
    })
    socket.addEventListener('close', () => {
      this.socket = undefined
      this.scheduleReconnect()
    })
    socket.addEventListener('error', () => { try { socket.close() } catch { /* ignore */ } })
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, this.reconnectMs)
    this.reconnectTimer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    try { this.socket?.close() } catch { /* ignore */ }
    this.socket = undefined
  }

  nextEcho(): number { return this.echoCounter++ }
}
