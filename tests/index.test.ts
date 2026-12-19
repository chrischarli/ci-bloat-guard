import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPrDiffFiles, readConfigFromInputs, upsertPrComment } from '../src/index';
import { STICKY_COMMENT_MARKER } from '../src/reporter';

describe('index helpers', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('readConfigFromInputs preserves brace globs in test-report-paths', () => {
    process.env['INPUT_TEST-REPORT-PATHS'] = 'reports/*.{xml,json},junit.xml';
    process.env['INPUT_BASELINE-RUNS'] = '3';
    process.env['INPUT_ENABLE-BLOAT-SCAN'] = 'true';

    const config = readConfigFromInputs();
    expect(config.testReportPaths).toEqual(['reports/*.{xml,json}', 'junit.xml']);
    expect(config.baselineRuns).toBe(3);
    expect(config.enableBloatScan).toBe(true);
  });

  it('fetchPrDiffFiles fetches exact blob size for fixture/snapshot files in workflow_run mode', async () => {
    const getBlob = vi.fn().mockResolvedValue({ data: { size: 256 * 1024 } });
    const paginate = vi.fn().mockResolvedValue([
      {
        filename: 'tests/__snapshots__/huge.snap',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1,1 +1,2 @@\n+minor tweak',
        sha: 'abc123blob',
      },
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 5,
        deletions: 0,
        patch: '@@ -1,0 +1,5 @@\n+export const x = 1;',
        sha: 'def456blob',
      },
      {
        filename: 'tests/fixtures/deleted.json',
        status: 'removed',
        additions: 0,
        deletions: 100,
        sha: 'ghi789blob',
      },
    ]);

    const fakeOctokit = {
      paginate,
      rest: {
        pulls: { listFiles: vi.fn() },
        git: { getBlob },
      },
    } as unknown as Parameters<typeof fetchPrDiffFiles>[0];

    const files = await fetchPrDiffFiles(fakeOctokit, 'acme', 'repo', 42);
    expect(getBlob).toHaveBeenCalledTimes(1);
    expect(getBlob).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'repo',
      file_sha: 'abc123blob',
    });
    expect(files[0].sizeBytes).toBe(256 * 1024);
    expect(files[1].sizeBytes).toBeUndefined();
    expect(files[2].sizeBytes).toBeUndefined();
  });

  it('upsertPrComment updates existing sticky comment when marker is present', async () => {
    const updateComment = vi.fn().mockResolvedValue({});
    const createComment = vi.fn().mockResolvedValue({ data: { id: 99 } });
    const paginate = vi.fn().mockResolvedValue([
      { id: 10, body: 'unrelated comment' },
      { id: 20, body: `${STICKY_COMMENT_MARKER}\nold body` },
    ]);

    const fakeOctokit = {
      paginate,
      rest: {
        issues: { listComments: vi.fn(), updateComment, createComment },
      },
    } as unknown as Parameters<typeof upsertPrComment>[0];

    await upsertPrComment(fakeOctokit, 'acme', 'repo', 7, `${STICKY_COMMENT_MARKER}\nnew body`);
    expect(updateComment).toHaveBeenCalledWith({
      owner: 'acme',
      repo: 'repo',
      comment_id: 20,
      body: `${STICKY_COMMENT_MARKER}\nnew body`,
    });
    expect(createComment).not.toHaveBeenCalled();
  });
});
