import type { DatabaseSync } from 'node:sqlite';
import { HOUR_MS } from '../collection/sourcePublicationSchedule';
import { collectedCacheKey } from '../database/collectedWeatherRepository';
import { NATIONWIDE_PRECIPITATION_CACHE_KEY } from '../database/nationwidePrecipitationRepository';
import {
  GRID_OBSERVATION_VARIABLES, observationsFromGridSnapshot, type GridObservationSnapshot,
} from '../providers/weather/kmaGridObservationProvider';
import { snowStationIsFresh, type SnowSnapshot } from '../providers/weather/kmaSnowObservationProvider';
import { kmaGridCoordinates } from '../regions/kmaGridCoordinates';
import { CURRENT_SNOW_CACHE_KEY } from '../services/currentSnowCache';
import { UV_OBSERVATIONS_KEY, UV_OBSERVATION_MAX_AGE_MS } from '../services/currentUvCache';
import { DISTANT_OBSERVATION_KM, greatCircleDistanceKm, nearestGridObservation } from '../services/nearbyGridObservation';
import { observationTime } from './collectionAlertDigest';
import type { CollectionIssue } from './collectionAlerts';

const cacheKeys: Readonly<Record<string, string>> = {
  WARNING: collectedCacheKey.warningSnapshot,
  ROAD_ICE: collectedCacheKey.roadIceSnapshot,
  ROAD_CONTROL: collectedCacheKey.roadControlSnapshot,
  DISASTER_BULLETIN: collectedCacheKey.disasterBulletin,
  NATIONWIDE_ANALYSIS_AND_RADAR: NATIONWIDE_PRECIPITATION_CACHE_KEY,
  ASOS_VISIBILITY: 'COLLECTED_NATIONWIDE_VISIBILITY',
  SNOW_TOTAL: CURRENT_SNOW_CACHE_KEY,
  UV_OBSERVATION: UV_OBSERVATIONS_KEY,
};

const gridSources = new Set(['GRID_OBSERVATION', 'GRID_OBSERVATION_HISTORY', 'YESTERDAY_COMPARISON']);
const hourlySnapshots = new Set([
  'KHOA_TIDE_OBS', 'KHOA_BUOY_OBS', 'KHOA_RIP_CURRENT', 'KWATER_RIVER_LEVEL', 'KWATER_DAM', 'HRFCO_RIVER_FLOW',
]);
const scopedSnapshotFields: Readonly<Record<string, string[]>> = {
  KHOA_BUOY_OBS: ['waterTempC', 'currentSpeedCmPerSec', 'currentDirectionDeg'],
  KHOA_RIP_CURRENT: ['riskIndex'],
  KWATER_RIVER_LEVEL: ['levelM', 'flowM3PerSec'],
  KWATER_DAM: ['levelM', 'inflowM3PerSec', 'dischargeM3PerSec'],
  HRFCO_RIVER_FLOW: ['levelM', 'flowM3PerSec'],
};
const isNumber = (value: unknown) => (typeof value === 'number' ||
  typeof value === 'string' && value.trim() !== '') && Number.isFinite(Number(value));
const currentFields = new Set(['currentTemperature', 'currentApparentTemperature']);
const awsPrefix = 'AWS_HOURLY_OBSERVATION_';

export function splitCurrentResponseIssue(issue: CollectionIssue): CollectionIssue[] {
  if (issue.source !== 'WEATHER_RESPONSE') return [issue];
  const current = issue.items.filter(item => currentFields.has(item));
  if (!current.length || current.length === issue.items.length) return [issue];
  return [{ ...issue, items: current }, { ...issue, items: issue.items.filter(item => !currentFields.has(item)) }];
}

const isCurrentResponse = (issue: CollectionIssue) => issue.source === 'WEATHER_RESPONSE' &&
  issue.items.length > 0 && issue.items.every(item => currentFields.has(item));

export function hasHourlyCollection(issue: CollectionIssue): boolean {
  if (issue.auth || issue.unit === 'weather-care-river-history.service' || issue.event === 'daily_river_history_failed') return false;
  if (issue.source === 'AIR_QUALITY') return issue.scope !== 'CATALOG';
  return Object.hasOwn(cacheKeys, issue.source) || gridSources.has(issue.source) ||
    hourlySnapshots.has(issue.source) || issue.source === 'GRID_LIGHTNING' ||
    issue.source === 'AWS_FALLBACK_HOURLY' || isCurrentResponse(issue);
}

