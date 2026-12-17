import { loadCollectionTargets } from './collectionTargets';
import { weatherDatabase } from '../database/weatherDatabase';
import { archiveSnowProbabilityForecasts } from '../services/snowProbabilityHistory';
import { collectNationwideAirQuality } from '../services/nationwideAirCache';
import { collectNationwideForecast } from '../services/nationwideForecastCache';
import { collectPointForecasts } from '../services/pointForecastCache';
import { collectNationwideUv, saveNationwideVisibility, NATIONAL_DAILY_KEY } from '../services/nationwideWeatherCache';
import { collectCurrentSnow } from '../services/currentSnowCache';
import { collectNationwideLivingIndices } from '../services/livingIndices';
import { apiHubBudgetedFetch } from '../services/apiHubFetch';
import type {
  OfficialRoadControl,
  RoadIceRisk,
  ServerEnv,
} from '../types';
import { marineWarningZoneIds } from '../regions/kmaMarineWarningZones';
import { landWarningRegionIds } from '../regions/landWarningRegions';
import {
  type EnvironmentalDataBundle,
  type NationwideAirQualitySnapshot,
} from '../providers/environmental/environmentalDataService';
import {
  AIRKOREA_PROVINCES,
  AirKoreaAirQualityProvider,
} from '../providers/air/airKoreaAirQualityProvider';
import {
  ultraShortKoreanIso,
  type UltraShortObservation,
} from '../providers/weather/kmaUltraShortObservationProvider';
import {
  observationsFromGridSnapshot,
  gridObservationKoreanIso,
  latestGridObservationTime,
} from '../providers/weather/kmaGridObservationProvider';
import {
  KmaPrecipitationObservationProvider,
  nationwidePrecipitationAtPoint,
} from '../providers/precipitation/precipitationObservationProvider';
import {
  getNationwidePrecipitation,
  saveNationwidePrecipitation,
} from '../database/nationwidePrecipitationRepository';
import {
  KmaWarningProvider,
  nearestWarningRegion,
  type KmaWarningRegionStation,
} from '../providers/warnings/kmaWarningProvider';
import {
  isRoadIceSeason,
  KmaRoadIceProvider,
  nearestRoadIceRisk,
  type RoadIceSegment,
} from '../providers/road/kmaRoadIceProvider';
import {
  itsRoadControlProviderFromEnvironment,
  nearestRoadControl,
  type RoadControlSnapshotItem,
} from '../providers/traffic/itsRoadControlProvider';
import {
  KmaHourlyObservationProvider,
} from '../providers/weather/kmaHourlyObservationProvider';
import { latestVisibilityKoreanHour } from '../providers/weather/visibility';
import { KmaDailyObservationProvider } from '../providers/weather/kmaDailyObservationProvider';
import {
  latestMidTermIssueTimes,
} from '../providers/weather/kmaMidTermProvider';
import {
  AirKoreaForecastProvider,
  nationwideAirForecastIsUsable,
  type NationwideAirForecast,
} from '../providers/air/airKoreaForecastProvider';
import {
  supportedKmaMidTermRegionIds,
} from '../regions/kmaMidTermRegionCatalog';
import { kmaGridCoordinates } from '../regions/kmaGridCoordinates';
import { mapWithConcurrency } from '../utils/concurrencyLimiter';
import {
  cacheRecordIsFresh,
  collectedSourceVersionIsCurrent,
  collectedCacheKey,
  getCollectedCache,
  saveCollectedCache,
  saveCollectedSourceVersion,
  type CollectedCacheRecord,
} from '../database/collectedWeatherRepository';
import {
  reserveMonthlyRequestBudget,
} from '../database/apiUsageRepository';
import { collectGridObservationSnapshot } from '../services/gridObservationCache';
import { hasFreshGridObservationSnapshot, readCurrentGridObservation } from '../database/gridObservationRepository';
import { collectAwsHourlyFallback } from '../services/awsHourlyFallback';
import { archiveActiveDailyHumidity } from '../services/dailyHumidityHistory';
import { providerErrorDiagnostic, safeErrorName } from '../observability/providerErrorDiagnostics';
import {
  claimPublicationAttempt,
  compactIssueToIso,
  FORECAST_RETRY_MS,
  HOURLY_OBSERVATION_RETRY_MINUTES,
  HOUR_MS,
  latestAirKoreaForecastIssue,
  latestRadarProductVersion,
  pollingWindowVersion,
  previousKoreanDate,
  scheduledPublicationAttempt,
} from './sourcePublicationSchedule';
import type {
  CollectedWarningBundle,
  CollectionTarget,
} from './collectionTypes';
import {
  hydrateResolvedMidTermForecast,
} from '../services/midTermForecastCache';

