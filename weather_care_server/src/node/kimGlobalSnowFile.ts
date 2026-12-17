import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { coordinatesForLocation, type NationwideLocation } from '../regions/nationwideLocation';
import { KIM_HOUR_MS } from '../services/kimLocalRain';
import { kimHourlyHundredths, kimIssueTime } from './kimLocalRainFile';

export const globalSnowVariables = ['snowl_acc', 'snowc_acc'] as const;
export const globalRainVariables = ['prec_acc'] as const;
export type GlobalPrecipitationKind = 'snow' | 'rain';
const width = 109;
const height = 78;
const wordsPerCell = 7;
const missing = 0xffff;
export const globalSnowGridBytes = 8 + width * height * 4;
export const snowDayMs = 24 * KIM_HOUR_MS;
const koreaOffset = 9 * KIM_HOUR_MS;

export function firstSnowMidnight(issue: number): number {
  return Math.ceil((issue + koreaOffset) / snowDayMs) * snowDayMs - koreaOffset;
}

export function globalSnowLeads(issue: number): number[] {
  const firstLead = (firstSnowMidnight(issue) - issue) / KIM_HOUR_MS;
  return Array.from({ length: wordsPerCell + 1 }, (_, day) => firstLead + 24 * day);
}

export function isGlobalSnowGrid(grid: Buffer): boolean {
  if (grid.length !== globalSnowGridBytes) return false;
  const header = new DataView(grid.buffer, grid.byteOffset, 8);
  return header.getInt32(0, true) === width && header.getInt32(4, true) === height;
}

export async function buildGlobalPrecipitationRun(kind: GlobalPrecipitationKind, issue: number,
  gridPath: (variable: string, lead: number) => string) {
  const leads = globalSnowLeads(issue);
  const variables = kind === 'rain' ? globalRainVariables : globalSnowVariables;
  const grids = await Promise.all(leads.map(lead => Promise.all(variables.map(async variable => {
    const grid = await readFile(gridPath(variable, lead)).catch(() => undefined);
    return grid && isGlobalSnowGrid(grid) ? grid : undefined;
  }))));
  const bytesPerAmount = kind === 'rain' ? 4 : 2;
  const result = Buffer.alloc(width * height * wordsPerCell * bytesPerAmount, 0xff);
  let complete = false;
  for (let day = 0; day < wordsPerCell; day++) {
    const [largeBefore, convectiveBefore] = grids[day];
    const [largeAfter, convectiveAfter] = grids[day + 1];
    if (!largeBefore || !largeAfter || (kind === 'snow' && (!convectiveBefore || !convectiveAfter))) continue;
    complete = true;
    for (let cell = 0; cell < width * height; cell++) {
      const offset = 8 + 4 * cell;
      const output = (cell * wordsPerCell + day) * bytesPerAmount;
      if (kind === 'rain') {
        const before = largeBefore.readFloatLE(offset);
        const after = largeAfter.readFloatLE(offset);
        const delta = after - before;
        if (before >= -1e-6 && after <= 10_000 && delta >= -1e-6) {
          result.writeUInt32LE(Math.round(Math.max(0, delta) * 100), output);
        }
        continue;
      }
      const large = snowDifference(largeBefore.readFloatLE(offset), largeAfter.readFloatLE(offset));
      if (convectiveBefore && convectiveAfter) {
        const convective = snowDifference(convectiveBefore.readFloatLE(offset), convectiveAfter.readFloatLE(offset));
        if (large + convective < missing) result.writeUInt16LE(large + convective, output);
      }
    }
  }
  return complete ? result : undefined;
}

function snowDifference(before: number, after: number): number {
  if (before < -1e-6 || after < -1e-6) return missing;
  return kimHourlyHundredths(Math.max(0, before), Math.max(0, after));
}

export async function readKimGlobalSnow(directory: string, location: NationwideLocation, now: number) {
  return readKimGlobalPrecipitation(directory, location, now, 'snow');
}

export async function readKimGlobalPrecipitation(directory: string, location: NationwideLocation, now: number,
  kind: GlobalPrecipitationKind) {
  const dayAmounts = new Map<number, number>();
  const point = coordinatesForLocation(location);
  if (!point) return dayAmounts;
  // 잘라낸 전구 원본 NetCDF의 위경도, 남쪽부터 1/12도 간격이다.
  const col = Math.round((point.longitude - 123.5) * 12);
  const row = Math.round((point.latitude - (32.5 + 1 / 24)) * 12);
  if (col < 0 || col >= width || row < 0 || row >= height) return dayAmounts;
  const names = await readdir(directory).catch(() => [] as string[]);
  const fileName = new RegExp(`^\\d{10}\\.global-${kind}$`);
  const bytesPerAmount = kind === 'rain' ? 4 : 2;
  const missingAmount = kind === 'rain' ? 0xffffffff : missing;
  for (const name of names.filter(value => fileName.test(value)).sort().reverse()) {
    const issue = kimIssueTime(name.slice(0, 10));
    if (issue > now || issue < now - 72 * KIM_HOUR_MS) continue;
    const file = await open(join(directory, name), 'r').catch(() => undefined);
    if (!file) continue;
    const buffer = Buffer.alloc(wordsPerCell * bytesPerAmount);
    try {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, (row * width + col) * buffer.length);
      if (bytesRead !== buffer.length) continue;
      const first = firstSnowMidnight(issue);
      for (let day = 0; day < wordsPerCell; day++) {
        const start = first + day * snowDayMs;
        const amount = buffer.readUIntLE(day * bytesPerAmount, bytesPerAmount);
        if (amount !== missingAmount && !dayAmounts.has(start)) dayAmounts.set(start, amount / 100);
      }
    } finally {
      await file.close();
    }
  }
  return dayAmounts;
}
