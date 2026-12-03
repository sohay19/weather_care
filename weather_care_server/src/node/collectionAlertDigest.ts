import type { CollectionIssue, ReportedIssue } from './collectionAlerts';

export interface CollectionBudget {
  id: string;
  used?: number;
  limit?: number;
  unit: '건' | '바이트';
  reserved?: number;
  checkedAt?: number;
  exact?: boolean;
  nextRetryAt?: number;
}

export interface MissingForecast {
  target: string;
  item: string;
}

export type BudgetStatus = 'new' | 'blocked_again' | 'continuing';

export function observationTime(target: string): number {
  if (/^\d{10}(\d{2})?$/.test(target)) {
    const local = target.slice(0,4) + '-' + target.slice(4,6) + '-' + target.slice(6,8) + 'T' +
      target.slice(8,10) + ':' + (target.slice(10,12) || '00') + ':00+09:00';
    return Date.parse(local);
  }
  return /^\d{4}-\d{2}-\d{2}T/.test(target) ? Date.parse(target) : NaN;
}

export function normalizeIssueTarget(issue: CollectionIssue): string {
  if (issue.source === 'AWS_FALLBACK_HOURLY' && /^\d{12}$/.test(issue.target)) {
    return 'AWS_HOURLY_OBSERVATION_' + issue.target;
  }
  const pair = /^(\d{10}|\d{12}):(\d{10}|\d{12})$/.exec(issue.target);
  if (pair) return pair[1].slice(0,10) + ':' + pair[2].slice(0,10);
  const at = observationTime(issue.target);
  if (!Number.isFinite(at)) return issue.target;
  // The lightning request timestamp is the midpoint of the collector's ten-minute window.
  const offset = issue.source === 'GRID_LIGHTNING' && issue.event.startsWith('apihub_') &&
    /^\d{12}$/.test(issue.target) ? 5 * 60_000 : 0;
  return new Date(at - offset).toISOString();
}

export const unique = <T>(values: T[]): T[] => [...new Set(values)];
const near = (a: CollectionIssue,b: CollectionIssue): boolean =>
  a.source === b.source && a.unit === b.unit && Math.abs(a.at - b.at) <= 850;
const summaryEvents = new Set(['mid_term_supported_regions_collected','national_forecast_collection_completed']);
const headerPhases = new Set(['WAIT_HEADERS','RESPONSE_HEADERS']);

export function budgetEpisodeKey(issue: CollectionIssue): string {
  return JSON.stringify([issue.source,issue.target || new Date(issue.at+9*3_600_000).toISOString().slice(0,10)]);
}

export function mergeBudgetDetails(left: CollectionBudget[] = [],right: CollectionBudget[] = []): CollectionBudget[] {
  const map = new Map(left.map(b=>[b.id,b]));
  for (const b of right) {
    const old = map.get(b.id);
    // Prefer a snapshot actually taken by the blocker over a later reading of the ledger.
    if (!old || b.used !== undefined && (old.used === undefined || b.exact || !old.exact)) map.set(b.id,b);
  }
  return [...map.values()];
}

export function enrichDigestSignals(entries: ReportedIssue[]): ReportedIssue[] {
  const rows = entries.map(({issue,signals})=>({
    issue: {...issue, target:normalizeIssueTarget(issue)},signals,
  }));
  const withTarget = rows.filter(r=>r.issue.target);
  const withoutTarget = rows.filter(r=>!r.issue.target);
  const ignore = new Set<ReportedIssue>();
  for (const row of withoutTarget) {
    const x = row.issue;
    const candidates = withTarget.filter(({issue:y})=>near(x,y) &&
      (x.reason===y.reason || summaryEvents.has(x.event) && y.reason!=='MISSING_DATA') &&
      (!x.scope || !y.scope || x.scope===y.scope) &&
      (!x.items.length || !y.items.length || x.items.some(i=>y.items.includes(i))));
    const targets = unique(candidates.map(r=>r.issue.target));
    if (targets.length === 1) {
      x.target = targets[0];
    } else if (targets.length > 1 && x.event==='apihub_budget_blocked') {
      // A concurrent provider reservation emitted no slot. Each known failed field carries
      // the shared budget evidence, without counting the anonymous wrapper as another failure.
      for (const candidate of candidates) {
        candidate.issue.budgets = mergeBudgetDetails(candidate.issue.budgets,x.budgets);
        if (x.retryBlocked) candidate.issue.retryBlocked = true;
      }
      ignore.add(row);
    }
  }
  for (const row of rows) {
    const x = row.issue;
    if (x.reason !== 'MISSING_DATA' || !summaryEvents.has(x.event) || !x.target) continue;
    const matching = rows.filter(({issue:y})=>near(x,y) && x.target===y.target && y.reason!=='MISSING_DATA');
    const causes = unique(matching.map(r=>r.issue.reason));
    if (causes.length===1) {
      x.reason=causes[0];
      x.budgets=matching.reduce<CollectionBudget[]>((all,r)=>mergeBudgetDetails(all,r.issue.budgets),[]);
      if (matching.some(r => r.issue.retryBlocked)) x.retryBlocked = true;
    }
  }
  return rows.filter(r=>!ignore.has(r));
}

export function groupDigestSignals(entries: ReportedIssue[]): ReportedIssue[] {
  const grouped = new Map<string,ReportedIssue>();
  for (const row of entries) {
    const x = row.issue;
    // Without a source slot, only correlate simultaneous failures; avoid merging
    // independent unknown rounds in the same 15-minute mail.
    const groupingTarget = x.target || 'unlogged:' + Math.floor(x.at/1000);
    const key = JSON.stringify([x.source,groupingTarget,x.reason,
      x.source === 'WEATHER_RESPONSE' ? [x.scope, x.grids, x.items] : []]);
    const flags = x.phases ?? (x.phase ? [headerPhases.has(x.phase) ? '응답 헤더 대기' : x.phase] : []);
    const scopes = x.scopes ?? (x.scope ? [x.scope] : []);
    const events = x.events ?? [x.unit+'/'+x.event];
    const member = grouped.get(key);
    if (!member) {
      grouped.set(key,{signals:row.signals, issue:{...x, phases:flags, scopes,
        events, lastAt:x.lastAt ?? x.at}});
      continue;
    }
    const combined = member.issue;
    member.signals += row.signals;
    combined.at = Math.min(combined.at,x.at);
    combined.lastAt = Math.max(combined.lastAt ?? x.at,x.lastAt ?? x.at);
    combined.items = unique([...combined.items,...x.items]).sort();
    combined.grids = unique([...combined.grids,...x.grids]).sort();
    combined.scopes = unique([...(combined.scopes ?? []), ...scopes]).sort();
    combined.phases = unique([...combined.phases ?? [],...flags]);
    combined.events = unique([...(combined.events ?? []), ...events]);
    combined.count = Math.max(combined.count ?? 0,x.count ?? 0) || undefined;
    combined.budgets = mergeBudgetDetails(combined.budgets,x.budgets);
    if (x.retryBlocked) combined.retryBlocked = true;
    if (x.budgetStatus === 'new' || !combined.budgetStatus ||
      combined.budgetStatus === 'continuing' && x.budgetStatus === 'blocked_again') combined.budgetStatus=x.budgetStatus;
  }
  return [...grouped.values()].sort((a,b)=>a.issue.at-b.issue.at);
}
