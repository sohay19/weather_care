import { weatherDatabase } from '../database/weatherDatabase';
import { formatWeatherNumber } from '../utils/weatherNumber';
import { readNationwideRegion, readNationwideWeekly, readNationwideVisibility } from '../services/nationwideWeatherCache';
import { KIM_HOUR_MS, kimRainForLocation, withKimGlobalRainWeek, withKimRainTimeline, withKimRainWeek } from '../services/kimLocalRain';
import { kimSnowForDay, kimSnowForLocation, withKimSnowTimeline } from '../services/kimSnow';
import { currentSnowFields } from '../services/currentSnowCache';
import { currentUvFields } from '../services/currentUvCache';
import { readTodayLivingIndices } from '../services/livingIndices';
import { withLivingIndexAdvice, ventilationAdvice } from '../services/livingIndexAdvice';
import { readSnowDepthHistory } from '../services/snowDepthHistory';
import { assessPipeFreeze, pipeFreezeMessage } from '../services/pipeFreezeAdvice';
import { readCachedMidTermForecast } from '../services/midTermForecastCache';
import { currentGridObservationIsUsable } from '../database/gridObservationRepository';
import { isCurrentAwsHour, readCurrentWeatherObservation } from '../services/awsHourlyFallback';
import { Hono } from 'hono';
import {
  enrichForecastWithEnvironmentalData,
} from '../providers/environmental/environmentalDataService';
import { installationOwnerHash } from '../security/installationAccess';
import {
  NotificationSettings,
  CurrentPrecipitationObservation,
  OfficialRoadControl,
  RoadIceRisk,
  Recommendation,
  TodayWeatherResponse,
  WeatherMessagePart,
  WeatherSnapshot,
} from '../types';
import {
  DailyWeatherForecast,
  WeatherForecast,
} from '../providers/weather/weatherProvider';
import {
  DECISION_VERSION,
  runWeatherRuleEngine,
  runWeatherRuleEngineForHourly,
} from '../rules/weatherRuleEngine';
import { runLifestyleWeatherEngine } from '../lifestyle/lifestyleWeatherEngine';
import {
  enabledRecommendationTypes,
  PREPARATION_RECOMMENDATION_CATALOG,
  TIERED_PREPARATION_CATALOG,
  DRYNESS_PREPARATION_CATALOG,
  runRecommendationEngine,
} from '../recommendations/recommendationEngine';
import { coordinatesFromQuery, regionFromQuery } from '../utils';
import { CATALOG_VERSION } from '../recommendations/recommendationTemplates';
import { buildWeatherBriefResult } from '../presentation/weatherBrief';
import { preparationsForWindow } from '../recommendations/preparationPolicy';
import {
  buildEnvironmentalDataStatusMessages,
  buildLifestyleMessages,
} from '../presentation/lifestyleMessages';
import {
  regionMetadataForGrid,
  regionName,
} from '../regions/regionCatalog';
import {
  defaultNotificationSettings,
  getNotificationSettings,
} from '../database/notificationSettingsRepository';
import { buildCurrentPrecipitationMessage } from '../presentation/currentPrecipitationMessage';
import { nationwidePrecipitationAtPoint } from '../providers/precipitation/precipitationObservationProvider';
import { getNationwidePrecipitation } from '../database/nationwidePrecipitationRepository';
import {
  nearestRoadControl,
  type RoadControlSnapshotItem,
} from '../providers/traffic/itsRoadControlProvider';
import { buildActiveWarningMessages } from '../presentation/officialWarningMessages';
import {
  nearestWarningRegion,
  type KmaWarningRegionStation,
  type OfficialWeatherWarning,
} from '../providers/warnings/kmaWarningProvider';
import { buildRoadIceMessage } from '../presentation/roadIceMessage';
import {
  isRoadIceSeason,
  nearestRoadIceRisk,
  type RoadIceSegment,
} from '../providers/road/kmaRoadIceProvider';
import { buildRoadControlMessage } from '../presentation/roadControlMessage';
import { safeErrorName } from '../observability/providerErrorDiagnostics';
import {
  todayWeatherAccessFields,
  type WeatherAccessEnv,
} from '../observability/weatherAccessLog';
import { buildDrynessMessages } from '../presentation/drynessMessage';
import { defaultRuleConfig } from '../config/ruleConfig';
import { precipitationPeriod, precipitationLabel, koreaDate, precipitationOnlySnapshot,
  withoutPrecipitation } from '../rules/precipitationWindows';
import type { UvForecast } from '../providers/uv/uvProvider';
import type { DailyAirQualityForecastAtDate } from '../providers/air/airKoreaForecastProvider';
import { readCollectedAirForecast } from '../providers/air/airKoreaForecastProvider';
import {
  currentKoreanCalendarWeek,
  koreanCalendarDate,
  getWeeklyForecastRecords,
  saveWeeklyForecastRecords,
} from '../database/weeklyForecastRepository';
import {
  cacheRecordIsFresh,
  collectedCacheKey,
  getCollectedCache,
  saveCollectedCache,
  type CollectedCacheRecord,
} from '../database/collectedWeatherRepository';
import type {
  CollectedWarningBundle,
  CollectedWeeklyBundle,
} from '../collection/collectionTypes';
import { kmaGridCoordinates } from '../regions/kmaGridCoordinates';
import { administrativeAreaForLocation, displayAdministrativeName, type NationwideLocation } from '../regions/nationwideLocation';
import { resolveSavedLocation } from '../regions/resolvedLocation';
import { enrichForecastWithVisibility } from '../providers/weather/visibility';
import { calculateApparentTemperatureForConditions, weatherLabel } from '../providers/weather/kmaWeatherProvider';
import { calculateSunTimes } from '../presentation/sunTimes';
import { readObservedDailyHumidity } from '../services/dailyHumidityHistory';
import { readDailyAirQualityObservation } from '../services/airQualityHistory';
import type { NationwideAirQualitySnapshot } from '../providers/environmental/environmentalDataService';
import type { AirStationCatalog } from '../providers/air/airKoreaAirQualityProvider';
import {
  ultraShortApparentTemperatureDetails,
  type UltraShortObservation,
} from '../providers/weather/kmaUltraShortObservationProvider';
import { buildHomeWidgetSnapshot } from '../presentation/homeWidgetSnapshot';
import {
  type MidTermCacheStatus,
} from '../services/midTermForecastCache';
import {
  resolveKmaMidTermLocation,
} from '../regions/kmaMidTermRegionCatalog';

const router = new Hono<WeatherAccessEnv>();
router.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  await next();
});
const TODAY_OPTIONAL_PROVIDER_BUDGET_MS = 3_500;
const GRID_OBSERVATION_DELAYED_AGE_MS = 30 * 60 * 1000;
const AWS_OBSERVATION_DELAYED_AGE_MS = 65 * 60 * 1000;
// A cold 13 MB radar composite regularly needs more than the shared 3.5 s
// optional-source deadline. Keep it within the app's 20 s API timeout.
const CURRENT_PRECIPITATION_PROVIDER_BUDGET_MS = 8_000;

interface TimedResult<T> {
  value: T;
  timedOut: boolean;
}

interface OptionalProviderTimeouts {
  precipitation: boolean;
  warning: boolean;
  roadIce: boolean;
  roadControl: boolean;
}

router.get('/main', async (c) => {
  const adminCode = c.req.query('adminCode') ?? c.req.query('regionCode');
  const requestedRegionName = c.req.query('regionName');
  const { nx, ny } = regionFromQuery(c.req.query('nx'), c.req.query('ny'));
  const requestedCoordinates = coordinatesFromQuery(c.req.query('latitude'), c.req.query('longitude'));
  const coordinates = requestedCoordinates ?? kmaGridCoordinates(nx, ny);
  let location: NationwideLocation = { nx, ny, adminCode, regionName: requestedRegionName, coordinates: requestedCoordinates };
  const locationKey = briefingLocationKey(
    nx,
    ny,
    c.req.query('adminCode') ?? c.req.query('regionCode'),
    c.req.query('regionName'),
  );

  try {
    const generatedAt = new Date();
    location = await resolveSavedLocation(weatherDatabase(c.env), location, generatedAt);
    const [collected, weekly, visibilityRecord, ultraShortRecord] = await Promise.all([
      readNationwideRegion(weatherDatabase(c.env), location, generatedAt, { rain: c.env }),
      getCollectedCache<CollectedWeeklyBundle>(
        weatherDatabase(c.env),
        collectedCacheKey.weekly(nx, ny),
      ),
      readNationwideVisibility(weatherDatabase(c.env), location, generatedAt).then((value) => value ? { value } : null),
      readCurrentWeatherObservation(weatherDatabase(c.env), nx, ny, generatedAt, requestedCoordinates),
    ]);
    if (!collected || collected.status !== 'AVAILABLE') {
      c.set('weatherAccessFields', { errorCode: 'WEATHER_CACHE_NOT_READY' });
      return c.json({ error: 'WEATHER_CACHE_NOT_READY' }, 503);
    }
    const environmentalData = collected.value.environmental;
    const forecast = enrichForecastWithVisibility(
      enrichForecastWithEnvironmentalData(
        forecastForCurrentHour(collected.value.forecast, generatedAt), environmentalData,
      ),
      visibilityRecord?.value,
      generatedAt,
    );
    const current = currentFromUltraShortObservation(
      forecast.current,
      ultraShortRecord,
      generatedAt,
    );
    const livingIndices = await readTodayLivingIndices(weatherDatabase(c.env), location, generatedAt);
    const responseForecast = withLivingIndexAdvice({ ...forecast, current }, livingIndices, generatedAt);
    const airForecast = await readCollectedAirForecast(weatherDatabase(c.env), nx, ny,
      weekly?.status === 'AVAILABLE' ? weekly.value.airQuality : [], generatedAt,
      location.adminCode, location.regionName);
    const sunTimes = sunTimesForRequest(generatedAt, nx, ny, coordinates);
    const brief = buildWeatherBriefResult(responseForecast, {
      regionKey: locationKey,
      now: generatedAt,
      ...sunTimes,
    });
    const response: TodayWeatherResponse = {
      dataSource: current.dataRole === 'OBSERVATION'
        ? `${forecast.dataSource} · ${currentObservationSourceLabel(current)} · 서버 중앙 수집`
        : `${forecast.dataSource} · 서버 중앙 수집`,
      region: { nx, ny, name: location.regionName ?? '현재 위치' },
      brief: brief.text,
      briefExpiresAt: brief.expiresAt,
      briefing: brief.intent,
      briefingTimeline: brief.timeline,
      ...sunTimes,
      current,
      nextForecast: nextForecastSnapshot(responseForecast.hourly, generatedAt, airForecast) ?? forecast.current,
      livingIndices,
      hourly: [],
      recommendations: [],
      lifestyleMessages: [],
      dataStatusMessages: [],
      timeline: [],
      environmentalSources: environmentalData.sources,
      decisionVersion: DECISION_VERSION,
      catalogVersion: CATALOG_VERSION,
      generatedAt: generatedAt.toISOString(),
    };

    c.set('weatherAccessFields', todayWeatherAccessFields(
      response, collected.updatedAt, collected.value.forecast,
    ));
    return c.json(response);
  } catch (error) {
    console.error(JSON.stringify({ event: 'main_weather_cache_failed', error: safeErrorName(error) }));
    c.set('weatherAccessFields', { errorCode: 'WEATHER_CACHE_UNAVAILABLE' });
    return c.json({ error: 'WEATHER_CACHE_UNAVAILABLE' }, 503);
  }
});

