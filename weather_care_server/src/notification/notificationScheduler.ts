import { expandNotificationRegions, regionHistoryKey, regionPushData, regionStateStatement, regionStillEnabled, regionTitle, type RegionTarget } from './notificationRegions';
import { weatherDatabase } from '../database/weatherDatabase';
import { readNationwideRegion } from '../services/nationwideWeatherCache';
import { getNationwidePrecipitation } from '../database/nationwidePrecipitationRepository';
import { nationwidePrecipitationAtPoint } from '../providers/precipitation/precipitationObservationProvider';
import { landWarningRegionName, landWarningRegionsForTarget } from '../regions/landWarningRegions';
import { nearestRoadIceRisk, type RoadIceSegment } from '../providers/road/kmaRoadIceProvider';
import { nearestRoadControl, type RoadControlSnapshotItem } from '../providers/traffic/itsRoadControlProvider';
import { cacheRecordIsFresh } from '../database/collectedWeatherRepository';
import { runLifestyleWeatherEngine } from '../lifestyle/lifestyleWeatherEngine';
import { WeatherForecast } from '../providers/weather/weatherProvider';
import {
  KmaWarningRegionMatch,
  KmaWarningTypeCode,
  OfficialWeatherWarning,
} from '../providers/warnings/kmaWarningProvider';
import type { OfficialAlertSettings } from '../validation/notificationSettings';
import { regionMetadataForGrid } from '../regions/regionCatalog';
import { marineWarningZoneName } from '../regions/kmaMarineWarningZones';
import {
  disasterBulletinExpiresAt,
  disasterBulletinIsCurrent,
  disasterBulletinMatchesRegion,
  type KmaDisasterBulletin,
} from '../providers/warnings/kmaDisasterBulletin';
import { kmaGridCoordinates } from '../regions/kmaGridCoordinates';
import { enabledRecommendationTypes, runRecommendationEngine } from '../recommendations/recommendationEngine';
import { runWeatherRuleEngineForHourly } from '../rules/weatherRuleEngine';
import {
  CurrentPrecipitationObservation,
  NotificationSettings,
  OfficialRoadControl,
  RoadIceRisk,
  ServerEnv,
} from '../types';
import { FcmPayload, FcmSendResult, sendBatch } from './fcmClient';
import { BuiltNotification, buildNotification } from './notificationBuilder';
import { precipitationNotice } from './precipitationNotice';
import {
  warningDestination,
  weatherDetailsDestination,
} from './notificationDestination';
import {
  activeWarningNotification,
  changedWarningNotification,
  releasedWarningNotification,
} from '../presentation/officialWarningMessages';
import { ROAD_ICE_ROAD_NUMBERS } from '../providers/road/kmaRoadIceProvider';
import { roadIceNotification } from '../presentation/roadIceMessage';
import { roadControlNotification } from '../presentation/roadControlMessage';
import { installationExpirySql } from '../database/dataRetention';
import { safeErrorName } from '../observability/providerErrorDiagnostics';
import {
  collectedCacheKey,
  getCollectedCache,
} from '../database/collectedWeatherRepository';
import { calculateSunTimes } from '../presentation/sunTimes';
import { assessPipeFreeze } from '../services/pipeFreezeAdvice';
import { formatWeatherNumber } from '../utils/weatherNumber';
import { type CommuteSchedule, isCommuteNotificationTime } from './commuteSchedule';

interface NotificationInstallationRow extends CommuteSchedule, RegionTarget {
  installationId: string;
  token: string;
  nx: number;
  ny: number;
  timezone: string;
  notificationTime: string;
  umbrellaEnabled: number;
  parasolEnabled: number;
  heavySnowEnabled: number;
  outerwearEnabled: number;
  maskEnabled: number;
  waterEnabled: number;
  sunscreenEnabled: number;
  drynessEnabled: number | null;
  todayVisibilityEnabled: number;
  todayOzoneEnabled: number;
  todayWindEnabled: number;
  todayHumidityEnabled: number;
  todayApparentTemperatureEnabled: number;
  snowPreparationEnabled: number | null;
  uvPreparationEnabled: number | null;
  pollenEnabled: number | null;
  blackIceEnabled: number | null;
  carryNotificationEnabled: number | null;
  todayNotificationEnabled: number | null;
  weatherNotificationEnabled: number | null;
  officialAlertSettings?: OfficialAlertSettings;
  dailyWeatherEnabled: number;
  heavyRainEnabled: number;
  heatwaveEnabled: number;
  coldWaveEnabled: number;
  pipeFreezeEnabled: number;
  showerAndLightRainEnabled: number;
  latitude: number | null;
  longitude: number | null;
  currentRainState: number;
  roadIceLevel: number;
  roadIceLinkId: string | null;
  roadControlEventKey: string | null;
  roadControlEnabled: number;
  roadControlKind: 'FULL' | 'PARTIAL' | null;
}

interface PendingNotification {
  installationId: string;
  targetDate: string;
  token: string;
  built: BuiltNotification;
  region?: NotificationInstallationRow;
  rainObservedAt?: string;
  warningStateMutation?: WarningStateMutation;
  roadIceRisk?: RoadIceRisk;
  roadControl?: OfficialRoadControl;
  expiresAt?: string;
  officialAlertKey?: KmaWarningTypeCode | 'bulletin';
}

interface WarningStateRow {
  regionId: string | null;
  typeCode: string;
  typeName: string;
  levelCode: '2' | '3';
  levelName: '주의보' | '경보';
  regionName: string;
  effectiveAt: string;
}

type WarningStateMutation =
  | { operation: 'UPSERT'; warning: OfficialWeatherWarning }
  | { operation: 'DELETE'; typeCode: string };

type NotificationWarningRegionMatch = Pick<KmaWarningRegionMatch, 'regionId' | 'regionName'> & { regionIds?: readonly string[] };

interface SchedulerDependencies {
  now?: Date;
  retentionNow?: Date;
  forecastLoader?: (
    env: ServerEnv,
    nx: number,
    ny: number,
    coordinates?: { latitude: number; longitude: number },
    regionName?: string,
  ) => Promise<WeatherForecast>;
  sender?: (
    env: ServerEnv,
    payloads: FcmPayload[],
  ) => Promise<FcmSendResult[]>;
  precipitationLoader?: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
  ) => Promise<CurrentPrecipitationObservation>;
  warningLoader?: (
    env: ServerEnv,
    regionIds: readonly string[],
  ) => Promise<OfficialWeatherWarning[]>;
  warningRegionResolver?: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
    nx: number,
    ny: number,
    target?: RegionTarget,
  ) => Promise<NotificationWarningRegionMatch>;
  roadIceLoader?: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
    roadNumbers: readonly string[],
  ) => Promise<RoadIceRisk | undefined>;
  roadControlLoader?: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
  ) => Promise<OfficialRoadControl | undefined>;
}

