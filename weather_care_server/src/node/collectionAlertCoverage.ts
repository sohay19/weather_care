import type { DatabaseSync } from 'node:sqlite';
import { currentGridObservationIsUsable } from '../database/gridObservationRepository';
import { NATIONWIDE_PRECIPITATION_CACHE_KEY, NATIONWIDE_PRECIPITATION_MAX_AGE_MS } from '../database/nationwidePrecipitationRepository';
import { AIRKOREA_FORECAST_AREAS, collectedAirForecastIsFresh, type NationwideAirForecast } from '../providers/air/airKoreaForecastProvider';
import { snowStationIsFresh, type SnowSnapshot } from '../providers/weather/kmaSnowObservationProvider';
import { VISIBILITY_MAX_AGE_MS } from '../providers/weather/visibility';
import { isCurrentAwsHour } from '../services/awsHourlyFallback';
import { CURRENT_SNOW_CACHE_KEY } from '../services/currentSnowCache';
import { UV_OBSERVATIONS_KEY, UV_STATIONS_KEY, UV_OBSERVATION_MAX_AGE_MS } from '../services/currentUvCache';
import { LIGHTNING_FEED_MAX_LAG_MS } from '../services/lightning';
import type { CollectionCoverage, CollectionIssue } from './collectionAlerts';
import { observationTime } from './collectionAlertDigest';

const dayMs = 86_400_000;
const seaFields: Record<string, string[]> = {
  KHOA_TIDE_OBS: ['tideCm', 'waterTempC', 'currentSpeedMs', 'currentDirectionDeg'],
  KHOA_TIDE_HOURLY: ['tideCm'],
  KHOA_TIDE_EXTREME: ['tideCm'],
  KHOA_BUOY_OBS: ['waterTempC', 'currentSpeedCmPerSec', 'currentDirectionDeg'],
  KHOA_ROMS: ['waterTempC', 'currentSpeed', 'currentDirectionDeg'],
};
type CacheRow = { payload: string; updated_at: string };