const ENVIRONMENTAL_MAX_AGE_MS = 60 * 60 * 1000;
const ENVIRONMENTAL_RETRY_INTERVAL_MS = 10 * 60 * 1000;
const RADAR_BYTES = 13_281_414;
const NATIONWIDE_ANALYSIS_BYTES = 16_793_608;
const ITS_MONTHLY_REQUEST_LIMIT = 9_000;

export interface WeatherCollectionOptions {
  now?: Date;
  collectCore?: boolean;
  collectRadar?: boolean;
  collectRoadIce?: boolean;
  collectActiveDetails?: boolean;
  collectHourlyObservations?: boolean;
  dailyObservationLookbackDays?: number;
  nationwideShardIndex?: number;
  forceSourceRefresh?: boolean;
}

export async function runWeatherCollectionJob(
  env: ServerEnv,
  options: WeatherCollectionOptions = {},
): Promise<void> {
  if (!weatherDatabase(env) || env.WEATHER_COLLECTION_ENABLED === 'false') return;
  const now = options.now ?? new Date();
  const targets = await loadCollectionTargets(env);
  const activeRegions = distinctRegions(targets);
  if (options.collectHourlyObservations ?? (options.collectCore !== false)) await runHourlySurfaceObservationJob(env, now);
  // 수집 단위는 전국 원본이다. 등록된 설치나 대표 격자 목록의 유무와 무관하다.
  if (options.collectCore !== false) {
    await collectUltraShortObservations(env, activeRegions, now, activeRegions);
    await archiveActiveDailyHumidity(weatherDatabase(env), now, activeRegions).catch(error =>
      logCollectionFailure('daily_humidity_archive', error));
    await collectNationwideAirQuality(env, now);
    await collectNationwideAirForecast(env, now);
    try { await collectNationwideUv(weatherDatabase(env), env.KMA_SERVICE_KEY, now); }
    catch (error) { logCollectionFailure('national_uv', error); }
    try { await collectNationwideLivingIndices(weatherDatabase(env), env.KMA_SERVICE_KEY, now); }
    catch (error) { logCollectionFailure('national_living_indices', error); }
    await collectSupportedMidTermForecasts(env, now);
    await collectWarnings(env, [], now);
    await collectRoadControls(env, [], now);
    await collectNationalDailyObservations(env, now, options.dailyObservationLookbackDays ?? 7);
    await collectNationwideForecast(weatherDatabase(env), env.KMA_APIHUB_KEY, now, env.KIM_RAIN_REPLACES_PCP, env.KIM_SNOW_REPLACES_SNO);
    try { await collectPointForecasts(weatherDatabase(env), env.KMA_SERVICE_KEY, now, activeRegions, env.KIM_RAIN_REPLACES_PCP, env.KIM_SNOW_REPLACES_SNO); }
    catch (error) { logCollectionFailure('point_forecast', error); }
    await archiveSnowProbabilityForecasts(weatherDatabase(env), now, activeRegions, env.KIM_RAIN_REPLACES_PCP, env.KIM_SNOW_REPLACES_SNO).catch(error =>
      logCollectionFailure('snow_probability_archive', error));
  } else {
    if (options.dailyObservationLookbackDays !== undefined) await collectNationalDailyObservations(env, now, options.dailyObservationLookbackDays);
  }
  if (options.collectRadar) await collectNationwidePrecipitation(env, [], now, false);
  if (options.collectRoadIce) await collectRoadIce(env, [], now, false);
}

