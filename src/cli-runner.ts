import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { parseBundle } from './bundle.js'
import { formatRunDiff, diffRuns } from './diff.js'
import { renderHtmlReport } from './html-report.js'
import { inspectRun } from './inspector.js'
import { renderMarkdownReport } from './markdown-report.js'
import { checkPromptLock, createPromptLock, parsePromptLock } from './prompt-lock.js'
import { stableStringify } from './utils.js'

declare const __BLACKBOX_VERSION__: string | undefined

export interface CliIO {
  cwd?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
  readFile?: (filePath: string) => string
  writeFile?: (filePath: string, content: string) => void
  fileExists?: (filePath: string) => boolean
  version?: string
}

export const EXIT_OK = 0
export const EXIT_ERROR_OR_DRIFT = 1
export const EXIT_INVALID_USAGE = 2

function resolveVersion(override?: string): string {
  if (override) return override
  if (typeof __BLACKBOX_VERSION__ === 'string' && __BLACKBOX_VERSION__) {
    return __BLACKBOX_VERSION__
  }
  return '0.1.0'
}

const GLOBAL_HELP = `openloops-blackbox - Flight recorder, replay reporter, and prompt diff CLI for openloops

Usage:
  openloops-blackbox <command> [options]

Commands:
  report <bundle.json>                     Render an HTML or Markdown replay report
  diff <before.json> <after.json>          Compare prompts, tools, cost, latency, and actions
  lock <bundle.json>                       Generate or verify an openloops.lock.json prompt lockfile

Global options:
  -h, --help                               Show help
  -v, --version                            Show version

Exit codes:
  0  Success (no drift)
  1  Validation/IO error or prompt drift detected
  2  Invalid CLI usage`

const REPORT_HELP = `Usage:
  openloops-blackbox report <bundle.json> [options]

Options:
  --format <html|md>    Output format (default: inferred from -o extension, else html)
  -o, --output <path>   Write report to file instead of stdout
  --title <text>        Custom report title
  --expand-all          Expand all turn details by default (HTML only)
  -h, --help            Show command help`

const DIFF_HELP = `Usage:
  openloops-blackbox diff <before.json> <after.json> [options]

Options:
  --format <text|md|json>       Output format (default: text)
  --fail-on-prompt-change       Exit with code 1 if system prompt or tool list changed
  -h, --help                    Show command help`

const LOCK_HELP = `Usage:
  openloops-blackbox lock <bundle.json> [options]

Options:
  --lockfile <path>   Path to lockfile (default: openloops.lock.json)
  --check             Verify bundle against existing lockfile instead of writing it
  --allow-subset      Allow runs that exercise a subset of locked loops/prompts
  --json              Emit JSON output
  -h, --help          Show command help`

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string | boolean>
}

class CliUsageError extends Error {}

function parseArgs(
  args: string[],
  spec: { valueFlags: Set<string>; boolFlags: Set<string>; aliases?: Record<string, string> },
): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!
    if (token === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }

    if (token.startsWith('--') || (token.startsWith('-') && token.length > 1)) {
      let key = token
      let inlineValue: string | undefined

      const eqIdx = token.indexOf('=')
      if (eqIdx !== -1 && token.startsWith('--')) {
        key = token.slice(0, eqIdx)
        inlineValue = token.slice(eqIdx + 1)
      }

      const canonical = spec.aliases?.[key] ?? key

      if (canonical === '--help') {
        flags.set('--help', true)
        continue
      }
      if (canonical === '--version') {
        flags.set('--version', true)
        continue
      }
      if (spec.boolFlags.has(canonical)) {
        if (inlineValue !== undefined) {
          throw new CliUsageError(`Flag ${canonical} does not accept a value`)
        }
        flags.set(canonical, true)
        continue
      }
      if (spec.valueFlags.has(canonical)) {
        let value = inlineValue
        if (value === undefined) {
          const next = args[i + 1]
          if (next === undefined || (next.startsWith('-') && next.length > 1)) {
            throw new CliUsageError(`Option ${canonical} requires a value`)
          }
          value = next
          i++
        }
        if (value.trim().length === 0) {
          throw new CliUsageError(`Option ${canonical} requires a non-empty value`)
        }
        flags.set(canonical, value)
        continue
      }

      throw new CliUsageError(`Unknown option: ${token}`)
    }

    positionals.push(token)
  }

  return { positionals, flags }
}

