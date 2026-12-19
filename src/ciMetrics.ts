import {
  BaselineComparison,
  CiAnalysisResult,
  JobMetric,
  RawWorkflowJob,
  RunCostSummary,
} from './types';
import { calculateBillableMinutes, resolveRunnerRate, roundUsd } from './pricing';

export interface ActionsApiClient {
  listJobsForWorkflowRun(params: {
    owner: string;
    repo: string;
    run_id: number;
    per_page?: number;
  }): Promise<{ data: { jobs: RawWorkflowJob[] } }>;
  listWorkflowRunsForRepo(params: {
    owner: string;
    repo: string;
    branch?: string;
    status?: string;
    per_page?: number;
  }): Promise<{
    data: {
      workflow_runs: Array<{
        id: number;
        name?: string | null;
        path?: string | null;
        workflow_id: number;
        conclusion: string | null;
        head_branch: string | null;
      }>;
    };
  }>;
  listWorkflowRuns(params: {
    owner: string;
    repo: string;
    workflow_id: number | string;
    branch?: string;
    status?: string;
    per_page?: number;
  }): Promise<{
    data: {
      workflow_runs: Array<{
        id: number;
        name?: string | null;
        workflow_id: number;
        conclusion: string | null;
        head_branch: string | null;
      }>;
    };
  }>;
  getWorkflowRun(params: {
    owner: string;
    repo: string;
    run_id: number;
  }): Promise<{
    data: {
      id: number;
      name?: string | null;
      workflow_id: number;
      head_branch: string | null;
    };
  }>;
}

export interface ComputeRunOptions {
  excludeIncompleteJobs?: boolean;
  excludeJobName?: string;
}

export function computeRunCostSummary(
  runId: number,
  workflowName: string,
  rawJobs: RawWorkflowJob[],
  customRates: Record<string, number> = {},
  options: ComputeRunOptions = {}
): RunCostSummary {
  const jobs: JobMetric[] = [];
  let totalDurationSec = 0;
  let totalBilledMinutes = 0;
  let totalEstimatedCostUsd = 0;
  let excludedInProgressJobs = 0;
  let earliestStartMs: number | null = null;
  let latestEndMs: number | null = null;

  for (const job of rawJobs) {
    const isCompleted = job.status === 'completed' && Boolean(job.completed_at);

    if (options.excludeIncompleteJobs && !isCompleted) {
      if (job.conclusion !== 'skipped') {
        excludedInProgressJobs += 1;
      }
      continue;
    }

    if (options.excludeJobName && job.name === options.excludeJobName && !job.completed_at) {
      excludedInProgressJobs += 1;
      continue;
    }

    const durationSec = computeJobDurationSeconds(job);
    if (job.conclusion === 'skipped' && durationSec === 0) {
      continue;
    }

    if (job.started_at) {
      const startMs = Date.parse(job.started_at);
      const endMs = job.completed_at ? Date.parse(job.completed_at) : Date.now();
      if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs) {
        earliestStartMs =
          earliestStartMs === null ? startMs : Math.min(earliestStartMs, startMs);
        latestEndMs = latestEndMs === null ? endMs : Math.max(latestEndMs, endMs);
      }
    }

    const billedMinutes = calculateBillableMinutes(durationSec);
    const { label, ratePerMinUsd } = resolveRunnerRate(job.labels ?? [], customRates);
    const estimatedCostUsd = roundUsd(billedMinutes * ratePerMinUsd);

    totalDurationSec += durationSec;
    totalBilledMinutes += billedMinutes;
    totalEstimatedCostUsd = roundUsd(totalEstimatedCostUsd + estimatedCostUsd);

    jobs.push({
      id: job.id,
      name: job.name,
      runnerLabel: label,
      durationSec,
      billedMinutes,
      ratePerMinUsd,
      estimatedCostUsd,
      conclusion: job.conclusion,
    });
  }

  const wallClockDurationSec =
    earliestStartMs !== null && latestEndMs !== null && latestEndMs >= earliestStartMs
      ? Math.round((latestEndMs - earliestStartMs) / 1000)
      : 0;

  jobs.sort((a, b) => b.durationSec - a.durationSec);

  return {
    runId,
    workflowName,
    totalDurationSec,
    wallClockDurationSec,
    totalBilledMinutes,
    totalEstimatedCostUsd,
    excludedInProgressJobs,
    jobs,
  };
}

export function computeJobDurationSeconds(job: RawWorkflowJob): number {
  if (!job.started_at) {
    return 0;
  }
  const startMs = Date.parse(job.started_at);
  if (Number.isNaN(startMs)) {
    return 0;
  }
  const endMs = job.completed_at ? Date.parse(job.completed_at) : Date.now();
  if (Number.isNaN(endMs) || endMs < startMs) {
    return 0;
  }
  return Math.max(0, Math.round((endMs - startMs) / 1000));
}