export async function runHourlySurfaceObservationJob(env: ServerEnv, now = new Date()): Promise<void> {
  if (!weatherDatabase(env) || !env.KMA_APIHUB_KEY || env.WEATHER_COLLECTION_ENABLED === 'false' ||
      now.getUTCMinutes() % HOURLY_OBSERVATION_RETRY_MINUTES !== 0) return;
  await Promise.all([
    collectCurrentVisibility(env, now),
    collectCurrentSnow(weatherDatabase(env), env.KMA_APIHUB_KEY, now),
  ]);
}

export async function runCurrentObservationCollectionJob(
  env: ServerEnv,
  now = new Date(),
): Promise<void> {
  if (!weatherDatabase(env) || !env.KMA_APIHUB_KEY || env.WEATHER_COLLECTION_ENABLED === 'false') return;
  const db = weatherDatabase(env);
  const active = distinctRegions(await loadCollectionTargets(env));
  if (await hasFreshGridObservationSnapshot(db, now)) {
    if (!active.length) return;
    const observations = await Promise.all(active.map(({nx, ny}) => readCurrentGridObservation(db, nx, ny, now)));
    if (observations.every(Boolean)) return;
  }
  await collectAwsHourlyFallback(db, env.KMA_APIHUB_KEY, now)
    .catch((error) => logCollectionFailure('aws_hourly_fallback', error));
}

export async function runGridObservationRetryJob(env: ServerEnv, now = new Date()): Promise<void> {
  if (!weatherDatabase(env) || !env.KMA_APIHUB_KEY || env.WEATHER_COLLECTION_ENABLED === 'false') return;
  const minute = now.getUTCMinutes();
  if (minute % 2 !== 0 || minute % 10 === 0) return;
  await collectGridObservationWindow(env, distinctRegions(await loadCollectionTargets(env)), now, true);
}

export async function collectSupportedMidTermForecasts(
  env: ServerEnv,
  now = new Date(),
): Promise<void> {
  const expectedIssue = latestMidTermIssueTimes(new Date(now.getTime() - FORECAST_RETRY_MS), 1)[0];
  const attempt = scheduledPublicationAttempt(expectedIssue, now, 24, 10);
  const sourceVersion = `DATA_GO_KR:${expectedIssue}`;
  if (!attempt || await collectedSourceVersionIsCurrent(
    weatherDatabase(env),
    'KMA_MID_TERM_SUPPORTED_REGIONS',
    sourceVersion,
  ) || !await claimPublicationAttempt(weatherDatabase(env), 'MID_TERM_COLLECTION_' + expectedIssue, attempt, now)) return;

  const regions = supportedKmaMidTermRegionIds();
  let completed = 0;
  let stopped = false;
  await mapWithConcurrency(regions, 4, async (region) => {
    if (stopped) return;
    try {
      const hydrated = await hydrateResolvedMidTermForecast({
        db: weatherDatabase(env),
        serviceKey: env.KMA_SERVICE_KEY,
        region,
        now,
        collection: { issue: expectedIssue, attempt },
      });
      if (hydrated.issueTime === expectedIssue && hydrated.days.length > 0) {
        completed += 1;
      }
    } catch (error) {
      const diagnostic = providerErrorDiagnostic(error);
      if (['NOT_CONFIGURED', 'AUTHORIZATION_FAILED', 'QUOTA_EXCEEDED', 'RATE_LIMITED', 'BUDGET_EXHAUSTED'].includes(diagnostic.failureReason)) stopped = true;
      console.error(JSON.stringify({ event: 'mid_term_region_collection_failed',
        regionId: region.temperatureRegionId, ...diagnostic }));
    }
  });
  console.log(JSON.stringify({
    event: 'mid_term_supported_regions_collected',
    expectedIssue,
    completed,
    total: regions.length,
    provider: 'KMA_DATA_GO_KR',
    stopped,
  }));
  if (completed === regions.length) {
    await saveCollectedSourceVersion(
      weatherDatabase(env),
      'KMA_MID_TERM_SUPPORTED_REGIONS',
      sourceVersion,
      now,
    );
  }
}


