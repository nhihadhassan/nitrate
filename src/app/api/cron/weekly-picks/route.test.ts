import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openDueWeeklyRounds: vi.fn(),
  dispatchScreeningReminders: vi.fn(),
  flushEmailQueue: vi.fn(),
  pruneExpiredSessions: vi.fn(),
  pruneRateLimits: vi.fn(),
  pruneCatalogue: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/env', () => ({
  env: { cronSecret: 'test-secret', isProduction: true },
}));
vi.mock('@/server/auth/session', () => ({
  pruneExpiredSessions: mocks.pruneExpiredSessions,
}));
vi.mock('@/server/email/queue', () => ({
  flushEmailQueue: mocks.flushEmailQueue,
}));
vi.mock('@/server/rate-limit', () => ({
  pruneRateLimits: mocks.pruneRateLimits,
}));
vi.mock('@/server/movies/cleanup', () => ({
  CATALOGUE_LIMITS: { budgetMs: 25_000 },
  pruneCatalogue: mocks.pruneCatalogue,
}));
vi.mock('@/server/services/clubs', () => ({
  openDueWeeklyRounds: mocks.openDueWeeklyRounds,
  dispatchScreeningReminders: mocks.dispatchScreeningReminders,
}));

import { GET } from './route';

describe('weekly picks cron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openDueWeeklyRounds.mockResolvedValue([{ clubName: 'Velvet Frame' }]);
    mocks.dispatchScreeningReminders.mockResolvedValue({ sent: 2 });
    mocks.flushEmailQueue.mockResolvedValue({ sent: 3 });
    mocks.pruneExpiredSessions.mockResolvedValue(undefined);
    mocks.pruneRateLimits.mockResolvedValue(undefined);
    mocks.pruneCatalogue.mockResolvedValue({ films: 4, people: 9, lookups: 1, finished: true });
  });

  it('rejects requests without the configured secret', async () => {
    const response = await GET(new Request('https://nitrate.test/api/cron/weekly-picks'));

    expect(response.status).toBe(401);
    expect(mocks.openDueWeeklyRounds).not.toHaveBeenCalled();
    expect(mocks.pruneExpiredSessions).not.toHaveBeenCalled();
    expect(mocks.pruneCatalogue).not.toHaveBeenCalled();
  });

  it('runs the weekly ritual and both housekeeping jobs', async () => {
    const response = await GET(
      new Request('https://nitrate.test/api/cron/weekly-picks', {
        headers: { authorization: 'Bearer test-secret' },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      openedRounds: 1,
      clubs: ['Velvet Frame'],
      reminders: { sent: 2 },
      email: { sent: 3 },
      housekeeping: true,
      catalogue: { films: 4, people: 9, lookups: 1, finished: true },
    });
    expect(mocks.flushEmailQueue).toHaveBeenCalledWith(60);
    expect(mocks.pruneExpiredSessions).toHaveBeenCalledOnce();
    expect(mocks.pruneRateLimits).toHaveBeenCalledOnce();
  });
  it('gives cleanup only the time the emails left over', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    mocks.flushEmailQueue.mockImplementation(async () => {
      now.mockReturnValue(40_000);
      return { sent: 60 };
    });

    await GET(
      new Request('https://nitrate.test/api/cron/weekly-picks', {
        headers: { authorization: 'Bearer test-secret' },
      }),
    );

    expect(mocks.pruneCatalogue).toHaveBeenCalledWith({ budgetMs: 5_000 });
    now.mockRestore();
  });

  it('still succeeds when catalogue cleanup fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.pruneCatalogue.mockRejectedValue(new Error('timeout'));

    const response = await GET(
      new Request('https://nitrate.test/api/cron/weekly-picks', {
        headers: { authorization: 'Bearer test-secret' },
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ ok: true, catalogue: null });
    log.mockRestore();
  });
});
