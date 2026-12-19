import { describe, expect, it } from 'vitest';
import {
  extractAddedLinesFromPatch,
  parseRawUnifiedDiff,
  scanPullRequestDiff,
} from '../src/bloatScanner';
import { PullRequestDiffFile } from '../src/types';

describe('bloatScanner', () => {
  it('extracts accurate line numbers and preserves added lines starting with ++', () => {
    const patch = `--- a/tests/counter.test.ts
+++ b/tests/counter.test.ts
@@ -10,2 +10,5 @@
 const a = 1;
+++i;
+const b = 2;
+time.sleep(5)
 const c = 3;`;

    const added = extractAddedLinesFromPatch(patch);
    expect(added).toEqual([
      { lineNumber: 11, content: '++i;' },
      { lineNumber: 12, content: 'const b = 2;' },
      { lineNumber: 13, content: 'time.sleep(5)' },
    ]);
  });

  it('flags hardcoded sleeps and unmocked external HTTP calls in test files while ignoring localhost', () => {
    const files: PullRequestDiffFile[] = [
      {
        filename: 'tests/payment.test.ts',
        status: 'modified',
        additions: 6,
        deletions: 0,
        patch: `@@ -1,0 +1,6 @@
+await page.waitForTimeout(3000);
+await fetch("https://api.stripe.com/v1/charges");
+await fetch("http://localhost:3000/health");
+// time.sleep(10) in comment should be ignored
+nock("https://api.stripe.com").get("/v1/charges").reply(200);
+setTimeout(() => {}, 100);`,
      },
    ];

    const result = scanPullRequestDiff(files, {
      maxFixtureKb: 100,
      maxTestToSrcRatio: 5,
      minTestLinesForRatio: 150,
    });

    const ruleIds = result.findings.map((f) => f.ruleId);
    expect(ruleIds).toContain('hardcoded-sleep');
    expect(ruleIds).toContain('unmocked-network');
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0].line).toBe(1);
    expect(result.findings[1].line).toBe(2);
  });

  it('excludes fixture/snapshot lines from addedTestLines while flagging oversized fixtures and duplicate test blocks', () => {
    const files: PullRequestDiffFile[] = [
      {
        filename: 'src/math.ts',
        status: 'modified',
        additions: 10,
        deletions: 0,
      },
      {
        filename: 'tests/__snapshots__/dashboard.snap',
        status: 'added',
        additions: 500,
        deletions: 0,
        sizeBytes: 180 * 1024, // 180 KB > 100 KB
      },
      {
        filename: 'tests/fixtures/payload.json',
        status: 'added',
        additions: 300,
        deletions: 0,
        sizeBytes: 20 * 1024, // small fixture, should NOT inflate test line count
      },
      {
        filename: 'tests/math.test.ts',
        status: 'added',
        additions: 180,
        deletions: 0,
        patch: `@@ -0,0 +1,14 @@
+it("adds positive numbers case 1", () => {
+  const input = { a: 1, b: 2 };
+  const service = createMathService({ precision: 2 });
+  const output = service.add(input.a, input.b);
+  expect(output).toBe(3);
+});
+it("adds positive numbers case 2", () => {
+  const input = { a: 10, b: 20 };
+  const service = createMathService({ precision: 2 });
+  const output = service.add(input.a, input.b);
+  expect(output).toBe(30);
+});`,
      },
    ];

    const result = scanPullRequestDiff(files, {
      maxFixtureKb: 100,
      maxTestToSrcRatio: 5,
      minTestLinesForRatio: 150,
    });

    // Fixture/snapshot files must NOT inflate testFilesChanged or addedTestLines
    expect(result.testFilesChanged).toBe(1);
    expect(result.addedTestLines).toBe(180);

    const ruleIds = new Set(result.findings.map((f) => f.ruleId));
    expect(ruleIds.has('oversized-fixture')).toBe(true);
    expect(ruleIds.has('duplicate-test-block')).toBe(true);
    expect(ruleIds.has('test-to-source-ratio')).toBe(true);
  });

  it('parses raw git unified diffs including ++i lines for local CLI scanning', () => {
    const raw = `diff --git a/tests/test_worker.py b/tests/test_worker.py
new file mode 100644
index 0000000..1234567
--- /dev/null
+++ b/tests/test_worker.py
@@ -0,0 +1,4 @@
+import time
+++counter
+def test_retry():
+    time.sleep(2)
`;
    const parsed = parseRawUnifiedDiff(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].filename).toBe('tests/test_worker.py');
    expect(parsed[0].additions).toBe(4);

    const scan = scanPullRequestDiff(parsed, {
      maxFixtureKb: 100,
      maxTestToSrcRatio: 5,
      minTestLinesForRatio: 150,
    });
    expect(scan.findings).toHaveLength(1);
    expect(scan.findings[0].ruleId).toBe('hardcoded-sleep');
  });
});
