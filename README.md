# 🛡️ CI Bloat Guard

**Stop AI-generated test bloat, slow test regressions, and silent GitHub Actions bill spikes before they merge.**

AI coding agents accelerate pull request volume—but they also frequently introduce redundant tests, hardcoded `sleep()` calls, oversized snapshot fixtures, and unmocked HTTP calls that quietly bloat CI runtime and inflate monthly GitHub Actions compute bills.

**`ci-bloat-guard`** is a zero-config GitHub Action (`node24`) and local CLI that inspects every pull request across three dimensions and posts a single sticky summary comment:

1. **CI Cost & Duration Baseline Comparison** — Compares PR **total job compute**, **end-to-end wall-clock duration**, GitHub's per-job rounded-up billable minutes, and estimated compute cost against the rolling average of recent successful runs on your base branch (`main`).
2. **Slow Test Leaderboard** — Parses **JUnit XML** (pytest, Go `gotestsum`, Rust `nextest`, Maven, Gradle, Vitest/Jest JUnit) and **Jest / Vitest JSON** reports (with brace globs like `reports/*.{xml,json}`) to pinpoint the slowest tests and surface test failures immediately.
3. **AI Test Bloat Static Scanner** — Scans only newly added PR diff lines (plus exact Git blob sizes for fixtures/snapshots in `workflow_run` mode) to catch:
   - Hardcoded delays (`time.sleep`, `asyncio.sleep`, `Thread.sleep`, `page.waitForTimeout`, `cy.wait(<ms>)`, `setTimeout >= 500ms`)
   - Unmocked external HTTP calls in tests (`fetch`, `axios`, `requests`, `httpx`, `http.Get`)
   - Oversized snapshot / fixture files (`.snap`, `.json`, `.csv`, `.har`, etc.)
   - Copy-pasted / unparameterized duplicate test blocks
   - Disproportionate test-to-source line bloat ratios (excluding fixture/snapshot files from test line counts)
4. **Optional Budget Gates** — Fail CI when duration regression %, estimated run cost, or high-severity bloat findings exceed your configured limits.

---

## Example PR Comment

```markdown
## 🛡️ CI Bloat Guard — ⚠️ Bloat / Slowness Warnings

| Metric | Current PR | Delta / Context |
| :--- | :--- | :--- |
| **Total Job Compute** | `3m 15s` | +45s (+30%) vs `main` avg (2m 30s, n=5) |
| **Wall-Clock Duration** | `2m 05s` | +20s vs `main` avg (1m 45s) |
| **Billable Minutes** | `5 min` | +1 min vs avg (4 min) |
| **Est. Compute Cost** | `$0.0400` | +$0.0080 vs avg ($0.0320) |
| **Test Suite** | `142 tests` (11.40s) | 2 slow (>= 2.00s), 0 failed |
| **AI Test Bloat Scan** | `2 findings` (2 high) | 3 test file(s) changed, test/src ratio: 3.2x |
```

---

## Quick Start

### Option 1: Trailing Guard Job in `pull_request` (Recommended for Single-Workflow Repos)

