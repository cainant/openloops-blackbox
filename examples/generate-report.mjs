import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  diffRuns,
  inspectRun,
  parseBundle,
  renderDiffText,
  renderHtmlReport,
  renderMarkdownReport,
} from '../dist/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const baseline = parseBundle(readFileSync(resolve(__dirname, 'sample-run.json'), 'utf8'))
const candidate = parseBundle(readFileSync(resolve(__dirname, 'sample-run-v2.json'), 'utf8'))

const inspection = inspectRun(baseline)
const html = renderHtmlReport(inspection)
const markdown = renderMarkdownReport(inspection)
const diff = diffRuns(baseline, candidate)

const outDir = resolve(__dirname, 'output')
mkdirSync(outDir, { recursive: true })
writeFileSync(resolve(outDir, 'report.html'), html, 'utf8')
writeFileSync(resolve(outDir, 'report.md'), markdown, 'utf8')

console.log(`Generated ${resolve(outDir, 'report.html')} (${html.length} chars)`)
console.log(`Generated ${resolve(outDir, 'report.md')} (${markdown.length} chars)`)
console.log('\n--- Diff (sample-run -> sample-run-v2) ---')
console.log(renderDiffText(diff))
