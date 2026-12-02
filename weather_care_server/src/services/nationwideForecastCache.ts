import { compactTime, isExtendedForecast, KmaNationwideForecastProvider, NATIONAL_FORECAST_REQUIRED_VARIABLES, NATIONAL_FORECAST_VARIABLES,
  nationwideForecastPlan, nationwideForecastSchedule, type NationalForecastRequest } from '../providers/weather/kmaNationwideForecastProvider';
import { latestBaseDateTimes } from '../providers/weather/kmaWeatherProvider';
import { saveNationwideForecastField } from '../database/nationwideForecastRepository';
import { apiHubBudgetedFetch } from './apiHubFetch';
import { mapWithConcurrency } from '../utils/concurrencyLimiter';
import { providerErrorDiagnostic } from '../observability/providerErrorDiagnostics';
import { compactIssueToIso, FORECAST_RETRY_MS, HOUR_MS, scheduledPublicationAttempt } from '../collection/sourcePublicationSchedule';

export async function collectNationwideForecast(db: D1Database, key: string, now: Date): Promise<void> {
  if (!key.trim()) throw new Error('KMA APIHub key is not configured');
  if (await db.prepare("SELECT cache_key FROM weather_cache WHERE cache_key='NATIONAL_FORECAST_AUTHORIZATION_BLOCK'").first()) return;
  const plan = nationwideForecastPlan(now);
  await db.prepare(`INSERT OR IGNORE INTO weather_cache(cache_key,region_id,nx,ny,cache_type,payload,status,updated_at)
    VALUES('NATIONAL_BOOTSTRAP','NATIONAL_BOOTSTRAP',0,0,'NATIONAL_BOOTSTRAP','{}','AVAILABLE',?)`)
    .bind(now.toISOString()).run();
  const existing = await db.prepare('SELECT issue_time AS issue,valid_time AS valid,variable FROM nationwide_forecast_fields').all<NationalForecastRequest>();
  const present = new Set(existing.results.map((r) => `${r.issue}:${r.valid}:${r.variable}`));
  const missing = plan.filter((r) => !present.has(`${r.issue}:${r.valid}:${r.variable}`))
    .sort((a,b) => b.issue.localeCompare(a.issue) || a.valid.localeCompare(b.valid));
  const schedule = nationwideForecastSchedule(now);
  const regular = scheduledPublicationAttempt(schedule.issue, now, 3);
  const full = scheduledPublicationAttempt(schedule.fullIssue, now, schedule.fullPeriodHours,
    schedule.fullPeriodHours === 24 ? 10 : undefined);
  const coverage = scheduledPublicationAttempt(schedule.coverageIssue, now, 24, 10);
  const stopped = await collectForecastFields(db, key, now, missing, request => {
    const isDailyExtreme = request.issue === schedule.coverageIssue && ['TMN','TMX'].includes(request.variable);
    return (request.issue === schedule.issue && regular) ||
      (request.issue === schedule.fullIssue && full) || (isDailyExtreme && coverage) || undefined;
  });
  const oldest = new Date(now.getTime() + 9 * HOUR_MS - 2 * 86_400_000).toISOString().replace(/[-:T]/g, '').slice(0, 10);
  await db.prepare('DELETE FROM nationwide_forecast_fields WHERE valid_time < ?')
    .bind(oldest).run();
  console.log(JSON.stringify({ event: 'national_forecast_collection_completed', plannedFields: plan.length, missingFields: missing.length, stopped }));
}

export async function backfillTodayTimelineForecast(db: D1Database, key: string, now: Date): Promise<void> {
  if (!key.trim() || await db.prepare("SELECT cache_key FROM weather_cache WHERE cache_key='NATIONAL_FORECAST_AUTHORIZATION_BLOCK'").first()) return;
  const current = compactTime(new Date(now.getTime() + 9 * HOUR_MS));
  const date = current.slice(0, 8);
  const required = NATIONAL_FORECAST_REQUIRED_VARIABLES;
  const variables = NATIONAL_FORECAST_VARIABLES;
  const { results } = await db.prepare(`SELECT issue_time AS issue,valid_time AS valid,variable FROM nationwide_forecast_fields
    WHERE valid_time >= ? AND valid_time < ? AND issue_time < valid_time
      AND variable IN (${variables.map(() => '?').join(',')})`)
    .bind(date + '00', current, ...variables).all<NationalForecastRequest>();
  const stored = new Map<string, Set<NationalForecastRequest['variable']>>();
  const complete = new Map<string, string>();
  for (const { issue, valid, variable } of results) {
    const id = `${issue}:${valid}`;
    const fields = stored.get(id) ?? new Set<NationalForecastRequest['variable']>();
    fields.add(variable);
    stored.set(id, fields);
    if (issue > (complete.get(valid) ?? '') && required.every(field => fields.has(field)) && !isExtendedForecast(issue, valid)) {
      complete.set(valid, issue);
    }
  }

  const schedule = nationwideForecastSchedule(now);
  const missing: NationalForecastRequest[] = [];
  for (let hour = 0; hour < Number(current.slice(8)); hour++) {
    const valid = date + String(hour).padStart(2, '0');
    const base = latestBaseDateTimes(new Date(compactIssueToIso(valid)), 1, HOUR_MS)[0];
    const issue = complete.get(valid) ?? base.baseDate + base.baseTime.slice(0, 2);
    if (issue === schedule.issue && scheduledPublicationAttempt(issue, now, 3)) continue;
    const fields = stored.get(`${issue}:${valid}`);
    for (const variable of variables) {
      if (!fields?.has(variable)) missing.push({ issue, valid, variable });
    }
  }
  const window = new Date(Math.floor(now.getTime() / FORECAST_RETRY_MS) * FORECAST_RETRY_MS);
  const stopped = await collectForecastFields(db, key, now, missing, () => window, true);
  console.log(JSON.stringify({ event: 'national_forecast_timeline_backfill_completed', date, missingFields: missing.length, stopped }));
}

