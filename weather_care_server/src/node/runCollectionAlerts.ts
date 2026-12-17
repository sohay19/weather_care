import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nationwideForecastPlan } from '../providers/weather/kmaNationwideForecastProvider';
import { createBudgetReader } from './collectionAlertBudget';
import { createCollectionCoverageReader } from './collectionAlertCoverage';
import { createCollectionUpdateReader } from './collectionAlertUpdate';
import type { MissingForecast } from './collectionAlertDigest';
import { parseApiRenewalConfig } from './apiRenewalReminder';
import { createReminderSmtp, reminderFailureCode } from './apiRenewalSmtp';
import {
  alertPosition, applyCollectionAlerts, deliverCollectionAlerts, initializeCollectionAlertState,
  keySources, parseCollectionIssue, type CollectionIssue, type JournalEntry, type LogEvent, type SavedData,
} from './collectionAlerts';

const units = [
  'weather-care-scheduler.service', 'weather-care-api.service', 'weather-care-shared-uv.service',
  'weather-care-test-weather-refresh.service', 'weather-care-test-lightning.service', 'weather-care-river-history.service',
];
const watchedKeys = Object.keys(keySources);
const sourceCaches: Record<string,string> = {
  WARNING: 'COLLECTED_WARNING_SNAPSHOT',
  NATIONWIDE_ANALYSIS_AND_RADAR: 'COLLECTED_NATIONWIDE_PRECIPITATION',
  ASOS_VISIBILITY: 'COLLECTED_NATIONWIDE_VISIBILITY',
  ROAD_ICE: 'COLLECTED_ROAD_ICE_SNAPSHOT', ROAD_CONTROL: 'COLLECTED_ROAD_CONTROL_SNAPSHOT',
  AWS_DAILY: 'COLLECTED_NATIONWIDE_DAILY', DISASTER_BULLETIN: 'COLLECTED_DISASTER_BULLETIN',
};

function readJournal(position: ReturnType<typeof alertPosition>, now: number,
  range?: { since: number; until: number; pattern: string }): { rows: JournalEntry[]; cursor: string } {
  const options = ['--no-pager','--output=json','--show-cursor','--grep',range?.pattern ?? '"event"\\s*:',
    ...units.flatMap(unit => ['--unit',unit])];
  const since = '@' + Math.max(0, Math.floor((position?.since ?? now) / 1000) - (position ? 1 : 0));
  const run = (from: string[]) => spawnSync('/usr/bin/journalctl',[...options,...from], {
    encoding: 'utf8', timeout: 55_000, maxBuffer: 64 * 1024 * 1024,
  });
  let result = run(range ? ['--since','@'+Math.floor(range.since/1000),'--until','@'+Math.floor(range.until/1000)]
    : position?.cursor ? ['--after-cursor',position.cursor] : ['--since',since]);
  if (position?.cursor && result.status !== 0 && /seek|cursor/i.test(result.stderr)) {
    result = run(['--since',since]);
  }
  if (result.error || (result.status !== 0 && !(result.status === 1 && !result.stderr.trim()))) {
    throw new Error('COLLECTION_ALERT_JOURNAL_FAILED');
  }
  const rows: JournalEntry[] = [];
  let cursor = position?.cursor ?? '';
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('-- cursor: ')) {
      cursor = line.slice(11).trim() || cursor;
      continue;
    }
    if (!line.startsWith('{')) continue;
    const record = JSON.parse(line) as Record<string, unknown>;
    const at = Math.trunc(Number(record.__REALTIME_TIMESTAMP) / 1000);
    if (range && at >= range.until) continue;
    if (typeof record.__CURSOR !== 'string' || !Number.isFinite(at)) continue;
    cursor = record.__CURSOR;
    try {
      const event = JSON.parse(String(record.MESSAGE)) as LogEvent;
      if (event && typeof event.event === 'string') rows.push({
        at, cursor, event, unit: String(record._SYSTEMD_UNIT ?? 'weather-care'),
      });
    } catch {
      // A service may also write plain-text startup errors.
    }
  }
  return { rows, cursor };
}