async function collectNationwideAirForecast(
  env: ServerEnv,
  now: Date,
  forceRefresh = false,
): Promise<NationwideAirForecast | null> {
  const key = collectedCacheKey.nationwideAirForecast;
  const cached = await getCollectedCache<NationwideAirForecast>(weatherDatabase(env), key);
  const issue = latestAirKoreaForecastIssue(now);
  if (!forceRefresh && cached?.status === 'AVAILABLE' &&
      nationwideAirForecastIsUsable(cached.value, now)) return cached.value;
  const attempt = scheduledPublicationAttempt(issue, now, 6);
  if (!attempt || !await claimPublicationAttempt(weatherDatabase(env), 'AIR_FORECAST_ATTEMPT_' + issue, attempt, now)) {
    return cached?.value ?? null;
  }
  try {
    const areas = await new AirKoreaForecastProvider({
      serviceKey: env.KMA_SERVICE_KEY, now: () => now,
    }).getForecastsByAreas();
    if (Object.values(areas).every((value) => value.length === 0)) {
      throw new Error('AirKorea returned no nationwide forecast');
    }
    const snapshot = { issue, areas };
    await saveCollectedCache(weatherDatabase(env), {
      key, type: 'COLLECTED_NATIONWIDE_AIR_FORECAST',
      value: snapshot, updatedAt: now,
    });
    return snapshot;
  } catch (error) {
    logCollectionFailure('nationwide_air_forecast', error);
    return cached?.value ?? null;
  }
}

export function shouldRefreshEnvironmentalRecord(
  record: CollectedCacheRecord<EnvironmentalDataBundle> | null,
  now = new Date(),
): boolean {
  if (!record) return true;
  const updatedAt = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedAt)) return true;
  const hasTemporaryFailure = Object.values(record.value.sources ?? {}).some(
    ({ state }) => state === 'STALE' || state === 'UNAVAILABLE',
  );
  const maxAgeMs = hasTemporaryFailure
    ? ENVIRONMENTAL_RETRY_INTERVAL_MS
    : ENVIRONMENTAL_MAX_AGE_MS;
  return now.getTime() - updatedAt >= maxAgeMs;
}

export async function collectWarnings(
  env: ServerEnv,
  regions: CollectionTarget[],
  now: Date,
  forceSourceRefresh = false,
): Promise<void> {
  if (!env.KMA_APIHUB_KEY) return;
  const sourceVersion = pollingWindowVersion(now, 30);
  if (!forceSourceRefresh && await collectedSourceVersionIsCurrent(
    weatherDatabase(env), 'WARNING_30_MINUTES', sourceVersion,
  )) return;

  const provider = new KmaWarningProvider({ serviceKey: env.KMA_APIHUB_KEY, timeoutMs: 30_000,
    fetcher: apiHubBudgetedFetch({ clock: () => new Date(), db: weatherDatabase(env), provider: 'WARNING', now, maxBytes: 1_000_000, sourceVersion }) });
  try {
    const cachedStations = await getCollectedCache<KmaWarningRegionStation[]>(
      weatherDatabase(env), collectedCacheKey.warningStations,
    );
    let stations = cachedStations?.value;
    if (!cacheRecordIsFresh(cachedStations, 24 * 60 * 60 * 1000, now)) {
      stations = await provider.getRegionStations();
      await saveCollectedCache(weatherDatabase(env), {
        key: collectedCacheKey.warningStations,
        type: 'COLLECTED_WARNING_STATIONS',
        value: stations,
        updatedAt: now,
      });
    }
    if (!stations?.length) throw new Error('KMA warning region mapping is empty');
    const ids = [...new Set([...stations.map(station => station.regionId), ...landWarningRegionIds, ...marineWarningZoneIds])];
    const warnings = (await provider.getActiveForRegions(ids))
      .filter((warning) => !warning.regionId.startsWith('S') || warning.typeCode === 'V');
    await saveCollectedCache(weatherDatabase(env), {
      key: collectedCacheKey.warningSnapshot,
      type: 'COLLECTED_WARNING_SNAPSHOT',
      value: { stations, warnings, marineCoverage: true },
      updatedAt: now,
    });
    await mapWithConcurrency(regions, 12, async (region) => {
      const coordinates = region.latitude !== undefined && region.longitude !== undefined
        ? { latitude: region.latitude, longitude: region.longitude }
        : kmaGridCoordinates(region.nx, region.ny);
      if (!coordinates) return;
      const match = nearestWarningRegion(
        stations, coordinates.latitude, coordinates.longitude,
      );
      await saveCollectedCache(weatherDatabase(env), {
        key: collectedCacheKey.warning(region.nx, region.ny),
        type: 'COLLECTED_WARNING',
        value: {
          warnings: warnings.filter((warning) => warning.regionId === match.regionId),
          regionName: match.regionName,
        } satisfies CollectedWarningBundle,
        nx: region.nx,
        ny: region.ny,
        updatedAt: now,
      });
    });
    await saveCollectedSourceVersion(
      weatherDatabase(env), 'WARNING_30_MINUTES', sourceVersion, now,
    );
  } catch (error) {
    logCollectionFailure('warning', error);
  }
}