export function createCollectionUpdateReader(db: DatabaseSync, now: number) {
  const iso = (at: number) => new Date(at).toISOString();
  const timestamp = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
  const observationTimestamp = (value: unknown) => {
    if (typeof value !== 'string') return NaN;
    const compact = observationTime(value);
    if (Number.isFinite(compact)) return compact;
    if (/^\d{14}$/.test(value)) return observationTime(value.slice(0, 12)) + Number(value.slice(12)) * 1000;
    const local = value.replace(' ', 'T');
    return Date.parse(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(local) ? local + '+09:00' : local);
  };
  const cacheRows = new Map<string, { updated_at: string; payload: string } | undefined>();
  const cache = (key: string) => {
    if (!cacheRows.has(key)) cacheRows.set(key, db.prepare(
      "SELECT updated_at,payload FROM weather_cache WHERE cache_key=? AND status='AVAILABLE'",
    ).get(key) as { updated_at: string; payload: string } | undefined);
    return cacheRows.get(key);
  };
  const decodedGrids = new Map<string, GridObservationSnapshot>();
  const exactOrLater = (actual: number, target: number) => Number.isFinite(actual) &&
    (!Number.isFinite(target) || actual >= target);
  const variableNames = new Set<string>(GRID_OBSERVATION_VARIABLES);
  const awsKey = (at: number) => awsPrefix + iso(at + 9 * HOUR_MS).slice(0, 16).replace(/\D/g, '');
  const awsRows = (from: number, to: number, at: number, exact = '') => db.prepare(`SELECT cache_key,updated_at,payload
    FROM weather_cache WHERE status='AVAILABLE' AND cache_key BETWEEN ? AND ?
      AND (updated_at > ? OR cache_key = ?)`).all(awsKey(from), awsKey(to), iso(at), exact);

  return (issue: CollectionIssue): boolean | undefined => {
    if (!hasHourlyCollection(issue)) return undefined;
    const { source, at } = issue;
    const target = observationTimestamp(issue.target);
    const scopes = issue.scopes?.length ? issue.scopes : issue.scope ? [issue.scope] : [];
    const afterFailure = (value: unknown) => {
      const saved = timestamp(value);
      return saved > at && saved <= now;
    };

    if (gridSources.has(source) || isCurrentResponse(issue)) {
      const historical = source === 'GRID_OBSERVATION_HISTORY' || source === 'YESTERDAY_COMPARISON';
      const minimum = Number.isFinite(target) ? target : at - (historical ? 25 : 1) * HOUR_MS;
      const maximum = historical ? now - 23 * HOUR_MS : now;
      const rows = db.prepare(`SELECT observed_at,updated_at FROM grid_observation_snapshots
        WHERE observed_at BETWEEN ? AND ? AND (updated_at > ? OR observed_at = ?) ORDER BY observed_at DESC`)
        .all(iso(minimum), iso(maximum), iso(at), Number.isFinite(target) ? iso(target) : '');
      const required = issue.items.filter(item => variableNames.has(item));
      const grids = issue.grids.map(grid => {
        const [nx, ny] = grid.split(':').map(Number);
        return { nx, ny };
      });
      const currentResponse = isCurrentResponse(issue);
      const savedGrid = rows.some(row => {
        if (!afterFailure(row.updated_at) && timestamp(row.observed_at) !== target) return false;
        if (!required.length && !grids.length) return true;
        const key = String(row.observed_at);
        if (!decodedGrids.has(key)) {
          const saved = db.prepare('SELECT payload FROM grid_observation_snapshots WHERE observed_at=?').get(key);
          if (!saved) return false;
          decodedGrids.set(key, JSON.parse(String(saved.payload)) as GridObservationSnapshot);
        }
        const snapshot = decodedGrids.get(key)!;
        if (!required.every(item => Object.hasOwn(snapshot.fields, item))) return false;
        if (!grids.length) return true;
        const exact = observationsFromGridSnapshot(snapshot, grids);
        return grids.every(({nx, ny}) => exact.has(nx + ':' + ny) ||
          currentResponse && nearestGridObservation(snapshot, nx, ny) !== undefined);
      });
      if (savedGrid || !currentResponse || !grids.length) return savedGrid;
      return awsRows(at - 3 * HOUR_MS, now, at).some(row => {
        if (!afterFailure(row.updated_at)) return false;
        const catalog = cache('AWS_HOURLY_STATIONS_' + String(row.cache_key).slice(awsPrefix.length, awsPrefix.length + 8));
        if (!catalog) return false;
        const stations = JSON.parse(catalog.payload) as {id: string; latitude: number; longitude: number}[];
        const observations = JSON.parse(String(row.payload)) as {stationId: string}[];
        const ids = new Set(observations.map(observation => observation.stationId));
        return grids.every(({nx, ny}) => {
          const origin = kmaGridCoordinates(nx, ny);
          return origin && stations.some(station => ids.has(station.id) &&
            greatCircleDistanceKm(origin, station) <= DISTANT_OBSERVATION_KM);
        });
      });
    }

    if (source === 'GRID_LIGHTNING' || hourlySnapshots.has(source)) {
      const lightning = source === 'GRID_LIGHTNING';
      const tide = source === 'KHOA_TIDE_OBS';
      const savedSource = lightning ? 'KMA_LIGHTNING' : source;
      const stations = lightning || source === 'HRFCO_RIVER_FLOW' && !scopes.length ? ['ALL'] : scopes;
      if (!stations.length) return undefined;
      const round = Number.isFinite(target) ? target : tide ? Math.floor(at / HOUR_MS) * HOUR_MS : NaN;
      const lower = Number.isFinite(round) ? iso(round) : '';
      // The tide query covers the KST date. The failed round can have data through
      // its own hour or the preceding hour, up to the start of that same date.
      const tideEarliest = tide && new Date(round + 9 * HOUR_MS).getUTCHours() === 0 ? round : round - HOUR_MS;
      const rows = db.prepare(`SELECT slot,collected_at,payload FROM grid_extra_snapshots
        WHERE source=? AND target_id=? AND slot>=? AND (collected_at>? OR slot=?) ORDER BY slot DESC`);
      return stations.every(station => rows.all(savedSource, station, lower, iso(at), lower).some(row => {
        if (!afterFailure(row.collected_at) && (!lower || row.slot !== lower)) return false;
        if (lightning) return true; // A complete window with no detections is a valid update.
        const payload: unknown = JSON.parse(String(row.payload));
        const values = Array.isArray(payload) ? payload : (payload as { stations?: unknown[] } | null)?.stations ?? [];
        return values.some(value => {
          if (!value || typeof value !== 'object') return false;
          const record = value as Record<string, unknown>;
          const observed = observationTimestamp(record.observedAt);
          if (tide) return observed >= tideEarliest && observed <= round && observed <= now && isNumber(record.tideCm);
          const slot = timestamp(row.slot);
          // A successful refresh of a daily series can still contain only older observations.
          const earliest = source.startsWith('KHOA_') ? slot - HOUR_MS : slot;
          return observed >= earliest && observed <= now &&
            scopedSnapshotFields[source].some(field => isNumber(record[field]));
        });
      }));
    }

    if (source === 'AWS_FALLBACK_HOURLY') {
      const exact = /^AWS_HOURLY_OBSERVATION_\d{12}$/.test(issue.target) ? issue.target : '';
      const expected = observationTime(exact.slice(awsPrefix.length));
      const historical = expected < at - 20 * HOUR_MS;
      return awsRows(Number.isFinite(expected) ? expected : at - 3 * HOUR_MS, historical ? now - 20 * HOUR_MS : now,
        at, exact).some(row => (row.cache_key === exact || afterFailure(row.updated_at)) &&
        (JSON.parse(String(row.payload)) as unknown[]).length > 0);
    }

    if (source === 'AIR_QUALITY') {
      if (!scopes.length) return undefined;
      return scopes.every(scope => {
        const row = cache('AIR_PROVINCE_' + scope);
        return row && afterFailure(row.updated_at) && (JSON.parse(row.payload) as unknown[]).length > 0;
      });
    }

    const row = cache(cacheKeys[source]);
    if (!row || !afterFailure(row.updated_at)) return false;
    if (source === 'UV_OBSERVATION') {
      // The log identifies the run; the provider request uses the preceding ten-minute slot.
      const observedTarget = target - 10 * 60_000;
      const observations = JSON.parse(row.payload) as { observedAt: string; uvIndex: number }[];
      return observations.some(obs => {
        const observed = timestamp(obs.observedAt);
        const ageAtUpdate = timestamp(row.updated_at) - observed;
        return exactOrLater(observed, observedTarget) && ageAtUpdate >= 0 && ageAtUpdate <= UV_OBSERVATION_MAX_AGE_MS &&
          Number.isFinite(obs.uvIndex) && obs.uvIndex >= 0 && obs.uvIndex <= 30;
      });
    }
    if (source === 'SNOW_TOTAL') {
      const snapshot = JSON.parse(row.payload) as SnowSnapshot;
      return exactOrLater(observationTime(snapshot.requestedAt), target) &&
        snapshot.stations.some(station => snowStationIsFresh(station, new Date(row.updated_at)));
    }
    if (source === 'ASOS_VISIBILITY' || source === 'NATIONWIDE_ANALYSIS_AND_RADAR') {
      const payload = JSON.parse(row.payload) as { observedAt: string; stations?: unknown[] };
      return exactOrLater(observationTimestamp(payload.observedAt), target) &&
        (source !== 'ASOS_VISIBILITY' || (payload.stations?.length ?? 0) > 0);
    }
    return true;
  };
}
