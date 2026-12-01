import { z } from 'zod';
import { DailyWeatherForecast } from './weatherProvider';
import { KmaMidTermRegionIds } from '../../regions/kmaMidTermRegionCatalog';
import { providerHttpFailureMessage } from '../providerHttpFailure';

const KMA_PUBLIC_MID_TERM_URL =
  'https://apis.data.go.kr/1360000/MidFcstInfoService';
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const PUBLICATION_DELAY_MS = 30 * 60 * 1000;

const itemSchema = z.object({ regId: z.coerce.string() }).catchall(
  z.union([z.string(), z.number(), z.null()]),
);
export type KmaMidTermItem = z.infer<typeof itemSchema>;
const responseSchema = z.object({
  response: z.object({
    header: z.object({
      resultCode: z.coerce.string(),
      resultMsg: z.coerce.string(),
    }),
    body: z.object({
      items: z.object({
        item: z.union([itemSchema, z.array(itemSchema)]),
      }),
    }).optional(),
  }),
});

interface KmaMidTermProviderOptions {
  serviceKey?: string;
  fetcher?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

export class KmaMidTermProviderError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = 'KmaMidTermProviderError';
  }
}

export class KmaMidTermProvider {
  private readonly serviceKey: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;

  constructor(options: KmaMidTermProviderOptions) {
    this.serviceKey = normalizeServiceKey(options.serviceKey);
    this.fetcher = options.fetcher ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? 6_000;
  }

  async getForecast(region: KmaMidTermRegionIds): Promise<DailyWeatherForecast[]> {
    this.assertConfigured();

    let lastError: unknown;
    for (const issueTime of latestMidTermIssueTimes(this.now(), 3)) {
      try {
        const [temperature, land] = await Promise.all([
          this.getTemperature(region.temperatureRegionId, issueTime),
          region.landRegionId
            ? this.getLandForecast(region.landRegionId, issueTime)
            : Promise.resolve(undefined),
        ]);
        return buildMidTermDailyForecast(issueTime, temperature, land);
      } catch (error) {
        lastError = error;
        if (!(error instanceof KmaMidTermProviderError) || !error.retryable) {
          throw error;
        }
      }
    }
    throw new KmaMidTermProviderError(
      lastError instanceof Error ? lastError.message : 'KMA mid-term forecast is unavailable',
    );
  }

  getTemperature(
    regionId: string,
    issueTime: string,
  ): Promise<KmaMidTermItem> {
    this.assertConfigured();
    return this.fetchItem('getMidTa', regionId, issueTime);
  }

  getLandForecast(
    regionId: string,
    issueTime: string,
  ): Promise<KmaMidTermItem> {
    this.assertConfigured();
    return this.fetchItem('getMidLandFcst', regionId, issueTime);
  }

  private assertConfigured(): void {
    if (!this.serviceKey) {
      throw new KmaMidTermProviderError('KMA mid-term service key is not configured');
    }
  }