export async function runRecommendationNotificationJob(
  env: ServerEnv,
  dependencies: SchedulerDependencies = {},
): Promise<void> {
  const now = dependencies.now ?? new Date();
  const rows = await expandNotificationRegions(env,
    await notificationInstallations(env.DB, dependencies.retentionNow ?? now), now, true);
  if (rows.length === 0) return;

  const loadForecast = dependencies.forecastLoader ?? defaultForecastLoader;
  const forecastByRegion = new Map<string, Promise<WeatherForecast>>();
  const precipitationByLocation = new Map<
    string,
    Promise<CurrentPrecipitationObservation>
  >();
  const warningsByRegion = new Map<
    string,
    Promise<OfficialWeatherWarning[]>
  >();
  const warningRegionsByLocation = new Map<
    string,
    Promise<NotificationWarningRegionMatch>
  >();
  const roadIceByLocation = new Map<string, Promise<RoadIceRisk | undefined>>();
  const roadControlByLocation = new Map<
    string,
    Promise<OfficialRoadControl | undefined>
  >();
  const pending: PendingNotification[] = [];
  const bulletin = await readCurrentDisasterBulletin(env, now);
  const bulletinInstallations = new Set<string>();

  for (const row of rows) {
    const pendingStart = pending.length;
    const local = localNotificationTime(now, row.timezone);
    const marineZone = marineWarningZoneName(row.regionKey);
    const weatherEnabled = row.weatherNotificationEnabled !== 0;
    const officialEnabled = row.officialAlertSettings?.enabled ?? weatherEnabled;
    if (bulletin && officialEnabled && row.officialAlertSettings?.bulletin !== false &&
        !bulletinInstallations.has(row.installationId)) {
      const candidate = await disasterBulletinNotification(env.DB, row, bulletin);
      if (candidate) {
        pending.push(candidate);
        bulletinInstallations.add(row.installationId);
      }
    }
    let activeWarningCodes: string[] | undefined;
    let roadIce: RoadIceRisk | undefined;
    if (weatherEnabled && !marineZone) {
      await collectCurrentRainNotification(
        env,
        row,
        local.date,
        pending,
        precipitationByLocation,
        dependencies.precipitationLoader ?? defaultPrecipitationLoader,
      );
    }
    if (officialEnabled) {
      activeWarningCodes = await collectOfficialWarningNotifications(
        env,
        row,
        local.date,
        pending,
        warningsByRegion,
        warningRegionsByLocation,
        dependencies.warningLoader ?? defaultWarningLoader,
        dependencies.warningRegionResolver ?? defaultWarningRegionResolver,
      );
    }
    if (marineZone) {
      for (const item of pending.slice(pendingStart)) item.region = row;
      continue;
    }
    if (weatherEnabled) {
      roadIce = await collectRoadIceNotification(
        env,
        row,
        local.date,
        pending,
        roadIceByLocation,
        dependencies.roadIceLoader ?? defaultRoadIceLoader,
      );
      if (row.roadControlEnabled !== 0 && isCommuteNotificationTime(local.time, row)) {
        await collectRoadControlNotification(
          env,
          row,
          local.date,
          pending,
          roadControlByLocation,
          dependencies.roadControlLoader ?? defaultRoadControlLoader,
        );
      }
    }
    const regionKey = `${row.nx}:${row.ny}:${row.latitude}:${row.longitude}:${row.regionName ?? ''}`;
    let forecastPromise = forecastByRegion.get(regionKey);
    if (!forecastPromise) {
      forecastPromise = loadForecast(
        env,
        row.nx,
        row.ny,
        row.latitude !== null && row.longitude !== null
          ? { latitude: row.latitude, longitude: row.longitude }
          : undefined,
        row.regionName,
      );
      forecastByRegion.set(regionKey, forecastPromise);
    }

    try {
      const forecast = await forecastPromise;
      const hourly = forecast.hourly.slice(0, 24);
      for (const item of pending.slice(pendingStart)) {
        const mutation = item.warningStateMutation;
        if (mutation?.operation !== 'UPSERT') continue;
        const code = mutation.warning.typeCode;
        if (code !== 'R' && code !== 'S') continue;
        const notice = precipitationNotice(hourly, code === 'R' ? 'rain' : 'snow', now, Infinity, true);
        if (notice?.forecastDetails) item.built.body += ` ${notice.forecastDetails}`;
      }
      const rules = runWeatherRuleEngineForHourly(hourly, undefined, now);
      const insights = runLifestyleWeatherEngine(rules, hourly, now);
      const recommendations = runRecommendationEngine(
        insights,
        settingsFromRow(row),
        {
          expandedPreparations: true,
          includeLegacyHeavySnowCaution: true,
        },
      ).filter(
        (recommendation) =>
          recommendation.recommended && recommendation.notificationEligible,
      );
      const alreadySent = await sentNotificationKeys(
        env.DB,
        row.installationId,
        local.date,
        row.scopeId,
      );
      if (row.weatherNotificationEnabled !== 0 && row.pipeFreezeEnabled === 1 && !alreadySent.has('PIPE_FREEZE_CAUTION')) {
        const assessment = assessPipeFreeze(forecast, now);
        if (assessment.status === 'AVAILABLE' && assessment.level !== 'CHECK') {
          pending.push({ installationId: row.installationId, targetDate: local.date, token: row.token,
            built: { notification_key: 'PIPE_FREEZE_CAUTION',
              title: '수도관 동파 대비 · ' + assessment.levelLabel,
              body: `향후 48시간 기온 예보 최저 ${formatWeatherNumber(assessment.minimumTemperature!)}℃. 계량기함 보온재·틈새와 노출 수도관을 점검하세요. 앱의 참고 안내예요.`,
              destination: weatherDetailsDestination('PIPE_FREEZE') } });
        }
      }
      const briefingCoordinates = row.latitude !== null && row.longitude !== null
        ? { latitude: row.latitude, longitude: row.longitude }
        : kmaGridCoordinates(row.nx, row.ny);
      const notifications = buildNotification(
        recommendations,
        now,
        forecast,
        {
          regionKey,
          tieredPreparations: true,
          activeWarningCodes,
          roadIce: roadIce !== undefined,
          todayNotificationSettings: settingsFromRow(row),
          preparationSettings: settingsFromRow(row),
          drynessPreparations: row.drynessEnabled != null,
          allowedRecommendedItems: enabledRecommendationTypes(settingsFromRow(row), row.drynessEnabled != null),
          ...(briefingCoordinates
            ? calculateSunTimes(
                now,
                briefingCoordinates.latitude,
                briefingCoordinates.longitude,
              )
            : {}),
        },
      ).filter(
        (notification) => {
          if (alreadySent.has(notification.notification_key)) return false;
          if (notification.notification_key === 'MORNING_BRIEF') {
            return (
              row.dailyWeatherEnabled === 1 &&
              isNotificationTimeDue(local.time, row.notificationTime)
            );
          }
          return row.weatherNotificationEnabled !== 0;
        },
      );

      for (const built of notifications) {
        pending.push({
          installationId: row.installationId,
          targetDate: local.date,
          token: row.token,
          built,
        });
      }
    } catch (error) {
      logNotificationError('recommendation_build_failed', error);
    } finally {
      for (const item of pending.slice(pendingStart)) item.region = row;
    }
  }

  if (pending.length === 0) return;
  // The job can spend seconds loading providers. Recheck the installation and
  // current token immediately before sending; deletion may have happened meanwhile.
  const eligible = await env.DB.batch<CommuteSchedule & { timezone: string }>(pending.map((item) => env.DB.prepare(`SELECT
      i.timezone,
      s.commute_to_work_start AS commuteToWorkStart,
      s.commute_to_work_end AS commuteToWorkEnd,
      s.commute_from_work_start AS commuteFromWorkStart,
      s.commute_from_work_end AS commuteFromWorkEnd
    FROM installations i
    LEFT JOIN notification_settings s ON s.installation_id = i.installation_id
    WHERE i.installation_id = ? AND i.fcm_token = ? AND COALESCE(s.notification_enabled, 0) = 1
      AND i.minimum_age_confirmed_at IS NOT NULL AND i.age_policy_version = 1
      AND (? <> 'PIPE_FREEZE_CAUTION' OR COALESCE(s.pipe_freeze_enabled, 1) = 1)
      AND (? <> 'IMPORTANT_HEAVY_SNOW_CAUTION' OR COALESCE(s.heavy_snow_enabled, 1) = 1)
      AND (? = 0 OR COALESCE(s.black_ice_enabled, 1) = 1)
      AND (? = 0 OR COALESCE(s.road_control_enabled, 1) = 1)
      AND CASE WHEN ? IS NOT NULL THEN
        COALESCE(json_extract(s.official_alert_settings, '$.enabled'), s.weather_notification_enabled, 1) = 1
        AND COALESCE(json_extract(s.official_alert_settings, '$.' || ?), CASE ?
          WHEN 'R' THEN s.heavy_rain_enabled
          WHEN 'S' THEN s.heavy_snow_enabled
          WHEN 'H' THEN s.heatwave_enabled
          WHEN 'C' THEN s.cold_wave_enabled
          ELSE 1 END, 1) = 1
        ELSE (? = 'MORNING_BRIEF' OR COALESCE(s.weather_notification_enabled, 1) = 1) END
      AND NOT EXISTS (SELECT 1 FROM installation_activity a
        WHERE a.installation_id = i.installation_id AND ${installationExpirySql} <= julianday(?))`)
    .bind(item.installationId, item.token, item.built.notification_key, item.built.notification_key,
      item.roadIceRisk ? 1 : 0, item.roadControl ? 1 : 0,
      item.officialAlertKey ?? null, item.officialAlertKey ?? null, item.officialAlertKey ?? null,
      item.built.notification_key,
      (dependencies.retentionNow ?? dependencies.now ?? new Date()).toISOString())));
  const sendAt = dependencies.now ?? new Date();
  const regionEligible = await Promise.all(pending.map(item => regionStillEnabled(env.DB, item.installationId, item.region!, Boolean(item.officialAlertKey))));
  const sendable = pending.filter((item, index) => {
    const current = eligible[index].results[0];
    if (!current || !regionEligible[index] ||
        (item.expiresAt && Date.parse(item.expiresAt) <= sendAt.getTime())) return false;
    return !item.roadControl ||
      isCommuteNotificationTime(localNotificationTime(sendAt, current.timezone).time, current);
  });
  if (!sendable.length) return;
  const payloads = sendable.map<FcmPayload>((item) => ({
    token: item.token,
    title: regionTitle(item.built.title, item.region!),
    body: item.built.body,
    notificationKey: item.built.notification_key,
    notificationTarget: item.built.destination.target,
    notificationTopic: item.built.destination.topic,
    ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
    ...regionPushData(item.region!),
  }));
  let results: FcmSendResult[];
  try {
    results = await (dependencies.sender ?? defaultSender)(env, payloads);
  } catch (error) {
    logNotificationError('fcm_send_failed', error);
    return;
  }
  await recordResults(env.DB, sendable, results, now.toISOString());
}

