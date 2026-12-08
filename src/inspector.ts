import { LLMCallStatus, LLMSnapshotKind, type LLMSnapshotProps } from 'openloops/llmcalls'
import {
  LLMInputPart,
  TaskStatus,
  rebuildLLMInput,
  snapshotHashesOf,
  type AgentActionProps,
  type AgentTaskProps,
  type RebuiltLLMInput,
  type TurnRecord,
} from 'openloops/tasks'
import type { AgentTraceEntryProps } from 'openloops/traces'
import { parseBundle } from './bundle.js'
import {
  ActionApprovalState,
  BlackboxBundle,
  BlackboxBundleError,
  BundleAction,
  BundleLLMCall,
  BundleSnapshot,
  BundleTask,
  InspectRunOptions,
  InspectedAction,
  InspectedChat,
  InspectedLLMCall,
  InspectedTask,
  InspectedTrace,
  InspectedTurn,
  InspectionDiagnostic,
  LLMToolDefinition,
  RunInspection,
  RunSummary,
  SnapshotFingerprint,
  SnapshotRecordSummary,
  TokenUsage,
} from './types.js'
import {
  OPENLOOPS_WRAPPER_TOOLS,
  addTokenUsage,
  emptyTokenUsage,
  extractToolNamesFromSnapshot,
  extractToolsFromSystemSnapshot,
  formatUnknownError,
  idToString,
  roundUsd,
  sha256SnapshotHash,
  sortTasksChronologically,
  sortedUniqueStrings,
  toDeterministicObjectIdString,
  toEpochMs,
  toIsoTimestamp,
  uniqueStrings,
} from './utils.js'

const VALID_TRACE_KINDS = new Set(['skill', 'node', 'agent', 'guard'])

function sanitizeEntityIds<T extends Record<string, unknown>>(obj: T): T {
  const copy: Record<string, unknown> = { ...obj }
  const idKeys = [
    '_id',
    'ownerId',
    'organizationId',
    'createdBy',
    'updatedBy',
    'deletedBy',
    'archivedBy',
    'chatId',
    'threadId',
    'taskId',
    'answerId',
  ]
  for (const key of idKeys) {
    if (copy[key] !== undefined && copy[key] !== null) {
      copy[key] = toDeterministicObjectIdString(copy[key])
    }
  }
  return copy as T
}

function toSafeTaskForRebuild(task: BundleTask): AgentTaskProps {
  const sanitized = sanitizeEntityIds(task as unknown as Record<string, unknown>) as unknown as AgentTaskProps
  if (Array.isArray(task.turns)) {
    sanitized.turns = task.turns.map(turn => ({
      ...turn,
      startedAt: turn.startedAt ? new Date(turn.startedAt) : undefined,
    })) as TurnRecord[]
  }
  return sanitized
}

function toSafeActionsForRebuild(actions: BundleAction[]): AgentActionProps[] {
  return actions.map((action, index) => {
    const rawId = idToString(action._id)
    const sanitized = sanitizeEntityIds(action as unknown as Record<string, unknown>) as unknown as AgentActionProps
    if (!sanitized.stepId) {
      // Preserve readable original ID as stepId before ObjectId normalization
      sanitized.stepId = rawId ?? `action_${index + 1}`
    }
    if (action.startedAt !== undefined) {
      sanitized.startedAt = new Date(action.startedAt)
    }
    if (action.completedAt !== undefined) {
      sanitized.completedAt = new Date(action.completedAt)
    }
    return sanitized
  })
}

