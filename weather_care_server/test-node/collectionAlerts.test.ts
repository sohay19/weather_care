import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  alertPosition, applyCollectionAlerts, deliverCollectionAlerts, initializeCollectionAlertState,
  parseCollectionIssue, type JournalEntry, type LogEvent,
} from '../src/node/collectionAlerts';
import type { ReminderMail } from '../src/node/apiRenewalReminder';
import { budgetDetails } from '../src/node/collectionAlertBudget';
import { createCollectionCoverageReader } from '../src/node/collectionAlertCoverage';
import { createCollectionUpdateReader } from '../src/node/collectionAlertUpdate';

const first = Date.parse('2026-11-30T12:02:00+09:00');
const startOfDelayedDigest = Date.parse('2026-11-30T13:15:00+09:00');
const startOfTideDigest = Date.parse('2026-11-30T15:15:00+09:00');
const unit = 'weather-care-scheduler.service';
const recipient = 'ops@example.invalid';
function entry(offset: number, event: LogEvent, key = String(offset)): JournalEntry {
  return { at: first + offset * 1000, cursor: key, unit, event };
}
function grid(at: string, fields: string[]) {
  return { event:'grid_observation_snapshot_saved', observedAt:at, audit:{coreValidCells:42,
    fields:Object.fromEntries(fields.map(f=>[f,{validCells:42}]))} };
}
let db: DatabaseSync;
let mails: ReminderMail[];
const send = async (mail: ReminderMail) => { mails.push(mail); };
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  initializeCollectionAlertState(db);
  mails = [];
});
afterEach(() => { db.close(); });
const apply = (rows: JournalEntry[], now = first, missingKeys: string[] = []) =>
  applyCollectionAlerts(db,{rows,now,missingKeys,cursor:rows.at(-1)?.cursor ?? ''});

