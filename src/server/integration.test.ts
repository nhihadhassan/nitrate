import { randomUUID } from 'node:crypto';

import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { db } from '@/server/db';
import {
  blocks,
  clubDiscussionPosts,
  clubs,
  credits,
  discussionMentions,
  diaryEntries,
  follows,
  emailDeliveries,
  importBatches,
  importRows,
  listActivity,
  moderationActions,
  movies,
  nominations,
  ownershipCopies,
  notifications,
  people,
  personFollows,
  profilePins,
  providerCache,
  recommendationFeedback,
  shareSnapshots,
  screenings,
  selectionRounds,
  userMovieState,
  users,
  tasteCircleMembers,
  type Club,
  type Movie,
  type User,
} from '@/server/db/schema';
import {
  addToQueue,
  cancelRound,
  castVote,
  closeVoting,
  closePicks,
  completeScreening,
  setClubMemberPermissions,
  confirmScreeningPollOption,
  createScreeningPoll,
  confirmAttendance,
  createClub,
  getClubIntelligence,
  getActiveRound,
  getClubActivity,
  getClubQueue,
  getClubSummaries,
  getClubPermissions,
  getClubRatings,
  getDiscussion,
  getMembership,
  getRoundNominations,
  getScreeningPoll,
  joinClubByCode,
  nominate,
  withdrawNomination,
  openVoting,
  postDiscussion,
  replaceNomination,
  respondToScreeningPoll,
  removeMember,
  requireMembership,
  scheduleScreening,
  setMemberRole,
  setRsvp,
  spinWheel,
  startRound,
  submitClubRating,
  viewerHasSeenScreeningFilm,
} from '@/server/services/clubs';
import { flushEmailQueue } from '@/server/email/queue';
import {
  ensureMoviesFromSummaries,
  isUnsavedMovie,
  previewMovie,
  resolveMovie,
} from '@/server/movies/catalog';
import { pruneCatalogue } from '@/server/movies/cleanup';
import { matchBatch, runImport } from '@/server/import/letterboxd';
import { wheelWinnerEmail } from '@/server/email/templates';
import { consumeRateLimit } from '@/server/rate-limit';
import { getHomeFeed } from '@/server/services/feed';
import { logFilm, updateDiaryEntry, updateFilmState } from '@/server/services/films';
import { addOwnershipCopy, getOwnershipForMovie, removeOwnershipCopy } from '@/server/services/ownership';
import { getDiary, getProfileStats } from '@/server/services/profile';
import { getPersonalRecap } from '@/server/services/stats';
import { search } from '@/server/services/search';
import { createPersonalRecapShare, getPublicShareSnapshot, revokeShareSnapshot } from '@/server/services/shares';
import {
  getActiveRecommendationFeedback,
  getMovieRecommendationContext,
  getTonightRecommendations,
  restoreRecommendationFeedback,
  setRecommendationFeedback,
  setTasteCircleMember,
} from '@/server/services/discovery';
import {
  addListItem,
  cloneList,
  createList,
  getListDetail,
  inviteListCollaborator,
  removeListCollaborator,
  reorderList,
  respondToListInvitation,
  toggleSavedList,
  updateList,
  updateListItemNote,
} from '@/server/services/lists';
import { setNetworkFlagMode } from '@/server/services/network';
import { decideClubJoinRequest, requestPublicClubJoin } from '@/server/services/network-clubs';
import { getProfilePins, setProfilePin } from '@/server/services/profile-pins';

/**
 * End-to-end checks against the real database.
 *
 * These cover the things unit tests cannot: multi-table transactions, unique
 * constraints, the club state machine as the server actually enforces it, and —
 * most importantly — that privacy filtering happens in SQL rather than in the UI.
 * Everything is namespaced and torn down at the end.
 */

// Gated on TEST_DATABASE_URL, not DATABASE_URL — see test/setup-db.ts. Without
// it, this whole suite is skipped rather than falling back to whatever
// DATABASE_URL happens to be set to.
const RUN = Boolean(process.env.TEST_DATABASE_URL);
const suite = RUN ? describe : describe.skip;

const tag = randomUUID().slice(0, 8);
const created: { userIds: string[]; movieIds: string[]; clubIds: string[] } = {
  userIds: [],
  movieIds: [],
  clubIds: [],
};

async function makeUser(name: string): Promise<User> {
  const [user] = await db
    .insert(users)
    .values({
      email: `${name}-${tag}@nitrate.test`,
      username: `${name}_${tag}`,
      displayName: name,
      passwordHash: 'test',
    })
    .returning();
  created.userIds.push(user.id);
  return user;
}

async function makeMovie(title: string, year: number): Promise<Movie> {
  const [movie] = await db
    .insert(movies)
    .values({
      provider: 'test',
      providerId: `${title}-${tag}`,
      slug: `${title.toLowerCase().replace(/\W+/g, '-')}-${tag}`,
      title,
      year,
      runtime: 100,
    })
    .returning();
  created.movieIds.push(movie.id);
  return movie;
}

