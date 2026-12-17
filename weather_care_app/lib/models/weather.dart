import '../utils/weather_number.dart';
import '../utils/region_name.dart';
import 'recommendation.dart';
import 'lifestyle_message.dart';
import 'precipitation.dart';

class WeatherRegion {
  final int nx;
  final int ny;
  final String name;

  const WeatherRegion({
    required this.nx,
    required this.ny,
    required this.name,
  });

  String get id => '${nx}_$ny';

  factory WeatherRegion.fromJson(Map<String, dynamic> json) {
    return WeatherRegion(
      nx: (json['nx'] as num?)?.toInt() ?? 60,
      ny: (json['ny'] as num?)?.toInt() ?? 121,
      name: displayRegionName(json['name']?.toString() ?? '수원'),
    );
  }
}

class CurrentWeather {
  final double? temperature;
  final String? observedAt;
  final String? dataRole;
  final String? provider;
  final String? forecastAt;
  final String? issuedAt;
  final double? apparentTemperature;
  final String? apparentTemperatureSource;
  final double? kmaApparentTemperature;
  final double? humidity;
  final double? precipitationAmount;
  final String? precipitationType;
  final double? windSpeed;
  final double? windDirection;
  final double? visibilityMeters;
  final String? visibilityObservedAt;
  final String? visibilityStationId;
  final double? visibilityStationDistanceKm;
  final double? uvIndex;
  final String? uvProvider;
  final String? uvStatus;
  final String? uvObservedAt;
  final String? uvStationName;
  final double? uvStationDistanceKm;
  final num? pm10;
  final num? pm25;
  final double? ozone;
  final String? sky;
  final String? airQualityStationName;
  final String? airQualityObservedAt;

  /// 가까운 관측소의 현재 총 적설. 예보 신적설과 별개다.
  final double? snowDepthCm;
  final String? snowDepthStatus;
  final String? snowDepthObservedAt;
  final String? snowDepthStationName;
  final double? snowDepthStationDistanceKm;

  const CurrentWeather({
    required this.temperature,
    this.observedAt,
    this.dataRole,
    this.provider,
    this.forecastAt,
    this.issuedAt,
    this.apparentTemperature,
    this.apparentTemperatureSource,
    this.kmaApparentTemperature,
    this.humidity,
    this.precipitationAmount,
    this.precipitationType,
    this.windSpeed,
    this.windDirection,
    this.visibilityMeters,
    this.visibilityObservedAt,
    this.visibilityStationId,
    this.visibilityStationDistanceKm,
    this.uvIndex,
    this.uvProvider,
    this.uvStatus,
    this.uvObservedAt,
    this.uvStationName,
    this.uvStationDistanceKm,
    this.pm10,
    this.pm25,
    this.ozone,
    this.sky,
    this.airQualityStationName,
    this.airQualityObservedAt,
    this.snowDepthCm,
    this.snowDepthStatus,
    this.snowDepthObservedAt,
    this.snowDepthStationName,
    this.snowDepthStationDistanceKm,
  });

  factory CurrentWeather.fromJson(Map<String, dynamic> json) {
    final c = json['current'] ?? {};
    return CurrentWeather(
      temperature: (c['temperature'] as num?)?.toDouble(),
      observedAt: c['observedAt']?.toString(),
      dataRole: c['dataRole']?.toString(),
      provider: c['provider']?.toString(),
      forecastAt: c['forecastAt']?.toString(),
      issuedAt: c['issuedAt']?.toString(),
      apparentTemperature: (c['apparentTemperature'] as num?)?.toDouble(),
      apparentTemperatureSource: c['apparentTemperatureSource']?.toString(),
      kmaApparentTemperature: (c['kmaApparentTemperature'] as num?)?.toDouble(),
      humidity: (c['humidity'] as num?)?.toDouble(),
      precipitationAmount: _optionalNumber(c['precipitationAmount']),
      precipitationType: _optionalText(c['precipitationType']),
      windSpeed: (c['windSpeed'] as num?)?.toDouble(),
      windDirection: (c['windDirection'] as num?)?.toDouble(),
      visibilityMeters: (c['visibilityMeters'] as num?)?.toDouble(),
      visibilityObservedAt: _optionalText(c['visibilityObservedAt']),
      visibilityStationId: _optionalText(c['visibilityStationId']),
      visibilityStationDistanceKm:
          (c['visibilityStationDistanceKm'] as num?)?.toDouble(),
      uvIndex: (c['uvIndex'] as num?)?.toDouble(),
      uvProvider: _optionalText(c['uvProvider']),
      uvStatus: _optionalText(c['uvStatus']),
      uvObservedAt: _optionalText(c['uvObservedAt']),
      uvStationName: _optionalText(c['uvStationName']),
      uvStationDistanceKm: _optionalNumber(c['uvStationDistanceKm']),
      pm10: _optionalNumber(c['pm10']),
      pm25: _optionalNumber(c['pm25']),
      ozone: _optionalNumber(c['ozone']),
      sky: c['skyCondition']?.toString(),
      airQualityStationName: _optionalText(c['airQualityStationName']),
      airQualityObservedAt: _optionalText(c['airQualityObservedAt']),
      snowDepthCm: _optionalNumber(c['snowDepthCm']),
      snowDepthStatus: _optionalText(c['snowDepthStatus']),
      snowDepthObservedAt: _optionalText(c['snowDepthObservedAt']),
      snowDepthStationName: _optionalText(c['snowDepthStationName']),
      snowDepthStationDistanceKm:
          _optionalNumber(c['snowDepthStationDistanceKm']),
    );
  }

