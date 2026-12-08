import { snapshotHashesOf, type TurnRecord } from 'openloops/tasks'
import {
  BLACKBOX_SCHEMA_VERSION,
  BlackboxBundle,
  BlackboxBundleError,
  BundleSnapshot,
  BundleValidationIssue,
  CollectRunBundleParams,
  PaginationOptions,
  RunBundleSources,
  UseCaseOrArray,
  ValidationResult,
} from './types.js'
import {
  idToString,
  isPlainObject,
  isValidDateLike,
  normalizeForJson,
  sortTasksChronologically,
  stableStringify,
  uniqueStrings,
} from './utils.js'

const ARRAY_KEYS = ['tasks', 'actions', 'traces', 'llmCalls', 'snapshots'] as const

function unpackPage<T>(
  result: UseCaseOrArray<T> | undefined | null,
): { items: T[]; hasMore: boolean; isPlainArray: boolean } {
  if (!result) return { items: [], hasMore: false, isPlainArray: false }
  if (Array.isArray(result)) return { items: result, hasMore: false, isPlainArray: true }
  if (isPlainObject(result) && Array.isArray(result.items)) {
    return { items: result.items, hasMore: result.hasMore === true, isPlainArray: false }
  }
  return { items: [], hasMore: false, isPlainArray: false }
}

function validateOptionalString(
  obj: Record<string, unknown>,
  field: string,
  path: string,
  issues: BundleValidationIssue[],
): void {
  const val = obj[field]
  if (val !== undefined && typeof val !== 'string') {
    issues.push({ path: `${path}.${field}`, message: `${field} must be a string when provided` })
  }
}

function validateOptionalDateFields(
  obj: Record<string, unknown>,
  fields: readonly string[],
  path: string,
  issues: BundleValidationIssue[],
): void {
  for (const field of fields) {
    const val = obj[field]
    if (val !== undefined && !isValidDateLike(val)) {
      issues.push({ path: `${path}.${field}`, message: `${field} must be a valid Date or ISO date string` })
    }
  }
}

function validateBaseEntityFields(
  obj: Record<string, unknown>,
  path: string,
  issues: BundleValidationIssue[],
): void {
  if (obj.__v !== undefined && (typeof obj.__v !== 'number' || !Number.isFinite(obj.__v))) {
    issues.push({ path: `${path}.__v`, message: '__v must be a finite number' })
  }
  if (obj.deletedReason !== undefined && typeof obj.deletedReason !== 'string') {
    issues.push({ path: `${path}.deletedReason`, message: 'deletedReason must be a string' })
  }
  validateOptionalDateFields(obj, ['createdAt', 'updatedAt', 'deletedAt', 'archivedAt'], path, issues)
  if (obj.sharedWith !== undefined) {
    if (!Array.isArray(obj.sharedWith) || !obj.sharedWith.every(isPlainObject)) {
      issues.push({ path: `${path}.sharedWith`, message: 'sharedWith must be an array of objects' })
    }
  }
}