suite('nitrate integration', () => {
  let alex: User;
  let maya: User;
  let noor: User;
  let heat: Movie;
  let stalker: Movie;
  let club: Club;

  beforeAll(async () => {
    [alex, maya, noor] = await Promise.all([makeUser('alex'), makeUser('maya'), makeUser('noor')]);
    [heat, stalker] = await Promise.all([makeMovie('Heat', 1995), makeMovie('Stalker', 1979)]);
  }, 60_000);

  afterAll(async () => {
    for (const id of created.clubIds) await db.delete(clubs).where(eq(clubs.id, id));
    // The audit log restricts deleting its actors on purpose; the app only ever
    // soft-deletes accounts, so clear this run's entries before its users.
    for (const id of created.userIds) {
      await db.delete(moderationActions).where(eq(moderationActions.actorUserId, id));
    }
    for (const id of created.userIds) await db.delete(users).where(eq(users.id, id));
    for (const id of created.movieIds) await db.delete(movies).where(eq(movies.id, id));
  }, 60_000);

  /* ---------------------------------------------------------------------- */
  /* Personal tracking                                                      */
  /* ---------------------------------------------------------------------- */

  it('logging a film updates diary, state and film aggregates together', async () => {
    await updateFilmState(alex.id, heat.id, { inWatchlist: true });

    const result = await logFilm({
      userId: alex.id,
      movieId: heat.id,
      watchedDate: '2024-03-01',
      rating: 8,
      liked: true,
      reviewText: 'Still the best shootout ever filmed.',
      containsSpoilers: false,
      visibility: 'public',
      tags: ['crime', 'rewatchable'],
    });

    expect(result.created).toBe(true);
    // Logging clears the watchlist and reports it, so the UI can offer an undo.
    expect(result.removedFromWatchlist).toBe(true);

    const [state] = await db
      .select()
      .from(userMovieState)
      .where(and(eq(userMovieState.userId, alex.id), eq(userMovieState.movieId, heat.id)));

    expect(state.watched).toBe(true);
    expect(state.rating).toBe(8);
    expect(state.liked).toBe(true);
    expect(state.inWatchlist).toBe(false);
    expect(state.logCount).toBe(1);

    const [film] = await db.select().from(movies).where(eq(movies.id, heat.id));
    expect(film.ratingCount).toBe(1);
    expect(film.ratingSum).toBe(8);
    expect(film.watchCount).toBe(1);
    expect(film.likeCount).toBe(1);
    expect(film.ratingHistogram['8']).toBe(1);
  });

  it('stores private multi-copy ownership and optional viewing context', async () => {
    const first = await addOwnershipCopy(alex.id, stalker.id, { format: '4k_uhd', edition: 'Synthetic edition' });
    await addOwnershipCopy(alex.id, stalker.id, { format: 'digital', notes: 'Offline fixture' });
    const copies = await getOwnershipForMovie(alex.id, stalker.id);
    expect(copies.map((copy) => copy.format)).toEqual(['4k_uhd', 'digital']);

    const logged = await logFilm({ userId: alex.id, movieId: stalker.id, watchedDate: '2024-04-01', rating: 9, liked: true, reviewText: null, containsSpoilers: false, visibility: 'private', tags: [], viewingContext: 'cinema' });
    expect(logged.entry.viewingContext).toBe('cinema');
    await removeOwnershipCopy(alex.id, first.id);
    expect((await getOwnershipForMovie(alex.id, stalker.id)).map((copy) => copy.format)).toEqual(['digital']);
    await db.delete(ownershipCopies).where(eq(ownershipCopies.userId, alex.id));
  });

  it('keeps historical ratings when a rewatch is rated differently', async () => {
    await logFilm({
      userId: alex.id,
      movieId: heat.id,
      watchedDate: '2025-06-14',
      rating: 10,
      liked: true,
      reviewText: null,
      containsSpoilers: false,
      visibility: 'public',
      tags: [],
    });

    const entries = await db
      .select()
      .from(diaryEntries)
      .where(and(eq(diaryEntries.userId, alex.id), eq(diaryEntries.movieId, heat.id)))
      .orderBy(diaryEntries.watchedDate);

    expect(entries).toHaveLength(2);
    // The old entry keeps the old opinion; only current state moves.
    expect(entries[0].rating).toBe(8);
    expect(entries[1].rating).toBe(10);
    expect(entries[1].isRewatch).toBe(true);

    const [state] = await db
      .select()
      .from(userMovieState)
      .where(and(eq(userMovieState.userId, alex.id), eq(userMovieState.movieId, heat.id)));
    expect(state.rating).toBe(10);
    expect(state.logCount).toBe(2);

    // One vote per person, not per viewing.
    const [film] = await db.select().from(movies).where(eq(movies.id, heat.id));
    expect(film.ratingCount).toBe(1);
    expect(film.ratingSum).toBe(10);
  });

  it('computes profile statistics from real data', async () => {
    const stats = await getProfileStats(alex.id);
    // Heat twice (now a 10) and Stalker once (a 9).
    expect(stats.filmCount).toBe(2);
    expect(stats.diaryCount).toBe(3);
    expect(stats.rewatchCount).toBe(1);
    expect(stats.averageRating).toBe(9.5);
  });

  it('stores only a hashed recap token and revokes the public snapshot', async () => {
    const createdShare = await createPersonalRecapShare(alex.id, 2025);
    const [stored] = await db
      .select({ tokenHash: shareSnapshots.tokenHash })
      .from(shareSnapshots)
      .where(eq(shareSnapshots.id, createdShare.id));
    expect(stored.tokenHash).toHaveLength(32);
    expect(stored.tokenHash.equals(Buffer.from(createdShare.token, 'base64url'))).toBe(false);

    const snapshot = await getPublicShareSnapshot(createdShare.token);
    expect(snapshot.kind).toBe('personal_recap');
    await revokeShareSnapshot(createdShare.id, alex.id);
    await expect(getPublicShareSnapshot(createdShare.token)).rejects.toThrow(/unavailable/i);
  });

  /* ---------------------------------------------------------------------- */
  /* Privacy                                                                */
  /* ---------------------------------------------------------------------- */

  it('walks one stable Tonight pool without repeating films', async () => {
    const viewer = await makeUser('tonight');
    const pool = await Promise.all(Array.from({ length: 10 }, (_, index) => makeMovie(`Tonight ${index}`, 2000 + index)));
    for (const movie of pool) await updateFilmState(viewer.id, movie.id, { inWatchlist: true });

    const hands = await Promise.all([0, 3, 6, 9].map((offset) => getTonightRecommendations(viewer.id, 'CA', {
      offset,
      sessionDate: '2026-09-02',
    })));
    expect(hands.map((hand) => hand.items.length)).toEqual([3, 3, 3, 1]);
    expect(new Set(hands.flatMap((hand) => hand.items.map((item) => item.movie.id))).size).toBe(10);
    expect(hands[0].totalEligible).toBe(10);
    expect(hands[3].hasMore).toBe(false);

    const refreshed = await getTonightRecommendations(viewer.id, 'CA', { offset: 3, sessionDate: '2026-09-02' });
    expect(refreshed.items.map((item) => item.movie.id)).toEqual(hands[1].items.map((item) => item.movie.id));

    await db.update(movies).set({ runtime: 160 }).where(eq(movies.id, pool[0].id));
    const shorter = await getTonightRecommendations(viewer.id, 'CA', {
      maxRuntimeMinutes: 120,
      sessionDate: '2026-09-02',
    });
    expect(shorter.totalEligible).toBe(9);
    expect(shorter.items.some((item) => item.movie.id === pool[0].id)).toBe(false);
  }, 60_000);

  it('never leaks a private diary entry to another viewer', async () => {
    await logFilm({
      userId: alex.id,
      movieId: stalker.id,
      watchedDate: '2025-01-02',
      rating: 9,
      liked: false,
      reviewText: 'Kept this one to myself.',
      containsSpoilers: false,
      visibility: 'private',
      tags: [],
    });

    const own = await getDiary(alex.id, { id: alex.id, role: 'member' });
    const stranger = await getDiary(alex.id, { id: maya.id, role: 'member' });
    const anonymous = await getDiary(alex.id, null);

    expect(own.some((row) => row.movie.id === stalker.id)).toBe(true);
    expect(stranger.some((row) => row.movie.id === stalker.id)).toBe(false);
    expect(anonymous.some((row) => row.movie.id === stalker.id)).toBe(false);
  });

  it('shows followers-only entries to followers and nobody else', async () => {
    await db.insert(follows).values({ followerId: maya.id, followingId: alex.id });
    await logFilm({
      userId: alex.id,
      movieId: stalker.id,
      watchedDate: '2025-02-02',
      rating: 9,
      liked: false,
      reviewText: 'For the followers.',
      containsSpoilers: false,
      visibility: 'followers',
      tags: [],
    });

    const follower = await getDiary(alex.id, { id: maya.id, role: 'member' });
    const nonFollower = await getDiary(alex.id, { id: noor.id, role: 'member' });

    expect(follower.some((row) => row.entry.visibility === 'followers')).toBe(true);
    expect(nonFollower.some((row) => row.entry.visibility === 'followers')).toBe(false);
  });

  it('hides blocked users from the feed in both directions', async () => {
    const before = await getHomeFeed({ id: maya.id, role: 'member' }, { scope: 'following' });
    expect(before.some((item) => item.actor.id === alex.id)).toBe(true);

    await db.insert(blocks).values({ blockerId: alex.id, blockedId: maya.id });

    const after = await getHomeFeed({ id: maya.id, role: 'member' }, { scope: 'following' });
    expect(after.some((item) => item.actor.id === alex.id)).toBe(false);

    await db
      .delete(blocks)
      .where(and(eq(blocks.blockerId, alex.id), eq(blocks.blockedId, maya.id)));
  });

  it('keeps private profiles out of search for strangers', async () => {
    await db.update(users).set({ profileVisibility: 'private' }).where(eq(users.id, noor.id));

    const asStranger = await search(`noor_${tag}`, { id: maya.id, role: 'member' });
    expect(asStranger.users.some((u) => u.id === noor.id)).toBe(false);

    const asSelf = await search(`noor_${tag}`, { id: noor.id, role: 'member' });
    expect(asSelf.users.some((u) => u.id === noor.id)).toBe(true);

    await db.update(users).set({ profileVisibility: 'public' }).where(eq(users.id, noor.id));
  }, 30_000);

  /* ---------------------------------------------------------------------- */
  /* Clubs                                                                  */
  /* ---------------------------------------------------------------------- */

  it('runs a full club cycle from nomination to permanent history', async () => {
    club = await createClub({
      ownerId: alex.id,
      name: `Test Club ${tag}`,
      description: 'Integration club',
      visibility: 'private',
      interests: ['Horror'],
      imageAssetId: null,
    });
    created.clubIds.push(club.id);

    // Join by the club's standing invite code, twice — the second is a no-op.
    await joinClubByCode(club.inviteCode, maya.id);
    const second = await joinClubByCode(club.inviteCode, maya.id);
    expect(second.alreadyMember).toBe(true);

    await joinClubByCode(club.inviteCode, noor.id);

    const [row] = await db.select().from(clubs).where(eq(clubs.id, club.id));
    expect(row.memberCount).toBe(3);

    // Queue carries group context.
    await addToQueue(club.id, maya.id, stalker.id, 'Long but worth it');
    await updateFilmState(noor.id, stalker.id, { inWatchlist: true });
    const queue = await getClubQueue(club.id);
    expect(queue).toHaveLength(1);
    expect(queue[0].onWatchlistCount).toBe(1);
    expect(queue[0].watchedByCount).toBe(1); // alex logged Stalker earlier

    // Nomination round. Carries a theme end to end — purely additive, so a
    // round started without one (every other call in this file) still works.
    const round = await startRound({
      clubId: club.id,
      userId: alex.id,
      title: 'Round one',
      nominationLimitPerMember: 1,
      nominationsCloseAt: null,
      votingCloseAt: null,
      theme: {
        themeId: 'spooky-season',
        themeName: '🎃 Spooky Season',
        themeDescription: 'Horror, thrillers, and creepy classics.',
        themeType: 'seasonal',
        themeCriteria: { genreIds: [27, 53, 9648] },
      },
    });
    expect(round.status).toBe('nominations_open');
    expect(round.themeId).toBe('spooky-season');
    expect(round.themeName).toBe('🎃 Spooky Season');
    expect(round.themeCriteria).toEqual({ genreIds: [27, 53, 9648] });

    await nominate({ roundId: round.id, userId: alex.id, movieId: heat.id, pitch: 'Obviously' });
    await nominate({ roundId: round.id, userId: maya.id, movieId: stalker.id, pitch: 'Slow burn' });

    // A member cannot exceed their nomination allowance.
    const third = await makeMovie('Alien', 1979);
    await expect(
      nominate({ roundId: round.id, userId: alex.id, movieId: third.id, pitch: null }),
    ).rejects.toThrow(/picks/i);

    // Duplicate picks are rejected with an explanation.
    await expect(
      nominate({ roundId: round.id, userId: noor.id, movieId: heat.id, pitch: null }),
    ).rejects.toThrow(/already picked/i);
    // Every active member needs a pick before this open-ended round can move on.
    await nominate({ roundId: round.id, userId: noor.id, movieId: third.id, pitch: null });

    // Voting cannot be skipped: no votes before it opens.
    const nominationsBefore = await getRoundNominations(round.id, alex.id);
    expect(nominationsBefore.totalsVisible).toBe(false);
    expect(nominationsBefore.nominations).toHaveLength(1);
    expect(nominationsBefore.nominations[0].movie.id).toBe(heat.id);
    expect(nominationsBefore.memberPickCounts[maya.id]).toBe(1);
    await expect(
      castVote(round.id, alex.id, nominationsBefore.nominations[0].id),
    ).rejects.toThrow(/not open/i);

    await openVoting(round.id, alex.id);

    const summariesDuringVoting = await getClubSummaries(alex.id);
    const activeSummary = summariesDuringVoting.find((summary) => summary.club.id === club.id);
    expect(activeSummary?.role).toBe('owner');
    expect(activeSummary?.members).toHaveLength(3);
    expect(activeSummary?.attention?.kind).toBe('vote');
    expect(activeSummary?.stateLabel).toBe('Time to vote');

    const nominationsOpen = await getRoundNominations(round.id, alex.id);
    const heatNomination = nominationsOpen.nominations.find((n) => n.movie.id === heat.id)!;
    const stalkerNomination = nominationsOpen.nominations.find((n) => n.movie.id === stalker.id)!;

    // Totals are hidden while voting is open — the client is never sent them.
    expect(nominationsOpen.totalsVisible).toBe(false);
    expect(heatNomination.voteCount).toBe(0);

    await castVote(round.id, alex.id, heatNomination.id);
    await castVote(round.id, maya.id, heatNomination.id);
    await castVote(round.id, noor.id, stalkerNomination.id);
    // Changing your mind moves the vote rather than adding one.
    await castVote(round.id, noor.id, heatNomination.id);
    await castVote(round.id, noor.id, stalkerNomination.id);

    const result = await closeVoting(round.id, alex.id);
    expect(result.winner?.movie.id).toBe(heat.id);
    expect(result.winner?.voteCount).toBe(2);

    const revealed = await getRoundNominations(round.id, alex.id);
    expect(revealed.totalsVisible).toBe(true);
    expect(revealed.nominations[0].voteCount).toBe(2);

    // Ask for availability, let members revise answers, then atomically turn
    // the chosen option into the one screening for this round.
    const firstTime = new Date(Date.now() + 86_400_000);
    const secondTime = new Date(Date.now() + 2 * 86_400_000);
    const pollId = await createScreeningPoll({
      clubId: club.id,
      roundId: round.id,
      userId: alex.id,
      startsAt: [firstTime, secondTime],
    });
    const emptyPoll = await getScreeningPoll(round.id, maya.id);
    expect(emptyPoll?.options).toHaveLength(2);
    await respondToScreeningPoll({ pollId, optionId: emptyPoll!.options[0].id, userId: maya.id, availability: 'maybe' });
    await respondToScreeningPoll({ pollId, optionId: emptyPoll!.options[0].id, userId: maya.id, availability: 'yes' });
    await respondToScreeningPoll({ pollId, optionId: emptyPoll!.options[1].id, userId: noor.id, availability: 'no' });
    const answeredPoll = await getScreeningPoll(round.id, maya.id);
    expect(answeredPoll?.options[0].yes).toBe(1);
    expect(answeredPoll?.options[0].viewerResponse).toBe('yes');

    const screening = await confirmScreeningPollOption({
      pollId,
      optionId: emptyPoll!.options[0].id,
      userId: alex.id,
    });
    expect(screening.scheduledAt.toISOString()).toBe(firstTime.toISOString());
    await expect(
      confirmScreeningPollOption({ pollId, optionId: emptyPoll!.options[1].id, userId: alex.id }),
    ).rejects.toThrow(/closed/i);

    await setRsvp(screening.id, maya.id, 'going');
    await setRsvp(screening.id, noor.id, 'cant');

    // A member cannot complete a screening; only admins can.
    await expect(completeScreening(screening.id, maya.id)).rejects.toThrow(/admin/i);

    await completeScreening(screening.id, alex.id);

    const [clubAfter] = await db.select().from(clubs).where(eq(clubs.id, club.id));
    expect(clubAfter.screeningCount).toBe(1);

    // Blind ratings: nothing is revealed until the viewer commits.
    await submitClubRating(screening.id, alex.id, 9);
    const beforeMayaRates = await getClubRatings(screening.id, maya.id);
    expect(beforeMayaRates.revealed).toBe(false);
    expect(beforeMayaRates.average).toBeNull();
    expect(beforeMayaRates.spread).toHaveLength(0);
    expect(beforeMayaRates.count).toBe(1);

    await submitClubRating(screening.id, maya.id, 7);
    const afterMayaRates = await getClubRatings(screening.id, maya.id);
    expect(afterMayaRates.revealed).toBe(true);
    expect(afterMayaRates.average).toBe(8);
    expect(afterMayaRates.spread).toHaveLength(2);

    // The final score is a club moment, but only after everyone has rated.
    await submitClubRating(screening.id, noor.id, 8);
    const activity = await getClubActivity(club.id, 20);
    const finalRating = activity.find((item) => item.type === 'club_ratings_revealed');
    expect(finalRating?.finalAverage).toBe(8);

    // Discussion, with the spoiler gate keyed off having seen the film.
    await confirmAttendance(screening.id, maya.id, true);
    expect(await viewerHasSeenScreeningFilm(screening, maya.id)).toBe(true);
    expect(await viewerHasSeenScreeningFilm(screening, noor.id)).toBe(false);

    await postDiscussion({
      clubId: club.id,
      screeningId: screening.id,
      parentId: null,
      userId: maya.id,
      body: 'The diner scene still holds.',
      containsSpoilers: false,
    });

    const [{ value: posts }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(diaryEntries)
      .where(eq(diaryEntries.userId, alex.id));
    expect(posts).toBeGreaterThan(0);
  }, 120_000);

  it('counts club nights in a recap by the year the screening was completed', async () => {
    const [screening] = await db.select().from(screenings).where(eq(screenings.clubId, club.id));
    const contribution = async (userId: string, year: number) =>
      (await getPersonalRecap(userId, year)).clubContribution;
    const thisYear = screening.completedAt!.getFullYear();

    // Maya attended, picked and rated; Noor picked and rated but was not there.
    expect(await contribution(maya.id, thisYear)).toEqual({ screenings: 1, picks: 1, ratings: 1 });
    expect(await contribution(noor.id, thisYear)).toEqual({ screenings: 0, picks: 1, ratings: 1 });

    // Confirming attendance later must not move the night into another year.
    await db
      .update(screenings)
      .set({ completedAt: new Date('2020-06-15T12:00:00Z') })
      .where(eq(screenings.id, screening.id));
    try {
      expect(await contribution(maya.id, 2020)).toEqual({ screenings: 1, picks: 0, ratings: 0 });
      expect(await contribution(maya.id, thisYear)).toEqual({ screenings: 0, picks: 1, ratings: 1 });
    } finally {
      await db
        .update(screenings)
        .set({ completedAt: screening.completedAt })
        .where(eq(screenings.id, screening.id));
    }
  }, 30_000);

  it('refuses club actions from non-members', async () => {
    const outsider = await makeUser('outsider');
    await expect(requireMembership(club.id, outsider.id)).rejects.toThrow(/not a member/i);
    await expect(addToQueue(club.id, outsider.id, heat.id, null)).rejects.toThrow(/not a member/i);
  }, 30_000);

  it('will not open a second round while one is live', async () => {
    await startRound({
      clubId: club.id,
      userId: alex.id,
      title: 'Round two',
      nominationLimitPerMember: 2,
      nominationsCloseAt: null,
      votingCloseAt: null,
    });

    await expect(
      startRound({
        clubId: club.id,
        userId: alex.id,
        title: 'Round three',
        nominationLimitPerMember: 1,
        nominationsCloseAt: null,
        votingCloseAt: null,
      }),
    ).rejects.toThrow(/already has a round/i);
  }, 30_000);

  it('produces explainable club suggestions', async () => {
    const intelligence = await getClubIntelligence(club.id);
    // Stalker is on noor's watchlist and in the queue.
    expect(
      intelligence.fromTheQueue.some((s) => s.movie.id === stalker.id),
    ).toBe(true);
    const suggested = intelligence.shortlist.find((s) => s.movie.id === stalker.id);
    expect(suggested).toBeDefined();
    expect(suggested?.reasons).toContainEqual({ kind: 'club_interest', count: 1 });
  }, 30_000);

  it('does not suggest a film that is already picked in the current round', async () => {
    const round = await getActiveRound(club.id);
    expect(round).not.toBeNull();
    await nominate({ roundId: round!.id, userId: noor.id, movieId: stalker.id, pitch: null });

    const intelligence = await getClubIntelligence(club.id);
    expect(intelligence.shortlist.some((suggestion) => suggestion.movie.id === stalker.id)).toBe(false);
  }, 30_000);

  // Regression: `nominations_round_movie_key` used to be a plain unique index
  // on (round_id, movie_id), so a withdrawn pick kept its film reserved for the
  // rest of the round. `insertPick` only looks for a *live* duplicate, so the
  // friendly check passed and the insert then died with a raw PostgresError.
  // Migration 0013 made the index partial on `withdrawn_at is null`.
  it('frees a film for re-picking once its pick is withdrawn', async () => {
    const rePickClub = await createClub({
      ownerId: alex.id,
      name: `Re-pick Club ${tag}`,
      description: null,
      visibility: 'private',
      interests: [],
      imageAssetId: null,
    });
    created.clubIds.push(rePickClub.id);
    await joinClubByCode(rePickClub.inviteCode, maya.id);

    const round = await startRound({
      clubId: rePickClub.id,
      userId: alex.id,
      title: 'Re-pick test',
      mode: 'wheel',
      nominationLimitPerMember: 2,
      nominationsCloseAt: null,
      votingCloseAt: null,
    });
    const film = await makeMovie('Re-pick Subject', 2003);

    await nominate({ roundId: round.id, userId: alex.id, movieId: film.id, pitch: null });
    const [first] = await db
      .select()
      .from(nominations)
      .where(and(eq(nominations.roundId, round.id), eq(nominations.movieId, film.id)));

    // While it is live, a duplicate is refused by the service, in words.
    await expect(
      nominate({ roundId: round.id, userId: maya.id, movieId: film.id, pitch: null }),
    ).rejects.toThrow(/already picked that movie/i);

    await withdrawNomination(first.id, alex.id);

    // Now anyone may choose it again — including a different member.
    await expect(
      nominate({ roundId: round.id, userId: maya.id, movieId: film.id, pitch: null }),
    ).resolves.toBeUndefined();

    const rows = await db
      .select()
      .from(nominations)
      .where(and(eq(nominations.roundId, round.id), eq(nominations.movieId, film.id)));
    // The withdrawn row is still on record; nothing was deleted to make room.
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.withdrawnAt === null)).toHaveLength(1);
  }, 30_000);

  it('lets only a wheel manager continue an incomplete round once its deadline passes', async () => {
    const deadlineClub = await createClub({
      ownerId: alex.id,
      name: `Deadline Club ${tag}`,
      description: null,
      visibility: 'private',
      interests: [],
      imageAssetId: null,
    });
    created.clubIds.push(deadlineClub.id);
    await joinClubByCode(deadlineClub.inviteCode, maya.id);
    await joinClubByCode(deadlineClub.inviteCode, noor.id);
    const round = await startRound({
      clubId: deadlineClub.id,
      userId: alex.id,
      title: 'Deadline test',
      mode: 'wheel',
      nominationLimitPerMember: 1,
      nominationsCloseAt: new Date(Date.now() + 60_000),
      votingCloseAt: null,
    });
    const first = await makeMovie('Deadline First', 2001);
    const second = await makeMovie('Deadline Second', 2002);
    await nominate({ roundId: round.id, userId: alex.id, movieId: first.id, pitch: null });
    await nominate({ roundId: round.id, userId: maya.id, movieId: second.id, pitch: null });
    // Noor has not picked and there is still time, so not even the owner may spin.
    await expect(spinWheel(round.id, alex.id)).rejects.toThrow(/wait for every member/i);
    await expect(closePicks(round.id, maya.id)).rejects.toThrow(/do not have permission/i);
    expect((await closePicks(round.id, alex.id)).picksClosedAt).not.toBeNull();

    // Undo the early close, so that only the expired deadline is left.
    await db
      .update(selectionRounds)
      .set({ picksClosedAt: null, nominationsCloseAt: new Date(Date.now() - 1_000) })
      .where(eq(selectionRounds.id, round.id));

    await expect(spinWheel(round.id, maya.id)).rejects.toThrow(/do not have permission/i);
    const resolved = await spinWheel(round.id, alex.id);
    expect(resolved.winner).not.toBeNull();
  }, 30_000);

  /* ---------------------------------------------------------------------- */
  /* Weekly wheel picks                                                     */
  /* ---------------------------------------------------------------------- */

  it('spins a wheel round exactly once and emails the club', async () => {
    const wheelClub = await createClub({
      ownerId: alex.id,
      name: `Wheel Club ${tag}`,
      description: null,
      visibility: 'private',
      interests: [],
      imageAssetId: null,
    });
    created.clubIds.push(wheelClub.id);
    await joinClubByCode(wheelClub.inviteCode, maya.id);

    // A voting round must not be spinnable, even though the underlying state
    // transition is structurally legal — the mode is what guards it.
    const voteRound = await startRound({
      clubId: wheelClub.id,
      userId: alex.id,
      title: 'Vote round',
      mode: 'vote',
      nominationLimitPerMember: 1,
      nominationsCloseAt: null,
      votingCloseAt: null,
    });
    await expect(spinWheel(voteRound.id, alex.id)).rejects.toThrow(/voting, not the wheel/i);
    await cancelRound(voteRound.id, alex.id);

    const round = await startRound({
      clubId: wheelClub.id,
      userId: alex.id,
      title: 'This week',
      mode: 'wheel',
      nominationLimitPerMember: 1,
      nominationsCloseAt: null,
      votingCloseAt: null,
    });

    // And the mirror: a wheel round must not accept the voting path.
    await expect(openVoting(round.id, alex.id)).rejects.toThrow();

    const alien = await makeMovie('Alien Wheel', 1979);
    await nominate({ roundId: round.id, userId: alex.id, movieId: alien.id, pitch: null });

    // Changing a pick is one transaction: the old pick disappears only when
    // the replacement is valid and safely inserted.
    const blade = await makeMovie('Blade Wheel', 1998);
    const beforeChange = await getRoundNominations(round.id, alex.id);
    await replaceNomination({
      nominationId: beforeChange.nominations[0].id,
      roundId: round.id,
      userId: alex.id,
      movieId: blade.id,
      pitch: 'Vampire night',
    });
    const afterChange = await getRoundNominations(round.id, alex.id);
    expect(afterChange.nominations.map((pick) => pick.movie.id)).toEqual([blade.id]);

    // One submission is not a wheel.
    await expect(spinWheel(round.id, alex.id)).rejects.toThrow(/at least two/i);

    const thing = await makeMovie('The Thing Wheel', 1982);
    await nominate({ roundId: round.id, userId: maya.id, movieId: thing.id, pitch: 'Trust no one' });

    await expect(
      replaceNomination({
        nominationId: afterChange.nominations[0].id,
        roundId: round.id,
        userId: alex.id,
        movieId: thing.id,
        pitch: null,
      }),
    ).rejects.toThrow(/already picked/i);
    const afterFailedChange = await getRoundNominations(round.id, alex.id);
    expect(afterFailedChange.nominations.some((pick) => pick.movie.id === blade.id)).toBe(true);

    // Spinning is a granted permission, not something every member can do.
    await expect(spinWheel(round.id, maya.id)).rejects.toThrow(/do not have permission/i);
    await setClubMemberPermissions(wheelClub.id, alex.id, maya.id, ['start_wheel']);
    const first = await spinWheel(round.id, maya.id);
    expect(first.alreadySpun).toBe(false);
    expect(first.winner).not.toBeNull();
    expect([blade.id, thing.id]).toContain(first.winner!.movie.id);
    expect(first.order).toHaveLength(2);
    expect(first.winnerIndex).toBeGreaterThanOrEqual(0);
    // The winner must be the segment the client will animate to.
    expect(first.order[first.winnerIndex].nominationId).toBe(first.winner!.nominationId);

    // Spinning again must replay, never re-roll — by either manager, from any tab.
    const second = await spinWheel(round.id, alex.id);
    expect(second.alreadySpun).toBe(true);
    expect(second.winner!.movie.id).toBe(first.winner!.movie.id);
    expect(second.seed).toBe(first.seed);

    const [after] = await db
      .select()
      .from(selectionRounds)
      .where(eq(selectionRounds.id, round.id));
    expect(after.status).toBe('winner_selected');
    expect(after.spunAt).not.toBeNull();

    // Both members were queued exactly one winner email, despite two spins.
    const mail = await db
      .select()
      .from(emailDeliveries)
      .where(eq(emailDeliveries.template, 'wheel_winner'));
    const forThisRound = mail.filter((m) => m.dedupeKey?.startsWith(`wheel:${round.id}`));
    expect(forThisRound).toHaveLength(2);
    expect(new Set(forThisRound.map((m) => m.toEmail)).size).toBe(2);
    expect(forThisRound.every((m) => m.status === 'queued')).toBe(true);
    expect(forThisRound[0].payload).toMatchObject({ contenderCount: 2 });
  }, 60_000);

  it('delivers queued mail through the transport and marks it sent', async () => {
    // test/setup-db.ts drops RESEND_API_KEY, so this exercises the console transport —
    // the queue, claim and status transitions are the same either way.
    const before = await db
      .select()
      .from(emailDeliveries)
      .where(eq(emailDeliveries.status, 'queued'));
    expect(before.length).toBeGreaterThan(0);

    const result = await flushEmailQueue(50);
    expect(result.sent).toBeGreaterThan(0);
    expect(result.failed).toBe(0);

    const stillQueued = await db
      .select()
      .from(emailDeliveries)
      .where(and(eq(emailDeliveries.status, 'queued'), eq(emailDeliveries.attempts, 0)));
    expect(stillQueued).toHaveLength(0);
  }, 60_000);

  it('announces a finished wheel by email without spoiling the winner', () => {
    const email = wheelWinnerEmail({
      clubName: 'Thursday Night Pictures',
      clubSlug: 'thursday-night-pictures',
      movieTitle: 'The Thing',
      movieYear: 1982,
      movieSlug: 'the-thing-1982',
      runtime: '1h 49m',
      nominatedBy: 'Maya',
      contenderCount: 4,
      recipientName: 'Alex',
    });

    expect(email.subject).toContain('Thursday Night Pictures');
    // Plain text must stand on its own for clients that block HTML.
    for (const body of [email.html, email.text]) {
      expect(body).toContain('/club/thursday-night-pictures');
      expect(body).toContain('4 picks');
    }
    // The reveal happens in the club, so nothing here may give the film away.
    for (const part of [email.subject, email.html, email.text]) {
      expect(part).not.toContain('The Thing');
      expect(part).not.toContain('the-thing-1982');
      expect(part).not.toContain('Maya');
    }
  });

  it('escapes club names so a title cannot inject markup into an email', () => {
    const email = wheelWinnerEmail({
      clubName: '<script>alert(1)</script>',
      clubSlug: 'x',
      movieTitle: 'Fine',
      movieYear: null,
      movieSlug: 'fine',
      runtime: null,
      nominatedBy: 'Someone',
      contenderCount: 2,
      recipientName: 'Alex',
    });
    expect(email.html).not.toContain('<script>');
    expect(email.html).toContain('&lt;script&gt;');
  });

  /* ---------------------------------------------------------------------- */
  /* Rate limiting                                                          */
  /* ---------------------------------------------------------------------- */

  it('counts and enforces rate limits against the real database', async () => {
    // Regression: this ran through postgres.js `unsafe()`, which cannot
    // serialise a Date parameter, so every rate-limited action threw in
    // production while passing every mock-free unit test.
    const subject = `ratelimit-${randomUUID()}`;

    // Well under the bucket: repeated calls must simply increment.
    for (let i = 0; i < 5; i += 1) {
      await expect(consumeRateLimit('login', subject)).resolves.toBeUndefined();
    }

    // 'login' allows 10 per window; the eleventh must be rejected.
    for (let i = 5; i < 10; i += 1) {
      await consumeRateLimit('login', subject);
    }
    await expect(consumeRateLimit('login', subject)).rejects.toThrow(/too quickly/i);
  }, 30_000);

  /* ---------------------------------------------------------------------- */
  /* Smarter social discovery                                               */
  /* ---------------------------------------------------------------------- */

  it('keeps Taste circle membership private, follow-bound and reversible', async () => {
    await db.insert(follows).values({ followerId: alex.id, followingId: maya.id }).onConflictDoNothing();
    await setTasteCircleMember(alex.id, maya.id, true);
    const [membership] = await db
      .select()
      .from(tasteCircleMembers)
      .where(and(eq(tasteCircleMembers.userId, alex.id), eq(tasteCircleMembers.memberUserId, maya.id)));
    expect(membership).toBeTruthy();

    await setTasteCircleMember(alex.id, maya.id, false);
    const removed = await db
      .select()
      .from(tasteCircleMembers)
      .where(and(eq(tasteCircleMembers.userId, alex.id), eq(tasteCircleMembers.memberUserId, maya.id)));
    expect(removed).toHaveLength(0);
  });

  it('stores expiring recommendation feedback and allows manual restoration', async () => {
    await setRecommendationFeedback({
      userId: alex.id,
      targetType: 'movie',
      targetId: heat.id,
      kind: 'hide',
      reasonKind: 'friend_loved',
    });
    const active = await getActiveRecommendationFeedback(alex.id);
    const item = active.find((row) => row.targetId === heat.id);
    expect(item?.expiresAt).toBeInstanceOf(Date);
    expect(item!.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 89 * 24 * 60 * 60 * 1000);

    await restoreRecommendationFeedback(alex.id, item!.id);
    expect((await getActiveRecommendationFeedback(alex.id)).some((row) => row.id === item!.id)).toBe(false);
    await db.delete(recommendationFeedback).where(eq(recommendationFeedback.userId, alex.id));
  });

  it('uses the same structured friend context across recommendation surfaces', async () => {
    const context = await getMovieRecommendationContext(maya.id, [heat.id, stalker.id]);
    expect(context.get(heat.id)?.some((reason) => reason.kind === 'friend_loved')).toBe(true);
    expect(context.get(heat.id)?.every((reason) => typeof reason.kind === 'string')).toBe(true);
  });

  /* ---------------------------------------------------------------------- */
  /* Shared list curation                                                   */
  /* ---------------------------------------------------------------------- */

  it('enforces owner/editor roles, activity attribution and stale reorder protection', async () => {
    const list = await createList({
      userId: alex.id,
      title: `Shared curation ${tag}`,
      description: 'Synthetic collaboration test',
      visibility: 'public',
      isRanked: true,
      movieIds: [heat.id],
    });
    const { invitation } = await inviteListCollaborator(list.id, alex.id, maya.username);
    await respondToListInvitation(invitation.id, maya.id, 'accept');

    const initial = await getListDetail(list.id, { id: maya.id, role: 'member' });
    expect(initial.canEdit).toBe(true);
    expect(initial.isOwner).toBe(false);
    const note = await updateListItemNote(list.id, maya.id, initial.items[0].id, 'Editor note');
    const added = await addListItem(list.id, maya.id, stalker.id, null);
    expect(added.added).toBe(true);
    expect(added.version).toBe(note.version + 1);

    const current = await getListDetail(list.id, { id: maya.id, role: 'member' });
    const reordered = await reorderList(
      list.id,
      maya.id,
      [...current.items].reverse().map((item) => item.id),
      current.list.version,
    );
    expect(reordered.version).toBe(current.list.version + 1);
    await expect(reorderList(list.id, maya.id, current.items.map((item) => item.id), current.list.version)).rejects.toThrow(/changed in another tab/i);

    const activity = await db.select().from(listActivity).where(eq(listActivity.listId, list.id));
    expect(activity.some((entry) => entry.actorUserId === maya.id && entry.action === 'item_added')).toBe(true);
    expect(activity.some((entry) => entry.action === 'note_updated')).toBe(true);
    expect(activity.some((entry) => entry.action === 'reordered')).toBe(true);

    expect(await toggleSavedList(list.id, maya.id)).toBe(true);
    const clone = await cloneList(list.id, maya.id);
    expect(clone.visibility).toBe('private');
    expect(clone.clonedFromListId).toBe(list.id);

    await removeListCollaborator(list.id, alex.id, maya.id);
    await expect(addListItem(list.id, maya.id, heat.id, null)).rejects.toThrow(/cannot edit/i);
  }, 30_000);

  /* ---------------------------------------------------------------------- */
  /* Network                                                                */
  /* ---------------------------------------------------------------------- */

  it('gates public club joining, groups mentions, and exposes only valid profile pins', async () => {
    const networkMember = await makeUser('network');
    await setNetworkFlagMode('public_clubs', 'forced_on', alex.id);
    await db.update(clubs).set({ visibility: 'public', joinPolicy: 'request' }).where(eq(clubs.id, club.id));

    const request = await requestPublicClubJoin(club.id, networkMember.id, 'I enjoy the club fixtures.');
    await decideClubJoinRequest(request.id, alex.id, 'approved');
    await expect(requireMembership(club.id, networkMember.id)).resolves.toBeTruthy();

    const [screening] = await db.select({ id: screenings.id }).from(screenings).where(eq(screenings.clubId, club.id)).limit(1);
    await postDiscussion({ clubId: club.id, screeningId: screening.id, parentId: null, userId: alex.id, body: `Welcome @${networkMember.username}`, containsSpoilers: false });
    await postDiscussion({ clubId: club.id, screeningId: screening.id, parentId: null, userId: alex.id, body: `A second note for @${networkMember.username}`, containsSpoilers: false });
    const mentions = await db.select().from(discussionMentions).where(eq(discussionMentions.mentionedUserId, networkMember.id));
    expect(mentions).toHaveLength(2);
    const [grouped] = await db.select().from(notifications).where(and(eq(notifications.userId, networkMember.id), eq(notifications.groupKey, `mention:${club.id}:${screening.id}`)));
    expect(grouped.groupCount).toBe(2);

    const [review] = await db.select({ id: diaryEntries.id }).from(diaryEntries).where(and(eq(diaryEntries.userId, alex.id), eq(diaryEntries.visibility, 'public'), sql`${diaryEntries.reviewText} is not null`)).limit(1);
    await setProfilePin(alex.id, 'review', review.id, true);
    const pins = await getProfilePins(alex.id, { id: alex.id, role: 'member' });
    expect(pins.some((pin) => pin.type === 'review' && pin.href === `/review/${review.id}`)).toBe(true);
    await db.delete(profilePins).where(eq(profilePins.userId, alex.id));
    await setNetworkFlagMode('public_clubs', 'auto', alex.id);
    await db.update(clubs).set({ visibility: 'private', joinPolicy: 'invite_only' }).where(eq(clubs.id, club.id));
  }, 30_000);

  /* ---------------------------------------------------------------------- */
  /* Import idempotency                                                     */
  /* ---------------------------------------------------------------------- */

  it('is safe to re-run an import', async () => {
    const externalKey = `letterboxd:${tag}-heat`;
    const payload = {
      userId: noor.id,
      movieId: heat.id,
      watchedDate: '2023-05-05',
      rating: 7,
      liked: false,
      reviewText: 'Imported once.',
      containsSpoilers: false,
      visibility: 'public' as const,
      tags: [],
      source: 'import' as const,
      externalKey,
    };

    const first = await logFilm(payload);
    const second = await logFilm(payload);

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.entry.id).toBe(first.entry.id);

    const [{ value: count }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(diaryEntries)
      .where(and(eq(diaryEntries.userId, noor.id), eq(diaryEntries.externalKey, externalKey)));
    expect(count).toBe(1);
  }, 30_000);

  /**
   * Applying a whole batch in one request 504'd in production. This asserts the
   * slicing: totals accumulate across calls, the batch only completes on the
   * last one, and the counts match a single-pass run.
   */
  it('applies an import across several slices and completes exactly once', async () => {
    const [batch] = await db
      .insert(importBatches)
      .values({ userId: maya.id, fileNames: ['watchlist.csv'], status: 'preview', totals: {} })
      .returning();

    await db.insert(importRows).values(
      [heat, stalker].map((movie, index) => ({
        batchId: batch.id,
        kind: 'watchlist' as const,
        rawTitle: movie.title,
        rawYear: movie.year,
        payload: {},
        matchedMovieId: movie.id,
        matchStatus: 'matched' as const,
        dedupeKey: `${tag}-slice-${index}`,
      })),
    );

    // One row per slice, so two rows must take two calls.
    const first = await runImport(maya.id, batch.id, { limit: 1 });
    expect(first.done).toBe(false);
    expect(first.remaining).toBe(1);
    expect(first.summary.watchlist).toBe(1);

    const second = await runImport(maya.id, batch.id, { limit: 1 });
    expect(second.done).toBe(true);
    expect(second.remaining).toBe(0);
    // Accumulated across both slices rather than reset by the second.
    expect(second.summary.watchlist).toBe(2);
    expect(second.summary.imported).toBe(2);
    expect(second.summary.failed).toBe(0);

    const [applied] = await db
      .select()
      .from(importBatches)
      .where(eq(importBatches.id, batch.id))
      .limit(1);
    expect(applied.status).toBe('completed');

    const [{ value: leftover }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(importRows)
      .where(and(eq(importRows.batchId, batch.id), eq(importRows.matchStatus, 'matched')));
    expect(leftover).toBe(0);

    await db.delete(importBatches).where(eq(importBatches.id, batch.id));
  }, 60_000);

  it('keeps the chosen audience for the whole import, even when it is resumed', async () => {
    const [batch] = await db
      .insert(importBatches)
      .values({ userId: maya.id, fileNames: ['diary.csv'], status: 'preview', totals: {} })
      .returning();
    await db.insert(importRows).values(
      [heat, stalker].map((movie, index) => ({
        batchId: batch.id,
        kind: 'review' as const,
        rawTitle: movie.title,
        rawYear: movie.year,
        payload: { watchedDate: `2011-03-0${index + 1}`, rating: 8, review: 'Imported thoughts.' },
        matchedMovieId: movie.id,
        matchStatus: 'matched' as const,
        dedupeKey: `${tag}-audience-${index}`,
      })),
    );

    await runImport(maya.id, batch.id, { limit: 1, visibility: 'private' });
    // Resumed without a choice: the saved one wins over the account default.
    await runImport(maya.id, batch.id, { limit: 1 });

    const entries = await db
      .select({ visibility: diaryEntries.visibility })
      .from(diaryEntries)
      .where(eq(diaryEntries.importBatchId, batch.id));
    expect(entries.map((entry) => entry.visibility)).toEqual(['private', 'private']);

    await expect(matchBatch(noor.id, batch.id)).rejects.toThrow('not your import');

    await db.delete(diaryEntries).where(eq(diaryEntries.importBatchId, batch.id));
    await db.delete(importBatches).where(eq(importBatches.id, batch.id));
  }, 60_000);

  /* ---------------------------------------------------------------------- */
  /* Catalogue cleanup                                                      */
  /* ---------------------------------------------------------------------- */

  async function agedMovie(title: string, days: number, votes = 0): Promise<Movie> {
    const movie = await makeMovie(title, 1950);
    const at = new Date(Date.now() - days * 86_400_000);
    const [aged] = await db
      .update(movies)
      .set({ createdAt: at, updatedAt: at, providerVoteCount: votes })
      .where(eq(movies.id, movie.id))
      .returning();
    return aged;
  }

  async function exists(movie: Movie): Promise<boolean> {
    const rows = await db.select({ id: movies.id }).from(movies).where(eq(movies.id, movie.id));
    return rows.length === 1;
  }

  it('cleanup removes only old, obscure films that nobody has used', async () => {
    const [unused, recent, wellKnown, logged, hidden, seen] = [
      await agedMovie('Prune unused', 40),
      await agedMovie('Prune recent', 20),
      await agedMovie('Prune known', 40, 500),
      await agedMovie('Prune logged', 40),
      await agedMovie('Prune hidden', 40),
      await agedMovie('Prune seen', 40),
    ];
    await logFilm({
      userId: alex.id,
      movieId: logged.id,
      watchedDate: '2024-03-02',
      rating: 7,
      liked: false,
      reviewText: null,
      containsSpoilers: false,
      visibility: 'public',
      tags: [],
    });
    await db
      .insert(recommendationFeedback)
      .values({ userId: alex.id, targetType: 'movie', targetId: hidden.id, kind: 'hide' });
    await resolveMovie(seen.slug, { save: true });

    const old = new Date(Date.now() - 5 * 86_400_000);
    const [orphan, kept, followed, muted] = await db
      .insert(people)
      .values(
        ['orphan', 'kept', 'followed', 'muted'].map((name) => ({
          provider: 'test',
          providerId: `${name}-${tag}`,
          name,
          slug: `${name}-${tag}`,
          createdAt: old,
        })),
      )
      .returning();
    await db.insert(credits).values([
      { movieId: unused.id, personId: orphan.id, kind: 'cast' as const },
      { movieId: unused.id, personId: kept.id, kind: 'cast' as const },
      { movieId: logged.id, personId: kept.id, kind: 'cast' as const },
    ]);
    await db.insert(personFollows).values({ userId: alex.id, personId: followed.id });
    await db
      .insert(recommendationFeedback)
      .values({ userId: alex.id, targetType: 'person', targetId: muted.id, kind: 'hide' });
    await db.insert(providerCache).values([
      { key: `old-${tag}`, payload: {}, expiresAt: old },
      { key: `new-${tag}`, payload: {}, expiresAt: new Date(Date.now() + 86_400_000) },
    ]);

    const result = await pruneCatalogue({ batchSize: 1 });
    expect(result.finished).toBe(true);

    expect(await exists(unused)).toBe(false);
    for (const movie of [recent, wellKnown, logged, hidden, seen]) {
      expect(await exists(movie), movie.title).toBe(true);
    }
    const left = await db.select().from(people).where(eq(people.provider, 'test'));
    expect(left.map((person) => person.name).sort()).toEqual(['followed', 'kept', 'muted']);
    const cache = await db.select({ key: providerCache.key }).from(providerCache);
    expect(cache.map((row) => row.key)).toContain(`new-${tag}`);
    expect(cache.map((row) => row.key)).not.toContain(`old-${tag}`);
    await db.delete(people).where(eq(people.provider, 'test'));
    await db.delete(providerCache).where(eq(providerCache.key, `new-${tag}`));
  }, 60_000);

  it('cleanup enforces the ceiling least-known first, sparing used and new films', async () => {
    const obscure = await agedMovie('Cap obscure', 3, 1);
    const famous = await agedMovie('Cap famous', 3, 90_000_000);
    const [{ value: before }] = await db
      .select({ value: sql<number>`count(*)::int` })
      .from(movies);
    const nothing = await pruneCatalogue({ maxUnused: before });
    expect(nothing.films).toBe(0);

    await pruneCatalogue({ maxUnused: 0, budgetMs: 0 });
    expect(await exists(obscure)).toBe(true);

    let limit = before;
    while ((await exists(obscure)) && limit > 0) await pruneCatalogue({ maxUnused: (limit -= 1) });
    expect(await exists(obscure)).toBe(false);
    expect(await exists(famous)).toBe(true);

    await pruneCatalogue({ maxUnused: 0 });
    expect(await exists(famous)).toBe(false);
    expect(await exists(heat)).toBe(true);
  }, 60_000);

  it('cleanup does not trade known films for a crawl still in progress', async () => {
    const known = await agedMovie('Crawl known', 10, 5_000);
    const values = Array.from({ length: 300 }, (_, index) => ({
      provider: 'test-crawl',
      providerId: `${tag}-${index}`,
      slug: `crawl-${tag}-${index}`,
      title: `Crawl ${index}`,
    }));
    await db.insert(movies).values(values);
    const crawled = () =>
      db.select({ id: movies.id }).from(movies).where(eq(movies.provider, 'test-crawl'));

    await pruneCatalogue({ maxUnused: 100 });
    expect(await exists(known)).toBe(true);
    expect(await crawled()).toHaveLength(300);

    // A day later the same rows are fair game, and they go first.
    await db
      .update(movies)
      .set({ updatedAt: new Date(Date.now() - 2 * 86_400_000) })
      .where(eq(movies.provider, 'test-crawl'));
    await pruneCatalogue({ maxUnused: 100 });
    expect(await exists(known)).toBe(true);
    expect((await crawled()).length).toBeLessThan(100);
    await db.delete(movies).where(eq(movies.provider, 'test-crawl'));
  }, 60_000);

  it('cleanup never takes a film that is being logged at the same moment', async () => {
    const movie = await agedMovie('Prune race', 40);
    let entryId = '';
    let cleanup: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      const [entry] = await tx
        .insert(diaryEntries)
        .values({ userId: maya.id, movieId: movie.id, watchedDate: '2024-03-03' })
        .returning({ id: diaryEntries.id });
      entryId = entry.id;
      cleanup = pruneCatalogue();
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await cleanup;

    expect(await exists(movie)).toBe(true);
    const rows = await db
      .select({ id: diaryEntries.id })
      .from(diaryEntries)
      .where(eq(diaryEntries.id, entryId));
    expect(rows).toHaveLength(1);
  }, 60_000);

  /* ---------------------------------------------------------------------- */
  /* Privacy regressions                                                    */
  /* ---------------------------------------------------------------------- */

  it('hides a review from feeds as soon as it is made private', async () => {
    const movie = await makeMovie('Made private', 2001);
    const { entry } = await logFilm({
      userId: alex.id,
      movieId: movie.id,
      watchedDate: '2024-04-04',
      rating: 8,
      liked: false,
      reviewText: 'Was public once',
      containsSpoilers: false,
      visibility: 'public',
      tags: [],
    });
    const seen = async () =>
      (await getHomeFeed({ id: noor.id, role: 'member' }, { scope: 'everyone', limit: 50 })).some(
        (item) => item.movie?.id === movie.id,
      );
    expect(await seen()).toBe(true);
    await updateDiaryEntry(alex.id, entry.id, { visibility: 'private' });
    expect(await seen()).toBe(false);
  }, 60_000);

  it('keeps a private profile out of other people\u2019s feeds', async () => {
    const movie = await makeMovie('Private profile', 2002);
    await updateFilmState(alex.id, movie.id, { rating: 9 });
    const seen = async (viewer: { id: string; role: 'member' } | null) =>
      (await getHomeFeed(viewer, { scope: 'everyone', limit: 50 })).some((item) => item.movie?.id === movie.id);
    expect(await seen({ id: noor.id, role: 'member' })).toBe(true);
    await db.update(users).set({ profileVisibility: 'private' }).where(eq(users.id, alex.id));
    try {
      expect(await seen({ id: noor.id, role: 'member' })).toBe(false);
      expect(await seen(null)).toBe(false);
      expect(await seen({ id: alex.id, role: 'member' })).toBe(true);
    } finally {
      await db.update(users).set({ profileVisibility: 'public' }).where(eq(users.id, alex.id));
    }
  }, 60_000);

  it('hides a list from feeds as soon as it is made private', async () => {
    const list = await createList({
      userId: alex.id,
      title: `Private later ${tag}`,
      description: null,
      visibility: 'public',
      isRanked: false,
      movieIds: [],
    });
    const seen = async () =>
      (await getHomeFeed({ id: noor.id, role: 'member' }, { scope: 'everyone', limit: 50 })).some(
        (item) => item.list?.id === list.id,
      );
    expect(await seen()).toBe(true);
    await updateList(list.id, alex.id, { visibility: 'private' });
    expect(await seen()).toBe(false);
  }, 60_000);

  it('brings a removed admin back as an ordinary member', async () => {
    const room = await createClub({
      ownerId: alex.id,
      name: `Rejoin ${tag}`,
      description: null,
      visibility: 'private',
      interests: [],
      imageAssetId: null,
    });
    created.clubIds.push(room.id);
    await joinClubByCode(room.inviteCode, maya.id);
    await setMemberRole(room.id, alex.id, maya.id, 'admin');
    expect((await getClubPermissions(room.id, maya.id)).size).toBeGreaterThan(0);
    await removeMember(room.id, alex.id, maya.id, 'remove');
    await joinClubByCode(room.inviteCode, maya.id);
    expect((await getMembership(room.id, maya.id))?.role).toBe('member');
    expect((await getClubPermissions(room.id, maya.id)).size).toBe(0);
  }, 60_000);

  it('will not let one club book a night against another club\u2019s round', async () => {
    const make = (name: string, ownerId: string) =>
      createClub({ ownerId, name: `${name} ${tag}`, description: null, visibility: 'private', interests: [], imageAssetId: null });
    const [mine, theirs] = await Promise.all([make('Mine', alex.id), make('Theirs', maya.id)]);
    created.clubIds.push(mine.id, theirs.id);
    const round = await startRound({
      clubId: theirs.id,
      userId: maya.id,
      title: 'Theirs',
      nominationLimitPerMember: 1,
      nominationsCloseAt: null,
      votingCloseAt: null,
    });
    await db
      .update(selectionRounds)
      .set({ status: 'winner_selected' })
      .where(eq(selectionRounds.id, round.id));
    await expect(
      scheduleScreening({
        clubId: mine.id,
        roundId: round.id,
        movieId: heat.id,
        userId: alex.id,
        scheduledAt: new Date(Date.now() + 86_400_000),
        location: null,
        watchLink: null,
        notes: null,
      }),
    ).rejects.toThrow('That round no longer exists.');
    const [after] = await db.select().from(selectionRounds).where(eq(selectionRounds.id, round.id));
    expect(after.status).toBe('winner_selected');
  }, 60_000);

  it('does not send the text of a removed discussion message', async () => {
    const room = await createClub({
      ownerId: alex.id,
      name: `Removed ${tag}`,
      description: null,
      visibility: 'private',
      interests: [],
      imageAssetId: null,
    });
    created.clubIds.push(room.id);
    const [screening] = await db
      .insert(screenings)
      .values({ clubId: room.id, movieId: heat.id, scheduledAt: new Date(), status: 'completed', createdByUserId: alex.id })
      .returning();
    await db.insert(clubDiscussionPosts).values({
      clubId: room.id,
      screeningId: screening.id,
      userId: alex.id,
      body: 'secret words',
      deletedAt: new Date(),
    });
    const posts = await getDiscussion(screening.id, alex.id);
    expect(posts).toHaveLength(1);
    expect(JSON.stringify(posts)).not.toContain('secret words');
  }, 60_000);
});

