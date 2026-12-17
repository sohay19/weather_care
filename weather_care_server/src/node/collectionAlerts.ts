import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ReminderMail } from './apiRenewalReminder';
import { HOUR_MS } from '../collection/sourcePublicationSchedule';
import { KHOA_TIDE_OBSERVATION_EXCLUDED_STATIONS } from '../collection/khoaStationCatalog';
import { budgetEpisodeKey, enrichDigestSignals, groupDigestSignals, mergeBudgetDetails, normalizeIssueTarget, observationTime, unique,
  type BudgetStatus, type CollectionBudget, type MissingForecast } from './collectionAlertDigest';
import { isBudgetReason } from './collectionAlertBudget';
import { hasHourlyCollection, splitCurrentResponseIssue } from './collectionAlertUpdate';

export type LogEvent = Record<string, unknown>;

export interface JournalEntry {
  at: number;
  cursor: string;
  unit: string;
  event: LogEvent;
}

export interface CollectionIssue {
  at: number;
  event: string;
  unit: string;
  source: string;
  items: string[];
  target: string;
  grids: string[];
  scope: string;
  reason: string;
  status?: number;
  phase?: string;
  timeoutMs?: number;
  count?: number;
  budgets?: CollectionBudget[];
  budgetStatus?: BudgetStatus;
  scopes?: string[];
  phases?: string[];
  events?: string[];
  lastAt?: number;
  retryBlocked?: boolean;
  kimRain?: boolean;
  auth: boolean;
}

export type CollectionCoverage = 'covered' | 'missing' | 'recovered' | 'retry_blocked';

export interface SavedData {
  source: string;
  at: number;
  target: string;
  items?: string[];
  scope?: string;
  grids?: string[];
}

const fifteenMinutes = 15 * 60_000;
const retentionMs = 14 * 86_400_000;
const tideExtremeEmptyAlertExclusions = new Set(['DT_0009', 'DT_0019', 'DT_0030', 'DT_0034', 'DT_0055']);

function collectionGraceHours(issue: CollectionIssue): number {
  if (!hasHourlyCollection(issue)) return 0;
  return issue.source === 'KHOA_TIDE_OBS' ? 3 : 1;
}

function weatherResponseAvailability(event: LogEvent): Record<string, boolean> {
  const fields = object(event.fields);
  const available: Record<string, boolean> = {};
  if (/^WEATHER_CACHE_/.test(short(fields.errorCode))) available.route = false;
  else if (statusCode(event.status) === 200) available.route = true;
  for (const key of ['currentTemperature', 'currentApparentTemperature']) {
    if (typeof fields[key] === 'boolean') available[key] = fields[key];
  }
  if (event.route === '/api/v1/weather/today' && integer(fields.hourlyCount) !== undefined) {
    available.hourlyCount = Number(fields.hourlyCount) >= 48;
  }
  if (event.route === '/api/v1/weather/weekly') {
    for (const key of ['weeklyDaysCount', 'weeklyCompleteDaysCount']) {
      if (integer(fields[key]) !== undefined) available[key] = Number(fields[key]) >= 7;
    }
  }
  return available;
}
const labels: Record<string, string> = {
  GRID_OBSERVATION: '기상청 격자 실황', GRID_OBSERVATION_HISTORY: '기상청 격자 실황 이력',
  NATIONAL_SHORT_FORECAST: '기상청 전국 단기예보', POINT_FORECAST: '기상청 지점 단기예보',
  MID_TERM: '기상청 중기예보', AWS_FALLBACK_HOURLY: 'AWS 정각 보조 관측',
  AWS_FALLBACK_STATIONS: 'AWS 관측소 목록', AWS_DAILY: '일별 관측',
  ASOS_VISIBILITY: '가시거리', SNOW_TOTAL: '총적설', UV_OBSERVATION: '자외선 실측',
  UV_STATIONS: '자외선 관측소 목록', WARNING: '육상·해상 특보', ROAD_ICE: '도로살얼음',
  ROAD_CONTROL: '도로 통제', GRID_LIGHTNING: '낙뢰', NATIONWIDE_ANALYSIS_AND_RADAR: '강수 실황·레이더',
  KHOA_TIDE_OBS: '실측 조위', KHOA_TIDE_HOURLY: '시간별 조위', KHOA_TIDE_EXTREME: '만조·간조',
  KHOA_BUOY_OBS: '해양 관측부이', KHOA_ROMS: '해양 예측', HRFCO_RIVER_FLOW: '하천 유량',
  KWATER_DAM: '댐·보', KWATER_RIVER_LEVEL: '하천 수위', NIFS_JELLYFISH: '해파리',
  AIR_QUALITY: '대기질', WEATHER_RESPONSE: '날씨 앱 응답', YESTERDAY_COMPARISON: '어제 비교',
  T1H: '기온 (T1H)', REH: '습도 (REH)', WSD: '풍속 (WSD)', VEC: '풍향 (VEC)',
  PTY: '강수 형태 (PTY)', RN1: '1시간 강수량 (RN1)', TMP: '예보 기온 (TMP)',
  SKY: '하늘 상태 (SKY)', POP: '강수 확률 (POP)', PCP: '강수량 (PCP)', SNO: '적설 (SNO)',
  TMN: '최저기온 (TMN)', TMX: '최고기온 (TMX)', currentTemperature: '현재기온',
  currentApparentTemperature: '현재체감온도', hourlyCount: '시간별 예보',
  weeklyDaysCount: '주간 예보', weeklyCompleteDaysCount: '주간 상세',
  TIMEOUT: '응답 시간 초과', NETWORK_ERROR: '네트워크 오류', BUDGET_EXHAUSTED: '서버 호출 예산 제한',
  MISSING_DATA: '수집 점검 결측', NOT_CONFIGURED: '인증키 설정 누락', NO_RESPONSE_DATA: '응답 필드 누락',
  UPSTREAM_SERVER_ERROR: '공급원 서버 오류', QUOTA_EXCEEDED: '제공 한도 초과',
  GRID_EXTRA_PROVIDER_40: '관측소 일시 이용 불가 (코드 40)',
  GRID_EXTRA_EMPTY_DATA: '만조·간조 응답에 자료 없음',
};

