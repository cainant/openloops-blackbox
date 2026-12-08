import { createHash } from 'node:crypto'
import type { BundleTask, LLMToolDefinition, TokenUsage } from './types.js'

const HEX_24_RE = /^[a-f0-9]{24}$/i

export const OPENLOOPS_WRAPPER_TOOLS = new Set(['step', 'reflect'])

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function idToString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === 'object') {
    const candidate = value as { toHexString?: () => string; toString?: () => string }
    if (typeof candidate.toHexString === 'function') {
      return candidate.toHexString()
    }
    if (typeof candidate.toString === 'function') {
      const text = candidate.toString()
      if (text && text !== '[object Object]') return text
    }
  }
  return undefined
}

export function isHexObjectId(value: string): boolean {
  return HEX_24_RE.test(value)
}

export function objectIdTimestampMs(id?: string): number | undefined {
  if (!id || !isHexObjectId(id)) return undefined
  const seconds = Number.parseInt(id.slice(0, 8), 16)
  return Number.isFinite(seconds) ? seconds * 1000 : undefined
}

/**
 * Deterministic 24-hex ObjectId converter used only on transient copies
 * passed into openloops' BaseEntity.fromJSON so synthetic IDs never trigger
 * nanosaas ObjectId validation errors while real 24-hex IDs stay unchanged.
 */
export function toDeterministicObjectIdString(value: unknown): string | undefined {
  const raw = idToString(value)
  if (!raw) return undefined
  if (isHexObjectId(raw)) return raw
  return createHash('sha256').update(`openloops-blackbox-id:${raw}`).digest('hex').slice(0, 24)
}

export function toIsoTimestamp(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? undefined : parsed.toISOString()
  }
  return undefined
}

export function toEpochMs(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isNaN(ms) ? undefined : ms
  }
  if (typeof value === 'string' || typeof value === 'number') {
    const ms = new Date(value).getTime()
    return Number.isNaN(ms) ? undefined : ms
  }
  return undefined
}

export function isValidDateLike(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime())
  if (typeof value === 'string' && value.trim().length > 0) {
    return !Number.isNaN(new Date(value).getTime())
  }
  return false
}

function taskTimestampMs(task: BundleTask): number | undefined {
  const created = toEpochMs(task.createdAt)
  if (created !== undefined) return created
  const oidTime = objectIdTimestampMs(idToString(task._id))
  if (oidTime !== undefined) return oidTime
  const turnStarts = (task.turns ?? [])
    .map(t => toEpochMs(t.startedAt))
    .filter((ms): ms is number => ms !== undefined)
  if (turnStarts.length > 0) {
    return turnStarts.reduce((min, ms) => Math.min(min, ms), turnStarts[0]!)
  }
  return undefined
}

/**
 * Sorts tasks deterministically from oldest to newest so `tasks[tasks.length - 1]`
 * is the latest task even when repositories (such as openloops' default `_id: -1`)
 * return newest-first. Uses a transitive timestamp/id ordering refined by a cycle-safe
 * Kahn topological pass over `previousTaskId` edges.
 */
export function sortTasksChronologically<T extends BundleTask>(tasks: readonly T[]): T[] {
  if (tasks.length <= 1) return [...tasks]

  const entries = tasks.map((task, idx) => ({
    task,
    idx,
    id: idToString(task._id),
    ts: taskTimestampMs(task),
  }))

  // Strict weak ordering for base rank
  const baseOrder = [...entries].sort((a, b) => {
    if (a.ts !== undefined && b.ts !== undefined && a.ts !== b.ts) {
      return a.ts - b.ts
    }
    if (a.ts !== undefined && b.ts === undefined) return -1
    if (a.ts === undefined && b.ts !== undefined) return 1
    if (a.id && b.id && a.id !== b.id) {
      return a.id.localeCompare(b.id)
    }
    return a.idx - b.idx
  })

  const rankOf = new Map<number, number>()
  const indexById = new Map<string, number>()
  baseOrder.forEach((entry, rank) => {
    rankOf.set(entry.idx, rank)
    if (entry.id && !indexById.has(entry.id)) {
      indexById.set(entry.id, entry.idx)
    }
  })

  const indegree = new Map<number, number>(entries.map(e => [e.idx, 0]))
  const dependents = new Map<number, number[]>(entries.map(e => [e.idx, []]))

  for (const entry of entries) {
    const prevId = entry.task.previousTaskId
    if (!prevId) continue
    const prevIdx = indexById.get(prevId)
    if (prevIdx !== undefined && prevIdx !== entry.idx) {
      dependents.get(prevIdx)!.push(entry.idx)
      indegree.set(entry.idx, (indegree.get(entry.idx) ?? 0) + 1)
    }
  }

  const ready: number[] = entries
    .filter(e => (indegree.get(e.idx) ?? 0) === 0)
    .map(e => e.idx)
    .sort((a, b) => rankOf.get(a)! - rankOf.get(b)!)

  const result: T[] = []
  const byIdx = new Map(entries.map(e => [e.idx, e.task]))

  while (ready.length > 0) {
    const current = ready.shift()!
    result.push(byIdx.get(current)!)
    for (const next of dependents.get(current) ?? []) {
      const nextDeg = (indegree.get(next) ?? 0) - 1
      indegree.set(next, nextDeg)
      if (nextDeg === 0) {
        ready.push(next)
        ready.sort((a, b) => rankOf.get(a)! - rankOf.get(b)!)
      }
    }
  }

  // Fallback to strict weak order if a cycle existed in previousTaskId references
  if (result.length !== tasks.length) {
    return baseOrder.map(e => e.task)
  }

  return result
}