function validateTurn(turn: unknown, path: string, issues: BundleValidationIssue[]): void {
  if (!isPlainObject(turn)) {
    issues.push({ path, message: 'Turn entry must be an object' })
    return
  }
  if (typeof turn.turn !== 'number' || !Number.isFinite(turn.turn)) {
    issues.push({ path: `${path}.turn`, message: 'Turn number must be a finite number' })
  }
  if (turn.costInUsd !== undefined && (typeof turn.costInUsd !== 'number' || !Number.isFinite(turn.costInUsd))) {
    issues.push({ path: `${path}.costInUsd`, message: 'costInUsd must be a finite number' })
  }
  if (
    turn.durationMs !== undefined &&
    (typeof turn.durationMs !== 'number' || !Number.isFinite(turn.durationMs) || turn.durationMs < 0)
  ) {
    issues.push({ path: `${path}.durationMs`, message: 'durationMs must be a non-negative finite number' })
  }
  validateOptionalDateFields(turn, ['startedAt'], path, issues)
  validateOptionalString(turn, 'provider', path, issues)
  validateOptionalString(turn, 'model', path, issues)
  validateOptionalString(turn, 'mode', path, issues)
  validateOptionalString(turn, 'skill', path, issues)
  validateOptionalString(turn, 'openloopsVersion', path, issues)
  if (turn.request !== undefined) {
    if (!isPlainObject(turn.request)) {
      issues.push({ path: `${path}.request`, message: 'request must be an object' })
    } else {
      if (!Array.isArray(turn.request.system) || !turn.request.system.every(h => typeof h === 'string')) {
        issues.push({ path: `${path}.request.system`, message: 'request.system must be an array of strings' })
      }
      if (turn.request.tools !== undefined && typeof turn.request.tools !== 'string') {
        issues.push({ path: `${path}.request.tools`, message: 'request.tools must be a string hash' })
      }
    }
  }
}

