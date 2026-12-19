import { describe, expect, it } from 'vitest';
import {
  ActionsApiClient,
  analyzeCiRunAndBaseline,
  computeBaselineComparison,
  computeRunCostSummary,
} from '../src/ciMetrics';
import { RawWorkflowJob } from '../src/types';

function makeJob(overrides: Partial<RawWorkflowJob>): RawWorkflowJob {
  return {
    id: 1,
    name: 'test',
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-01-01T00:00:00Z',
    completed_at: '2026-01-01T00:01:05Z', // 65s -> 2 billed min
    labels: ['ubuntu-latest'],
    ...overrides,
  };
}

describe('ciMetrics', () => {
  it('computes per-job ceiling billing, total compute, and wall-clock span for parallel jobs', () => {
    const summary = computeRunCostSummary(100, 'CI', [
      makeJob({
        id: 1,
        name: 'unit',
        labels: ['ubuntu-latest'],
        started_at: '2026-01-01T00:00:00Z',
        completed_at: '2026-01-01T00:01:05Z', // 65s -> 2m -> $0.016
      }),
      makeJob({
        id: 2,
        name: 'macos-build',
        labels: ['macos-15'],
        started_at: '2026-01-01T00:00:00Z',
        completed_at: '2026-01-01T00:02:10Z', // 130s -> 3m -> $0.24
      }),
      makeJob({
        id: 3,
        name: 'skipped-job',
        conclusion: 'skipped',
        started_at: null,
        completed_at: null,
      }),
    ]);

    expect(summary.jobs).toHaveLength(2);
    expect(summary.totalDurationSec).toBe(195);
    expect(summary.wallClockDurationSec).toBe(130); // parallel overlap: 00:00:00 -> 00:02:10
    expect(summary.totalBilledMinutes).toBe(5);
    expect(summary.totalEstimatedCostUsd).toBe(0.256);
    expect(summary.jobs[0].name).toBe('macos-build');
  });

  it('excludes in-progress jobs regardless of job display name when excludeIncompleteJobs is true', () => {
    const summary = computeRunCostSummary(
      101,
      'CI',
      [
        makeJob({
          id: 1,
          name: 'Typecheck, Test & Bundle', // display name != job_id "verify"
          status: 'in_progress',
          conclusion: null,
          started_at: '2026-01-01T00:00:00Z',
          completed_at: null,
        }),
      ],
      {},
      { excludeIncompleteJobs: true, excludeJobName: 'verify' }
    );

    expect(summary.jobs).toHaveLength(0);
    expect(summary.totalDurationSec).toBe(0);
    expect(summary.excludedInProgressJobs).toBe(1);
  });

  it('computes baseline deltas accurately including wall-clock delta', () => {
    const base1 = computeRunCostSummary(1, 'CI', [
      makeJob({ started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:01:40Z' }), // 100s
    ]);
    const base2 = computeRunCostSummary(2, 'CI', [
      makeJob({ started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:01:40Z' }), // 100s
    ]);
    const current = computeRunCostSummary(3, 'CI', [
      makeJob({ started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:02:30Z' }), // 150s
    ]);

    const diff = computeBaselineComparison(current, [base1, base2], 'main');
    expect(diff).not.toBeNull();
    expect(diff?.avgDurationSec).toBe(100);
    expect(diff?.durationDeltaSec).toBe(50);
    expect(diff?.durationDeltaPct).toBe(50);
    expect(diff?.wallClockDeltaSec).toBe(50);
    expect(diff?.billedMinutesDelta).toBe(1);
    expect(diff?.costDeltaUsd).toBe(0.008);
  });

  it('skips baseline comparison in pull_request mode when no sibling jobs have completed yet', async () => {
    const mockApi: ActionsApiClient = {
      async getWorkflowRun() {
        return { data: { id: 60, name: 'CI', workflow_id: 999, head_branch: 'feat/test' } };
      },
      async listJobsForWorkflowRun() {
        return {
          data: {
            jobs: [
              makeJob({
                id: 601,
                name: 'Typecheck, Test & Bundle',
                status: 'in_progress',
                conclusion: null,
                completed_at: null,
              }),
            ],
          },
        };
      },
      async listWorkflowRuns() {
        throw new Error('should not fetch baseline runs when 0 completed jobs exist');
      },
      async listWorkflowRunsForRepo() {
        return { data: { workflow_runs: [] } };
      },
    };

    const result = await analyzeCiRunAndBaseline({
      actionsApi: mockApi,
      owner: 'acme',
      repo: 'demo',
      targetRunId: 60,
      baseBranch: 'main',
      baselineRunsCount: 5,
      customRates: {},
      isPullRequestMode: true,
      currentJobName: 'verify',
    });

    expect(result.currentRun?.jobs).toHaveLength(0);
    expect(result.baseline).toBeNull();
    expect(result.notes[0]).toContain('No completed sibling jobs found yet');
  });

  it('analyzes completed sibling jobs and base-branch runs through ActionsApiClient', async () => {
    const mockApi: ActionsApiClient = {
      async getWorkflowRun() {
        return { data: { id: 50, name: 'CI', workflow_id: 999, head_branch: 'feat/ai-tests' } };
      },
      async listJobsForWorkflowRun({ run_id }) {
        if (run_id === 50) {
          return {
            data: {
              jobs: [
                makeJob({
                  id: 501,
                  name: 'Typecheck, Test & Bundle',
                  started_at: '2026-01-02T00:00:00Z',
                  completed_at: '2026-01-02T00:03:00Z', // 180s
                }),
                makeJob({
                  id: 502,
                  name: 'Dogfood CI Bloat Guard',
                  status: 'in_progress',
                  conclusion: null,
                  started_at: '2026-01-02T00:03:01Z',
                  completed_at: null,
                }),
              ],
            },
          };
        }
        return {
          data: {
            jobs: [
              makeJob({
                id: 101,
                started_at: '2026-01-01T00:00:00Z',
                completed_at: '2026-01-01T00:01:30Z', // 90s
              }),
            ],
          },
        };
      },
      async listWorkflowRuns() {
        return {
          data: {
            workflow_runs: [
              { id: 49, name: 'CI', workflow_id: 999, conclusion: 'success', head_branch: 'main' },
              { id: 48, name: 'CI', workflow_id: 999, conclusion: 'failure', head_branch: 'main' },
              { id: 47, name: 'CI', workflow_id: 999, conclusion: 'success', head_branch: 'main' },
            ],
          },
        };
      },
      async listWorkflowRunsForRepo() {
        return { data: { workflow_runs: [] } };
      },
    };

    const result = await analyzeCiRunAndBaseline({
      actionsApi: mockApi,
      owner: 'acme',
      repo: 'demo',
      targetRunId: 50,
      baseBranch: 'main',
      baselineRunsCount: 5,
      customRates: {},
      isPullRequestMode: true,
      currentJobName: 'dogfood-guard',
    });

    expect(result.currentRun?.jobs).toHaveLength(1);
    expect(result.currentRun?.totalDurationSec).toBe(180);
    expect(result.baseline?.source).toBe('base-branch');
    expect(result.baseline?.sampleCount).toBe(2);
    expect(result.baseline?.durationDeltaPct).toBe(100);
  });

  it('paginates workflow jobs beyond 100 and falls back to recent PR runs for PR-only workflows', async () => {
    const page1Jobs = Array.from({ length: 100 }, (_, i) =>
      makeJob({
        id: i + 1,
        name: `matrix-${i + 1}`,
        started_at: '2026-01-02T00:00:00Z',
        completed_at: '2026-01-02T00:00:10Z', // 10s each
      })
    );
    const page2Jobs = [
      makeJob({
        id: 101,
        name: 'matrix-101',
        started_at: '2026-01-02T00:00:00Z',
        completed_at: '2026-01-02T00:00:10Z',
      }),
    ];

    const mockApi: ActionsApiClient = {
      async getWorkflowRun() {
        return { data: { id: 80, name: 'PR Check', workflow_id: 777, head_branch: 'feat/pr' } };
      },
      async listJobsForWorkflowRun({ run_id, page = 1 }) {
        if (run_id === 80) {
          return {
            data: {
              total_count: 101,
              jobs: page === 1 ? page1Jobs : page2Jobs,
            },
          };
        }
        return {
          data: {
            total_count: 1,
            jobs: [
              makeJob({
                id: 901,
                started_at: '2026-01-01T00:00:00Z',
                completed_at: '2026-01-01T00:08:20Z', // 500s
              }),
            ],
          },
        };
      },
      async listWorkflowRuns({ branch, event }) {
        if (branch === 'main') {
          return { data: { workflow_runs: [] } }; // PR-only workflow has no main runs
        }
        if (event === 'pull_request') {
          return {
            data: {
              workflow_runs: [
                { id: 79, name: 'PR Check', workflow_id: 777, conclusion: 'success', head_branch: 'old-pr' },
              ],
            },
          };
        }
        return { data: { workflow_runs: [] } };
      },
      async listWorkflowRunsForRepo() {
        return { data: { workflow_runs: [] } };
      },
    };

    const result = await analyzeCiRunAndBaseline({
      actionsApi: mockApi,
      owner: 'acme',
      repo: 'mono',
      targetRunId: 80,
      baseBranch: 'main',
      baselineRunsCount: 5,
      customRates: {},
    });

    expect(result.currentRun?.jobs).toHaveLength(101);
    expect(result.currentRun?.totalDurationSec).toBe(1010);
    expect(result.baseline?.source).toBe('recent-prs');
    expect(result.baseline?.sampleCount).toBe(1);
    expect(result.notes.some((n) => n.includes('fallback baseline'))).toBe(true);
  });
});
