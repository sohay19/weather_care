import { describe, expect, it } from 'vitest';
import { dueScheduledJobs } from '../src/node/schedule';
import { scheduledPublicationAttempt } from '../src/collection/sourcePublicationSchedule';
import { latestMidTermIssueTimes } from '../src/providers/weather/kmaMidTermProvider';

describe('AWS 보조 관측 일정', () => {
  it('격자 정규 수집과 별도로 매시 :06부터 3분마다 보조 관측을 점검한다', () => {
    expect(dueScheduledJobs(new Date('2026-10-02T02:40:00Z')))
      .toContain('core');
    expect(dueScheduledJobs(new Date('2026-10-02T02:40:00Z')))
      .not.toContain('observation');
    expect(dueScheduledJobs(new Date('2026-10-02T02:42:00Z')))
      .toContain('observation');
    expect(dueScheduledJobs(new Date('2026-10-02T02:42:00Z')))
      .not.toContain('core');
    expect(dueScheduledJobs(new Date('2026-10-02T02:43:00Z')))
      .not.toContain('observation');
    for (const minute of ['03','06','09']) {
      const jobs = dueScheduledJobs(new Date(`2026-10-02T02:${minute}:00Z`));
      expect(jobs.includes('observation')).toBe(minute !== '03');
    }
  });
});

describe('예보 발표 기준 재시도', () => {
  it('3시간 예보는 발표 1시간 뒤부터 다음 발표 전에 30분 간격으로 시도한다', () => {
    const attempt = (time: string) => scheduledPublicationAttempt('202611301400', new Date(`2026-11-30T${time}+09:00`), 3);
    expect(attempt('14:59:59')).toBeUndefined();
    expect(attempt('15:00:00')?.toISOString()).toBe('2026-11-30T06:00:00.000Z');
    expect(attempt('15:29:59')).toEqual(attempt('15:00:00'));
    expect(attempt('15:30:00')?.toISOString()).toBe('2026-11-30T06:30:00.000Z');
    expect(attempt('16:59:59')?.toISOString()).toBe('2026-11-30T07:30:00.000Z');
    expect(attempt('17:00:00')).toBeUndefined();
  });

  it('중기예보는 매일 18시 회차만 수집 대상으로 계산하고 자정의 10번째 재시도로 끝낸다', () => {
    const attempt = (time: string) => scheduledPublicationAttempt('202611301800', new Date(time), 24, 10);
    expect(latestMidTermIssueTimes(new Date('2026-11-30T12:00:00+09:00'), 1)).toEqual(['202611291800']);
    expect(attempt('2026-11-30T18:59:59+09:00')).toBeUndefined();
    expect(attempt('2026-11-30T19:00:00+09:00')).toBeDefined();
    expect(attempt('2026-12-01T00:00:00+09:00')?.toISOString()).toBe('2026-11-30T15:00:00.000Z');
    expect(attempt('2026-12-01T00:30:00+09:00')).toBeUndefined();
  });
});
