import { escapeHtml } from './html-report.js'
import { collapseNewlines, fenceCodeBlock, mdCell, mdCode, mdText } from './markdown-utils.js'
import { InspectedTurn, MarkdownReportOptions, RunInspection } from './types.js'
import { formatDurationMs, formatUsd, safeJsonStringify } from './utils.js'

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

function renderTurnSection(turn: InspectedTurn, opts: Required<MarkdownReportOptions>): string {
  const lines: string[] = []
  const header = `Turn ${turn.turn}${turn.activity ? ` — ${turn.activity}` : ''}`

  if (opts.collapsibleTurns) {
    lines.push('<details>')
    // GFM does not process Markdown inside <summary>, so escape HTML only to avoid literal backslashes
    lines.push(
      `<summary><strong>${escapeHtml(collapseNewlines(header))}</strong> · ${formatUsd(turn.costInUsd)} · ${turn.durationMs !== undefined ? formatDurationMs(turn.durationMs) : '—'} · ${turn.actions.length} actions</summary>`,
    )
    lines.push('')
  } else {
    lines.push(`#### ${mdText(header)}`)
    lines.push('')
  }

  const metaPairs = [
    `model: ${mdCode([turn.provider, turn.model].filter(Boolean).join('/') || 'unknown')}`,
    turn.mode ? `mode: ${mdCode(turn.mode)}` : '',
    turn.skill ? `skill: ${mdCode(turn.skill)}` : '',
    turn.openloopsVersion ? `openloops: ${mdCode(turn.openloopsVersion)}` : '',
    `missing: ${turn.missing.length ? turn.missing.map(m => mdCode(m)).join(', ') : mdCode('none')}`,
  ].filter(Boolean)
  lines.push(`- **Meta:** ${metaPairs.join(' | ')}`)

  if (turn.reasoning) {
    lines.push(`- **Reasoning:** ${mdText(turn.reasoning)}`)
  }

  if (turn.tools?.length) {
    lines.push(`- **Declared Tools (${turn.tools.length}):** ${turn.tools.map(t => mdCode(t.name)).join(', ')}`)
  }

  if (turn.actions.length) {
    lines.push('')
    lines.push('| Action | Status | Destructive | Approval | Duration | Details |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const action of turn.actions) {
      const detail = action.error
        ? `Error: ${action.error.message}`
        : action.notice
          ? `Notice: ${action.notice}`
          : action.requestedName
            ? `Requested: ${action.requestedName}`
            : ''
      lines.push(
        `| ${mdCode(action.name, true)} | ${mdCell(action.status)} | ${action.destructive ? 'yes' : 'no'} | ${mdCell(action.approvalState)} | ${action.durationMs !== undefined ? formatDurationMs(action.durationMs) : '—'} | ${mdCell(detail)} |`,
      )
    }
  }

  if (opts.includeMessages && turn.messages.length) {
    lines.push('')
    lines.push(`**Rebuilt LLM Messages (${turn.messages.length}):**`)
    lines.push('')
    for (const [idx, msg] of turn.messages.entries()) {
      const raw = typeof msg.content === 'string' ? msg.content : safeJsonStringify(msg.content)
      lines.push(`- ${mdCode(`#${idx + 1} [${msg.role}]`)}`)
      lines.push('')
      lines.push(fenceCodeBlock(truncateText(raw, opts.maxMessageChars), 'text'))
    }
  }

  if (opts.collapsibleTurns) {
    lines.push('')
    lines.push('</details>')
  }

  return lines.join('\n')
}

export function renderMarkdownReport(inspection: RunInspection, options: MarkdownReportOptions = {}): string {
  const opts: Required<MarkdownReportOptions> = {
    title:
      options.title ??
      inspection.chat?.title ??
      inspection.metadata?.label ??
      inspection.tasks[0]?.goal ??
      'openloops-blackbox Run Report',
    collapsibleTurns: options.collapsibleTurns ?? true,
    includeMessages: options.includeMessages ?? true,
    maxMessageChars: options.maxMessageChars ?? 1200,
  }

  const s = inspection.summary
  const lines: string[] = [
    `# ${mdText(opts.title)}`,
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Final Status | ${mdCode(s.finalStatus, true)} |`,
    `| Tasks / Turns | ${s.taskCount} / ${s.turnCount} |`,
    `| Actions (ok / failed / destructive) | ${s.actionCount} (${s.completedActionCount} / ${s.failedActionCount} / ${s.destructiveActionCount}) |`,
    `| LLM Calls (failed) | ${s.llmCallCount} (${s.failedCallCount}) |`,
    `| Cost (USD) | ${formatUsd(s.costInUsd)} (${mdText(s.costSource)}) |`,
    `| Tokens (in / out / total) | ${s.tokens.input} / ${s.tokens.output} / ${s.tokens.totalTokens} |`,
    `| Total Duration | ${formatDurationMs(s.totalDurationMs)} |`,
    `| Missing Input Parts | ${s.missingParts.length ? s.missingParts.map(p => mdCode(p, true)).join(', ') : mdCode('none', true)} |`,
  ]

  if (inspection.diagnostics.length) {
    lines.push('', `## Diagnostics (${inspection.diagnostics.length})`, '')
    for (const d of inspection.diagnostics) {
      const loc = [
        d.taskId ? `task=${mdText(d.taskId)}` : '',
        d.turn !== undefined ? `turn=${d.turn}` : '',
      ]
        .filter(Boolean)
        .join(' ')
      lines.push(`- **[${mdText(d.severity.toUpperCase())}]** ${mdCode(d.code)}${loc ? ` (${loc})` : ''}: ${mdText(d.message)}`)
    }
  }

  if (inspection.snapshots.length) {
    lines.push('', `## Snapshots (${inspection.snapshots.length})`, '')
    lines.push('| Hash | Kind | Present | Bytes | Tools |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const snap of inspection.snapshots) {
      const presentLabel = !snap.present ? 'no' : snap.hashValid === false ? 'yes (hash mismatch)' : 'yes'
      lines.push(
        `| ${mdCode(snap.hash, true)} | ${mdCell(snap.kind)} | ${presentLabel} | ${snap.bytes} | ${mdCell(snap.toolNames?.join(', '))} |`,
      )
    }
  }

  for (const [idx, task] of inspection.tasks.entries()) {
    lines.push('', `## Task #${idx + 1}: ${mdText(task.goal || task.id)}`, '')
    lines.push(
      `- **Status:** ${mdCode(task.status)} | **Loop:** ${mdCode(task.loopName ?? 'unknown')} | **Cost:** ${formatUsd(task.costInUsd)} | **Duration:** ${formatDurationMs(task.durationMs)}`,
    )
    if (task.summary) {
      lines.push(`- **Summary:** ${mdText(task.summary)}`)
    }
    for (const turn of task.turns) {
      lines.push('', renderTurnSection(turn, opts))
    }
    if (task.traces.length) {
      lines.push('', `### Traces (${task.traces.length})`, '')
      lines.push('| Node | Kind | Iteration | Duration | Reasoning |')
      lines.push('| --- | --- | --- | --- | --- |')
      for (const tr of task.traces) {
        lines.push(
          `| ${mdCode(tr.node, true)} | ${mdCell(tr.kind)} | ${tr.iteration ?? '—'} | ${tr.durationMs !== undefined ? formatDurationMs(tr.durationMs) : '—'} | ${mdCell(tr.reasoning)} |`,
        )
      }
    }
  }

  lines.push('')
  return lines.join('\n')
}