export function validateBundle(input: unknown): ValidationResult {
  const issues: BundleValidationIssue[] = []

  if (!isPlainObject(input)) {
    return {
      valid: false,
      issues: [{ path: '', message: 'Bundle must be a JSON object' }],
    }
  }

  if (input.schemaVersion !== BLACKBOX_SCHEMA_VERSION) {
    issues.push({
      path: 'schemaVersion',
      message: `Unsupported schemaVersion: expected ${BLACKBOX_SCHEMA_VERSION}, received ${String(input.schemaVersion)}`,
    })
  }

  if (input.chat !== undefined && input.chat !== null) {
    if (!isPlainObject(input.chat)) {
      issues.push({ path: 'chat', message: 'chat must be an object or null when provided' })
    } else {
      validateBaseEntityFields(input.chat, 'chat', issues)
      validateOptionalString(input.chat, 'title', 'chat', issues)
      if (input.chat.messages !== undefined) {
        if (!Array.isArray(input.chat.messages)) {
          issues.push({ path: 'chat.messages', message: 'chat.messages must be an array' })
        } else {
          input.chat.messages.forEach((msg, i) => {
            const mp = `chat.messages[${i}]`
            if (!isPlainObject(msg)) {
              issues.push({ path: mp, message: 'Message entry must be an object' })
              return
            }
            validateOptionalString(msg, 'role', mp, issues)
            validateOptionalString(msg, 'content', mp, issues)
            validateOptionalString(msg, 'source', mp, issues)
            validateBaseEntityFields(msg, mp, issues)
          })
        }
      }
    }
  }

  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      issues.push({ path: 'metadata', message: 'metadata must be an object when provided' })
    } else if (
      input.metadata.destructiveTools !== undefined &&
      (!Array.isArray(input.metadata.destructiveTools) ||
        !input.metadata.destructiveTools.every(item => typeof item === 'string'))
    ) {
      issues.push({
        path: 'metadata.destructiveTools',
        message: 'metadata.destructiveTools must be an array of tool names',
      })
    }
  }

  for (const key of ARRAY_KEYS) {
    if (!Array.isArray(input[key])) {
      issues.push({ path: key, message: `${key} must be an array` })
    }
  }

  const referencedToolsHashes = new Set<string>()

  if (Array.isArray(input.tasks)) {
    input.tasks.forEach((task, i) => {
      const taskPath = `tasks[${i}]`
      if (!isPlainObject(task)) {
        issues.push({ path: taskPath, message: 'Task entry must be an object' })
        return
      }
      validateBaseEntityFields(task, taskPath, issues)
      validateOptionalString(task, 'status', taskPath, issues)
      validateOptionalString(task, 'goal', taskPath, issues)
      validateOptionalString(task, 'loopName', taskPath, issues)
      validateOptionalString(task, 'opening', taskPath, issues)
      validateOptionalString(task, 'summary', taskPath, issues)
      if (task.turns !== undefined) {
        if (!Array.isArray(task.turns)) {
          issues.push({ path: `${taskPath}.turns`, message: 'turns must be an array' })
        } else {
          task.turns.forEach((turn, j) => {
            validateTurn(turn, `${taskPath}.turns[${j}]`, issues)
            if (isPlainObject(turn) && isPlainObject(turn.request) && typeof turn.request.tools === 'string') {
              referencedToolsHashes.add(turn.request.tools)
            }
          })
        }
      }
    })
  }

  if (Array.isArray(input.actions)) {
    input.actions.forEach((action, i) => {
      const path = `actions[${i}]`
      if (!isPlainObject(action)) {
        issues.push({ path, message: 'Action entry must be an object' })
        return
      }
      validateBaseEntityFields(action, path, issues)
      validateOptionalString(action, 'name', path, issues)
      validateOptionalString(action, 'status', path, issues)
      validateOptionalString(action, 'stepId', path, issues)
      validateOptionalString(action, 'notice', path, issues)
      validateOptionalString(action, 'requestedName', path, issues)
      validateOptionalDateFields(action, ['startedAt', 'completedAt'], path, issues)
      if (action.turn !== undefined && (typeof action.turn !== 'number' || !Number.isFinite(action.turn))) {
        issues.push({ path: `${path}.turn`, message: 'turn must be a finite number' })
      }
      if (action.destructive !== undefined && typeof action.destructive !== 'boolean') {
        issues.push({ path: `${path}.destructive`, message: 'destructive must be a boolean' })
      }
    })
  }

  if (Array.isArray(input.traces)) {
    input.traces.forEach((trace, i) => {
      const path = `traces[${i}]`
      if (!isPlainObject(trace)) {
        issues.push({ path, message: 'Trace entry must be an object' })
        return
      }
      validateBaseEntityFields(trace, path, issues)
      validateOptionalString(trace, 'node', path, issues)
      validateOptionalString(trace, 'kind', path, issues)
      validateOptionalDateFields(trace, ['timestamp', 'startedAt'], path, issues)
      if (
        trace.durationMs !== undefined &&
        (typeof trace.durationMs !== 'number' || !Number.isFinite(trace.durationMs) || trace.durationMs < 0)
      ) {
        issues.push({ path: `${path}.durationMs`, message: 'durationMs must be a non-negative finite number' })
      }
    })
  }

  if (Array.isArray(input.llmCalls)) {
    input.llmCalls.forEach((call, i) => {
      const path = `llmCalls[${i}]`
      if (!isPlainObject(call)) {
        issues.push({ path, message: 'LLMCall entry must be an object' })
        return
      }
      validateBaseEntityFields(call, path, issues)
      validateOptionalString(call, 'status', path, issues)
      validateOptionalString(call, 'origin', path, issues)
      validateOptionalString(call, 'error', path, issues)
      if (call.costInUsd !== undefined && (typeof call.costInUsd !== 'number' || !Number.isFinite(call.costInUsd))) {
        issues.push({ path: `${path}.costInUsd`, message: 'costInUsd must be a finite number' })
      }
      if (
        call.durationMs !== undefined &&
        (typeof call.durationMs !== 'number' || !Number.isFinite(call.durationMs) || call.durationMs < 0)
      ) {
        issues.push({ path: `${path}.durationMs`, message: 'durationMs must be a non-negative finite number' })
      }
    })
  }

  if (Array.isArray(input.snapshots)) {
    input.snapshots.forEach((snapshot, i) => {
      const path = `snapshots[${i}]`
      if (!isPlainObject(snapshot)) {
        issues.push({ path, message: 'Snapshot entry must be an object' })
        return
      }
      if (typeof snapshot.hash !== 'string' || snapshot.hash.trim().length === 0) {
        issues.push({ path: `${path}.hash`, message: 'Snapshot hash must be a non-empty string' })
      }
      if (snapshot.kind !== undefined && snapshot.kind !== 'system' && snapshot.kind !== 'tools') {
        issues.push({ path: `${path}.kind`, message: 'Snapshot kind must be "system" or "tools"' })
      }
      if (snapshot.content !== undefined && typeof snapshot.content !== 'string') {
        issues.push({ path: `${path}.content`, message: 'Snapshot content must be a string' })
      }

      const isToolsSnapshot =
        snapshot.kind === 'tools' ||
        (typeof snapshot.hash === 'string' && referencedToolsHashes.has(snapshot.hash))
      if (isToolsSnapshot && typeof snapshot.content === 'string') {
        try {
          const parsed: unknown = JSON.parse(snapshot.content)
          if (
            !Array.isArray(parsed) ||
            !parsed.every(item => isPlainObject(item) && typeof item.name === 'string' && item.name.length > 0)
          ) {
            issues.push({
              path: `${path}.content`,
              message: 'Tools snapshot content must be a JSON array of tool objects with a string "name"',
            })
          }
        } catch {
          issues.push({ path: `${path}.content`, message: 'Tools snapshot content must be valid JSON' })
        }
      }
    })
  }

  return { valid: issues.length === 0, issues }
}