export function computeBaselineComparison(
  current: RunCostSummary,
  baselineRuns: RunCostSummary[],
  baseBranch: string
): BaselineComparison | null {
  if (baselineRuns.length === 0) {
    return null;
  }

  const count = baselineRuns.length;
  const avgDurationSec = Math.round(
    baselineRuns.reduce((sum, r) => sum + r.totalDurationSec, 0) / count
  );
  const avgWallClockSec = Math.round(
    baselineRuns.reduce((sum, r) => sum + r.wallClockDurationSec, 0) / count
  );
  const avgBilledMinutes =
    Math.round((baselineRuns.reduce((sum, r) => sum + r.totalBilledMinutes, 0) / count) * 10) /
    10;
  const avgCostUsd = roundUsd(
    baselineRuns.reduce((sum, r) => sum + r.totalEstimatedCostUsd, 0) / count
  );

  const durationDeltaSec = current.totalDurationSec - avgDurationSec;
  const durationDeltaPct =
    avgDurationSec > 0
      ? Math.round((durationDeltaSec / avgDurationSec) * 100 * 10) / 10
      : 0;
  const wallClockDeltaSec = current.wallClockDurationSec - avgWallClockSec;
  const billedMinutesDelta =
    Math.round((current.totalBilledMinutes - avgBilledMinutes) * 10) / 10;
  const costDeltaUsd = roundUsd(current.totalEstimatedCostUsd - avgCostUsd);

  return {
    baseBranch,
    sampleCount: count,
    avgDurationSec,
    avgWallClockSec,
    avgBilledMinutes,
    avgCostUsd,
    durationDeltaSec,
    durationDeltaPct,
    wallClockDeltaSec,
    billedMinutesDelta,
    costDeltaUsd,
  };
}

export async function analyzeCiRunAndBaseline(options: {
  actionsApi: ActionsApiClient;
  owner: string;
  repo: string;
  targetRunId: number;
  baseBranch: string;
  baselineRunsCount: number;
  workflowNameHint?: string;
  customRates: Record<string, number>;
  isPullRequestMode?: boolean;
  currentJobName?: string;
}): Promise<CiAnalysisResult> {
  const notes: string[] = [];

  try {
    const runInfo = await options.actionsApi.getWorkflowRun({
      owner: options.owner,
      repo: options.repo,
      run_id: options.targetRunId,
    });
    const workflowId = runInfo.data.workflow_id;
    const workflowName =
      options.workflowNameHint || runInfo.data.name || `Workflow #${workflowId}`;

    const jobsRes = await options.actionsApi.listJobsForWorkflowRun({
      owner: options.owner,
      repo: options.repo,
      run_id: options.targetRunId,
      per_page: 100,
    });

    const currentRun = computeRunCostSummary(
      options.targetRunId,
      workflowName,
      jobsRes.data.jobs,
      options.customRates,
      {
        excludeIncompleteJobs: Boolean(options.isPullRequestMode),
        excludeJobName: options.currentJobName,
      }
    );

    if (currentRun.jobs.length === 0) {
      notes.push(
        `No completed sibling jobs found yet for this workflow run (${currentRun.excludedInProgressJobs} job(s) currently in progress). For full-workflow CI cost & baseline comparison, run ci-bloat-guard in a trailing job (\`needs: [...]\`) or via \`workflow_run\`.`
      );
      return { currentRun, baseline: null, notes };
    }

    if (options.isPullRequestMode && currentRun.excludedInProgressJobs > 1) {
      notes.push(
        `Skipped base-branch baseline comparison because ${currentRun.excludedInProgressJobs} jobs in this workflow are still in progress; comparing a partial run against completed baseline runs would skew deltas. Use \`needs: [...]\` or \`workflow_run\` for complete comparisons.`
      );
      return { currentRun, baseline: null, notes };
    }

    const baseBranch = options.baseBranch.trim();
    if (!baseBranch || options.baselineRunsCount <= 0) {
      return { currentRun, baseline: null, notes };
    }

    const baselineRunList = await options.actionsApi.listWorkflowRuns({
      owner: options.owner,
      repo: options.repo,
      workflow_id: workflowId,
      branch: baseBranch,
      status: 'completed',
      per_page: Math.min(30, Math.max(options.baselineRunsCount * 3, 10)),
    });

    const successfulBaselineRuns = baselineRunList.data.workflow_runs
      .filter((r) => r.id !== options.targetRunId && r.conclusion === 'success')
      .slice(0, options.baselineRunsCount);

    if (successfulBaselineRuns.length === 0) {
      notes.push(
        `No recent successful runs found on base branch \`${baseBranch}\` for workflow "${workflowName}" to establish a baseline.`
      );
      return { currentRun, baseline: null, notes };
    }

    const baselineSummaries: RunCostSummary[] = [];
    for (const run of successfulBaselineRuns) {
      const bJobsRes = await options.actionsApi.listJobsForWorkflowRun({
        owner: options.owner,
        repo: options.repo,
        run_id: run.id,
        per_page: 100,
      });
      const summary = computeRunCostSummary(
        run.id,
        workflowName,
        bJobsRes.data.jobs,
        options.customRates,
        { excludeIncompleteJobs: true }
      );
      if (summary.jobs.length > 0) {
        baselineSummaries.push(summary);
      }
    }

    const baseline = computeBaselineComparison(currentRun, baselineSummaries, baseBranch);
    return { currentRun, baseline, notes };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notes.push(
      `CI workflow metrics could not be fetched (${message}). Ensure \`actions: read\` permission is granted.`
    );
    return { currentRun: null, baseline: null, notes };
  }
}