function normalizeAction(
  raw: BundleAction,
  index: number,
  destructiveToolNames: Set<string>,
  taskStatus: TaskStatus | `${TaskStatus}` | 'unknown',
  fallbackTaskId?: string,
): InspectedAction {
  const id = idToString(raw._id) ?? raw.stepId ?? `action_${index + 1}`
  const name = raw.name ?? 'unknown'
  const status = raw.status ?? 'unknown'
  const destructive = raw.destructive === true || destructiveToolNames.has(name)
  const mcpReviewGated = Boolean(raw.reviewedHash)

  let approvalState: ActionApprovalState = 'not_required'
  if (raw.approved === true) {
    approvalState = 'approved'
  } else if (
    raw.approved === false ||
    (taskStatus === TaskStatus.CANCELLED &&
      (status === 'pending' || status === 'skipped') &&
      (destructive || mcpReviewGated))
  ) {
    approvalState = 'declined'
  } else if (
    status === 'pending' &&
    (taskStatus === TaskStatus.AWAITING_USER || destructive || mcpReviewGated)
  ) {
    approvalState = 'pending_approval'
  }

  const startedIso = toIsoTimestamp(raw.startedAt)
  const completedIso = toIsoTimestamp(raw.completedAt)
  const startMs = toEpochMs(raw.startedAt)
  const endMs = toEpochMs(raw.completedAt)
  const durationMs = startMs !== undefined && endMs !== undefined && endMs >= startMs ? endMs - startMs : undefined

  return {
    id,
    taskId: idToString(raw.taskId) ?? fallbackTaskId,
    turn: raw.turn,
    stepId: raw.stepId,
    callId: raw.callId,
    name,
    requestedName: raw.requestedName,
    status,
    destructive,
    mcpReviewGated,
    approved: raw.approved,
    approvalState,
    reviewedHash: raw.reviewedHash,
    notice: raw.notice,
    error: raw.error ? { message: raw.error.message, retryable: raw.error.retryable } : undefined,
    args: raw.args,
    output: raw.output,
    outputRef: raw.outputRef,
    outputChars: raw.outputChars,
    outputStub: raw.outputStub,
    dependsOn: raw.dependsOn,
    reasoning: raw.reasoning,
    author: raw.author,
    retries: raw.retries,
    startedAt: startedIso,
    completedAt: completedIso,
    durationMs,
  }
}

function extractTokensFromCall(call: BundleLLMCall): TokenUsage {
  const usage = call.response?.usage
  if (!usage) return emptyTokenUsage()
  const input = typeof usage.input === 'number' && Number.isFinite(usage.input) ? usage.input : 0
  const output = typeof usage.output === 'number' && Number.isFinite(usage.output) ? usage.output : 0
  const cacheRead =
    typeof usage.cacheRead === 'number' && Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0
  const cacheWrite =
    typeof usage.cacheWrite === 'number' && Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0
  const reasoning =
    typeof usage.reasoning === 'number' && Number.isFinite(usage.reasoning) ? usage.reasoning : 0
  const totalTokens =
    typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)
      ? usage.totalTokens
      : input + output + cacheRead + cacheWrite

  return { input, output, cacheRead, cacheWrite, reasoning, totalTokens }
}

function normalizeLLMCall(raw: BundleLLMCall, index: number, fallbackTaskId?: string): InspectedLLMCall {
  const id = idToString(raw._id) ?? `llmcall_${index + 1}`
  const tokens = extractTokensFromCall(raw)
  const cost =
    typeof raw.costInUsd === 'number' && Number.isFinite(raw.costInUsd)
      ? raw.costInUsd
      : typeof raw.response?.usage?.cost?.total === 'number' && Number.isFinite(raw.response.usage.cost.total)
        ? raw.response.usage.cost.total
        : 0

  const error = raw.error ?? raw.response?.errorMessage
  const rawStatus = raw.status
  const status: InspectedLLMCall['status'] =
    rawStatus === LLMCallStatus.COMPLETED || rawStatus === LLMCallStatus.FAILED
      ? rawStatus
      : error || raw.response?.stopReason === 'error'
        ? LLMCallStatus.FAILED
        : raw.response
          ? LLMCallStatus.COMPLETED
          : 'unknown'

  return {
    id,
    taskId: idToString(raw.taskId) ?? fallbackTaskId,
    turn: raw.turn,
    iteration: raw.iteration,
    origin: raw.origin,
    status,
    provider: typeof raw.response?.provider === 'string' ? raw.response.provider : undefined,
    model:
      typeof raw.response?.model === 'string'
        ? raw.response.model
        : typeof raw.response?.responseModel === 'string'
          ? raw.response.responseModel
          : undefined,
    stopReason: typeof raw.response?.stopReason === 'string' ? raw.response.stopReason : undefined,
    error,
    costInUsd: roundUsd(cost),
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined,
    tokens,
  }
}

