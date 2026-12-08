import {
  HtmlReportOptions,
  InspectedAction,
  InspectedLLMCall,
  InspectedTask,
  InspectedTrace,
  InspectedTurn,
  InspectionDiagnostic,
  RunInspection,
  SnapshotRecordSummary,
} from './types.js'
import { formatDurationMs, formatUsd, safeJsonStringify } from './utils.js'

export function escapeHtml(value: unknown): string {
  if (value === undefined || value === null) return ''
  return String(value).replace(/[&<>"'`]/g, ch => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&#39;'
      case '`':
        return '&#96;'
      default:
        return ch
    }
  })
}

function statusTone(status: unknown): 'ok' | 'err' | 'warn' | 'info' {
  const s = String(status ?? '').toLowerCase()
  if (s === 'completed' || s === 'approved') return 'ok'
  if (s === 'failed' || s === 'error' || s === 'declined' || s === 'rejected' || s === 'abandoned') {
    return 'err'
  }
  if (s === 'pending' || s === 'awaiting_user' || s === 'paused' || s === 'pending_approval' || s === 'warning') {
    return 'warn'
  }
  return 'info'
}

function renderBadge(label: string, tone: 'ok' | 'err' | 'warn' | 'info' | 'muted' = 'info'): string {
  return `<span class="badge badge-${tone}">${escapeHtml(label)}</span>`
}

function formatContentBlock(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return escapeHtml(JSON.stringify(JSON.parse(trimmed), null, 2))
      } catch {
        return escapeHtml(value)
      }
    }
    return escapeHtml(value)
  }
  return escapeHtml(safeJsonStringify(value, 2))
}