  double? get displayedApparentTemperature =>
      kmaApparentTemperature ?? apparentTemperature;
}

class HourlyWeatherItem {
  final String time;
  final PrecipitationPeriod? precipitationPeriod;
  final bool precipitationPeriodProvided;
  final String? forecastDate;
  final double? temperature;
  final double? apparentTemperature;
  final double? kmaApparentTemperature;
  final double? precipitationProbability;
  final double? precipitationAmount;
  final String? precipitationAmountLabel;
  final bool kimRain;
  final bool? snowExpected;
  // 단기예보 SNO의 해당 1시간 신적설. 현재 지면의 총 적설이 아니다.
  final double? snowfallAmount;
  final String? snowfallAmountLabel;
  final double? snowfallWaterEquivalentMm;
  final double? windSpeed;
  final double? windDirection;
  final double? humidity;
  final double? uvIndex;
  final num? pm10;
  final num? pm25;
  final String? skyCondition;

  const HourlyWeatherItem({
    required this.time,
    this.precipitationPeriod,
    this.precipitationPeriodProvided = false,
    this.forecastDate,
    required this.temperature,
    this.apparentTemperature,
    this.kmaApparentTemperature,
    required this.precipitationProbability,
    required this.precipitationAmount,
    this.precipitationAmountLabel,
    this.kimRain = false,
    required this.snowExpected,
    required this.snowfallAmount,
    this.snowfallAmountLabel,
    this.snowfallWaterEquivalentMm,
    required this.windSpeed,
    this.windDirection,
    this.humidity,
    this.uvIndex,
    this.pm10,
    this.pm25,
    required this.skyCondition,
  });

  factory HourlyWeatherItem.fromJson(Map<String, dynamic> json) {
    final observedAt =
        json['forecastAt']?.toString() ?? json['observedAt']?.toString() ?? '';
    final parsed =
        observedAt.contains('T') ? DateTime.tryParse(observedAt) : null;
    final inKorea =
        parsed?.isUtc == true ? parsed!.add(const Duration(hours: 9)) : parsed;
    final parsedTime = inKorea?.hour.toString().padLeft(2, '0') ?? '--';
    final parsedDate = inKorea == null
        ? null
        : '${inKorea.year.toString().padLeft(4, '0')}-'
            '${inKorea.month.toString().padLeft(2, '0')}-'
            '${inKorea.day.toString().padLeft(2, '0')}';
    final snowfallRange = json['snowfallAmountRange'];
    final hasSnowMm = snowfallRange is Map && snowfallRange['unit'] == 'MM';
    final snowfallAmount =
        hasSnowMm ? null : _optionalNumber(json['snowfallAmount']);
    final legacySnowProbability = _optionalNumber(json['snowProbability']);
    final explicitSnowExpected = json['snowExpected'];
    return HourlyWeatherItem(
      time: json['time']?.toString() ?? parsedTime,
      precipitationPeriod:
          PrecipitationPeriod.fromJson(json['precipitationPeriod'], observedAt),
      precipitationPeriodProvided: json.containsKey('precipitationPeriod'),
      forecastDate: json['forecastDate']?.toString() ?? parsedDate,
      temperature: _optionalNumber(json['temperature']),
      apparentTemperature: _optionalNumber(json['apparentTemperature']),
      kmaApparentTemperature: _optionalNumber(json['kmaApparentTemperature']),
      precipitationProbability:
          _optionalNumber(json['precipitationProbability']),
      precipitationAmount: _optionalNumber(json['precipitationAmount']),
      precipitationAmountLabel: _amountRangeLabel(
        json['precipitationAmountRange'],
        'mm',
      ),
      kimRain: json['precipitationAmountSource'] == 'KMA_KIML',
      snowExpected: explicitSnowExpected == true ||
              (legacySnowProbability != null && legacySnowProbability > 0) ||
              (snowfallAmount != null && snowfallAmount > 0)
          ? true
          : explicitSnowExpected is bool
              ? explicitSnowExpected
              : legacySnowProbability == null
                  ? null
                  : false,
      snowfallAmount: snowfallAmount,
      snowfallWaterEquivalentMm:
          (hasSnowMm ? _optionalNumber(json['snowfallAmount']) : null) ??
              _optionalNumber(json['snowfallWaterEquivalentMm']),
      snowfallAmountLabel:
          hasSnowMm ? null : _amountRangeLabel(snowfallRange, 'cm'),
      windSpeed: _optionalNumber(json['windSpeed']),
      windDirection: _optionalNumber(json['windDirection']),
      humidity: _optionalNumber(json['humidity']),
      uvIndex: _optionalNumber(json['uvIndex']),
      pm10: _optionalNumber(json['pm10']),
      pm25: _optionalNumber(json['pm25']),
      skyCondition: _optionalText(json['skyCondition']),
    );
  }