router.get('/today', async (c) => {
  const { nx, ny } = regionFromQuery(c.req.query('nx'), c.req.query('ny'));
  const locationKey = briefingLocationKey(
    nx,
    ny,
    c.req.query('adminCode') ?? c.req.query('regionCode'),
    c.req.query('regionName'),
  );
  const expandedPreparations = supportsExpandedPreparations(
    c.req.query('recommendationCatalog'),
  );
  const drynessPreparations = c.req.query('recommendationCatalog') === DRYNESS_PREPARATION_CATALOG;
  const tieredPreparations = drynessPreparations || c.req.query('recommendationCatalog') === TIERED_PREPARATION_CATALOG;
  const requestedCoordinates = coordinatesFromQuery(
    c.req.query('latitude'),
    c.req.query('longitude'),
  );
  const coordinates = requestedCoordinates ?? kmaGridCoordinates(nx, ny);
  const adminCode = c.req.query('adminCode') ?? c.req.query('regionCode');
  const requestedRegionName = c.req.query('regionName');
  let location: NationwideLocation = { nx, ny, adminCode, regionName: requestedRegionName, coordinates: requestedCoordinates };
  try {
    const generatedAt = new Date();
    location = await resolveSavedLocation(weatherDatabase(c.env), location, generatedAt);
    const roadIceInSeason = isRoadIceSeason(generatedAt);
    const region = regionMetadataForGrid(nx, ny);
    const [regionRecord, settings, precisePrecipitationRecord, warningRecord,
      warningSnapshotRecord,
      roadIceRecord, roadIceSnapshotRecord, preciseRoadControlRecord, weeklyRecord,
      visibilityRecord, ultraShortRecord, nationwidePrecipitation,
      roadControlSnapshotRecord, snowFields, uvFields] = await Promise.all([
      readNationwideRegion(weatherDatabase(c.env), location, generatedAt, { includeTodayTimeline: true, rain: c.env }),
      settingsForRequest(
      c.env.DB,
      c.req.query('installationId'),
      c.req.header('Authorization'),
      c.req.query('widgetSettings'),
      ),
      coordinates
        ? getCollectedCache<CurrentPrecipitationObservation>(
            weatherDatabase(c.env),
            collectedCacheKey.precipitation(coordinates.latitude, coordinates.longitude),
          )
        : Promise.resolve(null),
      getCollectedCache<CollectedWarningBundle>(
        weatherDatabase(c.env),
        collectedCacheKey.warning(nx, ny),
      ),
      coordinates
        ? getCollectedCache<{
            stations: KmaWarningRegionStation[];
            warnings: OfficialWeatherWarning[];
          }>(weatherDatabase(c.env), collectedCacheKey.warningSnapshot)
        : Promise.resolve(null),
      coordinates
        ? getCollectedCache<RoadIceRisk | null>(
            weatherDatabase(c.env),
            collectedCacheKey.roadIce(coordinates.latitude, coordinates.longitude),
          )
        : Promise.resolve(null),
      coordinates && roadIceInSeason
        ? getCollectedCache<RoadIceSegment[]>(
            weatherDatabase(c.env), collectedCacheKey.roadIceSnapshot,
          )
        : Promise.resolve(null),
      coordinates
        ? getCollectedCache<OfficialRoadControl | null>(
            weatherDatabase(c.env),
            collectedCacheKey.roadControl(coordinates.latitude, coordinates.longitude),
          )
        : Promise.resolve(null),
      getCollectedCache<CollectedWeeklyBundle>(
        weatherDatabase(c.env),
        collectedCacheKey.weekly(nx, ny),
      ),
      readNationwideVisibility(weatherDatabase(c.env), location, generatedAt).then((value) => value ? { value } : null),
      readCurrentWeatherObservation(weatherDatabase(c.env), nx, ny, generatedAt, requestedCoordinates),
      coordinates
        ? getNationwidePrecipitation(weatherDatabase(c.env), generatedAt)
        : Promise.resolve(null),
      coordinates
        ? getCollectedCache<RoadControlSnapshotItem[]>(
            weatherDatabase(c.env),
            collectedCacheKey.roadControlSnapshot,
          )
        : Promise.resolve(null),
      currentSnowFields(weatherDatabase(c.env), location, generatedAt),
      currentUvFields(weatherDatabase(c.env), location, generatedAt),
    ]);
    if (!regionRecord || regionRecord.status !== 'AVAILABLE') {
      c.set('weatherAccessFields', { errorCode: 'WEATHER_CACHE_NOT_READY' });
      return c.json({ error: 'WEATHER_CACHE_NOT_READY' }, 503);
    }
    const environmentalData = regionRecord.value.environmental;
    const forecast = enrichForecastWithVisibility(
      enrichForecastWithEnvironmentalData(
        forecastForCurrentHour(regionRecord.value.forecast, generatedAt), environmentalData,
      ),
      visibilityRecord?.value,
      generatedAt,
    );
    const current = {
      ...currentFromUltraShortObservation(forecast.current, ultraShortRecord, generatedAt),
      ...snowFields,
      ...uvFields,
    };
    const livingIndices = await readTodayLivingIndices(weatherDatabase(c.env), location, generatedAt);
    const responseForecast = withLivingIndexAdvice({ ...forecast, current }, livingIndices, generatedAt);
    const airForecast = await readCollectedAirForecast(weatherDatabase(c.env), nx, ny,
      weeklyRecord?.status === 'AVAILABLE' ? weeklyRecord.value.airQuality : [], generatedAt,
      location.adminCode, location.regionName);
    let nationwidePrecipitationValue: CurrentPrecipitationObservation | undefined;
    if (coordinates && nationwidePrecipitation) {
      try {
        nationwidePrecipitationValue = nationwidePrecipitationAtPoint(
          nationwidePrecipitation,
          coordinates.latitude,
          coordinates.longitude,
        );
      } catch {
        // A point outside the observed area may still have a location cache.
      }
    }
    const precipitationRecord: CollectedCacheRecord<CurrentPrecipitationObservation> | null =
      nationwidePrecipitationValue
        ? {
            value: nationwidePrecipitationValue,
            status: 'AVAILABLE',
            updatedAt: generatedAt.toISOString(),
          }
        : precisePrecipitationRecord;
    const roadControlRecord: CollectedCacheRecord<OfficialRoadControl | null> | null =
      coordinates && roadControlSnapshotRecord?.status === 'AVAILABLE' &&
      cacheRecordIsFresh(roadControlSnapshotRecord, 30 * 60 * 1000, generatedAt)
        ? {
            value: nearestRoadControl(
              roadControlSnapshotRecord.value.filter((item) =>
                !item.endsAt || Date.parse(item.endsAt) > generatedAt.getTime()),
              coordinates,
            ) ?? null,
            status: 'AVAILABLE',
            updatedAt: roadControlSnapshotRecord.updatedAt,
          }
        : preciseRoadControlRecord;
    const precipitation = precipitationRecord?.status === 'AVAILABLE'
      ? precipitationRecord.value
      : undefined;
    const warningSnapshotAvailable = coordinates &&
      warningSnapshotRecord?.status === 'AVAILABLE' &&
      warningSnapshotRecord.value.stations.length > 0 &&
      cacheRecordIsFresh(warningSnapshotRecord, 45 * 60 * 1000, generatedAt);
    const warningMatch = warningSnapshotAvailable
      ? nearestWarningRegion(
          warningSnapshotRecord.value.stations,
          coordinates.latitude,
          coordinates.longitude,
        )
      : undefined;
    const gridWarningAvailable = warningRecord?.status === 'AVAILABLE' &&
      cacheRecordIsFresh(warningRecord, 45 * 60 * 1000, generatedAt);
    const warningsResultValue = warningMatch
      ? {
          warnings: warningSnapshotRecord!.value.warnings.filter((warning) =>
            warning.regionId === warningMatch.regionId),
          regionName: warningMatch.regionName,
        }
      : gridWarningAvailable ? warningRecord.value : {
          warnings: [], regionName: region?.name,
        };
    const roadIceSnapshotAvailable = roadIceSnapshotRecord?.status === 'AVAILABLE' &&
      cacheRecordIsFresh(roadIceSnapshotRecord, 45 * 60 * 1000, generatedAt);
    const roadIce = coordinates && roadIceSnapshotAvailable
      ? nearestRoadIceRisk(
          roadIceSnapshotRecord.value,
          coordinates.latitude,
          coordinates.longitude,
        )
      : roadIceRecord?.value ?? undefined;
    const roadControl = roadControlRecord?.status === 'AVAILABLE'
      ? roadControlRecord.value ?? undefined
      : undefined;
    const optionalTimeouts: OptionalProviderTimeouts = {
      precipitation:
        coordinates !== undefined && precipitationRecord?.status !== 'AVAILABLE',
      warning: !warningMatch && !gridWarningAvailable,
      roadIce:
        roadIceInSeason &&
        coordinates !== undefined &&
        !roadIceSnapshotAvailable && roadIceRecord === null,
      roadControl:
        coordinates !== undefined && roadControlRecord?.status !== 'AVAILABLE',
    };
    logOptionalProviderTimeouts({
      environmentalUv: environmentalData.providerTimeouts?.uv ?? false,
      environmentalAirQuality:
        environmentalData.providerTimeouts?.airQuality ?? false,
      ...optionalTimeouts,
    });
    const decisionHourly = responseForecast.hourly.slice(0, 24);
    const rules = runWeatherRuleEngineForHourly(decisionHourly);
    const lifestyle = runLifestyleWeatherEngine(rules, decisionHourly);
    const recommendations = runRecommendationEngine(lifestyle, settings, {
      expandedPreparations,
      tieredPreparations,
      drynessPreparations,
      snapshots: decisionHourly,
      preparations: tieredPreparations ? preparationsForWindow(responseForecast, generatedAt, {
        ...sunTimesForRequest(generatedAt, nx, ny, coordinates),
        allowedRecommendedItems: enabledRecommendationTypes(settings, drynessPreparations),
        preparationSettings: settings,
        drynessPreparations,
      }) : undefined,
      facts: rules,
    });
    const regionLabel = displayAdministrativeName(administrativeAreaForLocation(location)?.[1] ?? '현재 위치');
    const pipeFreeze = assessPipeFreeze(responseForecast, generatedAt);

    const forecastLifestyleMessages = buildLifestyleMessages(
      lifestyle,
      rules,
      decisionHourly,
      regionLabel,
    );
    const currentPrecipitationMessage = buildCurrentPrecipitationMessage(
      precipitation,
      settings.umbrellaEnabled,
    );
    const warnings = warningsResultValue.warnings;
    const warningMessages = buildActiveWarningMessages(
      warnings,
      warningsResultValue.regionName ?? regionLabel,
    );
    const roadIceMessage = buildRoadIceMessage(roadIce, regionLabel);
    const roadControlMessage = buildRoadControlMessage(roadControl);
    const sunTimes = sunTimesForRequest(
      generatedAt,
      nx,
      ny,
      coordinates,
    );
    const brief = buildWeatherBriefResult(responseForecast, {
      regionKey: locationKey,
      now: generatedAt,
      allowedRecommendedItems: enabledRecommendationTypes(settings, drynessPreparations),
        preparationSettings: settings,
      drynessPreparations,
      severityRecommendedItems: recommendations
        .filter((item) => item.recommended)
        .map((item) => item.type),
      expandedPreparations,
      tieredPreparations,
      ...sunTimes,
    });
    const kimRain = c.env.KIM_RAIN_REPLACES_PCP ? undefined : await kimRainForLocation(c.env, location, generatedAt);
    const kimSnow = await kimSnowForLocation(c.env, location, generatedAt);
    const supportsSnowMm = c.req.query('snowfallUnit') === 'mm';
    const response: TodayWeatherResponse = {
      dataSource: current.dataRole === 'OBSERVATION'
        ? `${forecast.dataSource} · ${currentObservationSourceLabel(current)} · 서버 중앙 수집`
        : `${forecast.dataSource} · 서버 중앙 수집`,
      region: { nx, ny, name: regionLabel },
      brief: brief.text,
      briefExpiresAt: brief.expiresAt,
      briefing: brief.intent,
      briefingTimeline: brief.timeline,
      ...sunTimes,
      current: {
        ...current,
        activeWarnings: warnings,
      },
      nextForecast: nextForecastSnapshot(responseForecast.hourly, generatedAt, airForecast) ?? forecast.current,
      livingIndices,
      snowDepthHistory: await readSnowDepthHistory(weatherDatabase(c.env), location, generatedAt),
      pipeFreeze,
      currentPrecipitation: precipitation,
      currentRoadIce: roadIce,
      currentRoadControl: roadControl,
      hourly: withKimSnowTimeline(withKimRainTimeline(responseForecast.hourly, kimRain), kimSnow, supportsSnowMm),
      timelineHourly: withKimSnowTimeline(withKimRainTimeline(responseForecast.timelineHourly ?? responseForecast.hourly, kimRain), kimSnow, supportsSnowMm),
      recommendations,
      lifestyleMessages: [
        ...(drynessPreparations ? buildDrynessMessages(responseForecast, generatedAt) : []),
        ...ventilationAdvice(current, livingIndices, generatedAt),
        ...warningMessages,
        ...(roadControlMessage ? [roadControlMessage] : []),
        ...(roadIceMessage ? [roadIceMessage] : []),
        ...(currentPrecipitationMessage ? [currentPrecipitationMessage] : []),
        pipeFreezeMessage(pipeFreeze, regionLabel, generatedAt),
        ...forecastLifestyleMessages,
      ],
      dataStatusMessages: [
        ...buildEnvironmentalDataStatusMessages(
          environmentalData.sources, environmentalData.airQuality,
        ),
        ...buildOptionalProviderTimeoutStatusMessages(optionalTimeouts),
        ...buildCurrentOptionalDataStatusMessages({
          coordinatesAvailable: coordinates !== undefined,
          precipitationRecord,
          roadControlRecord,
        }),
      ],
      timeline: buildTimeline(
        responseForecast.timelineHourly ?? responseForecast.hourly,
        settings,
        generatedAt.toISOString(),
        expandedPreparations,
        tieredPreparations,
        drynessPreparations,
      ),
      environmentalSources: environmentalData.sources,
      decisionVersion: DECISION_VERSION,
      catalogVersion: CATALOG_VERSION,
      generatedAt: generatedAt.toISOString(),
    };

    c.set('weatherAccessFields', todayWeatherAccessFields(
      response, regionRecord.updatedAt, regionRecord.value.forecast,
    ));
    return c.json(response);
  } catch (error) {
    console.error(JSON.stringify({ event: 'today_weather_cache_failed', error: safeErrorName(error) }));
    c.set('weatherAccessFields', { errorCode: 'WEATHER_CACHE_UNAVAILABLE' });
    return c.json({ error: 'WEATHER_CACHE_UNAVAILABLE' }, 503);
  }
});

