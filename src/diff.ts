import { inspectRun } from './inspector.js'
import { mdCode } from './markdown-utils.js'
import {
  ActionCountDelta,
  BlackboxBundle,
  LLMToolDefinition,
  MetricDelta,
  RunDiff,
  RunInspection,
  ToolDiffSummary,
  TurnSnapshotDiff,
} from './types.js'
import {
  OPENLOOPS_WRAPPER_TOOLS,
  extractToolsFromSystemSnapshot,
  formatDurationMs,
  formatUsd,
  isPlainObject,
  parseToolsSnapshot,
  roundUsd,
  sortedUniqueStrings,
  stableStringify,
} from './utils.js'

function toInspection(input: BlackboxBundle | RunInspection): RunInspection {
  if (isPlainObject(input) && 'fingerprint' in input && 'summary' in input && 'diagnostics' in input) {
    return input as RunInspection
  }
  return inspectRun(input)
}

function makeDelta(before: number, after: number, round = false): MetricDelta {
  const delta = round ? roundUsd(after - before) : after - before
  const deltaPct = before === 0 ? null : Number((((after - before) / before) * 100).toFixed(2))
  return { before, after, delta, deltaPct }
}

function collectToolDefinitionMap(inspection: RunInspection): Map<string, LLMToolDefinition> {
  const map = new Map<string, LLMToolDefinition>()
  for (const task of inspection.tasks) {
    for (const turn of task.turns) {
      for (const tool of turn.tools ?? []) {
        if (!OPENLOOPS_WRAPPER_TOOLS.has(tool.name)) {
          map.set(tool.name, tool)
        }
      }
    }
  }
  for (const snap of inspection.snapshots) {
    if (!snap.content) continue
    if (snap.kind === 'tools') {
      for (const tool of parseToolsSnapshot(snap.content)) {
        if (!OPENLOOPS_WRAPPER_TOOLS.has(tool.name) && !map.has(tool.name)) {
          map.set(tool.name, tool)
        }
      }
    } else if (snap.kind === 'system') {
      for (const tool of extractToolsFromSystemSnapshot(snap.content)) {
        if (!OPENLOOPS_WRAPPER_TOOLS.has(tool.name) && !map.has(tool.name)) {
          map.set(tool.name, tool)
        }
      }
    }
  }
  return map
}

function diffTools(before: RunInspection, after: RunInspection): ToolDiffSummary {
  const beforeMap = collectToolDefinitionMap(before)
  const afterMap = collectToolDefinitionMap(after)

  if (beforeMap.size === 0 && afterMap.size === 0) {
    const bNames = new Set(before.fingerprint.toolNames)
    const aNames = new Set(after.fingerprint.toolNames)
    return {
      added: after.fingerprint.toolNames.filter(n => !bNames.has(n)).sort(),
      removed: before.fingerprint.toolNames.filter(n => !aNames.has(n)).sort(),
      changed: [],
      unchanged: before.fingerprint.toolNames.filter(n => aNames.has(n)).sort(),
    }
  }

  const allNames = sortedUniqueStrings([...beforeMap.keys(), ...afterMap.keys()])
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  const unchanged: string[] = []

  for (const name of allNames) {
    const bTool = beforeMap.get(name)
    const aTool = afterMap.get(name)
    if (!bTool && aTool) {
      added.push(name)
    } else if (bTool && !aTool) {
      removed.push(name)
    } else if (bTool && aTool) {
      if (stableStringify(bTool) !== stableStringify(aTool)) {
        changed.push(name)
      } else {
        unchanged.push(name)
      }
    }
  }

  return { added, removed, changed, unchanged }
}

function diffTurns(before: RunInspection, after: RunInspection): TurnSnapshotDiff[] {
  const maxTasks = Math.max(before.tasks.length, after.tasks.length)
  const diffs: TurnSnapshotDiff[] = []

  for (let ti = 0; ti < maxTasks; ti++) {
    const bTurns = new Map((before.tasks[ti]?.turns ?? []).map(t => [t.turn, t]))
    const aTurns = new Map((after.tasks[ti]?.turns ?? []).map(t => [t.turn, t]))
    const turnNums = Array.from(new Set([...bTurns.keys(), ...aTurns.keys()])).sort((a, b) => a - b)

    for (const turnNum of turnNums) {
      const bt = bTurns.get(turnNum)
      const at = aTurns.get(turnNum)
      const bSys = bt?.request?.system ?? []
      const aSys = at?.request?.system ?? []
      const bTools = bt?.request?.tools
      const aTools = at?.request?.tools

      const systemChanged = stableStringify(bSys) !== stableStringify(aSys)
      const toolsChanged = bTools !== aTools
      if (systemChanged || toolsChanged) {
        diffs.push({
          taskIndex: ti,
          turn: turnNum,
          beforeSystemHashes: bSys,
          afterSystemHashes: aSys,
          beforeToolsHash: bTools,
          afterToolsHash: aTools,
          systemChanged,
          toolsChanged,
        })
      }
    }
  }

  return diffs
}

