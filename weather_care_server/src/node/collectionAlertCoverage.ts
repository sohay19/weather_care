import type { DatabaseSync } from 'node:sqlite';
import { currentGridObservationIsUsable, GRID_OBSERVATION_MAX_AGE_MS } from '../database/gridObservationRepository';
import { NATIONWIDE_PRECIPITATION_CACHE_KEY, NATIONWIDE_PRECIPITATION_MAX_AGE_MS } from '../database/nationwidePrecipitationRepository';
import { AIRKOREA_FORECAST_AREAS, collectedAirForecastIsFresh, type NationwideAirForecast } from '../providers/air/airKoreaForecastProvider';
import { snowStationIsFresh, type SnowSnapshot } from '../providers/weather/kmaSnowObservationProvider';
import { latestVisibilityKoreanHour, VISIBILITY_MAX_AGE_MS } from '../providers/weather/visibility';
import { isCurrentAwsHour } from '../services/awsHourlyFallback';
import { CURRENT_SNOW_CACHE_KEY } from '../services/currentSnowCache';
import { UV_OBSERVATIONS_KEY, UV_STATIONS_KEY, UV_OBSERVATION_MAX_AGE_MS } from '../services/currentUvCache';
import { LIGHTNING_FEED_MAX_LAG_MS } from '../services/lightning';
import type { CollectionCoverage, CollectionIssue } from './collectionAlerts';
import { observationTime } from './collectionAlertDigest';

const dayMs = 86_400_000;
const hourMs = 3_600_000;
const seaFields: Record<string, string[]> = {
  KHOA_TIDE_OBS: ['tideCm'],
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
  const day = new Date(now + 9 * hourMs).toISOString().slice(0, 10);
  const dayStart = Date.parse(day + 'T00:00:00+09:00');
  const storedMatching = (pattern: string, maxAge: number) => db.prepare(`SELECT 1 FROM weather_cache
    WHERE cache_key GLOB ? AND status='AVAILABLE' AND updated_at BETWEEN ? AND ? LIMIT 1`)
    .get(pattern, new Date(now - maxAge).toISOString(), clock.toISOString()) !== undefined;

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
      // Nearby grids and AWS can still cover a missing local cache.
      const gridSnapshot = db.prepare('SELECT 1 FROM grid_observation_snapshots WHERE observed_at BETWEEN ? AND ? LIMIT 1')
        .get(new Date(now - GRID_OBSERVATION_MAX_AGE_MS).toISOString(), clock.toISOString());
      const availableAws = db.prepare("SELECT cache_key FROM weather_cache WHERE cache_key GLOB 'AWS_HOURLY_OBSERVATION_*' AND status='AVAILABLE'").all();
      return gridSnapshot || availableAws.some(r => isCurrentAwsHour(observationTime(String(r.cache_key).slice(-12)), clock))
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
    if (source === 'ASOS_VISIBILITY') {
      const latest = latestVisibilityKoreanHour(clock).getTime() - 9 * hourMs;
      const usable = (row: CacheRow | undefined, checkUpdatedAt: boolean) => {
        if (!row || checkUpdatedAt && !recent(Date.parse(row.updated_at), VISIBILITY_MAX_AGE_MS)) return false;
        const snapshot = JSON.parse(row.payload);
        const observed = observationTime(snapshot.observedAt ?? '');
        return observed <= latest && recent(observed, VISIBILITY_MAX_AGE_MS) &&
          snapshot.stations?.some((station: { visibilityMeters?: number }) =>
            typeof station.visibilityMeters === 'number' &&
            Number.isFinite(station.visibilityMeters) && station.visibilityMeters >= 0);
      };
      if (usable(cache('COLLECTED_NATIONWIDE_VISIBILITY'), true)) return 'covered';
      for (let at = latest; at >= now - VISIBILITY_MAX_AGE_MS; at -= hourMs) {
        if (usable(cache('COLLECTED_NATIONWIDE_VISIBILITY_HOUR_' + new Date(at).toISOString()), false)) return 'covered';
      }
      const legacy = db.prepare(`SELECT payload FROM weather_cache WHERE status='AVAILABLE'
        AND cache_key GLOB 'COLLECTED_VISIBILITY_*'`).all();
      return result(legacy.some(row => {
        const value = JSON.parse(String(row.payload));
        const observed = observationTime(value.observedAt ?? '');
        return observed <= latest && recent(observed, VISIBILITY_MAX_AGE_MS) &&
          Number.isFinite(value.visibilityMeters) && value.visibilityMeters >= 0;
      }));
    }
    if (source === 'NATIONWIDE_ANALYSIS_AND_RADAR') {
      const row = cache(NATIONWIDE_PRECIPITATION_CACHE_KEY);
      const observed = observationTime(row ? JSON.parse(row.payload).observedAt : '');
      if (!recent(observed, NATIONWIDE_PRECIPITATION_MAX_AGE_MS)) {
        return result(storedMatching('COLLECTED_PRECIPITATION_[0-9-]*', NATIONWIDE_PRECIPITATION_MAX_AGE_MS));
      }
      return sameSlot(slot, observed) ? 'recovered' : 'covered';
    }
    if (source === 'WARNING') {
      const snapshot = cache('COLLECTED_WARNING_SNAPSHOT');
      return result(Boolean(snapshot && recent(Date.parse(snapshot.updated_at), 45 * 60_000) &&
        JSON.parse(snapshot.payload).stations?.length) || storedMatching('COLLECTED_WARNING_[0-9]*', 45 * 60_000));
    }
    if (source === 'ROAD_ICE' || source === 'ROAD_CONTROL') {
      const roadIce = source === 'ROAD_ICE';
      const prefix = roadIce ? 'COLLECTED_ROAD_ICE_' : 'COLLECTED_ROAD_CONTROL_';
      const snapshot = cache(prefix + 'SNAPSHOT');
      if (snapshot && recent(Date.parse(snapshot.updated_at), (roadIce ? 45 : 30) * 60_000)) return 'covered';
      // The app can still use its location cache. A collector failure alone does not establish a gap.
      return db.prepare('SELECT 1 FROM weather_cache WHERE cache_key GLOB ? LIMIT 1')
        .get(prefix + '[0-9-]*') ? undefined : 'missing';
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
      if (source.startsWith('KHOA_TIDE_')) {
        const observed = source === 'KHOA_TIDE_OBS';
        if (Number.isFinite(slot) && slot < dayStart || /^\d{8}$/.test(target) && target < day.replaceAll('-', '')) {
          return undefined;
        }
        const slots = db.prepare(`SELECT payload FROM grid_extra_snapshots WHERE source=? AND target_id=?
          ORDER BY slot DESC LIMIT ?`);
        return result(scopes.every(scope => slots.all(source, scope, observed ? 96 : 8).some(row =>
          (JSON.parse(String(row.payload)) as Record<string, unknown>[]).some(record => {
            const value = record.tideCm;
            if ((typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) ||
                !Number.isFinite(Number(value))) return false;
            const raw = record[observed ? 'observedAt' : 'forecastAt'];
            if (typeof raw !== 'string') return false;
            const iso = raw.replace(' ', 'T');
            const time = observationTime(/(?:Z|[+-]\d{2}:\d{2})$/.test(iso) || /^\d+$/.test(iso)
              ? iso : iso + '+09:00');
            if (!Number.isFinite(time) || time < dayStart || time >= dayStart + dayMs || observed && time > now) return false;
            return source !== 'KHOA_TIDE_EXTREME' || /^[1-4]$/.test(String(record.extremeType));
          }))));
      }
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
