import { existsSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { BloatFinding, BloatScanResult, PullRequestDiffFile } from './types';

export interface AddedDiffLine {
  lineNumber: number;
  content: string;
}

export interface BloatScanOptions {
  maxFixtureKb: number;
  maxTestToSrcRatio: number;
  minTestLinesForRatio: number;
  cwd?: string;
}

const TEST_FILE_PATTERNS = [
  /(^|\/)(__tests__|tests?|specs?|e2e|integration)(\/|$)/i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(py|go|rs|rb)$/i,
  /Test\.(java|kt|scala|cs)$/i,
  /Tests\.(cs|swift)$/i,
];

const FIXTURE_EXTENSIONS = new Set([
  '.snap',
  '.json',
  '.csv',
  '.xml',
  '.sql',
  '.har',
  '.txt',
  '.yaml',
  '.yml',
]);

const FIXTURE_PATH_PATTERN = /(^|\/)(__snapshots__|fixtures?|testdata|mocks?|snapshots?)(\/|$)|\.snap$/i;

const NON_SOURCE_EXTENSIONS = new Set([
  '.md',
  '.mdx',
  '.txt',
  '.json',
  '.lock',
  '.yaml',
  '.yml',
  '.toml',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.snap',
  '.csv',
]);

const SLEEP_PATTERNS: Array<{ regex: RegExp; label: string }> = [
  { regex: /\btime\.sleep\s*\(/, label: 'time.sleep()' },
  { regex: /\basyncio\.sleep\s*\(/, label: 'asyncio.sleep()' },
  { regex: /\bThread\.sleep\s*\(/, label: 'Thread.sleep()' },
  { regex: /\btime\.Sleep\s*\(/, label: 'time.Sleep()' },
  { regex: /\bpage\.waitForTimeout\s*\(/, label: 'page.waitForTimeout()' },
  { regex: /\bcy\.wait\s*\(\s*\d+\s*\)/, label: 'cy.wait(<ms>)' },
  {
    regex: /\bsetTimeout\s*\([\s\S]*,\s*(\d{3,})\s*\)/,
    label: 'setTimeout(..., >=500ms)',
  },
];

const NETWORK_CALL_REGEX =
  /\b(?:fetch|axios\.(?:get|post|put|patch|delete|request)|requests\.(?:get|post|put|patch|delete|request)|httpx\.(?:get|post|put|patch|delete|request)|http\.(?:Get|Post|Head)|urllib\.request\.urlopen)\s*\(\s*[`'"]https?:\/\/([^`'"\s/]+)/;

const LOCAL_OR_MOCK_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  'example.com',
  'example.org',
  'test.local',
]);

const MOCK_CONTEXT_HINT = /\b(mock|stub|nock|msw|intercept|responses\.add|httpretty|wiremock|vi\.fn|jest\.fn|fake)\b/i;

export function isTestFile(filename: string): boolean {
  const normalized = filename.replace(/\\/g, '/');
  return TEST_FILE_PATTERNS.some((p) => p.test(normalized));
}

export function isFixtureOrSnapshotFile(filename: string): boolean {
  const normalized = filename.replace(/\\/g, '/');
  const ext = extname(normalized).toLowerCase();
  return FIXTURE_EXTENSIONS.has(ext) && FIXTURE_PATH_PATTERN.test(normalized);
}

export function isSourceCodeFile(filename: string): boolean {
  const normalized = filename.replace(/\\/g, '/');
  if (isTestFile(normalized) || isFixtureOrSnapshotFile(normalized)) {
    return false;
  }
  if (normalized.startsWith('.github/') || normalized.startsWith('docs/')) {
    return false;
  }
  const ext = extname(normalized).toLowerCase();
  return ext.length > 0 && !NON_SOURCE_EXTENSIONS.has(ext);
}

export function extractAddedLinesFromPatch(patch: string): AddedDiffLine[] {
  const lines = patch.split(/\r?\n/);
  const added: AddedDiffLine[] = [];
  let currentNewLine = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      currentNewLine = Number.parseInt(hunkMatch[1], 10);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith('+')) {
      added.push({
        lineNumber: currentNewLine,
        content: line.slice(1),
      });
      currentNewLine += 1;
    } else if (line.startsWith('-')) {
      // Deletion does not advance new file line number
    } else if (line.startsWith('\\')) {
      // "\ No newline at end of file" marker does not advance line count
    } else if (currentNewLine > 0) {
      currentNewLine += 1;
    }
  }

  return added;
}

function isCommentLine(content: string): boolean {
  const trimmed = content.trim();
  return (
    trimmed.startsWith('//') ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('"""') ||
    trimmed.startsWith("'''")
  );
}

function normalizeTestBody(lines: string[]): string {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isCommentLine(line))
    .join('\n')
    .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '<STR>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim();
}

interface ExtractedTestBlock {
  name: string;
  startLine: number;
  bodyLines: string[];
}

function extractAddedTestBlocks(addedLines: AddedDiffLine[]): ExtractedTestBlock[] {
  const blocks: ExtractedTestBlock[] = [];
  const testHeaderRegex =
    /^\s*(?:(?:it|test)(?:\.(?:only|skip|concurrent))?\s*\(\s*['"`]([^'"`]+)['"`]|def\s+(test_[a-zA-Z0-9_]+)\s*\(|func\s+(Test[a-zA-Z0-9_]+)\s*\()/;

  let current: ExtractedTestBlock | null = null;
  let lastLineNumber = -1;

  for (const entry of addedLines) {
    const isContiguous = lastLineNumber === -1 || entry.lineNumber === lastLineNumber + 1;
    const match = entry.content.match(testHeaderRegex);

    if (match) {
      if (current && current.bodyLines.length >= 4) {
        blocks.push(current);
      }
      current = {
        name: match[1] || match[2] || match[3] || 'unnamed-test',
        startLine: entry.lineNumber,
        bodyLines: [],
      };
    } else if (current) {
      if (!isContiguous) {
        if (current.bodyLines.length >= 4) {
          blocks.push(current);
        }
        current = null;
      } else {
        current.bodyLines.push(entry.content);
      }
    }

    lastLineNumber = entry.lineNumber;
  }

  if (current && current.bodyLines.length >= 4) {
    blocks.push(current);
  }

  return blocks;
}

export function scanPullRequestDiff(
  files: PullRequestDiffFile[],
  options: BloatScanOptions
): BloatScanResult {
  const findings: BloatFinding[] = [];
  let testFilesChanged = 0;
  let addedTestLines = 0;
  let addedSourceLines = 0;

  const duplicateBodyMap = new Map<
    string,
    Array<{ file: string; name: string; line: number }>
  >();

  for (const file of files) {
    const isFixture = isFixtureOrSnapshotFile(file.filename);
    const isTest = !isFixture && isTestFile(file.filename);

    if (isTest) {
      testFilesChanged += 1;
      addedTestLines += file.additions;
    } else if (!isFixture && isSourceCodeFile(file.filename)) {
      addedSourceLines += file.additions;
    }

    // Rule 1: Oversized test fixture / snapshot files
    if (isFixture && file.status !== 'removed') {
      let sizeBytes = file.sizeBytes ?? 0;
      if (sizeBytes === 0 && options.cwd) {
        const diskPath = resolve(options.cwd, file.filename);
        if (existsSync(diskPath) && statSync(diskPath).isFile()) {
          sizeBytes = statSync(diskPath).size;
        }
      }
      if (sizeBytes === 0 && file.patch) {
        const addedBytes = extractAddedLinesFromPatch(file.patch).reduce(
          (acc, l) => acc + Buffer.byteLength(l.content, 'utf8') + 1,
          0
        );
        sizeBytes = addedBytes;
      }

      const sizeKb = Math.round((sizeBytes / 1024) * 10) / 10;
      if (sizeKb > options.maxFixtureKb) {
        findings.push({
          ruleId: 'oversized-fixture',
          severity: sizeKb > options.maxFixtureKb * 3 ? 'high' : 'medium',
          file: file.filename,
          message: `Fixture/snapshot file is ${sizeKb} KB (limit: ${options.maxFixtureKb} KB).`,
          suggestion:
            'Trim unnecessary fields, generate synthetic fixtures programmatically, or replace broad snapshots with targeted assertions.',
        });
      }
    }

    if (!isTest || !file.patch) {
      continue;
    }

    const addedLines = extractAddedLinesFromPatch(file.patch);

    // Rule 2 & 3: Hardcoded sleeps and unmocked external network calls in added test lines
    for (const entry of addedLines) {
      if (isCommentLine(entry.content)) {
        continue;
      }

      for (const pattern of SLEEP_PATTERNS) {
        const match = entry.content.match(pattern.regex);
        if (!match) {
          continue;
        }
        if (pattern.label.startsWith('setTimeout')) {
          const delayMs = Number.parseInt(match[1] ?? '0', 10);
          if (delayMs < 500) {
            continue;
          }
        }
        findings.push({
          ruleId: 'hardcoded-sleep',
          severity: 'high',
          file: file.filename,
          line: entry.lineNumber,
          message: `Hardcoded delay detected in test (${pattern.label}).`,
          suggestion:
            'Use fake timers, explicit condition polling (waitFor), or event-driven synchronization instead of fixed sleeps.',
          snippet: entry.content.trim().slice(0, 120),
        });
        break;
      }

      if (!MOCK_CONTEXT_HINT.test(entry.content)) {
        const netMatch = entry.content.match(NETWORK_CALL_REGEX);
        if (netMatch) {
          const host = (netMatch[1] ?? '').split(':')[0].toLowerCase();
          if (host && !LOCAL_OR_MOCK_HOSTS.has(host) && !host.endsWith('.local')) {
            findings.push({
              ruleId: 'unmocked-network',
              severity: 'high',
              file: file.filename,
              line: entry.lineNumber,
              message: `Potentially unmocked external HTTP call to "${host}" inside a test.`,
              suggestion:
                'Mock external HTTP dependencies (e.g., MSW, nock, responses, httptest) so CI runs stay fast and deterministic.',
              snippet: entry.content.trim().slice(0, 120),
            });
          }
        }
      }
    }

    // Rule 4: Duplicate copy-pasted test blocks (AI-generated unparameterized tests)
    const blocks = extractAddedTestBlocks(addedLines);
    for (const block of blocks) {
      const signature = normalizeTestBody(block.bodyLines);
      if (signature.length < 40) {
        continue;
      }
      const list = duplicateBodyMap.get(signature) ?? [];
      list.push({ file: file.filename, name: block.name, line: block.startLine });
      duplicateBodyMap.set(signature, list);
    }
  }

  for (const occurrences of duplicateBodyMap.values()) {
    if (occurrences.length >= 2) {
      const first = occurrences[0];
      const others = occurrences
        .slice(1, 4)
        .map((o) => `"${o.name}" (L${o.line})`)
        .join(', ');
      findings.push({
        ruleId: 'duplicate-test-block',
        severity: occurrences.length >= 3 ? 'high' : 'medium',
        file: first.file,
        line: first.line,
        message: `${occurrences.length} near-identical test blocks added ("${first.name}" matches ${others}).`,
        suggestion:
          'Consolidate repetitive cases into table-driven / parameterized tests (e.g., test.each, @pytest.mark.parametrize).',
      });
    }
  }

  // Rule 5: Disproportionate test-to-source bloat ratio
  let testToSourceRatio: number | null = null;
  if (addedSourceLines > 0 && addedTestLines > 0) {
    testToSourceRatio = Math.round((addedTestLines / addedSourceLines) * 10) / 10;
    if (
      addedTestLines >= options.minTestLinesForRatio &&
      testToSourceRatio > options.maxTestToSrcRatio
    ) {
      findings.push({
        ruleId: 'test-to-source-ratio',
        severity: 'low',
        file: '(PR-wide)',
        message: `Added ${addedTestLines} test lines vs ${addedSourceLines} source lines (${testToSourceRatio}x, threshold: ${options.maxTestToSrcRatio}x).`,
        suggestion:
          'Review AI-generated tests for redundant assertions or boilerplate cases that add CI runtime without new branch coverage.',
      });
    }
  }

  return {
    filesScanned: files.length,
    testFilesChanged,
    addedTestLines,
    addedSourceLines,
    testToSourceRatio,
    findings,
  };
}

/**
 * Parses a raw `git diff --unified=3` string into PullRequestDiffFile entries for local CLI usage.
 */
export function parseRawUnifiedDiff(rawDiff: string): PullRequestDiffFile[] {
  const sections = rawDiff.split(/^diff --git /m).filter((s) => s.trim().length > 0);
  const files: PullRequestDiffFile[] = [];

  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const header = lines[0] ?? '';
    const pathMatch = header.match(/^a\/(.+?)\s+b\/(.+)$/);
    if (!pathMatch) {
      continue;
    }
    const filename = pathMatch[2];
    const isDeleted = lines.some((l) => l.startsWith('deleted file mode'));
    const isNew = lines.some((l) => l.startsWith('new file mode'));
    const hunkStartIdx = lines.findIndex((l) => l.startsWith('@@ '));
    const patch = hunkStartIdx >= 0 ? lines.slice(hunkStartIdx).join('\n') : '';

    let additions = 0;
    let deletions = 0;
    if (patch) {
      let inHunk = false;
      for (const l of patch.split('\n')) {
        if (l.startsWith('@@ ')) {
          inHunk = true;
          continue;
        }
        if (!inHunk) {
          continue;
        }
        if (l.startsWith('+')) {
          additions += 1;
        } else if (l.startsWith('-')) {
          deletions += 1;
        }
      }
    }

    files.push({
      filename,
      status: isDeleted ? 'removed' : isNew ? 'added' : 'modified',
      additions,
      deletions,
      patch,
    });
  }

  return files;
}