export function roundUsd(value: number, digits = 6): number {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

export function emptyTokenUsage(): TokenUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 0,
  }
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
    totalTokens: a.totalTokens + b.totalTokens,
  }
}

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
      .filter(k => obj[k] !== undefined)
      .sort()
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export function normalizeForJson<T>(value: T): T {
  const visit = (node: unknown): unknown => {
    if (node === null || node === undefined) return node
    if (typeof node === 'bigint') return node.toString()
    if (node instanceof Date) return Number.isNaN(node.getTime()) ? undefined : node.toISOString()
    if (node instanceof Uint8Array || Buffer.isBuffer(node)) {
      return Buffer.from(node).toString('base64')
    }
    if (node instanceof Set) {
      return Array.from(node).map(visit)
    }
    if (node instanceof Map) {
      const obj: Record<string, unknown> = {}
      for (const [k, v] of node.entries()) {
        if (v !== undefined) obj[String(k)] = visit(v)
      }
      return obj
    }
    if (typeof node === 'object') {
      const candidate = node as { toHexString?: () => string; _bsontype?: string }
      if (typeof candidate.toHexString === 'function' || candidate._bsontype === 'ObjectId') {
        return idToString(node)
      }
      if (Array.isArray(node)) {
        return node.map(visit)
      }
      const result: Record<string, unknown> = {}
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (val !== undefined) {
          result[key] = visit(val)
        }
      }
      return result
    }
    return node
  }
  return visit(value) as T
}

export function parseToolsSnapshot(content?: string): LLMToolDefinition[] {
  if (typeof content !== 'string' || !content.trim()) return []
  try {
    const parsed: unknown = JSON.parse(content)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is LLMToolDefinition =>
        isPlainObject(item) && typeof item.name === 'string' && item.name.length > 0,
    )
  } catch {
    return []
  }
}

/**
 * In `plain_chat`, `function_calling`, and `function_calling_split` modes,
 * openloops@0.27.0 places the declared tool schemas inside a system snapshot
 * shaped as `{"tool_list": [...]}`.
 */
export function extractToolsFromSystemSnapshot(content?: string): LLMToolDefinition[] {
  if (typeof content !== 'string') return []
  const trimmed = content.trim()
  if (!trimmed.startsWith('{')) return []
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isPlainObject(parsed) || !Array.isArray(parsed.tool_list)) return []
    return parsed.tool_list
      .filter(
        (item): item is Record<string, unknown> =>
          isPlainObject(item) && typeof item.name === 'string' && item.name.length > 0,
      )
      .map(item => ({
        name: String(item.name),
        description: typeof item.description === 'string' ? item.description : '',
        parameters: isPlainObject(item.parameters) ? item.parameters : {},
        ...(typeof item.strict === 'boolean' ? { strict: item.strict } : {}),
      }))
  } catch {
    return []
  }
}

export function extractToolNamesFromSnapshot(content?: string): string[] {
  return parseToolsSnapshot(content).map(tool => tool.name)
}

export function uniqueStrings<T extends string = string>(values: Iterable<T>): T[] {
  return Array.from(new Set(values))
}

export function sortedUniqueStrings<T extends string = string>(values: Iterable<T>): T[] {
  return Array.from(new Set(values)).sort()
}

/**
 * Computes the exact SHA-256 snapshot hash format used by openloops
 * (`saveRequestSnapshots` in `openloops/llmcalls`).
 */
export function sha256SnapshotHash(kind: 'system' | 'tools', content: string): string {
  return createHash('sha256').update(`${kind}:${content}`).digest('hex')
}

export function safeJsonStringify(value: unknown, space = 2): string {
  try {
    return JSON.stringify(value, null, space) ?? String(value)
  } catch {
    return String(value)
  }
}

export function formatUnknownError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  if (isPlainObject(err)) {
    if (typeof err.message === 'string' && err.message) return err.message
    if (typeof err.errorMessage === 'string' && err.errorMessage) {
      const details = err.errorDetails !== undefined ? ` (${safeJsonStringify(err.errorDetails, 0)})` : ''
      return `${err.errorMessage}${details}`
    }
    return safeJsonStringify(err, 0)
  }
  return String(err)
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value === 0) return '$0.0000'
  if (Math.abs(value) < 0.01) return `$${value.toFixed(6)}`
  return `$${value.toFixed(4)}`
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = ((ms % 60_000) / 1000).toFixed(1)
  return `${mins}m ${secs}s`
}