async function readCurrentDisasterBulletin(env: ServerEnv, now: Date): Promise<KmaDisasterBulletin | undefined> {
  try {
    const snapshot = await getCollectedCache<KmaDisasterBulletin | null>(
      weatherDatabase(env), collectedCacheKey.disasterBulletin,
    );
    if (snapshot?.status === 'AVAILABLE' && snapshot.value && cacheRecordIsFresh(snapshot, 20 * 60_000, now) &&
        disasterBulletinIsCurrent(snapshot.value.issuedAt, now)) return snapshot.value;
  } catch (error) {
    logNotificationError('disaster_bulletin_read_failed', error);
  }
}

async function disasterBulletinNotification(
  db: D1Database, row: NotificationInstallationRow, bulletin: KmaDisasterBulletin,
): Promise<PendingNotification | undefined> {
  const keyCode = row.regionKey?.split('|')[0];
  const regionCode = keyCode && (/^\d{10}$/.test(keyCode) || marineWarningZoneName(keyCode))
    ? keyCode : row.adminCode;
  if (!regionCode || !disasterBulletinMatchesRegion(bulletin.regionCodes, regionCode)) return;
  const { issuedAt } = bulletin;
  const key = 'DISASTER_BULLETIN_' + issuedAt;
  const targetDate = issuedAt.slice(0, 4) + '-' + issuedAt.slice(4, 6) + '-' + issuedAt.slice(6, 8);
  try {
    if (await db.prepare(`SELECT 1 FROM notification_history
      WHERE installation_id=? AND target_date=? AND notification_key=?`)
      .bind(row.installationId, targetDate, key).first()) return;
  } catch (error) {
    logNotificationError('disaster_bulletin_history_failed', error);
    return;
  }
  return {
    installationId: row.installationId,
    targetDate,
    token: row.token,
    expiresAt: disasterBulletinExpiresAt(issuedAt),
    officialAlertKey: 'bulletin',
    built: {
      notification_key: key,
      title: '기상청 방재속보',
      body: bulletin.title + ' · 기상청 날씨누리에서 발표한 방재속보입니다.',
      destination: weatherDetailsDestination('WEATHER_WARNING'),
    },
  };
}