async function collectUltraShortObservations(
  env: ServerEnv,
  regions: readonly CollectionTarget[],
  now: Date,
  activeRegions: readonly CollectionTarget[] = [],
): Promise<void> {
  if (!env.KMA_APIHUB_KEY) return;
  const targetClock = latestGridObservationTime(now, 20);
  const expectedObservedAt = gridObservationKoreanIso(targetClock);
  const latest = await collectGridObservationWindow(env, regions, now);
  const exact = latest ? observationsFromGridSnapshot(latest, regions) : new Map<string, UltraShortObservation>();
  const pending = regions.filter(({ nx, ny }) => !exact.has(`${nx}:${ny}`));
  let stored = 0;
  const missing: string[] = [];
  const expiredActive: string[] = [];
  const activeKeys = new Set(activeRegions.map(({ nx, ny }) => `${nx}:${ny}`));
  for (const region of regions) {
    const key = `${region.nx}:${region.ny}`;
    const value = exact.get(key);
    const record = value ? { value, status: 'AVAILABLE' as const, updatedAt: now.toISOString() }
      : await readCurrentGridObservation(weatherDatabase(env), region.nx, region.ny, now);
    if (!record) {
      missing.push(key);
      if (activeKeys.has(key)) expiredActive.push(key);
      continue;
    }
    // 기존 키는 알림·프리워밍과의 호환용이다. 모든 GPS 조회의 원본은 전국 스냅샷이다.
    await saveCollectedCache(weatherDatabase(env), {
      key: collectedCacheKey.ultraShortObservation(region.nx, region.ny),
      type: 'COLLECTED_ULTRA_SHORT', value: record.value,
      nx: region.nx, ny: region.ny, updatedAt: now,
    });
    stored += 1;
  }
  console.log(JSON.stringify({ event: 'current_observation_collection_completed',
    targetObservedAt: expectedObservedAt, regions: regions.length, pending: pending.length,
    latestGridCount: exact.size, previousGridCount: stored - exact.size, stored,
    missing: missing.length, missingSample: missing.slice(0, 10),
    activeMissing: missing.filter((key) => activeKeys.has(key)).slice(0, 50) }));
  if (expiredActive.length > 0) console.error(JSON.stringify({
    event: 'current_observation_freshness_breached', targetObservedAt: expectedObservedAt,
    count: expiredActive.length, grids: expiredActive.slice(0, 50) }));
}

async function collectGridObservationWindow(
  env: ServerEnv, regions: readonly CollectionTarget[], now: Date, fastRetry = false,
) {
  const clock = latestGridObservationTime(now, 20);
  const input = { db: weatherDatabase(env), serviceKey: env.KMA_APIHUB_KEY, now, scheduledGrids: regions, fastRetry };
  // 두 날짜가 동일한 10분 수집 구간을 사용하고, 한쪽 지연이 다른 쪽을 막지 않는다.
  const [current] = await Promise.all([
    collectGridObservationSnapshot({ ...input, clock, requiredOnly: fastRetry }),
    collectGridObservationSnapshot({
      ...input, clock: new Date(clock.getTime() - 24 * HOUR_MS), historical: true, requiredOnly: true,
    }),
  ]);
  return current;
}