  double? get displayedApparentTemperature =>
      kmaApparentTemperature ?? apparentTemperature;
}

double? _optionalNumber(Object? value) =>
    value is num && value.isFinite ? value.toDouble() : null;

String? _optionalText(Object? value) =>
    value is String && value.trim().isNotEmpty ? value.trim() : null;

List<String> _stringList(Object? value) => value is List
    ? value
        .map((item) => item.toString().trim())
        .where((item) => item.isNotEmpty)
        .toList(growable: false)
    : const [];

String? _amountRangeLabel(Object? raw, String fallbackUnit) {
  if (raw is! Map<String, dynamic>) return null;
  final type = raw['type']?.toString();
  final min = _optionalNumber(raw['min']);
  final max = _optionalNumber(raw['max']);
  final unit = raw['unit']?.toString() == 'CM' ? 'cm' : fallbackUnit;
  String number(double value) => formatWeatherNumber(value);
  return switch (type) {
    'NONE' => '0$unit',
    'LESS_THAN' when max != null => '${number(max)}$unit 미만',
    'RANGE' when min != null && max != null =>
      '${number(min)}~${number(max)}$unit',
    'AT_LEAST' when min != null => '${number(min)}$unit 이상',
    'VALUE' when min != null => '${number(min)}$unit',
    _ => null,
  };
}

class TimelineItem {
  final String timeLabel;
  final String stateLabel;
  final String detail;
  final List<WeatherRecommendation> recommendations;

  const TimelineItem({
    required this.timeLabel,
    required this.stateLabel,
    required this.detail,
    required this.recommendations,
  });
}

class WeeklyForecastItem {
  final String date;
  final String? forecastDate;
  final String? weatherLabel;
  final bool? weatherDataComplete;
  final DailyPrecipitationDetail? precipitationDetail;
  final double? min;
  final double? max;
  final String? minTemperatureSource;
  final String? maxTemperatureSource;
  final double? averageHumidity;
  final double? maximumWindSpeed;
  final double? maximumUvIndex;
  // 예보는 신적설, KMA_OBSERVATION은 일 최심신적설. 현재 총 적설이 아니다.
  final double? snowfallAmount;
  final Map<DateTime, double> kimSnowHours;
  final double? kimSnowDailyAmountMm;
  final String? kimSnowDailySource;
  final double? snowProbability;
  final String? snowProbabilitySource;
  final WeeklyAirQualityForecast? airQualityForecast;
  final WeeklyAirQualityObservation? airQualityObservation;
  final String? forecastSource;
  final String? issuedAt;
  final String? recordedAt;
  final bool historical;
  final String? observationStationId;
  final double? observationDistanceKm;
  final bool recommendationsAvailable;
  final List<WeatherRecommendation> recommendations;

  const WeeklyForecastItem({
    required this.date,
    this.forecastDate,
    required this.weatherLabel,
    this.weatherDataComplete,
    this.precipitationDetail,
    required this.min,
    required this.max,
    this.minTemperatureSource,
    this.maxTemperatureSource,
    this.averageHumidity,
    this.maximumWindSpeed,
    this.maximumUvIndex,
    this.snowfallAmount,
    this.kimSnowHours = const {},
    this.kimSnowDailyAmountMm,
    this.kimSnowDailySource,
    this.snowProbability,
    this.snowProbabilitySource,
    this.airQualityForecast,
    this.airQualityObservation,
    this.forecastSource,
    this.issuedAt,
    this.recordedAt,
    this.historical = false,
    this.observationStationId,
    this.observationDistanceKm,
    this.recommendationsAvailable = true,
    required this.recommendations,
  });

