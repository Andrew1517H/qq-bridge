import type { JsonValue } from '../../core/types.js'

export interface OneBotActionResponse<T = unknown> {
  status: 'ok' | 'failed' | string
  retcode: number
  data?: T
  message?: string
  wording?: string
  echo?: JsonValue
}

export interface OneBotMessageSegment {
  type: string
  data?: Record<string, JsonValue>
}

export interface OneBotMessageEvent {
  time?: number
  self_id?: number
  post_type?: string
  message_type?: 'group' | 'private' | string
  sub_type?: string
  message_id?: number
  message_seq?: number
  group_id?: number
  user_id?: number
  sender?: { user_id?: number; nickname?: string; card?: string; role?: string }
  message?: OneBotMessageSegment[] | string
  raw_message?: string
  message_format?: string
  font?: number
  [key: string]: unknown
}

export interface OneBotForwardNode {
  type?: string
  data?: Record<string, JsonValue>
}
