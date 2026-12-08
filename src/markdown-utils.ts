import { escapeHtml } from './html-report.js'

export function collapseNewlines(value: unknown): string {
  if (value === undefined || value === null) return ''
  return String(value).replace(/\r?\n+/g, ' ').trim()
}

/**
 * Escapes Markdown punctuation and HTML characters so untrusted LLM or tool
 * text cannot inject HTML tags, tracking images, links, headings, or close
 * `<details>` wrappers in GitHub Flavored Markdown.
 */
export function mdText(value: unknown): string {
  const collapsed = collapseNewlines(value)
  if (!collapsed) return ''
  const mdEscaped = collapsed.replace(/([\\*_[\]#!|~])/g, '\\$1')
  return escapeHtml(mdEscaped)
}

export function mdCell(value: unknown): string {
  return mdText(value) || '—'
}

/**
 * Wraps an untrusted value in an inline code span using a backtick run longer
 * than any backtick sequence in the value. When `<` or `>` appears, falls back
 * to `<code>...</code>` with full `mdText` escaping so neither raw HTML nor
 * Markdown links/images can render inside inline HTML tags in GFM.
 */
export function mdCode(value: unknown, escapePipe = false): string {
  const collapsed = collapseNewlines(value) || '—'
  if (/[<>]/.test(collapsed)) {
    return `<code>${mdText(collapsed)}</code>`
  }
  const prepared = escapePipe ? collapsed.replace(/\|/g, '\\|') : collapsed
  const matches = prepared.match(/`+/g) ?? []
  const maxRun = matches.reduce((max, m) => Math.max(max, m.length), 0)
  const ticks = '`'.repeat(maxRun + 1)
  const needsPad = prepared.startsWith('`') || prepared.endsWith('`')
  return needsPad ? `${ticks} ${prepared} ${ticks}` : `${ticks}${prepared}${ticks}`
}

export function fenceCodeBlock(content: string, lang = 'text'): string {
  const matches = content.match(/`+/g) ?? []
  const maxRun = matches.reduce((max, m) => Math.max(max, m.length), 2)
  const fence = '`'.repeat(Math.max(3, maxRun + 1))
  return `${fence}${lang}\n${content}\n${fence}`
}