  factory WeeklyForecastItem.fromJson(Map<String, dynamic> json) {
    var min = _weeklyNumber(json['min']);
    var max = _weeklyNumber(json['max']);
    if (min != null && max != null && min > max) {
      min = null;
      max = null;
    }
    final snowProbability = _weeklyNumber(json['snowProbability']);
    final snow = json['kimSnowfall'];
    final hasSnowMm = json['snowfallAmountUnit'] == 'MM';
    final snowHours = <DateTime, double>{};
    if (snow is Map && snow['hours'] is List) {
      for (final hour in (snow['hours'] as List).whereType<Map>()) {
        final end = DateTime.tryParse(hour['forecastAt']?.toString() ?? '');
        final amount = _optionalNumber(hour['amountMm']);
        if (end != null && amount != null && amount >= 0) {
          snowHours[end.toUtc()] = amount;
        }
      }
    }
    final raw = json['recommendations'];
    final valid = raw is List
        ? raw
            .whereType<Map<String, dynamic>>()
            .where(_validWeeklyRecommendation)
            .toList()
        : <Map<String, dynamic>>[];
    final seen = <RecommendationType>{};
    final active = valid
        .map(WeatherRecommendation.fromJson)
        .where((item) => item.recommended && seen.add(item.type))
        .take(3)
        .toList();
    return WeeklyForecastItem(
      date: _optionalText(json['date']) ?? '',
      forecastDate: _optionalText(json['forecastDate']),
      weatherLabel: _optionalText(json['weatherLabel']),
      weatherDataComplete: json['weatherDataComplete'] is bool
          ? json['weatherDataComplete'] as bool
          : null,
      precipitationDetail:
          DailyPrecipitationDetail.fromJson(json['precipitationDetail']),
      min: min,
      max: max,
      minTemperatureSource: _optionalText(json['minTemperatureSource']),
      maxTemperatureSource: _optionalText(json['maxTemperatureSource']),
      averageHumidity: _weeklyNumber(json['averageHumidity']),
      maximumWindSpeed: _weeklyNumber(json['maximumWindSpeed']),
      maximumUvIndex: _weeklyNumber(json['maximumUvIndex']),
      snowfallAmount: hasSnowMm || json['forecastSource'] == 'KMA_MID_TERM'
          ? null
          : _weeklyNumber(json['snowfallAmount']),
      kimSnowHours: snowHours,
      kimSnowDailyAmountMm:
          (hasSnowMm ? _weeklyNumber(json['snowfallAmount']) : null) ??
              (snow is Map ? _weeklyNumber(snow['dailyAmountMm']) : null),
      kimSnowDailySource:
          (hasSnowMm ? _optionalText(json['snowfallAmountSource']) : null) ??
              (snow is Map ? _optionalText(snow['dailySource']) : null),
      snowProbability:
          json['snowProbabilitySource'] == 'KMA_PRECIPITATION_FORECAST' &&
                  snowProbability != null &&
                  snowProbability >= 0 &&
                  snowProbability <= 100
              ? snowProbability
              : null,
      snowProbabilitySource: _optionalText(json['snowProbabilitySource']),
      airQualityForecast:
          WeeklyAirQualityForecast.fromJson(json['airQualityForecast']),
      airQualityObservation:
          WeeklyAirQualityObservation.fromJson(json['airQualityObservation']),
      forecastSource: _optionalText(json['forecastSource']),
      issuedAt: _optionalText(json['issuedAt']),
      recordedAt: _optionalText(json['recordedAt']),
      historical: json['historical'] == true,
      observationStationId: _optionalText(json['observationStationId']),
      observationDistanceKm: _weeklyNumber(json['observationDistanceKm']),
      recommendationsAvailable: raw is List && valid.length == raw.length,
      recommendations: active,
    );
  }
}

class WeeklyAirQualityForecast {
  final String? pm10Grade;
  final String? pm25Grade;
  final String? ozoneGrade;
  final bool yellowDustMentioned;
  final String? confidence;

  const WeeklyAirQualityForecast({
    this.pm10Grade,
    this.pm25Grade,
    this.ozoneGrade,
    this.yellowDustMentioned = false,
    this.confidence,
  });

  static WeeklyAirQualityForecast? fromJson(Object? value) {
    if (value is! Map<String, dynamic>) return null;
    final forecast = WeeklyAirQualityForecast(
      pm10Grade: _optionalText(value['pm10Grade']),
      pm25Grade: _optionalText(value['pm25Grade']),
      ozoneGrade: _optionalText(value['ozoneGrade']),
      yellowDustMentioned: value['yellowDustMentioned'] == true,
      confidence: switch (_optionalText(value['confidence'])) {
        '높음' => '높음',
        '낮음' => '낮음',
        _ => null,
      },
    );
    return forecast.pm10Grade == null &&
            forecast.pm25Grade == null &&
            forecast.ozoneGrade == null &&
            !forecast.yellowDustMentioned &&
            forecast.confidence == null
        ? null
        : forecast;
  }
}

class WeeklyAirQualityObservation {
  final String stationName;
  final int observedHours;
  final double? pm10;
  final double? pm25;
  final double? ozone;

  const WeeklyAirQualityObservation({
    required this.stationName,
    required this.observedHours,
    this.pm10,
    this.pm25,
    this.ozone,
  });

  static WeeklyAirQualityObservation? fromJson(Object? value) {
    if (value is! Map<String, dynamic>) return null;
    final stationName = _optionalText(value['stationName']);
    final hours = value['observedHours'];
    if (stationName == null || hours is! int || hours < 1 || hours > 24) {
      return null;
    }
    return WeeklyAirQualityObservation(
      stationName: stationName,
      observedHours: hours,
      pm10: _weeklyNumber(value['pm10']),
      pm25: _weeklyNumber(value['pm25']),
      ozone: _weeklyNumber(value['ozone']),
    );
  }
}

double? _weeklyNumber(Object? value) {
  final number =
      value is String ? double.tryParse(value.trim()) : _optionalNumber(value);
  return number?.isFinite == true ? number : null;
}