function countActionsByName(inspection: RunInspection): Map<string, number> {
  const counts = new Map<string, number>()
  const actions = [...inspection.tasks.flatMap(t => t.actions), ...inspection.unassignedActions]
  for (const action of actions) {
    counts.set(action.name, (counts.get(action.name) ?? 0) + 1)
  }
  return counts
}

export function diffRuns(
  beforeInput: BlackboxBundle | RunInspection,
  afterInput: BlackboxBundle | RunInspection,
): RunDiff {
  const before = toInspection(beforeInput)
  const after = toInspection(afterInput)

  const beforeSysSet = new Set(before.fingerprint.systemHashes)
  const afterSysSet = new Set(after.fingerprint.systemHashes)
  const addedSys = after.fingerprint.systemHashes.filter(h => !beforeSysSet.has(h))
  const removedSys = before.fingerprint.systemHashes.filter(h => !afterSysSet.has(h))

  const beforeToolsSet = new Set(before.fingerprint.toolsHashes)
  const afterToolsSet = new Set(after.fingerprint.toolsHashes)
  const addedToolsHashes = after.fingerprint.toolsHashes.filter(h => !beforeToolsSet.has(h))
  const removedToolsHashes = before.fingerprint.toolsHashes.filter(h => !afterToolsSet.has(h))

  const tools = diffTools(before, after)
  const turnDiffs = diffTurns(before, after)
  const systemPromptChanged =
    addedSys.length > 0 || removedSys.length > 0 || turnDiffs.some(d => d.systemChanged)
  const toolListChanged =
    addedToolsHashes.length > 0 ||
    removedToolsHashes.length > 0 ||
    turnDiffs.some(d => d.toolsChanged) ||
    tools.added.length > 0 ||
    tools.removed.length > 0 ||
    tools.changed.length > 0

  const bActionCounts = countActionsByName(before)
  const aActionCounts = countActionsByName(after)
  const actionNames = sortedUniqueStrings([...bActionCounts.keys(), ...aActionCounts.keys()])
  const actionBreakdown: ActionCountDelta[] = actionNames.map(name => {
    const b = bActionCounts.get(name) ?? 0
    const a = aActionCounts.get(name) ?? 0
    return { name, before: b, after: a, delta: a - b }
  })

  return {
    promptChanged: systemPromptChanged || toolListChanged,
    systemPromptChanged,
    toolListChanged,
    statusChanged: before.summary.finalStatus !== after.summary.finalStatus,
    finalStatus: {
      before: before.summary.finalStatus,
      after: after.summary.finalStatus,
    },
    systemHashes: {
      before: before.fingerprint.systemHashes,
      after: after.fingerprint.systemHashes,
      added: addedSys,
      removed: removedSys,
    },
    toolsHashes: {
      before: before.fingerprint.toolsHashes,
      after: after.fingerprint.toolsHashes,
      added: addedToolsHashes,
      removed: removedToolsHashes,
    },
    tools,
    turnDiffs,
    metrics: {
      costInUsd: makeDelta(before.summary.costInUsd, after.summary.costInUsd, true),
      totalTokens: makeDelta(before.summary.tokens.totalTokens, after.summary.tokens.totalTokens),
      totalDurationMs: makeDelta(before.summary.totalDurationMs, after.summary.totalDurationMs),
      turnCount: makeDelta(before.summary.turnCount, after.summary.turnCount),
      actionCount: makeDelta(before.summary.actionCount, after.summary.actionCount),
      failedActionCount: makeDelta(before.summary.failedActionCount, after.summary.failedActionCount),
      failedCallCount: makeDelta(before.summary.failedCallCount, after.summary.failedCallCount),
      traceCount: makeDelta(before.summary.traceCount, after.summary.traceCount),
    },
    actionBreakdown,
  }
}

function signed(num: number, formatter?: (n: number) => string): string {
  const sign = num > 0 ? '+' : num < 0 ? '-' : ''
  const abs = Math.abs(num)
  return `${sign}${formatter ? formatter(abs) : String(abs)}`
}

function fmtDelta(metric: MetricDelta, formatter?: (n: number) => string): string {
  const base = signed(metric.delta, formatter)
  if (metric.deltaPct === null || metric.delta === 0) return base
  const pctSign = metric.deltaPct > 0 ? '+' : ''
  return `${base}, ${pctSign}${metric.deltaPct}%`
}