function renderDiagnostics(diagnostics: InspectionDiagnostic[]): string {
  if (!diagnostics.length) {
    return '<p class="muted">No diagnostics or anomalies detected.</p>'
  }
  const items = diagnostics
    .map(d => {
      const tone = d.severity === 'error' ? 'err' : d.severity === 'warning' ? 'warn' : 'info'
      const loc = [
        d.taskId ? `task ${d.taskId}` : '',
        d.turn !== undefined ? `turn ${d.turn}` : '',
        d.actionId ? `action ${d.actionId}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
      return `<li class="diag diag-${tone}">
        ${renderBadge(d.severity.toUpperCase(), tone)}
        <code>${escapeHtml(d.code)}</code>
        <span>${escapeHtml(d.message)}</span>
        ${loc ? `<span class="muted">(${escapeHtml(loc)})</span>` : ''}
      </li>`
    })
    .join('\n')
  return `<ul class="diag-list">${items}</ul>`
}

function renderSnapshots(snapshots: SnapshotRecordSummary[]): string {
  if (!snapshots.length) {
    return '<p class="muted">No LLM request snapshots recorded in this bundle.</p>'
  }
  const rows = snapshots
    .map(snap => {
      const statusBadge = !snap.present
        ? renderBadge('missing', 'err')
        : snap.hashValid === false
          ? renderBadge('hash-mismatch', 'err')
          : renderBadge('present', 'ok')
      const toolsText = snap.toolNames?.length ? `${snap.toolNames.length} tools: ${snap.toolNames.join(', ')}` : '—'
      return `<tr>
        <td><code>${escapeHtml(snap.hash)}</code></td>
        <td>${renderBadge(String(snap.kind), 'info')}</td>
        <td>${statusBadge}</td>
        <td>${escapeHtml(String(snap.bytes))} B</td>
        <td>${escapeHtml(toolsText)}</td>
      </tr>`
    })
    .join('\n')

  return `<div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Snapshot Hash</th>
          <th>Kind</th>
          <th>Status</th>
          <th>Size</th>
          <th>Details</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`
}

function renderAction(action: InspectedAction): string {
  const badges = [
    renderBadge(action.status, statusTone(action.status)),
    action.destructive ? renderBadge('destructive', 'warn') : '',
    action.mcpReviewGated ? renderBadge('mcp-review', 'info') : '',
    action.approvalState !== 'not_required'
      ? renderBadge(action.approvalState, statusTone(action.approvalState))
      : '',
    action.retries ? renderBadge(`retries: ${action.retries}`, 'muted') : '',
    action.durationMs !== undefined ? renderBadge(formatDurationMs(action.durationMs), 'muted') : '',
  ]
    .filter(Boolean)
    .join(' ')

  const routedNote = action.requestedName
    ? `<div class="callout callout-info">Requested as <code>${escapeHtml(action.requestedName)}</code>, routed to <code>${escapeHtml(action.name)}</code>.</div>`
    : ''
  const noticeBlock = action.notice
    ? `<div class="callout callout-warn"><strong>Tool notice:</strong> ${escapeHtml(action.notice)}</div>`
    : ''
  const errorBlock = action.error
    ? `<div class="callout callout-err"><strong>Error:</strong> ${escapeHtml(action.error.message)}</div>`
    : ''

  return `<div class="card action-card">
    <div class="row-between">
      <div>
        <strong>${escapeHtml(action.name)}</strong>
        ${action.stepId ? `<code class="muted">step ${escapeHtml(action.stepId)}</code>` : ''}
        <code class="muted">${escapeHtml(action.id)}</code>
      </div>
      <div class="badge-row">${badges}</div>
    </div>
    ${action.reasoning ? `<p class="muted">${escapeHtml(action.reasoning)}</p>` : ''}
    ${routedNote}
    ${noticeBlock}
    ${errorBlock}
    <div class="two-col">
      <div>
        <div class="label">Arguments</div>
        <pre>${formatContentBlock(action.args ?? {})}</pre>
      </div>
      <div>
        <div class="label">Output${action.outputRef ? ` (ref: ${escapeHtml(action.outputRef)})` : ''}</div>
        <pre>${action.output !== undefined ? formatContentBlock(action.output) : '<span class="muted">none</span>'}</pre>
      </div>
    </div>
  </div>`
}

function renderLLMCall(call: InspectedLLMCall): string {
  const modelLabel = [call.provider, call.model].filter(Boolean).join(' / ') || 'unknown'
  return `<div class="card call-card">
    <div class="row-between">
      <div>
        <strong>${escapeHtml(modelLabel)}</strong>
        ${call.origin ? `<span class="muted">· ${escapeHtml(call.origin)}</span>` : ''}
        ${call.iteration !== undefined ? `<span class="muted">· iter ${escapeHtml(String(call.iteration))}</span>` : ''}
      </div>
      <div class="badge-row">
        ${renderBadge(call.status, statusTone(call.status))}
        ${call.stopReason ? renderBadge(call.stopReason, 'muted') : ''}
        ${renderBadge(formatUsd(call.costInUsd), 'info')}
        ${call.durationMs !== undefined ? renderBadge(formatDurationMs(call.durationMs), 'muted') : ''}
      </div>
    </div>
    <div class="muted small">Tokens: in=${escapeHtml(String(call.tokens.input))}, out=${escapeHtml(String(call.tokens.output))}, cacheRead=${escapeHtml(String(call.tokens.cacheRead))}, cacheWrite=${escapeHtml(String(call.tokens.cacheWrite))}, total=${escapeHtml(String(call.tokens.totalTokens))}</div>
    ${call.error ? `<div class="callout callout-err">${escapeHtml(call.error)}</div>` : ''}
  </div>`
}

function renderTurn(turn: InspectedTurn, expandAll: boolean, isFirst: boolean): string {
  const shouldOpen =
    expandAll || isFirst || Boolean(turn.rebuildFailed) || turn.missing.length > 0 || turn.failedActions > 0 || turn.failedCalls > 0
  const modelLabel = [turn.provider, turn.model].filter(Boolean).join('/') || 'unknown model'

  const badges = [
    renderBadge(modelLabel, 'info'),
    turn.mode ? renderBadge(turn.mode, 'muted') : '',
    turn.skill ? renderBadge(`skill:${turn.skill}`, 'muted') : '',
    renderBadge(formatUsd(turn.costInUsd), 'info'),
    turn.durationMs !== undefined ? renderBadge(formatDurationMs(turn.durationMs), 'muted') : '',
    renderBadge(`${turn.actions.length} action${turn.actions.length === 1 ? '' : 's'}`, 'muted'),
    turn.rebuildFailed ? renderBadge('rebuild-failed', 'err') : '',
    ...turn.missing.map(part => renderBadge(`missing:${part}`, part === 'harness_notice' ? 'info' : 'warn')),
  ]
    .filter(Boolean)
    .join(' ')

  const messagesHtml = turn.messages
    .map((msg, i) => {
      const roleTone = msg.role === 'system' ? 'info' : msg.role === 'assistant' ? 'ok' : 'muted'
      return `<div class="msg-block">
        <div class="msg-head">
          ${renderBadge(msg.role.toUpperCase(), roleTone)}
          <span class="muted small">message #${i + 1}</span>
        </div>
        <pre>${formatContentBlock(msg.content)}</pre>
      </div>`
    })
    .join('\n')

  const toolsHtml = turn.tools?.length
    ? `<details>
        <summary>Declared Tools (${turn.tools.length})</summary>
        <div class="stack">
          ${turn.tools
            .map(
              tool => `<div class="card">
                <div><strong>${escapeHtml(tool.name)}</strong>${tool.strict ? ` ${renderBadge('strict', 'muted')}` : ''}</div>
                ${tool.description ? `<p class="muted">${escapeHtml(tool.description)}</p>` : ''}
                <pre>${formatContentBlock(tool.parameters)}</pre>
              </div>`,
            )
            .join('\n')}
        </div>
      </details>`
    : '<p class="muted">No tool definitions attached to this turn.</p>'

  const actionsHtml = turn.actions.length
    ? turn.actions.map(renderAction).join('\n')
    : '<p class="muted">No actions dispatched in this turn.</p>'

  const callsHtml = turn.llmCalls.length
    ? `<div class="stack">${turn.llmCalls.map(renderLLMCall).join('\n')}</div>`
    : ''

  return `<details class="turn-details"${shouldOpen ? ' open' : ''}>
    <summary class="turn-summary">
      <span><strong>Turn ${escapeHtml(String(turn.turn))}</strong>${turn.activity ? ` · ${escapeHtml(turn.activity)}` : ''}</span>
      <span class="badge-row">${badges}</span>
    </summary>
    <div class="turn-body">
      ${turn.reasoning ? `<div class="callout callout-info"><strong>Reasoning:</strong> ${escapeHtml(turn.reasoning)}</div>` : ''}
      ${turn.state ? `<details><summary>Turn State</summary><pre>${formatContentBlock(turn.state)}</pre></details>` : ''}
      ${turn.harness ? `<details><summary>Harness Notice</summary><pre>${formatContentBlock(turn.harness)}</pre></details>` : ''}
      <details open>
        <summary>Rebuilt LLM Input Messages (${turn.messages.length})</summary>
        <div class="stack">${messagesHtml || '<p class="muted">No messages reconstructed.</p>'}</div>
      </details>
      ${toolsHtml}
      <h4>Actions (${turn.actions.length})</h4>
      <div class="stack">${actionsHtml}</div>
      ${callsHtml ? `<h4>LLM Calls (${turn.llmCalls.length})</h4>${callsHtml}` : ''}
    </div>
  </details>`
}

function renderTraces(traces: InspectedTrace[]): string {
  if (!traces.length) return '<p class="muted">No trace entries recorded.</p>'
  const maxMs = traces.reduce((max, t) => Math.max(max, t.durationMs ?? 0), 1)
  const rows = traces
    .map(trace => {
      const duration = trace.durationMs ?? 0
      const pct = Math.max(0, Math.min(100, Math.round((duration / maxMs) * 100)))
      return `<tr>
        <td><code>${escapeHtml(trace.node)}</code></td>
        <td>${trace.kind ? renderBadge(trace.kind, 'info') : '—'}</td>
        <td>${trace.iteration !== undefined ? escapeHtml(String(trace.iteration)) : '—'}</td>
        <td>
          <div class="bar-cell">
            <span>${trace.durationMs !== undefined ? escapeHtml(formatDurationMs(trace.durationMs)) : '—'}</span>
            <div class="bar-track"><div class="bar-fill" style="width: ${pct}%"></div></div>
          </div>
        </td>
        <td>${trace.reasoning ? escapeHtml(trace.reasoning) : '<span class="muted">—</span>'}</td>
      </tr>`
    })
    .join('\n')

  return `<div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>Node</th>
          <th>Kind</th>
          <th>Iteration</th>
          <th>Duration</th>
          <th>Reasoning</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`
}

function renderTask(task: InspectedTask, index: number, expandAll: boolean): string {
  return `<section class="section">
    <div class="row-between">
      <h2>Task #${index + 1}: ${escapeHtml(task.goal || task.id)}</h2>
      <div class="badge-row">
        ${renderBadge(task.status, statusTone(task.status))}
        ${task.loopName ? renderBadge(task.loopName, 'info') : ''}
        ${renderBadge(formatUsd(task.costInUsd), 'info')}
        ${renderBadge(formatDurationMs(task.durationMs), 'muted')}
      </div>
    </div>
    <p class="muted small">Task ID: <code>${escapeHtml(task.id)}</code>${task.threadId ? ` · Thread: <code>${escapeHtml(task.threadId)}</code>` : ''}</p>
    ${task.summary ? `<div class="callout callout-ok"><strong>Summary:</strong> ${escapeHtml(task.summary)}</div>` : ''}
    ${task.opening ? `<details><summary>Opening Prompt</summary><pre>${formatContentBlock(task.opening)}</pre></details>` : ''}
    <div class="stack">
      ${task.turns.length ? task.turns.map((t, idx) => renderTurn(t, expandAll, idx === 0)).join('\n') : '<p class="muted">No turns recorded for this task.</p>'}
    </div>
    ${task.traces.length ? `<h3>Trace Timeline (${task.traces.length})</h3>${renderTraces(task.traces)}` : ''}
  </section>`
}

export function renderHtmlReport(inspection: RunInspection, options: HtmlReportOptions = {}): string {
  const title =
    options.title ??
    inspection.chat?.title ??
    inspection.metadata?.label ??
    inspection.tasks[0]?.goal ??
    'openloops-blackbox Run Report'
  const expandAll = options.expandAllTurns ?? false
  const s = inspection.summary

  const chatMessagesHtml = inspection.chat?.messages?.length
    ? `<details class="section">
        <summary><strong>Chat Transcript (${inspection.chat.messages.length} messages)</strong></summary>
        <div class="stack">
          ${inspection.chat.messages
            .map(
              m => `<div class="msg-block">
                <div class="msg-head">
                  ${renderBadge(m.role ?? 'unknown', m.role === 'assistant' ? 'ok' : 'info')}
                  ${m.source ? renderBadge(m.source, 'muted') : ''}
                  ${m.excludeFromContext ? renderBadge('excluded-from-context', 'warn') : ''}
                </div>
                <pre>${formatContentBlock(m.content ?? '')}</pre>
              </div>`,
            )
            .join('\n')}
        </div>
      </details>`
    : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f7f8fa;
      --surface: #ffffff;
      --surface-2: #f1f3f7;
      --border: #dfe3ec;
      --text: #151923;
      --muted: #5a6477;
      --ok-bg: #e7f8ef;
      --ok-fg: #11663c;
      --err-bg: #fdecec;
      --err-fg: #9c1b1b;
      --warn-bg: #fff5e0;
      --warn-fg: #8c5300;
      --info-bg: #e9f1ff;
      --info-fg: #164f9c;
      --accent: #2563eb;
      --code-bg: #f3f5f9;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --surface-2: #1c222b;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --ok-bg: #123322;
        --ok-fg: #6ee7a8;
        --err-bg: #3b1719;
        --err-fg: #ff9494;
        --warn-bg: #38280d;
        --warn-fg: #f7c36a;
        --info-bg: #152847;
        --info-fg: #8ab8ff;
        --accent: #60a5fa;
        --code-bg: #0f141b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 24px 16px 48px;
    }
    .container { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
    header.hero, .section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
    }
    h1, h2, h3, h4 { margin: 0 0 8px; line-height: 1.25; }
    h1 { font-size: 1.45rem; }
    h2 { font-size: 1.18rem; }
    h3 { font-size: 1rem; margin-top: 16px; }
    h4 { font-size: 0.92rem; margin-top: 12px; }
    p { margin: 4px 0 8px; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.85em;
      background: var(--code-bg);
      padding: 1px 5px;
      border-radius: 4px;
    }
    pre {
      margin: 6px 0 0;
      padding: 10px 12px;
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 0.82rem;
    }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 12px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .kpi-label { font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); }
    .kpi-value { font-size: 1.25rem; font-weight: 700; margin-top: 4px; }
    .kpi-sub { font-size: 0.78rem; color: var(--muted); margin-top: 2px; }
    .row-between { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .badge-row { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.75rem;
      font-weight: 600;
      border: 1px solid transparent;
    }
    .badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge-err { background: var(--err-bg); color: var(--err-fg); }
    .badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
    .badge-info { background: var(--info-bg); color: var(--info-fg); }
    .badge-muted { background: var(--surface-2); color: var(--muted); border-color: var(--border); }
    .muted { color: var(--muted); }
    .small { font-size: 0.82rem; }
    .stack { display: flex; flex-direction: column; gap: 10px; }
    .card, .msg-block {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
    }
    .msg-head { display: flex; gap: 8px; align-items: center; margin-bottom: 4px; }
    .two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 10px; margin-top: 8px; }
    .label { font-size: 0.78rem; font-weight: 600; color: var(--muted); }
    .callout {
      padding: 8px 12px;
      border-radius: 8px;
      margin: 8px 0;
      font-size: 0.88rem;
      border-left: 3px solid transparent;
    }
    .callout-info { background: var(--info-bg); color: var(--info-fg); border-left-color: var(--accent); }
    .callout-warn { background: var(--warn-bg); color: var(--warn-fg); border-left-color: #d97706; }
    .callout-err { background: var(--err-bg); color: var(--err-fg); border-left-color: #dc2626; }
    .callout-ok { background: var(--ok-bg); color: var(--ok-fg); border-left-color: #16a34a; }
    details {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 12px;
      background: var(--surface);
    }
    details > summary { cursor: pointer; font-weight: 600; list-style-position: inside; }
    .turn-details { padding: 10px 14px; }
    .turn-summary { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .turn-body { margin-top: 12px; display: flex; flex-direction: column; gap: 10px; }
    .diag-list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; }
    .diag { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 0.88rem; }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.03em; color: var(--muted); }
    .bar-cell { min-width: 120px; display: flex; flex-direction: column; gap: 4px; }
    .bar-track { height: 6px; background: var(--surface-2); border-radius: 999px; overflow: hidden; border: 1px solid var(--border); }
    .bar-fill { height: 100%; background: var(--accent); border-radius: 999px; }
    footer { text-align: center; font-size: 0.8rem; color: var(--muted); }
  </style>
</head>
<body>
  <main class="container">
    <header class="hero">
      <div class="row-between">
        <div>
          <h1>${escapeHtml(title)}</h1>
          <p class="muted small">
            Schema v${escapeHtml(String(inspection.schemaVersion))}
            ${inspection.metadata?.openloopsVersion ? ` · openloops ${escapeHtml(inspection.metadata.openloopsVersion)}` : ''}
            ${inspection.chat?.loopName ? ` · loop <code>${escapeHtml(inspection.chat.loopName)}</code>` : ''}
            ${inspection.metadata?.capturedAt ? ` · captured ${escapeHtml(inspection.metadata.capturedAt)}` : ''}
          </p>
        </div>
        <div class="badge-row">
          ${renderBadge(`Status: ${s.finalStatus}`, statusTone(s.finalStatus))}
          ${renderBadge(`${s.turnsWithMissingParts} incomplete turns`, s.turnsWithMissingParts > 0 ? 'warn' : 'ok')}
          ${renderBadge(`${s.failedCallCount} failed LLM calls`, s.failedCallCount > 0 ? 'err' : 'ok')}
        </div>
      </div>
      ${inspection.metadata?.notes ? `<p class="muted">${escapeHtml(inspection.metadata.notes)}</p>` : ''}
    </header>

    <section class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">Total Cost</div>
        <div class="kpi-value">${escapeHtml(formatUsd(s.costInUsd))}</div>
        <div class="kpi-sub">Source: ${escapeHtml(s.costSource)}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Tokens</div>
        <div class="kpi-value">${escapeHtml(String(s.tokens.totalTokens))}</div>
        <div class="kpi-sub">in ${escapeHtml(String(s.tokens.input))} / out ${escapeHtml(String(s.tokens.output))} / cache ${escapeHtml(String(s.tokens.cacheRead))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Duration</div>
        <div class="kpi-value">${escapeHtml(formatDurationMs(s.totalDurationMs))}</div>
        <div class="kpi-sub">LLM ${escapeHtml(formatDurationMs(s.llmDurationMs))} · Traces ${escapeHtml(formatDurationMs(s.traceDurationMs))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Tasks &amp; Turns</div>
        <div class="kpi-value">${escapeHtml(String(s.taskCount))} / ${escapeHtml(String(s.turnCount))}</div>
        <div class="kpi-sub">${escapeHtml(String(s.llmCallCount))} LLM calls</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Actions</div>
        <div class="kpi-value">${escapeHtml(String(s.actionCount))}</div>
        <div class="kpi-sub">ok ${escapeHtml(String(s.completedActionCount))} · fail ${escapeHtml(String(s.failedActionCount))} · destructive ${escapeHtml(String(s.destructiveActionCount))}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Snapshots</div>
        <div class="kpi-value">${escapeHtml(String(inspection.snapshots.length))}</div>
        <div class="kpi-sub">${escapeHtml(String(s.missingSnapshotHashes.length))} missing · ${escapeHtml(String(inspection.fingerprint.toolNames.length))} tools</div>
      </div>
    </section>

    <section class="section">
      <h2>Diagnostics (${inspection.diagnostics.length})</h2>
      ${renderDiagnostics(inspection.diagnostics)}
    </section>

    <section class="section">
      <h2>Prompt &amp; Tool Snapshots (${inspection.snapshots.length})</h2>
      ${renderSnapshots(inspection.snapshots)}
    </section>

    ${inspection.tasks.map((task, idx) => renderTask(task, idx, expandAll)).join('\n')}
    ${inspection.unassignedActions.length ? `<section class="section"><h2>Unassigned Actions (${inspection.unassignedActions.length})</h2><div class="stack">${inspection.unassignedActions.map(renderAction).join('\n')}</div></section>` : ''}
    ${inspection.unassignedTraces.length ? `<section class="section"><h2>Unassigned Traces (${inspection.unassignedTraces.length})</h2>${renderTraces(inspection.unassignedTraces)}</section>` : ''}
    ${inspection.unassignedLLMCalls.length ? `<section class="section"><h2>Unassigned LLM Calls (${inspection.unassignedLLMCalls.length})</h2><div class="stack">${inspection.unassignedLLMCalls.map(renderLLMCall).join('\n')}</div></section>` : ''}
    ${chatMessagesHtml}

    <footer>
      Generated by <strong>openloops-blackbox</strong> · Powered by <code>openloops/tasks#rebuildLLMInput</code>
    </footer>
  </main>
</body>
</html>
`
}