export function parseBundle(input: string | unknown): BlackboxBundle {
  let parsed: unknown = input
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input) as unknown
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new BlackboxBundleError(`Invalid bundle JSON: ${msg}`, [{ path: '', message: msg }])
    }
  }

  const validation = validateBundle(parsed)
  if (!validation.valid) {
    const summary = validation.issues.map(i => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ')
    throw new BlackboxBundleError(`Invalid blackbox bundle: ${summary}`, validation.issues)
  }

  return parsed as BlackboxBundle
}

export function serializeBundle(bundle: BlackboxBundle, pretty = true): string {
  const normalized = normalizeForJson(bundle)
  const validated = parseBundle(normalized)
  return JSON.stringify(validated, null, pretty ? 2 : undefined)
}

async function collectAllPages<T extends object>(
  label: string,
  fetchPage: (options: PaginationOptions) => Promise<UseCaseOrArray<T>>,
  opts: { pageSize: number; maxPages: number; onTruncated: 'throw' | 'record'; truncated: string[] },
): Promise<T[]> {
  const collected: T[] = []
  const seenIds = new Set<string>()
  let prevPayloadSignature = ''

  const handleTruncated = (reason: string) => {
    if (opts.onTruncated === 'throw') {
      throw new BlackboxBundleError(`Collection source "${label}" ${reason}`, [
        { path: label, message: reason },
      ])
    }
    opts.truncated.push(label)
  }

  for (let page = 1; page <= opts.maxPages; page++) {
    const result = await fetchPage({ page, limit: opts.pageSize })
    const { items, hasMore, isPlainArray } = unpackPage(result)

    if (items.length === 0) {
      if (hasMore) {
        handleTruncated(`returned empty page ${page} with hasMore=true`)
      }
      return collected
    }

    let added = 0
    for (const item of items) {
      const id = idToString((item as { _id?: unknown })._id)
      if (id) {
        if (seenIds.has(id)) continue
        seenIds.add(id)
      }
      collected.push(item)
      added++
    }

    const pageSignature = stableStringify(items)
    const repeatedPage = page > 1 && (added === 0 || pageSignature === prevPayloadSignature)
    prevPayloadSignature = pageSignature

    const maybeMore = isPlainArray ? items.length >= opts.pageSize : hasMore

    if (repeatedPage) {
      if (maybeMore) {
        handleTruncated(`returned repeated page ${page} without advancing pagination`)
      }
      return collected
    }

    if (!maybeMore) {
      return collected
    }

    if (page === opts.maxPages) {
      handleTruncated(`exceeded maxPages (${opts.maxPages}) with more results available`)
    }
  }

  return collected
}