describe('collection mail', () => {
  it('sends one authorization alert across stages and one recovery after valid current data is saved', async () => {
    const valid = ['T1H','REH','WSD'];
    const at = '2026-11-30T11:50:00+09:00';
    apply([
      entry(1,{event:'apihub_response_accounted',originalProvider:'GRID_OBSERVATION_10_MINUTES',status:401,
        metric:'T1H',sourceVersion:at}),
      entry(2,{event:'grid_observation_required_variable_failed',variable:'T1H',targetTime:'202611301150',
        failureReason:'AUTHORIZATION_FAILED',httpStatus:401}),
      entry(3,{event:'apihub_response_accounted',originalProvider:'GRID_OBSERVATION_HISTORY',status:403,metric:'VEC'}),
      entry(4,{event:'apihub_response_accounted',originalProvider:'GRID_OBSERVATION_10_MINUTES',status:200}),
      entry(5,{...grid(at,[...valid,'VEC']),historical:true}),
      entry(6,grid('2026-11-30T11:40:00+09:00',[...valid,'VEC'])),
      entry(7,grid(at,valid)),
    ]);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].subject).toContain('인증 장애');
    expect(mails[0].text).toContain('HTTP 401');
    expect(mails[0].text).toContain('풍향');
    apply([entry(8,grid(at,[...valid,'VEC'])),entry(9,grid(at,[...valid,'VEC']))],first+10_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[1].subject).toContain('수집 복구');
    expect(mails[1].text).toContain('저장 항목');
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
  });

  it('handles a skipped collector when the key is missing and waits for data after the key returns', async () => {
    const key = 'KMA_APIHUB_KEY';
    apply([],first,[key]);
    apply([entry(60,grid('2026-11-30T12:00:00+09:00',['T1H','REH','WSD']))],first+60_000,[key]);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('인증키 설정 누락');
    apply([],first+90_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    apply([entry(120,grid('2026-11-30T12:00:00+09:00',['T1H','REH','WSD']))],first+120_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[1].text).toContain('저장 확인한 공급원  기상청 격자 실황');
  });

  it('reports a confirmed grid gap and omits unrelated failures', async () => {
    const missed = {event:'current_observation_collection_completed', targetObservedAt:'2026-11-30T11:50:00+09:00',
      missing:2, activeMissing:['58:125','59:124'], missingSample:['58:125']};
    const rows = [
      entry(1,missed), entry(2,missed),
      entry(3,{event:'grid_observation_required_variable_failed',variable:'REH',targetTime:'202611301150',
        failureReason:'TIMEOUT',phase:'WAIT_HEADERS',timeoutMs:30_000,wronglyLoggedUrl:'https://example.invalid/?authKey=secret'}),
      entry(4,{event:'grid_extra_collection_failed',source:'KHOA_TIDE_OBS',targetId:'DT_0009',
        reason:'GRID_EXTRA_PROVIDER_40',failureReason:'UNKNOWN'}),
      entry(5,{event:'weather_access',status:401,route:'/api/v1/weather/main',nx:58,ny:125}),
    ];
    apply(rows,first+8_000);
    expect(alertPosition(db)?.cursor).toBe('5');
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    const now = first+15*60_000;
    applyCollectionAlerts(db,{rows,now,missingKeys:[],cursor:'5',coverageFor:x =>
      x.event === 'current_observation_collection_completed' ? 'missing' : undefined});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    applyCollectionAlerts(db,{rows:[],now:startOfDelayedDigest,missingKeys:[],cursor:'5',coverageFor:x =>
      x.event === 'current_observation_collection_completed' ? 'missing' : undefined});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('격자 58:125, 59:124');
    expect(mails[0].text).toContain('로그 2회');
    expect(mails[0].text).toContain('습도 (REH)');
    expect(mails[0].text).not.toMatch(/응답 헤더 대기|DT_0009|코드 40/);
    expect(mails[0].text).not.toMatch(/https:|authKey|secret|HTTP 401/);
  });

  it('retains SMTP failures for retry with a stable message ID', async () => {
    apply([entry(1,{event:'grid_extra_collection_failed',source:'KHOA_BUOY_OBS',targetId:'TW_001',
      reason:'GRID_EXTRA_HTTP_403',failureReason:'UNKNOWN'})]);
    const failed = vi.fn(async (_: ReminderMail) => { throw new Error('ESOCKET'); });
    await expect(deliverCollectionAlerts(db,recipient,failed)).rejects.toThrow('ESOCKET');
    apply([entry(2,{event:'grid_extra_collected',source:'KHOA_BUOY_OBS',targetId:'TW_002'}),
      entry(3,{event:'grid_extra_collected',source:'KHOA_BUOY_OBS',targetId:'TW_001'})],first+3000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(2);
    expect(mails[0].text).toContain('HTTP 403');
    expect(mails[1].text).toContain('12:02:03 KST');
    expect(mails[0].messageId).toBe(failed.mock.calls[0][0].messageId);
  });

  it('reports missing weather routes without treating app authentication as provider authentication', () => {
    expect(parseCollectionIssue(entry(1,{event:'weather_access',status:200,route:'/api/v1/weather/today',
      nx:58,ny:125,fields:{currentTemperature:false,currentApparentTemperature:false,hourlyCount:47}})))
      .toMatchObject({source:'WEATHER_RESPONSE',auth:false,grids:['58:125'],
        items:['currentApparentTemperature','currentTemperature','hourlyCount']});
    expect(parseCollectionIssue(entry(2,{event:'weather_access',status:403,route:'/api/v1/weather/today'}))).toBeUndefined();
  });

  it('delivers actual app gaps and omits a first attempt blocked before sending', async () => {
    const rows = [
      entry(1,{event:'apihub_budget_blocked',originalProvider:'WARNING',retry:false}),
      entry(2,{event:'weather_access',status:200,route:'/api/v1/weather/main',nx:58,ny:125,
        fields:{currentTemperature:false}}),
      entry(3,{event:'today_optional_provider_timed_out',provider:'roadControl'}),
    ];
    apply(rows,first+15*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    apply([],startOfDelayedDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].subject).toContain('1건');
    expect(mails[0].text).not.toContain('도로 통제');
    expect(mails[0].text).not.toContain('육상·해상 특보');
  });

  it('uses a newer successful API response to cancel a gap awaiting SMTP', async () => {
    const access = {event:'weather_access',status:200,route:'/api/v1/weather/weekly',nx:58,ny:125};
    apply([entry(1,{...access,fields:{weeklyCompleteDaysCount:6}})], first+15*60_000);
    expect(db.prepare("SELECT COUNT(*) n FROM collection_mail WHERE sent IS NULL").get()?.n).toBe(1);
    apply([entry(16*60,{...access,fields:{weeklyCompleteDaysCount:7}})], first+17*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
  });

  it('checks the same-hour visibility history even when the latest cache is absent', async () => {
    db.exec('CREATE TABLE weather_cache (cache_key TEXT PRIMARY KEY, status TEXT, updated_at TEXT, payload TEXT)');
    const put = db.prepare("INSERT INTO weather_cache VALUES (?,'AVAILABLE',?,?)");
    put.run('COLLECTED_NATIONWIDE_VISIBILITY_HOUR_2026-11-30T02:00:00.000Z',
      '2026-11-30T03:00:00.000Z', JSON.stringify({
        observedAt:'2026-11-30T11:00:00+09:00', stations:[{visibilityMeters:0}],
      }));
    const row = entry(1,{event:'apihub_request_failed',originalProvider:'ASOS_VISIBILITY',
      sourceVersion:'2026-11-30T12:00:00+09:00',failureReason:'TIMEOUT'});
    applyCollectionAlerts(db,{rows:[row],now:startOfDelayedDigest,missingKeys:[],cursor:'1',
      coverageFor:createCollectionCoverageReader(db,startOfDelayedDigest)});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    applyCollectionAlerts(db,{rows:[entry(3600,row.event)],now:first+135*60_000,missingKeys:[],cursor:'3600',
      coverageFor:createCollectionCoverageReader(db,first+135*60_000)});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
  });

  it('waits one hour for live UV and ignores a cache write containing only an older observation', async () => {
    db.exec('CREATE TABLE weather_cache (cache_key TEXT PRIMARY KEY, status TEXT, updated_at TEXT, payload TEXT)');
    const savedAt = new Date(first+2*60_000).toISOString();
    const put = db.prepare("INSERT OR REPLACE INTO weather_cache VALUES (?,'AVAILABLE',?,?)");
    put.run('COLLECTED_UV_OBSERVATION_STATIONS',savedAt,JSON.stringify([{stationId:'A'}]));
    const row = entry(10,{event:'apihub_request_failed',originalProvider:'UV_OBSERVATION',
      sourceVersion:'2026-11-30T03:00:00.000Z',failureReason:'TIMEOUT'});
    const collect = (rows: JournalEntry[], now: number) => {
      applyCollectionAlerts(db,{rows,now,missingKeys:[],cursor:row.cursor,
        coverageFor:createCollectionCoverageReader(db,now),
        updatedFor:createCollectionUpdateReader(db,now)});
    };
    put.run('COLLECTED_UV_OBSERVATIONS',savedAt,JSON.stringify([{stationId:'A',
      observedAt:'2026-11-30T11:40:00+09:00',uvIndex:0}]));
    collect([row],first+15*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) n FROM collection_issue').get()?.n).toBe(1);
    collect([],row.at+60*60_000-1);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    collect([],startOfDelayedDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('자외선 실측');
    expect(mails[0].text).toContain('1시간 이상 지나도 앱에 표시할 자료가 없는');
    collect([],startOfDelayedDigest+60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
  });

  it('skips a failed lightning window when a later round saves an empty but valid feed', async () => {
    db.exec('CREATE TABLE grid_extra_snapshots (source TEXT,target_id TEXT,slot TEXT,payload TEXT,collected_at TEXT)');
    const row = entry(1,{event:'apihub_request_failed',originalProvider:'GRID_LIGHTNING',
      sourceVersion:'202611301155',failureReason:'TIMEOUT'});
    const collect = (rows: JournalEntry[], now: number) => applyCollectionAlerts(db,{
      rows,now,missingKeys:[],cursor:row.cursor,updatedFor:createCollectionUpdateReader(db,now),
    });
    collect([row],first+15*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    db.prepare('INSERT INTO grid_extra_snapshots VALUES (?,?,?,?,?)').run('KMA_LIGHTNING','ALL',
      '2026-11-30T03:00:00.000Z','{"events":[]}',new Date(first+20*60_000).toISOString());
    collect([],first+22*60_000);
    expect(db.prepare('SELECT COUNT(*) n FROM collection_issue').get()?.n).toBe(0);
    collect([],startOfDelayedDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
  });

  it('does not delay weekly gaps mixed with a short observation failure', async () => {
    const rows = [
      entry(1,{event:'weather_access',status:200,route:'/api/v1/weather/today',nx:58,ny:125,
        fields:{currentTemperature:false,hourlyCount:47}}),
      entry(2,{event:'weather_access',status:200,route:'/api/v1/weather/weekly',nx:58,ny:125,
        fields:{weeklyDaysCount:6}}),
    ];
    apply(rows,first+15*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('시간별 예보');
    expect(mails[0].text).toContain('주간 예보');
    expect(mails[0].text).not.toContain('현재기온');
    apply([],startOfDelayedDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[1].text).toContain('현재기온');
  });

  it('rechecks an unsent legacy digest instead of retrying a short failure early', async () => {
    const row = entry(1,{event:'apihub_request_failed',originalProvider:'GRID_LIGHTNING',
      sourceVersion:'202611301155',failureReason:'TIMEOUT'});
    const issue = parseCollectionIssue(row)!;
    const start = first - 2 * 60_000;
    db.prepare('INSERT INTO collection_mail (id,kind,payload,created) VALUES (?,?,?,?)').run('legacy','missing',
      JSON.stringify({start,end:start+15*60_000,entries:[{issue,signals:2}],part:1,parts:1}),start+15*60_000);
    const collect = (now: number) => applyCollectionAlerts(db,{rows:[],now,missingKeys:[],cursor:'',
      coverageFor:() => 'missing'});
    collect(first+15*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    expect(db.prepare('SELECT COUNT(*) n FROM collection_issue').get()?.n).toBe(1);
    collect(startOfDelayedDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('로그 2회 통합');
    expect(mails[0].text).toContain('11:50:00 KST');
  });

  it('gives tide three hours while other hourly stations keep one hour', async () => {
    db.exec('CREATE TABLE grid_extra_snapshots (source TEXT,target_id TEXT,slot TEXT,payload TEXT,collected_at TEXT)');
    const firstSlot = '2026-11-30T03:00:00.000Z';
    const fail = (station: string, offset: number) => entry(offset, {
      event:'grid_extra_collection_failed',source:'KHOA_TIDE_OBS',targetId:station,slot:firstSlot,failureReason:'TIMEOUT',
    });
    const rows = [fail('A',1),fail('B',2),fail('C',3),entry(4,{
      event:'grid_extra_collection_failed',source:'KHOA_BUOY_OBS',targetId:'BUOY',slot:firstSlot,failureReason:'TIMEOUT',
    })];
    const collect = (rows: JournalEntry[], now: number) => applyCollectionAlerts(db,{
      rows,now,missingKeys:[],cursor:'two-stations',updatedFor:createCollectionUpdateReader(db,now),
      coverageFor:createCollectionCoverageReader(db,now),
    });
    collect(rows,first+15*60_000);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    const saved = db.prepare('INSERT INTO grid_extra_snapshots VALUES (?,?,?,?,?)');
    collect([],startOfDelayedDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('| BUOY |');
    expect(mails[0].text).not.toContain('실측 조위');
    const laterSlot = '2026-11-30T05:00:00.000Z';
    const laterSave = '2026-11-30T05:06:00.000Z';
    saved.run('KHOA_TIDE_OBS','A',laterSlot,'[{"observedAt":"2026-11-30 11:00:00","tideCm":"0"}]',laterSave);
    saved.run('KHOA_TIDE_OBS','B',laterSlot,'[{"observedAt":"2026-11-30 13:00:00","tideCm":"19"}]',laterSave);
    saved.run('KHOA_TIDE_OBS','C',laterSlot,'[{"observedAt":"2026-11-30 12:00:00","waterTempC":10}]',laterSave);
    collect([],startOfTideDigest-1);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    collect([],startOfTideDigest);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[1].text).toContain('실패 후 3시간 이상');
    expect(mails[1].text).toContain('| C |');
    expect(mails[1].text).not.toContain('| A');
    expect(mails[1].text).not.toContain('| B');
    expect(db.prepare("SELECT created FROM collection_mail WHERE sent IS NOT NULL ORDER BY created DESC LIMIT 1").get()?.created)
      .toBe(startOfTideDigest);
  });

  it('defers an unsent one-hour tide digest and removes a station recovered before retry', async () => {
    const start = first - 2 * 60_000;
    const issue = parseCollectionIssue(entry(1,{
      event:'grid_extra_collection_failed',source:'KHOA_TIDE_OBS',targetId:'A',
      slot:'2026-11-30T03:00:00.000Z',reason:'GRID_EXTRA_PROVIDER_40',
    }))!;
    db.prepare('INSERT INTO collection_mail (id,kind,payload,created) VALUES (?,?,?,?)').run('legacy-tide','missing',
      JSON.stringify({start,end:start+15*60_000,entries:[{issue:{...issue,scopes:['A','B']},signals:2}],
        part:1,parts:1}),startOfDelayedDigest);
    const collect = (now: number, hasA: boolean) => applyCollectionAlerts(db,{
      rows:[],now,missingKeys:[],cursor:'',coverageFor:x => hasA && x.scope === 'A' ? 'covered' : 'missing',
    });
    collect(startOfDelayedDigest,false);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    collect(startOfTideDigest,false);
    const failed = vi.fn(async (_: ReminderMail) => { throw new Error('ESOCKET'); });
    await expect(deliverCollectionAlerts(db,recipient,failed)).rejects.toThrow('ESOCKET');
    collect(startOfTideDigest+60_000,true);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('| B |');
    expect(mails[0].text).not.toContain('| A');
    expect(mails[0].messageId).toBe(failed.mock.calls[0][0].messageId);
  });

  it('ignores empty high and low tide results only for the specified stations', async () => {
    const empty = { event:'grid_extra_collection_failed', source:'KHOA_TIDE_EXTREME', slot:'20261130',
      reason:'GRID_EXTRA_EMPTY_DATA', failureReason:'UNKNOWN' };
    const excluded = ['DT_0009','DT_0019','DT_0030','DT_0034','DT_0055'];
    const rows = [
      ...excluded.map((targetId, index) => entry(index + 1, { ...empty, targetId })),
      entry(6, { ...empty, targetId:'DT_0035' }),
      entry(7, { ...empty, targetId:'DT_0034', reason:'GRID_EXTRA_HTTP_503' }),
    ];
    apply(rows, first + 10_000);
    expect(db.prepare('SELECT COUNT(*) n FROM collection_issue').get()?.n).toBe(2);
    applyCollectionAlerts(db,{rows:[],now:first+15*60_000,missingKeys:[],cursor:'7',coverageFor:() => 'missing'});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('만조·간조 응답에 자료 없음 | 대상 20261130 | DT_0035 |');
    expect(mails[0].text).toContain('GRID_EXTRA_HTTP_503 | 대상 20261130 | DT_0034 |');
    expect(mails[0].text).not.toMatch(/DT_0009|DT_0019|DT_0030|DT_0055/);
  });

  it('filters stored high and low tide issues and unsent digests before delivery', async () => {
    const issue = parseCollectionIssue(entry(1, {
      event:'grid_extra_collection_failed',source:'KHOA_TIDE_EXTREME',targetId:'DT_0009',
      slot:'20261130',reason:'GRID_EXTRA_EMPTY_DATA',
    }))!;
    const start = first - 2 * 60_000;
    const now = start + 15 * 60_000;
    db.prepare('INSERT INTO collection_issue VALUES (?,?,?,?)').run(start,'stored-tide',JSON.stringify(issue),1);
    const insert = db.prepare('INSERT INTO collection_mail (id,kind,payload,created) VALUES (?,?,?,?)');
    for (const [id, scopes] of [['excluded-tide',['DT_0009']],['mixed-tide',['DT_0009','DT_0035']]] as const) {
      insert.run(id,'missing',JSON.stringify({
        start,end:now,entries:[{issue:{...issue,scopes},signals:scopes.length}],part:1,parts:1,
      }),now);
    }
    applyCollectionAlerts(db,{rows:[],now,missingKeys:[],cursor:'',coverageFor:() => 'missing'});
    expect(db.prepare('SELECT COUNT(*) n FROM collection_issue').get()?.n).toBe(0);
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].text).toContain('| DT_0035 |');
    expect(mails[0].text).not.toContain('DT_0009');
  });
});


describe('grouped budget and collection digest', () => {
  const scope = '2026113014:2026113015';
  const used = [
    {provider:'APIHUB_RETRY_FORECAST',request_count:237,response_bytes:119_092_163},
    {provider:'APIHUB_RETRY_OTHER',request_count:70,response_bytes:59_926_076},
    {provider:'DATA_GO_MID_TERM',request_count:9_000,response_bytes:0},
  ];
  const budgetFor = (row: JournalEntry) => budgetDetails(row,used,row.at+4000);
  const nationalBlock = (offset: number,cycle=scope) => {
    const [issue,valid]=cycle.split(':');
    return [
      entry(offset,{event:'apihub_budget_blocked',provider:'APIHUB_RETRY_FORECAST',
        originalProvider:'NATIONAL_SHORT_FORECAST',retry:true,retryLimit:400_000_000,retryBytes:231_000_000}),
      entry(offset,{event:'national_forecast_field_failed',issue,valid,variable:'REH',
        failureReason:'BUDGET_EXHAUSTED'},'field-'+offset),
    ];
  };
  const at = '2026-11-30T11:50:00+09:00';
  const timed = (offset:number, event:LogEvent, suffix:string) => entry(offset,{
    failureReason:'TIMEOUT',...event,
  },suffix);

  it('merges grid header, provider and snapshot stages and aligns lightning midpoint with the observation window',async()=>{
    const rows=[
      timed(1,{event:'apihub_request_failed',originalProvider:'GRID_OBSERVATION_10_MINUTES',
        metric:'REH',sourceVersion:at,phase:'RESPONSE_HEADERS'},'apihub'),
      timed(1,{event:'weather_provider_request_failed',endpoint:'GRID_OBSERVATION',variable:'REH',
        targetTime:'202611301150',phase:'WAIT_HEADERS'},'provider'),
      timed(1,{event:'grid_observation_snapshot_failed',observedAt:at},'snapshot'),
      timed(6,{event:'apihub_request_failed',originalProvider:'GRID_LIGHTNING',
        sourceVersion:'202611301155'},'midpoint'),
      timed(6,{event:'grid_extra_collection_failed',source:'KMA_LIGHTNING',targetId:'ALL',
        slot:'2026-11-30T02:50:00.000Z'},'window'),
    ];
    applyCollectionAlerts(db,{rows,now:startOfDelayedDigest,missingKeys:[],cursor:'verified-gap',coverageFor:()=> 'missing'});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].subject).toContain('2건');
    expect(mails[0].text).toContain('로그 3회 통합');
    expect(mails[0].text).toContain('로그 2회 통합');
    for (const expected of ['습도 (REH)','응답 헤더 대기','apihub_request_failed','grid_observation_snapshot_failed'])
      expect(mails[0].text).toContain(expected);
  });

  it('omits a covered or unverified retry block and includes the cause for a confirmed app gap',async()=>{
    applyCollectionAlerts(db,{rows:nationalBlock(2),now:first+15*60_000,missingKeys:[],
      cursor:'first',budgetFor,coverageFor:()=> 'covered'});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    applyCollectionAlerts(db,{rows:[
      entry(1200,{event:'national_forecast_collection_completed',missingFields:2,plannedFields:946,stopped:false}),
    ],now:first+29*60_000,missingKeys:[],cursor:'second',budgetFor,
      forecastGaps:()=>[{target:scope,item:'REH'},{target:scope,item:'SKY'}]});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    applyCollectionAlerts(db,{rows:nationalBlock(1900),now:first+45*60_000,missingKeys:[],
      cursor:'third',budgetFor,coverageFor:()=> 'missing'});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].subject).toContain('1건');
    expect(mails[0].text).toContain('이전 누락 지속 · 이번 구간 재시도도 전송 차단');
    expect(mails[0].text).toContain('119,092,163바이트 / 최대 120,000,000바이트');
    expect(mails[0].text).not.toContain('APIHUB_RETRY_OTHER');
  });

  it('removes a queued blocked retry once the exact forecast is stored', async () => {
    db.exec('CREATE TABLE nationwide_forecast_fields (issue_time TEXT, valid_time TEXT, variable TEXT)');
    const now=first+15*60_000;
    applyCollectionAlerts(db,{rows:nationalBlock(2),now,missingKeys:[],cursor:'first',budgetFor,
      coverageFor:()=> 'missing'});
    expect(db.prepare("SELECT COUNT(*) n FROM collection_mail WHERE sent IS NULL").get()?.n).toBe(1);
    db.prepare('INSERT INTO nationwide_forecast_fields VALUES (?,?,?)').run(...scope.split(':'),'REH');
    applyCollectionAlerts(db,{rows:[],now:now+60_000,missingKeys:[],cursor:'first',budgetFor,
      coverageFor:createCollectionCoverageReader(db,now+60_000)});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
  });

  it('does not report AWS retry exhaustion without evidence of an app gap', async () => {
    db.exec('CREATE TABLE weather_cache (cache_key TEXT PRIMARY KEY, status TEXT, updated_at TEXT, payload TEXT)');
    const now = first+15*60_000;
    const target = 'AWS_HOURLY_OBSERVATION_202611301200';
    const failed = {event:'aws_hourly_fallback_failed',key:target,failureReason:'TIMEOUT'};
    const write = db.prepare("INSERT OR REPLACE INTO weather_cache VALUES (?,'AVAILABLE',?,?)");
    const ledger = 'AWS_FALLBACK_ATTEMPT_20261130_' + target;
    write.run(ledger,new Date(first).toISOString(),'1');
    applyCollectionAlerts(db,{rows:[entry(1,failed)],now,missingKeys:[],cursor:'1',
      updatedFor:createCollectionUpdateReader(db,now)});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    write.run(ledger,new Date(first+180_000).toISOString(),'2');
    applyCollectionAlerts(db,{rows:[entry(185,failed)],now,missingKeys:[],cursor:'185',
      updatedFor:createCollectionUpdateReader(db,now)});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
    applyCollectionAlerts(db,{rows:[],now:startOfDelayedDigest,missingKeys:[],cursor:'185',
      coverageFor:createCollectionCoverageReader(db,startOfDelayedDigest)});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(0);
  });

  it('keeps budget evidence for each blocked round in the same digest',async()=>{
    const nextScope = '2026113014:2026113016';
    applyCollectionAlerts(db,{rows:[...nationalBlock(2),...nationalBlock(80,nextScope)],
      now:first+15*60_000,missingKeys:[],cursor:'two-rounds',budgetFor,coverageFor:()=> 'missing'});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].subject).toContain('2건');
    expect(mails[0].text.match(/119,092,163바이트 \/ 최대 120,000,000바이트/g)).toHaveLength(2);
    expect(mails[0].text.match(/로그 2회 통합/g)).toHaveLength(2);
  });

  it('merges the midterm scope, anonymous region wrappers and aggregate for the same budget loss',async()=>{
    const rows: JournalEntry[]=[];
    for(const regionId of ['11B10101','11B10102']) {
      rows.push(entry(1,{event:'mid_term_source_failed',issueTime:'202611300600',regionId,
        failureReason:'BUDGET_EXHAUSTED'},'source:'+regionId));
      rows.push(entry(1,{event:'mid_term_region_collection_failed',regionId,
        failureReason:'BUDGET_EXHAUSTED'},'scope:'+regionId));
    }
    rows.push(entry(1,{event:'mid_term_supported_regions_collected',expectedIssue:'202611300600',completed:0,
      total:176},'total'));
    applyCollectionAlerts(db,{rows,now:first+15*60_000,missingKeys:[],cursor:'mid',budgetFor,coverageFor:()=> 'missing'});
    expect(await deliverCollectionAlerts(db,recipient,send)).toBe(1);
    expect(mails[0].subject).toContain('1건');
    for(const expected of ['9,000건 / 최대 9,000건','11B10101, 11B10102','미확보 176개'])
      expect(mails[0].text).toContain(expected);
  });
});
