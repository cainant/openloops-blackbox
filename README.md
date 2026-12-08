# openloops-blackbox

[![CI](https://github.com/cainant/openloops-blackbox/actions/workflows/ci.yml/badge.svg)](https://github.com/c101639/openloops-blackbox/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/openloops-blackbox)](https://www.npmjs.com/package/openloops-blackbox)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

Flight recorder, self-contained HTML/Markdown replay, and prompt/run diff toolkit built directly on top of **`openloops@0.27.0`** observability primitives.

> Built for CI/CD publishing to npm with **npm Provenance** (`id-token: write` + `npm publish --provenance --access public`) via GitHub Actions.

---

## Why `openloops-blackbox`?

`openloops@0.27.0` records turn-by-turn agent telemetry across four subsystems:

- **Tasks & Actions (`openloops/tasks`)**: `TurnRecord` metadata, `request` SHA-256 snapshot pointers, `harness` notices, action approvals, external MCP `notice` warnings, and deterministic `rebuildLLMInput` + `snapshotHashesOf`.
- **LLM Snapshots & Calls (`openloops/llmcalls`)**: deduplicated `LLMSnapshotProps` (`system` prompts and `tools` definitions) and per-attempt `LLMCallProps` (provider/model, usage tokens, USD cost, duration, failures).
- **Traces (`openloops/traces`)**: `AgentTraceEntryProps` (`skill`, `node`, `agent`, `guard`, `durationMs`).
- **Chats (`openloops/chats`)**: `ChatProps` and `ChatMessageProps`.

**`openloops-blackbox`** captures a portable, database-agnostic JSON bundle (`schemaVersion: 1`) from any `openloops` run so teams can:

1. **Replay exact LLM inputs offline** using `rebuildLLMInput` from `openloops/tasks`, extracting declared tools across all `openloops` delivery modes (`plain_chat`, `function_calling`, `function_calling_split`, `legacy_tools_off`) and surfacing missing snapshots, missing `LLMInputPart`s, and SHA-256 snapshot integrity mismatches.
2. **Generate zero-dependency HTML & Markdown incident reports** with dark/light theme support, collapsible turn timelines, approval/destructive badges, and strict escaping.
3. **Catch silent prompt & tool drift in CI** using `snapshotHashesOf`, `diffRuns`, and deterministic `openloops.lock.json` lockfiles.

---

## Installation

```bash
npm install openloops-blackbox
```

`openloops-blackbox` declares `openloops@^0.27.0` and `nanosaas@^0.15.0` as `peerDependencies` and ships zero extra runtime dependencies. Requires Node.js `>=22.0.0`.

---

## Quickstart (Library)

### 1. Collect a run bundle (MongoDB-agnostic & paginated)

`collectRunBundle` automatically paginates through `{ items, hasMore }` sources (preventing silent truncation on `openloops`'s default page sizes of 10/100) and sorts tasks chronologically. Plain-array sources returning `>= pageSize` items must honour `{ page, limit }` pagination (or pass `onTruncated: 'record'`). Note that `openloops` use-cases filter by `ownerId = actor.userId`, so pass the chat owner's `Actor`:

```ts
import { writeFile } from 'node:fs/promises'
import { collectRunBundle, serializeBundle } from 'openloops-blackbox'
import { getChatById } from 'openloops/chats'
import { listAgentTasksByChat, listAgentActionsByTask } from 'openloops/tasks'
import { listAgentTracesByChat } from 'openloops/traces'
import { LLMCallRepository, LLMSnapshotRepository } from 'openloops/llmcalls'
import { Actor } from 'nanosaas/common'
import { ObjectId, Scope } from 'nanosaas/db'

const chatId = '6754a1000000000000000001'
const ownerUserId = '6754a1000000000000000099'
const actor = Actor.fromClaims({ userId: ownerUserId })

const llmCallRepo = new LLMCallRepository()
const snapshotRepo = new LLMSnapshotRepository()

const bundle = await collectRunBundle(
  {
    getChat: id => getChatById({ id, actor }),
    listTasksByChat: (id, options) => listAgentTasksByChat({ chatId: id, options, actor }),
    listActionsByTask: (taskId, options) => listAgentActionsByTask({ taskId, options, actor }),
    listTracesByChat: (id, options) => listAgentTracesByChat({ chatId: id, options, actor }),
    listLLMCallsByChat: (id, options) =>
      llmCallRepo.findByProps({ sessionId: new ObjectId(id) }, Scope.canView(actor), options),
    getSnapshotsByHashes: hashes =>
      snapshotRepo._.findAll({
        scope: Scope.system('Replay snapshots'),
        where: { hash: { $in: hashes } as never },
      }),
  },
  {
    chatId,
    metadata: { destructiveTools: ['github__close_issue'] },
  },
)

await writeFile('run-bundle.json', serializeBundle(bundle), 'utf8')
```

### 2. Inspect a bundle and render HTML / Markdown reports

```ts
import { readFileSync, writeFileSync } from 'node:fs'
import {
  inspectRun,
  parseBundle,
  renderHtmlReport,
  renderMarkdownReport,
} from 'openloops-blackbox'

const bundle = parseBundle(readFileSync('examples/sample-run.json', 'utf8'))
const inspection = inspectRun(bundle, {
  destructiveToolNames: ['github__close_issue'],
})

console.log(inspection.summary)
// { taskCount: 1, turnCount: 3, costInUsd: 0.01307, finalStatus: 'completed', ... }

writeFileSync('report.html', renderHtmlReport(inspection), 'utf8')
writeFileSync('report.md', renderMarkdownReport(inspection), 'utf8')
```

### 3. Diff two runs & enforce prompt lockfiles

```ts
import {
  checkPromptLock,
  createPromptLock,
  diffRuns,
  renderDiffText,
} from 'openloops-blackbox'

const diff = diffRuns(baselineBundle, candidateBundle)
console.log(renderDiffText(diff))

if (diff.promptChanged) {
  console.log('Added tools:', diff.tools.added)
  console.log('Modified tools:', diff.tools.changed)
}

const lock = createPromptLock(baselineBundle)
const check = checkPromptLock(candidateBundle, lock)
if (!check.ok) {
  console.error('Prompt drift detected:', check.reasons)
}
```

---

## CLI Usage

```bash
# Render self-contained HTML report (inferred from -o extension)
npx openloops-blackbox report examples/sample-run.json -o report.html

# Render Markdown report to stdout (great for $GITHUB_STEP_SUMMARY or PR comments)
npx openloops-blackbox report examples/sample-run.json --format md

# Compare two runs and fail CI if system prompt or tool list drifted
npx openloops-blackbox diff examples/sample-run.json examples/sample-run-v2.json --fail-on-prompt-change

# Compare as Markdown or JSON
npx openloops-blackbox diff before.json after.json --format md
npx openloops-blackbox diff before.json after.json --format json

# Generate and verify a prompt lockfile
npx openloops-blackbox lock examples/sample-run.json --lockfile openloops.lock.json
npx openloops-blackbox lock examples/sample-run-v2.json --lockfile openloops.lock.json --check
npx openloops-blackbox lock subset-run.json --lockfile openloops.lock.json --check --allow-subset
```

### CLI Exit Codes

| Code | Meaning |
| --- | --- |
| `0` | Success (no prompt drift) |
| `1` | Bundle/lock validation error, file I/O error, or prompt drift detected (`--fail-on-prompt-change` / `lock --check`) |
| `2` | Invalid CLI usage (unknown command, unknown flag, missing arguments, invalid `--format`) |

---

## Sample Output

### Markdown Report Excerpt

```markdown
# Triage and resolve billing webhook regression (#412)

| Metric | Value |
| --- | --- |
| Final Status | `completed` |
| Tasks / Turns | 1 / 3 |
| Actions (ok / failed / destructive) | 4 (3 / 1 / 2) |
| LLM Calls (failed) | 4 (1) |
| Cost (USD) | $0.0131 (llmCalls) |
| Tokens (in / out / total) | 5540 / 555 / 9195 |
| Total Duration | 6.67s |
| Missing Input Parts | `none` |
```

### Prompt & Run Diff Output

```text
Prompt Drift: CHANGED (system=changed, tools=changed)
Status: completed -> completed
Cost: $0.0131 -> $0.0145 (+$0.001430, +10.94%)
Tokens: 9195 -> 9435 (+240, +2.61%)
Duration: 6.67s -> 7.40s (+730ms, +10.94%)
Turns: 3 -> 3 (0)
Actions: 4 -> 4 (failed: 1 -> 1)
Tools added: github__post_comment
Tools modified: github__get_issue
System hashes added: 8b098b35a5aa7e218267c13e4920767aaad4f31043d333985b5c764ec6c76da6
System hashes removed: 0e07ac55688b83f312d2ad5bcecebac16976337cf4dd439daaae392e00974640
```

---

## Architecture

- **`src/bundle.ts`**: `validateBundle`, `parseBundle`, `serializeBundle`, and paginated `collectRunBundle`. Uses `snapshotHashesOf` from `openloops/tasks` to fetch deduplicated `LLMSnapshotProps` without bundling database drivers.
- **`src/inspector.ts`**: `inspectRun` sorts tasks chronologically, partitions actions/traces/calls per task, calls `rebuildLLMInput` from `openloops/tasks` per turn, parses both `tools` snapshots and `{"tool_list":[...]}` system snapshots (`plain_chat` / `function_calling`), verifies SHA-256 snapshot integrity, aggregates cost per task (`llmCalls` / `turns` / `mixed`), and surfaces structured diagnostics. Note: `openloops` records `approved: true` via `approvePending()` and cancels the task when confirmation is declined, so `inspectRun` reports pending/skipped destructive or MCP-gated actions on a cancelled task as `declined` (which can also match tasks cancelled for other reasons).
- **`src/html-report.ts` & `src/markdown-report.ts`**: Pure renderers generating self-contained HTML (with CSP meta tag) and GFM reports.
- **`src/diff.ts` & `src/prompt-lock.ts`**: Prompt, tool schema, cost, latency, and action delta engine plus per-loop `openloops.lock.json` verification.
- **`src/cli-runner.ts` & `src/cli.ts`**: Cross-platform Node 22+ CLI binary (`openloops-blackbox`).

---

## Security Guarantees

- **Zero runtime JavaScript in HTML reports**: Interactive turn panels use native HTML5 `<details>` / `<summary>` elements with zero `<script>` tags, zero external assets, and `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'" />`.
- **Strict HTML & Markdown escaping**: Every dynamic field in both HTML and Markdown reports (titles, chat messages, prompts, tool names/schemas, action args/outputs/errors/notices, traces, diagnostics) is escaped against HTML injection (`<script>`, `<img>`, `<iframe>`, `</details>`) and Markdown structure breakouts.
- **Snapshot tamper detection**: `inspectRun` verifies every snapshot's content against its `sha256("<kind>:<content>")` hash and `checkPromptLock` automatically rejects tampered bundles.

---

## Development & Publishing (Provenance)

```bash
npm install
npm run typecheck
npm test
npm run build
node examples/generate-report.mjs
npm pack --dry-run
```

`.github/workflows/publish.yml` publishes via `npm publish --provenance --access public` with `permissions: { contents: read, id-token: write }` on `v*` tag pushes. Note that npm Trusted Publishing (OIDC) is configured per package in npmjs.com settings once the package exists on the registry.

## License

[Apache-2.0](LICENSE) © 2026 Cainan Travizanutto
