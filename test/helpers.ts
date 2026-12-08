import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { BLACKBOX_SCHEMA_VERSION, BlackboxBundle, parseBundle, sha256SnapshotHash } from '../src/index.js'

export function loadSampleBundle(name: 'sample-run.json' | 'sample-run-v2.json' = 'sample-run.json'): BlackboxBundle {
  const filePath = resolve(process.cwd(), 'examples', name)
  return parseBundle(readFileSync(filePath, 'utf8'))
}

export function makeMinimalBundle(overrides: Partial<BlackboxBundle> = {}): BlackboxBundle {
  const sys = 'You are a concise assistant.'
  const tools = JSON.stringify([
    {
      name: 'ping',
      description: 'Health check tool',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'respond',
      description: 'Reply to user',
      parameters: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
    },
  ])
  const sysHash = sha256SnapshotHash('system', sys)
  const toolsHash = sha256SnapshotHash('tools', tools)

  return {
    schemaVersion: BLACKBOX_SCHEMA_VERSION,
    chat: {
      _id: '6754a2000000000000000001',
      title: 'Minimal health check',
      settings: { loopName: 'basic-loop' },
      messages: [{ role: 'user', content: 'Run ping and reply' }],
    },
    tasks: [
      {
        _id: '6754a2000000000000000011',
        chatId: '6754a2000000000000000001',
        status: 'completed',
        loopName: 'basic-loop',
        goal: 'Ping and reply',
        opening: 'Run ping and reply',
        turns: [
          {
            turn: 1,
            provider: 'openai',
            model: 'gpt-4.1',
            openloopsVersion: '0.27.0',
            costInUsd: 0.0012,
            durationMs: 450,
            reasoning: 'Call ping first.',
            request: { system: [sysHash], tools: toolsHash },
          },
        ],
      },
    ],
    actions: [
      {
        _id: '6754a2000000000000000101',
        taskId: '6754a2000000000000000011',
        turn: 1,
        stepId: '1_1',
        name: 'ping',
        status: 'completed',
        args: {},
        output: { ok: true },
      },
    ],
    traces: [
      {
        _id: '6754a2000000000000000201',
        taskId: '6754a2000000000000000011',
        node: 'agent:turn_1',
        kind: 'agent',
        iteration: 1,
        durationMs: 450,
      },
    ],
    llmCalls: [
      {
        _id: '6754a2000000000000000301',
        taskId: '6754a2000000000000000011',
        turn: 1,
        iteration: 1,
        status: 'completed',
        costInUsd: 0.0012,
        durationMs: 380,
        response: {
          provider: 'openai',
          model: 'gpt-4.1',
          stopReason: 'tool_use',
          usage: {
            input: 200,
            output: 40,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 240,
            cost: { total: 0.0012 },
          },
        },
      },
    ],
    snapshots: [
      { hash: sysHash, kind: 'system', content: sys },
      { hash: toolsHash, kind: 'tools', content: tools },
    ],
    ...overrides,
  }
}
