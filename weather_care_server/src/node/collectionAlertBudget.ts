import type { DatabaseSync } from 'node:sqlite';
import type { JournalEntry } from './collectionAlerts';
import type { CollectionBudget } from './collectionAlertDigest';

const retryShares: Record<string,[number,number]> = {
  APIHUB_RETRY_CORE: [0.5,0.4], APIHUB_RETRY_FORECAST: [0.3,0.3],
  APIHUB_RETRY_OTHER: [0.15,0.15], APIHUB_RETRY_HISTORY: [0.05,0.15],
};
const maxBytes: Record<string,number> = {
  GRID_OBSERVATION_10_MINUTES: 1_000_000, GRID_OBSERVATION_FAST_RETRY: 1_000_000,
  GRID_OBSERVATION_HISTORY: 1_000_000, NATIONAL_SHORT_FORECAST: 1_000_000,
  GRID_LIGHTNING: 2_000_000, SNOW_TOTAL: 512_000, WARNING: 1_000_000,
  UV_OBSERVATION: 32_000, UV_STATIONS: 32_000, ASOS_VISIBILITY: 512_000,
  AWS_FALLBACK_STATIONS: 512_000, AWS_FALLBACK_HOURLY: 256_000,
  AWS_DAILY: 2_048_000, ROAD_ICE: 2_100_000, NATIONWIDE_ANALYSIS_AND_RADAR: 30_075_022,
};
type Usage = {provider: string; request_count: number; response_bytes: number};
const number = (v: unknown): number | undefined => typeof v==='number' && Number.isSafeInteger(v) && v>=0 ? v : undefined;
const localDay = (at: number) => new Date(at + 9 * 3_600_000).toISOString().slice(0,10);
export const isBudgetReason = (reason: string) => reason==='BUDGET_EXHAUSTED' ||
  reason==='QUOTA_EXCEEDED' || reason==='RATE_LIMITED' || /_BUDGET_EXHAUSTED$/.test(reason);
const kmaLedger = (name: string) => !/^(ITS_|DATA_GO_|NIFS_|HRFCO_)/.test(name);
const shares = (pool: string,max: number) => retryShares[pool]?.[max===100_000_000?0:1];

export function budgetDetails(row: JournalEntry, usage: Usage[], checkedAt: number): CollectionBudget[] {
  const e = row.event;
  const reason = String(e.failureReason === 'UNKNOWN' ? e.reason ?? '' : e.failureReason ?? e.reason ?? '');
  if (e.event!=='apihub_budget_blocked' && !isBudgetReason(reason)) return [];
  if (reason === 'QUOTA_EXCEEDED' || reason==='RATE_LIMITED') return [{id:'UPSTREAM_LIMIT',unit:'건'}];
  const record = (id: string) => usage.find(u=>u.provider===id);
  const nextRetryAt = Date.parse(String(e.nextRetryAt ?? ''));
  const date = localDay(row.at);
  const dailyReset = Date.parse(date+'T00:00:00+09:00')+86_400_000;
  const common = {checkedAt,nextRetryAt:Number.isFinite(nextRetryAt)?nextRetryAt:dailyReset};
  if (String(e.event).startsWith('mid_term_')) return [{
    ...common,id:'DATA_GO_MID_TERM',unit:'건',used:record('DATA_GO_MID_TERM')?.request_count,
    limit:9_000,reserved:1,
  }];
  if (e.event==='point_forecast_collection_failed') return [{
    ...common,id:'DATA_GO_POINT_FORECAST',unit:'건',used:record('DATA_GO_POINT_FORECAST')?.request_count,
    limit:9_000,reserved:1,
  }];
  if (e.event==='grid_extra_collection_failed' && reason==='GRID_EXTRA_DAILY_BUDGET_EXHAUSTED') {
    const source = String(e.source ?? '');
    const cap: Record<string,number> = { NIFS_JELLYFISH:200, HRFCO_STATIONS:10, HRFCO_RIVER_FLOW:100 };
    if (!/^(KHOA_|KWATER_|NIFS_JELLYFISH|HRFCO_)/.test(source)) return [];
    const id = /^(KHOA_|KWATER_)/.test(source) ? 'DATA_GO_'+source : source;
    return [{...common,id,unit:'건',used:record(id)?.request_count,limit:cap[source] ?? 9_000,reserved:1}];
  }
  if (e.event!=='apihub_budget_blocked') return [];

  const provider = typeof e.provider==='string' && /^APIHUB_RETRY_(CORE|FORECAST|OTHER|HISTORY)$/.test(e.provider)
    ? e.provider : '';
  const source = String(e.originalProvider ?? '');
  const retryLimit = number(e.retryLimit);
  const reserved = number(e.reservedBytes) ?? maxBytes[source];
  const poolLimit = provider && retryLimit ? shares(provider,retryLimit)! * retryLimit : undefined;
  const kma = usage.filter(u=>kmaLedger(u.provider));
  const totals = kma.reduce((acc,u)=>[acc[0]+u.request_count,acc[1]+u.response_bytes],[0,0]);
  const potential: CollectionBudget[] = [];
  if (provider && poolLimit) potential.push({ ...common,id:provider,unit:'바이트',
    used:record(provider)?.response_bytes,limit:Math.round(poolLimit),reserved });
  if (provider && retryLimit) potential.push({ ...common,id:'APIHUB_RETRY_TOTAL',unit:'바이트',
    used:number(e.retryBytes),limit:retryLimit,reserved,exact:number(e.retryBytes)!==undefined,checkedAt:row.at });
  if (usage.length) potential.push(
    {...common,id:'APIHUB_DAILY_CALLS',unit:'건',used:totals[0],limit:18_000,reserved:1},
    {...common,id:'APIHUB_DAILY_BYTES',unit:'바이트',used:totals[1],limit:4_500_000_000,reserved});
  const exceeded = potential.filter(b=>b.used!==undefined && b.limit!==undefined &&
    b.reserved!==undefined && b.used+b.reserved>b.limit);
  if (exceeded.length) return exceeded;
  // A reservation may have been refunded between collection and monitoring.
  // Report the unresolved limit explicitly rather than assigning the wrong pool.
  return [{...common,id:'APIHUB_LIMIT_UNCONFIRMED',unit:'바이트',reserved}];
}

export function createBudgetReader(db: DatabaseSync, now: number): (row: JournalEntry) => CollectionBudget[] {
  const usage = new Map<string,Usage[]>();
  const read = db.prepare('SELECT provider,request_count,response_bytes FROM api_usage_daily WHERE usage_date=?');
  return (row) => {
    const date = localDay(row.at);
    let values = usage.get(date);
    if (!values) {
      values = read.all(date) as Usage[];
      usage.set(date,values);
    }
    return budgetDetails(row,values,now);
  };
}
