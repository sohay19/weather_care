import { describe, expect, it } from 'vitest';
import { globalSnowLeads } from '../src/node/kimGlobalSnowFile';
import { nationwideForecastPlan } from '../src/providers/weather/kmaNationwideForecastProvider';
import { kimSnowForDay, kimSnowForLocation, withKimSnowTimeline } from '../src/services/kimSnow';
import type { ServerEnv, WeatherSnapshot } from '../src/types';

const date = (value: string) => Date.parse(value);
const now = new Date('2026-12-17T04:00:00Z');
const issuedAt = date('2026-12-17T00:00:00Z');
const end = date('2026-12-17T05:00:00Z');
const hours = [{ issuedAt, end, amount: 0.42 }, { issuedAt, end: end + 3_600_000, amount: 0 }];
const location = { nx: 57, ny: 124 };
const env = {
  KIM_SNOW_REPLACES_SNO: true,
  KIM_LOCAL_SNOW_HOURS: async () => hours,
  KIM_GLOBAL_SNOW_DAYS: async () => new Map([
    [date('2026-12-17T15:00:00Z'), 6.53],
    [date('2026-12-18T15:00:00Z'), 1.07],
  ]),
} as ServerEnv;

describe('KIM snowfall', () => {
  it('only replaces the trial forecast with exact hourly water equivalents', async () => {
    const slot: WeatherSnapshot = {
      observedAt: new Date(end).toISOString(), snowfallAmount: 2,
      precipitationProbability: 40, precipitationAmount: 1.12,
    };
    const snow = await kimSnowForLocation(env, location, now);
    const observation: WeatherSnapshot = { ...slot, dataRole: 'OBSERVATION' };
    const [forecast, zero, past, missing] = withKimSnowTimeline([
      slot, { ...slot, observedAt: new Date(end + 3_600_000).toISOString() }, observation,
      { ...slot, observedAt: new Date(end + 2 * 3_600_000).toISOString() },
    ], snow);
    expect(forecast).toMatchObject({ snowfallAmountSource: 'KMA_KIML', snowfallWaterEquivalentMm: 0.42,
      precipitationProbability: 40, precipitationAmount: 1.12 });
    expect(forecast.snowfallAmount).toBeUndefined();
    expect(zero.snowfallWaterEquivalentMm).toBe(0);
    expect(past).toEqual(observation);
    expect(missing.snowfallWaterEquivalentMm).toBeUndefined();
    const [metricSlot, metricObservation] = withKimSnowTimeline([slot, observation], snow, true);
    expect(metricSlot).toMatchObject({ snowfallAmount: 0.42,
      snowfallAmountRange: { type: 'VALUE', unit: 'MM', min: 0.42, max: 0.42 } });
    expect(metricObservation).toEqual(observation);
    expect(await kimSnowForLocation({ ...env, KIM_SNOW_REPLACES_SNO: false }, location, now)).toBeUndefined();
  });

  it('keeps the global amount as a Korean calendar day beyond local coverage', async () => {
    const snow = await kimSnowForLocation(env, location, now);
    expect(kimSnowForDay(snow, '20261218', now)?.dailyAmountMm).toBeUndefined();
    expect(kimSnowForDay(snow, '20261219', now)).toEqual({ hours: [], dailyAmountMm: 1.07, dailySource: 'KMA_KIMG' });
    expect(kimSnowForDay(snow, '20261216', now)).toBeUndefined();
    expect(globalSnowLeads(issuedAt)).toEqual([15, 39, 63, 87, 111, 135, 159, 183]);
    expect(globalSnowLeads(issuedAt + 12 * 3_600_000)).toEqual([3, 27, 51, 75, 99, 123, 147, 171]);
  });

  it('stops nationwide SNO requests only for the configured scope', () => {
    const variables = (kimSnow: boolean) => new Set(nationwideForecastPlan(now, true, kimSnow).map(row => row.variable));
    expect(variables(false).has('SNO')).toBe(true);
    expect(variables(true).has('SNO')).toBe(false);
    expect(variables(true).has('PTY')).toBe(true);
  });
});
