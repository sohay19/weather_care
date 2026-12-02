import { HOURLY_OBSERVATION_RETRY_MINUTES } from '../collection/sourcePublicationSchedule';

export type ScheduledJobName = 'core' | 'observation' | 'radar' | 'road-ice'
  | 'grid-hourly' | 'grid-lightning' | 'grid-river-flow' | 'grid-observation-retry' | 'hourly-surface-observation'
  | 'forecast-timeline-backfill';

export function dueScheduledJobs(date: Date): ScheduledJobName[] {
  const minute = date.getUTCMinutes();
  const due: ScheduledJobName[] = [];
  if (minute % 10 === 0) due.push('core');
  if (minute >= 6 && minute % 3 === 0) due.push('observation');
  if (minute % 2 === 0 && minute % 10 !== 0) due.push('grid-observation-retry');
  if (minute % HOURLY_OBSERVATION_RETRY_MINUTES === 0) due.push('hourly-surface-observation');
  if (minute === 1 || minute === 31) due.push('forecast-timeline-backfill');
  if ((minute - 2 + 60) % 15 === 0) due.push('radar');
  if ((minute - 7 + 60) % 30 === 0) due.push('road-ice');
  if (minute === 6) due.push('grid-hourly');
  if (minute % 10 === 5) due.push('grid-lightning');
  if (minute === 19) due.push('grid-river-flow');
  return due;
}

export function scheduledMinute(date: Date): Date {
  return new Date(Math.floor(date.getTime() / 60_000) * 60_000);
}