async function notificationInstallations(
  db: D1Database,
  now: Date,
): Promise<NotificationInstallationRow[]> {
  const result = await db
    .prepare(
      `SELECT
         i.installation_id AS installationId,
         i.fcm_token AS token,
         i.nx,
         i.ny,
         i.location_mode AS locationMode,
         i.timezone,
         COALESCE(s.notification_time, '07:00') AS notificationTime,
         s.commute_to_work_start AS commuteToWorkStart,
         s.commute_to_work_end AS commuteToWorkEnd,
         s.commute_from_work_start AS commuteFromWorkStart,
         s.commute_from_work_end AS commuteFromWorkEnd,
         COALESCE(s.umbrella_enabled, 1) AS umbrellaEnabled,
         COALESCE(s.parasol_enabled, 1) AS parasolEnabled,
         COALESCE(s.heavy_snow_enabled, 1) AS heavySnowEnabled,
         COALESCE(s.outerwear_enabled, 1) AS outerwearEnabled,
         COALESCE(s.mask_enabled, 1) AS maskEnabled,
         COALESCE(s.water_enabled, 1) AS waterEnabled,
         COALESCE(s.sunscreen_enabled, 1) AS sunscreenEnabled,
         s.dryness_enabled AS drynessEnabled,
         COALESCE(s.today_visibility_enabled, 1) AS todayVisibilityEnabled,
         COALESCE(s.today_ozone_enabled, 1) AS todayOzoneEnabled,
         COALESCE(s.today_wind_enabled, 1) AS todayWindEnabled,
         COALESCE(s.today_humidity_enabled, 1) AS todayHumidityEnabled,
         COALESCE(s.today_apparent_temperature_enabled, 1) AS todayApparentTemperatureEnabled,
         s.snow_preparation_enabled AS snowPreparationEnabled,
         s.uv_preparation_enabled AS uvPreparationEnabled,
         s.pollen_enabled AS pollenEnabled,
         s.black_ice_enabled AS blackIceEnabled,
         s.carry_notification_enabled AS carryNotificationEnabled,
         s.today_notification_enabled AS todayNotificationEnabled,
         s.weather_notification_enabled AS weatherNotificationEnabled,
         s.official_alert_settings AS officialAlertSettingsJson,
         COALESCE(s.daily_weather_enabled, 1) AS dailyWeatherEnabled,
         COALESCE(s.heavy_rain_enabled, 1) AS heavyRainEnabled,
         COALESCE(s.heatwave_enabled, 1) AS heatwaveEnabled,
         COALESCE(s.cold_wave_enabled, 1) AS coldWaveEnabled,
         COALESCE(s.pipe_freeze_enabled, 1) AS pipeFreezeEnabled,
         COALESCE(s.shower_light_rain_enabled, 1) AS showerAndLightRainEnabled,
         i.latitude,
         i.longitude,
         COALESCE(i.current_rain_state, 0) AS currentRainState,
         COALESCE(i.road_ice_level, 0) AS roadIceLevel,
         i.road_ice_link_id AS roadIceLinkId,
         i.road_control_event_key AS roadControlEventKey,
         COALESCE(s.road_control_enabled, 1) AS roadControlEnabled,
         i.road_control_kind AS roadControlKind
       FROM installations i
       LEFT JOIN notification_settings s
         ON s.installation_id = i.installation_id
       WHERE i.fcm_token IS NOT NULL
          AND TRIM(i.fcm_token) <> ''
          AND i.minimum_age_confirmed_at IS NOT NULL
          AND i.age_policy_version = 1
          AND COALESCE(s.notification_enabled, 0) = 1
         AND NOT EXISTS (SELECT 1 FROM installation_activity a
           WHERE a.installation_id = i.installation_id AND ${installationExpirySql} <= julianday(?))`,
    )
    .bind(now.toISOString())
    .all<NotificationInstallationRow & { officialAlertSettingsJson: string | null }>();
  return result.results.map(({ officialAlertSettingsJson, ...row }) => ({
    ...row,
    officialAlertSettings: officialAlertSettingsJson == null ? undefined : JSON.parse(officialAlertSettingsJson),
  }));
}

async function sentNotificationKeys(
  db: D1Database,
  installationId: string,
  targetDate: string,
  scopeId?: string,
): Promise<Set<string>> {
  const result = await db
    .prepare(
      `SELECT notification_key AS notificationKey
       FROM notification_history
       WHERE installation_id = ? AND target_date = ?`,
    )
    .bind(installationId, targetDate)
    .all<{ notificationKey: string }>();
  return new Set(result.results.filter(row => scopeId ? row.notificationKey.endsWith(`@${scopeId}`) : !row.notificationKey.includes('@'))
    .map(row => scopeId ? row.notificationKey.slice(0, -scopeId.length - 1) : row.notificationKey));
}

async function defaultForecastLoader(
  env: ServerEnv,
  nx: number,
  ny: number,
  coordinates?: { latitude: number; longitude: number },
  regionName?: string,
): Promise<WeatherForecast> {
  const now = new Date();
  const { resolveSavedLocation } = await import('../regions/resolvedLocation');
  const location = await resolveSavedLocation(weatherDatabase(env), { nx, ny, coordinates, regionName }, now);
  const cached = await readNationwideRegion(weatherDatabase(env), location, now, { rain: env });
  if (!cached) throw new Error('COLLECTED_FORECAST_NOT_READY');
  const { readTodayLivingIndices } = await import('../services/livingIndices');
  const { withLivingIndexAdvice } = await import('../services/livingIndexAdvice');
  const indices = await readTodayLivingIndices(weatherDatabase(env), location, now);
  return withLivingIndexAdvice(cached.value.forecast, indices, now);
}

async function defaultSender(
  env: ServerEnv,
  payloads: FcmPayload[],
): Promise<FcmSendResult[]> {
  return sendBatch(
    {
      projectId: env.FCM_PROJECT_ID,
      clientEmail: env.FCM_CLIENT_EMAIL,
      privateKey: env.FCM_PRIVATE_KEY,
    },
    payloads,
  );
}

async function defaultPrecipitationLoader(
  env: ServerEnv,
  latitude: number,
  longitude: number,
): Promise<CurrentPrecipitationObservation> {
  const snapshot = await getNationwidePrecipitation(weatherDatabase(env), new Date());
  if (snapshot) return nationwidePrecipitationAtPoint(snapshot, latitude, longitude);
  const cached = await getCollectedCache<CurrentPrecipitationObservation>(
    weatherDatabase(env),
    collectedCacheKey.precipitation(latitude, longitude),
  );
  if (!cached || cached.status !== 'AVAILABLE') {
    throw new Error('COLLECTED_PRECIPITATION_NOT_READY');
  }
  return cached.value;
}

async function defaultWarningLoader(
  env: ServerEnv,
  regionIds: readonly string[],
): Promise<OfficialWeatherWarning[]> {
  const snapshot = await getCollectedCache<{ warnings: OfficialWeatherWarning[]; marineCoverage?: boolean }>(
    weatherDatabase(env), collectedCacheKey.warningSnapshot,
  );
  if (!snapshot || !cacheRecordIsFresh(snapshot, 45 * 60_000)) throw new Error('COLLECTED_WARNING_SNAPSHOT_NOT_READY');
  if (regionIds.some((id) => marineWarningZoneName(id)) && !snapshot.value.marineCoverage) {
    throw new Error('COLLECTED_MARINE_WARNING_SNAPSHOT_NOT_READY');
  }
  const requested = new Set(regionIds);
  return snapshot.value.warnings.filter((warning) => requested.has(warning.regionId));
}