function sunTimesForRequest(
  now: Date,
  nx: number,
  ny: number,
  coordinates?: { latitude: number; longitude: number },
): ReturnType<typeof calculateSunTimes> {
  const resolved = coordinates ?? kmaGridCoordinates(nx, ny);
  return resolved
    ? calculateSunTimes(now, resolved.latitude, resolved.longitude)
    : {};
}

router.get('/weekly', async (c) => {
  const { nx, ny } = regionFromQuery(c.req.query('nx'), c.req.query('ny'));
  const adminCode = c.req.query('adminCode') ?? c.req.query('regionCode');
  const requestedRegionName = c.req.query('regionName');
  const expandedPreparations = supportsExpandedPreparations(
    c.req.query('recommendationCatalog'),
  );
  const drynessPreparations = c.req.query('recommendationCatalog') === DRYNESS_PREPARATION_CATALOG;
  const tieredPreparations = drynessPreparations || c.req.query('recommendationCatalog') === TIERED_PREPARATION_CATALOG;

  try {
    const now = new Date();
    const regionId = `${nx}_${ny}`;
    const calendarWeek = currentKoreanCalendarWeek(now);
    const today = koreanCalendarDate(now);
    const todayStart = Date.parse(`${today}T00:00:00Z`);
    const upcomingDates = Array.from({ length: 7 }, (_, index) =>
      new Date(todayStart + index * 86_400_000).toISOString().slice(0, 10),
    );
    // 기존 앱의 일~토 자료와 새 앱의 오늘부터 7일 자료를 함께 유지한다.
    const responseDates = [...new Set([...calendarWeek.dates, ...upcomingDates])];
    const nationwideLocation = await resolveSavedLocation(weatherDatabase(c.env), { nx, ny, adminCode, regionName: requestedRegionName,
      coordinates: coordinatesFromQuery(c.req.query('latitude'), c.req.query('longitude')) }, now);
    const [collected, settings] = await Promise.all([
      readNationwideWeekly(weatherDatabase(c.env), nationwideLocation, now, c.env),
      settingsForRequest(
        c.env.DB,
        c.req.query('installationId'),
        c.req.header('Authorization'),
        c.req.query('widgetSettings'),
      ),
    ]);
    if (!collected || collected.status !== 'AVAILABLE') {
      c.set('weatherAccessFields', { errorCode: 'WEATHER_CACHE_NOT_READY' });
      return c.json({ error: 'WEATHER_CACHE_NOT_READY' }, 503);
    }
    const {
      forecast,
      midTermDays,
      observedDays,
      uv,
      airQuality: cachedAirQuality,
    } = collected.value;
    const airQuality = await readCollectedAirForecast(
      weatherDatabase(c.env), nx, ny, cachedAirQuality, now, nationwideLocation.adminCode, nationwideLocation.regionName,
    );
    const location = {
      ...nationwideLocation,
      sido: c.req.query('sido'),
      sigungu: c.req.query('sigungu'),
      eupMyeonDong: c.req.query('eupMyeonDong'),
    };
    const hasLocationIdentity = Boolean(
      location.adminCode || location.regionName || location.sido ||
      location.sigungu || location.eupMyeonDong,
    );
    const area = administrativeAreaForLocation(location);
    const resolvedRegion = resolveKmaMidTermLocation({ ...location, nx: -1, ny: -1,
      adminCode: area?.[0] ?? adminCode, regionName: area?.[1] ?? requestedRegionName });
    const requiredMidTermDates = datesMissingUsableShortTermForecast(
      forecast?.daily ?? [],
      responseDates,
      today,
    );
    const cachedRegionMatches = !hasLocationIdentity || (
      collected.value.midTermTaRegId === resolvedRegion?.temperatureRegionId &&
      collected.value.midTermLandRegId === resolvedRegion?.landRegionId
    );
    let resolvedMidTermDays = cachedRegionMatches ? midTermDays : [];
    let midTermIssuedAt = cachedRegionMatches
      ? midTermDays[0]?.issuedAt
      : undefined;
    let midTermCacheStatus: MidTermCacheStatus = 'HIT';
    if (hasLocationIdentity && requiredMidTermDates.length > 0 &&
        (!cachedRegionMatches ||
          !coversDates(midTermDays, requiredMidTermDates))) {
      const hydrated = await readCachedMidTermForecast({ db: weatherDatabase(c.env), location, now });
      midTermCacheStatus = hydrated.cacheStatus;
      if (hydrated.days.length > 0) {
        resolvedMidTermDays = hydrated.days;
        midTermIssuedAt = hydrated.issuedAt;
        await saveCollectedCache(weatherDatabase(c.env), {
          key: collectedCacheKey.weekly(nx, ny),
          type: 'COLLECTED_WEEKLY',
          value: {
            ...collected.value,
            midTermDays: hydrated.days,
            midTermIssue: hydrated.issuedAt,
            midTermTaRegId: hydrated.region.temperatureRegionId,
            midTermLandRegId: hydrated.region.landRegionId,
            collectedAt: now.toISOString(),
          } satisfies CollectedWeeklyBundle,
          nx,
          ny,
          updatedAt: now,
        }).catch((error: unknown) => {
          console.error(JSON.stringify({
            event: 'weekly_mid_term_cache_save_failed',
            error: safeErrorName(error),
          }));
        });
      }
    }
    const liveDays = enrichWeeklyForecastDays(
      mergeWeeklyForecastDays(forecast?.daily ?? [], resolvedMidTermDays),
      uv,
      airQuality,
    );
    await saveWeeklyForecastRecords(weatherDatabase(c.env), regionId,
      liveDays.filter(day => day.snowProbabilitySource === 'KMA_PRECIPITATION_FORECAST'), now)
      .catch(error => console.warn(JSON.stringify({ event: 'snow_probability_history_save_failed', error: safeErrorName(error) })));
    const history = await getWeeklyForecastRecords(weatherDatabase(c.env), regionId,
      calendarWeek.startDate, calendarWeek.endDate).catch(error => {
        console.warn(JSON.stringify({ event: 'snow_probability_history_read_failed', error: safeErrorName(error) }));
        return [] as DailyWeatherForecast[];
      });
    const historyByDate = new Map<string, DailyWeatherForecast>(history.map(day => [day.date, day] as const));
    const [kimRain, kimGlobalRain, kimSnow] = await Promise.all([
      !c.env.KIM_RAIN_REPLACES_PCP || c.env.KIM_GLOBAL_RAIN_DAYS
        ? kimRainForLocation(c.env, nationwideLocation, now) : undefined,
      c.env.KIM_GLOBAL_RAIN_DAYS?.(nationwideLocation, now),
      kimSnowForLocation(c.env, nationwideLocation, now),
    ]);
    const rainCoverageEnd = Math.max(now.getTime(), ...[...(kimRain?.values() ?? [])]
      .map(hour => hour.issuedAt + 48 * KIM_HOUR_MS));
    const calendarDays = weeklyCalendarDays(
      liveDays,
      observedDays,
      responseDates,
      today,
      kimGlobalRain,
      rainCoverageEnd,
    );
    const airHistory = await getCollectedCache<NationwideAirQualitySnapshot>(
      weatherDatabase(c.env), collectedCacheKey.nationwideAir);
    const airCatalog = airHistory?.value.catalog ??
      (await getCollectedCache<AirStationCatalog>(weatherDatabase(c.env), 'AIR_STATION_CATALOG'))?.value;
    const coordinates = nationwideLocation.coordinates ?? kmaGridCoordinates(nx, ny);
    const displayedDays = await Promise.all(calendarDays.map(async day => {
      if (day.forecastSource !== 'KMA_OBSERVATION') {
        return { ...day, airQualityObservation: undefined };
      }
      const date = `${day.date.slice(0, 4)}-${day.date.slice(4, 6)}-${day.date.slice(6, 8)}`;
      const [averageHumidity, airQualityObservation] = await Promise.all([
        readObservedDailyHumidity(weatherDatabase(c.env), date, nx, ny, now),
        airCatalog && coordinates
          ? readDailyAirQualityObservation(weatherDatabase(c.env), date, airCatalog, coordinates)
          : Promise.resolve(undefined),
      ]);
      const previousForecast = historyByDate.get(day.date);
      const savedProbability = previousForecast?.snowProbabilitySource === 'KMA_PRECIPITATION_FORECAST'
        ? previousForecast : undefined;
      return { ...day, averageHumidity, airQualityObservation,
        snowProbability: savedProbability?.snowProbability,
        snowProbabilitySource: savedProbability?.snowProbabilitySource,
        snowProbabilityIssuedAt: savedProbability?.issuedAt };

    }));
    const supportsSnowMm = c.req.query('snowfallUnit') === 'mm';
    const serializedDays = displayedDays.map((day) => {
      const kimSnowfall = day.forecastSource === 'KMA_OBSERVATION' ? undefined : kimSnowForDay(kimSnow, day.date, now);
      const millimetres = supportsSnowMm ? kimSnowfall?.dailyAmountMm : undefined;
      const previousSnowfall = day.forecastSource !== 'KMA_MID_TERM' && day.snowfallDataAvailable && !kimSnowfall
        ? roundOptional(day.snowfallAmount) : undefined;
      return {
        date: weekdayLabel(day.date),
        forecastDate: `${day.date.slice(0, 4)}-${day.date.slice(4, 6)}-${day.date.slice(6, 8)}`,
        weatherLabel: day.skyCondition,
        weatherDataComplete: day.weatherDataComplete,
        observationAvailability: day.observationAvailability,
        precipitationDetail: withKimRainWeek(day.precipitationDetail, day.date,
          c.env.KIM_RAIN_REPLACES_PCP ? undefined : kimRain),
        min: formatTemperature(day.minTemperature),
        max: formatTemperature(day.maxTemperature),
        minTemperatureSource: day.minTemperatureSource,
        maxTemperatureSource: day.maxTemperatureSource,
        averageHumidity: roundOptional(day.averageHumidity),
        airQualityObservation: day.airQualityObservation,
        maximumWindSpeed: roundOptional(day.maximumWindSpeed),
        maximumUvIndex: roundOptional(day.maximumUvIndex),
        snowProbability: day.snowProbabilitySource === 'KMA_PRECIPITATION_FORECAST'
          ? roundOptional(day.snowProbability) : undefined,
        snowProbabilitySource: day.snowProbabilitySource,
        snowProbabilityIssuedAt: 'snowProbabilityIssuedAt' in day
          ? day.snowProbabilityIssuedAt : day.issuedAt,
        kimSnowfall,
        snowfallAmount: millimetres ?? previousSnowfall,
        snowfallAmountUnit: millimetres === undefined ? undefined : 'MM',
        snowfallAmountSource: millimetres === undefined ? undefined : kimSnowfall?.dailySource,
        airQualityForecast: day.airQualityForecast,
        forecastSource: day.forecastSource,
        source: day.forecastSource === 'KMA_OBSERVATION'
          ? 'OBSERVATION'
          : day.forecastSource === 'KMA_MID_TERM'
            ? 'MID_TERM'
            : day.forecastSource === 'KMA_KIMG' ? 'DAILY' : 'SHORT_TERM',
        issuedAt: day.issuedAt,
        recordedAt: day.recordedAt,
        historical: day.historical === true,
        observationStationId: day.observationStationId,
        observationDistanceKm: day.observationDistanceKm,
        recommendations: day.forecastSource === 'KMA_OBSERVATION'
          ? []
          : day.forecastSource === 'KMA_KIMG' ? undefined : recommendationsForDay(
              day,
              forecast?.hourly ?? [],
              settings,
              expandedPreparations,
              tieredPreparations,
              drynessPreparations,
            ).filter((item) => item.recommended).slice(0, tieredPreparations ? undefined : 3),
      };
    });
    const response = {
      dataSource: weeklyDataSource(forecast, resolvedMidTermDays, observedDays),
      generatedAt: now.toISOString(),
      regionId,
      region: {
        nx,
        ny,
        adminCode: location.adminCode,
        name: location.regionName ?? '현재 위치',
        midTermTaRegId: resolvedRegion?.temperatureRegionId,
        midTermLandRegId: resolvedRegion?.landRegionId,
      },
      weeklyCoverage: {
        shortTermUntil: shortTermCoverageUntil(forecast),
        midTermIssuedAt,
        midTermCacheStatus,
      },
      days: serializedDays.filter((day) => calendarWeek.dates.includes(day.forecastDate)),
      upcomingDays: serializedDays.filter((day) => upcomingDates.includes(day.forecastDate)),
    };
    c.set('weatherAccessFields', {
      cacheUpdatedAt: collected.updatedAt,
      weeklyDaysCount: response.days.length,
      weeklyCompleteDaysCount: response.days.filter((day) => day.weatherDataComplete).length,
    });
    return c.json(response);
  } catch (error) {
    console.error(JSON.stringify({ event: 'weekly_weather_cache_failed', error: safeErrorName(error) }));
    c.set('weatherAccessFields', { errorCode: 'WEATHER_CACHE_UNAVAILABLE' });
    return c.json({ error: 'WEATHER_CACHE_UNAVAILABLE' }, 503);
  }
});