const sourceAliases: Record<string, string> = {
  KMA_LIGHTNING: 'GRID_LIGHTNING', visibility: 'ASOS_VISIBILITY', warning: 'WARNING',
  road_ice: 'ROAD_ICE', roadIce: 'ROAD_ICE', road_control: 'ROAD_CONTROL', roadControl: 'ROAD_CONTROL',
  nationwide_precipitation: 'NATIONWIDE_ANALYSIS_AND_RADAR', precipitation: 'NATIONWIDE_ANALYSIS_AND_RADAR',
  precipitation_location: 'NATIONWIDE_ANALYSIS_AND_RADAR', point_forecast: 'POINT_FORECAST',
  nationwide_air: 'AIR_QUALITY', nationally_collected_air: 'AIR_QUALITY',
  disaster: 'DISASTER_BULLETIN', aws_hourly_fallback: 'AWS_FALLBACK_HOURLY',
};

export const keySources: Readonly<Record<string, string[]>> = {
  KMA_APIHUB_KEY: ['GRID_OBSERVATION'],
  KMA_SERVICE_KEY: ['POINT_FORECAST', 'MID_TERM', 'KHOA_TIDE_OBS', 'KWATER_RIVER_LEVEL'],
  ITS_API_KEY: ['ROAD_CONTROL'],
  NIFS_API_KEY: ['NIFS_JELLYFISH'],
  HRFCO_API_KEY: ['HRFCO_RIVER_FLOW'],
};

const authEvents = /^(?:apihub_|grid_extra_|weather_collection_|grid_observation_|point_forecast_|mid_term_|current_(?:uv|snow)_|asos_hourly_|nationwide_air_|aws_hourly_|national_forecast_|weather_provider_)/;
const failureEvents = /^(?:apihub_(?:request_failed|budget_blocked)|weather_provider_request_failed|grid_observation_.*_failed|point_forecast_collection_failed|national_forecast_field_failed|mid_term_.*_failed|nationwide_air_source_failed|weather_collection_failed|grid_extra_collection_failed|current_.*_(?:failed|timed_out)|current_rain_build_failed|asos_hourly_metric_failed|aws_hourly_fallback_failed|today_optional_provider_timed_out|(?:main|today|weekly)_weather_cache_failed|yesterday_grid_comparison_fetch_failed|snow_.*_(?:archive|save|read)_failed|node_(?:scheduled_job|job)_failed|daily_river_history_failed|shared_lightning_collection_failed|kma_disaster_bulletin_collection_failed)$/;
const authBodyCodes: Record<string, number> = {
  '20': 403, '30': 401, '31': 401, '32': 403,
};

const knownGridItems = new Set(['T1H', 'REH', 'WSD', 'VEC', 'PTY', 'RN1']);
const safe = (v: unknown): string => typeof v === 'string' && /^[\p{L}\p{N}_ :+./()\-]{1,100}$/u.test(v) &&
  !v.includes('://') ? v.trim() : '';
const short = (v: unknown): string => typeof v === 'string' && /^[\p{L}\p{N}_:.+\-]{1,64}$/u.test(v) ? v : '';
const integer = (v: unknown): number | undefined => Number.isSafeInteger(v) ? v as number : undefined;
const object = (v: unknown): LogEvent => v && typeof v === 'object' && !Array.isArray(v) ? v as LogEvent : {};
const statusCode = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && /^\d{3}$/.test(v) ? Number(v) : integer(v);
  return n !== undefined && n >= 100 && n <= 599 ? n : undefined;
};
const display = (key: string): string => Object.hasOwn(labels, key) ? labels[key] : key;
const hash = (s: string): string => createHash('sha256').update(s).digest('hex');
const gridName = (nx: unknown, ny: unknown): string | undefined =>
  integer(nx) !== undefined && integer(ny) !== undefined && Number(nx) >= 1 && Number(nx) <= 149 &&
    Number(ny) >= 1 && Number(ny) <= 253 ? String(nx) + ':' + String(ny) : undefined;
const gridList = (...values: unknown[]): string[] => [...new Set(values.flatMap(v =>
  Array.isArray(v) ? v.flatMap(x => {
    const m = typeof x === 'string' && /^(\d{1,3})[:_,](\d{1,3})$/.exec(x);
    const g = m ? gridName(Number(m[1]), Number(m[2])) : undefined;
    return g ? [g] : [];
  }) : []))].sort();

