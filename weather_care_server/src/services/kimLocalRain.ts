import type { DailyPrecipitationDetail, WeatherForecast } from '../providers/weather/weatherProvider';
import type { NationwideLocation } from '../regions/nationwideLocation';
import type { ServerEnv, WeatherSnapshot } from '../types';

const kimLocalRainSource = 'KMA_KIML' as const;
export type KimRainEnvironment = Pick<ServerEnv, 'TEST_DATA_ENABLED' | 'KIM_RAIN_REPLACES_PCP' | 'KIM_LOCAL_RAIN_HOURS' | 'KIM_SNOW_REPLACES_SNO'>;
export const KIM_HOUR_MS = 3_600_000;

export interface KimRainHour {
  issuedAt: number;
  end: number;
  amount: number;
}

export function mergeKimRainHours(hours: KimRainHour[], now: number): Map<number, KimRainHour> {
  const byEnd = new Map<number, KimRainHour>();
  for (const hour of hours) {
    const lead = (hour.end - hour.issuedAt) / KIM_HOUR_MS;
    if (!(Number.isInteger(lead) && lead >= 1 && lead <= 48 && hour.issuedAt <= now &&
        hour.end > now - 48 * KIM_HOUR_MS && Number.isFinite(hour.amount) && hour.amount >= 0)) continue;
    const existing = byEnd.get(hour.end);
    if (!existing || hour.issuedAt >= existing.issuedAt) byEnd.set(hour.end, hour);
  }
  return byEnd;
}

export async function kimRainForLocation(env: KimRainEnvironment, location: NationwideLocation, now: Date) {
  if (!env.TEST_DATA_ENABLED && !env.KIM_RAIN_REPLACES_PCP) return undefined;
  const hours = await env.KIM_LOCAL_RAIN_HOURS?.(location, now);
  return hours && mergeKimRainHours(hours, now.getTime());
}

export function withKimRainTimeline(slots: WeatherSnapshot[], hours?: Map<number, KimRainHour>): WeatherSnapshot[] {
  if (!hours) return slots;
  return slots.map(slot => {
    if (slot.dataRole === 'OBSERVATION') return slot;
    const at = slot.forecastAt ?? slot.observedAt;
    const end = Date.parse(at);
    const period = slot.precipitationPeriod ?? (hours.has(end) &&
      slot.qualityFlags?.includes('FORECAST_SOURCE_CELL_MISSING')
      ? { start: new Date(end - KIM_HOUR_MS).toISOString(), end: at } : slot.precipitationPeriod);
    const amount = Date.parse(period?.end ?? '') === end &&
      end - Date.parse(period?.start ?? '') === KIM_HOUR_MS ? hours.get(end)?.amount : undefined;
    const rawValue = slot.rawValue && { ...slot.rawValue };
    if (rawValue) {
      delete rawValue.precipitationAmount;
      delete rawValue.precipitationQualitative;
    }
    return {
      ...slot,
      precipitationPeriod: period,
      rawValue,
      precipitationAmount: amount,
      precipitationAmountRange: amount === undefined ? undefined : {
        type: 'VALUE', min: amount, max: amount, unit: 'MM', rawValue: `${amount}mm`,
      },
      precipitationAmountSource: kimLocalRainSource,
    };
  });
}

export function withKimRainForecast(forecast: WeatherForecast, hours: Map<number, KimRainHour>): WeatherForecast {
  return {
    ...forecast,
    current: withKimRainTimeline([forecast.current], hours)[0],
    hourly: withKimRainTimeline(forecast.hourly, hours),
    timelineHourly: forecast.timelineHourly && withKimRainTimeline(forecast.timelineHourly, hours),
    daily: forecast.daily.map(day => {
      if (day.forecastSource === 'KMA_OBSERVATION') return day;
      const detail = withKimRainWeek(day.precipitationDetail, day.date, hours);
      const amounts = detail?.kind === 'HOURLY'
        ? detail.hours.flatMap(hour => hour.amountText === undefined ? [] : [Number(hour.amountText.slice(0, -2))])
        : [];
      return {
        ...day,
        precipitationDetail: detail,
        precipitationAmount: amounts.length === 24 ? Math.round(amounts.reduce((sum, amount) => sum + amount, 0) * 100) / 100 : undefined,
      };
    }),
  };
}

export function withKimRainWeek(detail: DailyPrecipitationDetail | undefined,
  compactDate: string, hours?: Map<number, KimRainHour>): DailyPrecipitationDetail | undefined {
  if (detail?.kind !== 'HOURLY' || !hours) return detail;
  const day = `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6, 8)}`;
  const start = Date.parse(`${day}T00:00:00+09:00`);
  const byEnd = new Map(detail.hours.map(hour => [Date.parse(hour.forecastAt), hour]));
  const timelineHours = Array.from({ length: 24 }, (_, index) => {
    const end = start + (index + 1) * KIM_HOUR_MS;
    const amount = hours.get(end)?.amount;
    const existing = byEnd.get(end);
    return {
      forecastAt: existing?.forecastAt ?? new Date(end).toISOString().replace('.000Z', 'Z'),
      probability: existing?.probability,
      amountText: amount === undefined ? undefined : `${amount}mm`,
      precipitationAmountSource: kimLocalRainSource,
    };
  });
  return { ...detail, hours: timelineHours };
}

export function withKimGlobalRainWeek(detail: DailyPrecipitationDetail | undefined, compactDate: string,
  days: Map<number, number> | undefined, coverageEnd: number): DailyPrecipitationDetail | undefined {
  if (!days?.size || detail?.kind === 'OBSERVATION') return detail;
  const day = `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6, 8)}`;
  const start = Date.parse(`${day}T00:00:00+09:00`);
  const dailyForecastAmount = days.get(start);
  if (start + 24 * KIM_HOUR_MS <= coverageEnd || dailyForecastAmount === undefined) return detail;
  return { ...(detail ?? { kind: 'EXTENDED', hours: [] }), dailyForecastAmount };
}
