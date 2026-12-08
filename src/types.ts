import type { ChatMessageProps, ChatProps } from 'openloops/chats'
import type { LLMCallProps, LLMCallStatus, LLMSnapshotKind, LLMSnapshotProps, LLMRequestRefs } from 'openloops/llmcalls'
import type {
  ActionStatus,
  AgentActionProps,
  AgentTaskProps,
  LLMInputPart,
  RebuiltLLMInput,
  TaskStatus,
  TurnRecord,
} from 'openloops/tasks'
import type { AgentTraceEntryProps } from 'openloops/traces'

export type LLMMessage = RebuiltLLMInput['messages'][number]
export type LLMToolDefinition = NonNullable<RebuiltLLMInput['tools']>[number]
export type LLMStopReason = 'pending' | 'stop' | 'length' | 'toolUse' | 'error' | 'aborted' | 'deferred'

export type {
  ActionStatus,
  AgentActionProps,
  AgentTaskProps,
  AgentTraceEntryProps,
  ChatMessageProps,
  ChatProps,
  LLMCallProps,
  LLMCallStatus,
  LLMInputPart,
  LLMRequestRefs,
  LLMSnapshotKind,
  LLMSnapshotProps,
  RebuiltLLMInput,
  TaskStatus,
  TurnRecord,
}

export const BLACKBOX_SCHEMA_VERSION = 1 as const
export const PROMPT_LOCK_VERSION = 1 as const

export interface BlackboxBundleMetadata {
  capturedAt?: string
  source?: string
  environment?: string
  openloopsVersion?: string
  label?: string
  notes?: string
  destructiveTools?: string[]
  truncated?: string[]
  [key: string]: unknown
}

export type BundleTurnRecord = Omit<TurnRecord, 'startedAt'> & {
  startedAt?: Date | string
}

export type BundleSnapshot = Omit<LLMSnapshotProps, 'kind'> & {
  kind?: LLMSnapshotKind | `${LLMSnapshotKind}`
}

export type BundleTask = Omit<AgentTaskProps, 'turns' | 'status'> & {
  status?: TaskStatus | `${TaskStatus}`
  turns?: BundleTurnRecord[]
}

export type BundleAction = Omit<AgentActionProps, 'startedAt' | 'completedAt'> & {
  startedAt?: Date | string
  completedAt?: Date | string
  destructive?: boolean
}

export interface LLMUsageLike {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  totalTokens?: number
  cost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    total?: number
  }
}

export interface LLMResponseLike {
  provider?: string
  model?: string
  responseModel?: string
  responseId?: string
  stopReason?: LLMStopReason | string
  errorMessage?: string
  usage?: LLMUsageLike
  [key: string]: unknown
}

export type BundleLLMCall = Omit<LLMCallProps, 'response' | 'status'> & {
  status?: LLMCallStatus | `${LLMCallStatus}`
  response?: LLMCallProps['response'] | LLMResponseLike
}

export interface BlackboxBundle {
  schemaVersion: typeof BLACKBOX_SCHEMA_VERSION
  chat?: ChatProps | null
  tasks: BundleTask[]
  actions: BundleAction[]
  traces: AgentTraceEntryProps[]
  llmCalls: BundleLLMCall[]
  snapshots: BundleSnapshot[]
  metadata?: BlackboxBundleMetadata
}

export interface BundleValidationIssue {
  path: string
  message: string
}

export interface ValidationResult {
  valid: boolean
  issues: BundleValidationIssue[]
}

export class BlackboxBundleError extends Error {
  readonly issues: BundleValidationIssue[]

  constructor(message: string, issues: BundleValidationIssue[] = []) {
    super(message)
    this.name = 'BlackboxBundleError'
    this.issues = issues
  }
}

export class PromptLockError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PromptLockError'
  }
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  totalTokens: number
}

export type ActionApprovalState = 'approved' | 'declined' | 'pending_approval' | 'not_required'

export interface InspectedAction {
  id: string
  taskId?: string
  turn?: number
  stepId?: string
  callId?: string
  name: string
  requestedName?: string
  status: ActionStatus | 'unknown'
  destructive: boolean
  mcpReviewGated: boolean
  approved?: boolean
  approvalState: ActionApprovalState
  reviewedHash?: string
  notice?: string
  error?: { message: string; retryable?: boolean }
  args?: Record<string, unknown>
  output?: unknown
  outputRef?: string
  outputChars?: number
  outputStub?: Record<string, unknown>
  dependsOn?: string[]
  reasoning?: string
  author?: string
  retries?: number
  startedAt?: string
  completedAt?: string
  durationMs?: number
}

