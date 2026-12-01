import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCurrentObservationCollectionJob } from '../src/collection/weatherCollectionJob';
import { saveGridObservationSnapshot } from '../src/database/gridObservationRepository';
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
});
