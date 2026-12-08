import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXIT_ERROR_OR_DRIFT, EXIT_INVALID_USAGE, EXIT_OK, runCli } from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'openloops-blackbox-cli-'))
  tempDirs.push(dir)
  return dir
}

function captureCli(cwd = process.cwd()) {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      cwd,
      version: '0.1.0',
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('CLI runner', () => {
  const sampleV1 = resolve(process.cwd(), 'examples/sample-run.json')
  const sampleV2 = resolve(process.cwd(), 'examples/sample-run-v2.json')

  it('prints help and version with exit code 0', async () => {
    const h = captureCli()
    expect(await runCli(['--help'], h.io)).toBe(EXIT_OK)
    expect(h.out.join('\n')).toContain('openloops-blackbox')

    const v = captureCli()
    expect(await runCli(['--version'], v.io)).toBe(EXIT_OK)
    expect(v.out).toEqual(['0.1.0'])

    const sub = captureCli()
    expect(await runCli(['diff', '--help'], sub.io)).toBe(EXIT_OK)
    expect(sub.out.join('\n')).toContain('--fail-on-prompt-change')
  })

  it('returns exit code 2 for invalid commands, unknown flags, empty option values, or missing arguments', async () => {
    const unknownCmd = captureCli()
    expect(await runCli(['bogus'], unknownCmd.io)).toBe(EXIT_INVALID_USAGE)

    const unknownFlag = captureCli()
    expect(await runCli(['report', sampleV1, '--bogus'], unknownFlag.io)).toBe(EXIT_INVALID_USAGE)

    const emptyOutShort = captureCli()
    expect(await runCli(['report', sampleV1, '-o', ''], emptyOutShort.io)).toBe(EXIT_INVALID_USAGE)

    const emptyOutInline = captureCli()
    expect(await runCli(['report', sampleV1, '--output='], emptyOutInline.io)).toBe(EXIT_INVALID_USAGE)

    const badFormat = captureCli()
    expect(await runCli(['diff', sampleV1, sampleV2, '--format', 'xml'], badFormat.io)).toBe(
      EXIT_INVALID_USAGE,
    )

    const missingArg = captureCli()
    expect(await runCli(['report'], missingArg.io)).toBe(EXIT_INVALID_USAGE)
  })

  it('returns exit code 1 when bundle file is missing', async () => {
    const missing = captureCli()
    expect(await runCli(['report', 'does-not-exist.json'], missing.io)).toBe(EXIT_ERROR_OR_DRIFT)
    expect(missing.err.join('\n')).toContain('Error:')
  })

  it('generates HTML and Markdown reports with --flag=value and .markdown extension inference', async () => {
    const dir = makeTempDir()
    const htmlOut = join(dir, 'nested/report.html')
    const mdOut = join(dir, 'nested/report.markdown')

    const c1 = captureCli(dir)
    expect(await runCli(['report', sampleV1, `--output=${htmlOut}`], c1.io)).toBe(EXIT_OK)
    expect(readFileSync(htmlOut, 'utf8')).toContain('<!DOCTYPE html>')

    const c2 = captureCli(dir)
    expect(await runCli(['report', sampleV1, '-o', mdOut], c2.io)).toBe(EXIT_OK)
    expect(readFileSync(mdOut, 'utf8')).toContain('| Final Status | `completed` |')

    const c3 = captureCli(dir)
    expect(await runCli(['report', sampleV1, '--format=md'], c3.io)).toBe(EXIT_OK)
    expect(c3.out.join('\n')).toContain('## Diagnostics')
  })

  it('runs diff and enforces --fail-on-prompt-change', async () => {
    const same = captureCli()
    expect(
      await runCli(['diff', sampleV1, sampleV1, '--fail-on-prompt-change'], same.io),
    ).toBe(EXIT_OK)
    expect(same.out.join('\n')).toContain('Prompt Drift: UNCHANGED')

    const drifted = captureCli()
    expect(
      await runCli(
        ['diff', sampleV1, sampleV2, '--format=json', '--fail-on-prompt-change'],
        drifted.io,
      ),
    ).toBe(EXIT_ERROR_OR_DRIFT)
    expect(JSON.parse(drifted.out.join('\n')).promptChanged).toBe(true)
  })

  it('creates lockfile idempotently, checks drift, supports --allow-subset, and outputs JSON', async () => {
    const dir = makeTempDir()
    const lockPath = join(dir, 'openloops.lock.json')

    const create = captureCli(dir)
    expect(await runCli(['lock', sampleV1, `--lockfile=${lockPath}`], create.io)).toBe(EXIT_OK)
    expect(existsSync(lockPath)).toBe(true)

    const unchanged = captureCli(dir)
    expect(await runCli(['lock', sampleV1, '--lockfile', lockPath], unchanged.io)).toBe(EXIT_OK)
    expect(unchanged.out[0]).toContain('already up to date')

    const checkOk = captureCli(dir)
    expect(await runCli(['lock', sampleV1, '--lockfile', lockPath, '--check'], checkOk.io)).toBe(
      EXIT_OK,
    )

    const subsetBundle = JSON.parse(readFileSync(sampleV1, 'utf8'))
    subsetBundle.tasks[0].turns[0].request.system = [subsetBundle.tasks[0].turns[0].request.system[0]]
    subsetBundle.tasks[0].turns = [subsetBundle.tasks[0].turns[0]]
    const subsetPath = join(dir, 'subset.json')
    writeFileSync(subsetPath, JSON.stringify(subsetBundle), 'utf8')

    const subsetFail = captureCli(dir)
    expect(await runCli(['lock', subsetPath, '--lockfile', lockPath, '--check'], subsetFail.io)).toBe(
      EXIT_ERROR_OR_DRIFT,
    )

    const subsetPass = captureCli(dir)
    expect(
      await runCli(['lock', subsetPath, '--lockfile', lockPath, '--check', '--allow-subset'], subsetPass.io),
    ).toBe(EXIT_OK)

    const checkDrift = captureCli(dir)
    expect(
      await runCli(['lock', sampleV2, '--lockfile', lockPath, '--check', '--json'], checkDrift.io),
    ).toBe(EXIT_ERROR_OR_DRIFT)
    const driftJson = JSON.parse(checkDrift.out.join('\n'))
    expect(driftJson.ok).toBe(false)
    expect(driftJson.addedToolNames).toEqual(['github__post_comment'])

    // lock (create mode) refuses to write lockfile when snapshot hashes are tampered
    const tamperedBundle = JSON.parse(readFileSync(sampleV1, 'utf8'))
    tamperedBundle.snapshots[0].content = 'Tampered system prompt'
    const tamperedPath = join(dir, 'tampered.json')
    const tamperedLockPath = join(dir, 'tampered.lock.json')
    writeFileSync(tamperedPath, JSON.stringify(tamperedBundle), 'utf8')
    const refused = captureCli(dir)
    expect(await runCli(['lock', tamperedPath, '--lockfile', tamperedLockPath], refused.io)).toBe(
      EXIT_ERROR_OR_DRIFT,
    )
    expect(refused.err.join('\n')).toContain('snapshot hash integrity mismatch')
    expect(existsSync(tamperedLockPath)).toBe(false)
  })
})