bool _validWeeklyRecommendation(Map<String, dynamic> json) {
  if (!RecommendationType.values.any((type) => type.apiName == json['type']) ||
      json['recommended'] is! bool) {
    return false;
  }
  if (json['priority'] != null && _optionalNumber(json['priority']) == null) {
    return false;
  }
  for (final key in ['title', 'description', 'validFrom', 'validUntil']) {
    if (json[key] != null && json[key] is! String) return false;
  }
  return true;
}

class BriefingCopy {
  final String short;
  final String medium;
  final String long;
  final String notificationTitle;
  final String notificationBody;

  const BriefingCopy({
    required this.short,
    required this.medium,
    required this.long,
    required this.notificationTitle,
    required this.notificationBody,
  });

  factory BriefingCopy.fromJson(Map<String, dynamic> json) => BriefingCopy(
        short: _optionalText(json['short']) ?? '',
        medium: _optionalText(json['medium']) ?? '',
        long: _optionalText(json['long']) ?? '',
        notificationTitle: _optionalText(json['notificationTitle']) ?? '',
        notificationBody: _optionalText(json['notificationBody']) ?? '',
      );
}

class CanonicalBriefing {
  final String briefingId;
  final String locationKey;
  final String sceneId;
  final String? topic;
  final String scope;
  final String? severity;
  final String? confidence;
  final String? targetFrom;
  final String? targetUntil;
  final String validFrom;
  final String validUntil;
  final String? nextBriefingBoundary;
  final String? dataRole;
  final String? observedAt;
  final String? forecastAt;
  final String? issuedAt;
  final Map<String, dynamic>? sourceLocation;
  final List<String> qualityFlags;
  final List<String> evidenceFields;
  final String? headlineFact;
  final String? supportingFact;
  final String? action;
  final List<String> recommendedItems;
  final Map<String, List<WeatherMessagePart>> preparationEvidence;
  final Map<String, PreparationPeriod> preparationPeriods;
  final String? copyVariantKey;
  final BriefingCopy copy;

  const CanonicalBriefing({
    required this.briefingId,
    required this.locationKey,
    required this.sceneId,
    this.topic,
    required this.scope,
    this.severity,
    this.confidence,
    this.targetFrom,
    this.targetUntil,
    required this.validFrom,
    required this.validUntil,
    this.nextBriefingBoundary,
    this.dataRole,
    this.observedAt,
    this.forecastAt,
    this.issuedAt,
    this.sourceLocation,
    this.qualityFlags = const [],
    this.evidenceFields = const [],
    this.headlineFact,
    this.supportingFact,
    this.action,
    this.recommendedItems = const [],
    this.preparationEvidence = const {},
    this.preparationPeriods = const {},
    this.copyVariantKey,
    required this.copy,
  });

  factory CanonicalBriefing.fromJson(Map<String, dynamic> json) {
    return CanonicalBriefing(
      briefingId: _optionalText(json['briefingId']) ?? '',
      locationKey: _optionalText(json['locationKey']) ?? '',
      sceneId: _optionalText(json['sceneId']) ?? 'DEFAULT',
      topic: _optionalText(json['topic']),
      scope: _optionalText(json['scope']) ?? 'TODAY',
      severity: _optionalText(json['severity']),
      confidence: _optionalText(json['confidence']),
      targetFrom: _optionalText(json['targetFrom']),
      targetUntil: _optionalText(json['targetUntil']),
      validFrom: _optionalText(json['validFrom']) ?? '',
      validUntil: _optionalText(json['validUntil']) ?? '',
      nextBriefingBoundary: _optionalText(json['nextBriefingBoundary']),
      dataRole: _optionalText(json['dataRole']),
      observedAt: _optionalText(json['observedAt']),
      forecastAt: _optionalText(json['forecastAt']),
      issuedAt: _optionalText(json['issuedAt']),
      sourceLocation: json['sourceLocation'] is Map
          ? Map<String, dynamic>.from(json['sourceLocation'] as Map)
          : null,
      qualityFlags: _stringList(json['qualityFlags']),
      evidenceFields: _stringList(json['evidenceFields']),
      headlineFact: _optionalText(json['headlineFact']),
      supportingFact: _optionalText(json['supportingFact']),
      action: _optionalText(json['action']),
      recommendedItems: _stringList(json['recommendedItems']),
      preparationEvidence:
          parsePreparationEvidence(json['preparationEvidence']),
      preparationPeriods: parsePreparationPeriods(json['preparationPeriods']),
      copyVariantKey: _optionalText(json['copyVariantKey']),
      copy: BriefingCopy.fromJson(
        json['copy'] is Map
            ? Map<String, dynamic>.from(json['copy'] as Map)
            : const {},
      ),
    );
  }
}

class BriefingTimelineEntry {
  final String briefingId;
  final String sceneId;
  final String validFrom;
  final String validUntil;
  final String? targetFrom;
  final String? targetUntil;
  final String? action;
  final List<String> recommendedItems;
  final Map<String, List<WeatherMessagePart>> preparationEvidence;
  final Map<String, PreparationPeriod> preparationPeriods;
  final String? copyVariantKey;
  final BriefingCopy copy;

