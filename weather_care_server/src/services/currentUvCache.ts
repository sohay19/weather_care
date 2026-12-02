import { formatWeatherNumber } from '../utils/weatherNumber';
import { getCollectedCache, saveCollectedCache } from '../database/collectedWeatherRepository';
import { KmaUvObservationProvider, UV_OBSERVATION_MAX_BYTES, uvObservationRequestTime,
  type UvObservation, type UvObservationStation } from '../providers/uv/kmaUvObservationProvider';
import { coordinatesForLocation, type NationwideLocation } from '../regions/nationwideLocation';
import { providerErrorDiagnostic } from '../observability/providerErrorDiagnostics';
import type { WeatherSnapshot } from '../types';
import { apiHubBudgetedFetch } from './apiHubFetch';
import { greatCircleDistanceKm } from './nearbyGridObservation';
import { compactIssueToIso, HOUR_MS } from '../collection/sourcePublicationSchedule';

export const UV_STATIONS_KEY = 'COLLECTED_UV_OBSERVATION_STATIONS';
export const UV_OBSERVATIONS_KEY = 'COLLECTED_UV_OBSERVATIONS';
export const UV_OBSERVATION_MAX_AGE_MS = HOUR_MS;
const UV_COLLECTION_INTERVAL_MS = 12 * 60_000;
const UV_RETRY_INTERVAL_MS = 2 * 60_000;

type UvAttempt = { slot: string; attempt?: string; done?: boolean; blocked?: boolean; retryAt?: number };

export async function collectCurrentUv(db: D1Database, key: string, now: Date): Promise<void> {
  if (!key.trim()) return;
  const day = new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
  const collectionStart = new Date(Math.floor(now.getTime() / UV_COLLECTION_INTERVAL_MS) * UV_COLLECTION_INTERVAL_MS);
  const retryWindow = new Date(Math.floor(now.getTime() / UV_RETRY_INTERVAL_MS) * UV_RETRY_INTERVAL_MS).toISOString();
  const observedTarget = compactIssueToIso(uvObservationRequestTime(collectionStart));
  // 수집 감시는 관측 목표보다 10분 뒤의 버전 표기를 바탕으로 실제 관측시각을 찾는다.
  const observationVersion = new Date(Date.parse(observedTarget) + 10 * 60_000).toISOString();
  const tasks = [
    { name: 'UV_STATIONS', slot: day, cacheKey: UV_STATIONS_KEY },
    { name: 'UV_OBSERVATION', slot: collectionStart.toISOString(), cacheKey: UV_OBSERVATIONS_KEY, attempt: retryWindow },
  ];
  for (const task of tasks) {
    const attemptKey = `CURRENT_${task.name}_ATTEMPT`;
    const previous = await getCollectedCache<UvAttempt>(db, attemptKey);
    if (previous?.value.blocked || (previous?.value.retryAt ?? 0) > now.getTime()) continue;
    const attempt: UvAttempt = { slot: task.slot, attempt: task.attempt };
    const claim = JSON.stringify(attempt);
    const acquired = await db.prepare(`INSERT INTO weather_cache
      (cache_key,region_id,nx,ny,cache_type,payload,status,updated_at)
      VALUES(?,?,0,0,'CURRENT_UV_ATTEMPT',?,'AVAILABLE',?) ON CONFLICT(cache_key) DO UPDATE SET
      payload=excluded.payload,updated_at=excluded.updated_at
      WHERE COALESCE(json_extract(weather_cache.payload,'$.blocked'),0)=0
      AND (json_extract(weather_cache.payload,'$.slot') < ?
        OR (? IS NOT NULL AND (json_extract(weather_cache.payload,'$.attempt') IS NULL
          OR (json_extract(weather_cache.payload,'$.slot') = ?
            AND COALESCE(json_extract(weather_cache.payload,'$.done'),0)=0
            AND json_extract(weather_cache.payload,'$.attempt') < ?))))`)
      .bind(attemptKey, attemptKey, claim, now.toISOString(), task.slot,
        task.attempt ?? null, task.slot, task.attempt ?? null).run();
    if (!acquired.meta.changes) continue;
    const updateAttempt = (result: Partial<UvAttempt>) => db.prepare(
      'UPDATE weather_cache SET payload=? WHERE cache_key=? AND payload=?',
    ).bind(JSON.stringify({ ...attempt, ...result }), attemptKey, claim).run();
    try {
      const provider = new KmaUvObservationProvider(key, apiHubBudgetedFetch({ db, provider: task.name,
        now, clock: () => new Date(), sourceVersion: task.attempt ? observationVersion : task.slot, maxBytes: UV_OBSERVATION_MAX_BYTES }));
      let value: UvObservationStation[] | UvObservation[];
      let observedTargetAvailable = false;
      if (task.name === 'UV_STATIONS') value = await provider.getStations();
      else {
        const incoming = await provider.getObservations(now, collectionStart);
        const [cached, catalog] = await Promise.all([
          getCollectedCache<UvObservation[]>(db, UV_OBSERVATIONS_KEY),
          getCollectedCache<UvObservationStation[]>(db, UV_STATIONS_KEY),
        ]);
        const stationIds = new Set(catalog?.value.map(station => station.stationId));
        observedTargetAvailable = incoming.some(item => stationIds.has(item.stationId) &&
          item.uvIndex !== undefined && Date.parse(item.observedAt) >= Date.parse(observedTarget));
        // 지점별 게시 시차가 있어 새 회차 응답에 아직 없는 지점은 직전 실측을 보존한다.
        const byStation = new Map((cached?.value ?? []).filter(item => {
          const age = now.getTime() - Date.parse(item.observedAt);
          return Number.isFinite(age) && age >= 0 && age <= UV_OBSERVATION_MAX_AGE_MS;
        }).map(item => [item.stationId, item]));
        for (const item of incoming) {
          const old = byStation.get(item.stationId);
          if (!old || (item.uvIndex !== undefined && Date.parse(item.observedAt) >= Date.parse(old.observedAt))) {
            byStation.set(item.stationId, item);
          }
        }
        value = [...byStation.values()];
      }
      await saveCollectedCache(db, { key: task.cacheKey, type: task.cacheKey, value, updatedAt: now });
      if (observedTargetAvailable) await updateAttempt({ done: true });
      console.log(JSON.stringify({ event: 'current_uv_collected', source: task.name, count: value.length,
        ...(task.attempt ? { collectionStart: task.slot, observedTarget, observedTargetAvailable } : {}) }));
    } catch (error) {
      const diagnostic = providerErrorDiagnostic(error);
      if (['NOT_CONFIGURED', 'AUTHORIZATION_FAILED'].includes(diagnostic.failureReason)) {
        await updateAttempt({ blocked: true });
      }
      const retryAt = (error as { nextRetryAt?: number })?.nextRetryAt;
      if (retryAt !== undefined && Number.isFinite(retryAt) && task.attempt) await updateAttempt({ retryAt });
      console.error(JSON.stringify({ event: 'current_uv_collection_failed', source: task.name, ...diagnostic,
        ...(task.attempt ? { collectionStart: task.slot, observedTarget } : {}) }));
    }
  }
}