export interface InspectedLLMCall {
  id: string
  taskId?: string
  turn?: number
  iteration?: number
  origin?: string
  status: LLMCallStatus | `${LLMCallStatus}` | 'unknown'
  provider?: string
  model?: string
  stopReason?: string
  error?: string
  costInUsd: number
  durationMs?: number
  tokens: TokenUsage
}

export interface InspectedTrace {
  id: string
  taskId?: string
  node: string
  kind?: 'skill' | 'node' | 'agent' | 'guard'
  iteration?: number
  durationMs?: number
  reasoning?: string
  timestamp?: string
  startedAt?: string
  answerId?: string
  messageId?: string
}

export interface InspectedTurn {
  taskId: string
  turn: number
  provider?: string
  model?: string
  mode?: string
  skill?: string
  skillVersion?: string
  loopVersion?: string
  executionMode?: string
  openloopsVersion?: string
  temperature?: number
  thinking?: string
  startedAt?: string
  durationMs?: number
  costInUsd: number
  tokens: TokenUsage
  reasoning?: string
  activity?: string
  state?: Record<string, unknown>
  harness?: Record<string, unknown>
  request?: LLMRequestRefs
  snapshotHashes: string[]
  missingSnapshotHashes: string[]
  missing: LLMInputPart[]
  messages: LLMMessage[]
  tools?: LLMToolDefinition[]
  wrapperTools?: string[]
  rebuildFailed?: boolean
  actions: InspectedAction[]
  llmCalls: InspectedLLMCall[]
  failedCalls: number
  failedActions: number
}

export interface InspectedTask {
  id: string
  chatId?: string
  threadId?: string
  previousTaskId?: string
  status: TaskStatus | `${TaskStatus}` | 'unknown'
  goal?: string
  loopName?: string
  opening?: string
  summary?: string
  nextNode?: string
  known?: Record<string, string>
  turns: InspectedTurn[]
  actions: InspectedAction[]
  traces: InspectedTrace[]
  llmCalls: InspectedLLMCall[]
  costInUsd: number
  costSource: 'llmCalls' | 'turns' | 'mixed' | 'none'
  durationMs: number
  tokens: TokenUsage
  missingParts: LLMInputPart[]
}

export interface InspectedChatMessage {
  id: string
  role?: 'user' | 'assistant'
  content?: string
  source?: string
  answerId?: string
  excludeFromContext?: boolean
  createdAt?: string
}

export interface InspectedChat {
  id?: string
  title?: string
  loopName?: string
  messages: InspectedChatMessage[]
}

export interface SnapshotRecordSummary {
  hash: string
  kind: LLMSnapshotKind | `${LLMSnapshotKind}` | 'unknown'
  content?: string
  bytes: number
  toolNames?: string[]
  present: boolean
  hashValid?: boolean
}

export interface SnapshotFingerprint {
  systemHashes: string[]
  toolsHashes: string[]
  allHashes: string[]
  toolNames: string[]
}

export interface InspectionDiagnostic {
  severity: 'error' | 'warning' | 'info'
  code: string
  message: string
  taskId?: string
  turn?: number
  actionId?: string
}

export interface RunSummary {
  taskCount: number
  turnCount: number
  actionCount: number
  completedActionCount: number
  failedActionCount: number
  skippedActionCount: number
  pendingActionCount: number
  destructiveActionCount: number
  noticeActionCount: number
  traceCount: number
  llmCallCount: number
  failedCallCount: number
  costInUsd: number
  costSource: 'llmCalls' | 'turns' | 'mixed' | 'none'
  tokens: TokenUsage
  totalDurationMs: number
  llmDurationMs: number
  traceDurationMs: number
  finalStatus: TaskStatus | `${TaskStatus}` | 'empty' | 'unknown'
  turnsWithMissingParts: number
  missingParts: LLMInputPart[]
  missingSnapshotHashes: string[]
  mismatchedSnapshotHashes: string[]
}