export function createCollectionCoverageReader(db: DatabaseSync, now: number) {
  const clock = new Date(now);
  const loaded = new Map<string, CacheRow | undefined>();
  const cache = (key: string) => {
    if (!loaded.has(key)) loaded.set(key, db.prepare(
      "SELECT payload,updated_at FROM weather_cache WHERE cache_key=? AND status='AVAILABLE'",
    ).get(key) as CacheRow | undefined);
    return loaded.get(key);
  };
  const recent = (at: number, maxAge: number) => now >= at && now - at <= maxAge;
  const result = (usable: boolean): CollectionCoverage => usable ? 'covered' : 'missing';
  const sameSlot = (a: number, b: number) => Number.isFinite(a) && a === b;

  return (issue: CollectionIssue): CollectionCoverage | undefined => {
    const {source, target, items, at} = issue;
    const slot = observationTime(target);
    if (source === 'NATIONAL_SHORT_FORECAST' && /^\d{10}:\d{10}$/.test(target) && items.length) {
      const [issued, valid] = target.split(':');
      const stored = db.prepare('SELECT 1 FROM nationwide_forecast_fields WHERE issue_time=? AND valid_time=? AND variable=?');
      if (items.every(item => stored.get(issued, valid, item))) return 'recovered';
      // Nationwide files alone cannot prove that a location's alternate forecast is unusable.
      return undefined;
    }
    if (issue.event === 'current_observation_collection_completed') {
      const remaining = issue.grids.filter(grid => {
        const row = cache('COLLECTED_ULTRA_SHORT_' + grid.replace(':', '_'));
        return !row || !currentGridObservationIsUsable({ value: JSON.parse(row.payload),
          updatedAt: row.updated_at, status:'AVAILABLE' }, clock);
      });
      if (issue.grids.length && !remaining.length && (issue.count ?? 0) <= issue.grids.length) return 'recovered';
      // An AWS snapshot can still cover the affected grid. The API logs actual gaps in that case.
      const availableAws = db.prepare("SELECT cache_key FROM weather_cache WHERE cache_key GLOB 'AWS_HOURLY_OBSERVATION_*' AND status='AVAILABLE'").all();
      return availableAws.some(r => isCurrentAwsHour(observationTime(String(r.cache_key).slice(-12)), clock))
        ? undefined : 'missing';
    }
    if ((source === 'GRID_OBSERVATION' || source === 'GRID_OBSERVATION_HISTORY') && Number.isFinite(slot)) {
      const row = db.prepare('SELECT payload FROM grid_observation_snapshots WHERE observed_at=?').get(new Date(slot).toISOString());
      if (row && items.every(item => Object.hasOwn(JSON.parse(String(row.payload)).fields ?? {}, item))) return 'recovered';
      return undefined;
    }
    if ((source === 'AWS_FALLBACK_HOURLY' || source === 'AWS_FALLBACK_STATIONS') &&
        /^AWS_HOURLY_(?:OBSERVATION|STATIONS)_\d+$/.test(target)) {
      if (cache(target)) return 'recovered';
      const day = new Date(at + 9 * 3_600_000).toISOString().slice(0,10).replaceAll('-', '');
      const attempt = cache('AWS_FALLBACK_ATTEMPT_' + day + '_' + target);
      if (attempt && Date.parse(attempt.updated_at) <= (issue.lastAt ?? at) && Number(attempt.payload) >= 2) return 'retry_blocked';
    }
    if (issue.event === 'daily_observation_metric_availability' && items.length && /^\d{4}-\d{2}-\d{2}$/.test(target)) {
      const row = cache('COLLECTED_NATIONWIDE_DAILY');
      const states = row && JSON.parse(row.payload).metricAvailability?.[target];
      return items.every(item => ['AVAILABLE', 'NO_RECORD'].includes(states?.[item])) ? 'recovered' : 'missing';
    }
    if (source === 'GRID_LIGHTNING') {
      const active = db.prepare('SELECT attempted_at,window_end,status FROM lightning_collection_state WHERE id=1').get();
      if (active?.status !== 'AVAILABLE' || [active.attempted_at, active.window_end].some(value => {
        const age = now - Date.parse(String(value));
        return !Number.isFinite(age) || age < 0 || age >= LIGHTNING_FEED_MAX_LAG_MS;
      })) return 'missing';
      if (target && db.prepare("SELECT 1 FROM grid_extra_snapshots WHERE source='KMA_LIGHTNING' AND target_id='ALL' AND slot=?").get(target)) return 'recovered';
      return 'covered';
    }
    if (source === 'UV_OBSERVATION' || source === 'UV_STATIONS') {
      const stations = cache(UV_STATIONS_KEY);
      if (!stations || !recent(Date.parse(stations.updated_at), 7 * dayMs)) return 'missing';
      const stationIds = new Set((JSON.parse(stations.payload) as {stationId:string}[]).map(station => station.stationId));
      if (source === 'UV_STATIONS') return Date.parse(stations.updated_at) > at ? 'recovered' : result(stationIds.size > 0);
      const row = cache(UV_OBSERVATIONS_KEY);
      const observations = row ? JSON.parse(row.payload) as {stationId:string;observedAt:string;uvIndex:number}[] : [];
      return result(observations.some(obs => stationIds.has(obs.stationId) && recent(Date.parse(obs.observedAt), UV_OBSERVATION_MAX_AGE_MS) &&
        Number.isFinite(obs.uvIndex) && obs.uvIndex >= 0 && obs.uvIndex <= 30));
    }
    if (source === 'SNOW_TOTAL') {
      const row = cache(CURRENT_SNOW_CACHE_KEY);
      const snapshot: SnowSnapshot | undefined = row && JSON.parse(row.payload);
      if (!snapshot?.stations?.some(station => snowStationIsFresh(station, clock))) return 'missing';
      return sameSlot(slot, observationTime(snapshot.requestedAt)) ? 'recovered' : 'covered';
    }
    if (source === 'ASOS_VISIBILITY' || source === 'NATIONWIDE_ANALYSIS_AND_RADAR') {
      const visibility = source === 'ASOS_VISIBILITY';
      const row = cache(visibility ? 'COLLECTED_NATIONWIDE_VISIBILITY' : NATIONWIDE_PRECIPITATION_CACHE_KEY);
      const observed = observationTime(row ? JSON.parse(row.payload).observedAt : '');
      if (!recent(observed, visibility ? VISIBILITY_MAX_AGE_MS : NATIONWIDE_PRECIPITATION_MAX_AGE_MS)) return 'missing';
      return sameSlot(slot, observed) ? 'recovered' : 'covered';
    }
    if (source === 'nationwide_air_forecast') {
      const row = cache('COLLECTED_NATIONWIDE_AIR_FORECAST');
      const value: NationwideAirForecast | undefined = row && JSON.parse(row.payload);
      const today = new Date(now + 9 * 3_600_000).toISOString().slice(0, 10).replaceAll('-', '');
      return result(Boolean(value && collectedAirForecastIsFresh(value, clock) && AIRKOREA_FORECAST_AREAS.every(area =>
        value.areas?.[area]?.some(day => day.date === today && day.pm10Grade && day.pm25Grade))));
    }
    const scopes = issue.scopes?.length ? issue.scopes : issue.scope ? [issue.scope] : [];
    if (Object.hasOwn(seaFields, source) && scopes.length) {
      const fields = seaFields[source].map(field => `json_extract(value, '$.${field}') IS NOT NULL`).join(' OR ');
      const usable = `json_type(payload)='array' AND EXISTS (SELECT 1 FROM json_each(payload)
        WHERE type='object' AND (${fields}))`;
      const latest = db.prepare(`SELECT 1 FROM (SELECT payload FROM grid_extra_snapshots
        WHERE source=? AND target_id=? ORDER BY slot DESC LIMIT ?) WHERE ${usable} LIMIT 1`);
      const exact = db.prepare(`SELECT 1 FROM grid_extra_snapshots WHERE source=? AND target_id=? AND slot=? AND ${usable}`);
      if (target && scopes.every(scope => exact.get(source, scope, target))) return 'recovered';
      return result(scopes.every(scope => latest.get(source, scope, source === 'KHOA_TIDE_EXTREME' ? 8 : 96)));
    }
    return undefined;
  };
}