async function defaultWarningRegionResolver(
  _env: ServerEnv,
  _latitude: number,
  _longitude: number,
  nx: number,
  ny: number,
  target?: RegionTarget,
): Promise<NotificationWarningRegionMatch> {
  const regionIds = landWarningRegionsForTarget(target ?? {
    nx,ny,latitude:_latitude,longitude:_longitude,locationMode:'GPS',
  });
  return { regionId: regionIds[0] ?? '', regionIds,
    regionName: target?.regionName ?? landWarningRegionName(regionIds[0]) ?? '' };
}

async function defaultRoadIceLoader(
  env: ServerEnv,
  latitude: number,
  longitude: number,
  roadNumbers: readonly string[],
): Promise<RoadIceRisk | undefined> {
  const snapshot = await getCollectedCache<RoadIceSegment[]>(weatherDatabase(env), collectedCacheKey.roadIceSnapshot);
  if (snapshot?.status === 'AVAILABLE' && cacheRecordIsFresh(snapshot, 45 * 60_000)) return nearestRoadIceRisk(snapshot.value, latitude, longitude);
  const cached = await getCollectedCache<RoadIceRisk | null>(
    weatherDatabase(env),
    collectedCacheKey.roadIce(latitude, longitude),
  );
  return cached?.value ?? undefined;
}

async function defaultRoadControlLoader(
  env: ServerEnv,
  latitude: number,
  longitude: number,
): Promise<OfficialRoadControl | undefined> {
  const snapshot = await getCollectedCache<RoadControlSnapshotItem[]>(weatherDatabase(env), collectedCacheKey.roadControlSnapshot);
  if (snapshot?.status === 'AVAILABLE' && cacheRecordIsFresh(snapshot, 30 * 60_000)) return nearestRoadControl(snapshot.value, { latitude, longitude });
  const cached = await getCollectedCache<OfficialRoadControl | null>(
    weatherDatabase(env),
    collectedCacheKey.roadControl(latitude, longitude),
  );
  return cached?.value ?? undefined;
}

async function collectRoadIceNotification(
  env: ServerEnv,
  row: NotificationInstallationRow,
  targetDate: string,
  pending: PendingNotification[],
  roadIceByLocation: Map<string, Promise<RoadIceRisk | undefined>>,
  loader: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
    roadNumbers: readonly string[],
  ) => Promise<RoadIceRisk | undefined>,
): Promise<RoadIceRisk | undefined> {
  if (row.blackIceEnabled === 0 || row.latitude === null || row.longitude === null) return;
  const region = regionMetadataForGrid(row.nx, row.ny);
  const displayRegionName = region?.name ?? '현재 위치';
  const locationKey = [
    row.latitude.toFixed(5),
    row.longitude.toFixed(5),
  ].join(':');
  let riskPromise = roadIceByLocation.get(locationKey);
  if (!riskPromise) {
    riskPromise = loader(
      env,
      row.latitude,
      row.longitude,
      ROAD_ICE_ROAD_NUMBERS,
    );
    roadIceByLocation.set(locationKey, riskPromise);
  }

  try {
    const risk = await riskPromise;
    if (!risk) {
      if (row.roadIceLevel > 0) {
        await resetRoadIceState(env.DB, row.installationId, row.scopeId);
      }
      return;
    }
    if (
      row.roadIceLevel === risk.level &&
      row.roadIceLinkId === risk.linkId
    ) {
      return risk;
    }
    const content = roadIceNotification(risk, displayRegionName);
    pending.push({
      installationId: row.installationId,
      targetDate,
      token: row.token,
      built: {
        notification_key: `ROAD_ICE_${risk.linkId}_${risk.level}_${risk.producedAt.replace(/\D/g, '')}`,
        title: content.title,
        body: content.body,
        destination: weatherDetailsDestination('ROAD_ICE'),
      },
      roadIceRisk: risk,
    });
    return risk;
  } catch (error) {
    logNotificationError('road_ice_build_failed', error);
  }
}

async function resetRoadIceState(
  db: D1Database,
  installationId: string,
  scopeId?: string,
): Promise<void> {
  if (scopeId) { await regionStateStatement(db, installationId, scopeId, {road_ice_level:0,road_ice_link_id:null}).run(); return; }
  await db
    .prepare(
      `UPDATE installations
       SET road_ice_level = 0,
           road_ice_link_id = NULL,
           road_ice_observed_at = NULL,
           updated_at = ?
       WHERE installation_id = ?`,
    )
    .bind(new Date().toISOString(), installationId)
    .run();
}

async function collectRoadControlNotification(
  env: ServerEnv,
  row: NotificationInstallationRow,
  targetDate: string,
  pending: PendingNotification[],
  roadControlByLocation: Map<
    string,
    Promise<OfficialRoadControl | undefined>
  >,
  loader: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
  ) => Promise<OfficialRoadControl | undefined>,
): Promise<void> {
  if (row.latitude === null || row.longitude === null) return;
  const locationKey = `${row.latitude.toFixed(5)}:${row.longitude.toFixed(5)}`;
  let controlPromise = roadControlByLocation.get(locationKey);
  if (!controlPromise) {
    controlPromise = loader(env, row.latitude, row.longitude);
    roadControlByLocation.set(locationKey, controlPromise);
  }

  try {
    const control = await controlPromise;
    if (!control) {
      if (row.roadControlEventKey) {
        await resetRoadControlState(env.DB, row.installationId, row.scopeId);
      }
      return;
    }
    if (
      row.roadControlEventKey === control.eventKey &&
      row.roadControlKind === control.controlKind
    ) {
      return;
    }
    const content = roadControlNotification(control);
    pending.push({
      installationId: row.installationId,
      targetDate,
      token: row.token,
      built: {
        notification_key: `ROAD_CONTROL_${notificationSafeKey(control.eventKey)}_${control.controlKind}`,
        title: content.title,
        body: content.body,
        destination: weatherDetailsDestination('COMMUTE'),
      },
      roadControl: control,
    });
  } catch (error) {
    logNotificationError('road_control_build_failed', error);
  }
}

async function resetRoadControlState(
  db: D1Database,
  installationId: string,
  scopeId?: string,
): Promise<void> {
  if (scopeId) { await regionStateStatement(db, installationId, scopeId, {road_control_event_key:null,road_control_kind:null}).run(); return; }
  await db
    .prepare(
      `UPDATE installations
       SET road_control_event_key = NULL,
           road_control_kind = NULL,
           road_control_started_at = NULL,
           updated_at = ?
       WHERE installation_id = ?`,
    )
    .bind(new Date().toISOString(), installationId)
    .run();
}