export async function currentUvFields(db: D1Database | undefined, location: NationwideLocation,
  now: Date): Promise<Partial<WeatherSnapshot>> {
  const unavailable = { uvIndex: undefined, uvStatus: 'UNAVAILABLE' as const,
    uvProvider: 'KMA_APIHUB_UV' as const };
  const coordinates = coordinatesForLocation(location);
  if (!coordinates) return unavailable;
  const [catalog, observed] = await Promise.all([
    getCollectedCache<UvObservationStation[]>(db, UV_STATIONS_KEY),
    getCollectedCache<UvObservation[]>(db, UV_OBSERVATIONS_KEY),
  ]);
  // 지점정보 갱신 실패 때 기존 목록은 최대 7일 재사용한다.
  if (catalog?.status !== 'AVAILABLE' || observed?.status !== 'AVAILABLE' ||
      now.getTime() - Date.parse(catalog.updatedAt) > 7 * 86_400_000) return unavailable;
  const observations = new Map(observed.value.filter(item => {
    const age = now.getTime() - Date.parse(item.observedAt);
    return Number.isFinite(age) && age >= 0 && age <= UV_OBSERVATION_MAX_AGE_MS &&
      item.uvIndex !== undefined && Number.isFinite(item.uvIndex) && item.uvIndex >= 0 && item.uvIndex <= 30;
  }).map(item => [item.stationId, item]));
  const nearest = catalog.value.filter(station => observations.has(station.stationId))
    .map(station => ({ station, distance: greatCircleDistanceKm(coordinates, station) }))
    .sort((a, b) => a.distance - b.distance)[0];
  if (!nearest) return unavailable;
  const observation = observations.get(nearest.station.stationId)!;
  return { uvStatus: 'AVAILABLE', uvProvider: 'KMA_APIHUB_UV', uvIndex: observation.uvIndex,
    uvObservedAt: observation.observedAt, uvStationId: nearest.station.stationId,
    uvStationName: nearest.station.stationName, uvStationDistanceKm: Number(formatWeatherNumber(nearest.distance)) };
}