router.get('/widget', async (c) => {
  const query = new URL(c.req.url).searchParams;
  query.set('includeExtras', 'true');
  // 기존 위젯 URL에는 카탈로그가 없다. 새 종류는 지원을 명시한 앱에만 보낸다.
  query.set('recommendationCatalog', query.get('recommendationCatalog') === DRYNESS_PREPARATION_CATALOG
    ? DRYNESS_PREPARATION_CATALOG : query.get('recommendationCatalog') === TIERED_PREPARATION_CATALOG
    ? TIERED_PREPARATION_CATALOG : PREPARATION_RECOMMENDATION_CATALOG);
  const suffix = `?${query.toString()}`;
  const headers = new Headers();
  const authorization = c.req.header('Authorization');
  if (authorization) headers.set('Authorization', authorization);
  const [todayResponse, weeklyResponse] = await Promise.all([
    router.request(`/today${suffix}`, { headers }, c.env),
    router.request(`/weekly${suffix}`, { headers }, c.env),
  ]);
  if (!todayResponse.ok || !weeklyResponse.ok) {
    return c.json({ error: 'WEATHER_CACHE_UNAVAILABLE' }, 503);
  }
  const today = await todayResponse.json<TodayWeatherResponse>();
  const weekly = await weeklyResponse.json<{ days?: {
    forecastDate?: string;
    historical?: boolean;
    min?: string | number;
    max?: string | number;
  }[] }>();
  const requestedRegionName = query.get('regionName')?.trim();
  // /today가 좌표·행정경계로 확인한 이름을 위젯에서도 그대로 사용한다.
  const widgetRegionName = [requestedRegionName, today.region.name,
    administrativeAreaForLocation({ nx: today.region.nx, ny: today.region.ny })?.[1]]
    .find(name => name?.trim() && !['현재 위치', '선택 지역', '선택한 지역',
      '지역을 설정해주세요', '지역명 조회 중...', '지역명 조회 실패'].includes(name.trim()));
  return c.json(buildHomeWidgetSnapshot(
    today,
    weekly,
    new Date(),
    // 이전 앱의 구체 지역명 보존 규칙과 호환되도록 미확인 대체값은 유지한다.
    // 새 앱·위젯은 이 값을 조회 중/실패 상태로 변환한다.
    widgetRegionName ?? '현재 위치',
  ));
});

