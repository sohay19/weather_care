import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { getApiHubUsage } from '../database/apiUsageRepository';
import { KIM_HOUR_MS } from '../services/kimLocalRain';
import { apiHubBudgetedFetch } from '../services/apiHubFetch';
import { mapWithConcurrency } from '../utils/concurrencyLimiter';
import { buildKimRainRun, isKimRainGrid, kimGridBytes, kimGridQuery, kimIssueTime, KIM_LEADS } from './kimLocalRainFile';
import { nodeDatabasePath, nodeWeatherDatabasePath } from './runtime';
import { asD1Database, SqliteD1Database } from './sqliteD1';
import { buildGlobalPrecipitationRun, globalRainVariables, globalSnowGridBytes, globalSnowLeads, globalSnowVariables,
  isGlobalSnowGrid, type GlobalPrecipitationKind } from './kimGlobalSnowFile';

// 다른 자료에 남겨 둘 공용 API허브 전송 여유를 보존한다.
const kimBudgetCeiling = 4_000_000_000;
const issueInterval = 6 * KIM_HOUR_MS;
const leads = Array.from({ length: KIM_LEADS + 1 }, (_, lead) => lead);

async function publish(path: string, bytes: Buffer): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function collectRun(db: D1Database, key: string, directory: string, issue: string, names: string[], snow: boolean) {
  const forLead = (lead: number) => `${issue}-${lead}.bin`;
  const available = new Set(leads.filter(lead => names.includes(forLead(lead))));
  const readyName = `${issue}.rain`;
  if (available.size === leads.length && names.includes(readyName)) return false;
  const fetchGrid = apiHubBudgetedFetch({ db, provider: snow ? 'KIM_LOCAL_SNOW_GRID' : 'KIM_LOCAL_RAIN_GRID', now: new Date(),
    clock: () => new Date(), sourceVersion: issue, maxBytes: kimGridBytes });
  let attempted = 0;
  let received = 0;
  let stopped = false;
  async function download(lead: number) {
    if (available.has(lead) || stopped) return;
    if ((await getApiHubUsage(db)).responseBytes + kimGridBytes > kimBudgetCeiling) {
      stopped = true;
      console.log(JSON.stringify({ event: 'kim_rain_grid_budget_deferred', issue }));
      return;
    }
    const query = new URLSearchParams({ group: 'KIML', vars: snow ? 'SNOW' : 'RAIN', tmfc: issue, hf: String(lead),
      ...kimGridQuery, dataType: 'BIN', authKey: key });
    attempted++;
    try {
      const response = await fetchGrid(`https://apihub.kma.go.kr/api/typ06/url/nwp_nc_sfc2d_down.php?${query}`,
        { signal: AbortSignal.timeout(35_000) });
      if ([401, 403, 429].includes(response.status)) stopped = true;
      const grid = Buffer.from(await response.arrayBuffer());
      if (!response.ok || !isKimRainGrid(grid)) {
        console.log(JSON.stringify({ event: 'kim_rain_grid_unavailable', issue, lead, status: response.status,
          bytes: grid.length }));
        return;
      }
      await publish(join(directory, forLead(lead)), grid);
      available.add(lead);
      received++;
    } catch (error) {
      if (error instanceof Error && error.message === 'APIHUB_BUDGET_EXHAUSTED') stopped = true;
      console.warn(JSON.stringify({ event: 'kim_rain_grid_request_failed', issue, lead }));
    }
  }

  // 최신 회차의 최장 예측 파일이 올라오면 나머지 시간을 한 번씩 수집한다.
  await download(KIM_LEADS);
  if (available.has(KIM_LEADS)) {
    await mapWithConcurrency(leads, 3, download);
    if (received || !names.includes(readyName)) {
      const rain = await buildKimRainRun(lead => join(directory, forLead(lead)), available, snow ? 1e-6 : 0);
      if (rain) await publish(join(directory, readyName), rain);
    }
  }
  console.log(JSON.stringify({ event: snow ? 'kim_snow_grid_collection_completed' : 'kim_rain_grid_collection_completed', issue, attempted, received,
    grids: available.size, stopped }));
  return stopped;
}

