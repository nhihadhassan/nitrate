export type ClubScreeningRatingTotal = {
  screeningId: string;
  ratingSum: number;
  ratingCount: number;
};

/** Average only scores this viewer is allowed to see for each film. */
export function averageVisibleClubRating(
  ratings: ClubScreeningRatingTotal[],
  blindRatingsEnabled: boolean,
  revealedScreeningIds: ReadonlySet<string>,
): number | null {
  const visible = blindRatingsEnabled
    ? ratings.filter((rating) => revealedScreeningIds.has(rating.screeningId))
    : ratings;
  const ratingCount = visible.reduce((sum, rating) => sum + rating.ratingCount, 0);
  if (!ratingCount) return null;

  const ratingSum = visible.reduce((sum, rating) => sum + rating.ratingSum, 0);
  return ratingSum / ratingCount;
}