function datesMissingUsableShortTermForecast(
  shortTermDays: DailyWeatherForecast[],
  calendarDates: string[],
  today: string,
): string[] {
  const usableDates = new Set(
    shortTermDays.filter(isUsableWeeklyDay).map(({ date }) => calendarDate(date)),
  );
  return calendarDates.filter((date) => date >= today && !usableDates.has(date));
}

export function briefingLocationKey(
  nx: number,
  ny: number,
  adminCode?: string,
  regionNameValue?: string,
): string {
  const grid = `${nx}:${ny}`;
  const normalizedCode = adminCode?.trim().replace(/[^0-9A-Za-z_-]/g, '')
    .slice(0, 24);
  if (normalizedCode) return `${grid}:admin:${normalizedCode}`;
  const normalizedName = regionNameValue?.trim().replace(/\s+/g, ' ').slice(0, 80);
  return normalizedName ? `${grid}:name:${normalizedName}` : grid;
}

function coversDates(
  days: DailyWeatherForecast[],
  requiredDates: string[],
): boolean {
  const usableDates = new Set(
    days.filter(isUsableWeeklyDay).map(({ date }) => calendarDate(date)),
  );
  return requiredDates.every((date) => usableDates.has(date));
}

function isUsableWeeklyDay(day: DailyWeatherForecast): boolean {
  return day.minTemperature !== undefined &&
    day.maxTemperature !== undefined &&
    day.weatherDataComplete !== false &&
    day.skyCondition !== '정보 없음';
}

function calendarDate(value: string): string {
  return /^\d{8}$/.test(value)
    ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
    : value.slice(0, 10);
}