function sourceFor(e: LogEvent, event: string): string {
  const named = short(e.originalProvider || e.provider || e.source || e.endpoint);
  if (event.startsWith('grid_observation_') || event.startsWith('current_observation_')) {
    return e.historical === true ? 'GRID_OBSERVATION_HISTORY' : 'GRID_OBSERVATION';
  }
  if (event.startsWith('point_forecast_')) return 'POINT_FORECAST';
  if (event.startsWith('mid_term_')) return 'MID_TERM';
  if (event.startsWith('national_forecast_')) return 'NATIONAL_SHORT_FORECAST';
  if (event.startsWith('aws_hourly_')) return short(e.key).includes('_STATIONS_') ? 'AWS_FALLBACK_STATIONS' : 'AWS_FALLBACK_HOURLY';
  if (event.startsWith('current_snow_')) return 'SNOW_TOTAL';
  if (event.startsWith('nationwide_air_')) return 'AIR_QUALITY';
  if (event.startsWith('asos_hourly_')) return e.metric === 'VS' ? 'ASOS_VISIBILITY' : 'AWS_DAILY';
  if (event === 'current_rain_build_failed') return 'NATIONWIDE_ANALYSIS_AND_RADAR';
  if (event.startsWith('yesterday_grid_')) return 'YESTERDAY_COMPARISON';
  if (event === 'weather_access' || /^(main|today|weekly)_weather_cache_failed$/.test(event)) return 'WEATHER_RESPONSE';
  if (named === 'GRID_OBSERVATION_HISTORY') return named;
  if (named.startsWith('GRID_OBSERVATION')) return 'GRID_OBSERVATION';
  if (event === 'daily_river_history_failed') return 'HRFCO_RIVER_FLOW';
  if (event === 'shared_lightning_collection_failed') return 'GRID_LIGHTNING';
  if (event === 'kma_disaster_bulletin_collection_failed') return 'DISASTER_BULLETIN';
  return Object.hasOwn(sourceAliases, named) ? sourceAliases[named] : named || event;
}

function timing(e: LogEvent): string {
  const issue = short(e.issue || e.expectedIssue || e.issueTime);
  const valid = short(e.valid);
  const pair = [issue, valid].filter(Boolean).join(':');
  const value = short(e.targetObservedAt || e.observedAt || e.targetTime || e.slot ||
    e.requestedAt || e.sourceVersion || e.key || e.date || e.scheduledAt);
  return pair || value || '';
}

function comparableSlot(target: string): number {
  if (/^\d{12}$/.test(target)) return Date.parse(target.slice(0,4) + '-' + target.slice(4,6) + '-' +
    target.slice(6,8) + 'T' + target.slice(8,10) + ':' + target.slice(10,12) + ':00+09:00');
  return /^\d{4}-\d{2}-\d{2}T/.test(target) ? Date.parse(target) : NaN;
}

export function parseCollectionIssue(row: JournalEntry): CollectionIssue | undefined {
  const e = row.event;
  const name = short(e.event);
  const directHttp = statusCode(e.httpStatus) ?? statusCode(e.status);
  const reportCode = /^GRID_(?:EXTRA|LIGHTNING)_HTTP_(\d{3})$/.exec(short(e.reason));
  const status = directHttp ?? statusCode(reportCode?.[1]);
  const providerCode = /^GRID_EXTRA_PROVIDER_(\d{2})$/.exec(short(e.reason));
  const namedReason = short(e.failureReason);
  const auth = authEvents.test(name) && (status === 401 || status === 403 ||
    namedReason === 'NOT_CONFIGURED' || namedReason === 'AUTHORIZATION_FAILED' ||
    Boolean(providerCode && authBodyCodes[providerCode[1]]));
  const grids = gridList(e.activeMissing, e.missingSample, e.grids, [gridName(e.nx, e.ny)]);
  const fields = object(e.fields);
  const currentMissing = name === 'current_observation_collection_completed' && Number(e.missing) > 0;
  const incompleteNational = name === 'national_forecast_collection_completed' && Number(e.missingFields) > 0;
  const incompleteMid = name === 'mid_term_supported_regions_collected' && Number(e.completed) < Number(e.total);
  const missingDaily = name === 'daily_observation_metric_availability' && e.state === 'UNAVAILABLE';
  const items = [short(e.variable || e.metric)].filter(Boolean);
  if (currentMissing) items.push('currentTemperature', 'currentApparentTemperature', 'REH', 'WSD');
  if (name === 'weather_access') {
    for (const [key, available] of Object.entries(weatherResponseAvailability(e))) {
      if (!available && key !== 'route') items.push(key);
    }
    if (items.length === 0 && !/^WEATHER_CACHE_/.test(short(fields.errorCode))) return;
  } else if (!auth && !currentMissing && !incompleteNational && !incompleteMid && !missingDaily &&
             !failureEvents.test(name) &&
             !(name === 'apihub_response_accounted' && status !== undefined && status >= 400)) return;

  let reason = namedReason && namedReason !== 'UNKNOWN' ? namedReason : short(e.reason) || short(e.detail) || short(e.error);
  if (status === 401 || status === 403) reason = 'HTTP ' + status;
  if (status === 429 && authEvents.test(name)) reason = 'RATE_LIMITED';
  if (!reason && status && status >= 400) reason = 'HTTP ' + status;
  if (!reason && name === 'apihub_budget_blocked') reason = 'BUDGET_EXHAUSTED';
  if (!reason && name === 'today_optional_provider_timed_out') reason = 'TIMEOUT';
  if (!reason && name === 'weather_access') reason = short(fields.errorCode) || 'NO_RESPONSE_DATA';
  const retryBlocked = e.retryExhausted === true || (isBudgetReason(reason) && (
    e.retry === true || /^APIHUB_RETRY_/.test(short(e.provider)) ||
    (reason === 'BUDGET_EXHAUSTED' && /^(?:mid_term_|point_forecast_)/.test(name))));
  const detectedSource = sourceFor(e, name);
  const source = auth && detectedSource === 'GRID_OBSERVATION_HISTORY' ? 'GRID_OBSERVATION' : detectedSource;
  const scope = short(e.targetId || e.regionId) || safe(e.route) ||
    (name === 'nationwide_air_source_failed' ? safe(e.source) : '') ||
    (/^(?:node_.*_failed)$/.test(name) ? short(e.job) : '');
  return {
    at: row.at, event: name, unit: row.unit, source, items: [...new Set(items)].sort(),
    target: timing(e), grids, scope, reason: reason || 'MISSING_DATA', status,
    phase: short(e.phase || e.stage) || undefined, timeoutMs: integer(e.timeoutMs),
    count: currentMissing ? integer(e.missing) : incompleteNational ? integer(e.missingFields) :
      incompleteMid ? Number(e.total) - Number(e.completed) : undefined,
    ...(incompleteNational && e.kimRain === true ? { kimRain: true } : {}),
    retryBlocked: retryBlocked || undefined, auth,
  };
}

