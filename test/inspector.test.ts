import { describe, expect, it } from 'vitest'
import { LLMInputPart } from 'openloops/tasks'
import { BlackboxBundleError, inspectRun, sha256SnapshotHash } from '../src/index.js'
import { loadSampleBundle, makeMinimalBundle } from './helpers.js'

describe('inspectRun (real openloops/tasks rebuildLLMInput integration)', () => {
  it('rebuilds multi-turn messages, tools, harness notices, destructive approvals, and cost/tokens', () => {
    const bundle = loadSampleBundle()
    const inspection = inspectRun(bundle)

    expect(inspection.summary.taskCount).toBe(1)
    expect(inspection.summary.turnCount).toBe(3)
    expect(inspection.summary.actionCount).toBe(4)
    expect(inspection.summary.completedActionCount).toBe(3)
    expect(inspection.summary.failedActionCount).toBe(1)
    expect(inspection.summary.destructiveActionCount).toBe(2)
    expect(inspection.summary.noticeActionCount).toBe(1)
    expect(inspection.summary.llmCallCount).toBe(4)
    expect(inspection.summary.failedCallCount).toBe(1)
    expect(inspection.summary.turnsWithMissingParts).toBe(0)
    expect(inspection.summary.missingParts).toEqual([])
    expect(inspection.summary.mismatchedSnapshotHashes).toEqual([])
    expect(inspection.summary.costSource).toBe('llmCalls')
    expect(inspection.summary.costInUsd).toBe(0.01307)
    expect(inspection.summary.tokens.totalTokens).toBe(9195)
    expect(inspection.summary.totalDurationMs).toBe(6670)
    expect(inspection.summary.finalStatus).toBe('completed')

    const task = inspection.tasks[0]!
    expect(task.turns).toHaveLength(3)

    const turn1 = task.turns[0]!
    expect(turn1.missing).toEqual([])
    expect(turn1.messages.map(m => m.role)).toEqual(['system', 'system', 'user'])
    expect(turn1.tools?.map(t => t.name)).toEqual([
      'search_tools',
      'github__get_issue',
      'github__close_issue',
      'respond',
    ])

    const turn2 = task.turns[1]!
    expect(turn2.messages).toHaveLength(5)
    const lastMsg2 = turn2.messages[4]!
    expect(lastMsg2.role).toBe('user')
    expect(String(lastMsg2.content)).toContain('"OBSERVATIONS"')
    expect(String(lastMsg2.content)).toContain('"HARNESS"')
    expect(String(lastMsg2.content)).toContain('github__get_issue')

    const turn3 = task.turns[2]!
    expect(turn3.messages).toHaveLength(7)
    expect(String(turn3.messages[6]!.content)).toContain('GitHub API 502 Bad Gateway')

    const closedAction = task.actions.find(a => a.stepId === '2_2')!
    expect(closedAction.destructive).toBe(true)
    expect(closedAction.mcpReviewGated).toBe(true)
    expect(closedAction.approvalState).toBe('approved')
    expect(closedAction.durationMs).toBe(450)
  })

  it('sorts newest-first tasks chronologically so finalStatus reflects the latest task', () => {
    const base = makeMinimalBundle()
    const sysHash = base.snapshots[0]!.hash!
    const toolsHash = base.snapshots[1]!.hash!

    const newestFirst = {
      ...base,
      tasks: [
        {
          _id: '6754a2000000000000000099',
          createdAt: '2026-12-07T15:00:00.000Z',
          status: 'completed' as const,
          goal: 'Newest task',
          opening: 'Latest',
          turns: [{ turn: 1, openloopsVersion: '0.27.0', costInUsd: 0.002, request: { system: [sysHash], tools: toolsHash } }],
        },
        {
          _id: '6754a2000000000000000010',
          createdAt: '2026-12-07T14:00:00.000Z',
          status: 'failed' as const,
          goal: 'Oldest task',
          opening: 'First',
          turns: [{ turn: 1, openloopsVersion: '0.27.0', costInUsd: 0.001, request: { system: [sysHash], tools: toolsHash } }],
        },
      ],
      actions: [],
      llmCalls: [],
      traces: [],
    }

    const inspection = inspectRun(newestFirst)
    expect(inspection.tasks[0]?.goal).toBe('Oldest task')
    expect(inspection.tasks[1]?.goal).toBe('Newest task')
    expect(inspection.summary.finalStatus).toBe('completed')

    // Multi-task previousTaskId chain without timestamps stays transitive even when passed reversed
    const chain = makeMinimalBundle({
      tasks: [
        { _id: 't3', previousTaskId: 't2', status: 'completed', goal: 'Third', turns: [] },
        { _id: 't2', previousTaskId: 't1', status: 'completed', goal: 'Second', turns: [] },
        { _id: 't1', status: 'failed', goal: 'First', turns: [] },
      ],
      actions: [],
      llmCalls: [],
      traces: [],
    })
    const chainInspection = inspectRun(chain)
    expect(chainInspection.tasks.map(t => t.id)).toEqual(['t1', 't2', 't3'])
    expect(chainInspection.summary.finalStatus).toBe('completed')
  })

  it('extracts tool_list in plain_chat and function_calling modes while excluding step/reflect wrappers', () => {
    const sysInstructions = JSON.stringify({ role: 'assistant' })
    const sysToolList = JSON.stringify({
      tool_list: [
        { name: 'db__query', description: 'Run read query', parameters: { type: 'object', properties: {} } },
        { name: 'respond', description: 'Respond', parameters: { type: 'object', properties: {} } },
      ],
    })
    const stepWrapper = JSON.stringify([
      { name: 'step', description: 'Step wrapper', parameters: { type: 'object', properties: {} } },
    ])

    const h1 = sha256SnapshotHash('system', sysInstructions)
    const h2 = sha256SnapshotHash('system', sysToolList)
    const hTools = sha256SnapshotHash('tools', stepWrapper)

    const bundle = makeMinimalBundle({
      tasks: [
        {
          _id: '6754a2000000000000000011',
          status: 'completed',
          opening: 'Query DB',
          turns: [
            {
              turn: 1,
              mode: 'function_calling',
              openloopsVersion: '0.27.0',
              request: { system: [h1, h2], tools: hTools },
            },
          ],
        },
      ],
      actions: [],
      llmCalls: [],
      snapshots: [
        { hash: h1, kind: 'system', content: sysInstructions },
        { hash: h2, kind: 'system', content: sysToolList },
        { hash: hTools, kind: 'tools', content: stepWrapper },
      ],
    })

    const inspection = inspectRun(bundle)
    expect(inspection.tasks[0]!.turns[0]!.tools?.map(t => t.name)).toEqual(['db__query', 'respond'])
    expect(inspection.tasks[0]!.turns[0]!.wrapperTools).toEqual(['step'])
    expect(inspection.fingerprint.toolNames).toEqual(['db__query', 'respond'])
  })

  it('follows openloops approval semantics without flagging non-destructive siblings', () => {
    const base = makeMinimalBundle()
    const sysHash = base.snapshots[0]!.hash!
    const toolsHash = base.snapshots[1]!.hash!

    // approvePending() sets approved=true on all pending siblings, including read-only ones;
    // cancelled task with pending destructive action means the user declined approval.
    const bundle = makeMinimalBundle({
      tasks: [
        {
          _id: '6754a2000000000000000011',
          status: 'cancelled',
          opening: 'Run read and destructive tool',
          turns: [{ turn: 1, openloopsVersion: '0.27.0', request: { system: [sysHash], tools: toolsHash } }],
        },
      ],
      actions: [
        {
          _id: '6754a2000000000000000101',
          taskId: '6754a2000000000000000011',
          turn: 1,
          name: 'ping',
          status: 'completed',
          approved: true,
        },
        {
          _id: '6754a2000000000000000102',
          taskId: '6754a2000000000000000011',
          turn: 1,
          name: 'delete_record',
          status: 'pending',
        },
      ],
    })

    const inspection = inspectRun(bundle, { destructiveToolNames: ['delete_record'] })
    const [sibling, destructivePending] = inspection.tasks[0]!.actions

    expect(sibling?.destructive).toBe(false)
    expect(sibling?.approvalState).toBe('approved')
    expect(destructivePending?.destructive).toBe(true)
    expect(destructivePending?.approvalState).toBe('declined')
    expect(inspection.diagnostics.some(d => d.code === 'ACTION_DECLINED')).toBe(true)
  })

  it('aggregates mixed per-task cost sources without dropping task turn costs', () => {
    const base = makeMinimalBundle()
    const sysHash = base.snapshots[0]!.hash!
    const toolsHash = base.snapshots[1]!.hash!

    const mixed = {
      ...base,
      tasks: [
        {
          _id: 'task-a',
          createdAt: '2026-12-07T10:00:00.000Z',
          status: 'completed' as const,
          opening: 'A',
          turns: [{ turn: 1, openloopsVersion: '0.27.0', costInUsd: 0.5, request: { system: [sysHash], tools: toolsHash } }],
        },
        {
          _id: 'task-b',
          createdAt: '2026-12-07T11:00:00.000Z',
          status: 'completed' as const,
          opening: 'B',
          turns: [
            { turn: 1, openloopsVersion: '0.27.0', costInUsd: 5, request: { system: [sysHash], tools: toolsHash } },
            { turn: 2, openloopsVersion: '0.27.0', request: { system: [sysHash], tools: toolsHash } },
          ],
        },
      ],
      actions: [
        {
          _id: 'act-1',
          taskId: 'task-b',
          turn: 1,
          name: 'ping',
          status: 'completed' as const,
          output: { from: 'beta-turn-1' },
        },
      ],
      llmCalls: [
        {
          _id: 'call-a',
          taskId: 'task-a',
          turn: 1,
          status: 'completed' as const,
          costInUsd: 1,
        },
      ],
      traces: [],
    }

    const inspection = inspectRun(mixed)
    expect(inspection.summary.costInUsd).toBe(6)
    expect(inspection.summary.costSource).toBe('mixed')
    expect(inspection.tasks[0]?.costSource).toBe('llmCalls')
    expect(inspection.tasks[1]?.costSource).toBe('turns')

    // Synthetic _id preserved as readable ref in rebuilt observations
    const betaTurn2 = inspection.tasks[1]!.turns[1]!
    expect(String(betaTurn2.messages[betaTurn2.messages.length - 1]!.content)).toContain('"ref":"act-1"')

    // Intra-task mixed cost: turn 1 from llmCalls (0.001) + turn 2 from turn.costInUsd (0.5)
    const intraTaskMixed = makeMinimalBundle({
      tasks: [
        {
          _id: 'task-intra',
          status: 'completed',
          opening: 'Mixed turns',
          turns: [
            { turn: 1, openloopsVersion: '0.27.0', costInUsd: 0.001, request: { system: [sysHash], tools: toolsHash } },
            { turn: 2, openloopsVersion: '0.27.0', costInUsd: 0.5, request: { system: [sysHash], tools: toolsHash } },
          ],
        },
      ],
      actions: [],
      llmCalls: [
        { _id: 'c1', taskId: 'task-intra', turn: 1, status: 'completed', costInUsd: 0.001 },
      ],
      traces: [],
    })
    const intraInspection = inspectRun(intraTaskMixed)
    expect(intraInspection.tasks[0]?.costInUsd).toBe(0.501)
    expect(intraInspection.tasks[0]?.costSource).toBe('mixed')
    expect(intraInspection.summary.costInUsd).toBe(0.501)
    expect(intraInspection.summary.costSource).toBe('mixed')

    // Duplicate turn numbers do not double-count LLM call costs
    const dupTurn = makeMinimalBundle()
    dupTurn.tasks[0]!.turns!.push({ ...dupTurn.tasks[0]!.turns![0]! })
    const dupInspection = inspectRun(dupTurn)
    expect(dupInspection.tasks[0]?.costInUsd).toBe(0.0012)
    expect(dupInspection.summary.costInUsd).toBe(0.0012)
    expect(dupInspection.diagnostics.some(d => d.code === 'DUPLICATE_TURN')).toBe(true)
  })

  it('detects missing snapshots, tampered snapshot hashes, duplicate turns, and rebuild failures', () => {
    const bundle = makeMinimalBundle()
    const missingSysHash = sha256SnapshotHash('system', 'missing-system-prompt')
    const origToolsHash = bundle.snapshots[1]!.hash!

    bundle.tasks[0]!.turns = [
      {
        turn: 1,
        request: { system: [missingSysHash], tools: origToolsHash },
      },
      {
        turn: 1,
        request: { system: [missingSysHash], tools: origToolsHash },
      },
    ]
    // Tamper with snapshot content while keeping original hash
    bundle.snapshots = [
      { hash: origToolsHash, kind: 'tools', content: '[]' },
    ]

    const inspection = inspectRun(bundle)
    const turn = inspection.tasks[0]!.turns[0]!

    expect(turn.missing).toEqual([
      LLMInputPart.SYSTEM_PROMPT,
      LLMInputPart.TOOL_LIST,
      LLMInputPart.HARNESS_NOTICE,
    ])
    expect(inspection.summary.missingSnapshotHashes).toEqual([missingSysHash])
    expect(inspection.summary.mismatchedSnapshotHashes).toEqual([origToolsHash])
    expect(inspection.diagnostics.some(d => d.code === 'DUPLICATE_TURN')).toBe(true)
    expect(inspection.diagnostics.some(d => d.code === 'SNAPSHOT_HASH_MISMATCH')).toBe(true)

    expect(() => inspectRun(bundle, { strictSnapshotHashes: true })).toThrow(BlackboxBundleError)

    // Per-turn rebuild failure turns into REBUILD_FAILED diagnostic without crashing run inspection
    const brokenShare = makeMinimalBundle()
    brokenShare.tasks[0]!.sharedWith = [{ permission: 'bogus' } as never]
    const recovered = inspectRun(brokenShare)
    expect(recovered.tasks[0]!.turns[0]!.rebuildFailed).toBe(true)
    expect(recovered.diagnostics.some(d => d.code === 'REBUILD_FAILED')).toBe(true)
  })
})
