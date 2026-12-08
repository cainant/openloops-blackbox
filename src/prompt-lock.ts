import { inspectRun } from './inspector.js'
import {
  BlackboxBundle,
  CheckPromptLockOptions,
  PROMPT_LOCK_VERSION,
  PromptLockCheckResult,
  PromptLockEntry,
  PromptLockError,
  PromptLockLoopDrift,
  PromptLockfile,
  RunInspection,
} from './types.js'
import { isPlainObject, sortedUniqueStrings } from './utils.js'

function toInspection(input: BlackboxBundle | RunInspection): RunInspection {
  if (isPlainObject(input) && 'fingerprint' in input && 'summary' in input && 'diagnostics' in input) {
    return input as RunInspection
  }
  return inspectRun(input)
}

function getOwnEntry(record: Record<string, PromptLockEntry>, key: string): PromptLockEntry | undefined {
  if (!Object.hasOwn(record, key)) return undefined
  return Object.getOwnPropertyDescriptor(record, key)?.value as PromptLockEntry | undefined
}

function setOwnEntry(record: Record<string, PromptLockEntry>, key: string, value: PromptLockEntry): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}

function collectByLoop(inspection: RunInspection): Record<string, PromptLockEntry> {
  const byLoopMap = new Map<string, PromptLockEntry>()

  for (const task of inspection.tasks) {
    const loopName = task.loopName ?? inspection.chat?.loopName ?? 'default'
    const existing = byLoopMap.get(loopName) ?? {
      loopName,
      systemHashes: [],
      toolsHashes: [],
      toolNames: [],
    }
    const sys = [...existing.systemHashes]
    const tools = [...existing.toolsHashes]
    const names = [...existing.toolNames]

    for (const turn of task.turns) {
      for (const h of turn.request?.system ?? []) sys.push(h)
      if (turn.request?.tools) tools.push(turn.request.tools)
      for (const tool of turn.tools ?? []) names.push(tool.name)
    }

    byLoopMap.set(loopName, {
      loopName,
      systemHashes: sortedUniqueStrings(sys),
      toolsHashes: sortedUniqueStrings(tools),
      toolNames: sortedUniqueStrings(names),
    })
  }

  const byLoop: Record<string, PromptLockEntry> = {}
  for (const key of Array.from(byLoopMap.keys()).sort()) {
    setOwnEntry(byLoop, key, byLoopMap.get(key)!)
  }
  return byLoop
}

export function createPromptLock(
  input: BlackboxBundle | RunInspection,
  options: { generatedAt?: string; sourceLabel?: string } = {},
): PromptLockfile {
  const inspection = toInspection(input)
  const byLoop = collectByLoop(inspection)
  const normalizedLabel = options.sourceLabel ? options.sourceLabel.replace(/\\/g, '/') : undefined

  return {
    lockVersion: PROMPT_LOCK_VERSION,
    ...(options.generatedAt ? { generatedAt: options.generatedAt } : {}),
    ...(normalizedLabel ? { sourceLabel: normalizedLabel } : {}),
    systemHashes: [...inspection.fingerprint.systemHashes],
    toolsHashes: [...inspection.fingerprint.toolsHashes],
    allHashes: [...inspection.fingerprint.allHashes],
    toolNames: [...inspection.fingerprint.toolNames],
    byLoop,
  }
}

export function parsePromptLock(input: string | unknown): PromptLockfile {
  let parsed: unknown = input
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input) as unknown
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new PromptLockError(`Invalid prompt lock JSON: ${msg}`)
    }
  }

  if (!isPlainObject(parsed)) {
    throw new PromptLockError('Prompt lockfile must be a JSON object')
  }
  if (parsed.lockVersion !== PROMPT_LOCK_VERSION) {
    throw new PromptLockError(
      `Unsupported prompt lockVersion: expected ${PROMPT_LOCK_VERSION}, received ${String(parsed.lockVersion)}`,
    )
  }
  if (parsed.generatedAt !== undefined && typeof parsed.generatedAt !== 'string') {
    throw new PromptLockError('Prompt lockfile field "generatedAt" must be a string when provided')
  }

  const stringArrayFields = ['systemHashes', 'toolsHashes', 'allHashes', 'toolNames'] as const
  for (const field of stringArrayFields) {
    const val = parsed[field]
    if (!Array.isArray(val) || !val.every(item => typeof item === 'string')) {
      throw new PromptLockError(`Prompt lockfile field "${field}" must be an array of strings`)
    }
  }

  if (!isPlainObject(parsed.byLoop)) {
    throw new PromptLockError('Prompt lockfile field "byLoop" must be an object')
  }

  for (const [loopKey, entry] of Object.entries(parsed.byLoop)) {
    if (!isPlainObject(entry)) {
      throw new PromptLockError(`Prompt lockfile entry "byLoop.${loopKey}" must be an object`)
    }
    if (entry.loopName !== undefined && typeof entry.loopName !== 'string') {
      throw new PromptLockError(`Prompt lockfile field "byLoop.${loopKey}.loopName" must be a string`)
    }
    for (const field of ['systemHashes', 'toolsHashes', 'toolNames'] as const) {
      const val = entry[field]
      if (!Array.isArray(val) || !val.every(item => typeof item === 'string')) {
        throw new PromptLockError(
          `Prompt lockfile field "byLoop.${loopKey}.${field}" must be an array of strings`,
        )
      }
    }
  }

  return parsed as unknown as PromptLockfile
}

