import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCurrentObservationCollectionJob, runGridObservationRetryJob } from '../src/collection/weatherCollectionJob';
import { getGridObservationSnapshot, saveGridObservationSnapshot } from '../src/database/gridObservationRepository';
import { nodeServerEnv } from '../src/node/runtime';
import { runSqliteMigrations, SqliteD1Database } from '../src/node/sqliteD1';
import { observationSnapshot } from './gridObservationFixture';
import { KmaGridObservationProvider, latestGridObservationTime } from '../src/providers/weather/kmaGridObservationProvider';
import { collectGridObservationSnapshot } from '../src/services/gridObservationCache';

const at = (clock: string) => new Date(`2026-11-30T${clock}:00+09:00`);

describe('격자 정규 수집과 AWS 대체', () => {
  let database: SqliteD1Database;

  beforeEach(() => {
    database = new SqliteD1Database(':memory:');
    runSqliteMigrations(database);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(at('11:06'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    database.close();
  });

  it('10분 실황은 두 회차 전을 요청하고 실패한 회차를 다시 호출하지 않는다', async () => {
    const run = at('11:10');
    const clock = latestGridObservationTime(run, 20);
    expect(clock.toISOString()).toBe('2026-11-30T10:50:00.000Z');
    const fetch = vi.spyOn(KmaGridObservationProvider.prototype, 'getSnapshot')
      .mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
    const input = {db: nodeServerEnv(database, {}).DB, serviceKey: 'synthetic', clock, once: true};
    await collectGridObservationSnapshot({...input, now: run});
    await collectGridObservationSnapshot({...input, now: at('11:20')});
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('유효한 격자가 없을 때만 AWS를 호출하며 3분 뒤 한 번 더 시도한다', async () => {
    const env = nodeServerEnv(database, { KMA_APIHUB_KEY: 'synthetic' });
    await saveGridObservationSnapshot(env.DB, observationSnapshot('2026-11-30T08:10:00+09:00'), at('11:06'));
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('Unavailable', { status: 503 }));
    for (const clock of ['11:06', '11:12', '11:14', '11:15', '11:18']) {
      vi.setSystemTime(at(clock));
      await runCurrentObservationCollectionJob(env, at(clock));
      const calls = clock <= '11:06' ? 0 : clock < '11:15' ? 1 : 2;
      expect(fetch).toHaveBeenCalledTimes(calls);
    }
    expect(fetch.mock.calls.every(([url]) => new URL(String(url)).pathname.endsWith('/stn_inf.php'))).toBe(true);
  });

  it('현재와 전날의 같은 회차를 2분씩 재시도하고 다음 정규 회차에서 대상을 바꾼다', async () => {
    const env = nodeServerEnv(database, { KMA_APIHUB_KEY: 'synthetic' });
    const fetch = vi.spyOn(KmaGridObservationProvider.prototype, 'getSnapshot')
      .mockRejectedValue(new DOMException('timeout', 'TimeoutError'));
    for (const minute of ['11:02', '11:02', '11:03', '11:04', '11:06', '11:08', '11:10', '11:12']) {
      const now = at(minute);
      vi.setSystemTime(now);
      await runGridObservationRetryJob(env, now);
    }
    const clocks = fetch.mock.calls.map(([clock]) => clock.toISOString()).sort();
    expect(clocks).toEqual([
      ...Array(4).fill('2026-11-29T10:40:00.000Z'), '2026-11-29T10:50:00.000Z',
      ...Array(4).fill('2026-11-30T10:40:00.000Z'), '2026-11-30T10:50:00.000Z',
    ]);
  });

  it('선택한 격자에서 빠진 변수만 다시 받고 다른 격자의 유효값을 보존한다', async () => {
    const db = nodeServerEnv(database, {}).DB;
    const observedAt = '2026-11-30T10:50:00+09:00';
    const snapshot = observationSnapshot(observedAt);
    snapshot.fields.REH!.values[0] = -99;
    await saveGridObservationSnapshot(db, snapshot, at('11:10'));
    const fetch = vi.spyOn(KmaGridObservationProvider.prototype, 'getSnapshot').mockImplementation(async (_clock, options) => {
      expect(Object.keys(options?.seed?.fields ?? {}).sort()).toEqual(['T1H', 'WSD']);
      const fresh = observationSnapshot(observedAt);
      fresh.fields.REH!.values[1] = -99;
      await options?.onField?.('REH', fresh.fields.REH!);
      return fresh;
    });
    const input = {
      db, serviceKey: 'synthetic', clock: latestGridObservationTime(at('11:10'), 20),
      requiredOnly: true, scheduledGrids: [{ nx: 1, ny: 1 }],
    };
    await collectGridObservationSnapshot({ ...input, now: at('11:12') });
    await collectGridObservationSnapshot({ ...input, now: at('11:14') });
    expect(fetch).toHaveBeenCalledOnce();
    const stored = await getGridObservationSnapshot(db, observedAt);
    expect(stored?.value.fields.REH?.values.slice(0, 2)).toEqual([60, 60]);
  });
});
