import { open, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { coordinatesForLocation, type NationwideLocation } from '../regions/nationwideLocation';
import { KIM_HOUR_MS, type KimRainHour } from '../services/kimLocalRain';

// API허브 KIML RAIN 부분 격자. 이 영역은 국내 행정경계와 도서를 포함한다.
export const kimGridQuery = { lon1: '123.5', lat1: '32.5', lon2: '132.5', lat2: '39.0' };
const width = 820;
const height = 730;
const cells = width * height;
export const KIM_LEADS = 48;
export const kimGridBytes = 8 + cells * 4;
const cellBytes = KIM_LEADS * 2;
const unavailable = 0xffff;

export function kimIssueTime(issue: string): number {
  return Date.parse(`${issue.slice(0, 4)}-${issue.slice(4, 6)}-${issue.slice(6, 8)}T${issue.slice(8)}:00:00Z`);
}

export function kimGridCell(location: NationwideLocation): number | undefined {
  const point = coordinatesForLocation(location);
  if (!point || !Number.isFinite(point.latitude) || !Number.isFinite(point.longitude) ||
      point.latitude < 30 || point.latitude > 46 || point.longitude < 117 || point.longitude > 139) return;
  // KIML 원본 NetCDF 경위도에 대조한 램버트 격자 계수. API 시계열과 같은 내림을 적용한다.
  const radians = Math.PI / 180;
  const cone = 0.7155665891;
  const radius = 11421.57723 / Math.tan(Math.PI / 4 + point.latitude * radians / 2) ** cone;
  const angle = (point.longitude - 126) * radians * cone;
  const column = Math.floor(587.49994 + radius * Math.sin(angle)) - 356;
  const row = Math.floor(7600.30816 - radius * Math.cos(angle)) - 168;
  if (column < 0 || column >= width || row < 0 || row >= height) return;
  return row * width + column;
}

export function isKimRainGrid(grid: Buffer): boolean {
  if (grid.length !== kimGridBytes) return false;
  const data = new DataView(grid.buffer, grid.byteOffset, grid.byteLength);
  return data.getInt32(0, true) === width && data.getInt32(4, true) === height;
}

export function kimHourlyHundredths(before: number, after: number): number {
  const amount = Math.round(after * 100) - Math.round(before * 100);
  return before >= 0 && after >= 0 && before <= 10000 && after <= 10000 &&
    amount >= 0 && amount < unavailable ? amount : unavailable;
}

export async function buildKimRainRun(pathForLead: (lead: number) => string,
  available: ReadonlySet<number>, zeroTolerance = 0): Promise<Buffer | undefined> {
  if (![...available].some(lead => available.has(lead - 1))) return;
  // 격자마다 48시간을 연속 배치해 앱 요청은 회차당 한 번만 디스크를 읽는다.
  const result = Buffer.alloc(cells * cellBytes, 0xff);
  const output = new DataView(result.buffer, result.byteOffset, result.byteLength);
  let previous: DataView | undefined;
  for (let lead = 0; lead <= KIM_LEADS; lead++) {
    const grid = available.has(lead) ? await readFile(pathForLead(lead)) : undefined;
    const current = grid && isKimRainGrid(grid) ? new DataView(grid.buffer, grid.byteOffset, grid.byteLength) : undefined;
    if (previous && current) {
      for (let cell = 0; cell < cells; cell++) {
        const sourceOffset = 8 + cell * 4;
        const before = previous.getFloat32(sourceOffset, true);
        const after = current.getFloat32(sourceOffset, true);
        const amount = kimHourlyHundredths(before >= -zeroTolerance ? Math.max(0, before) : before,
          after >= -zeroTolerance ? Math.max(0, after) : after);
        output.setUint16(cell * cellBytes + (lead - 1) * 2, amount, true);
      }
    }
    previous = current;
  }
  return result;
}

export async function readKimRainFile(directory: string, location: NationwideLocation, now: number): Promise<KimRainHour[]> {
  const cell = kimGridCell(location);
  if (cell === undefined) return [];
  const names = await readdir(directory).catch(() => [] as string[]);
  const runs = names.filter(name => /^\d{10}\.rain$/.test(name)).map(name => {
    return { name, issuedAt: kimIssueTime(name.slice(0, 10)) };
  }).filter(({ issuedAt }) => issuedAt <= now && issuedAt > now - 72 * KIM_HOUR_MS);
  const hours = await Promise.all(runs.map(async ({ name, issuedAt }) => {
    const file = await open(join(directory, name), 'r').catch(() => undefined);
    if (!file) return [];
    try {
      const values = Buffer.alloc(cellBytes);
      if ((await file.stat()).size !== cells * cellBytes) return [];
      const { bytesRead } = await file.read(values, 0, values.length, cell * cellBytes);
      if (bytesRead !== cellBytes) return [];
      const row = new DataView(values.buffer, values.byteOffset, values.byteLength);
      return Array.from({ length: KIM_LEADS }, (_, hour) => ({
        issuedAt, end: issuedAt + (hour + 1) * KIM_HOUR_MS, amount: row.getUint16(hour * 2, true),
      })).filter(hour => hour.amount !== unavailable).map(hour => ({ ...hour, amount: hour.amount / 100 }));
    } catch {
      return [];
    } finally {
      await file.close();
    }
  }));
  return hours.flat();
}
