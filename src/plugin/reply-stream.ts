/**
 * Per-turn stream bookkeeping for QQ replies.
 *
 * DSH emits transient `agent/assistant-stream` frames per model attempt (attemptId changes on
 * tool-call steps and retries). Text from different attempts must never be concatenated:
 * only the final reply is durable, and segmentation is allowed only when the whole turn is a
 * single tool-call-free attempt (otherwise we cannot distinguish an intermediate draft from the
 * final answer, so the turn is delivered as one clean reply).
 */

export interface StreamChunkEntry {
  key: string
  order: number
  text: string
}

export interface StreamAttemptState {
  id: string
  order: number
  turn: number | null
  step: number | null
  chunks: Map<string, StreamChunkEntry>
  toolCall: boolean
  ended: boolean
  committed: boolean
  retryOrAbandoned: boolean
  arrival: number
}

export interface TurnStreamState {
  turnStart: number
  message: any
  attempts: Map<string, StreamAttemptState>
  attemptOrder: string[]
  currentAttemptId: string | null
  firstStep: number | null
  turn: number | null
  multiAttempt: boolean
  toolCall: boolean
  retryOrAbandoned: boolean
  assistantCount: number
  hasAssistant: boolean
  finalText: string | null
  sending: boolean
  sentText: string
  firstSent: boolean
  sentLen: number
}

export interface StreamConfig {
  enabled?: boolean
  firstDelayMs?: number
  minIntervalMs?: number
}

export const STREAM_MIN_CHARS = 120
export const STREAM_MAX_SEGMENT_CHARS = 1800

