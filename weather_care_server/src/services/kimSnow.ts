import type { NationwideLocation } from '../regions/nationwideLocation';
import type { ServerEnv, WeatherSnapshot } from '../types';
import { KIM_HOUR_MS, mergeKimRainHours, type KimRainHour } from './kimLocalRain';

type KimSnow = { hours: Map<number, KimRainHour>; days: Map<number, number>; coverageEnd: number };

export async function kimSnowForLocation(env: ServerEnv, location: NationwideLocation, now: Date): Promise<KimSnow | undefined> {
  if (!env.KIM_SNOW_REPLACES_SNO) return undefined;
  const [local, days] = await Promise.all([
    env.KIM_LOCAL_SNOW_HOURS?.(location, now), env.KIM_GLOBAL_SNOW_DAYS?.(location, now),
  ]);
  const hours = mergeKimRainHours(local ?? [], now.getTime());
  const coverageEnd = Math.max(now.getTime(), ...[...hours.values()].map(hour => hour.issuedAt + 48 * KIM_HOUR_MS));
  return { hours, days: days ?? new Map(), coverageEnd };
}

export function withKimSnowTimeline(slots: WeatherSnapshot[], snow: KimSnow | undefined,
  supportsMillimetres = false): WeatherSnapshot[] {
  if (!snow) return slots;
  return slots.map(slot => {
    if (slot.dataRole === 'OBSERVATION') return slot;
    const at = slot.forecastAt ?? slot.observedAt;
    const end = Date.parse(at);
    const hour = snow.hours.get(end);
    const period = slot.precipitationPeriod ?? (hour ? { start: new Date(end - KIM_HOUR_MS).toISOString(), end: at } : slot.precipitationPeriod);
    const valid = Date.parse(period?.end ?? '') === end && end - Date.parse(period?.start ?? '') === KIM_HOUR_MS;
    const amount = valid ? hour?.amount : undefined;
    const rawValue = slot.rawValue && { ...slot.rawValue };
    if (rawValue) {
      delete rawValue.snowfallAmount;
      delete rawValue.snowfallQualitative;
    }
    return { ...slot, rawValue, precipitationPeriod: period,
      snowfallAmount: supportsMillimetres ? amount : undefined,
      snowfallAmountRange: supportsMillimetres && amount !== undefined
        ? { type: 'VALUE', min: amount, max: amount, unit: 'MM', rawValue: `${amount}mm` } : undefined,
      snowfallAmountSource: 'KMA_KIML', snowfallWaterEquivalentMm: amount };
  });
}

export function kimSnowForDay(snow: KimSnow | undefined, compactDate: string, now: Date) {
  if (!snow) return undefined;
  const date = `${compactDate.slice(0, 4)}-${compactDate.slice(4, 6)}-${compactDate.slice(6, 8)}`;
  const start = Date.parse(`${date}T00:00:00+09:00`);
  const end = start + 24 * KIM_HOUR_MS;
  if (end <= now.getTime()) return undefined;
  const hours = Array.from({ length: 24 }, (_, hour) => start + (hour + 1) * KIM_HOUR_MS)
    .flatMap(at => {
      const value = snow.hours.get(at);
      return value === undefined ? [] : [{ forecastAt: new Date(at).toISOString(), amountMm: value.amount }];
    });
  const dailyAmountMm = end > snow.coverageEnd ? snow.days.get(start) : undefined;
  const localDayComplete = hours.length === 24 && dailyAmountMm === undefined;
  return { hours, dailyAmountMm: localDayComplete
    ? Math.round(hours.reduce((total, hour) => total + hour.amountMm, 0) * 100) / 100 : dailyAmountMm,
    dailySource: localDayComplete ? 'KMA_KIML' : dailyAmountMm === undefined ? undefined : 'KMA_KIMG' };
}