  private async fetchItem(
    endpoint: 'getMidTa' | 'getMidLandFcst',
    regionId: string,
    issueTime: string,
  ): Promise<KmaMidTermItem> {
    const query = new URLSearchParams({
      ServiceKey: this.serviceKey,
      pageNo: '1',
      numOfRows: '10',
      dataType: 'JSON',
      regId: regionId,
      tmFc: issueTime,
    });
    const response = await this.fetcher(`${KMA_PUBLIC_MID_TERM_URL}/${endpoint}?${query}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(this.timeoutMs),
      cf: { cacheEverything: true, cacheTtl: 21_600 },
    });
    const text = await response.text();
    if (!response.ok) {
      throw new KmaMidTermProviderError(
        await providerHttpFailureMessage(
          response,
          'KMA mid-term request',
          text,
        ),
        response.status >= 500,
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new KmaMidTermProviderError('KMA mid-term response is not JSON');
    }
    const parsed = responseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new KmaMidTermProviderError('KMA mid-term response schema is invalid');
    }
    const { header, body } = parsed.data.response;
    if (!['0', '00'].includes(header.resultCode)) {
      if (['20', '30', '31'].includes(header.resultCode)) {
        throw new KmaMidTermProviderError(`KMA mid-term authorization failed (${header.resultCode})`);
      }
      if (['22', '23'].includes(header.resultCode)) {
        throw new KmaMidTermProviderError(`KMA mid-term quota exceeded (${header.resultCode})`);
      }
      const retryable = header.resultCode === '03' || /NO_DATA|NODATA/i.test(header.resultMsg);
      throw new KmaMidTermProviderError(
        `KMA mid-term returned ${header.resultCode}: ${header.resultMsg}`,
        retryable,
      );
    }
    if (!body) throw new KmaMidTermProviderError('KMA mid-term returned no body', true);
    const items = Array.isArray(body.items.item) ? body.items.item : [body.items.item];
    const item = items.find((candidate) => candidate.regId === regionId);
    if (!item) throw new KmaMidTermProviderError('KMA mid-term returned no item', true);
    return item;
  }
}

export function latestMidTermIssueTimes(now: Date, limit: number): string[] {
  const effectiveKst = new Date(now.getTime() + KST_OFFSET_MS - PUBLICATION_DELAY_MS);
  const candidates: string[] = [];
  for (let dayOffset = 0; candidates.length < limit; dayOffset += 1) {
    const date = new Date(Date.UTC(
      effectiveKst.getUTCFullYear(),
      effectiveKst.getUTCMonth(),
      effectiveKst.getUTCDate() - dayOffset,
    ));
    for (const hour of [18, 6]) {
      if (dayOffset === 0 && hour > effectiveKst.getUTCHours()) continue;
      date.setUTCHours(hour, 0, 0, 0);
      const issue = compactIssueTime(date);
      if (hour === 6 && issue >= '202611260600') continue;
      candidates.push(issue);
      if (candidates.length === limit) break;
    }
  }
  return candidates;
}

export function buildMidTermDailyForecast(
  issueTime: string,
  temperature: KmaMidTermItem,
  land?: KmaMidTermItem,
): DailyWeatherForecast[] {
  if (!/^\d{12}$/.test(issueTime)) {
    throw new KmaMidTermProviderError('KMA mid-term issue time is invalid');
  }
  const issueDate = new Date(Date.UTC(
    Number(issueTime.slice(0, 4)),
    Number(issueTime.slice(4, 6)) - 1,
    Number(issueTime.slice(6, 8)),
  ));
  const issuedAt = `${issueTime.slice(0, 4)}-${issueTime.slice(4, 6)}-${issueTime.slice(6, 8)}T${issueTime.slice(8, 10)}:${issueTime.slice(10, 12)}:00+09:00`;

  return Array.from({ length: 7 }, (_, index) => index + 4).flatMap((offset) => {
    const minTemperature = numeric(temperature[`taMin${offset}`]);
    const maxTemperature = numeric(temperature[`taMax${offset}`]);
    const weatherValues = offset <= 7
      ? [textValue(land?.[`wf${offset}Am`]), textValue(land?.[`wf${offset}Pm`])]
      : [textValue(land?.[`wf${offset}`])];
    const probabilityValues = offset <= 7
      ? [numeric(land?.[`rnSt${offset}Am`]), numeric(land?.[`rnSt${offset}Pm`])]
      : [numeric(land?.[`rnSt${offset}`])];
    const weather = weatherValues.filter((value): value is string => value !== undefined);
    const probabilities = probabilityValues.filter((value): value is number => value !== undefined);
    if (minTemperature === undefined && maxTemperature === undefined && weather.length === 0) {
      return [];
    }
    const skyCondition = representativeMidTermWeather(weather);
    const snowProbabilities = weatherValues.flatMap((value, index) => {
      const probability = probabilityValues[index];
      if (value === undefined || probability === undefined ||
          !Number.isFinite(probability) || probability < 0 || probability > 100) return [];
      return [value.includes('눈') ? probability : 0];
    });
    const snowProbability = snowProbabilities.length === weatherValues.length
      ? Math.max(...snowProbabilities) : undefined;
    const precipitationProbability = probabilities.length === 0 ? 0 : Math.max(...probabilities);
    const date = new Date(issueDate.getTime() + offset * 86_400_000)
      .toISOString()
      .slice(0, 10)
      .replaceAll('-', '');
    return [{
      date,
      forecastSource: 'KMA_MID_TERM',
      issuedAt,
      minTemperature,
      maxTemperature,
      minTemperatureSource: minTemperature === undefined ? undefined : 'DAILY',
      maxTemperatureSource: maxTemperature === undefined ? undefined : 'DAILY',
      weatherDataComplete:
        minTemperature !== undefined && maxTemperature !== undefined &&
        weather.length === (offset <= 7 ? 2 : 1),
      precipitationDetail: {
        kind: 'EXTENDED',
        hours: [],
        extendedMaxProbability:
          probabilities.length === 0 ? undefined : precipitationProbability,
      },
      skyCondition,
      precipitationProbability,
      precipitationAmount: 0,
      snowProbability,
      snowProbabilitySource: snowProbability === undefined ? undefined : 'KMA_PRECIPITATION_FORECAST',
    }];
  });
}

function representativeMidTermWeather(values: string[]): string {
  const joined = values.join(' ');
  const rain = /비|소나기/.test(joined);
  const snow = /눈/.test(joined);
  if (rain && snow) return '비/눈';
  if (snow) return '눈';
  if (/소나기/.test(joined)) return '소나기';
  if (rain) return '비';
  if (/흐/.test(joined)) return '흐림';
  if (/구름/.test(joined)) return '구름많음';
  if (/맑/.test(joined)) return '맑음';
  return '정보 없음';
}

function numeric(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function textValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function compactIssueTime(date: Date): string {
  return date.toISOString().slice(0, 13).replace(/[-T:]/g, '') + '00';
}

function normalizeServiceKey(value: string | undefined): string {
  if (!value) return '';
  try {
    return decodeURIComponent(value.trim());
  } catch {
    return value.trim();
  }
}