export async function collectRunBundle(
  sources: RunBundleSources,
  params: CollectRunBundleParams,
): Promise<BlackboxBundle> {
  if (!params.chatId || !params.chatId.trim()) {
    throw new BlackboxBundleError('collectRunBundle requires a non-empty chatId', [
      { path: 'chatId', message: 'chatId is required' },
    ])
  }

  const pageSize = params.pageSize ?? 100
  const maxPages = params.maxPages ?? 50
  const onTruncated = params.onTruncated ?? 'throw'
  const truncated: string[] = []

  const [chat, rawTasks, rawTraces, rawLLMCalls] = await Promise.all([
    sources.getChat ? sources.getChat(params.chatId) : Promise.resolve(undefined),
    collectAllPages('tasks', opts => sources.listTasksByChat(params.chatId, opts), {
      pageSize,
      maxPages,
      onTruncated,
      truncated,
    }),
    sources.listTracesByChat
      ? collectAllPages('traces', opts => sources.listTracesByChat!(params.chatId, opts), {
          pageSize,
          maxPages,
          onTruncated,
          truncated,
        })
      : Promise.resolve([]),
    sources.listLLMCallsByChat
      ? collectAllPages('llmCalls', opts => sources.listLLMCallsByChat!(params.chatId, opts), {
          pageSize,
          maxPages,
          onTruncated,
          truncated,
        })
      : Promise.resolve([]),
  ])

  let tasks = rawTasks
  const allowedTaskIds = params.taskIds?.length ? new Set(params.taskIds) : undefined
  if (allowedTaskIds) {
    tasks = tasks.filter(task => {
      const id = idToString(task._id)
      return id !== undefined && allowedTaskIds.has(id)
    })
  }
  tasks = sortTasksChronologically(tasks)

  const traces = allowedTaskIds
    ? rawTraces.filter(tr => {
        const tid = idToString(tr.taskId)
        return tid !== undefined && allowedTaskIds.has(tid)
      })
    : rawTraces

  const llmCalls = allowedTaskIds
    ? rawLLMCalls.filter(call => {
        const tid = idToString(call.taskId)
        return tid !== undefined && allowedTaskIds.has(tid)
      })
    : rawLLMCalls

  const actionLists = await Promise.all(
    tasks.map(async task => {
      const taskId = idToString(task._id)
      if (!taskId) return []
      return collectAllPages(`actions(${taskId})`, opts => sources.listActionsByTask(taskId, opts), {
        pageSize,
        maxPages,
        onTruncated,
        truncated,
      })
    }),
  )

  const seenActionIds = new Set<string>()
  const actions = actionLists.flat().filter(action => {
    const id = idToString(action._id)
    if (!id) return true
    if (seenActionIds.has(id)) return false
    seenActionIds.add(id)
    return true
  })

  const hashes = uniqueStrings(
    tasks.flatMap(task => (task.turns ?? []).flatMap(turn => snapshotHashesOf(turn as TurnRecord))),
  )

  const rawSnapshots = hashes.length && sources.getSnapshotsByHashes
    ? await sources.getSnapshotsByHashes(hashes)
    : []

  const seenSnapHashes = new Set<string>()
  const snapshots: BundleSnapshot[] = []
  for (const snap of rawSnapshots) {
    if (!snap.hash || seenSnapHashes.has(snap.hash)) continue
    seenSnapHashes.add(snap.hash)
    snapshots.push(snap)
  }

  const bundle: BlackboxBundle = {
    schemaVersion: BLACKBOX_SCHEMA_VERSION,
    chat: chat ? normalizeForJson(chat) : null,
    tasks: normalizeForJson(tasks),
    actions: normalizeForJson(actions),
    traces: normalizeForJson(traces),
    llmCalls: normalizeForJson(llmCalls),
    snapshots: normalizeForJson(snapshots),
    metadata: {
      capturedAt: new Date().toISOString(),
      source: 'collectRunBundle',
      ...params.metadata,
      ...(truncated.length ? { truncated } : {}),
    },
  }

  return parseBundle(bundle)
}