export interface RunInspection {
  schemaVersion: typeof BLACKBOX_SCHEMA_VERSION
  metadata?: BlackboxBundleMetadata
  chat?: InspectedChat
  tasks: InspectedTask[]
  unassignedActions: InspectedAction[]
  unassignedTraces: InspectedTrace[]
  unassignedLLMCalls: InspectedLLMCall[]
  snapshots: SnapshotRecordSummary[]
  fingerprint: SnapshotFingerprint
  diagnostics: InspectionDiagnostic[]
  summary: RunSummary
}

export interface InspectRunOptions {
  destructiveToolNames?: string[]
  strictSnapshotHashes?: boolean
}

export interface MetricDelta {
  before: number
  after: number
  delta: number
  deltaPct: number | null
}

export interface ToolDiffSummary {
  added: string[]
  removed: string[]
  changed: string[]
  unchanged: string[]
}

export interface TurnSnapshotDiff {
  taskIndex: number
  turn: number
  beforeSystemHashes: string[]
  afterSystemHashes: string[]
  beforeToolsHash?: string
  afterToolsHash?: string
  systemChanged: boolean
  toolsChanged: boolean
}

export interface ActionCountDelta {
  name: string
  before: number
  after: number
  delta: number
}

export interface RunDiff {
  promptChanged: boolean
  systemPromptChanged: boolean
  toolListChanged: boolean
  statusChanged: boolean
  finalStatus: {
    before: RunSummary['finalStatus']
    after: RunSummary['finalStatus']
  }
  systemHashes: {
    before: string[]
    after: string[]
    added: string[]
    removed: string[]
  }
  toolsHashes: {
    before: string[]
    after: string[]
    added: string[]
    removed: string[]
  }
  tools: ToolDiffSummary
  turnDiffs: TurnSnapshotDiff[]
  metrics: {
    costInUsd: MetricDelta
    totalTokens: MetricDelta
    totalDurationMs: MetricDelta
    turnCount: MetricDelta
    actionCount: MetricDelta
    failedActionCount: MetricDelta
    failedCallCount: MetricDelta
    traceCount: MetricDelta
  }
  actionBreakdown: ActionCountDelta[]
}

export interface PromptLockEntry {
  loopName: string
  systemHashes: string[]
  toolsHashes: string[]
  toolNames: string[]
}

export interface PromptLockfile {
  lockVersion: typeof PROMPT_LOCK_VERSION
  generatedAt?: string
  sourceLabel?: string
  systemHashes: string[]
  toolsHashes: string[]
  allHashes: string[]
  toolNames: string[]
  byLoop: Record<string, PromptLockEntry>
}

export interface CheckPromptLockOptions {
  allowSubset?: boolean
}

export interface PromptLockLoopDrift {
  loopName: string
  reasons: string[]
}

export interface PromptLockCheckResult {
  ok: boolean
  systemPromptChanged: boolean
  toolListChanged: boolean
  addedSystemHashes: string[]
  removedSystemHashes: string[]
  addedToolsHashes: string[]
  removedToolsHashes: string[]
  addedToolNames: string[]
  removedToolNames: string[]
  mismatchedSnapshotHashes: string[]
  loopDrifts: PromptLockLoopDrift[]
  reasons: string[]
}

export interface HtmlReportOptions {
  title?: string
  expandAllTurns?: boolean
}

export interface MarkdownReportOptions {
  title?: string
  collapsibleTurns?: boolean
  includeMessages?: boolean
  maxMessageChars?: number
}

export interface PaginationOptions {
  page: number
  limit: number
}

export interface CollectRunBundleParams {
  chatId: string
  taskIds?: string[]
  metadata?: BlackboxBundleMetadata
  pageSize?: number
  maxPages?: number
  onTruncated?: 'throw' | 'record'
}

export type UseCaseOrArray<T> = { items: T[]; hasMore?: boolean } | T[]

export interface RunBundleSources {
  getChat?: (chatId: string) => Promise<ChatProps | null | undefined>
  listTasksByChat: (chatId: string, options?: PaginationOptions) => Promise<UseCaseOrArray<BundleTask>>
  listActionsByTask: (taskId: string, options?: PaginationOptions) => Promise<UseCaseOrArray<BundleAction>>
  listTracesByChat?: (chatId: string, options?: PaginationOptions) => Promise<UseCaseOrArray<AgentTraceEntryProps>>
  listLLMCallsByChat?: (chatId: string, options?: PaginationOptions) => Promise<UseCaseOrArray<BundleLLMCall>>
  getSnapshotsByHashes?: (hashes: string[]) => Promise<BundleSnapshot[]>
}