function normalizeTrace(raw: AgentTraceEntryProps, index: number, fallbackTaskId?: string): InspectedTrace {
  const id = idToString(raw._id) ?? `trace_${index + 1}`
  return {
    id,
    taskId: idToString(raw.taskId) ?? fallbackTaskId,
    node: raw.node ?? 'unknown',
    kind: raw.kind && VALID_TRACE_KINDS.has(raw.kind) ? raw.kind : undefined,
    iteration: raw.iteration,
    durationMs: typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined,
    reasoning: raw.reasoning,
    timestamp: toIsoTimestamp(raw.timestamp),
    startedAt: toIsoTimestamp(raw.startedAt),
    answerId: idToString(raw.answerId),
    messageId: idToString(raw.messageId),
  }
}

function inspectChat(bundle: BlackboxBundle): InspectedChat | undefined {
  if (!bundle.chat) return undefined
  return {
    id: idToString(bundle.chat._id),
    title: bundle.chat.title,
    loopName: bundle.chat.settings?.loopName,
    messages: (bundle.chat.messages ?? []).map((msg, idx) => ({
      id: idToString(msg._id) ?? `msg_${idx + 1}`,
      role: msg.role,
      content: msg.content,
      source: msg.source,
      answerId: idToString(msg.answerId),
      excludeFromContext: msg.excludeFromContext,
      createdAt: toIsoTimestamp(msg.createdAt),
    })),
  }
}

function verifySnapshotHash(
  snap: BundleSnapshot,
  inferredKind: 'system' | 'tools' | 'unknown',
): boolean | undefined {
  if (!snap.hash || typeof snap.content !== 'string') return undefined
  if (snap.kind === 'system' || snap.kind === 'tools') {
    return sha256SnapshotHash(snap.kind, snap.content) === snap.hash
  }
  if (inferredKind === 'system' || inferredKind === 'tools') {
    return sha256SnapshotHash(inferredKind, snap.content) === snap.hash
  }
  return (
    sha256SnapshotHash('system', snap.content) === snap.hash ||
    sha256SnapshotHash('tools', snap.content) === snap.hash
  )
}

function mergeTurnTools(rebuilt: RebuiltLLMInput): { tools?: LLMToolDefinition[]; wrapperTools: string[] } {
  const wrapperTools: string[] = []
  const byName = new Map<string, LLMToolDefinition>()

  for (const msg of rebuilt.messages) {
    if (msg.role !== 'system') continue
    for (const tool of extractToolsFromSystemSnapshot(msg.content)) {
      byName.set(tool.name, tool)
    }
  }

  for (const tool of rebuilt.tools ?? []) {
    if (OPENLOOPS_WRAPPER_TOOLS.has(tool.name)) {
      wrapperTools.push(tool.name)
      continue
    }
    byName.set(tool.name, tool)
  }

  const merged = Array.from(byName.values())
  return {
    tools: merged.length ? merged : undefined,
    wrapperTools,
  }
}

