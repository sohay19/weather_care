import { describe, expect, it } from 'vitest';
import type { ServerEnv, WeatherSnapshot } from '../src/types';
import { kimRainForLocation, mergeKimRainHours, withKimRainTimeline, withKimRainWeek } from '../src/services/kimLocalRain';
import { isKimRainGrid, kimGridBytes, kimGridCell, kimHourlyHundredths } from '../src/node/kimLocalRainFile';

const issue = Date.parse('2026-12-16T18:00:00Z');
const end = Date.parse('2026-12-16T21:00:00Z');
const now = new Date('2026-12-17T01:00:00Z');
const bank = { nx: 57, ny: 124, adminCode: '4139054000',
  coordinates: { latitude: 37.4329667, longitude: 126.8044933 } };
const jeju = { nx: 53, ny: 38, coordinates: { latitude: 33.4996, longitude: 126.5312 } };
const first = { issuedAt: issue, end, amount: 0.42 };
const slot: WeatherSnapshot = {
  observedAt: '2026-12-17T06:00:00+09:00',
  precipitationPeriod: { start: '2026-12-16T20:00:00Z', end: '2026-12-16T21:00:00Z' },
  precipitationAmount: 0,
  precipitationProbability: 60,
};

describe('KIM local rain trial', () => {
  it('decodes the verified cutout and matches original bank and Jeju grid indices', () => {
    const grid = Buffer.alloc(kimGridBytes);
    const header = new DataView(grid.buffer, grid.byteOffset, grid.byteLength);
    header.setInt32(0, 820, true);
    header.setInt32(4, 730, true);
    expect(isKimRainGrid(grid)).toBe(true);
    expect(isKimRainGrid(Buffer.from('# ERROR: file unavailable'))).toBe(false);
    expect(kimGridCell(bank)).toBe((706 - 168) * 820 + 656 - 356);
    expect(kimGridCell(jeju)).toBe((277 - 168) * 820 + 636 - 356);
    expect(kimGridCell({ ...jeju, coordinates: { latitude: 42, longitude: 126 } })).toBeUndefined();
    expect(kimHourlyHundredths(Math.fround(1.85), Math.fround(2.27))).toBe(42);
    expect(kimHourlyHundredths(1.85, 1.85)).toBe(0);
    expect(kimHourlyHundredths(2.27, 2.26)).toBe(0xffff);
    expect(kimHourlyHundredths(-32767, 2.27)).toBe(0xffff);
    expect(kimHourlyHundredths(0, 9.999e20)).toBe(0xffff);
  });

  it('keeps the latest eligible run, including a genuine zero', () => {
    const hours = [first];
    const latest = { issuedAt: issue + 3_600_000, end, amount: 0 };
    expect(mergeKimRainHours([latest, ...hours], now.getTime()).get(end)).toEqual(latest);
    expect(mergeKimRainHours(hours, Date.parse('2026-12-19T10:00:00Z')).size).toBe(0);
  });

  it('serves the same decimal in Today and Weekly on the authenticated test scope', async () => {
    const read: NonNullable<ServerEnv['KIM_LOCAL_RAIN_HOURS']> = async location =>
      location.nx === bank.nx ? [first] : [{ ...first, amount: 0.14 }];
    const testEnv = { TEST_DATA_ENABLED: true, KIM_LOCAL_RAIN_HOURS: read } as ServerEnv;
    expect((await kimRainForLocation(testEnv, jeju, now))?.get(end)?.amount).toBe(0.14);
    expect(await kimRainForLocation({ ...testEnv, TEST_DATA_ENABLED: false }, bank, now)).toBeUndefined();
    const hours = await kimRainForLocation(testEnv, bank, now);
    const [main] = withKimRainTimeline([slot], hours);
    expect(main).toMatchObject({ precipitationAmount: 0.42, precipitationProbability: 60,
      precipitationAmountRange: { type: 'VALUE', min: 0.42, max: 0.42, unit: 'MM' },
      precipitationAmountSource: 'KMA_KIML' });
    const slotWithoutPeriod = { ...slot, precipitationPeriod: null };
    expect(withKimRainTimeline([slotWithoutPeriod], hours)[0]).toMatchObject({
      precipitationAmount: undefined, precipitationAmountRange: undefined,
      precipitationAmountSource: 'KMA_KIML', precipitationProbability: 60,
    });
    expect(withKimRainTimeline([slot], new Map())[0].precipitationAmount).toBeUndefined();
    expect(withKimRainTimeline([slot], new Map([[end, { issuedAt: issue, end, amount: 0 }]]))[0]
      .precipitationAmount).toBe(0);
    expect(withKimRainTimeline([slot])[0]).toBe(slot);
    expect(slot.precipitationAmount).toBe(0);

    const detail = { kind: 'HOURLY' as const, hours: [
      { forecastAt: '2026-12-17T06:00:00+09:00', probability: 60, amountText: '0mm' },
      { forecastAt: '2026-12-17T07:00:00+09:00', probability: 30, amountText: '0mm' },
    ] };
    const week = withKimRainWeek(detail, '20261217', hours)?.hours;
    expect(week).toHaveLength(24);
    expect(week?.slice(5, 7)).toEqual([
      { ...detail.hours[0], amountText: '0.42mm', precipitationAmountSource: 'KMA_KIML' },
      { ...detail.hours[1], amountText: undefined, precipitationAmountSource: 'KMA_KIML' },
    ]);
    const missing = withKimRainWeek(detail, '20261217', new Map())?.hours;
    expect(missing?.every(item => item.amountText === undefined)).toBe(true);
    expect(missing?.[5].probability).toBe(60);
    expect(week?.[23].forecastAt).toBe('2026-12-17T15:00:00Z');
    expect(withKimRainWeek(detail, '20261217')).toBe(detail);
    expect(withKimRainWeek({ ...detail, kind: 'OBSERVATION' }, '20261217', hours)?.hours).toBe(detail.hours);
  });
});