function nonblank(value: string | undefined): boolean {
  return !!value?.trim().replace(/^(["'])\s*\1$/,'').trim();
}

function missingCollectionKeys(): string[] {
  const credentialDir = process.env.CREDENTIALS_DIRECTORY;
  if (!credentialDir) throw new Error('COLLECTION_ALERT_CREDENTIAL_DIR_MISSING');
  let settings = '';
  try {
    settings = readFileSync(join(credentialDir,'collection.env'),'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const configured = new Map<string, string>();
  for (const line of settings.split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=(.*)$/.exec(line);
    if (m && watchedKeys.includes(m[1])) configured.set(m[1],m[2]);
  }

  const proc = spawnSync('/usr/bin/systemctl',['show','weather-care-scheduler.service','--property=MainPID','--value'], {
    encoding: 'utf8', timeout: 8_000,
  });
  const pid = proc.status === 0 && /^\d+$/.test(proc.stdout.trim()) ? Number(proc.stdout.trim()) : 0;
  let running: Map<string,string> | undefined;
  if (pid > 0) {
    try {
      running = new Map(readFileSync('/proc/' + pid + '/environ','utf8').split('\0').flatMap(entry => {
        const sep = entry.indexOf('=');
        const key = entry.slice(0, sep);
        return sep > 0 && watchedKeys.includes(key) ? [[key, entry.slice(sep + 1)]] : [];
      }));
    } catch (error) {
      if (!['ENOENT','EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return watchedKeys.filter(key => !nonblank(configured.get(key)) || running && !nonblank(running.get(key)));
}

function storedEvidence(state: DatabaseSync, rows: JournalEntry[]): SavedData[] {
  const incidents = state.prepare('SELECT issue FROM auth_incident').all()
    .map(row => JSON.parse(String(row.issue)) as NonNullable<ReturnType<typeof parseCollectionIssue>>);
  for (const row of rows) {
    const issue = parseCollectionIssue(row);
    if (issue?.auth) incidents.push(issue);
  }
  const sources = new Set(incidents.flatMap(x => [x.source, ...keySources[x.source] ?? []]));
  const needed = [...sources].filter(source => sourceCaches[source] || source === 'NATIONAL_SHORT_FORECAST');
  const pointGrids = [...new Set(incidents.filter(x => x.source === 'POINT_FORECAST').flatMap(x => x.grids))];
  const airProvinces = [...new Set(incidents.filter(x => x.source === 'AIR_QUALITY' && x.scope).map(x => x.scope))];
  if (!needed.length && !pointGrids.length && !airProvinces.length) return [];
  const db = new DatabaseSync(process.env.COLLECTION_ALERT_WEATHER_DB ??
    '/var/lib/weather-care/weather-care-weather.sqlite',{readOnly:true});
  try {
    db.exec('PRAGMA busy_timeout=3000;');
    const cache = db.prepare("SELECT updated_at,cache_key AS target FROM weather_cache WHERE cache_key=? AND status='AVAILABLE'");
    const evidence: SavedData[] = [];
    const add = (scope: Omit<SavedData,'at'|'target'>, row: ReturnType<typeof cache.get>) => {
      const at = Date.parse(String(row?.updated_at ?? ''));
      if (Number.isFinite(at)) evidence.push({ ...scope, at, target: String(row?.target ?? '') });
    };
    for (const source of needed) {
      add({ source }, source === 'NATIONAL_SHORT_FORECAST'
        ? db.prepare('SELECT updated_at, valid_time AS target FROM nationwide_forecast_fields ORDER BY updated_at DESC LIMIT 1').get()
        : cache.get(sourceCaches[source]));
    }
    if (pointGrids.length) {
      const entries = pointGrids.map(grid => cache.get('COLLECTED_POINT_FORECAST_' + grid.replace(':','_')));
      if (entries.every(row => Number.isFinite(Date.parse(String(row?.updated_at ?? ''))))) {
        const oldest = entries.sort((a,b) => String(a.updated_at).localeCompare(String(b.updated_at)))[0];
        add({ source:'POINT_FORECAST', grids:pointGrids }, oldest);
      }
    }
    for (const scope of airProvinces) add({ source:'AIR_QUALITY', scope }, cache.get('AIR_PROVINCE_' + scope));
    return evidence;
  } finally {
    db.close();
  }
}

function forecastGapReader(db: DatabaseSync) {
  let stored: Map<string,number> | undefined;
  return (issue: CollectionIssue): MissingForecast[] | undefined => {
    if (!stored) {
      const rows = db.prepare('SELECT issue_time,valid_time,variable,updated_at FROM nationwide_forecast_fields').all();
      stored = new Map(rows.map(r=>[[r.issue_time,r.valid_time,r.variable].join(':'),Date.parse(String(r.updated_at))]));
    }
    const plannedAt = Math.floor(issue.at/600_000)*600_000;
    const plan = nationwideForecastPlan(new Date(plannedAt), issue.kimRain);
    const missing = plan.filter(r=>{
      const savedAt = stored!.get([r.issue,r.valid,r.variable].join(':'));
      return savedAt===undefined || savedAt>issue.at;
    });
    if (issue.count!==undefined && missing.length>issue.count) return undefined;
    return missing.map(r=>({target:r.issue+':'+r.valid,item:r.variable}));
  };
}

function budgetSeed(db: DatabaseSync,now: number): JournalEntry[] | undefined {
  if (db.prepare("SELECT 1 FROM alert_meta WHERE key='budget_seeded'").get()) return undefined;
  const pending = db.prepare('SELECT MIN(bucket) AS oldest FROM collection_issue').get()?.oldest;
  const until = Math.min(Number(pending ?? Infinity),Math.floor(now/900_000)*900_000);
  return readJournal(undefined,now,{since:until-86_400_000,until,
    pattern:'apihub_budget_blocked|national_forecast_field_failed|mid_term_source_failed|mid_term_region_collection_failed'}).rows;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (process.argv.length > 3 || mode && mode !== '--verify-smtp')
    throw new Error('COLLECTION_ALERT_ARGUMENT_INVALID');
  const configPath = process.env.API_RENEWAL_CONFIG_PATH ?? '/etc/weather-care/api-renewals.json';
  const config = parseApiRenewalConfig(JSON.parse(readFileSync(configPath,'utf8')));
  const smtp = createReminderSmtp(process.env);
  try {
    if (mode === '--verify-smtp') {
      await smtp.verify();
      console.log(JSON.stringify({event:'collection_alert_smtp_verified'}));
      return;
    }
    const statePath = process.env.COLLECTION_ALERT_STATE_PATH ??
      '/var/lib/weather-care-collection-alerts/state.sqlite';
    const db = new DatabaseSync(statePath);
    try {
      initializeCollectionAlertState(db);
      const now = Date.now();
      const {rows,cursor} = readJournal(alertPosition(db),now);
      const missingKeys = missingCollectionKeys();
      let evidence: SavedData[] = [];
      try {
        evidence = storedEvidence(db,rows);
      } catch {
        console.error(JSON.stringify({event:'collection_alert_evidence_read_failed'}));
      }
      const weather = new DatabaseSync(process.env.COLLECTION_ALERT_WEATHER_DB ??
        '/var/lib/weather-care/weather-care-weather.sqlite',{readOnly:true});
      try {
        weather.exec('PRAGMA busy_timeout=3000;');
        applyCollectionAlerts(db,{rows,cursor,now,missingKeys,evidence,seedBudgetRows:budgetSeed(db,now),
          budgetFor:createBudgetReader(weather,now),forecastGaps:forecastGapReader(weather),
          coverageFor:createCollectionCoverageReader(weather,now),updatedFor:createCollectionUpdateReader(weather,now)});
      } finally {
        weather.close();
      }
      const sent = await deliverCollectionAlerts(db,config.recipient,mail => smtp.send(mail));
      console.log(JSON.stringify({event:'collection_alert_check_completed',events:rows.length,
        missingKeys:missingKeys.length, messages:sent}));
    } finally {
      db.close();
    }
  } finally {
    smtp.close();
  }
}

void main().catch((err) => {
  const code = typeof err?.message === 'string' && /^COLLECTION_ALERT_[A-Z_]+$/.test(err.message)
    ? err.message : reminderFailureCode(err);
  console.error(JSON.stringify({event:'collection_alert_check_failed',code}));
  process.exitCode = 1;
});