async function collectNationwidePrecipitation(
  env: ServerEnv,
  locations: Array<{ latitude: number; longitude: number }>,
  now: Date,
  forceSourceRefresh: boolean,
): Promise<boolean> {
  // Winter road-ice archives share the same daily APIHub byte allowance.
  if (!forceSourceRefresh &&
      now.getUTCMinutes() % 30 < 15 &&
      await getNationwidePrecipitation(weatherDatabase(env), now) !== null) return true;
  const sourceVersion = latestRadarProductVersion(now);
  if (!forceSourceRefresh && await collectedSourceVersionIsCurrent(
    weatherDatabase(env),
    'NATIONWIDE_PRECIPITATION_15_MINUTES',
    sourceVersion,
  )) return await getNationwidePrecipitation(weatherDatabase(env), now) !== null;
  if (!await claimPublicationAttempt(weatherDatabase(env), 'RADAR_ATTEMPT_' + sourceVersion,
    new Date(compactIssueToIso(sourceVersion)), now)) return false;
  try {
    const snapshot = await new KmaPrecipitationObservationProvider({
      serviceKey: env.KMA_APIHUB_KEY!,
      fetcher: apiHubBudgetedFetch({ clock: () => new Date(), db: weatherDatabase(env), provider: 'NATIONWIDE_ANALYSIS_AND_RADAR', now, sourceVersion,
        maxBytes: NATIONWIDE_ANALYSIS_BYTES + RADAR_BYTES }),
      now: () => now,
      timeoutMs: 30_000,
      attempts: 1,
    }).getNationwideSnapshot(new Date(compactIssueToIso(sourceVersion)));
    await saveNationwidePrecipitation(weatherDatabase(env), snapshot, now);
    for (const location of locations) {
      try {
        const value = nationwidePrecipitationAtPoint(
          snapshot,
          location.latitude,
          location.longitude,
        );
        await saveCollectedCache(weatherDatabase(env), {
          key: collectedCacheKey.precipitation(location.latitude, location.longitude),
          type: 'COLLECTED_PRECIPITATION',
          value,
          updatedAt: now,
        });
      } catch (error) {
        logCollectionFailure('precipitation_location', error);
      }
    }
    await saveCollectedSourceVersion(
      weatherDatabase(env),
      'NATIONWIDE_PRECIPITATION_15_MINUTES',
      sourceVersion,
      now,
    );
    return true;
  } catch (error) {
    logCollectionFailure('nationwide_precipitation', error);
    return false;
  }
}

async function collectRoadIce(
  env: ServerEnv,
  locations: Array<{ latitude: number; longitude: number }>,
  now: Date,
  forceSourceRefresh = false,
): Promise<void> {
  if (!env.KMA_APIHUB_KEY || !isRoadIceSeason(now)) return;
  const sourceVersion = pollingWindowVersion(now, 30);
  if (!forceSourceRefresh && await collectedSourceVersionIsCurrent(
    weatherDatabase(env),
    'ROAD_ICE_30_MINUTES',
    sourceVersion,
  )) return;
  try {
    const segments = await new KmaRoadIceProvider({
      serviceKey: env.KMA_APIHUB_KEY, timeoutMs: 30_000,
      fetcher: apiHubBudgetedFetch({ clock: () => new Date(), db: weatherDatabase(env), provider: 'ROAD_ICE', now, sourceVersion, maxBytes: 2_100_000 }),
      now: () => now,
    }).getRiskSegments();
    await saveCollectedCache<RoadIceSegment[]>(weatherDatabase(env), {
      key: collectedCacheKey.roadIceSnapshot,
      type: 'COLLECTED_ROAD_ICE_SNAPSHOT',
      value: segments,
      updatedAt: now,
    });
    await Promise.all(locations.map((location, index) => saveCollectedCache<RoadIceRisk | null>(
      weatherDatabase(env),
      {
        key: collectedCacheKey.roadIce(location.latitude, location.longitude),
        type: 'COLLECTED_ROAD_ICE',
        value: nearestRoadIceRisk(segments, location.latitude, location.longitude) ?? null,
        updatedAt: now,
      },
    )));
    await saveCollectedSourceVersion(
      weatherDatabase(env),
      'ROAD_ICE_30_MINUTES',
      sourceVersion,
      now,
    );
  } catch (error) {
    logCollectionFailure('road_ice', error);
  }
}