  const BriefingTimelineEntry({
    required this.briefingId,
    required this.sceneId,
    required this.validFrom,
    required this.validUntil,
    this.targetFrom,
    this.targetUntil,
    this.action,
    this.recommendedItems = const [],
    this.preparationEvidence = const {},
    this.preparationPeriods = const {},
    this.copyVariantKey,
    required this.copy,
  });

  factory BriefingTimelineEntry.fromJson(Map<String, dynamic> json) {
    return BriefingTimelineEntry(
      briefingId: _optionalText(json['briefingId']) ?? '',
      sceneId: _optionalText(json['sceneId']) ?? 'DEFAULT',
      validFrom: _optionalText(json['validFrom']) ?? '',
      validUntil: _optionalText(json['validUntil']) ?? '',
      targetFrom: _optionalText(json['targetFrom']),
      targetUntil: _optionalText(json['targetUntil']),
      action: _optionalText(json['action']),
      recommendedItems: _stringList(json['recommendedItems']),
      preparationEvidence:
          parsePreparationEvidence(json['preparationEvidence']),
      preparationPeriods: parsePreparationPeriods(json['preparationPeriods']),
      copyVariantKey: _optionalText(json['copyVariantKey']),
      copy: BriefingCopy.fromJson(
        json['copy'] is Map
            ? Map<String, dynamic>.from(json['copy'] as Map)
            : const {},
      ),
    );
  }
}

class TodayLivingIndices {
  final String pollenStatus;
  final List<PollenRisk> pollen;
  final String? airStagnationLevel;
  final String? airStagnationForecastAt;

  const TodayLivingIndices({
    required this.pollenStatus,
    required this.pollen,
    this.airStagnationLevel,
    this.airStagnationForecastAt,
  });

  factory TodayLivingIndices.fromJson(Map<String, dynamic> json) {
    final stagnation = json['airStagnation'];
    return TodayLivingIndices(
      pollenStatus: json['pollenStatus']?.toString() ?? 'UNAVAILABLE',
      pollen: (json['pollen'] as List<dynamic>? ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(PollenRisk.fromJson)
          .toList(growable: false),
      airStagnationLevel: stagnation is Map<String, dynamic>
          ? _optionalText(stagnation['level'])
          : null,
      airStagnationForecastAt: stagnation is Map<String, dynamic>
          ? _optionalText(stagnation['forecastAt'])
          : null,
    );
  }
}

class PollenRisk {
  final String species;
  final String level;

  const PollenRisk({required this.species, required this.level});

  factory PollenRisk.fromJson(Map<String, dynamic> json) => PollenRisk(
        species: json['species']?.toString() ?? '',
        level: json['level']?.toString() ?? '',
      );
}

class SnowDepthObservation {
  final DateTime observedAt;
  final double depthCm;
  final String stationId;
  final String? stationName;
  final double? distanceKm;

  const SnowDepthObservation(
      {required this.observedAt,
      required this.depthCm,
      required this.stationId,
      this.stationName,
      this.distanceKm});

  static SnowDepthObservation? fromJson(Map<String, dynamic> json) {
    final time = DateTime.tryParse(json['observedAt']?.toString() ?? '');
    final depth = _optionalNumber(json['depthCm']);
    final station = json['stationId']?.toString().trim() ?? '';
    if (time == null ||
        depth == null ||
        !depth.isFinite ||
        depth < 0 ||
        depth > 1000 ||
        station.isEmpty) {
      return null;
    }
    return SnowDepthObservation(
        observedAt: time,
        depthCm: depth,
        stationId: station,
        stationName: _optionalText(json['stationName']),
        distanceKm: _optionalNumber(json['distanceKm']));
  }
}

class TodayWeatherResponse {
  final String dataSource;
  final String? generatedAt;
  final DateTime? receivedAt;
  final WeatherRegion region;
  final String brief;
  final String? briefExpiresAt;
  final CanonicalBriefing? briefing;
  final List<BriefingTimelineEntry> briefingTimeline;
  final String? sunriseAt;
  final String? sunsetAt;
  final CurrentWeather current;
  final TodayLivingIndices? livingIndices;
  final List<SnowDepthObservation> snowDepthHistory;
  final List<WeatherRecommendation> recommendations;
  final List<LifestyleMessage> lifestyleMessages;
  final List<WeatherMessagePart> dataStatusMessages;
  final List<TimelineItem> timeline;
  final List<HourlyWeatherItem> hourly;
  final List<HourlyWeatherItem>? timelineHourly;

  const TodayWeatherResponse({
    required this.dataSource,
    this.generatedAt,
    this.receivedAt,
    required this.region,
    required this.brief,
    this.briefExpiresAt,
    this.briefing,
    this.briefingTimeline = const [],
    this.sunriseAt,
    this.sunsetAt,
    required this.current,
    this.livingIndices,
    this.snowDepthHistory = const [],
    required this.recommendations,
    required this.lifestyleMessages,
    this.dataStatusMessages = const [],
    required this.timeline,
    required this.hourly,
    this.timelineHourly,
  });