function finiteNumber(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function chunkKey(frame: any, state: TurnStreamState, attempt: StreamAttemptState): string {
  const index = finiteNumber(frame?.index)
  if (index !== null) return `i:${index}`
  const revision = finiteNumber(frame?.revision)
  if (revision !== null) return `r:${revision}`
  return `a:${attempt.arrival}`
}

function chunkOrder(frame: any, attempt: StreamAttemptState): number {
  const index = finiteNumber(frame?.index)
  if (index !== null) return index
  const revision = finiteNumber(frame?.revision)
  if (revision !== null) return revision
  return attempt.arrival
}

export function createTurnStreamState(message: any, now: number = Date.now()): TurnStreamState {
  return {
    turnStart: now,
    message,
    attempts: new Map(),
    attemptOrder: [],
    currentAttemptId: null,
    firstStep: null,
    turn: null,
    multiAttempt: false,
    toolCall: false,
    retryOrAbandoned: false,
    assistantCount: 0,
    hasAssistant: false,
    finalText: null,
    sending: false,
    sentText: '',
    firstSent: false,
    sentLen: 0,
  }
}

function ensureAttempt(state: TurnStreamState, attemptId: string, frame: any): StreamAttemptState {
  let attempt = state.attempts.get(attemptId)
  if (attempt === undefined) {
    attempt = {
      id: attemptId,
      order: state.attemptOrder.length,
      turn: finiteNumber(frame?.turn),
      step: finiteNumber(frame?.step),
      chunks: new Map(),
      toolCall: false,
      ended: false,
      committed: false,
      retryOrAbandoned: false,
      arrival: 0,
    }
    state.attempts.set(attemptId, attempt)
    state.attemptOrder.push(attemptId)
    if (state.attemptOrder.length > 1) state.multiAttempt = true
    if (state.firstStep === null && attempt.step !== null) state.firstStep = attempt.step
    else if (attempt.step !== null && state.firstStep !== null && attempt.step !== state.firstStep) state.multiAttempt = true
    state.currentAttemptId = attemptId
  } else {
    if (attempt.turn === null && finiteNumber(frame?.turn) !== null) attempt.turn = finiteNumber(frame?.turn)
    if (attempt.step === null && finiteNumber(frame?.step) !== null) attempt.step = finiteNumber(frame?.step)
    if (attempt.step !== null && state.firstStep === null) state.firstStep = attempt.step
    else if (attempt.step !== null && state.firstStep !== null && attempt.step !== state.firstStep) state.multiAttempt = true
  }
  return attempt
}

/** Fold one transient stream frame into the per-turn state (dedupes repeats, tolerates reordering). */
export function observeStreamFrame(state: TurnStreamState, frame: any): void {
  if (frame === null || typeof frame !== 'object') return
  const attemptId = typeof frame.attemptId === 'string' && frame.attemptId.length > 0 ? frame.attemptId : null
  if (attemptId === null) return
  const attempt = ensureAttempt(state, attemptId, frame)
  attempt.arrival += 1
  if (frame.type === 'start') return
  if (frame.type === 'end') {
    attempt.ended = true
    const outcome = frame.outcome
    const eventType = outcome?.eventType
    if (outcome?.kind === 'abandoned' || eventType === 'assistant/attempt') {
      attempt.retryOrAbandoned = true
      state.retryOrAbandoned = true
      state.multiAttempt = true
    }
    if (eventType === 'assistant/message') attempt.committed = true
    return
  }
  if (frame.type !== 'chunk') return
  const chunk = frame.chunk
  if (chunk === null || typeof chunk !== 'object') return
  if (chunk.type === 'tool-call-delta' || chunk.type === 'tool-call') {
    attempt.toolCall = true
    state.toolCall = true
    state.multiAttempt = true
    return
  }
  if (chunk.type === 'block-end' && (chunk.block?.type === 'tool-call' || chunk.block?.type === 'tool-result')) {
    attempt.toolCall = true
    state.toolCall = true
    state.multiAttempt = true
    return
  }
  if (chunk.type !== 'text-delta' || typeof chunk.text !== 'string' || chunk.text.length === 0) return
  const key = chunkKey(frame, state, attempt)
  if (attempt.chunks.has(key)) return
  attempt.chunks.set(key, { key, order: chunkOrder(frame, attempt), text: chunk.text })
}

/** Track turn/start so assistant messages from older turns are ignored. */
export function observeTurnStart(state: TurnStreamState, turn: number): void {
  if (!Number.isInteger(turn)) return
  if (state.turn === null) state.turn = turn
}

/** Fold a durable assistant/message event into the turn's final reply metadata. */
export function observeAssistantMessage(state: TurnStreamState, eventData: any): void {
  if (eventData === null || typeof eventData !== 'object') return
  const turn = finiteNumber(eventData.turn)
  if (state.turn !== null && turn !== null && turn !== state.turn) return
  if (state.turn === null && turn !== null) state.turn = turn
  const blocks = Array.isArray(eventData.message?.content) ? eventData.message.content : []
  const text = blocks
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('\n')
    .trim()
  const toolCalls = blocks.some((block: any) => block?.type === 'tool-call' || block?.type === 'tool-result' || block?.type === 'tool-addition')
  state.assistantCount += 1
  state.hasAssistant = true
  state.finalText = text
  if (toolCalls) {
    state.toolCall = true
    state.multiAttempt = true
  }
  if (state.assistantCount > 1) state.multiAttempt = true
  const step = finiteNumber(eventData.step)
  if (step !== null) {
    if (state.firstStep === null) state.firstStep = step
    else if (step !== state.firstStep) state.multiAttempt = true
  }
}

/** Track tool/call session events as evidence of an intermediate step. */
export function observeToolCallEvent(state: TurnStreamState): void {
  state.toolCall = true
  state.multiAttempt = true
}

/** Text of the latest stream attempt only (never concatenates attempts). */
export function streamFullText(state: TurnStreamState): string {
  const attemptId = state.attemptOrder.length > 0 ? state.attemptOrder[state.attemptOrder.length - 1] : null
  if (attemptId === null) return ''
  return attemptText(state, attemptId)
}

function attemptText(state: TurnStreamState, attemptId: string): string {
  const attempt = state.attempts.get(attemptId)
  if (attempt === undefined) return ''
  const entries = [...attempt.chunks.values()].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
  return entries.map((entry) => entry.text).join('')
}

/** Final reply: durable last assistant message when available, otherwise latest attempt stream text. */
export function streamingReplyText(state: TurnStreamState): string {
  if (state.hasAssistant) return state.finalText ?? ''
  return streamFullText(state).trim()
}

/**
 * Segmentation is only allowed for a single, tool-call-free, non-retried attempt whose turn has
 * run at least firstDelayMs. Otherwise intermediate drafts cannot be distinguished from the final answer.
 */
export function segmentationAllowed(state: TurnStreamState, config: StreamConfig | undefined, now: number = Date.now()): { ok: boolean; elapsedMs: number; reason: string } {
  const elapsedMs = now - state.turnStart
  const cfg = config ?? {}
  if (cfg.enabled !== true) return { ok: false, elapsedMs, reason: 'stream-disabled' }
  if (state.toolCall) return { ok: false, elapsedMs, reason: 'tool-call' }
  if (state.attemptOrder.length > 1 || state.multiAttempt) return { ok: false, elapsedMs, reason: 'multi-attempt' }
  if (state.retryOrAbandoned) return { ok: false, elapsedMs, reason: 'retry-or-abandoned' }
  if (elapsedMs < Number(cfg.firstDelayMs ?? 0)) return { ok: false, elapsedMs, reason: 'fast-turn' }
  return { ok: true, elapsedMs, reason: 'ok' }
}

/**
 * Split the confirmed final reply into ordered QQ segments that concatenate back to the exact input.
 * Prefers paragraph / newline / sentence boundaries; never drops or duplicates characters.
 */
export function splitReplySegments(text: string, options: { minChars?: number; maxChars?: number } = {}): string[] {
  const source = String(text ?? '')
  const minChars = options.minChars ?? STREAM_MIN_CHARS
  const maxChars = options.maxChars ?? STREAM_MAX_SEGMENT_CHARS
  if (source.length === 0) return ['']
  if (source.length <= minChars) return [source]
  const count = Math.max(2, Math.ceil(source.length / maxChars))
  const parts: string[] = []
  let start = 0
  for (let index = 0; index < count - 1 && start < source.length; index += 1) {
    const remainingSegments = count - index
    const target = Math.ceil((source.length - start) / remainingSegments)
    let cut = Math.min(source.length, start + target)
    // Prefer a nearby boundary without moving away from the start or losing characters.
    const minCut = start + Math.max(1, Math.floor(target * 0.6))
    const maxCut = Math.min(source.length, start + Math.ceil(target * 1.4))
    if (cut < source.length) {
      for (const token of ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', ';', '，', ', ', ' ']) {
        const idx = source.lastIndexOf(token, maxCut)
        if (idx >= minCut && idx + token.length <= maxCut) {
          cut = idx + token.length
          break
        }
      }
    }
    cut = Math.max(start + 1, cut)
    const code = source.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff && cut - 1 > start) cut -= 1
    if (cut > source.length) cut = source.length
    parts.push(source.slice(start, cut))
    start = cut
  }
  if (start < source.length) parts.push(source.slice(start))
  else if (parts.length > 0) {
    // Ensure no empty trailing segment when cut landed on the end.
  }
  return parts.length > 0 ? parts : [source]
}
