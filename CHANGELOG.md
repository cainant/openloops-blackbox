# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-07

### Added

- Versioned `BlackboxBundle` schema (`schemaVersion: 1`) with `parseBundle`, `validateBundle`, `serializeBundle`, and database-agnostic `collectRunBundle`.
- `inspectRun` powered by `rebuildLLMInput`, `snapshotHashesOf`, and `LLMInputPart` from `openloops/tasks` (`openloops@0.27.0`), producing turn-by-turn reconstructed prompts, declared tools, missing parts, destructive/approval state, external tool notices, traces, and cost/token/latency summaries.
- Self-contained, dark/light-aware `renderHtmlReport` (zero external assets, zero inline JS, strict HTML escaping) and GFM `renderMarkdownReport`.
- `diffRuns`, `renderDiffText`, `renderDiffMarkdown`, `formatRunDiff`, `createPromptLock`, `parsePromptLock`, and `checkPromptLock` for detecting silent prompt and tool schema drift.
- Cross-platform CLI (`openloops-blackbox`) supporting `report`, `diff`, and `lock` subcommands with semantic exit codes (`0`, `1`, `2`).
- Dual ESM + CJS + TypeScript declaration build via `tsup`, realistic multi-turn example fixtures, comprehensive Vitest suite, CI workflow (Node 22 & 24), and npm Provenance publish workflow.