function notificationSafeKey(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

async function collectOfficialWarningNotifications(
  env: ServerEnv,
  row: NotificationInstallationRow,
  targetDate: string,
  pending: PendingNotification[],
  warningsByRegion: Map<string, Promise<OfficialWeatherWarning[]>>,
  warningRegionsByLocation: Map<string, Promise<NotificationWarningRegionMatch>>,
  loader: (
    env: ServerEnv,
    regionIds: readonly string[],
  ) => Promise<OfficialWeatherWarning[]>,
  regionResolver: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
    nx: number,
    ny: number,
    target?: RegionTarget,
  ) => Promise<NotificationWarningRegionMatch>,
): Promise<string[] | undefined> {
  let regionKey = `${row.nx}:${row.ny}`;

  try {
    const marineZone = marineWarningZoneName(row.regionKey);
    let regionIds: readonly string[];
    let displayRegionName: string;
    if (marineZone) {
      regionIds = [row.regionKey!];
      displayRegionName = marineZone;
    } else {
      const coordinates = row.latitude !== null && row.longitude !== null
        ? { latitude: row.latitude, longitude: row.longitude }
        : kmaGridCoordinates(row.nx, row.ny);
      if (!coordinates) return;
      const locationKey = JSON.stringify([row.regionKey,row.locationMode,row.nx,row.ny,
        row.subscriptionCoordinates ?? {latitude:row.latitude,longitude:row.longitude}]);
      let matchPromise = warningRegionsByLocation.get(locationKey);
      if (!matchPromise) {
        matchPromise = regionResolver(
          env,
          coordinates.latitude,
          coordinates.longitude,
          row.nx,
          row.ny,
          row,
        );
        warningRegionsByLocation.set(locationKey, matchPromise);
      }
      const match = await matchPromise;
      regionIds = match.regionIds ?? [match.regionId];
      displayRegionName = match.regionName;
    }
    if (regionIds.length === 0) return;
    regionKey = regionIds.join(',');
    let warningsPromise = warningsByRegion.get(regionKey);
    if (!warningsPromise) {
      warningsPromise = loader(env, regionIds);
      warningsByRegion.set(regionKey, warningsPromise);
    }

    const warnings = await warningsPromise;
    const current = highestWarningByType(warnings.filter(warning => regionIds.includes(warning.regionId) &&
      (marineZone ? warning.typeCode === 'V' : warning.regionId.startsWith('L'))));
    const previous = await warningStates(env.DB, row.installationId, row.scopeId);
    // 기존 해역 상태는 이미 해당 해역 구독에서만 생성됐다.
    if (marineZone) for (const state of previous) state.regionId ??= row.regionKey!;
    const previousByType = new Map(previous.map((item) => [item.typeCode, item]));

    for (const warning of current.values()) {
      const before = previousByType.get(warning.typeCode);
      if (before && !before.regionId && before.effectiveAt === warning.validFrom &&
          before.regionName === warning.regionName && before.levelCode === warning.levelCode) {
        await applyWarningStateMutation(env.DB,row.installationId,{operation:'UPSERT',warning},row.scopeId);
      } else if (!before || !before.regionId || !regionIds.includes(before.regionId)) {
        await queueOrApplyWarningTransition(
          env.DB,
          row,
          targetDate,
          pending,
          warningKey('ACTIVE', warning.typeCode, warning.validFrom),
          activeWarningNotification(warning, displayRegionName),
          { operation: 'UPSERT', warning },
        );
      } else if (before.levelCode !== warning.levelCode) {
        await queueOrApplyWarningTransition(
          env.DB,
          row,
          targetDate,
          pending,
          warningKey('CHANGED', warning.typeCode, warning.validFrom),
          changedWarningNotification(
            warning,
            before.levelName,
            displayRegionName,
          ),
          { operation: 'UPSERT', warning },
        );
      } else if (
        before.regionId !== warning.regionId || before.effectiveAt !== warning.validFrom ||
        before.regionName !== warning.regionName
      ) {
        await applyWarningStateMutation(env.DB, row.installationId, {
          operation: 'UPSERT',
          warning,
        }, row.scopeId);
      }
      previousByType.delete(warning.typeCode);
    }

    for (const before of previousByType.values()) {
      // 이전 판정 구역이나 이동 전 구역의 해제를 현재 위치로 보내지 않는다.
      if (!before.regionId || !regionIds.includes(before.regionId)) {
        await applyWarningStateMutation(env.DB,row.installationId,{operation:'DELETE',typeCode:before.typeCode},row.scopeId);
        continue;
      }
      await queueOrApplyWarningTransition(
        env.DB,
        row,
        targetDate,
        pending,
        warningKey('RELEASED', before.typeCode, before.effectiveAt),
        releasedWarningNotification(
          { type: before.typeName, level: before.levelName },
          displayRegionName,
        ),
        { operation: 'DELETE', typeCode: before.typeCode },
      );
    }
    return [...current.keys()].filter((code) => isWarningNotificationEnabled(row, code));
  } catch (error) {
    logNotificationError('official_warning_build_failed', error);
  }
}

async function queueOrApplyWarningTransition(
  db: D1Database,
  row: NotificationInstallationRow,
  targetDate: string,
  pending: PendingNotification[],
  notificationKey: string,
  content: { title: string; body: string },
  mutation: WarningStateMutation,
): Promise<void> {
  const typeCode =
    mutation.operation === 'UPSERT'
      ? mutation.warning.typeCode
      : mutation.typeCode;
  if (!isWarningNotificationEnabled(row, typeCode)) {
    await applyWarningStateMutation(db, row.installationId, mutation, row.scopeId);
    return;
  }
  pending.push({
    installationId: row.installationId,
    targetDate,
    token: row.token,
    built: {
      notification_key: marineWarningZoneName(row.regionKey) ? `${notificationKey}_${row.regionKey}` : notificationKey,
      title: content.title,
      body: content.body,
      destination: warningDestination(typeCode),
    },
    warningStateMutation: mutation,
    officialAlertKey: typeCode as KmaWarningTypeCode,
  });
}

function highestWarningByType(
  warnings: readonly OfficialWeatherWarning[],
): Map<string, OfficialWeatherWarning> {
  const selected = new Map<string, OfficialWeatherWarning>();
  for (const warning of warnings) {
    const current = selected.get(warning.typeCode);
    if (!current || Number(warning.levelCode) > Number(current.levelCode)) {
      selected.set(warning.typeCode, warning);
    }
  }
  return selected;
}

async function warningStates(
  db: D1Database,
  installationId: string,
  scopeId?: string,
): Promise<WarningStateRow[]> {
  const result = await db
    .prepare(
      `SELECT warning_type AS typeCode,
              region_id AS regionId,
              warning_name AS typeName,
              level_code AS levelCode,
              level_name AS levelName,
              region_name AS regionName,
              effective_at AS effectiveAt
       FROM ${scopeId ? 'notification_region_warning_state' : 'installation_warning_state'}
       WHERE installation_id = ? ${scopeId ? 'AND scope_id = ?' : ''}`,
    )
    .bind(installationId, ...(scopeId ? [scopeId] : []))
    .all<WarningStateRow>();
  return result.results;
}

