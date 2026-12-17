import { getCollectedCache, collectedCacheKey, saveCollectedCache, cacheRecordIsFresh,
  type CollectedCacheRecord } from '../database/collectedWeatherRepository';
import { readNationwideForecast, readNationwideTodayTimeline } from '../database/nationwideForecastRepository';
import { GRID_OBSERVATION_MAX_AGE_MS } from '../database/gridObservationRepository';
import { enrichForecastWithEnvironmentalData, readCollectedEnvironmentalData, type EnvironmentalDataBundle } from '../providers/environmental/environmentalDataService';
import { coordinatesForLocation, type NationwideLocation } from '../regions/nationwideLocation';
import { resolveSavedLocation } from '../regions/resolvedLocation';
import { KmaUvProvider, latestUvPublicationTimes } from '../providers/uv/kmaUvProvider';
import type { UvForecast } from '../providers/uv/uvProvider';
import { nearestVisibilityObservations, type KmaHourlyObservationSnapshot } from '../providers/weather/kmaHourlyObservationProvider';
import { enrichForecastWithVisibility, latestVisibilityKoreanHour, usableVisibilityObservation, VISIBILITY_MAX_AGE_MS } from '../providers/weather/visibility';
import type { CollectedRegionBundle, CollectedWeeklyBundle } from '../collection/collectionTypes';
import { dailyObservationsAtLocations, type NationwideDailySnapshot } from '../providers/weather/kmaDailyObservationProvider';
import { readCachedMidTermForecast } from './midTermForecastCache';
import { readCollectedAirForecast } from '../providers/air/airKoreaForecastProvider';
import { readPointForecast } from './pointForecastCache';
import { kimRainForLocation, withKimRainForecast, type KimRainEnvironment } from './kimLocalRain';
import { claimPublicationAttempt, HOUR_MS, scheduledPublicationAttempt } from '../collection/sourcePublicationSchedule';
import type { WeatherSnapshot } from '../types';

export const NATIONAL_UV_KEY = 'COLLECTED_NATIONWIDE_UV';
export const NATIONAL_UV_DAY_START_KEY = 'COLLECTED_NATIONWIDE_UV_DAY_START';
export const NATIONAL_VISIBILITY_KEY = 'COLLECTED_NATIONWIDE_VISIBILITY';
const NATIONAL_VISIBILITY_HOUR = 'COLLECTED_NATIONWIDE_VISIBILITY_HOUR';
export const NATIONAL_DAILY_KEY = 'COLLECTED_NATIONWIDE_DAILY';
export interface NationwideUvSnapshot { forecasts: Record<string, UvForecast>; issue: string }