async function collectForecastFields(db: D1Database, key: string, now: Date,
  missing: NationalForecastRequest[], attemptFor: (request: NationalForecastRequest) => Date | undefined, retry = false) {
  let stopped = false;
  await mapWithConcurrency(missing, 4, async (request) => {
    const attempt = attemptFor(request);
    if (stopped || !attempt) return;
    const lease = `NATIONAL_FORECAST_${request.issue}_${request.valid}_${request.variable}`;
    const owner = crypto.randomUUID();
    const acquired = await db.prepare(`INSERT INTO weather_cache(cache_key,region_id,nx,ny,cache_type,payload,status,updated_at)
      VALUES(?,?,0,0,'NATIONAL_SOURCE_LEASE',?,'AVAILABLE',?) ON CONFLICT(cache_key) DO UPDATE SET
      payload=excluded.payload,updated_at=excluded.updated_at WHERE weather_cache.updated_at < ?`)
      .bind(lease, lease, owner, now.toISOString(), attempt.toISOString()).run();
    if (!acquired.meta.changes) return;
    try {
      const stored = await db.prepare('SELECT issue_time FROM nationwide_forecast_fields WHERE issue_time=? AND valid_time=? AND variable=?')
        .bind(request.issue, request.valid, request.variable).first();
      if (stored) {
        await db.prepare('DELETE FROM weather_cache WHERE cache_key = ? AND payload = ?').bind(lease, owner).run();
        return;
      }
      const provider = new KmaNationwideForecastProvider(key,
        apiHubBudgetedFetch({ clock: () => new Date(), db, provider: 'NATIONAL_SHORT_FORECAST', now, maxBytes: 1_000_000,
          sourceVersion: `${request.issue}:${request.valid}`, retry }));
      const grid = await provider.getField(request);
      await saveNationwideForecastField(db, request, grid, now);
      await db.prepare('DELETE FROM weather_cache WHERE cache_key = ? AND payload = ?').bind(lease, owner).run();
    } catch (error) {
      const diagnostic = providerErrorDiagnostic(error);
      if (diagnostic.failureReason === 'AUTHORIZATION_FAILED') await db.prepare(`INSERT OR IGNORE INTO weather_cache
        (cache_key,region_id,nx,ny,cache_type,payload,status,updated_at)
        VALUES('NATIONAL_FORECAST_AUTHORIZATION_BLOCK','NATIONAL_FORECAST_AUTHORIZATION_BLOCK',0,0,'PROVIDER_AUTHORIZATION_BLOCK','{}','AVAILABLE',?)`)
        .bind(now.toISOString()).run();
      const nextRetryAt = (error as {nextRetryAt?:number})?.nextRetryAt;
      if (Number.isFinite(nextRetryAt)) await db.prepare('UPDATE weather_cache SET updated_at=? WHERE cache_key=? AND payload=?')
        .bind(new Date(nextRetryAt! - FORECAST_RETRY_MS).toISOString(),lease,owner).run();
      if (diagnostic.failureReason === 'AUTHORIZATION_FAILED' || diagnostic.failureReason === 'QUOTA_EXCEEDED' || diagnostic.failureReason === 'RATE_LIMITED' ||
          error instanceof Error && error.message === 'APIHUB_BUDGET_EXHAUSTED') stopped = true;
      console.error(JSON.stringify({ event: 'national_forecast_field_failed',
      issue: request.issue, valid: request.valid, variable: request.variable, ...diagnostic })); }
  });
  return stopped;
}