function shortTermCoverageUntil(
  forecast: WeatherForecast | undefined,
): string | undefined {
  const lastDailyDate = forecast?.daily
    .map(({ date }) => calendarDate(date))
    .sort()
    .at(-1);
  const lastHourly = forecast?.hourly
    .map(({ forecastAt }) => forecastAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  const dailyUntil = lastDailyDate
    ? `${lastDailyDate}T23:00:00+09:00`
    : undefined;
  if (!lastHourly) return dailyUntil;
  if (!dailyUntil) return lastHourly;
  return Date.parse(lastHourly) > Date.parse(dailyUntil) ? lastHourly : dailyUntil;
}

export function mergeWeeklyForecastDays(
  shortTerm: DailyWeatherForecast[],
  midTerm: DailyWeatherForecast[],
): DailyWeatherForecast[] {
  const byDate = new Map<string, DailyWeatherForecast>();
  for (const day of midTerm) {
    const { snowfallAmount: _snowfallAmount, snowProbability: _snowProbability,
      snowfallDataAvailable: _snowfallDataAvailable, ...forecast } = day;
    byDate.set(day.date, day.snowProbabilitySource === 'KMA_PRECIPITATION_FORECAST'
      ? { ...forecast, snowProbability: day.snowProbability } : forecast);
  }
  for (const day of shortTerm) {
    const medium = byDate.get(day.date);
    const hasOfficialDailyTemperatures =
      day.minTemperatureSource === 'DAILY' &&
      day.maxTemperatureSource === 'DAILY';
    if (!medium || hasOfficialDailyTemperatures) byDate.set(day.date, day);
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}

export function enrichWeeklyForecastDays(
  days: DailyWeatherForecast[],
  uv: UvForecast | undefined,
  airQuality: DailyAirQualityForecastAtDate[],
): DailyWeatherForecast[] {
  const uvByDate = new Map<string, number>();
  for (const point of uv?.points ?? []) {
    const date = point.forecastAt.slice(0, 10).replaceAll('-', '');
    const current = uvByDate.get(date);
    if (current === undefined || point.uvIndex > current) {
      uvByDate.set(date, point.uvIndex);
    }
  }
  const airByDate = new Map(airQuality.map((day) => [day.date, day]));
  return days.map((day) => {
    const date = day.date.replaceAll('-', '');
    const air = airByDate.get(date);
    return {
      ...day,
      maximumUvIndex: uvByDate.get(date),
      airQualityForecast: air === undefined
        ? undefined
        : {
            pm10Grade: air.pm10Grade,
            pm25Grade: air.pm25Grade,
            ozoneGrade: air.ozoneGrade,
            yellowDustMentioned: air.yellowDustMentioned,
            confidence: air.confidence,
          },
    };
  });
}

export function weeklyCalendarDays(
  liveDays: DailyWeatherForecast[],
  observedDays: DailyWeatherForecast[],
  calendarDates: string[],
  today: string,
  globalRain?: Map<number, number>,
  rainCoverageEnd = Infinity,
): DailyWeatherForecast[] {
  const live = new Map(liveDays.map((day) => [compactCalendarDate(day.date), day]));
  const observed = new Map(
    observedDays
      .filter((day) => day.forecastSource === 'KMA_OBSERVATION')
      .map((day) => [compactCalendarDate(day.date), day]),
  );
  const result: DailyWeatherForecast[] = [];
  for (const date of calendarDates) {
    if (date < today) {
      const observation = observed.get(date);
      if (observation) result.push({ ...observation, historical: true });
      continue;
    }
    const current = live.get(date);
    const compactDate = date.replaceAll('-', '');
    const precipitationDetail = withKimGlobalRainWeek(current?.precipitationDetail, compactDate,
      globalRain, rainCoverageEnd);
    if (current) {
      result.push({ ...current, historical: false, precipitationDetail });
    } else if (precipitationDetail) {
      result.push({ date: compactDate, forecastSource: 'KMA_KIMG', skyCondition: '정보 없음',
        weatherDataComplete: false, precipitationProbability: 0, precipitationDetail });
    }
  }
  return result;
}

function weeklyDataSource(
  shortTerm: WeatherForecast | undefined,
  midTermDays: DailyWeatherForecast[],
  observedDays: DailyWeatherForecast[],
): string {
  const sources = [
    shortTerm ? '기상청 단기예보' : undefined,
    midTermDays.length > 0 ? '기상청 중기예보' : undefined,
    observedDays.length > 0 ? '기상청 지상·AWS 실제 관측' : undefined,
  ].filter((value): value is string => value !== undefined);
  return sources.length === 0 ? '기상청 자료 없음' : sources.join(' · ');
}

function compactCalendarDate(value: string): string {
  return /^\d{8}$/.test(value)
    ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
    : value;
}

export default router;

/** 기존 앱이 별도 필드로 읽는 가장 가까운 미래 예보를 유지한다. */
export function nextForecastSnapshot(
  hourly: WeatherSnapshot[],
  now = new Date(),
  airQuality: DailyAirQualityForecastAtDate[] = [],
): WeatherSnapshot | undefined {
  const reference = now.getTime();
  const next = hourly
    .filter((item) => Date.parse(item.forecastAt ?? item.observedAt) > reference)
    .sort((left, right) => Date.parse(left.forecastAt ?? left.observedAt) -
      Date.parse(right.forecastAt ?? right.observedAt))[0];
  if (!next) return undefined;
  const date = koreaDate(next.forecastAt ?? next.observedAt).replaceAll('-', '');
  const grade = airQuality.find((item) => item.date.replaceAll('-', '') === date)?.pm25Grade;
  return grade ? { ...next, pm25ForecastGrade: grade } : next;
}

export function currentFromUltraShortObservation(
  forecast: WeatherSnapshot,
  record: CollectedCacheRecord<UltraShortObservation> | null,
  now = new Date(),
): WeatherSnapshot {
  const observedAt = record?.value.observedAt;
  const observedInstant = observedAt === undefined
    ? Number.NaN
    : Date.parse(observedAt);
  const observationAge = now.getTime() - observedInstant;
  const awsFallback = record?.value.provider === 'KMA_AWS_OBSERVATION';
  const available = awsFallback
    ? record.status === 'AVAILABLE' && isCurrentAwsHour(observedInstant, now)
    : currentGridObservationIsUsable(record, now);

  if (!available || !record) {
    return {
      ...forecast,
      temperature: undefined,
      apparentTemperature: undefined,
      kmaApparentTemperature: undefined,
      apparentTemperatureSource: undefined,
      apparentTemperatureFormulaVersion: undefined,
      humidity: undefined,
      windSpeed: undefined,
      windDirection: undefined,
      qualityFlags: [
        ...(forecast.qualityFlags ?? []),
        'CURRENT_OBSERVATION_UNAVAILABLE',
      ],
    };
  }

  const observation = record.value;
  const apparent = ultraShortApparentTemperatureDetails(observation);
  const precipitationType = precipitationTypeFromObservation(
    observation,
    forecast.precipitationType,
  );
  const typeAvailable = !observation.qualityFlags?.includes('PRECIPITATION_TYPE_UNAVAILABLE');
  const amount = observation.precipitationAmount;
  const amountAvailable = amount !== undefined && Number.isFinite(amount) && amount >= 0;
  const skyCondition = typeAvailable
    ? weatherLabel(observation.precipitationTypeCode ?? (observation.rainDetected ? 1 : 0), forecast.skyCode)
      ?? (['맑음', '구름 많음', '흐림'].includes(forecast.skyCondition ?? '') ? forecast.skyCondition : undefined)
    : forecast.skyCondition;
  return {
    ...forecast,
    observedAt: observation.observedAt,
    dataRole: 'OBSERVATION',
    forecastAt: undefined,
    issuedAt: undefined,
    fetchedAt: record.updatedAt,
    temperature: observation.temperature,
    apparentTemperature: apparent.value,
    kmaApparentTemperature: apparent.kmaValue,
    apparentTemperatureSource: apparent.method === 'KMA'
      ? 'APP_KMA_METHOD_FROM_OBSERVATION'
      : apparent.method === 'STEADMAN'
        ? 'APP_STEADMAN_FROM_OBSERVATION'
        : undefined,
    apparentTemperatureFormulaVersion: apparent.method === 'KMA'
      ? 'KMA_APPARENT_TEMPERATURE_2026.1'
      : apparent.method === 'STEADMAN'
        ? 'STEADMAN_AT_NO_RADIATION_1994.1'
        : undefined,
    humidity: observation.humidity,
    windSpeed: observation.windSpeed,
    windDirection: observation.windDirection,
    precipitationType,
    precipitationAmount: amountAvailable ? amount : undefined,
    precipitationAmountRange: amountAvailable
      ? { type: amount === 0 ? 'NONE' : 'VALUE', min: amount, max: amount, unit: 'MM', rawValue: String(amount) }
      : undefined,
    precipitationProbability: undefined,
    precipitationPeriod: amountAvailable
      ? { start: new Date(observedInstant - 3_600_000).toISOString(), end: observation.observedAt }
      : null,
    snowProbability: undefined,
    snowExpected: undefined,
    snowfallAmount: undefined,
    snowfallAmountRange: undefined,
    skyCondition,
    rawValue: {
      ...(forecast.skyCode === undefined ? {} : { sky: String(forecast.skyCode) }),
      ...(typeAvailable && observation.precipitationTypeCode !== undefined
        ? { precipitationType: String(observation.precipitationTypeCode) } : {}),
      ...(amountAvailable ? { precipitationAmount: String(amount) } : {}),
    },
    provider: `${observation.provider}+KMA_FORECAST`,
    providerField: awsFallback ? 'TA,HM,WS10;SKY=FORECAST' : 'T1H,REH,WSD,VEC,PTY,RN1;SKY=FORECAST',
    ...(observation.sourceLocation
      ? { sourceLocation: observation.sourceLocation }
      : {}),
    fieldSources: {
      temperature: {
        role: 'OBSERVATION',
        field: awsFallback ? 'TA' : 'T1H',
        observedAt: observation.observedAt,
      },
      humidity: {
        role: 'OBSERVATION',
        field: awsFallback ? 'HM' : 'REH',
        observedAt: observation.observedAt,
      },
      windSpeed: {
        role: 'OBSERVATION',
        field: awsFallback ? 'WS10' : 'WSD',
        observedAt: observation.observedAt,
      },
      sky: {
        role: 'FORECAST_PROXY',
        field: typeAvailable ? 'PTY_OBSERVATION+SKY_FORECAST' : 'PTY+SKY_FORECAST',
        forecastAt: forecast.forecastAt ?? forecast.observedAt,
      },
      precipitationType: typeAvailable
        ? { role: 'OBSERVATION', field: 'PTY', observedAt: observation.observedAt }
        : { role: 'FORECAST_PROXY', field: 'PTY', forecastAt: forecast.forecastAt ?? forecast.observedAt },
      ...(amountAvailable ? { precipitationAmount: {
        role: 'OBSERVATION' as const, field: 'RN1', observedAt: observation.observedAt,
      } } : {}),
    },
    qualityFlags: [
      ...(forecast.qualityFlags ?? []),
      ...(observation.qualityFlags ?? []),
      ...(observationAge > (awsFallback ? AWS_OBSERVATION_DELAYED_AGE_MS : GRID_OBSERVATION_DELAYED_AGE_MS)
        ? ['SOURCE_DELAYED']
        : []),
      'SKY_FROM_FORECAST',
    ],
  };
}

function precipitationTypeFromObservation(
  observation: UltraShortObservation,
  forecastType: WeatherSnapshot['precipitationType'],
): WeatherSnapshot['precipitationType'] {
  if (observation.qualityFlags?.includes('PRECIPITATION_TYPE_UNAVAILABLE')) {
    return forecastType;
  }
  if (!observation.rainDetected) return 'NONE';
  switch (observation.precipitationTypeCode) {
    case 2:
    case 6:
      return 'RAIN_SNOW';
    case 3:
    case 7:
      return 'SNOW';
    case 1:
    case 5:
      return 'RAIN';
    default:
      return forecastType === 'SNOW' || forecastType === 'RAIN_SNOW'
        ? forecastType
        : 'RAIN';
  }
}

function currentObservationSourceLabel(snapshot: WeatherSnapshot): string {
  if (snapshot.provider?.includes('KMA_APIHUB_GRID_OBSERVATION')) {
    return '기상청 APIHub 10분 격자 실황';
  }
  if (snapshot.provider?.includes('KMA_AWS_OBSERVATION')) return '기상청 AWS 정각 관측';
  return '기상청 초단기실황';
}

export function forecastForCurrentHour(
  forecast: WeatherForecast,
  now = new Date(),
): WeatherForecast {
  const hourStart = new Date(now);
  hourStart.setUTCMinutes(0, 0, 0);
  const hourly = forecast.hourly
    .filter((snapshot) => {
      const forecastAt = Date.parse(snapshot.forecastAt ?? snapshot.observedAt);
      return Number.isFinite(forecastAt) && forecastAt >= hourStart.getTime();
    })
    .map(withApparentTemperature);
  const timelineHourly = forecast.timelineHourly?.map(
    withApparentTemperature,
  );
  const first = hourly[0];
  if (!first) return { ...forecast, current: withApparentTemperature(forecast.current), hourly: [], timelineHourly };

  return {
    ...forecast,
    current: {
      ...first,
      minTemperature: forecast.current.minTemperature,
      maxTemperature: forecast.current.maxTemperature,
      pm10: first.pm10 ?? forecast.current.pm10,
      pm25: first.pm25 ?? forecast.current.pm25,
      airQualityStationName:
        first.airQualityStationName ?? forecast.current.airQualityStationName,
      airQualityObservedAt:
        first.airQualityObservedAt ?? forecast.current.airQualityObservedAt,
      airQualityGrade:
        first.airQualityGrade ?? forecast.current.airQualityGrade,
      ozone: first.ozone ?? forecast.current.ozone,
      ozoneGrade: first.ozoneGrade ?? forecast.current.ozoneGrade,
    },
    hourly,
    timelineHourly,
  };
}

function withApparentTemperature(
  snapshot: WeatherSnapshot,
): WeatherSnapshot {
  if (snapshot.apparentTemperature === undefined) {
    const apparent = calculateApparentTemperatureForConditions(
      snapshot.temperature,
      snapshot.humidity,
      snapshot.windSpeed,
      snapshot.forecastAt ?? snapshot.observedAt,
    );
    if (apparent.method !== 'STEADMAN') return snapshot;
    return {
      ...snapshot,
      apparentTemperature: apparent.value,
      apparentTemperatureSource: 'APP_STEADMAN_FROM_FORECAST',
      apparentTemperatureFormulaVersion: 'STEADMAN_AT_NO_RADIATION_1994.1',
    };
  }
  if (
    snapshot.kmaApparentTemperature !== undefined ||
    snapshot.apparentTemperatureSource === 'APP_STEADMAN_FROM_FORECAST' ||
    snapshot.apparentTemperatureSource === 'APP_STEADMAN_FROM_OBSERVATION'
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    kmaApparentTemperature: snapshot.apparentTemperature,
  };
}

export function buildTimeline(
  hourly: WeatherSnapshot[],
  settings: Partial<NotificationSettings> =
    defaultNotificationSettings('anonymous'),
  referenceTime?: string,
  expandedPreparations = false,
  tieredPreparations = false,
  drynessPreparations = false,
) {
  const firstTime = hourly[0]?.forecastAt ?? hourly[0]?.observedAt;
  const targetDate = referenceTime
    ? koreaDate(referenceTime)
    : firstTime
      ? koreaDate(firstTime)
      : undefined;
  if (!targetDate) return [];

  const itemsByKoreaHour = new Map(
    hourly.map((item) => {
      const time = item.forecastAt ?? item.observedAt;
      return [koreaHourKey(time), item] as const;
    }),
  );
  const nextDate = shiftCalendarDate(targetDate, 1);
  const slots = [3, 6, 9, 12, 15, 18, 21, 24].map((displayHour) => {
    const dataDate = displayHour === 24 ? nextDate : targetDate;
    const dataHour = displayHour % 24;
    return {
      displayHour,
      item: itemsByKoreaHour.get(
        `${dataDate}T${String(dataHour).padStart(2, '0')}`,
      ),
    };
  });
  const temperatures = slots.flatMap(({ item }) =>
    item?.temperature === undefined ? [] : [item.temperature],
  );
  const minimumTemperature = temperatures.length > 0
    ? Math.min(...temperatures)
    : undefined;
  const maximumTemperature = temperatures.length > 0
    ? Math.max(...temperatures)
    : undefined;

  return slots.map(({ displayHour, item }, index) => {
    const timeLabel = String(displayHour).padStart(2, '0');
    if (!item || item.qualityFlags?.includes('FORECAST_SOURCE_CELL_MISSING')) {
      return {
        timeLabel,
        stateLabel: '시간별 예보를 확인하세요',
        detail: '예상기온 자료 없음 / 날씨 자료 없음',
        recommendations: [],
      };
    }
    const recommendations = recommendationsForSnapshot(
      item,
      settings,
      expandedPreparations,
      tieredPreparations,
      drynessPreparations,
    );
    const topRecommendation = recommendations[0]?.type;
    const previousTemperature = slots
      .slice(0, index)
      .reverse()
      .find(({ item: previous }) => previous?.temperature !== undefined)
      ?.item?.temperature;
    const stateLabel = timelineStateLabel(item, recommendations, {
      minimumTemperature,
      maximumTemperature,
      previousTemperature,
    });
    const precipitationRelated =
      [
        'UMBRELLA',
        'RAINCOAT',
        'RAIN_BOOTS',
        'HEAVY_SNOW_CAUTION',
        'SNOW_CHAINS',
        'POWER_BANK',
        'WINTER_BOOTS',
      ].includes(topRecommendation ?? '') ||
      (!topRecommendation && timelinePrecipitationStateLabel(item) !== undefined);
    return {
      timeLabel,
      stateLabel:
        (precipitationRelated && precipitationPeriod(item)
          ? `${precipitationLabel(item)} · `
          : '') + stateLabel,
      detail: timelineDetail(item),
      recommendations,
    };
  });
}

function koreaHourKey(iso: string): string {
  return new Date(Date.parse(iso) + 9 * 3_600_000)
    .toISOString()
    .slice(0, 13);
}

function shiftCalendarDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

function timelineWeatherSummary(snapshot: WeatherSnapshot): string {
  const temperature = snapshot.temperature === undefined
    ? '예상기온 자료 없음'
    : `예상기온 ${formatWeatherNumber(snapshot.temperature, true)}℃`;
  return `${temperature} / ${snapshot.skyCondition ?? '날씨 자료 없음'}`;
}

interface TimelineTemperatureContext {
  minimumTemperature?: number;
  maximumTemperature?: number;
  previousTemperature?: number;
}

const TIMELINE_TEMPERATURE_RANGE_THRESHOLD = 3;
const TIMELINE_TEMPERATURE_CHANGE_THRESHOLD = 3;

function timelineStateLabel(
  snapshot: WeatherSnapshot,
  recommendations: Recommendation[],
  temperatureContext: TimelineTemperatureContext,
): string {
  const recommendation = recommendations[0]?.type;
  const labels: Partial<Record<Recommendation['type'], string>> = {
    UMBRELLA: '비가 예보됐어요',
    RAINCOAT: '비가 예보됐어요',
    RAIN_BOOTS: '비가 예보됐어요',
    SLIP_RESISTANT_SHOES: '눈이 예보됐어요',
    PARASOL: '자외선지수가 높게 예보됐어요',
    SUN_HAT: '자외선지수가 높게 예보됐어요',
    SUNGLASSES: '자외선지수가 높게 예보됐어요',
    HEAVY_SNOW_CAUTION: '많은 눈이 예보됐어요',
    OUTERWEAR: '기온이 낮게 예보됐어요',
    LIGHT_OUTERWEAR: '기온이 서늘하게 예보됐어요',
    SCARF: '기온이 낮게 예보됐어요',
    HAND_WARMER: '기온이 낮게 예보됐어요',
    MASK: '대기질이 나쁨 단계예요',
    WATER: '예상 체감온도가 높게 계산됐어요',
    PORTABLE_FAN: '예상 체감온도가 높게 계산됐어요',
    COOLING_ITEM: '예상 체감온도가 높게 계산됐어요',
    SUNSCREEN: '자외선지수가 높게 예보됐어요',
    SNOW_CHAINS: '눈이 예보됐어요',
    POWER_BANK: '눈이 예보됐어요',
    WINTER_BOOTS: '눈이 예보됐어요',
  };
  if (recommendation && labels[recommendation]) {
    return labels[recommendation];
  }

  const precipitation = timelinePrecipitationStateLabel(snapshot);
  if (precipitation) return precipitation;

  if ((snapshot.windSpeed ?? 0) >= defaultRuleConfig.wind.caution) {
    return '바람이 강하게 불어요';
  }

  const { minimumTemperature, maximumTemperature, previousTemperature } =
    temperatureContext;
  const temperature = snapshot.temperature;
  const temperatureRange =
    minimumTemperature !== undefined && maximumTemperature !== undefined
      ? maximumTemperature - minimumTemperature
      : 0;
  if (
    temperature !== undefined &&
    temperatureRange >= TIMELINE_TEMPERATURE_RANGE_THRESHOLD
  ) {
    if (temperature === maximumTemperature) {
      return '오늘 가장 따뜻한 시간이에요';
    }
    if (temperature === minimumTemperature) {
      return '오늘 가장 쌀쌀한 시간이에요';
    }
  }
  if (temperature !== undefined && previousTemperature !== undefined) {
    const change = temperature - previousTemperature;
    if (change >= TIMELINE_TEMPERATURE_CHANGE_THRESHOLD) {
      return '기온이 크게 오르는 시간이에요';
    }
    if (change <= -TIMELINE_TEMPERATURE_CHANGE_THRESHOLD) {
      return '기온이 크게 내려가는 시간이에요';
    }
  }

  if ((snapshot.humidity ?? 0) >= defaultRuleConfig.humidity.high) {
    return '습도가 높은 시간이에요';
  }

  const skyCondition = snapshot.skyCondition?.trim() ?? '';
  if (skyCondition.includes('맑')) return '맑은 하늘이 이어져요';
  if (skyCondition.includes('구름')) return '구름이 많은 날씨예요';
  if (skyCondition.includes('흐림') || skyCondition.includes('흐린')) {
    return '흐린 날씨가 이어져요';
  }
  return '시간별 예보를 확인하세요';
}

function timelinePrecipitationStateLabel(
  snapshot: WeatherSnapshot,
): string | undefined {
  if (snapshot.precipitationType === 'RAIN_SNOW') {
    return '비와 눈이 예보됐어요';
  }
  if (snapshot.precipitationType === 'SHOWER') {
    return '소나기가 예보됐어요';
  }
  if (
    snapshot.precipitationType === 'SNOW' ||
    snapshot.snowExpected === true ||
    (snapshot.snowProbability ?? 0) > 0 ||
    (snapshot.snowfallAmountRange?.max ??
      snapshot.snowfallAmountRange?.min ??
      snapshot.snowfallAmount ??
      0) > 0
  ) {
    return '눈이 예보됐어요';
  }
  if (snapshot.precipitationType === 'RAIN') return '비가 예보됐어요';
  if (
    (snapshot.precipitationProbability ?? 0) > 0 ||
    (snapshot.precipitationAmountRange?.max ??
      snapshot.precipitationAmountRange?.min ??
      snapshot.precipitationAmount ??
      0) > 0
  ) {
    return '강수 가능성이 있어요';
  }
  return undefined;
}

function timelineDetail(snapshot: WeatherSnapshot): string {
  const weather = timelineWeatherSummary(snapshot);
  const precipitation = timelinePrecipitationSummary(snapshot);
  return precipitation ? `${weather}\n${precipitation}` : weather;
}

function timelinePrecipitationSummary(
  snapshot: WeatherSnapshot,
): string | undefined {
  const hasPrecipitationForecast =
    (snapshot.precipitationType !== undefined &&
      snapshot.precipitationType !== 'NONE') ||
    (snapshot.precipitationProbability ?? 0) > 0 ||
    (snapshot.precipitationAmountRange?.max ??
      snapshot.precipitationAmountRange?.min ??
      snapshot.precipitationAmount ??
      0) > 0 ||
    (snapshot.snowProbability ?? 0) > 0 ||
    snapshot.snowExpected === true ||
    (snapshot.snowfallAmountRange?.max ??
      snapshot.snowfallAmountRange?.min ??
      snapshot.snowfallAmount ??
      0) > 0;
  if (!hasPrecipitationForecast) return undefined;

  const forecastLabel = precipitationForecastLabel(snapshot);
  const period = precipitationPeriod(snapshot);
  const timedLabel = period
    ? `${precipitationLabel(snapshot)} ${forecastLabel}`
    : forecastLabel;
  return snapshot.precipitationProbability === undefined
    ? timedLabel
    : `${timedLabel} · 강수확률 ${formatWeatherNumber(snapshot.precipitationProbability)}%`;
}

function precipitationForecastLabel(snapshot: WeatherSnapshot): string {
  if (snapshot.precipitationType === 'RAIN_SNOW') return '비·눈 예보';
  if (snapshot.precipitationType === 'SHOWER') return '소나기 예보';
  if (
    snapshot.precipitationType === 'SNOW' ||
    snapshot.snowExpected === true ||
    (snapshot.snowProbability ?? 0) > 0 ||
    (snapshot.snowfallAmount ?? 0) > 0
  ) {
    return '강설 예보';
  }
  if (snapshot.precipitationType === 'RAIN') return '강수 예보';
  return '강수 가능성';
}

function recommendationsForSnapshot(
  snapshot: WeatherSnapshot,
  settings: Partial<NotificationSettings>,
  expandedPreparations = false,
  tieredPreparations = false,
  drynessPreparations = false,
): Recommendation[] {
  return runRecommendationEngine(
    runLifestyleWeatherEngine(runWeatherRuleEngine(snapshot)),
    settings,
    { expandedPreparations, tieredPreparations, drynessPreparations, snapshots: [snapshot] },
  );
}

export function recommendationsForDay(
  day: DailyWeatherForecast,
  hourly: WeatherSnapshot[],
  settings: Partial<NotificationSettings> =
    defaultNotificationSettings('anonymous'),
  expandedPreparations = false,
  tieredPreparations = false,
  drynessPreparations = false,
): Recommendation[] {
  const dayHourly = hourly.flatMap((item) => {
    const pointDate = koreaDate(item.forecastAt ?? item.observedAt).replaceAll('-', '');
    const period = precipitationPeriod(item);
    if (!period) return pointDate === day.date ? [item] : [];
    const rainDate = koreaDate(period.start).replaceAll('-', '');
    if (pointDate === day.date) return [rainDate === day.date ? item : withoutPrecipitation(item)];
    return rainDate === day.date ? [precipitationOnlySnapshot(item)] : [];
  });
  if (dayHourly.length > 0) {
    const facts = runWeatherRuleEngineForHourly(dayHourly);
    return runRecommendationEngine(
      runLifestyleWeatherEngine(facts, dayHourly),
      settings,
      { expandedPreparations, tieredPreparations, drynessPreparations, snapshots: dayHourly },
    );
  }

  const snapshot: WeatherSnapshot = {
    observedAt: `${day.date.slice(0, 4)}-${day.date.slice(4, 6)}-${day.date.slice(6, 8)}T12:00:00+09:00`,
    temperature: day.maxTemperature,
    minTemperature: day.minTemperature,
    maxTemperature: day.maxTemperature,
    precipitationProbability: day.precipitationProbability,
    precipitationAmount: day.precipitationAmount,
    snowProbability: day.snowProbability,
    snowfallAmount: day.snowfallAmount,
    skyCondition: day.skyCondition,
  };
  return recommendationsForSnapshot(snapshot, settings, expandedPreparations, tieredPreparations, drynessPreparations);
}

function supportsExpandedPreparations(catalog: string | undefined): boolean {
  return catalog === PREPARATION_RECOMMENDATION_CATALOG ||
    catalog === TIERED_PREPARATION_CATALOG || catalog === DRYNESS_PREPARATION_CATALOG;
}

async function settingsForRequest(
  db: D1Database,
  installationId: string | undefined,
  authorization?: string,
  widgetSettings?: string,
): Promise<NotificationSettings> {
  let settings: NotificationSettings;
  if (!installationId || !authorization || !await installationOwnerHash(db, installationId, authorization)) {
    settings = defaultNotificationSettings('anonymous');
  } else {
    settings = await getNotificationSettings(db, installationId);
  }
  return withWidgetSettings(settings, widgetSettings);
}

export function withWidgetSettings(
  settings: NotificationSettings,
  encoded?: string,
): NotificationSettings {
  const match = /^u([01])p([01])s([01])o([01])m([01])w([01])c([01])(?:d([01]))?(?:n([01])v([01])f([01]))?$/.exec(
    encoded ?? '',
  );
  if (!match) return settings;
  return {
    ...settings,
    umbrellaEnabled: match[1] === '1',
    parasolEnabled: match[2] === '1',
    heavySnowEnabled: match[3] === '1',
    outerwearEnabled: match[4] === '1',
    maskEnabled: match[5] === '1',
    waterEnabled: match[6] === '1',
    sunscreenEnabled: match[7] === '1',
    drynessEnabled: match[8] === undefined ? settings.drynessEnabled : match[8] === '1',
    snowPreparationEnabled: match[9] === undefined ? settings.snowPreparationEnabled : match[9] === '1',
    uvPreparationEnabled: match[10] === undefined ? settings.uvPreparationEnabled : match[10] === '1',
    pollenEnabled: match[11] === undefined ? settings.pollenEnabled : match[11] === '1',
  };
}

function weekdayLabel(kmaDate: string): string {
  const date = new Date(
    Date.UTC(
      Number(kmaDate.slice(0, 4)),
      Number(kmaDate.slice(4, 6)) - 1,
      Number(kmaDate.slice(6, 8)),
    ),
  );
  return ['일', '월', '화', '수', '목', '금', '토'][date.getUTCDay()];
}

function formatTemperature(value?: number): string {
  return value === undefined ? '--' : formatWeatherNumber(value);
}

function roundOptional(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Number(formatWeatherNumber(value));
}

function maximum(values: number[]): number {
  return values.length === 0 ? 0 : Math.max(...values);
}

export function isFreshMainSnapshot(
  snapshot: WeatherSnapshot,
  now = new Date(),
): boolean {
  const fetchedAt = Date.parse(snapshot.fetchedAt ?? '');
  const forecastAt = Date.parse(snapshot.forecastAt ?? snapshot.observedAt);
  const reference = now.getTime();
  return Number.isFinite(fetchedAt) &&
    Number.isFinite(forecastAt) &&
    fetchedAt >= reference - 90 * 60 * 1000 &&
    fetchedAt <= reference + 5 * 60 * 1000 &&
    forecastAt >= reference - 90 * 60 * 1000 &&
    forecastAt <= reference + 3 * 60 * 60 * 1000;
}

export async function settleWithin<T>(
  promise: Promise<T>,
  fallback: T,
  timeoutMs: number,
): Promise<TimedResult<T>> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ value, timedOut: false })),
      new Promise<TimedResult<T>>((resolve) => {
        timeoutId = setTimeout(
          () => resolve({ value: fallback, timedOut: true }),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export function buildOptionalProviderTimeoutStatusMessages(
  timeouts: OptionalProviderTimeouts,
): WeatherMessagePart[] {
  return [
    timeouts.precipitation
      ? dataStatusMessage(
          '현재 강수',
          '자료를 받아오지 못해 현재 강수 상태를 확인하기 어려워요',
          '기상청 관측분석자료·기상청 레이더',
        )
      : undefined,
    timeouts.warning
      ? dataStatusMessage(
          '기상특보',
          '자료를 받아오지 못해 현재 기상특보 상태를 확인하기 어려워요',
          '기상청 특보정보',
        )
      : undefined,
    timeouts.roadIce
      ? dataStatusMessage(
          '블랙아이스(도로살얼음)',
          '자료를 받아오지 못해 블랙아이스(도로살얼음) 발생 가능 정보를 확인하기 어려워요',
          '기상청 도로살얼음 발생 가능 정보',
        )
      : undefined,
    timeouts.roadControl
      ? dataStatusMessage(
          '도로 통제',
          '자료를 받아오지 못해 현재 도로 통제 상태를 확인하기 어려워요',
          '국가교통정보센터 돌발상황정보',
        )
      : undefined,
  ].filter((message): message is WeatherMessagePart => message !== undefined);
}

export function buildCurrentOptionalDataStatusMessages(input: {
  coordinatesAvailable: boolean;
  precipitationRecord: CollectedCacheRecord<CurrentPrecipitationObservation> | null;
  roadControlRecord: CollectedCacheRecord<OfficialRoadControl | null> | null;
}): WeatherMessagePart[] {
  if (!input.coordinatesAvailable) return [];
  const precipitation = input.precipitationRecord?.status === 'AVAILABLE'
    ? input.precipitationRecord.value
    : undefined;
  return [
    precipitation?.state === 'MISMATCH'
      ? dataStatusMessage(
          '현재 강수',
          '기상청 관측분석자료와 레이더의 판단이 달라 현재 강수 여부를 확정하기 어려워요',
          '기상청 관측분석자료·기상청 레이더',
        )
      : undefined,
  ].filter((message): message is WeatherMessagePart => message !== undefined);
}

function dataStatusMessage(
  itemTitle: string,
  text: string,
  source: string,
  retryable = true,
): WeatherMessagePart {
  return retryable
    ? { role: 'DATA_STATUS', itemTitle, text, source }
    : { role: 'DATA_STATUS', itemTitle, text, source, retryable: false };
}

function logOptionalProviderTimeouts(
  timeouts: OptionalProviderTimeouts & {
    environmentalUv: boolean;
    environmentalAirQuality: boolean;
  },
): void {
  for (const [provider, timedOut] of Object.entries(timeouts)) {
    if (!timedOut) continue;
    console.warn(
      JSON.stringify({
        event: 'today_optional_provider_timed_out',
        provider,
        budgetMs: provider === 'precipitation'
          ? CURRENT_PRECIPITATION_PROVIDER_BUDGET_MS
          : TODAY_OPTIONAL_PROVIDER_BUDGET_MS,
      }),
    );
  }
}