  TodayWeatherResponse withRegionName(String name) => TodayWeatherResponse(
        dataSource: dataSource,
        generatedAt: generatedAt,
        receivedAt: receivedAt,
        region: WeatherRegion(nx: region.nx, ny: region.ny, name: name),
        brief: brief,
        briefExpiresAt: briefExpiresAt,
        briefing: briefing,
        briefingTimeline: briefingTimeline,
        sunriseAt: sunriseAt,
        sunsetAt: sunsetAt,
        current: current,
        livingIndices: livingIndices,
        snowDepthHistory: snowDepthHistory,
        recommendations: recommendations,
        lifestyleMessages: lifestyleMessages,
        dataStatusMessages: dataStatusMessages,
        timeline: timeline,
        hourly: hourly,
        timelineHourly: timelineHourly,
      );

  factory TodayWeatherResponse.fromJson(Map<String, dynamic> json,
      {DateTime? receivedAt}) {
    final recs = (json['recommendations'] as List<dynamic>? ?? [])
        .whereType<Map<String, dynamic>>()
        .map((e) => WeatherRecommendation.fromJson(e))
        .toList();
    final lifestyles = (json['lifestyleMessages'] as List<dynamic>? ?? [])
        .whereType<Map<String, dynamic>>()
        .map((e) => LifestyleMessage.fromJson(e))
        .toList();
    final dataStatusMessages =
        (json['dataStatusMessages'] as List<dynamic>? ?? [])
            .whereType<Map<String, dynamic>>()
            .map(WeatherMessagePart.fromJson)
            .where((part) => part.text.isNotEmpty)
            .toList();
    final timeline = (json['timeline'] as List<dynamic>? ?? [])
        .whereType<Map<String, dynamic>>()
        .map(
          (e) => TimelineItem(
            timeLabel: e['timeLabel']?.toString() ?? '',
            stateLabel: e['stateLabel']?.toString() ?? '',
            detail: e['detail']?.toString() ?? '',
            recommendations: ((e['recommendations'] as List<dynamic>? ?? [])
                    .whereType<Map<String, dynamic>>()
                    .map((x) => WeatherRecommendation.fromJson(x))
                    .toList())
                .take(3)
                .toList(),
          ),
        )
        .toList();
    final hourly = (json['hourly'] as List<dynamic>? ?? [])
        .whereType<Map<String, dynamic>>()
        .map(HourlyWeatherItem.fromJson)
        .toList();
    final timelineHourly = (json['timelineHourly'] as List<dynamic>?)
        ?.whereType<Map<String, dynamic>>()
        .map(HourlyWeatherItem.fromJson)
        .toList();
    final briefing = json['briefing'];
    final briefingTimeline =
        (json['briefingTimeline'] as List<dynamic>? ?? const [])
            .whereType<Map<String, dynamic>>()
            .map(BriefingTimelineEntry.fromJson)
            .where((entry) =>
                entry.briefingId.isNotEmpty &&
                entry.validFrom.isNotEmpty &&
                entry.validUntil.isNotEmpty)
            .toList(growable: false);

    return TodayWeatherResponse(
      dataSource: json['dataSource']?.toString() ?? '서버 데이터',
      generatedAt: _optionalText(json['generatedAt']),
      receivedAt: receivedAt,
      region: WeatherRegion.fromJson(
        json['region'] as Map<String, dynamic>? ??
            {'name': '수원', 'nx': 60, 'ny': 121},
      ),
      brief: json['brief']?.toString() ?? '외출 전에 시간별 예보를 확인하세요.',
      briefExpiresAt: json['briefExpiresAt']?.toString(),
      briefing: briefing is Map
          ? CanonicalBriefing.fromJson(Map<String, dynamic>.from(briefing))
          : null,
      briefingTimeline: briefingTimeline,
      sunriseAt: _optionalText(json['sunriseAt']),
      sunsetAt: _optionalText(json['sunsetAt']),
      livingIndices: json['livingIndices'] is Map<String, dynamic>
          ? TodayLivingIndices.fromJson(
              json['livingIndices'] as Map<String, dynamic>)
          : null,
      current: CurrentWeather.fromJson(json),
      snowDepthHistory: (json['snowDepthHistory'] as List<dynamic>? ?? const [])
          .whereType<Map<String, dynamic>>()
          .map(SnowDepthObservation.fromJson)
          .whereType<SnowDepthObservation>()
          .toList(),
      recommendations: recs,
      lifestyleMessages: lifestyles,
      dataStatusMessages: dataStatusMessages,
      timeline: timeline,
      hourly: hourly,
      timelineHourly: timelineHourly,
    );
  }
}

class WeeklyWeatherResponse {
  final List<WeeklyForecastItem> days;
  final List<WeeklyForecastItem>? upcomingDays;
  final String? generatedAt;
  final DateTime? receivedAt;

