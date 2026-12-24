import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthError, PermissionError } from '@/server/errors';

const mocks = vi.hoisted(() => ({ requireUser: vi.fn(), getClubYearbook: vi.fn(), getPersonalRecap: vi.fn() }));
vi.mock('@/server/auth/session', () => ({ requireUser: mocks.requireUser }));
vi.mock('@/server/services/stats', () => ({
  getClubYearbook: mocks.getClubYearbook,
  getPersonalRecap: mocks.getPersonalRecap,
  getTasteComparison: vi.fn(),
}));
vi.mock('@/server/story-card', () => ({ storyCard: vi.fn() }));

import { GET as recap } from '@/app/api/cards/recap/[year]/route';
import { GET as taste } from '@/app/api/cards/taste/[otherUserId]/route';
import { GET as yearbook } from '@/app/api/cards/yearbook/[clubId]/route';

const request = new Request('http://localhost/card');
const getRecap = () => recap(request, { params: Promise.resolve({ year: '2026' }) });
const getYearbook = () => yearbook(request, { params: Promise.resolve({ clubId: 'club' }) });

describe('share card routes', () => {
  beforeEach(() => vi.resetAllMocks());

  it('answers 401 when signed out', async () => {
    mocks.requireUser.mockRejectedValue(new AuthError());
    const responses = await Promise.all([
      getRecap(),
      getYearbook(),
      taste(request, { params: Promise.resolve({ otherUserId: 'someone' }) }),
    ]);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401]);
  });

  it('answers 403 for a private club', async () => {
    mocks.requireUser.mockResolvedValue({ id: 'viewer' });
    mocks.getClubYearbook.mockRejectedValue(new PermissionError('This yearbook is private.'));
    expect((await getYearbook()).status).toBe(403);
  });

  it('does not hide unexpected faults', async () => {
    mocks.requireUser.mockResolvedValue({ id: 'viewer' });
    mocks.getPersonalRecap.mockRejectedValue(new Error('database down'));
    await expect(getRecap()).rejects.toThrow('database down');
  });
});