export function emptyEnvironmentalData(): EnvironmentalDataBundle {
  return { sources: { uv: { provider: 'KMA_LIVING_INDEX_V5', state: 'UNAVAILABLE', reason: 'PROVIDER_UNAVAILABLE' },
    airQuality: { provider: 'AIRKOREA', state: 'UNAVAILABLE', reason: 'PROVIDER_UNAVAILABLE' } } };
}
export async function collectNationwideUv(db: D1Database, key: string, now: Date): Promise<void> {
  const issue = latestUvPublicationTimes(now, 1, HOUR_MS)[0];
  const cached = await getCollectedCache<NationwideUvSnapshot>(db, NATIONAL_UV_KEY);
  const provider = new KmaUvProvider({ serviceKey: key, now: () => now });
  let forecasts = cached?.value.forecasts;
  if (cached?.status !== 'AVAILABLE' || cached.value.issue !== issue) {
    const attempt = scheduledPublicationAttempt(issue, now, 3);
    if (!attempt || !await claimPublicationAttempt(db, 'UV_FORECAST_ATTEMPT_' + issue, attempt, now)) return;
    forecasts = await provider.getNationwide(issue);
    await saveCollectedCache(db, { key: NATIONAL_UV_KEY, type: NATIONAL_UV_KEY, value: { forecasts, issue }, updatedAt: now });
  }
  const dayStartIssue = `${new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, '')}00`;
  if (issue !== dayStartIssue) return;
  const dayStart = await getCollectedCache<NationwideUvSnapshot>(db, NATIONAL_UV_DAY_START_KEY);
  if (dayStart?.status === 'AVAILABLE' && dayStart.value.issue === dayStartIssue) return;
  try {
    await saveCollectedCache(db, { key: NATIONAL_UV_DAY_START_KEY, type: NATIONAL_UV_DAY_START_KEY,
      value: { forecasts: forecasts!, issue: dayStartIssue }, updatedAt: now });
  } catch (error) {
    console.warn('자외선 첫 발표 자료 수집 실패', error instanceof Error ? error.name : 'UNKNOWN');
  }
}
export async function saveNationwideVisibility(db: D1Database, snapshot: KmaHourlyObservationSnapshot, now: Date) {
  const observedAt = new Date(snapshot.observedAt);
  const oldest = new Date(now.getTime() - VISIBILITY_MAX_AGE_MS);
  if (!Number.isFinite(observedAt.getTime()) || observedAt < oldest || observedAt > now) return;
  const payload = JSON.stringify(snapshot);
  const cachedObservation = "json_extract(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END,'$.observedAt')";
  const cachedHour = `strftime('%Y-%m-%dT%H:%M:%fZ', ${cachedObservation})`;
  const historyPrefix = `${NATIONAL_VISIBILITY_HOUR}_`;
  const upsert = (key: string, type: string) => db.prepare(`INSERT INTO weather_cache
    (cache_key,region_id,nx,ny,cache_type,payload,status,updated_at)
    VALUES(?,?,0,0,?,?,'AVAILABLE',?)
    ON CONFLICT(cache_key) DO UPDATE SET payload=excluded.payload,status=excluded.status,updated_at=excluded.updated_at
    WHERE COALESCE(julianday(${cachedObservation}),0)
      <= julianday(json_extract(excluded.payload,'$.observedAt'))`)
    .bind(key, key, type, payload, now.toISOString());
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO weather_cache(cache_key,region_id,nx,ny,cache_type,payload,status,updated_at)
      SELECT ? || ${cachedHour}, ? || ${cachedHour}, 0, 0, ?, payload, status, updated_at
      FROM weather_cache WHERE cache_key=? AND status='AVAILABLE' AND ${cachedHour}>=?`)
      .bind(historyPrefix, historyPrefix, NATIONAL_VISIBILITY_HOUR, NATIONAL_VISIBILITY_KEY, oldest.toISOString()),
    upsert(NATIONAL_VISIBILITY_KEY, NATIONAL_VISIBILITY_KEY),
    upsert(historyPrefix + observedAt.toISOString(), NATIONAL_VISIBILITY_HOUR),
    db.prepare('DELETE FROM weather_cache WHERE cache_type=? AND cache_key<?')
      .bind(NATIONAL_VISIBILITY_HOUR, `${NATIONAL_VISIBILITY_HOUR}_${oldest.toISOString()}`),
  ]);
}

export async function readNationwideVisibility(db: D1Database | undefined, location: NationwideLocation, now: Date) {
  const coordinates = coordinatesForLocation(location);
  if (db && coordinates) {
    const closest = (source: CollectedCacheRecord<KmaHourlyObservationSnapshot> | null) =>
      source?.status === 'AVAILABLE' && cacheRecordIsFresh(source, VISIBILITY_MAX_AGE_MS, now)
        ? nearestVisibilityObservations(source.value, [coordinates])[0] : undefined;
    const observation = closest(await getCollectedCache<KmaHourlyObservationSnapshot>(db, NATIONAL_VISIBILITY_KEY));
    if (usableVisibilityObservation(observation, now)) return observation;
    const latestAllowed = latestVisibilityKoreanHour(now).getTime() - 9 * HOUR_MS;
    const oldest = now.getTime() - VISIBILITY_MAX_AGE_MS;
    const reads = [];
    for (let at = latestAllowed; at >= oldest; at -= HOUR_MS) {
      reads.push(getCollectedCache<KmaHourlyObservationSnapshot>(db, `${NATIONAL_VISIBILITY_HOUR}_${new Date(at).toISOString()}`));
    }
    const previous = (await Promise.all(reads)).map(closest).find(value => usableVisibilityObservation(value, now));
    if (previous) return previous;
  }
  const legacy = await getCollectedCache<import('../types').CurrentVisibilityObservation>(db, collectedCacheKey.visibility(location.nx, location.ny));
  return legacy?.status === 'AVAILABLE' && usableVisibilityObservation(legacy.value, now) ? legacy.value : undefined;
}
export async function readNationwideRegion(db: D1Database | undefined, location: NationwideLocation, now: Date,
  options?: { includeTodayTimeline?: boolean; rain?: KimRainEnvironment }) {
  location = await resolveSavedLocation(db, location, now);
  const kimRain = options?.rain?.KIM_RAIN_REPLACES_PCP;
  const kimSnow = options?.rain?.KIM_SNOW_REPLACES_SNO;
  const [forecast, legacy, point, nationwideTimeline, rainHours] = await Promise.all([
    readNationwideForecast(db, location.nx, location.ny, now, kimRain, kimSnow),
    getCollectedCache<CollectedRegionBundle>(db, `COLLECTED_REGION_${location.nx}_${location.ny}`),
    readPointForecast(db, location.nx, location.ny, now, kimRain),
    options?.includeTodayTimeline ? readNationwideTodayTimeline(db, location.nx, location.ny, now, kimRain, kimSnow) : undefined,
    kimRain && options.rain ? kimRainForLocation(options.rain, location, now) : undefined,
  ]);
  // 이전 배포 캐시는 마이그레이션 중에만 사용한다. 새 수집기는 지역별 사본을 만들지 않는다.
  const legacyForecast = legacy?.status === 'AVAILABLE' && cacheRecordIsFresh(legacy, 6 * HOUR_MS, now)
    ? legacy.value.forecast : undefined;
  let raw = point ?? forecast ?? legacyForecast;
  if (!raw && db) {
    let source = await db.prepare('SELECT issue_time AS issue,updated_at AS updatedAt FROM nationwide_forecast_fields ORDER BY issue_time DESC LIMIT 1')
      .first<{ issue: string; updatedAt: string }>();
    if (!source) {
      const observation = await db.prepare('SELECT observed_at AS observedAt,updated_at AS updatedAt FROM grid_observation_snapshots WHERE observed_at BETWEEN ? AND ? ORDER BY observed_at DESC LIMIT 1')
        .bind(new Date(now.getTime() - GRID_OBSERVATION_MAX_AGE_MS).toISOString(), now.toISOString())
        .first<{ observedAt: string; updatedAt: string }>();
      if (observation) source = { issue: new Date(Date.parse(observation.observedAt) + 9 * 3_600_000).toISOString().replace(/[-:T]/g, '').slice(0, 10), updatedAt: observation.updatedAt };
    }
    if (source) raw = { current: { observedAt: now.toISOString(), fetchedAt: source.updatedAt,
      qualityFlags: ['FORECAST_SOURCE_CELL_MISSING'] }, hourly: [], timelineHourly: [], daily: [],
      baseDate: source.issue.slice(0, 8), baseTime: source.issue.slice(8) + '00', dataSource: '기상청 전국 격자 단기예보' };
  }
  if (!raw) return null;
  if (nationwideTimeline) raw = { ...raw, timelineHourly: completeTodayTimeline(
    now, nationwideTimeline, raw.timelineHourly ?? raw.hourly, kimRain, kimSnow,
  ) };
  if (kimRain) raw = withKimRainForecast(raw, rainHours ?? new Map());
  const environmental = await readCollectedEnvironmentalData(db, location.nx, location.ny,
    legacy?.value.environmental ?? emptyEnvironmentalData(), now, coordinatesForLocation(location), location);
  const visibility = await readNationwideVisibility(db, location, now);
  return { value: { forecast: enrichForecastWithVisibility(enrichForecastWithEnvironmentalData(raw, environmental), visibility, now), environmental },
    native: !!point || !!forecast || !legacy, status: 'AVAILABLE' as const,
    updatedAt: raw.current.fetchedAt ?? legacy?.updatedAt ?? now.toISOString() };
}
function completeTodayTimeline(now: Date, nationwide: WeatherSnapshot[], preferred: WeatherSnapshot[],
  kimRain = false, kimSnow = false): WeatherSnapshot[] {
  const midnight = new Date(now.getTime() + 9 * HOUR_MS).setUTCHours(0, 0, 0, 0) - 9 * HOUR_MS;
  const timeOf = (slot: WeatherSnapshot) => Date.parse(slot.forecastAt ?? slot.observedAt);
  const byHour = new Map(nationwide.map(slot => [timeOf(slot), slot]));
  for (const slot of preferred) {
    const hour = timeOf(slot);
    const existing = byHour.get(hour);
    const complete = slot.temperature !== undefined && slot.humidity !== undefined && slot.windSpeed !== undefined &&
      slot.skyCondition !== undefined && slot.precipitationType !== undefined && slot.precipitationProbability !== undefined &&
      (kimRain || slot.precipitationAmountRange !== undefined) && (kimSnow || slot.snowfallAmountRange !== undefined);
    if (!existing || complete && Date.parse(slot.issuedAt ?? '') >= Date.parse(existing.issuedAt ?? '')) {
      byHour.set(hour, slot);
    }
  }
  const slots = Array.from({ length: 24 }, (_, hour): WeatherSnapshot => {
    const instant = midnight + hour * HOUR_MS;
    const time = new Date(instant + 9 * HOUR_MS).toISOString().slice(0, 19) + '+09:00';
    return byHour.get(instant) ?? {
      observedAt: time, forecastAt: time, dataRole: 'FORECAST', precipitationPeriod: null,
      qualityFlags: ['FORECAST_SOURCE_CELL_MISSING'],
    };
  });
  // 다음 날 00시 원본의 강수 구간은 오늘 23:00~24:00이다.
  const boundary = byHour.get(midnight + 24 * HOUR_MS);
  if (boundary) slots.push(boundary);
  return slots;
}

export async function readNationwideWeekly(db: D1Database | undefined, location: NationwideLocation, now: Date,
  rain?: KimRainEnvironment) {
  location = await resolveSavedLocation(db, location, now);
  const [region, legacy, daily, mid] = await Promise.all([
    readNationwideRegion(db, location, now, { rain }), getCollectedCache<CollectedWeeklyBundle>(db, collectedCacheKey.weekly(location.nx, location.ny)),
    getCollectedCache<NationwideDailySnapshot>(db, NATIONAL_DAILY_KEY), readCachedMidTermForecast({ db, location, now }),
  ]);
  if (!region && !legacy && mid.days.length === 0) return null;
  const coordinates = coordinatesForLocation(location);
  const end = new Date(now.getTime() + 9 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);
  const start = new Date(now.getTime() + 9 * 3_600_000 - 7 * 86_400_000).toISOString().slice(0, 10);
  const observedDays = daily?.status === 'AVAILABLE' && coordinates
    ? dailyObservationsAtLocations(daily.value, [coordinates], start, end)[0] : legacy?.value.observedDays ?? [];
  const fallbackAir = cacheRecordIsFresh(legacy, 24 * HOUR_MS, now) ? legacy?.value.airQuality ?? [] : [];
  const airQuality = await readCollectedAirForecast(db, location.nx, location.ny, fallbackAir, now, location.adminCode, location.regionName);
  const legacyForecast = cacheRecordIsFresh(legacy, 6 * HOUR_MS, now) ? legacy?.value.forecast : undefined;
  const value: CollectedWeeklyBundle = { forecast: region?.native || rain?.KIM_RAIN_REPLACES_PCP
    ? region?.value.forecast : legacyForecast ?? region?.value.forecast,
    midTermDays: mid.days.length ? mid.days : legacy?.value.midTermDays ?? [], observedDays,
    uv: region?.value.environmental.uv, airQuality, collectedAt: now.toISOString(),
    midTermTaRegId: mid.region.temperatureRegionId, midTermLandRegId: mid.region.landRegionId };
  return { value, status: 'AVAILABLE' as const, updatedAt: region?.updatedAt ?? legacy?.updatedAt ?? now.toISOString() };
}