  const WeeklyWeatherResponse(
      {required this.days,
      this.upcomingDays,
      this.generatedAt,
      this.receivedAt});

  factory WeeklyWeatherResponse.fromJson(Map<String, dynamic> json,
      {DateTime? receivedAt}) {
    List<WeeklyForecastItem> parseDays(Object? raw) =>
        (raw is List ? raw : const [])
            .whereType<Map<String, dynamic>>()
            .map(WeeklyForecastItem.fromJson)
            .toList();
    return WeeklyWeatherResponse(
      days: parseDays(json['days']),
      upcomingDays:
          json['upcomingDays'] is List ? parseDays(json['upcomingDays']) : null,
      generatedAt: _optionalText(json['generatedAt']),
      receivedAt: receivedAt,
    );
  }
}

class ComparisonResponse {
  final bool comparisonAvailable;
  final bool requestFailed;
  final String? targetDate;

  /// 오직 비교 카드의 '다음 시간 예보' 값이다.
  /// 선택 지역의 현재 날씨나 [CurrentWeather]를 대체하지 않는다.
  final ComparisonWeatherSnapshot? current;

  /// [current]와 같은 선택지역 격자·시각 기준의 '어제 실황' 값이다.
  final ComparisonWeatherSnapshot? comparison;
  final ComparisonBasis? basis;

  const ComparisonResponse({
    required this.comparisonAvailable,
    this.requestFailed = false,
    this.targetDate,
    this.current,
    this.comparison,
    this.basis,
  });

  const ComparisonResponse.unavailable()
      : comparisonAvailable = false,
        requestFailed = false,
        targetDate = null,
        current = null,
        comparison = null,
        basis = null;

  const ComparisonResponse.failed()
      : comparisonAvailable = false,
        requestFailed = true,
        targetDate = null,
        current = null,
        comparison = null,
        basis = null;

  factory ComparisonResponse.fromJson(Map<String, dynamic> json) {
    final currentJson = json['current'];
    final comparisonJson = json['comparison'];
    final basisJson = json['basis'];
    return ComparisonResponse(
      comparisonAvailable: json['comparisonAvailable'] == true &&
          currentJson is Map &&
          comparisonJson is Map,
      targetDate: json['targetDate']?.toString(),
      current: currentJson is Map
          ? ComparisonWeatherSnapshot.fromJson(
              Map<String, dynamic>.from(currentJson),
            )
          : null,
      comparison: comparisonJson is Map
          ? ComparisonWeatherSnapshot.fromJson(
              Map<String, dynamic>.from(comparisonJson),
            )
          : null,
      basis: basisJson is Map
          ? ComparisonBasis.fromJson(Map<String, dynamic>.from(basisJson))
          : null,
    );
  }
}

class ComparisonBasis {
  final String? provider;
  final String? dataRole;
  final String? stationId;
  final double? distanceKm;
  final int? gridX;
  final int? gridY;
  final String? currentForecastAt;
  final String? forecastIssuedAt;
  final String? currentObservedAt;
  final String? comparisonObservedAt;

  const ComparisonBasis({
    this.provider,
    this.dataRole,
    this.stationId,
    this.distanceKm,
    this.gridX,
    this.gridY,
    this.currentForecastAt,
    this.forecastIssuedAt,
    this.currentObservedAt,
    this.comparisonObservedAt,
  });

  factory ComparisonBasis.fromJson(Map<String, dynamic> json) {
    return ComparisonBasis(
      provider: json['provider']?.toString(),
      dataRole: json['dataRole']?.toString(),
      stationId: json['stationId']?.toString(),
      distanceKm: (json['distanceKm'] as num?)?.toDouble(),
      gridX: (json['gridX'] as num?)?.toInt(),
      gridY: (json['gridY'] as num?)?.toInt(),
      currentForecastAt: json['currentForecastAt']?.toString(),
      forecastIssuedAt: json['forecastIssuedAt']?.toString(),
      currentObservedAt: json['currentObservedAt']?.toString(),
      comparisonObservedAt: json['comparisonObservedAt']?.toString(),
    );
  }
}

class ComparisonWeatherSnapshot {
  final double? temperature;
  final double? apparentTemperature;
  final num? pm10;
  final num? pm25;
  final String? skyCondition;

  const ComparisonWeatherSnapshot({
    this.temperature,
    this.apparentTemperature,
    this.pm10,
    this.pm25,
    this.skyCondition,
  });

  factory ComparisonWeatherSnapshot.fromJson(Map<String, dynamic> json) {
    return ComparisonWeatherSnapshot(
      temperature: (json['temperature'] as num?)?.toDouble(),
      apparentTemperature: ((json['apparentTemperature'] ??
              json['apparent_temperature']) as num?)
          ?.toDouble(),
      pm10: _optionalNumber(json['pm10']),
      pm25: _optionalNumber(json['pm25']),
      skyCondition: (json['skyCondition'] ?? json['summary'])?.toString(),
    );
  }
}