async function collectRoadControls(
  env: ServerEnv,
  locations: Array<{ latitude: number; longitude: number }>,
  now: Date,
  forceSourceRefresh = false,
): Promise<void> {
  const provider = itsRoadControlProviderFromEnvironment(env);
  if (!provider) return;
  const sourceVersion = pollingWindowVersion(now, 10);
  if (!forceSourceRefresh && await collectedSourceVersionIsCurrent(
    weatherDatabase(env),
    'ROAD_CONTROL_10_MINUTES',
    sourceVersion,
  )) return;
  if (!await reserveMonthlyRequestBudget(
    weatherDatabase(env),
    'ITS_ROAD_CONTROL',
    1,
    ITS_MONTHLY_REQUEST_LIMIT,
    now,
  )) return;
  try {
    const snapshot = await provider.getActiveControlSnapshot();
    await saveCollectedCache<RoadControlSnapshotItem[]>(weatherDatabase(env), {
      key: collectedCacheKey.roadControlSnapshot,
      type: 'COLLECTED_ROAD_CONTROL_SNAPSHOT',
      value: snapshot,
      updatedAt: now,
    });
    await Promise.all(locations.map((location) => {
      const value = nearestRoadControl(snapshot, location);
      return saveCollectedCache<OfficialRoadControl | null>(weatherDatabase(env), {
        key: collectedCacheKey.roadControl(location.latitude, location.longitude),
        type: 'COLLECTED_ROAD_CONTROL',
        value: value ?? null,
        updatedAt: now,
      });
    }));
    await saveCollectedSourceVersion(
      weatherDatabase(env),
      'ROAD_CONTROL_10_MINUTES',
      sourceVersion,
      now,
    );
  } catch (error) {
    logCollectionFailure('road_control', error);
  }
}

async function collectCurrentVisibility(
  env: ServerEnv,
  now: Date,
): Promise<void> {
  const db = weatherDatabase(env);
  const currentHour = latestVisibilityKoreanHour(now);
  const sourceVersion = ultraShortKoreanIso(currentHour);
  if (await collectedSourceVersionIsCurrent(db, 'ASOS_VISIBILITY_HOURLY', sourceVersion)) return;
  const attemptKey = 'VISIBILITY_ATTEMPT_' + sourceVersion;
  const window = new Date(pollingWindowVersion(now, HOURLY_OBSERVATION_RETRY_MINUTES));
  if (!await claimPublicationAttempt(db, attemptKey, window, now)) return;
  try {
    const provider = new KmaHourlyObservationProvider({
      serviceKey: env.KMA_APIHUB_KEY,
      timeoutMs: 30_000,
      fetcher: apiHubBudgetedFetch({ clock: () => new Date(), db, provider: 'ASOS_VISIBILITY', now, sourceVersion, maxBytes: 512_000 }),
      now: () => now,
    });
    const current = await provider.getObservationsAt(currentHour, {
      includeVisibility: true,
    });
    if (!current.stations.some(station => (station.visibilityMeters ?? -1) >= 0)) {
      throw new Error('KMA visibility has no usable data');
    }
    await saveNationwideVisibility(db, current, now);
    await saveCollectedSourceVersion(db, 'ASOS_VISIBILITY_HOURLY', sourceVersion, now);
  } catch (error) {
    logCollectionFailure('visibility', error);
    const retryAt = (error as { nextRetryAt?: number })?.nextRetryAt ?? NaN;
    const authorizationFailed = providerErrorDiagnostic(error).failureReason === 'AUTHORIZATION_FAILED';
    if (Number.isFinite(retryAt) || authorizationFailed) {
      const nextHour = Date.parse(sourceVersion) + 2 * HOUR_MS;
      await saveCollectedCache(db, { key: attemptKey, type: 'NATIONAL_SOURCE_LEASE', value: {},
        updatedAt: new Date(Number.isFinite(retryAt) ? retryAt : nextHour) });
    }
  }
}