async function applyWarningStateMutation(
  db: D1Database,
  installationId: string,
  mutation: WarningStateMutation,
  scopeId?: string,
): Promise<void> {
  if (scopeId) {
    await regionWarningStatement(db, installationId, scopeId, mutation).run();
    return;
  }
  if (mutation.operation === 'DELETE') {
    await db
      .prepare(
        `DELETE FROM installation_warning_state
         WHERE installation_id = ? AND warning_type = ?`,
      )
      .bind(installationId, mutation.typeCode)
      .run();
    return;
  }

  const warning = mutation.warning;
  await db
    .prepare(
      `INSERT INTO installation_warning_state
       (installation_id, warning_type, warning_name, level_code, level_name,
        region_name, effective_at, updated_at, region_id)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS
         (SELECT 1 FROM installations WHERE installation_id = ?)
       ON CONFLICT(installation_id, warning_type) DO UPDATE SET
         warning_name = excluded.warning_name,
         level_code = excluded.level_code,
         level_name = excluded.level_name,
         region_name = excluded.region_name,
         effective_at = excluded.effective_at,
         updated_at = excluded.updated_at,
         region_id = excluded.region_id`,
    )
    .bind(
      installationId,
      warning.typeCode,
      warning.type,
      warning.levelCode,
      warning.level,
      warning.regionName,
      warning.validFrom,
      new Date().toISOString(),
      warning.regionId,
      installationId,
    )
    .run();
}

function regionWarningStatement(db: D1Database, id: string, scope: string, mutation: WarningStateMutation) {
  if (mutation.operation === 'DELETE') return db.prepare(`DELETE FROM notification_region_warning_state
    WHERE installation_id=? AND scope_id=? AND warning_type=?`).bind(id, scope, mutation.typeCode);
  const w = mutation.warning;
  return db.prepare(`INSERT INTO notification_region_warning_state
    (installation_id,scope_id,warning_type,warning_name,level_code,level_name,region_name,effective_at,updated_at,region_id)
    SELECT ?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM notification_regions WHERE installation_id=? AND scope_id=?)
    ON CONFLICT(installation_id,scope_id,warning_type) DO UPDATE SET warning_name=excluded.warning_name,
      level_code=excluded.level_code,level_name=excluded.level_name,region_name=excluded.region_name,
      effective_at=excluded.effective_at,updated_at=excluded.updated_at,region_id=excluded.region_id`)
    .bind(id, scope, w.typeCode, w.type, w.levelCode, w.level, w.regionName, w.validFrom, new Date().toISOString(), w.regionId, id, scope);
}

function isWarningNotificationEnabled(
  row: NotificationInstallationRow,
  typeCode: string,
): boolean {
  if (typeCode === 'R') return row.heavyRainEnabled === 1;
  if (typeCode === 'S') return row.officialAlertSettings?.S ?? (row.heavySnowEnabled === 1);
  if (typeCode === 'H') return row.heatwaveEnabled === 1;
  if (typeCode === 'C') return row.coldWaveEnabled === 1;
  return row.officialAlertSettings?.[typeCode as keyof OfficialAlertSettings] ?? true;
}

function warningKey(
  transition: 'ACTIVE' | 'CHANGED' | 'RELEASED',
  typeCode: string,
  effectiveAt: string,
): string {
  return `OFFICIAL_WARNING_${transition}_${typeCode}_${effectiveAt.replace(/\D/g, '')}`;
}

async function collectCurrentRainNotification(
  env: ServerEnv,
  row: NotificationInstallationRow,
  targetDate: string,
  pending: PendingNotification[],
  precipitationByLocation: Map<
    string,
    Promise<CurrentPrecipitationObservation>
  >,
  loader: (
    env: ServerEnv,
    latitude: number,
    longitude: number,
  ) => Promise<CurrentPrecipitationObservation>,
): Promise<void> {
  if (row.latitude === null || row.longitude === null) return;
  const locationKey = `${row.latitude.toFixed(5)}:${row.longitude.toFixed(5)}`;
  let observationPromise = precipitationByLocation.get(locationKey);
  if (!observationPromise) {
    observationPromise = loader(env, row.latitude, row.longitude);
    precipitationByLocation.set(locationKey, observationPromise);
  }

  try {
    const observation = await observationPromise;
    if (observation.state === 'MISMATCH') return;
    if (observation.state === 'DRY') {
      if (row.currentRainState === 1) {
        await updateCurrentRainState(
          env.DB,
          row.installationId,
          false,
          observation.observedAt,
          row.scopeId,
        );
      }
      return;
    }
    if (row.currentRainState === 1) return;
    if (row.umbrellaEnabled !== 1 || row.showerAndLightRainEnabled !== 1) {
      await updateCurrentRainState(
        env.DB,
        row.installationId,
        true,
        observation.observedAt,
        row.scopeId,
      );
      return;
    }
    pending.push({
      installationId: row.installationId,
      targetDate,
      token: row.token,
      built: {
        notification_key: 'CURRENT_RAIN',
        title: '현재 강수 안내',
        body: '비가 내리고 있을 수 있어요.\n지금 외출한다면 우산을 챙기세요',
        destination: weatherDetailsDestination('PRECIPITATION'),
      },
      rainObservedAt: observation.observedAt,
    });
  } catch (error) {
    logNotificationError('current_rain_build_failed', error);
  }
}

async function updateCurrentRainState(
  db: D1Database,
  installationId: string,
  raining: boolean,
  observedAt: string,
  scopeId?: string,
): Promise<void> {
  if (scopeId) {
    await regionStateStatement(db, installationId, scopeId, {current_rain_state:raining ? 1 : 0}).run(); return;
  }
  await db
    .prepare(
      `UPDATE installations
       SET current_rain_state = ?, current_rain_observed_at = ?, updated_at = ?
       WHERE installation_id = ?`,
    )
    .bind(
      raining ? 1 : 0,
      observedAt,
      new Date().toISOString(),
      installationId,
    )
    .run();
}