async function collectGlobalPrecipitation(db: D1Database, key: string, directory: string, issue: string,
  names: string[], kind: GlobalPrecipitationKind) {
  const available = new Set(names);
  const ready = `${issue}.global-${kind}`;
  const file = (variable: string, lead: number) => `${issue}-${variable}-${lead}.bin`;
  const variables = kind === 'rain' ? globalRainVariables : globalSnowVariables;
  const required = globalSnowLeads(kimIssueTime(issue)).flatMap(lead => variables.map(variable => ({ lead, variable })));
  if (available.has(ready) && required.every(({ lead, variable }) => available.has(file(variable, lead)))) return;
  const fetchGrid = apiHubBudgetedFetch({ db, provider: kind === 'rain' ? 'KIM_GLOBAL_RAIN_GRID' : 'KIM_GLOBAL_SNOW_GRID', now: new Date(),
    clock: () => new Date(), sourceVersion: issue, maxBytes: globalSnowGridBytes });
  let attempted = 0;
  let received = 0;
  let stopped = false;
  await mapWithConcurrency(required, 3, async ({ lead, variable }) => {
    const name = file(variable, lead);
    if (stopped || available.has(name)) return;
    const query = new URLSearchParams({ group: 'KIMG', vars: variable, tmfc: issue, hf: String(lead),
      ...kimGridQuery, dataType: 'BIN', authKey: key });
    attempted++;
    try {
      const response = await fetchGrid(`https://apihub.kma.go.kr/api/typ06/url/nwp_nc_sfc2d_down.php?${query}`,
        { signal: AbortSignal.timeout(35_000) });
      if ([401, 403, 429].includes(response.status)) stopped = true;
      const grid = Buffer.from(await response.arrayBuffer());
      if (!response.ok || !isGlobalSnowGrid(grid)) return;
      await publish(join(directory, name), grid);
      received++;
    } catch (error) {
      if (error instanceof Error && error.message === 'APIHUB_BUDGET_EXHAUSTED') stopped = true;
    }
  });
  if (received || !available.has(ready)) {
    const data = await buildGlobalPrecipitationRun(kind, kimIssueTime(issue), (variable, lead) => join(directory, file(variable, lead)));
    if (data) await publish(join(directory, ready), data);
  }
  console.log(JSON.stringify({ event: `kim_global_${kind}_grid_collection_completed`, issue, attempted, received, stopped }));
}

async function collectKimLocalRain(): Promise<void> {
  const snow = process.argv.includes('--snow');
  const globalRain = process.argv.includes('--global-rain');
  const key = process.env.KMA_APIHUB_KEY?.trim();
  const directory = (globalRain ? process.env.KIM_GLOBAL_RAIN_DIRECTORY :
    snow ? process.env.KIM_SNOW_DIRECTORY : process.env.KIM_LOCAL_RAIN_DIRECTORY)?.trim();
  const database = nodeDatabasePath();
  const test = database === resolve('/var/lib/weather-care/weather-care-users-test.sqlite') && !!process.env.TEST_ACCESS_KEY?.trim();
  const operational = database === resolve('/var/lib/weather-care/weather-care-users-production.sqlite') &&
    (snow ? process.env.KIM_SNOW_REPLACES_SNO === 'true' : process.env.KIM_RAIN_REPLACES_PCP === 'true');
  if (!key || !directory || (!test && !operational)) {
    if (globalRain) throw new Error('KIM_GLOBAL_RAIN_CONFIG_REQUIRED');
    throw new Error(snow ? 'KIM_SNOW_CONFIG_REQUIRED' : 'KIM_RAIN_CONFIG_REQUIRED');
  }
  await mkdir(directory, { recursive: true, mode: 0o750 });
  const names = await readdir(directory);
  const now = Date.now();
  const latest = Math.floor((now - 3 * KIM_HOUR_MS) / issueInterval) * issueInterval;
  const issueCount = names.some(name => /^\d{10}\.rain$/.test(name)) ? 2 : 3;
  const sqlite = new SqliteD1Database(nodeWeatherDatabasePath());
  try {
    if (snow || globalRain) {
      const longInterval = 12 * KIM_HOUR_MS;
      const globalIssue = Math.floor((now - 4 * KIM_HOUR_MS) / longInterval) * longInterval;
      for (let i = 0; i < 2; i++) {
        const issue = new Date(globalIssue - i * longInterval).toISOString().replace(/[-:T]/g, '').slice(0, 10);
        await collectGlobalPrecipitation(asD1Database(sqlite), key, directory, issue, names, globalRain ? 'rain' : 'snow');
      }
    }
    for (let i = 0; !globalRain && i < issueCount; i++) {
      const issue = new Date(latest - i * issueInterval).toISOString().replace(/[-:T]/g, '').slice(0, 10);
      if (await collectRun(asD1Database(sqlite), key, directory, issue, names, snow)) break;
    }
  } finally {
    sqlite.close();
  }
  for (const name of names) {
    const match = /^(\d{10})(?:-\d{1,2}\.bin|\.rain|\.global-(?:snow|rain)|-(?:snow[lc]|prec)_acc-\d{1,3}\.bin)(?:\.\d+\.tmp)?$/.exec(name);
    if (match && kimIssueTime(match[1]) <= now - 60 * KIM_HOUR_MS) {
      await rm(join(directory, name), { force: true });
    }
  }
}

void collectKimLocalRain().catch(error => {
  console.error(JSON.stringify({ event: 'kim_rain_collection_failed', error: error?.name ?? 'Error' }));
  process.exitCode = 1;
});
