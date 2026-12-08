import { describe, expect, it, vi } from 'vitest'
import { ObjectId } from 'nanosaas/db'
import { saveRequestSnapshots, type LLMSnapshot, type LLMSnapshotProps } from 'openloops/llmcalls'
import {
  BLACKBOX_SCHEMA_VERSION,
  BlackboxBundleError,
  collectRunBundle,
  parseBundle,
  serializeBundle,
  sha256SnapshotHash,
  validateBundle,
} from '../src/index.js'
import { loadSampleBundle, makeMinimalBundle } from './helpers.js'

describe('bundle parsing, validation, and collection', () => {
  it('validates and parses the realistic sample bundle', () => {
    const bundle = loadSampleBundle()
    expect(bundle.schemaVersion).toBe(BLACKBOX_SCHEMA_VERSION)
    expect(bundle.tasks).toHaveLength(1)
    expect(bundle.actions).toHaveLength(4)
    expect(bundle.snapshots).toHaveLength(3)
    expect(validateBundle(bundle)).toEqual({ valid: true, issues: [] })
  })

  it('matches openloops saveRequestSnapshots SHA-256 hashes byte-for-byte', async () => {
    const saved: LLMSnapshotProps[] = []
    const messages = [
      { role: 'system' as const, content: 'System instruction A' },
      { role: 'user' as const, content: 'Hello' },
    ]
    const tools = [
      {
        name: 'ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {}, required: [] },
      },
    ]

    const refs = await saveRequestSnapshots(
      { messages, tools },
      {
        saveOnce: async (snapshot: LLMSnapshot) => {
          saved.push(snapshot.toJSON())
        },
      } as never,
    )

    expect(refs?.system[0]).toBe(sha256SnapshotHash('system', 'System instruction A'))
    expect(refs?.tools).toBe(sha256SnapshotHash('tools', JSON.stringify(tools)))
    expect(saved).toHaveLength(2)
  })

  it('rejects malformed JSON, non-string fields, bad dates, and corrupt tools snapshots', () => {
    expect(() => parseBundle('{not json')).toThrow(BlackboxBundleError)

    const toolsHash = sha256SnapshotHash('tools', '[null]')
    const bad = validateBundle({
      schemaVersion: 99,
      tasks: [{ status: 123, createdAt: 'not-a-date', turns: [{ turn: 1, request: { system: [], tools: toolsHash } }] }],
      actions: [{ name: 42, status: 99 }],
      traces: [{ node: 100, durationMs: -1 }],
      llmCalls: [{ status: false, costInUsd: Number.NaN }],
      snapshots: [
        { hash: toolsHash, content: '[null]' },
        { hash: 'bad-tools', kind: 'tools', content: '[1]' },
      ],
    })

    expect(bad.valid).toBe(false)
    expect(bad.issues.some(i => i.path === 'schemaVersion')).toBe(true)
    expect(bad.issues.some(i => i.path === 'tasks[0].status')).toBe(true)
    expect(bad.issues.some(i => i.path === 'tasks[0].createdAt')).toBe(true)
    expect(bad.issues.some(i => i.path === 'actions[0].name')).toBe(true)
    expect(bad.issues.some(i => i.path === 'traces[0].node')).toBe(true)
    expect(bad.issues.some(i => i.path === 'llmCalls[0].costInUsd')).toBe(true)
    expect(bad.issues.some(i => i.path === 'snapshots[0].content')).toBe(true)
    expect(bad.issues.some(i => i.path === 'snapshots[1].content')).toBe(true)
  })

  it('serializes Date, ObjectId, Set, Map, Buffer, and BigInt values cleanly', () => {
    const base = makeMinimalBundle()
    const oid = new ObjectId('6754a2000000000000000099')
    const now = new Date('2026-12-07T12:00:00.000Z')
    const withObjects = {
      ...base,
      chat: {
        ...base.chat,
        _id: oid,
        createdAt: now,
      },
      metadata: {
        tags: new Set(['a', 'b']),
        counts: new Map([['turns', 1]]),
        raw: Buffer.from('ok'),
        big: 42n,
      },
    }

    const json = serializeBundle(withObjects)
    const roundTripped = parseBundle(json)
    expect(roundTripped.chat?._id).toBe('6754a2000000000000000099')
    expect(roundTripped.chat?.createdAt).toBe('2026-12-07T12:00:00.000Z')
    expect(roundTripped.metadata?.tags).toEqual(['a', 'b'])
    expect(roundTripped.metadata?.counts).toEqual({ turns: 1 })
    expect(roundTripped.metadata?.raw).toBe('b2s=')
    expect(roundTripped.metadata?.big).toBe('42')
  })

  it('paginates across hasMore pages, sorts chronologically, and filters traces/llmCalls by taskIds', async () => {
    const sysHash = sha256SnapshotHash('system', 'sys prompt')
    const toolsHash = sha256SnapshotHash('tools', '[]')
    const chatId = new ObjectId('6754a3000000000000000001')
    const olderTaskId = new ObjectId('6754a3000000000000000010')
    const newerTaskId = new ObjectId('6754a3000000000000000020')

    const getSnapshotsByHashes = vi.fn(async (hashes: string[]) =>
      hashes.map(hash => ({
        hash,
        kind: (hash === toolsHash ? 'tools' : 'system') as 'system' | 'tools',
        content: hash === toolsHash ? '[]' : 'sys prompt',
      })),
    )

    const bundle = await collectRunBundle(
      {
        getChat: async id => ({ _id: chatId, title: `Chat ${id}`, settings: { loopName: 'ops' } }),
        // Simulate openloops newest-first default ordering across two pages
        listTasksByChat: async (_id, opts) => {
          if (opts?.page === 1) {
            return {
              items: [
                {
                  _id: newerTaskId,
                  chatId,
                  createdAt: '2026-12-07T12:10:00.000Z',
                  opening: 'Newer task',
                  turns: [{ turn: 1, request: { system: [sysHash], tools: toolsHash } }],
                },
              ],
              hasMore: true,
            }
          }
          return {
            items: [
              {
                _id: olderTaskId,
                chatId,
                createdAt: '2026-12-07T12:00:00.000Z',
                opening: 'Older excluded task',
                turns: [{ turn: 1, request: { system: ['unused-hash'] } }],
              },
            ],
            hasMore: false,
          }
        },
        listActionsByTask: async (id, opts) => {
          if (opts?.page === 1) {
            return {
              items: [
                { _id: new ObjectId('6754a3000000000000000101'), taskId: id, turn: 1, name: 'ping', status: 'completed' },
              ],
              hasMore: true,
            }
          }
          return {
            items: [
              { _id: new ObjectId('6754a3000000000000000102'), taskId: id, turn: 1, name: 'respond', status: 'completed' },
            ],
            hasMore: false,
          }
        },
        listTracesByChat: async () => [
          { _id: new ObjectId('6754a3000000000000000201'), taskId: newerTaskId, node: 'agent:turn_1', durationMs: 120 },
          { _id: new ObjectId('6754a3000000000000000202'), taskId: olderTaskId, node: 'excluded', durationMs: 999 },
        ],
        listLLMCallsByChat: async () => ({
          items: [
            { _id: new ObjectId('6754a3000000000000000301'), taskId: newerTaskId, turn: 1, costInUsd: 0.002 },
            { _id: new ObjectId('6754a3000000000000000302'), taskId: olderTaskId, turn: 1, costInUsd: 9.99 },
          ],
          hasMore: false,
        }),
        getSnapshotsByHashes,
      },
      {
        chatId: chatId.toHexString(),
        taskIds: [newerTaskId.toHexString()],
        metadata: { environment: 'ci' },
      },
    )

    expect(bundle.tasks).toHaveLength(1)
    expect(bundle.tasks[0]?._id).toBe(newerTaskId.toHexString())
    expect(bundle.actions).toHaveLength(2)
    expect(bundle.traces).toHaveLength(1)
    expect(bundle.llmCalls).toHaveLength(1)
    expect(getSnapshotsByHashes).toHaveBeenCalledWith([sysHash, toolsHash])
  })

  it('paginates plain-array sources and handles empty final pages without throwing', async () => {
    const allTasks = [
      { _id: '6754a3000000000000000011', createdAt: '2026-12-07T10:00:00.000Z', turns: [] },
      { _id: '6754a3000000000000000012', createdAt: '2026-12-07T10:01:00.000Z', turns: [] },
      { _id: '6754a3000000000000000013', createdAt: '2026-12-07T10:02:00.000Z', turns: [] },
    ]

    const paginatedArray = await collectRunBundle(
      {
        listTasksByChat: async (_id, opts) => {
          const start = ((opts?.page ?? 1) - 1) * (opts?.limit ?? 2)
          return allTasks.slice(start, start + (opts?.limit ?? 2))
        },
        listActionsByTask: async () => [],
      },
      { chatId: 'chat-arr', pageSize: 2 },
    )
    expect(paginatedArray.tasks).toHaveLength(3)

    // Empty page 2 with hasMore: false should finish cleanly, not throw
    const emptyFinalPage = await collectRunBundle(
      {
        listTasksByChat: async (_id, opts) =>
          opts?.page === 1
            ? { items: [allTasks[0]!], hasMore: true }
            : { items: [], hasMore: false },
        listActionsByTask: async () => [],
      },
      { chatId: 'chat-empty-end', pageSize: 1 },
    )
    expect(emptyFinalPage.tasks).toHaveLength(1)

    // Plain array source ignoring pagination while returning full pageSize throws
    await expect(
      collectRunBundle(
        {
          listTasksByChat: async () => allTasks.slice(0, 2),
          listActionsByTask: async () => [],
        },
        { chatId: 'chat-ignored-opts', pageSize: 2 },
      ),
    ).rejects.toThrow(BlackboxBundleError)
  })

  it('throws or records truncation when hasMore remains true without advancing', async () => {
    const stuckSources = {
      listTasksByChat: async () => ({
        items: [{ _id: '6754a3000000000000000011', turns: [] }],
        hasMore: true,
      }),
      listActionsByTask: async () => [],
    }

    await expect(collectRunBundle(stuckSources, { chatId: 'chat-1' })).rejects.toThrow(BlackboxBundleError)

    const recorded = await collectRunBundle(stuckSources, {
      chatId: 'chat-1',
      onTruncated: 'record',
    })
    expect(recorded.metadata?.truncated).toEqual(['tasks'])
  })

  it('throws BlackboxBundleError when collectRunBundle is called with blank chatId', async () => {
    await expect(
      collectRunBundle(
        { listTasksByChat: async () => [], listActionsByTask: async () => [] },
        { chatId: '   ' },
      ),
    ).rejects.toThrow(BlackboxBundleError)
  })
})