export function inspectRun(input: BlackboxBundle | unknown, options: InspectRunOptions = {}): RunInspection {
  const bundle = parseBundle(input)
  const snapshotMap = new Map<string, BundleSnapshot>()
  for (const snap of bundle.snapshots) {
    if (snap.hash) {
      snapshotMap.set(snap.hash, snap)
    }
  }

  const destructiveToolNames = new Set<string>([
    ...(bundle.metadata?.destructiveTools ?? []),
    ...(options.destructiveToolNames ?? []),
  ])

  const sortedTasks = sortTasksChronologically(bundle.tasks)
  const singleTaskId = sortedTasks.length === 1 ? (idToString(sortedTasks[0]?._id) ?? 'task_1') : undefined

  const taskIds = sortedTasks.map((task, idx) => idToString(task._id) ?? `task_${idx + 1}`)
  const actionsByTask = new Map<string, BundleAction[]>()
  const tracesByTask = new Map<string, AgentTraceEntryProps[]>()
  const llmCallsByTask = new Map<string, BundleLLMCall[]>()
  for (const id of taskIds) {
    actionsByTask.set(id, [])
    tracesByTask.set(id, [])
    llmCallsByTask.set(id, [])
  }

  const unassignedRawActions: BundleAction[] = []
  for (const action of bundle.actions) {
    const tid = idToString(action.taskId) ?? singleTaskId
    if (tid && actionsByTask.has(tid)) {
      actionsByTask.get(tid)!.push(action)
    } else {
      unassignedRawActions.push(action)
    }
  }

  const unassignedRawTraces: AgentTraceEntryProps[] = []
  for (const trace of bundle.traces) {
    const tid = idToString(trace.taskId) ?? singleTaskId
    if (tid && tracesByTask.has(tid)) {
      tracesByTask.get(tid)!.push(trace)
    } else {
      unassignedRawTraces.push(trace)
    }
  }

  const unassignedRawCalls: BundleLLMCall[] = []
  for (const call of bundle.llmCalls) {
    const tid = idToString(call.taskId) ?? singleTaskId
    if (tid && llmCallsByTask.has(tid)) {
      llmCallsByTask.get(tid)!.push(call)
    } else {
      unassignedRawCalls.push(call)
    }
  }

  const diagnostics: InspectionDiagnostic[] = []
  const referencedSystemHashes: string[] = []
  const referencedToolsHashes: string[] = []
  const missingSnapshotHashesSet = new Set<string>()
  const toolNamesSet = new Set<string>()

  const inspectedTasks: InspectedTask[] = sortedTasks.map((rawTask, taskIdx) => {
    const taskId = taskIds[taskIdx]!
    const taskStatus = rawTask.status ?? 'unknown'
    const rawTaskActions = actionsByTask.get(taskId) ?? []
    const rawTaskTraces = tracesByTask.get(taskId) ?? []
    const rawTaskCalls = llmCallsByTask.get(taskId) ?? []

    const safeTask = toSafeTaskForRebuild(rawTask)
    const safeActions = toSafeActionsForRebuild(rawTaskActions)

    const inspectedActions = rawTaskActions.map((a, idx) =>
      normalizeAction(a, idx, destructiveToolNames, taskStatus, taskId),
    )
    const inspectedTraces = rawTaskTraces.map((t, idx) => normalizeTrace(t, idx, taskId))
    const inspectedCalls = rawTaskCalls.map((c, idx) => normalizeLLMCall(c, idx, taskId))

    const sortedRawTurns = [...(rawTask.turns ?? [])].sort((a, b) => a.turn - b.turn)
    const seenTurnNumbers = new Set<number>()

    const inspectedTurns: InspectedTurn[] = sortedRawTurns.map(rawTurn => {
      if (seenTurnNumbers.has(rawTurn.turn)) {
        diagnostics.push({
          severity: 'warning',
          code: 'DUPLICATE_TURN',
          message: `Duplicate turn number ${rawTurn.turn} detected in task "${taskId}"`,
          taskId,
          turn: rawTurn.turn,
        })
      }
      seenTurnNumbers.add(rawTurn.turn)

      const hashes = snapshotHashesOf(rawTurn as TurnRecord)
      for (const h of rawTurn.request?.system ?? []) {
        referencedSystemHashes.push(h)
      }
      if (rawTurn.request?.tools) {
        referencedToolsHashes.push(rawTurn.request.tools)
      }

      const missingHashes = hashes.filter(h => !snapshotMap.has(h))
      for (const mh of missingHashes) {
        missingSnapshotHashesSet.add(mh)
        diagnostics.push({
          severity: 'warning',
          code: 'MISSING_SNAPSHOT',
          message: `Snapshot hash ${mh.slice(0, 12)}... referenced by turn ${rawTurn.turn} is missing from bundle.snapshots`,
          taskId,
          turn: rawTurn.turn,
        })
      }

      let rebuilt: RebuiltLLMInput | undefined
      let rebuildFailed = false
      try {
        rebuilt = rebuildLLMInput({
          task: safeTask,
          actions: safeActions,
          turn: rawTurn.turn,
          snapshots: bundle.snapshots as LLMSnapshotProps[],
        })
        if (!rebuilt) {
          rebuildFailed = true
          diagnostics.push({
            severity: 'error',
            code: 'REBUILD_FAILED',
            message: `rebuildLLMInput returned undefined for task "${taskId}" turn ${rawTurn.turn}`,
            taskId,
            turn: rawTurn.turn,
          })
        }
      } catch (err) {
        rebuildFailed = true
        diagnostics.push({
          severity: 'error',
          code: 'REBUILD_FAILED',
          message: `Failed to rebuild LLM input for turn ${rawTurn.turn}: ${formatUnknownError(err)}`,
          taskId,
          turn: rawTurn.turn,
        })
      }

      const missing: LLMInputPart[] = rebuilt
        ? rebuilt.missing
        : [LLMInputPart.SYSTEM_PROMPT, LLMInputPart.TOOL_LIST, LLMInputPart.HARNESS_NOTICE]

      for (const part of missing) {
        diagnostics.push({
          severity: part === LLMInputPart.HARNESS_NOTICE ? 'info' : 'warning',
          code: `MISSING_${part.toUpperCase()}`,
          message: `Turn ${rawTurn.turn} is missing reconstructed part "${part}"`,
          taskId,
          turn: rawTurn.turn,
        })
      }

      const { tools, wrapperTools } = rebuilt
        ? mergeTurnTools(rebuilt)
        : { tools: undefined, wrapperTools: [] }

      for (const tool of tools ?? []) {
        toolNamesSet.add(tool.name)
      }

      const turnActions = inspectedActions.filter(a => a.turn === rawTurn.turn)
      const turnCalls = inspectedCalls.filter(c => c.turn === rawTurn.turn)

      const turnTokens = turnCalls.reduce((acc, c) => addTokenUsage(acc, c.tokens), emptyTokenUsage())
      const turnCallCost = turnCalls.reduce((sum, c) => sum + c.costInUsd, 0)
      const turnCost = turnCalls.some(c => c.costInUsd > 0)
        ? roundUsd(turnCallCost)
        : roundUsd(rawTurn.costInUsd ?? 0)
      const turnDuration =
        typeof rawTurn.durationMs === 'number' && Number.isFinite(rawTurn.durationMs)
          ? rawTurn.durationMs
          : turnCalls.some(c => c.durationMs !== undefined)
            ? turnCalls.reduce((sum, c) => sum + (c.durationMs ?? 0), 0)
            : undefined

      return {
        taskId,
        turn: rawTurn.turn,
        provider: rawTurn.provider ?? turnCalls.find(c => c.provider)?.provider,
        model: rawTurn.model ?? turnCalls.find(c => c.model)?.model,
        mode: rawTurn.mode,
        skill: rawTurn.skill,
        skillVersion: rawTurn.skillVersion,
        loopVersion: rawTurn.loopVersion,
        executionMode: rawTurn.executionMode,
        openloopsVersion: rawTurn.openloopsVersion,
        temperature: rawTurn.temperature,
        thinking: rawTurn.thinking,
        startedAt: toIsoTimestamp(rawTurn.startedAt),
        durationMs: turnDuration,
        costInUsd: turnCost,
        tokens: turnTokens,
        reasoning: rawTurn.reasoning,
        activity: rawTurn.activity,
        state: rawTurn.state,
        harness: rawTurn.harness,
        request: rawTurn.request,
        snapshotHashes: hashes,
        missingSnapshotHashes: missingHashes,
        missing,
        messages: rebuilt?.messages ?? [],
        tools,
        ...(wrapperTools.length ? { wrapperTools } : {}),
        ...(rebuildFailed ? { rebuildFailed: true } : {}),
        actions: turnActions,
        llmCalls: turnCalls,
        failedCalls: turnCalls.filter(c => c.status === LLMCallStatus.FAILED).length,
        failedActions: turnActions.filter(a => a.status === 'failed').length,
      }
    })

    const taskTokens = inspectedCalls.reduce((acc, c) => addTokenUsage(acc, c.tokens), emptyTokenUsage())
    const allTaskCallsCost = inspectedCalls.reduce((sum, c) => sum + c.costInUsd, 0)
    const callsWithCostByTurn = new Set<number>(
      inspectedCalls
        .filter(c => c.costInUsd > 0 && c.turn !== undefined)
        .map(c => c.turn!),
    )
    const taskCostSources = new Set<'llmCalls' | 'turns'>()
    if (inspectedCalls.some(c => c.costInUsd > 0)) {
      taskCostSources.add('llmCalls')
    }

    let fallbackTurnCost = 0
    const seenTurnNumbersForCost = new Set<number>()
    for (const t of inspectedTurns) {
      if (seenTurnNumbersForCost.has(t.turn)) continue
      seenTurnNumbersForCost.add(t.turn)
      if (!callsWithCostByTurn.has(t.turn) && t.costInUsd > 0) {
        fallbackTurnCost += t.costInUsd
        taskCostSources.add('turns')
      }
    }

    const taskCost = roundUsd(allTaskCallsCost + fallbackTurnCost)
    const taskCostSource: InspectedTask['costSource'] =
      taskCostSources.size === 0
        ? 'none'
        : taskCostSources.size === 1
          ? Array.from(taskCostSources)[0]!
          : 'mixed'

    const turnDurationSum = inspectedTurns.reduce((sum, t) => sum + (t.durationMs ?? 0), 0)
    const callDurationSum = inspectedCalls.reduce((sum, c) => sum + (c.durationMs ?? 0), 0)
    const traceDurationSum = inspectedTraces.reduce((sum, tr) => sum + (tr.durationMs ?? 0), 0)
    const taskDuration = turnDurationSum > 0 ? turnDurationSum : callDurationSum > 0 ? callDurationSum : traceDurationSum

    for (const action of inspectedActions) {
      if (action.status === 'failed') {
        diagnostics.push({
          severity: 'error',
          code: 'ACTION_FAILED',
          message: `Action "${action.name}" (${action.id}) failed: ${action.error?.message ?? 'unknown error'}`,
          taskId,
          turn: action.turn,
          actionId: action.id,
        })
      }
      if (action.approvalState === 'declined') {
        diagnostics.push({
          severity: 'warning',
          code: 'ACTION_DECLINED',
          message: `Action "${action.name}" (${action.id}) was declined`,
          taskId,
          turn: action.turn,
          actionId: action.id,
        })
      }
      if (action.notice) {
        diagnostics.push({
          severity: 'info',
          code: 'EXTERNAL_TOOL_NOTICE',
          message: `Action "${action.name}" carries an external tool notice`,
          taskId,
          turn: action.turn,
          actionId: action.id,
        })
      }
    }

    for (const call of inspectedCalls) {
      if (call.status === LLMCallStatus.FAILED) {
        diagnostics.push({
          severity: 'error',
          code: 'LLM_CALL_FAILED',
          message: `LLM call (${call.id}) failed${call.error ? `: ${call.error}` : ''}`,
          taskId,
          turn: call.turn,
        })
      }
    }

    return {
      id: taskId,
      chatId: idToString(rawTask.chatId),
      threadId: idToString(rawTask.threadId),
      previousTaskId: rawTask.previousTaskId,
      status: taskStatus,
      goal: rawTask.goal,
      loopName: rawTask.loopName,
      opening: rawTask.opening,
      summary: rawTask.summary,
      nextNode: rawTask.nextNode,
      known: rawTask.known,
      turns: inspectedTurns,
      actions: inspectedActions,
      traces: inspectedTraces,
      llmCalls: inspectedCalls,
      costInUsd: taskCost,
      costSource: taskCostSource,
      durationMs: taskDuration,
      tokens: taskTokens,
      missingParts: uniqueStrings(inspectedTurns.flatMap(t => t.missing)),
    }
  })

  const unassignedActions = unassignedRawActions.map((a, idx) =>
    normalizeAction(a, idx, destructiveToolNames, 'unknown'),
  )
  const unassignedTraces = unassignedRawTraces.map((t, idx) => normalizeTrace(t, idx))
  const unassignedLLMCalls = unassignedRawCalls.map((c, idx) => normalizeLLMCall(c, idx))

  const allTurns = inspectedTasks.flatMap(t => t.turns)
  const allActions = [...inspectedTasks.flatMap(t => t.actions), ...unassignedActions]
  const allTraces = [...inspectedTasks.flatMap(t => t.traces), ...unassignedTraces]
  const allLLMCalls = [...inspectedTasks.flatMap(t => t.llmCalls), ...unassignedLLMCalls]

  const refSysSet = new Set(referencedSystemHashes)
  const refToolsSet = new Set(referencedToolsHashes)
  const allSnapshotHashes = uniqueStrings([...referencedSystemHashes, ...referencedToolsHashes])

  const snapshotsSummary: SnapshotRecordSummary[] = []
  const seenSummaryHashes = new Set<string>()
  const mismatchedSnapshotHashes: string[] = []

  for (const snap of bundle.snapshots) {
    if (!snap.hash || seenSummaryHashes.has(snap.hash)) continue
    seenSummaryHashes.add(snap.hash)
    const content = snap.content ?? ''
    const inferredKind: 'system' | 'tools' | 'unknown' = snap.kind
      ? snap.kind
      : refToolsSet.has(snap.hash)
        ? LLMSnapshotKind.TOOLS
        : refSysSet.has(snap.hash)
          ? LLMSnapshotKind.SYSTEM
          : 'unknown'

    const hashValid = verifySnapshotHash(snap, inferredKind)
    if (hashValid === false) {
      mismatchedSnapshotHashes.push(snap.hash)
      diagnostics.push({
        severity: 'error',
        code: 'SNAPSHOT_HASH_MISMATCH',
        message: `Snapshot ${snap.hash.slice(0, 12)}... content does not match its SHA-256 hash`,
      })
    }

    let toolNames: string[] | undefined
    if (inferredKind === LLMSnapshotKind.TOOLS) {
      toolNames = extractToolNamesFromSnapshot(content).filter(name => !OPENLOOPS_WRAPPER_TOOLS.has(name))
    } else {
      const sysTools = extractToolsFromSystemSnapshot(content).map(t => t.name)
      if (sysTools.length) toolNames = sysTools
    }

    if (toolNames) {
      for (const name of toolNames) toolNamesSet.add(name)
    }

    snapshotsSummary.push({
      hash: snap.hash,
      kind: snap.kind ?? inferredKind,
      content,
      bytes: Buffer.byteLength(content, 'utf8'),
      toolNames,
      present: true,
      hashValid,
    })
  }

  if (options.strictSnapshotHashes && mismatchedSnapshotHashes.length > 0) {
    throw new BlackboxBundleError(
      `Snapshot hash verification failed for: ${mismatchedSnapshotHashes.join(', ')}`,
      mismatchedSnapshotHashes.map(h => ({
        path: 'snapshots',
        message: `Snapshot hash mismatch for ${h}`,
      })),
    )
  }

  for (const h of allSnapshotHashes) {
    if (seenSummaryHashes.has(h)) continue
    seenSummaryHashes.add(h)
    const inferredKind = refToolsSet.has(h)
      ? LLMSnapshotKind.TOOLS
      : refSysSet.has(h)
        ? LLMSnapshotKind.SYSTEM
        : 'unknown'
    snapshotsSummary.push({
      hash: h,
      kind: inferredKind,
      bytes: 0,
      present: false,
    })
  }

  const fingerprint: SnapshotFingerprint = {
    systemHashes: sortedUniqueStrings(
      referencedSystemHashes.length
        ? referencedSystemHashes
        : snapshotsSummary.filter(s => s.kind === LLMSnapshotKind.SYSTEM).map(s => s.hash),
    ),
    toolsHashes: sortedUniqueStrings(
      referencedToolsHashes.length
        ? referencedToolsHashes
        : snapshotsSummary.filter(s => s.kind === LLMSnapshotKind.TOOLS).map(s => s.hash),
    ),
    allHashes: sortedUniqueStrings(
      allSnapshotHashes.length ? allSnapshotHashes : snapshotsSummary.map(s => s.hash),
    ),
    toolNames: sortedUniqueStrings(toolNamesSet),
  }

  const totalTokens = allLLMCalls.reduce((acc, c) => addTokenUsage(acc, c.tokens), emptyTokenUsage())
  const llmDurationMs = allLLMCalls.reduce((sum, c) => sum + (c.durationMs ?? 0), 0)
  const traceDurationMs = allTraces.reduce((sum, tr) => sum + (tr.durationMs ?? 0), 0)
  const turnDurationMs = allTurns.reduce((sum, t) => sum + (t.durationMs ?? 0), 0)
  const totalDurationMs = turnDurationMs > 0 ? turnDurationMs : llmDurationMs > 0 ? llmDurationMs : traceDurationMs

  const unassignedCallCost = unassignedLLMCalls.reduce((sum, c) => sum + c.costInUsd, 0)
  const costInUsd = roundUsd(
    inspectedTasks.reduce((sum, t) => sum + t.costInUsd, 0) + unassignedCallCost,
  )
  const activeCostSources = new Set<'llmCalls' | 'turns'>()
  for (const t of inspectedTasks) {
    if (t.costSource === 'mixed') {
      activeCostSources.add('llmCalls')
      activeCostSources.add('turns')
    } else if (t.costSource !== 'none') {
      activeCostSources.add(t.costSource)
    }
  }
  if (unassignedLLMCalls.some(c => c.costInUsd > 0)) {
    activeCostSources.add('llmCalls')
  }
  const costSource: RunSummary['costSource'] =
    activeCostSources.size === 0
      ? 'none'
      : activeCostSources.size === 1
        ? Array.from(activeCostSources)[0]!
        : 'mixed'

  const latestTask = inspectedTasks[inspectedTasks.length - 1]
  const finalStatus: RunSummary['finalStatus'] = latestTask ? latestTask.status : 'empty'

  const summary: RunSummary = {
    taskCount: inspectedTasks.length,
    turnCount: allTurns.length,
    actionCount: allActions.length,
    completedActionCount: allActions.filter(a => a.status === 'completed').length,
    failedActionCount: allActions.filter(a => a.status === 'failed').length,
    skippedActionCount: allActions.filter(a => a.status === 'skipped').length,
    pendingActionCount: allActions.filter(a => a.status === 'pending' || a.status === 'running').length,
    destructiveActionCount: allActions.filter(a => a.destructive).length,
    noticeActionCount: allActions.filter(a => Boolean(a.notice)).length,
    traceCount: allTraces.length,
    llmCallCount: allLLMCalls.length,
    failedCallCount: allLLMCalls.filter(c => c.status === LLMCallStatus.FAILED).length,
    costInUsd,
    costSource,
    tokens: totalTokens,
    totalDurationMs,
    llmDurationMs,
    traceDurationMs,
    finalStatus,
    turnsWithMissingParts: allTurns.filter(t => t.missing.length > 0).length,
    missingParts: uniqueStrings(allTurns.flatMap(t => t.missing)),
    missingSnapshotHashes: sortedUniqueStrings(missingSnapshotHashesSet),
    mismatchedSnapshotHashes: sortedUniqueStrings(mismatchedSnapshotHashes),
  }

  return {
    schemaVersion: bundle.schemaVersion,
    metadata: bundle.metadata,
    chat: inspectChat(bundle),
    tasks: inspectedTasks,
    unassignedActions,
    unassignedTraces,
    unassignedLLMCalls,
    snapshots: snapshotsSummary,
    fingerprint,
    diagnostics,
    summary,
  }
}