async function recordResults(
  db: D1Database,
  pending: PendingNotification[],
  results: FcmSendResult[],
  sentAt: string,
): Promise<void> {
  const statements: D1PreparedStatement[] = [];
  results.forEach((result, index) => {
    const item = pending[index];
    if (!item) return;
    if (result.success) {
      statements.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO notification_history
             (installation_id, target_date, notification_key, sent_at, payload_hash)
             SELECT ?, ?, ?, ?, ? WHERE EXISTS
               (SELECT 1 FROM installations WHERE installation_id = ?)`,
          )
          .bind(
            item.installationId,
            item.targetDate,
            regionHistoryKey(item.built.notification_key,
              item.built.notification_key.startsWith('DISASTER_BULLETIN_') ? undefined : item.region?.scopeId),
            sentAt,
            `${item.built.title}\n${item.built.body}`.slice(0, 160),
            item.installationId,
          ),
      );
      if (item.region?.scopeId) {
        const fields: Record<string, string | number | null> = {};
        if (item.rainObservedAt) fields.current_rain_state = 1;
        if (item.roadIceRisk) { fields.road_ice_level = item.roadIceRisk.level; fields.road_ice_link_id = item.roadIceRisk.linkId; }
        if (item.roadControl) { fields.road_control_event_key = item.roadControl.eventKey; fields.road_control_kind = item.roadControl.controlKind; }
        if (Object.keys(fields).length) statements.push(regionStateStatement(db,item.installationId,item.region.scopeId,fields));
        if (item.warningStateMutation) statements.push(regionWarningStatement(db,item.installationId,item.region.scopeId,item.warningStateMutation));
      } else {
      if (item.rainObservedAt) {
        statements.push(
          db
            .prepare(
              `UPDATE installations
               SET current_rain_state = 1,
                   current_rain_observed_at = ?,
                   updated_at = ?
               WHERE installation_id = ?`,
            )
            .bind(item.rainObservedAt, sentAt, item.installationId),
        );
      }
      if (item.warningStateMutation) {
        const mutation = item.warningStateMutation;
        if (mutation.operation === 'DELETE') {
          statements.push(
            db
              .prepare(
                `DELETE FROM installation_warning_state
                 WHERE installation_id = ? AND warning_type = ?`,
              )
              .bind(item.installationId, mutation.typeCode),
          );
        } else {
          const warning = mutation.warning;
          statements.push(
            db
              .prepare(
                `INSERT INTO installation_warning_state
                 (installation_id, warning_type, warning_name, level_code,
                  level_name, region_name, effective_at, updated_at, region_id)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS
                   (SELECT 1 FROM installations WHERE installation_id = ?)
                 ON CONFLICT(installation_id, warning_type) DO UPDATE SET
                   warning_name = excluded.warning_name,
                   level_code = excluded.level_code,
                   level_name = excluded.level_name,
                   region_name = excluded.region_name,
                   effective_at = excluded.effective_at,
                   updated_at = excluded.updated_at,
                   region_id = excluded.region_id`,
              )
              .bind(
                item.installationId,
                warning.typeCode,
                warning.type,
                warning.levelCode,
                warning.level,
                warning.regionName,
                warning.validFrom,
                sentAt,
                warning.regionId,
                item.installationId,
              ),
          );
        }
      }
      if (item.roadIceRisk) {
        statements.push(
          db
            .prepare(
              `UPDATE installations
               SET road_ice_level = ?,
                   road_ice_link_id = ?,
                   road_ice_observed_at = ?,
                   updated_at = ?
               WHERE installation_id = ?`,
            )
            .bind(
              item.roadIceRisk.level,
              item.roadIceRisk.linkId,
              item.roadIceRisk.producedAt,
              sentAt,
              item.installationId,
            ),
        );
      }
      if (item.roadControl) {
        statements.push(
          db
            .prepare(
              `UPDATE installations
               SET road_control_event_key = ?,
                   road_control_kind = ?,
                   road_control_started_at = ?,
                   updated_at = ?
               WHERE installation_id = ?`,
            )
            .bind(
              item.roadControl.eventKey,
              item.roadControl.controlKind,
              item.roadControl.startedAt,
              sentAt,
              item.installationId,
            ),
        );
      }
      }
    } else {
      logNotificationError('fcm_send_failed', undefined, result.status);
    }
    if (result.unregistered) {
      statements.push(
        db
          .prepare(
            `UPDATE installations
             SET fcm_token = NULL, updated_at = ?
             WHERE installation_id = ? AND fcm_token = ?`,
          )
          .bind(sentAt, item.installationId, item.token),
      );
    }
  });
  if (statements.length > 0) await db.batch(statements);
}

function settingsFromRow(
  row: NotificationInstallationRow,
): Partial<NotificationSettings> {
  return {
    umbrellaEnabled: row.umbrellaEnabled === 1,
    parasolEnabled: row.parasolEnabled === 1,
    heavySnowEnabled: row.heavySnowEnabled === 1,
    outerwearEnabled: row.outerwearEnabled === 1,
    maskEnabled: row.maskEnabled === 1,
    waterEnabled: row.waterEnabled === 1,
    sunscreenEnabled: row.sunscreenEnabled === 1,
    drynessEnabled: row.drynessEnabled == null ? undefined : row.drynessEnabled === 1,
    todayVisibilityEnabled: row.todayVisibilityEnabled !== 0,
    todayOzoneEnabled: row.todayOzoneEnabled !== 0,
    todayWindEnabled: row.todayWindEnabled !== 0,
    todayHumidityEnabled: row.todayHumidityEnabled !== 0,
    todayApparentTemperatureEnabled: row.todayApparentTemperatureEnabled !== 0,
    snowPreparationEnabled: row.snowPreparationEnabled == null ? undefined : row.snowPreparationEnabled === 1,
    uvPreparationEnabled: row.uvPreparationEnabled == null ? undefined : row.uvPreparationEnabled === 1,
    pollenEnabled: row.pollenEnabled == null ? undefined : row.pollenEnabled === 1,
    blackIceEnabled: row.blackIceEnabled == null ? undefined : row.blackIceEnabled === 1,
    carryNotificationEnabled: row.carryNotificationEnabled == null ? undefined : row.carryNotificationEnabled === 1,
    todayNotificationEnabled: row.todayNotificationEnabled == null ? undefined : row.todayNotificationEnabled === 1,
    weatherNotificationEnabled: row.weatherNotificationEnabled == null ? undefined : row.weatherNotificationEnabled === 1,
    dailyWeatherEnabled: row.dailyWeatherEnabled === 1,
    heavyRainEnabled: row.heavyRainEnabled === 1,
    heatwaveEnabled: row.heatwaveEnabled === 1,
    coldWaveEnabled: row.coldWaveEnabled === 1,
  };
}

export function isNotificationTimeDue(
  currentTime: string,
  notificationTime: string,
): boolean {
  const current = minutesOfDay(currentTime);
  const target = minutesOfDay(notificationTime);
  if (current === undefined || target === undefined) return false;
  return current === (Math.ceil(target / 10) * 10) % (24 * 60);
}

function localNotificationTime(
  now: Date,
  timezone: string,
): { date: string; time: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const part = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((item) => item.type === type)?.value ?? '';
    return {
      date: `${part('year')}-${part('month')}-${part('day')}`,
      time: `${part('hour')}:${part('minute')}`,
    };
  } catch {
    return localNotificationTime(now, 'Asia/Seoul');
  }
}

function minutesOfDay(value: string): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) return undefined;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return undefined;
  return hour * 60 + minute;
}

function logNotificationError(
  event:
    | 'recommendation_build_failed'
    | 'current_rain_build_failed'
    | 'official_warning_build_failed'
    | 'disaster_bulletin_read_failed'
    | 'disaster_bulletin_history_failed'
    | 'road_ice_build_failed'
    | 'road_control_build_failed'
    | 'fcm_send_failed',
  error: unknown,
  status?: number,
): void {
  console.error(
    JSON.stringify({
      event,
      ...(status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {}),
      error: error === undefined ? undefined : safeErrorName(error),
    }),
  );
}