function defaultReadFile(filePath: string): string {
  return readFileSync(filePath, 'utf8')
}

function defaultWriteFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function lockCoreSignature(lock: {
  lockVersion: number
  systemHashes: string[]
  toolsHashes: string[]
  allHashes: string[]
  toolNames: string[]
  byLoop: Record<string, unknown>
}): string {
  return stableStringify({
    lockVersion: lock.lockVersion,
    systemHashes: lock.systemHashes,
    toolsHashes: lock.toolsHashes,
    allHashes: lock.allHashes,
    toolNames: lock.toolNames,
    byLoop: lock.byLoop,
  })
}

export async function runCli(argv: string[], io: CliIO = {}): Promise<number> {
  const cwd = io.cwd ?? process.cwd()
  const stdout = io.stdout ?? (text => process.stdout.write(`${text}\n`))
  const stderr = io.stderr ?? (text => process.stderr.write(`${text}\n`))
  const read = io.readFile ?? defaultReadFile
  const write = io.writeFile ?? defaultWriteFile
  const fileExists = io.fileExists ?? (io.readFile ? undefined : existsSync)
  const version = resolveVersion(io.version)

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    stdout(GLOBAL_HELP)
    return EXIT_OK
  }

  if (argv[0] === '--version' || argv[0] === '-v') {
    stdout(version)
    return EXIT_OK
  }

  const [command, ...rest] = argv
  if (!command || command.startsWith('-')) {
    stderr(`Unknown option or missing command: ${command ?? ''}`)
    stderr(GLOBAL_HELP)
    return EXIT_INVALID_USAGE
  }

  try {
    if (command === 'report') {
      const parsed = parseArgs(rest, {
        valueFlags: new Set(['--format', '--output', '--title']),
        boolFlags: new Set(['--expand-all']),
        aliases: { '-o': '--output', '-h': '--help', '-v': '--version' },
      })

      if (parsed.flags.get('--help')) {
        stdout(REPORT_HELP)
        return EXIT_OK
      }
      if (parsed.flags.get('--version')) {
        stdout(version)
        return EXIT_OK
      }

      if (parsed.positionals.length !== 1) {
        throw new CliUsageError('report requires exactly one <bundle.json> argument')
      }

      const bundlePath = resolve(cwd, parsed.positionals[0]!)
      const outArg = parsed.flags.get('--output') as string | undefined
      const rawFormat = parsed.flags.get('--format') as string | undefined
      const title = parsed.flags.get('--title') as string | undefined
      const expandAll = parsed.flags.get('--expand-all') === true

      let format: 'html' | 'md'
      if (rawFormat !== undefined) {
        if (rawFormat !== 'html' && rawFormat !== 'md') {
          throw new CliUsageError(`Invalid --format "${rawFormat}". Expected "html" or "md".`)
        }
        format = rawFormat
      } else if (outArg) {
        const ext = extname(outArg).toLowerCase()
        format = ext === '.md' || ext === '.markdown' ? 'md' : 'html'
      } else {
        format = 'html'
      }

      const bundle = parseBundle(read(bundlePath))
      const inspection = inspectRun(bundle)
      const rendered =
        format === 'md'
          ? renderMarkdownReport(inspection, { title })
          : renderHtmlReport(inspection, { title, expandAllTurns: expandAll })

      if (outArg) {
        const outPath = resolve(cwd, outArg)
        write(outPath, rendered)
        stdout(`Wrote ${format.toUpperCase()} report to ${outPath}`)
      } else {
        stdout(rendered)
      }
      return EXIT_OK
    }

    if (command === 'diff') {
      const parsed = parseArgs(rest, {
        valueFlags: new Set(['--format']),
        boolFlags: new Set(['--fail-on-prompt-change']),
        aliases: { '-h': '--help', '-v': '--version' },
      })

      if (parsed.flags.get('--help')) {
        stdout(DIFF_HELP)
        return EXIT_OK
      }
      if (parsed.flags.get('--version')) {
        stdout(version)
        return EXIT_OK
      }

      if (parsed.positionals.length !== 2) {
        throw new CliUsageError('diff requires <before.json> and <after.json> arguments')
      }

      const rawFormat = (parsed.flags.get('--format') as string | undefined) ?? 'text'
      if (rawFormat !== 'text' && rawFormat !== 'md' && rawFormat !== 'json') {
        throw new CliUsageError(`Invalid --format "${rawFormat}". Expected "text", "md", or "json".`)
      }

      const failOnPromptChange = parsed.flags.get('--fail-on-prompt-change') === true
      const before = parseBundle(read(resolve(cwd, parsed.positionals[0]!)))
      const after = parseBundle(read(resolve(cwd, parsed.positionals[1]!)))
      const diff = diffRuns(before, after)

      stdout(formatRunDiff(diff, rawFormat))
      return failOnPromptChange && diff.promptChanged ? EXIT_ERROR_OR_DRIFT : EXIT_OK
    }

    if (command === 'lock') {
      const parsed = parseArgs(rest, {
        valueFlags: new Set(['--lockfile']),
        boolFlags: new Set(['--check', '--allow-subset', '--json']),
        aliases: { '-h': '--help', '-v': '--version' },
      })

      if (parsed.flags.get('--help')) {
        stdout(LOCK_HELP)
        return EXIT_OK
      }
      if (parsed.flags.get('--version')) {
        stdout(version)
        return EXIT_OK
      }

      if (parsed.positionals.length !== 1) {
        throw new CliUsageError('lock requires exactly one <bundle.json> argument')
      }

      const bundleArg = parsed.positionals[0]!
      const bundlePath = resolve(cwd, bundleArg)
      const lockArg = (parsed.flags.get('--lockfile') as string | undefined) ?? 'openloops.lock.json'
      const lockPath = resolve(cwd, lockArg)
      const checkMode = parsed.flags.get('--check') === true
      const allowSubset = parsed.flags.get('--allow-subset') === true
      const jsonMode = parsed.flags.get('--json') === true

      const bundle = parseBundle(read(bundlePath))

      if (checkMode) {
        const lockfile = parsePromptLock(read(lockPath))
        const result = checkPromptLock(bundle, lockfile, { allowSubset })
        if (jsonMode) {
          stdout(JSON.stringify(result, null, 2))
        } else if (result.ok) {
          stdout(`Prompt lock check passed (${lockPath})`)
        } else {
          stderr(`Prompt lock drift detected against ${lockPath}:`)
          for (const reason of result.reasons) {
            stderr(`  - ${reason}`)
          }
        }
        return result.ok ? EXIT_OK : EXIT_ERROR_OR_DRIFT
      }

      const inspection = inspectRun(bundle)
      if (inspection.summary.mismatchedSnapshotHashes.length > 0) {
        stderr(
          `Refusing to write prompt lockfile: snapshot hash integrity mismatch (${inspection.summary.mismatchedSnapshotHashes.join(', ')})`,
        )
        return EXIT_ERROR_OR_DRIFT
      }

      const lockfile = createPromptLock(inspection, { sourceLabel: bundleArg })
      let alreadyUpToDate = false
      if (!fileExists || fileExists(lockPath)) {
        try {
          const existing = parsePromptLock(read(lockPath))
          alreadyUpToDate = lockCoreSignature(existing) === lockCoreSignature(lockfile)
        } catch {
          alreadyUpToDate = false
        }
      }

      if (!alreadyUpToDate) {
        write(lockPath, `${JSON.stringify(lockfile, null, 2)}\n`)
      }

      if (jsonMode) {
        stdout(JSON.stringify(lockfile, null, 2))
      } else if (alreadyUpToDate) {
        stdout(`Prompt lockfile already up to date (${lockPath})`)
      } else {
        stdout(
          `Wrote prompt lockfile to ${lockPath} (${lockfile.systemHashes.length} system, ${lockfile.toolsHashes.length} tools hashes)`,
        )
      }
      return EXIT_OK
    }

    stderr(`Unknown command: ${command}`)
    stderr(GLOBAL_HELP)
    return EXIT_INVALID_USAGE
  } catch (err) {
    if (err instanceof CliUsageError) {
      stderr(`Usage error: ${err.message}`)
      return EXIT_INVALID_USAGE
    }
    const msg = err instanceof Error ? err.message : String(err)
    stderr(`Error: ${msg}`)
    return EXIT_ERROR_OR_DRIFT
  }
}