export function renderDiffText(diff: RunDiff): string {
  const lines = [
    `Prompt Drift: ${diff.promptChanged ? 'CHANGED' : 'UNCHANGED'} (system=${diff.systemPromptChanged ? 'changed' : 'same'}, tools=${diff.toolListChanged ? 'changed' : 'same'})`,
    `Status: ${diff.finalStatus.before} -> ${diff.finalStatus.after}`,
    `Cost: ${formatUsd(diff.metrics.costInUsd.before)} -> ${formatUsd(diff.metrics.costInUsd.after)} (${fmtDelta(diff.metrics.costInUsd, formatUsd)})`,
    `Tokens: ${diff.metrics.totalTokens.before} -> ${diff.metrics.totalTokens.after} (${fmtDelta(diff.metrics.totalTokens)})`,
    `Duration: ${formatDurationMs(diff.metrics.totalDurationMs.before)} -> ${formatDurationMs(diff.metrics.totalDurationMs.after)} (${fmtDelta(diff.metrics.totalDurationMs, formatDurationMs)})`,
    `Turns: ${diff.metrics.turnCount.before} -> ${diff.metrics.turnCount.after} (${signed(diff.metrics.turnCount.delta)})`,
    `Actions: ${diff.metrics.actionCount.before} -> ${diff.metrics.actionCount.after} (failed: ${diff.metrics.failedActionCount.before} -> ${diff.metrics.failedActionCount.after})`,
  ]

  if (diff.tools.added.length) lines.push(`Tools added: ${diff.tools.added.join(', ')}`)
  if (diff.tools.removed.length) lines.push(`Tools removed: ${diff.tools.removed.join(', ')}`)
  if (diff.tools.changed.length) lines.push(`Tools modified: ${diff.tools.changed.join(', ')}`)
  if (diff.systemHashes.added.length) lines.push(`System hashes added: ${diff.systemHashes.added.join(', ')}`)
  if (diff.systemHashes.removed.length) lines.push(`System hashes removed: ${diff.systemHashes.removed.join(', ')}`)

  return lines.join('\n')
}

export function renderDiffMarkdown(diff: RunDiff): string {
  const lines = [
    '## Run Diff',
    '',
    `- **Prompt Drift:** ${diff.promptChanged ? '**CHANGED**' : 'Unchanged'} (system: ${diff.systemPromptChanged ? 'changed' : 'same'}, tools: ${diff.toolListChanged ? 'changed' : 'same'})`,
    `- **Status:** ${mdCode(diff.finalStatus.before)} -> ${mdCode(diff.finalStatus.after)}`,
    '',
    '| Metric | Before | After | Delta |',
    '| --- | --- | --- | --- |',
    `| Cost (USD) | ${formatUsd(diff.metrics.costInUsd.before)} | ${formatUsd(diff.metrics.costInUsd.after)} | ${fmtDelta(diff.metrics.costInUsd, formatUsd)} |`,
    `| Total Tokens | ${diff.metrics.totalTokens.before} | ${diff.metrics.totalTokens.after} | ${fmtDelta(diff.metrics.totalTokens)} |`,
    `| Duration | ${formatDurationMs(diff.metrics.totalDurationMs.before)} | ${formatDurationMs(diff.metrics.totalDurationMs.after)} | ${fmtDelta(diff.metrics.totalDurationMs, formatDurationMs)} |`,
    `| Turns | ${diff.metrics.turnCount.before} | ${diff.metrics.turnCount.after} | ${signed(diff.metrics.turnCount.delta)} |`,
    `| Actions | ${diff.metrics.actionCount.before} | ${diff.metrics.actionCount.after} | ${signed(diff.metrics.actionCount.delta)} |`,
    `| Failed Actions | ${diff.metrics.failedActionCount.before} | ${diff.metrics.failedActionCount.after} | ${signed(diff.metrics.failedActionCount.delta)} |`,
    `| Failed LLM Calls | ${diff.metrics.failedCallCount.before} | ${diff.metrics.failedCallCount.after} | ${signed(diff.metrics.failedCallCount.delta)} |`,
  ]

  if (diff.tools.added.length || diff.tools.removed.length || diff.tools.changed.length) {
    lines.push('', '### Tool Schema Changes', '')
    if (diff.tools.added.length) lines.push(`- **Added:** ${diff.tools.added.map(t => mdCode(t)).join(', ')}`)
    if (diff.tools.removed.length) lines.push(`- **Removed:** ${diff.tools.removed.map(t => mdCode(t)).join(', ')}`)
    if (diff.tools.changed.length) lines.push(`- **Modified:** ${diff.tools.changed.map(t => mdCode(t)).join(', ')}`)
  }

  return `${lines.join('\n')}\n`
}

export function formatRunDiff(diff: RunDiff, format: 'text' | 'md' | 'json'): string {
  switch (format) {
    case 'json':
      return JSON.stringify(diff, null, 2)
    case 'md':
      return renderDiffMarkdown(diff)
    case 'text':
      return renderDiffText(diff)
  }
}
