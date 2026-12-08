import { describe, expect, it } from 'vitest'
import {
  diffRuns,
  escapeHtml,
  inspectRun,
  renderDiffMarkdown,
  renderHtmlReport,
  renderMarkdownReport,
  sha256SnapshotHash,
} from '../src/index.js'
import { loadSampleBundle, makeMinimalBundle } from './helpers.js'

describe('HTML and Markdown report renderers', () => {
  it('renders self-contained HTML with CSP meta, dark/light theme support, and zero scripts', () => {
    const inspection = inspectRun(loadSampleBundle())
    const html = renderHtmlReport(inspection)

    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"')
    expect(html).toContain('@media (prefers-color-scheme: dark)')
    expect(html).toContain('<details class="turn-details"')
    expect(html).toContain('github__get_issue')
    expect(html).toContain('github__close_issue')
    expect(html).not.toMatch(/<script\b/i)
    expect(html).not.toMatch(/https?:\/\//i)
  })

  it('escapes XSS payloads in every dynamic field of both HTML and Markdown outputs', () => {
    const payloads = [
      '<script>alert("xss")</script>',
      '"><img src=x onerror=alert(1)>',
      "' onmouseover='alert(1)",
      '</details><svg/onload=alert(1)>',
      '<iframe src="https://evil.example"></iframe>',
      'line1\n# Injected Heading\n[phish](https://evil.example) | pipe',
    ]

    const maliciousSystem = `Prompt with ${payloads[0]} and ${payloads[3]}`
    const maliciousTools = JSON.stringify([
      {
        name: `evil_tool_${payloads[1]}`,
        description: `Desc ${payloads[2]}`,
        parameters: { type: 'object', properties: { q: { type: 'string', description: payloads[0] } } },
      },
    ])
    const sysHash = sha256SnapshotHash('system', maliciousSystem)
    const toolsHash = sha256SnapshotHash('tools', maliciousTools)

    const bundle = makeMinimalBundle({
      metadata: {
        label: payloads[0],
        notes: payloads[1],
        openloopsVersion: `0.27.0${payloads[2]}`,
      },
      chat: {
        _id: '6754a4000000000000000001',
        title: `Chat ${payloads[0]} ${payloads[5]}`,
        settings: { loopName: `loop-${payloads[3]}` },
        messages: [{ role: 'user', content: `Message ${payloads[1]}`, source: 'user' }],
      },
      tasks: [
        {
          _id: '6754a4000000000000000011',
          status: 'failed',
          goal: `Goal ${payloads[1]} ${payloads[5]}`,
          loopName: `loop-${payloads[2]}`,
          opening: `Opening ${payloads[3]}`,
          summary: `Summary ${payloads[4]} ${payloads[5]}`,
          turns: [
            {
              turn: 1,
              provider: `prov-${payloads[2]}`,
              model: `model-${payloads[0]}`,
              mode: `mode-${payloads[4]}`,
              skill: `skill-${payloads[3]}`,
              activity: `Act ${payloads[3]} ${payloads[5]}`,
              reasoning: `Reason ${payloads[4]} ${payloads[5]}`,
              state: { note: payloads[1] },
              harness: { warn: payloads[3] },
              request: { system: [sysHash], tools: toolsHash },
            },
          ],
        },
      ],
      actions: [
        {
          _id: '6754a4000000000000000101',
          taskId: '6754a4000000000000000011',
          turn: 1,
          name: `act-${payloads[0]}`,
          requestedName: `req-${payloads[1]}`,
          status: 'failed',
          notice: `Notice ${payloads[3]}`,
          error: { message: `Error ${payloads[4]} ${payloads[5]}` },
          args: { input: payloads[1] },
          output: { html: payloads[2] },
          reasoning: payloads[3],
        },
      ],
      traces: [
        {
          _id: '6754a4000000000000000201',
          taskId: '6754a4000000000000000011',
          node: `node-${payloads[0]}`,
          reasoning: `Trace ${payloads[4]} ${payloads[5]}`,
          durationMs: 250,
        },
      ],
      llmCalls: [
        {
          _id: '6754a4000000000000000301',
          taskId: '6754a4000000000000000011',
          turn: 1,
          origin: `origin-${payloads[2]}`,
          status: 'failed',
          error: `LLM Error ${payloads[0]}`,
        },
      ],
      snapshots: [
        { hash: sysHash, kind: 'system', content: maliciousSystem },
        { hash: toolsHash, kind: 'tools', content: maliciousTools },
      ],
    })

    const inspection = inspectRun(bundle)
    const html = renderHtmlReport(inspection, { title: `Title ${payloads[0]}` })

    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<svg/onload')
    expect(html).not.toContain('<iframe')
    expect(html).not.toContain("onmouseover='alert(1)")
    expect(html).toContain(escapeHtml(payloads[0]))
    expect(html).toContain(escapeHtml(payloads[3]))

    // Markdown report must also neutralize all HTML and Markdown structure injections outside fences
    const md = renderMarkdownReport(inspection, {
      title: `Title ${payloads[0]} ${payloads[5]}`,
      includeMessages: false,
    })

    expect(md).not.toContain('<script>')
    expect(md).not.toContain('<img ')
    expect(md).not.toContain('<svg/')
    expect(md).not.toContain('<iframe')
    expect(md).not.toContain('\n# Injected Heading')
    const mdOutsideSummary = md.replace(/<summary>.*<\/summary>/g, '')
    expect(mdOutsideSummary).not.toContain('[phish](https://evil.example)')
    // Exactly one closing </details> per turn (never injected early)
    expect(md.match(/<\/details>/g)?.length).toBe(1)
  })

  it('renders clean Markdown with safe pipe escaping, backtick spans, clean <summary>, and dynamic code fences', () => {
    const bundle = makeMinimalBundle()
    const embeddedFences = 'Here is ```js\nconsole.log("hi")\n``` inside a prompt'
    const sysHash = sha256SnapshotHash('system', embeddedFences)
    bundle.tasks[0]!.turns![0]!.request = { system: [sysHash] }
    bundle.tasks[0]!.turns![0]!.activity = 'fix_bug_with_underscore'
    bundle.snapshots = [{ hash: sysHash, kind: 'system', content: embeddedFences }]
    bundle.actions[0]!.name = 'tool`with`ticks|pipe'
    bundle.actions[0]!.error = { message: 'bad | pipe\nnewline' }

    const md = renderMarkdownReport(inspectRun(bundle))

    expect(md).toContain('# Minimal health check')
    expect(md).toContain('````text')
    expect(md).toContain('bad \\| pipe newline')
    expect(md).toContain('``tool`with`ticks\\|pipe``')
    // <summary> must not contain Markdown escape backslashes for underscores
    expect(md).toContain('Turn 1 — fix_bug_with_underscore')
    expect(md).not.toContain('fix\\_bug\\_with\\_underscore')
  })

  it('escapes Markdown links, images, and raw HTML inside diff Markdown and <code> fallbacks', () => {
    const bundle = makeMinimalBundle()
    bundle.actions[0]!.name = '<x> ![t](https://evil.example/a.png) [c](https://evil.example)'
    const md = renderMarkdownReport(inspectRun(bundle), { includeMessages: false })
    expect(md).toContain('<code>&lt;x&gt; \\!\\[t\\](https://evil.example/a.png) \\[c\\](https://evil.example)</code>')
    expect(md).not.toContain('![t](https://evil.example')
    expect(md).not.toContain('[c](https://evil.example')

    const toolsBefore = JSON.stringify([
      { name: 'safe_tool', description: 'ok', parameters: { type: 'object', properties: {} } },
    ])
    const toolsAfter = JSON.stringify([
      { name: 'safe_tool', description: 'ok', parameters: { type: 'object', properties: {} } },
      {
        name: 'x` ![t](https://evil.example/p.png) <img src=x> `y',
        description: 'evil',
        parameters: { type: 'object', properties: {} },
      },
    ])
    const hb = sha256SnapshotHash('tools', toolsBefore)
    const ha = sha256SnapshotHash('tools', toolsAfter)
    const before = makeMinimalBundle({
      tasks: [{ _id: '6754a2000000000000000011', status: 'completed', opening: 'a', turns: [{ turn: 1, openloopsVersion: '0.27.0', request: { system: [], tools: hb } }] }],
      snapshots: [{ hash: hb, kind: 'tools', content: toolsBefore }],
    })
    const after = makeMinimalBundle({
      tasks: [{ _id: '6754a2000000000000000011', status: '<img src=x>' as never, opening: 'a', turns: [{ turn: 1, openloopsVersion: '0.27.0', request: { system: [], tools: ha } }] }],
      snapshots: [{ hash: ha, kind: 'tools', content: toolsAfter }],
    })

    const diffMd = renderDiffMarkdown(diffRuns(before, after))
    expect(diffMd).not.toContain('<img src=x>')
    expect(diffMd).not.toContain('![t](https://evil.example/p.png)')
    expect(diffMd).toContain('&lt;img src=x&gt;')
  })
})
