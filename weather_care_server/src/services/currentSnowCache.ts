import { formatWeatherNumber } from '../utils/weatherNumber';
import { getCollectedCache, saveCollectedCache } from '../database/collectedWeatherRepository';
import { KmaSnowObservationProvider, snowRequestTime, snowStationIsFresh,
  SNOW_RESPONSE_MAX_BYTES, type SnowSnapshot } from '../providers/weather/kmaSnowObservationProvider';
import { coordinatesForLocation, type NationwideLocation } from '../regions/nationwideLocation';
import { greatCircleDistanceKm } from './nearbyGridObservation';
import { apiHubBudgetedFetch } from './apiHubFetch';
import { providerErrorDiagnostic } from '../observability/providerErrorDiagnostics';
import type { WeatherSnapshot } from '../types';
import { archiveSnowDepth } from './snowDepthHistory';
import { claimPublicationAttempt, compactIssueToIso, HOURLY_OBSERVATION_RETRY_MINUTES,
  pollingWindowVersion } from '../collection/sourcePublicationSchedule';

export const CURRENT_SNOW_CACHE_KEY = 'COLLECTED_NATIONWIDE_SNOW_TOTAL';
const ATTEMPT_KEY = 'CURRENT_SNOW_COLLECTION_ATTEMPT';
interface Attempt { authorizationBlocked?: boolean; budgetTarget?: string; budgetRetryAt?: number }

export async function collectCurrentSnow(db: D1Database, key: string, now: Date): Promise<void> {
  if (!key.trim()) return;
  const requestedAt = snowRequestTime(now);
  const previous = await getCollectedCache<Attempt>(db, ATTEMPT_KEY);
  if (previous?.value.authorizationBlocked ||
      (previous?.value.budgetTarget === requestedAt && (previous.value.budgetRetryAt ?? 0) > now.getTime())) return;
  const observedTarget = Date.parse(compactIssueToIso(requestedAt));
  const cached = await getCollectedCache<SnowSnapshot>(db, CURRENT_SNOW_CACHE_KEY);
  const priorStations = cached?.status === 'AVAILABLE' && Array.isArray(cached.value.stations) ? cached.value.stations : [];
  if (cached?.value.requestedAt === requestedAt && priorStations.some(station =>
    Date.parse(station.observedAt) === observedTarget && snowStationIsFresh(station, now))) return;
  const window = new Date(pollingWindowVersion(now, HOURLY_OBSERVATION_RETRY_MINUTES));
  if (!await claimPublicationAttempt(db, `SNOW_TOTAL_ATTEMPT_${requestedAt}`, window, now)) return;
  try {
    const snapshot = await new KmaSnowObservationProvider(key,apiHubBudgetedFetch({db, provider:'SNOW_TOTAL',now,
      clock:()=>new Date(), maxBytes:SNOW_RESPONSE_MAX_BYTES, sourceVersion:requestedAt})).getSnapshot(now);
    const validStations = snapshot.stations.filter(station => snowStationIsFresh(station, now));
    if (!validStations.length) throw new Error('KMA snow has no usable fresh data');
    const byStation = new Map(priorStations.filter(station => snowStationIsFresh(station, now))
      .map(station => [station.stationId, station]));
    for (const station of validStations) {
      const prior = byStation.get(station.stationId);
      if (!prior || Date.parse(station.observedAt) >= Date.parse(prior.observedAt)) byStation.set(station.stationId, station);
    }
    await saveCollectedCache(db, { key: CURRENT_SNOW_CACHE_KEY, type: CURRENT_SNOW_CACHE_KEY,
      value: { ...snapshot, stations: [...byStation.values()] }, updatedAt: now });
    try { await archiveSnowDepth(db, snapshot, now); }
    catch { console.error(JSON.stringify({event:'snow_depth_history_archive_failed'})); }
    console.log(JSON.stringify({event:'current_snow_collected',requestedAt:snapshot.requestedAt,
      stations:snapshot.stations.length,invalidCoordinateRows:snapshot.invalidCoordinateRows ?? 0,
      validStations:validStations.length,
      targetAvailable:validStations.some(station => Date.parse(station.observedAt) === observedTarget)}));
  } catch (error) {
    const diagnostic = providerErrorDiagnostic(error);
    const budgetRetryAt = (error as { nextRetryAt?: number })?.nextRetryAt;
    const authorizationBlocked = ['NOT_CONFIGURED','AUTHORIZATION_FAILED'].includes(diagnostic.failureReason);
    if (authorizationBlocked || Number.isFinite(budgetRetryAt)) {
      await saveCollectedCache(db, { key: ATTEMPT_KEY, type: 'CURRENT_SNOW_ATTEMPT',
        value: { authorizationBlocked, budgetTarget: requestedAt, budgetRetryAt } satisfies Attempt, updatedAt: now });
    }
    console.error(JSON.stringify({event:'current_snow_collection_failed',requestedAt,...diagnostic,authorizationBlocked}));
  }
}

export async function currentSnowFields(db: D1Database | undefined, location: NationwideLocation, now: Date): Promise<Partial<WeatherSnapshot>> {
  const record = await getCollectedCache<SnowSnapshot>(db,CURRENT_SNOW_CACHE_KEY);
  const coordinates = coordinatesForLocation(location);
  const unavailable = {snowDepthStatus:'UNAVAILABLE' as const,snowDepthProvider:'KMA_APIHUB_SNOW_TOTAL' as const};
  if (!coordinates || record?.status !== 'AVAILABLE' || !Array.isArray(record.value?.stations)) return unavailable;
  let nearest: SnowSnapshot['stations'][number] | undefined, distance = Infinity;
  for (const station of record.value.stations) {
    if (!snowStationIsFresh(station,now)) continue;
    const km = greatCircleDistanceKm(coordinates,station);
    if (km < distance) { nearest=station; distance=km; }
  }
  if (!nearest) return unavailable;
  return {snowDepthStatus:'AVAILABLE',snowDepthProvider:'KMA_APIHUB_SNOW_TOTAL',snowDepthCm:nearest.depthCm,
    snowDepthObservedAt:nearest.observedAt,snowDepthStationId:nearest.stationId,
    snowDepthStationName:nearest.stationName,snowDepthStationDistanceKm:Number(formatWeatherNumber(distance))};
}