export function parseSavedCollection(row: JournalEntry): SavedData | undefined {
  const e = row.event;
  const event = short(e.event);
  const source = sourceFor(e, event);
  const base = { source, at: row.at, target: timing(e) };
  if (event === 'grid_observation_snapshot_saved' && Number(object(e.audit).coreValidCells) > 0) {
    const audit = object(object(e.audit).fields);
    const items = Object.keys(audit).filter(k => knownGridItems.has(k) && Number(object(audit[k]).validCells) > 0);
    return { ...base, items };
  }
  if (event === 'grid_extra_collected') return { ...base, scope: short(e.targetId) };
  if ((event === 'aws_hourly_fallback_cached' && Number(e.rows) > 0) ||
      (event === 'current_uv_collected' && Number(e.count) > 0) ||
      (event === 'current_snow_collected' && Number(e.validStations || e.stations) > 0) ||
      (event === 'point_forecast_collection_completed' && Number(e.collected) > 0) ||
      (event === 'mid_term_supported_regions_collected' && Number(e.completed) > 0 && e.completed === e.total)) return base;
  return undefined;
}

export function missingKey(name: string, at: number): CollectionIssue {
  return { at, event: 'collection_key_missing', unit: 'weather-care-scheduler.service',
    source: name, items: [], target: '', grids: [], scope: '', reason: 'NOT_CONFIGURED', auth: true };
}

type Incident = { first_at: number; last_at: number; issue: string; items: string };
type MailRow = { id: string; kind: 'auth' | 'recovery' | 'missing'; payload: string; created: number };
type Recovery = { issue: CollectionIssue; saved: SavedData };
export type ReportedIssue = { issue: CollectionIssue; signals: number };

export function formatKst(at: number): string {
  return new Date(at + 9 * 3_600_000).toISOString().slice(0,19).replace('T',' ') + ' KST';
}

function formatTarget(target: string): string {
  const pair = /^(\d{10}):(\d{10})$/.exec(target);
  if (pair) return formatKst(observationTime(pair[1])) + ' 발표 / ' + formatKst(observationTime(pair[2])) + ' 유효';
  const at = observationTime(target);
  return Number.isFinite(at) ? formatKst(at) : target || '로그에 없음';
}

function formatIssue(x: CollectionIssue): string[] {
  const items = x.items.map(display).join(', ') || '로그에 항목 구분 없음';
  return [
    '공급원·수집 작업  ' + display(x.source),
    '실패·누락 사유  ' + display(x.reason),
    '감지 시각  ' + formatKst(x.at),
    '관측·발표 시각 / 자료 키  ' + formatTarget(x.target),
    '항목  ' + items,
    '격자(nx:ny)  ' + (x.grids.join(', ') || '전국 자료이거나 로그에 격자 없음'),
    ...(x.scope ? ['지점·조회 범위  ' + x.scope] : []),
    ...(x.phase ? ['실패 단계  ' + x.phase] : []),
    ...(x.timeoutMs ? ['요청 제한  ' + x.timeoutMs / 1000 + '초'] : []),
    ...(x.count ? ['공급원 미확보 수  ' + x.count] : []),
    '로그 식별자  ' + x.unit + ' / ' + x.event,
  ];
}

const budgetNames: Record<string,string> = {
  DATA_GO_MID_TERM:'공공데이터포털 중기예보 일일 호출',
  DATA_GO_POINT_FORECAST:'공공데이터포털 지점 단기예보 일일 호출',
  APIHUB_RETRY_FORECAST:'API허브 단기예보 재시도',
  APIHUB_RETRY_OTHER:'API허브 기타 항목 재시도',
  APIHUB_RETRY_CORE:'API허브 격자 핵심 항목 재시도',
  APIHUB_RETRY_HISTORY:'API허브 이력 재시도',
  APIHUB_RETRY_TOTAL:'API허브 재시도 전체',
  APIHUB_DAILY_CALLS:'API허브 일일 전체 호출',
  APIHUB_DAILY_BYTES:'API허브 일일 전체 용량',
  UPSTREAM_LIMIT:'공급원에서 응답한 한도',
  APIHUB_LIMIT_UNCONFIRMED:'API허브 내부 한도 (항목 확인 불가)',
};
const budgetStates: Record<BudgetStatus,string> = {
  new:'이번 구간 처음 전송 차단',
  blocked_again:'이전 누락 지속 · 이번 구간 재시도도 전송 차단',
  continuing:'이전 누락 지속 · 이번 구간 새 전송 차단 기록 없음',
};

function budgetLine(b: CollectionBudget): string {
  const n = (v: number | undefined) => v===undefined?'미확인':v.toLocaleString('ko-KR')+b.unit;
  const label = budgetNames[b.id] ?? b.id;
  return '  한도 ' + label + ' [' + b.id + '] · 사용량 ' + n(b.used) + ' / 최대 ' + n(b.limit) +
    (b.reserved===undefined?'':' · 요청 예약 ' + n(b.reserved)) +
    (b.checkedAt && b.used!==undefined?' · ' + (b.exact?'차단 당시 ':'장부 확인 ') + formatKst(b.checkedAt):'') +
    (b.nextRetryAt?' · 예산 회복 예정 ' + formatKst(b.nextRetryAt):'');
}

