import {
  CORE_COLLECTION_CRON,
  GRID_HOURLY_CRON,
  GRID_LIGHTNING_CRON,
  GRID_RIVER_FLOW_CRON,
  CURRENT_OBSERVATION_CRON,
  GRID_OBSERVATION_RETRY_CRON,
  HOURLY_SURFACE_OBSERVATION_CRON,
  FORECAST_TIMELINE_BACKFILL_CRON,
  RADAR_COLLECTION_CRON,
  ROAD_ICE_COLLECTION_CRON,
  runScheduledJobs,
} from '../cron/jobs';
import { pathToFileURL } from 'node:url';
import { safeErrorName } from '../observability/providerErrorDiagnostics';
import { assertNodeEnvironment, createNodeRuntime } from './runtime';
import type { ScheduledJobName } from './schedule';
import { loadGridExtraConfig } from './gridExtraConfig';

const cronByJob: Record<ScheduledJobName, string> = {
  core: CORE_COLLECTION_CRON,
  observation: CURRENT_OBSERVATION_CRON,
  'grid-observation-retry': GRID_OBSERVATION_RETRY_CRON,
  'hourly-surface-observation': HOURLY_SURFACE_OBSERVATION_CRON,
  'forecast-timeline-backfill': FORECAST_TIMELINE_BACKFILL_CRON,
  radar: RADAR_COLLECTION_CRON,
  'road-ice': ROAD_ICE_COLLECTION_CRON,
  'grid-hourly': GRID_HOURLY_CRON,
  'grid-lightning': GRID_LIGHTNING_CRON,
  'grid-river-flow': GRID_RIVER_FLOW_CRON,
};

export async function runNodeJob(
  job: ScheduledJobName,
  scheduledAt = new Date(),
  runtime = createNodeRuntime(),
): Promise<void> {
  try {
    await runScheduledJobs(runtime.env, cronByJob[job], scheduledAt.getTime(),
      loadGridExtraConfig(process.env.GRID_COLLECTION_CONFIG_PATH) ?? undefined);
  } finally {
    runtime.close();
  }
}

async function main(): Promise<void> {
  const job = process.argv[2] as ScheduledJobName | undefined;
  if (!job || !(job in cronByJob)) {
    console.error(JSON.stringify({ event: 'node_job_invalid', allowed: Object.keys(cronByJob) }));
    process.exitCode = 2;
    return;
  }
  try {
    assertNodeEnvironment();
    const scheduledAt = process.argv[3] === undefined ? new Date() : new Date(process.argv[3]);
    if (Number.isNaN(scheduledAt.getTime())) throw new Error('SCHEDULED_TIME_INVALID');
    await runNodeJob(job, scheduledAt);
    console.log(JSON.stringify({ event: 'node_job_completed', job, scheduledAt: scheduledAt.toISOString() }));
  } catch (error) {
    console.error(JSON.stringify({ event: 'node_job_failed', job, error: safeErrorName(error) }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