Running `ci-bloat-guard` in a trailing `needs: [test]` job ensures the upstream test/build jobs are **completed** before computing CI duration, cost, and base-branch deltas (while automatically excluding the guard's own in-progress job):

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

permissions:
  contents: read
  actions: read
  pull-requests: write

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: npm ci
      - run: npm test -- --reporter=junit --outputFile=reports/junit.xml
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: junit-report
          path: reports/junit.xml

  ci-bloat-guard:
    if: always() && github.event_name == 'pull_request'
    needs: [test]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/download-artifact@v4
        continue-on-error: true
        with:
          name: junit-report
          path: reports

      - name: Run CI Bloat Guard
        uses: chrischarli/ci-bloat-guard@v0
        with:
          test-report-paths: 'reports/*.{xml,json}'
          slow-test-threshold-ms: '2000'
          max-bloat-findings: '0'
          fail-on-budget-exceeded: 'false'
```

> **Inline Note:** You can also add `uses: chrischarli/ci-bloat-guard@v0` inline at the end of a single job for slow-test reporting and AI bloat scanning. When no sibling jobs have completed yet, `ci-bloat-guard` cleanly skips partial CI baseline math instead of reporting skewed deltas.

### Option 2: Full-Workflow Tracking via `workflow_run` (Recommended for Multi-Job / Fork PRs)

When your CI has multiple parallel jobs (Linux + macOS + E2E) or receives pull requests from external forks, trigger `ci-bloat-guard` via `workflow_run`:

```yaml
name: CI Cost & Bloat Guard

on:
  workflow_run:
    workflows: ['CI']
    types: [completed]

permissions:
  contents: read
  actions: read
  pull-requests: write

jobs:
  guard:
    runs-on: ubuntu-latest
    steps:
      - name: Analyze CI Cost & PR Test Bloat
        uses: chrischarli/ci-bloat-guard@v0
        with:
          mode: workflow_run
          baseline-runs: '5'
          max-duration-increase-pct: '30'
          max-cost-usd: '1.00'
```

> **Note on Fork PRs:** For `pull_request` events from forks, GitHub provides a read-only `GITHUB_TOKEN`. `ci-bloat-guard` will gracefully skip the PR comment and still write the full report to the **GitHub Actions Job Summary**. In `workflow_run` mode, fixture/snapshot sizes are fetched via the GitHub Git Blobs API—no PR checkout required.

---

## Local CLI Usage

You can scan your local branch diff (including newly created **untracked** test and fixture files) and test reports before pushing.

Run directly from GitHub via `npx` (no npm registry publish required yet):

```bash
# Scan tracked diff + untracked files against origin/main
npx github:chrischarli/ci-bloat-guard --base origin/main

# Also parse local JUnit XML or Vitest/Jest JSON reports (supports brace globs)
npx github:chrischarli/ci-bloat-guard --base origin/main --reports "reports/*.{xml,json}" --slow-ms 1500

# Fail locally (exit code 1) if any high-severity test bloat findings exist
npx github:chrischarli/ci-bloat-guard --base origin/main --max-bloat-findings 0
```

Or run from a local clone:

```bash
git clone https://github.com/chrischarli/ci-bloat-guard.git
cd ci-bloat-guard && npm ci && npm run build
node dist/cli.js --base origin/main
```

---

## Inputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `github-token` | `${{ github.token }}` | Token with `actions: read` and `pull-requests: write`. |
| `mode` | `auto` | `auto`, `pull_request`, or `workflow_run`. |
| `workflow-name` | `''` | Optional display override for the analyzed workflow name. |
| `base-branch` | PR base branch | Branch used to calculate rolling baseline CI metrics. |
| `baseline-runs` | `5` | Number of recent successful base-branch runs to average (`0` disables baseline lookup). |
| `test-report-paths` | `''` | Comma or newline-separated paths/globs (including `{xml,json}` braces) to JUnit XML or Jest/Vitest JSON reports. |
| `slow-test-threshold-ms` | `2000` | Threshold in milliseconds to flag individual slow tests. |
| `top-slow-tests` | `10` | Maximum number of slowest tests listed in the report. |
| `enable-bloat-scan` | `true` | Enable static AI test bloat scanning on PR diff lines. |
| `max-fixture-kb` | `100` | Flag added/modified fixture or snapshot files larger than this size in KB. |
| `max-test-to-src-ratio` | `5` | Warn when added test lines exceed this multiple of added source lines. |
| `min-test-lines-for-ratio` | `150` | Minimum added test lines before checking test-to-source ratio. |
| `max-duration-increase-pct` | `0` | Budget gate: max allowed total job compute increase % over baseline (`0` disables). |
| `max-cost-usd` | `0` | Budget gate: max allowed estimated CI cost in USD (`0` disables). |
| `max-bloat-findings` | `-1` | Budget gate: max allowed high-severity bloat findings (`-1` disables). |
| `fail-on-budget-exceeded` | `false` | Fail the workflow step if any budget gate is violated. |
| `post-comment` | `true` | Post or update a sticky summary comment on the pull request. |
| `write-job-summary` | `true` | Write the Markdown report to the GitHub Actions Job Summary. |
| `runner-rates-json` | `''` | JSON object overriding per-minute USD rates by runner label. |

## Outputs

| Output | Description |
| :--- | :--- |
| `total-duration-sec` | Sum of analyzed completed job durations in seconds (total compute time). |
| `wall-clock-duration-sec` | End-to-end wall-clock span in seconds from earliest job start to latest job completion. |
| `billed-minutes` | Total GitHub Actions billable minutes (each job rounded up to whole minutes). |
| `estimated-cost-usd` | Estimated compute cost in USD. |
| `duration-delta-sec` | Total job compute delta in seconds vs base branch average. |
| `duration-delta-pct` | Percentage total job compute delta vs base branch average. |
| `cost-delta-usd` | Estimated cost delta in USD vs base branch average. |
| `slow-tests-count` | Count of tests exceeding `slow-test-threshold-ms`. |
| `bloat-findings-count` | Total static bloat & anti-pattern findings in the PR diff. |
| `budget-exceeded` | `"true"` or `"false"`. |

---

## Static Bloat Detection Rules

| Rule ID | Severity | What It Catches |
| :--- | :--- | :--- |
| `hardcoded-sleep` | High | `time.sleep()`, `asyncio.sleep()`, `Thread.sleep()`, `time.Sleep()`, `page.waitForTimeout()`, `cy.wait(<ms>)`, and `setTimeout(..., >=500ms)` added in test code (ignores string literals, comments, and `// ci-bloat-guard-ignore` lines). |
| `unmocked-network` | High | Direct external HTTP calls (`fetch`, `axios`, `requests`, `httpx`, `http.Get`) in test code (excludes `localhost`, `127.0.0.1`, `example.com`, string literals, mock stubs, and `// ci-bloat-guard-ignore` lines). |
| `oversized-fixture` | Medium / High | Added or updated test fixtures/snapshots (`.snap`, `.json`, `.csv`, `.har`, `.sql`, etc.) exceeding `max-fixture-kb` (checked via batched GitHub GraphQL `byteSize` in `workflow_run` mode and disk size locally). |
| `duplicate-test-block` | Medium / High | Copy-pasted / near-identical test blocks added in the same PR (after normalizing literals), suggesting table-driven / parameterized tests. |
| `test-to-source-ratio` | Low | PRs adding large amounts of test code relative to source code above `max-test-to-src-ratio` (excludes fixture/snapshot files). |

> **Suppressing intentional cases:** Add `// ci-bloat-guard-ignore` (or `# ci-bloat-guard-ignore` in Python) on the same line, or `// ci-bloat-guard-ignore-next-line` on the line above, to silence an intentional delay or HTTP call in a test.

---

## Runner Pricing Model

GitHub Actions bills each started job **rounded up to the nearest whole minute**. Default estimates use standard GitHub-hosted per-minute rates (`ubuntu-latest`: `$0.008`, `windows-latest`: `$0.016`, `macos-latest`: `$0.080`, `self-hosted`: `$0.000`). You can override any runner label (including self-hosted infrastructure cost) via `runner-rates-json`:

```yaml
with:
  runner-rates-json: '{"self-hosted": 0.004, "ubuntu-latest-8-cores": 0.032}'
```

---

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

Contributions are welcome! Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

[MIT](LICENSE)
