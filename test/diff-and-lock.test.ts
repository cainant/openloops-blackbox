import { describe, expect, it } from 'vitest'
import {
  BlackboxBundleError,
  PromptLockError,
  checkPromptLock,
  createPromptLock,
  diffRuns,
  formatRunDiff,
  parsePromptLock,
  sha256SnapshotHash,
} from '../src/index.js'
import { loadSampleBundle, makeMinimalBundle } from './helpers.js'

describe('diffRuns and prompt-lock', () => {
  it('reports zero prompt drift when comparing identical runs', () => {
    const baseline = loadSampleBundle('sample-run.json')
    const diff = diffRuns(baseline, baseline)

    expect(diff.promptChanged).toBe(false)
    expect(diff.systemPromptChanged).toBe(false)
    expect(diff.toolListChanged).toBe(false)
    expect(diff.turnDiffs).toEqual([])
    expect(diff.metrics.costInUsd.delta).toBe(0)
    expect(diff.metrics.totalTokens.delta).toBe(0)
    expect(diff.tools.added).toEqual([])
    expect(diff.tools.removed).toEqual([])
    expect(diff.tools.changed).toEqual([])
  })

  it('throws BlackboxBundleError instead of TypeError for null diff/lock inputs', () => {
    const baseline = loadSampleBundle('sample-run.json')
    expect(() => diffRuns(null as never, baseline)).toThrow(BlackboxBundleError)
    expect(() => createPromptLock(null as never)).toThrow(BlackboxBundleError)
  })

  it('detects silent system prompt, tool schema, cost, percentage delta, and latency changes', () => {
    const v1 = loadSampleBundle('sample-run.json')
    const v2 = loadSampleBundle('sample-run-v2.json')
    const diff = diffRuns(v1, v2)

    expect(diff.promptChanged).toBe(true)
    expect(diff.systemPromptChanged).toBe(true)
    expect(diff.toolListChanged).toBe(true)
    expect(diff.tools.added).toEqual(['github__post_comment'])
    expect(diff.tools.changed).toEqual(['github__get_issue'])
    expect(diff.tools.removed).toEqual([])
    expect(diff.metrics.costInUsd.delta).toBeCloseTo(0.00143, 6)
    expect(diff.metrics.totalTokens.delta).toBe(240)
    expect(diff.metrics.totalDurationMs.delta).toBe(730)

    const text = formatRunDiff(diff, 'text')
    const md = formatRunDiff(diff, 'md')
    const json = formatRunDiff(diff, 'json')
    expect(text).toContain('Prompt Drift: CHANGED')
    expect(text).toContain('%')
    expect(md).toContain('github__post_comment')
    expect(md).toContain('%')
    expect(JSON.parse(json).promptChanged).toBe(true)
  })

  it('detects tool_list changes in plain_chat / function_calling mode snapshots', () => {
    const base = makeMinimalBundle()
    const toolList1 = JSON.stringify({
      tool_list: [{ name: 'ping', description: 'v1', parameters: { type: 'object', properties: {} } }],
    })
    const toolList2 = JSON.stringify({
      tool_list: [
        { name: 'ping', description: 'v1', parameters: { type: 'object', properties: {} } },
        { name: 'extra', description: 'new tool', parameters: { type: 'object', properties: {} } },
      ],
    })
    const h1 = sha256SnapshotHash('system', toolList1)
    const h2 = sha256SnapshotHash('system', toolList2)

    const run1 = makeMinimalBundle({
      tasks: [{ _id: '6754a2000000000000000011', status: 'completed', opening: 'hi', turns: [{ turn: 1, mode: 'plain_chat', openloopsVersion: '0.27.0', request: { system: [h1] } }] }],
      snapshots: [{ hash: h1, kind: 'system', content: toolList1 }],
    })
    const run2 = makeMinimalBundle({
      tasks: [{ _id: '6754a2000000000000000011', status: 'completed', opening: 'hi', turns: [{ turn: 1, mode: 'plain_chat', openloopsVersion: '0.27.0', request: { system: [h2] } }] }],
      snapshots: [{ hash: h2, kind: 'system', content: toolList2 }],
    })

    const diff = diffRuns(run1, run2)
    expect(diff.toolListChanged).toBe(true)
    expect(diff.tools.added).toEqual(['extra'])
    expect(base.schemaVersion).toBe(1)
  })

  it('creates deterministic lockfiles, checks per-loop drift, supports allowSubset, and rejects tampered snapshots', () => {
    const v1 = loadSampleBundle('sample-run.json')
    const v2 = loadSampleBundle('sample-run-v2.json')

    const lockA = createPromptLock(v1, { sourceLabel: 'examples\\sample-run.json' })
    const lockB = createPromptLock(v1, { sourceLabel: 'examples/sample-run.json' })
    expect(lockA.generatedAt).toBeUndefined()
    expect(lockA.sourceLabel).toBe('examples/sample-run.json')
    expect(lockA).toEqual(lockB)

    const parsed = parsePromptLock(JSON.stringify(lockA))
    expect(parsed.byLoop['incident-triage']?.toolNames).toContain('github__close_issue')

    const okCheck = checkPromptLock(v1, parsed)
    expect(okCheck.ok).toBe(true)
    expect(okCheck.reasons).toEqual([])

    const driftCheck = checkPromptLock(v2, parsed)
    expect(driftCheck.ok).toBe(false)
    expect(driftCheck.systemPromptChanged).toBe(true)
    expect(driftCheck.toolListChanged).toBe(true)
    expect(driftCheck.addedToolNames).toEqual(['github__post_comment'])
    expect(driftCheck.loopDrifts.length).toBeGreaterThan(0)

    // Subset check passes when a run exercises fewer hashes of an existing lockfile
    const subsetRun = structuredClone(v1)
    subsetRun.tasks[0]!.turns![0]!.request!.system = [subsetRun.tasks[0]!.turns![0]!.request!.system[0]!]
    subsetRun.tasks[0]!.turns = [subsetRun.tasks[0]!.turns![0]!]
    expect(checkPromptLock(subsetRun, parsed).ok).toBe(false)
    expect(checkPromptLock(subsetRun, parsed, { allowSubset: true }).ok).toBe(true)

    // Tampered snapshot content fails checkPromptLock even if hashes match
    const tampered = structuredClone(v1)
    tampered.snapshots[0]!.content = 'Tampered system prompt content!'
    const tamperCheck = checkPromptLock(tampered, parsed)
    expect(tamperCheck.ok).toBe(false)
    expect(tamperCheck.mismatchedSnapshotHashes).toEqual([tampered.snapshots[0]!.hash!])

    expect(() => parsePromptLock('{"lockVersion":2}')).toThrow(PromptLockError)
    expect(() => parsePromptLock('{"lockVersion":1,"systemHashes":[],"toolsHashes":[],"allHashes":[],"toolNames":[],"byLoop":{"x":{}}}')).toThrow(PromptLockError)
    expect(() => parsePromptLock('not-json')).toThrow(PromptLockError)

    // Loop named "__proto__" must not crash or pollute Object.prototype
    const protoBundle = loadSampleBundle('sample-run.json')
    protoBundle.tasks[0]!.loopName = '__proto__'
    const protoLock = createPromptLock(protoBundle)
    expect(Object.prototype.hasOwnProperty.call(protoLock.byLoop, '__proto__')).toBe(true)
    expect(checkPromptLock(protoBundle, protoLock).ok).toBe(true)
  })
})
