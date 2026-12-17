import { describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { weeklyCalendarDays } from '../src/api/weather';
import type { ServerEnv, WeatherSnapshot } from '../src/types';
import { kimRainForLocation, mergeKimRainHours, withKimGlobalRainWeek, withKimRainTimeline, withKimRainWeek } from '../src/services/kimLocalRain';
import { isKimRainGrid, kimGridBytes, kimGridCell, kimHourlyHundredths } from '../src/node/kimLocalRainFile';
import { buildGlobalPrecipitationRun, globalRainVariables, globalSnowGridBytes, globalSnowLeads,
  readKimGlobalPrecipitation } from '../src/node/kimGlobalSnowFile';
import { nodeServerEnv } from '../src/node/runtime';
import { SqliteD1Database } from '../src/node/sqliteD1';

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
  it('keeps the global daily amount independent of local hours and observations', () => {
    const detail = { kind: 'HOURLY' as const, hours: [{ forecastAt: '2026-12-18T01:00:00+09:00', amountText: '0.4mm' }] };
    const start = Date.parse('2026-12-18T00:00:00+09:00');
    const cutoff = Date.parse('2026-12-18T09:00:00+09:00');
    const days = new Map([[start, 7.3], [Date.parse('2026-12-19T00:00:00+09:00'), 0]]);
    expect(withKimGlobalRainWeek(detail, '20261218', days, cutoff)).toEqual({ ...detail, dailyForecastAmount: 7.3 });
    expect(withKimGlobalRainWeek(detail, '20261218', days, Date.parse('2026-12-19T00:00:00+09:00'))).toBe(detail);
    expect(withKimGlobalRainWeek(undefined, '20261219', days, cutoff))
      .toEqual({ kind: 'EXTENDED', hours: [], dailyForecastAmount: 0 });
    expect(withKimGlobalRainWeek(undefined, '20261220', days, cutoff)).toBeUndefined();
    const observation = { kind: 'OBSERVATION' as const, hours: [], observedAmount: 0.2 };
    expect(withKimGlobalRainWeek(observation, '20261218', days, cutoff)).toBe(observation);
    const shortTerm = { date: '20261218', skyCondition: '맑음', precipitationProbability: 0, precipitationDetail: detail };
    const calendar = weeklyCalendarDays([shortTerm], [], ['2026-12-18', '2026-12-19', '2026-12-20'],
      '2026-12-18', days, cutoff);
    expect(calendar).toMatchObject([
      { date: '20261218', precipitationDetail: { ...detail, dailyForecastAmount: 7.3 } },
      { date: '20261219', forecastSource: 'KMA_KIMG', weatherDataComplete: false,
        precipitationDetail: { kind: 'EXTENDED', hours: [], dailyForecastAmount: 0 } },
    ]);
  });

  it('decodes global cumulative rain as KST calendar-day differences including zero and missing endpoints', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kim-global-rain-'));
    try {
      const issued = Date.parse('2026-12-17T00:00:00Z');
      const path = (variable: string, lead: number) => join(directory, `${variable}-${lead}.bin`);
      const leads = globalSnowLeads(issued);
      expect(globalRainVariables.length * leads.length * 2).toBe(16);
      const grid = Buffer.alloc(globalSnowGridBytes);
      grid.writeInt32LE(109, 0);
      grid.writeInt32LE(78, 4);
      for (const [index, value] of [2.25, 2.65, 2.65].entries()) {
        for (let offset = 8; offset < grid.length; offset += 4) grid.writeFloatLE(value, offset);
        await writeFile(path('prec_acc', leads[index]), grid);
      }
      const result = await buildGlobalPrecipitationRun('rain', issued, path);
      expect(result).toBeDefined();
      await writeFile(join(directory, '2026121700.global-rain'), result!);
      const amounts = await readKimGlobalPrecipitation(directory, bank, issued, 'rain');
      expect([...amounts]).toEqual([
        [Date.parse('2026-12-18T00:00:00+09:00'), 0.4],
        [Date.parse('2026-12-19T00:00:00+09:00'), 0],
      ]);
      const database = new SqliteD1Database(':memory:');
      try {
        const config = { NODE_DATABASE_PATH: '/var/lib/weather-care/weather-care-users-production.sqlite',
          KIM_GLOBAL_RAIN_DIRECTORY: directory };
        expect(nodeServerEnv(database, config).KIM_GLOBAL_RAIN_DAYS).toBeUndefined();
        const production = nodeServerEnv(database, { ...config, KIM_RAIN_REPLACES_PCP: 'true' });
        expect(await production.KIM_GLOBAL_RAIN_DAYS?.(bank, new Date(issued))).toEqual(amounts);
      } finally {
        database.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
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