function detailLine({issue:x, signals}: ReportedIssue, relatedGrids: string[] = []): string {
  const scopes = x.scopes?.length ? x.scopes.join(', ') : x.scope;
  const phases = x.phases?.length ? x.phases.join(', ') : x.phase;
  const events = x.events?.length ? x.events.join(', ') : x.unit+'/'+x.event;
  const status = x.budgetStatus && (x.reason==='QUOTA_EXCEEDED' || x.reason==='RATE_LIMITED'
    ? x.budgetStatus==='new' ? '이번 구간 최초 공급원 한도 응답' : '공급원 한도 응답 지속'
    : budgetStates[x.budgetStatus]);
  return '- ' + display(x.source) + ' | ' + (x.items.map(display).join(', ') || '항목 구분 없음') +
    ' | ' + display(x.reason) + (status ? ' | ' + status : '') +
    ' | 대상 ' + formatTarget(x.target) +
    ' | ' + (x.grids.length ? '격자 ' + x.grids.join(', ') : scopes || '격자 미기록') +
    (x.grids.length && scopes ? ' (' + scopes + ')' : '') +
    (relatedGrids.length ? ' | 같은 관측분의 결측 격자 ' + relatedGrids.join(', ') : '') +
    (x.count ? ' | 미확보 ' + x.count + '개' : '') +
    (phases ? ' | ' + phases : '') + ' | 감지 ' + formatKst(x.at) +
    (signals > 1 ? ' | 로그 ' + signals + '회 통합' : '') +
    '\n  조사 로그 ' + events +
    (x.budgets?.length ? '\n' + x.budgets.map(budgetLine).join('\n') :
      isBudgetReason(x.reason) ? '\n  한도·사용량·최대 한도는 로그 또는 장부로 확인되지 않음' : '');
}
export function renderCollectionMail(row: MailRow, to: string): ReminderMail {
  const payload = JSON.parse(row.payload);
  const initial: CollectionIssue = row.kind === 'recovery' ? (payload as Recovery).issue : payload;
  const subject = row.kind === 'auth' ? '[날씨챙겨] 인증 장애 · ' + display(initial.source) :
    row.kind === 'recovery' ? '[날씨챙겨] 수집 복구 · ' + display(initial.source) :
    '[날씨챙겨] 수집 실패·누락 ' + (payload.entries.length) + '건';
  let lines: string[];
  if (row.kind === 'auth') {
    lines = ['인증 장애를 감지했습니다.', '', ...formatIssue(initial), '',
      'API 이용 권한과 운영 환경의 키 설정 상태를 확인해 주세요.'];
  } else if (row.kind === 'recovery') {
    const { saved } = payload as Recovery;
    lines = ['수집 복구를 확인했습니다.', '', ...formatIssue(initial), '',
      '복구 확인  ' + formatKst(saved.at), '저장 확인한 공급원  ' + display(saved.source),
      '저장한 관측·발표 시각 / 자료 키  ' + formatTarget(saved.target),
      ...(saved.items?.length ? ['저장 항목  ' + saved.items.map(display).join(', ')] : [])];
  } else {
    const { start, end, entries, part, parts } = payload as
      { start: number; end: number; entries: ReportedIssue[]; part: number; parts: number };
    const gridsBySlot = new Map<number, string[]>();
    for (const { issue } of entries) {
      const slot = comparableSlot(issue.target);
      if (issue.event === 'current_observation_collection_completed' && Number.isFinite(slot)) {
        gridsBySlot.set(slot, [...new Set([...(gridsBySlot.get(slot) ?? []), ...issue.grids])].sort());
      }
    }
    const minimumGrace = Math.min(...entries.map(({ issue }) => collectionGraceHours(issue)));
    const intro = minimumGrace === 3 ? '실패 후 3시간 이상 앱에 표시할 실측 조위가 없는 항목입니다.' :
      minimumGrace === 1 ? '실패 후 1시간 이상 지나도 앱에 표시할 자료가 없는 항목입니다.' :
        '앱 응답에서 누락됐거나 이전 자료로도 표시할 수 없는 항목입니다.';
    lines = [intro,
      ...(minimumGrace < 3 && entries.some(({ issue }) => collectionGraceHours(issue) === 3)
        ? ['실측 조위는 실패 후 3시간이 지나도 자료가 확보되지 않은 경우에 포함합니다.'] : []), '',
      '집계 구간  ' + formatKst(start) + ' ~ ' + formatKst(end) + (parts > 1 ? ' (' + part + '/' + parts + ')' : ''),
      '', ...entries.map(entry => detailLine(entry,
        entry.issue.source === 'GRID_OBSERVATION' && entry.issue.grids.length === 0
          ? gridsBySlot.get(comparableSlot(entry.issue.target)) : undefined))];
  }
  return { to, subject, text: lines.join('\n'), messageId: '<weather-collection-' + hash(row.id) + '@weather-care.local>' };
}