suite('signed-out visits', () => {
  // Ids far above anything TMDB or the other fixtures use.
  const base = 900_000_000 + Math.floor(Math.random() * 1_000_000) * 10;
  const film = (id: number) => ({
    id,
    title: `Crawled ${id}`,
    release_date: '2001-01-01',
    vote_count: 5,
  });

  beforeAll(() => {
    vi.stubEnv('MOVIE_PROVIDER', 'tmdb');
    vi.stubEnv('TMDB_API_KEY', 'test-key');
    vi.stubGlobal('fetch', async (input: URL) => {
      const id = Number(/\/movie\/(\d+)$/.exec(input.pathname)?.[1]);
      return Response.json({
        ...film(id),
        runtime: 90,
        genres: [{ id: 18, name: 'Drama' }],
        credits: { cast: [{ id: id + 1, name: 'Somebody' }], crew: [] },
        recommendations: { results: [film(id + 2)] },
      });
    });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await db.delete(movies).where(inArray(movies.providerId, [String(base), String(base + 2)]));
    await db.delete(people).where(eq(people.providerId, String(base + 1)));
  });

  const catalogueSize = async () => {
    const [films] = await db.select({ n: sql<number>`count(*)::int` }).from(movies);
    const [cast] = await db.select({ n: sql<number>`count(*)::int` }).from(people);
    return { films: films.n, people: cast.n };
  };

  it('shows films without storing them', async () => {
    const before = await catalogueSize();

    const visited = await resolveMovie(String(base), { save: false });
    expect(visited).toMatchObject({ title: `Crawled ${base}`, runtime: 90 });
    expect(visited!.slug).toBe(String(base));
    expect(isUnsavedMovie(visited!)).toBe(true);

    const preview = await previewMovie(visited!);
    expect(preview.credits.map((c) => c.name)).toEqual(['Somebody']);
    expect(preview.related.map((f) => f.slug)).toEqual([String(base + 2)]);

    const [rail] = await ensureMoviesFromSummaries(
      [
        {
          providerId: String(base + 2),
          title: 'Rail film',
          year: 2001,
          releaseDate: '2001-01-01',
          posterPath: null,
          backdropPath: null,
          overview: null,
          popularity: 1,
          voteAverage: 0,
          voteCount: 0,
          adult: false,
        },
      ],
      { save: false },
    );
    expect(isUnsavedMovie(rail)).toBe(true);
    expect(await catalogueSize()).toEqual(before);
  });

  it('still stores a film a member opens', async () => {
    const saved = await resolveMovie(String(base), { save: true });
    expect(isUnsavedMovie(saved!)).toBe(false);
    expect(saved!.detailsFetchedAt).toBeInstanceOf(Date);

    // Signed-out visitors then get the stored page under its real slug.
    const after = await resolveMovie(String(base), { save: false });
    expect(after!.id).toBe(saved!.id);
  });
});
