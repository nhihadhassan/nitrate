import { describe, expect, it } from 'vitest';

import { averageVisibleClubRating } from './club-ratings';

describe('averageVisibleClubRating', () => {
  const ratings = [
    { screeningId: 'screening-1', ratingSum: 10, ratingCount: 1 },
    { screeningId: 'screening-2', ratingSum: 6, ratingCount: 2 },
  ];

  it('does not leak blind scores when the viewer has not revealed a screening', () => {
    expect(averageVisibleClubRating(ratings, true, new Set())).toBeNull();
  });

  it('averages only screenings the viewer has revealed, weighted by rating count', () => {
    expect(averageVisibleClubRating(ratings, true, new Set(['screening-2']))).toBe(3);
  });

  it('keeps the full group average when blind ratings are disabled', () => {
    expect(averageVisibleClubRating(ratings, false, new Set())).toBeCloseTo(16 / 3);
  });
});