export function initializeCollectionAlertState(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS alert_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS auth_incident (source TEXT PRIMARY KEY, first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL, issue TEXT NOT NULL, items TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS collection_issue (bucket INTEGER NOT NULL, signature TEXT NOT NULL,
      issue TEXT NOT NULL, signals INTEGER NOT NULL, PRIMARY KEY(bucket,signature));
    CREATE TABLE IF NOT EXISTS collection_budget_history (id TEXT PRIMARY KEY, first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL, issue TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS processed_journal (cursor TEXT PRIMARY KEY, logged_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS collection_response_availability (
      route TEXT NOT NULL, grid TEXT NOT NULL, logged_at INTEGER NOT NULL, available TEXT NOT NULL,
      PRIMARY KEY(route,grid));
    CREATE TABLE IF NOT EXISTS collection_mail (id TEXT PRIMARY KEY, kind TEXT NOT NULL,
      payload TEXT NOT NULL, created INTEGER NOT NULL, sent INTEGER);`);
}

export function alertPosition(db: DatabaseSync): { cursor: string; since: number } | undefined {
  const row = db.prepare("SELECT value FROM alert_meta WHERE key='journal'").get();
  return row ? JSON.parse(String(row.value)) : undefined;
}

function queue(db: DatabaseSync, id: string, kind: MailRow['kind'], at: number, payload: unknown): void {
  db.prepare('INSERT OR IGNORE INTO collection_mail (id,kind,payload,created) VALUES (?,?,?,?)')
    .run(id, kind, JSON.stringify(payload), at);
}

export function applyCollectionAlerts(db: DatabaseSync, options: {
  rows: JournalEntry[]; missingKeys: string[]; evidence?: SavedData[]; now: number; cursor: string;
  budgetFor?: (row: JournalEntry) => CollectionBudget[];
  forecastGaps?: (issue: CollectionIssue) => MissingForecast[] | undefined;
  coverageFor?: (issue: CollectionIssue) => CollectionCoverage | undefined;
  updatedFor?: (issue: CollectionIssue) => boolean | undefined;
  seedBudgetRows?: JournalEntry[];
}): void {
  const { rows, missingKeys, evidence = [], now, cursor, budgetFor, forecastGaps, coverageFor, updatedFor, seedBudgetRows } = options;
  const readResponse = db.prepare('SELECT logged_at,available FROM collection_response_availability WHERE route=? AND grid=?');
  const saveResponse = db.prepare(`INSERT INTO collection_response_availability VALUES (?,?,?,?)
    ON CONFLICT(route,grid) DO UPDATE SET logged_at=excluded.logged_at,available=excluded.available
    WHERE excluded.logged_at>=collection_response_availability.logged_at`);
  const due = (issue: CollectionIssue, bucket: number) => {
    const hours = collectionGraceHours(issue);
    return hours === 0 || now >= bucket + fifteenMinutes + hours * HOUR_MS;
  };
  const filterTideAlertStations = (entry: ReportedIssue): ReportedIssue | undefined => {
    const { issue } = entry;
    const excluded = issue.source === 'KHOA_TIDE_OBS' ? KHOA_TIDE_OBSERVATION_EXCLUDED_STATIONS :
      issue.source === 'KHOA_TIDE_EXTREME' && issue.reason === 'GRID_EXTRA_EMPTY_DATA'
        ? tideExtremeEmptyAlertExclusions : undefined;
    if (!excluded) return entry;
    const scopes = issue.scopes?.length ? issue.scopes : issue.scope ? [issue.scope] : [];
    const included = scopes.filter(scope => !excluded.has(scope));
    if (included.length === scopes.length) return entry;
    return included.length ? { ...entry, issue: { ...issue, scope: included[0], scopes: included } } : undefined;
  };
  const confirmedGap = (entry: ReportedIssue): ReportedIssue[] => {
    const { issue } = entry;
    if (issue.event === 'weather_access') {
      if (updatedFor?.(issue) === true) return [];
      const row = readResponse.get(issue.scope, issue.grids[0] ?? '');
      if (!row || Number(row.logged_at) < issue.at) return [];
      const available = JSON.parse(String(row.available)) as Record<string, boolean>;
      if (!issue.items.length) return available.route === false ? [entry] : [];
      const items = issue.items.filter(item => available[item] === false || available.route === false);
      return items.length ? [{ ...entry, issue: { ...issue, items } }] : [];
    }
    const scopes = issue.scopes?.length ? issue.scopes : issue.scope ? [issue.scope] : [];
    if (/^KHOA_(?:TIDE_|BUOY_|ROMS)/.test(issue.source) && scopes.length) {
      const missing = scopes.filter(scope => coverageFor?.({ ...issue, scope, scopes: [scope] }) === 'missing');
      return missing.length ? [{ ...entry, issue: { ...issue, scope: missing[0], scopes: missing } }] : [];
    }
    return coverageFor?.(issue) === 'missing' ? [entry] : [];
  };
  const storeDigestIssue = ({ issue, signals }: ReportedIssue) => {
    const bucket = Math.floor(issue.at / fifteenMinutes) * fifteenMinutes;
    const attempt = issue.target || Math.floor(issue.at / 1000);
    const signature = hash(JSON.stringify([issue.source,issue.event,issue.items,attempt,issue.grids,issue.scope,issue.reason]));
    db.prepare(`INSERT INTO collection_issue VALUES (?,?,?,?) ON CONFLICT(bucket,signature)
      DO UPDATE SET signals=collection_issue.signals+excluded.signals, issue=CASE
        WHEN json_extract(excluded.issue,'$.retryBlocked')=1 THEN json_set(collection_issue.issue,'$.retryBlocked',json('true'))
        WHEN json_extract(collection_issue.issue,'$.phase') IS NULL AND json_extract(excluded.issue,'$.phase') IS NOT NULL
          AND COALESCE(json_extract(collection_issue.issue,'$.retryBlocked'),0)=0 THEN excluded.issue
        ELSE collection_issue.issue END`).run(bucket, signature, JSON.stringify(issue), signals);
  };
  const missing = new Set(missingKeys);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const { event, at } of rows) {
      if (event.event !== 'weather_access') continue;
      const route = safe(event.route);
      const available = weatherResponseAvailability(event);
      if (route && Object.keys(available).length) {
        saveResponse.run(route, gridName(event.nx, event.ny) ?? '', at, JSON.stringify(available));
      }
    }
    // SMTP may have left an older digest pending. Apply the current policy before any retry.
    const pendingMail = db.prepare("SELECT id,payload FROM collection_mail WHERE kind='missing' AND sent IS NULL").all();
    for (const row of pendingMail) {
      const payload = JSON.parse(String(row.payload)) as { start: number; entries: ReportedIssue[] };
      const entries = payload.entries.flatMap(entry => splitCurrentResponseIssue(entry.issue)
        .map(issue => ({ ...entry, issue }))).flatMap(original => {
        const entry = filterTideAlertStations(original);
        if (!entry) return [];
        if (!due(entry.issue, payload.start)) {
          storeDigestIssue(entry);
          return [];
        }
        return confirmedGap(entry);
      });
      if (!entries.length) db.prepare('DELETE FROM collection_mail WHERE id=?').run(row.id);
      else if (JSON.stringify(entries) !== JSON.stringify(payload.entries)) db.prepare('UPDATE collection_mail SET payload=? WHERE id=?')
        .run(JSON.stringify({...payload,entries}),row.id);
    }
    const asIssue = (row: JournalEntry) => {
      const x = parseCollectionIssue(row);
      if (x?.source === 'KHOA_TIDE_OBS' && KHOA_TIDE_OBSERVATION_EXCLUDED_STATIONS.has(x.scope)) return;
      if (x && isBudgetReason(x.reason)) x.budgets = budgetFor?.(row);
      return x;
    };

    const readHistory = db.prepare('SELECT first_at,issue FROM collection_budget_history WHERE id=?');
    const lookup = (x: CollectionIssue) => readHistory.get(budgetEpisodeKey(x)) as
      {first_at:number;issue:string} | undefined;
    const remember = (x: CollectionIssue) => {
      const id = budgetEpisodeKey(x);
      const before = lookup(x);
      const previous: CollectionIssue | undefined = before && JSON.parse(before.issue);
      const latest = { ...x, items:unique([...previous?.items ?? [],...x.items]),
        budgets:mergeBudgetDetails(previous?.budgets,x.budgets) };
      db.prepare('INSERT OR REPLACE INTO collection_budget_history VALUES (?,?,?,?)')
        .run(id,Math.min(before?.first_at ?? x.at,x.at),x.lastAt ?? x.at,JSON.stringify(latest));
      return { before,latest };
    };
    if (seedBudgetRows) {
      const prior = seedBudgetRows.flatMap(row=>{
        const x = asIssue(row);
        return x && isBudgetReason(x.reason) ? [{issue:x,signals:1}] : [];
      });
      for (const {issue:x} of groupDigestSignals(enrichDigestSignals(prior))) if (x.target) remember(x);
      db.prepare("INSERT OR IGNORE INTO alert_meta VALUES ('budget_seeded','1')").run();
    }

    const issue = (x: CollectionIssue) => {
      if (x.auth) {
        const open = db.prepare('SELECT * FROM auth_incident WHERE source=?').get(x.source) as Incident | undefined;
        if (!open) {
          db.prepare('INSERT INTO auth_incident VALUES (?,?,?,?,?)')
            .run(x.source, x.at, x.at, JSON.stringify(x), JSON.stringify(x.items));
          queue(db, 'auth:' + x.source + ':' + x.at, 'auth', x.at, x);
        } else {
          const items = [...new Set<string>([...JSON.parse(open.items), ...x.items])];
          const previous: CollectionIssue = JSON.parse(open.issue);
          const richer = { ...previous, items, grids: [...new Set([...previous.grids, ...x.grids])],
            target: previous.target || x.target, scope: previous.scope || x.scope,
            phase: previous.phase || x.phase, timeoutMs: previous.timeoutMs || x.timeoutMs };
          db.prepare('UPDATE auth_incident SET last_at=MAX(last_at,?),items=?,issue=? WHERE source=?')
            .run(x.at, JSON.stringify(items), JSON.stringify(richer), x.source);
          db.prepare("UPDATE collection_mail SET payload=? WHERE id=? AND sent IS NULL")
            .run(JSON.stringify(richer), 'auth:' + x.source + ':' + open.first_at);
        }
      } else {
        for (const part of splitCurrentResponseIssue(x)) {
          const entry = filterTideAlertStations({ issue: part, signals: 1 });
          if (entry) storeDigestIssue(entry);
        }
      }
    };

    const saved = (proof: SavedData) => {
      const openRows = db.prepare('SELECT source,first_at,last_at,issue,items FROM auth_incident').all() as
        (Incident & {source: string})[];
      for (const open of openRows) {
        if (proof.at <= open.last_at || missing.has(open.source)) continue;
        if (open.source !== proof.source && !keySources[open.source]?.includes(proof.source)) continue;
        const initial: CollectionIssue = JSON.parse(open.issue);
        if (initial.scope && initial.scope !== proof.scope && /^(KHOA_|KWATER_|NIFS_|HRFCO_|AIR_QUALITY)/.test(open.source)) continue;
        if (open.source === 'POINT_FORECAST' && initial.grids.some(grid => !proof.grids?.includes(grid))) continue;
        const target = comparableSlot(initial.target);
        const recovered = comparableSlot(proof.target);
        if (Number.isFinite(target) && Number.isFinite(recovered) && recovered < target) continue;
        const required = (JSON.parse(open.items) as string[]).filter(k => knownGridItems.has(k));
        if (proof.source.startsWith('GRID_OBSERVATION') && required.some(k => !proof.items?.includes(k))) continue;
        queue(db, 'recovery:' + open.source + ':' + open.first_at, 'recovery', proof.at, { issue: initial, saved: proof });
        db.prepare('DELETE FROM auth_incident WHERE source=?').run(open.source);
      }
    };

    for (const row of rows) {
      if (!db.prepare('INSERT OR IGNORE INTO processed_journal VALUES (?,?)').run(row.cursor,row.at).changes) continue;
      const x = asIssue(row);
      if (x) issue(x);
      const proof = parseSavedCollection(row);
      if (proof) saved(proof);
    }
    for (const key of missing) issue(missingKey(key, now));
    for (const proof of evidence) saved(proof);

    const pending = db.prepare('SELECT DISTINCT bucket FROM collection_issue WHERE bucket < ? ORDER BY bucket')
      .all(Math.floor(now / fifteenMinutes) * fifteenMinutes);
    for (const {bucket} of pending) {
      const start = Number(bucket);
      const rawEntries = db.prepare("SELECT signature,issue,signals FROM collection_issue WHERE bucket=? ORDER BY json_extract(issue,'$.at'),signature")
        .all(start).map(r => ({ signature: String(r.signature), issue: JSON.parse(String(r.issue)) as CollectionIssue,
          signals: Number(r.signals) }));
      // The state may already contain an unsplit response from before this policy.
      const ready: ReportedIssue[] = [];
      const remove = db.prepare('DELETE FROM collection_issue WHERE bucket=? AND signature=?');
      for (const raw of rawEntries) {
        const parts = splitCurrentResponseIssue(raw.issue);
        if (parts.length === 1 && !due(raw.issue, start)) {
          const normalized = { ...raw.issue, target: normalizeIssueTarget(raw.issue) };
          if (updatedFor?.(normalized) === true) remove.run(start, raw.signature);
          continue;
        }
        remove.run(start, raw.signature);
        for (const part of parts) {
          const entry = { issue: part, signals: raw.signals };
          if (due(part, start)) ready.push(entry);
          else storeDigestIssue(entry);
        }
      }
      if (!ready.length) continue;
      const direct = groupDigestSignals(enrichDigestSignals(ready).flatMap(original => {
        const entry = filterTideAlertStations(original);
        return entry ? [entry] : [];
      }));
      for (const {issue:x} of direct) {
        if (!isBudgetReason(x.reason)) continue;
        const {before,latest} = remember(x);
        x.budgetStatus = before && before.first_at < start ? 'blocked_again' : 'new';
        x.budgets = latest.budgets;
      }
      const entries = groupDigestSignals(direct.flatMap((row): ReportedIssue[]=>{
        const {issue:x} = row;
        if (x.event !== 'national_forecast_collection_completed' || x.reason !== 'MISSING_DATA') return [row];
        const missing = forecastGaps?.(x);
        if (!missing) return [row];
        const byTarget = new Map<string,MissingForecast[]>();
        for (const field of missing) byTarget.set(field.target,[...(byTarget.get(field.target) ?? []),field]);
        return [...byTarget].flatMap(([target,fields])=>{
          const previous = lookup({...x,target});
          const cause: CollectionIssue | undefined = previous && JSON.parse(previous.issue);
          const covered = fields.filter(f=>cause?.items.includes(f.item));
          const other = fields.filter(f=>!cause?.items.includes(f.item));
          return [
            ...(cause && covered.length ? [{ signals:row.signals, issue:{...x,target,
              items:covered.map(f=>f.item),count:covered.length,reason:cause.reason,
              budgets:cause.budgets,budgetStatus:'continuing' as const} }] : []),
            ...(other.length ? [{ signals:row.signals, issue:{...x,target,items:other.map(f=>f.item),count:other.length} }] : []),
          ];
        });
      })).flatMap(confirmedGap);
      const perMail = 100;
      const parts = Math.ceil(entries.length / perMail);
      const ids = entries.map(r => [r.issue.source,r.issue.items,r.issue.target,r.issue.grids,r.issue.scope,r.issue.reason].join('|')).join('\n');
      for (let part = 0; part < parts; part++) {
        const created = start + fifteenMinutes + Math.max(...entries.map(({ issue }) => collectionGraceHours(issue))) * HOUR_MS;
        queue(db, 'missing:' + start + ':' + hash(ids) + ':' + part, 'missing', created,
          { start, end:start+fifteenMinutes, entries:entries.slice(part*perMail,(part+1)*perMail),part:part+1,parts });
      }
    }
    db.prepare("INSERT INTO alert_meta VALUES ('journal',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ cursor, since: rows.at(-1)?.at ?? alertPosition(db)?.since ?? now }));
    db.prepare('DELETE FROM processed_journal WHERE logged_at < ?').run(now-retentionMs);
    db.prepare('DELETE FROM collection_response_availability WHERE logged_at < ?').run(now-retentionMs);
    db.prepare('DELETE FROM collection_budget_history WHERE last_at < ?').run(now-retentionMs);
    db.prepare('DELETE FROM collection_mail WHERE sent < ?').run(now-retentionMs);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export async function deliverCollectionAlerts(db: DatabaseSync,to: string,send: (mail: ReminderMail) => Promise<void>): Promise<number> {
  let n = 0;
  // A lock and stable Message-ID protect concurrent timer runs and SMTP retries.
  db.exec('BEGIN IMMEDIATE');
  try {
    const messages = db.prepare(`SELECT id,kind,payload,created FROM collection_mail WHERE sent IS NULL
      ORDER BY CASE kind WHEN 'missing' THEN 1 ELSE 0 END, created,id LIMIT 20`).all() as MailRow[];
    for (const row of messages) {
      await send(renderCollectionMail(row,to));
      db.prepare('UPDATE collection_mail SET sent=? WHERE id=?').run(Date.now(),row.id);
      n++;
    }
    db.exec('COMMIT');
    return n;
  } catch (err) {
    // Preserve acknowledgements for earlier messages in the batch.
    db.exec('COMMIT');
    throw err;
  }
}