async function collectNationalDailyObservations(env: ServerEnv, now: Date, lookbackDays: number): Promise<void> {
  if (!env.KMA_APIHUB_KEY) return;
  const dates = recentCompletedKoreanDates(now, Math.min(7, lookbackDays));
  if (!dates.length) return;
  const end = dates[dates.length - 1];
  try {
    const cached = await getCollectedCache<import('../providers/weather/kmaDailyObservationProvider').NationwideDailySnapshot>(weatherDatabase(env), NATIONAL_DAILY_KEY);
    if (await collectedSourceVersionIsCurrent(weatherDatabase(env), 'AWS_DAILY', end) &&
        dates.every(date => cached?.value.metricAvailability?.[date]?.ws_max)) return;
    const knownDates = new Set(cached?.value.settledDates ?? cached?.value.completedDates ?? []);
    const missingDates = dates.filter((date) => !knownDates.has(date) ||
      !cached?.value.metricAvailability?.[date]?.ws_max);
    if (!missingDates.length) return;
    const dailyProvider = new KmaDailyObservationProvider({ serviceKey: env.KMA_APIHUB_KEY, timeoutMs: 30_000,
      fetcher: apiHubBudgetedFetch({ clock: () => new Date(), db: weatherDatabase(env), provider: 'AWS_DAILY', now, sourceVersion: end, maxBytes: 2_048_000 })
    });
    const startDate = compactCalendarDate(missingDates[0]);
    const endDate = compactCalendarDate(end);
    const incoming = cached?.value.metricAvailability
      ? await dailyProvider.getNationwide(startDate,endDate,cached.value)
      : await dailyProvider.getNationwide(startDate,endDate);
    const stations = new Map((cached?.value.stations ?? []).filter((station) => dates.includes(station.date))
      .map((station) => [`${station.date}:${station.stationId}`, station]));
    for (const station of incoming.stations) {
      const id = `${station.date}:${station.stationId}`;
      stations.set(id, { ...stations.get(id), ...station });
    }
    const completedDates = [...new Set([...(cached?.value.completedDates ?? []), ...(incoming.completedDates ?? [])])].filter((date) => dates.includes(date));
    const settledDates = [...new Set([...knownDates,...(incoming.settledDates ?? incoming.completedDates ?? [])])].filter(date => dates.includes(date));
    const metricAvailability = {...cached?.value.metricAvailability,...incoming.metricAvailability};
    const value = { ...incoming, stations: [...stations.values()], completedDates,settledDates,metricAvailability };
    await saveCollectedCache(weatherDatabase(env), { key: NATIONAL_DAILY_KEY, type: 'COLLECTED_NATIONWIDE_DAILY', value, updatedAt: now });
    if (dates.every((date) => settledDates.includes(compactCalendarDate(date)))) {
      await saveCollectedSourceVersion(weatherDatabase(env), 'AWS_DAILY', end, now);
    }
  } catch (error) { logCollectionFailure('national_daily_observation', error); }
}

function recentCompletedKoreanDates(now: Date, lookbackDays: number): string[] {
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1 || lookbackDays > 7) {
    throw new RangeError('Daily observation lookback must be between 1 and 7 days');
  }
  const endDate = previousKoreanDate(now);
  const end = new Date(`${endDate}T00:00:00Z`).getTime();
  return Array.from({ length: lookbackDays }, (_, index) =>
    new Date(end - (lookbackDays - index - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10),
  );
}

function compactCalendarDate(value: string): string {
  return /^\d{8}$/.test(value)
    ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
    : value;
}

function distinctRegions(targets: CollectionTarget[]): CollectionTarget[] {
  return [...new Map(targets.map((target) => [
    `${target.nx}_${target.ny}`,
    { ...target },
  ])).values()];
}

function logCollectionFailure(
  source: string,
  error: unknown,
  context: Record<string, unknown> = {},
): void {
  console.error(JSON.stringify({
    event: 'weather_collection_failed',
    source,
    ...context,
    error: safeErrorName(error),
    ...providerErrorDiagnostic(error),
  }));
}