export function checkPromptLock(
  input: BlackboxBundle | RunInspection,
  lockfile: PromptLockfile,
  options: CheckPromptLockOptions = {},
): PromptLockCheckResult {
  const inspection = toInspection(input)
  const fp = inspection.fingerprint
  const allowSubset = options.allowSubset === true

  const lockSys = new Set(lockfile.systemHashes)
  const runSys = new Set(fp.systemHashes)
  const addedSystemHashes = fp.systemHashes.filter(h => !lockSys.has(h))
  const removedSystemHashes = lockfile.systemHashes.filter(h => !runSys.has(h))

  const lockTools = new Set(lockfile.toolsHashes)
  const runTools = new Set(fp.toolsHashes)
  const addedToolsHashes = fp.toolsHashes.filter(h => !lockTools.has(h))
  const removedToolsHashes = lockfile.toolsHashes.filter(h => !runTools.has(h))

  const lockNames = new Set(lockfile.toolNames)
  const runNames = new Set(fp.toolNames)
  const addedToolNames = fp.toolNames.filter(n => !lockNames.has(n))
  const removedToolNames = lockfile.toolNames.filter(n => !runNames.has(n))

  const mismatchedSnapshotHashes = [...inspection.summary.mismatchedSnapshotHashes]

  const loopDrifts: PromptLockLoopDrift[] = []
  const runByLoop = collectByLoop(inspection)
  const hasLockedLoops = Object.keys(lockfile.byLoop).length > 0
  const loopKeys = hasLockedLoops ? Object.keys(runByLoop) : []

  for (const loopName of loopKeys) {
    const expected = getOwnEntry(lockfile.byLoop, loopName)
    const actual = getOwnEntry(runByLoop, loopName)!
    if (!expected) {
      loopDrifts.push({
        loopName,
        reasons: [`Unexpected loop "${loopName}" not present in lockfile`],
      })
      continue
    }

    const loopReasons: string[] = []
    const expSys = new Set(expected.systemHashes)
    const actSys = new Set(actual.systemHashes)
    const expTools = new Set(expected.toolsHashes)
    const actTools = new Set(actual.toolsHashes)

    const extraSys = actual.systemHashes.filter(h => !expSys.has(h))
    const missingSys = expected.systemHashes.filter(h => !actSys.has(h))
    const extraTools = actual.toolsHashes.filter(h => !expTools.has(h))
    const missingTools = expected.toolsHashes.filter(h => !actTools.has(h))

    if (extraSys.length) loopReasons.push(`unexpected system hashes: ${extraSys.join(', ')}`)
    if (!allowSubset && missingSys.length) loopReasons.push(`missing system hashes: ${missingSys.join(', ')}`)
    if (extraTools.length) loopReasons.push(`unexpected tool hashes: ${extraTools.join(', ')}`)
    if (!allowSubset && missingTools.length) loopReasons.push(`missing tool hashes: ${missingTools.join(', ')}`)

    if (loopReasons.length) {
      loopDrifts.push({ loopName, reasons: loopReasons })
    }
  }

  if (!allowSubset && hasLockedLoops) {
    for (const expectedLoop of Object.keys(lockfile.byLoop)) {
      if (!Object.hasOwn(runByLoop, expectedLoop)) {
        loopDrifts.push({
          loopName: expectedLoop,
          reasons: [`Locked loop "${expectedLoop}" did not execute in run`],
        })
      }
    }
  }

  const systemPromptChanged =
    addedSystemHashes.length > 0 || (!allowSubset && removedSystemHashes.length > 0)
  const toolListChanged =
    addedToolsHashes.length > 0 ||
    (!allowSubset && removedToolsHashes.length > 0) ||
    addedToolNames.length > 0 ||
    (!allowSubset && removedToolNames.length > 0)

  const reasons: string[] = []
  if (mismatchedSnapshotHashes.length) {
    reasons.push(`Snapshot hash integrity mismatch: ${mismatchedSnapshotHashes.join(', ')}`)
  }
  if (addedSystemHashes.length) {
    reasons.push(`Unexpected system prompt hashes: ${addedSystemHashes.join(', ')}`)
  }
  if (!allowSubset && removedSystemHashes.length) {
    reasons.push(`Missing locked system prompt hashes: ${removedSystemHashes.join(', ')}`)
  }
  if (addedToolsHashes.length) {
    reasons.push(`Unexpected tool list hashes: ${addedToolsHashes.join(', ')}`)
  }
  if (!allowSubset && removedToolsHashes.length) {
    reasons.push(`Missing locked tool list hashes: ${removedToolsHashes.join(', ')}`)
  }
  if (addedToolNames.length) {
    reasons.push(`Added tools: ${addedToolNames.join(', ')}`)
  }
  if (!allowSubset && removedToolNames.length) {
    reasons.push(`Removed tools: ${removedToolNames.join(', ')}`)
  }
  for (const drift of loopDrifts) {
    reasons.push(`Loop "${drift.loopName}": ${drift.reasons.join('; ')}`)
  }

  const ok =
    mismatchedSnapshotHashes.length === 0 &&
    !systemPromptChanged &&
    !toolListChanged &&
    loopDrifts.length === 0

  return {
    ok,
    systemPromptChanged,
    toolListChanged,
    addedSystemHashes,
    removedSystemHashes,
    addedToolsHashes,
    removedToolsHashes,
    addedToolNames,
    removedToolNames,
    mismatchedSnapshotHashes,
    loopDrifts,
    reasons,
  }
}
