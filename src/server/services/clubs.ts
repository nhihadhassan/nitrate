import 'server-only';

import { randomBytes, randomInt } from 'node:crypto';

import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';

import { clubHref, screeningHref } from '@/lib/links';
import { averageVisibleClubRating } from '@/lib/club-ratings';
import {
  cadenceLine,
  inlineSelectionLabel,
  nextSelectionAt,
  nextSelectionCopyFor,
  roundMovieLabel,
  roundSelectionLabel,
} from '@/lib/club-cadence';
import type { ClubCadence } from '@/lib/types';
import type { RecommendationReason } from '@/lib/recommendations';
import { CLUB_TIME_ZONE, formatClubDateTime, formatRuntime, slugify } from '@/lib/utils';
import {
  suggestThemesForClub,
  themeMatchScore,
  type MovieTheme,
  type RankedTheme,
  type ThemeCriteria,
  type ThemeType,
} from '@/lib/movie-themes';
import { ensureMoviesFromSummaries } from '@/server/movies/catalog';
import { primaryProvider } from '@/server/movies/provider';
import type { ProviderMovieSummary } from '@/server/movies/provider/types';
import { db, type DbOrTx } from '@/server/db';
import {
  activityEvents,
  attendances,
  clubDiscussionPosts,
  clubDiscussionReactions,
  discussionMentions,
  clubInvites,
  clubMemberPermissions,
  clubMembers,
  clubQueueItems,
  clubRatings,
  clubs,
  diaryEntries,
  diaryEntryTags,
  genres,
  movieGenres,
  movies,
  nominations,
  screeningPollOptions,
  screeningPollResponses,
  screeningPolls,
  screenings,
  selectionRounds,
  selectionRoundParticipants,
  selectionRoundReveals,
  selectionRoundReactions,
  tags,
  userMovieState,
  users,
  votes,
  type Club,
  type ClubMember,
  type Movie,
  type Screening,
  type SelectionRound,
} from '@/server/db/schema';
import { queueClubEmail } from '@/server/email/queue';
import { notify, notifyClub } from '@/server/services/notifications';
import {
  ConflictError,
  NotFoundError,
  PermissionError,
  ValidationError,
} from '@/server/errors';

/* -------------------------------------------------------------------------- */
/* State machine                                                              */
/* -------------------------------------------------------------------------- */

export type RoundStatus = SelectionRound['status'];

/**
 * A selection round is a real state machine, not a bag of booleans. Every
 * transition in the product is checked against this table server-side, so an
 * out-of-order request (stale tab, replayed form, hand-rolled fetch) is rejected
 * rather than corrupting a round mid-vote.
 */
const ROUND_TRANSITIONS: Record<RoundStatus, RoundStatus[]> = {
  draft: ['nominations_open', 'cancelled'],
  // A wheel round jumps straight to a winner; only `spinWheel` may take that
  // edge, and it refuses unless the round's mode is 'wheel'.
  nominations_open: ['voting_open', 'winner_selected', 'cancelled'],
  voting_open: ['winner_selected', 'cancelled'],
  winner_selected: ['screening_scheduled', 'completed', 'cancelled'],
  screening_scheduled: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function canTransition(from: RoundStatus, to: RoundStatus): boolean {
  return ROUND_TRANSITIONS[from].includes(to);
}

function assertTransition(from: RoundStatus, to: RoundStatus): void {
  if (!canTransition(from, to)) {
    throw new ConflictError(
      `A round that is "${from.replace(/_/g, ' ')}" cannot move to "${to.replace(/_/g, ' ')}".`,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* Membership & permissions                                                   */
/* -------------------------------------------------------------------------- */

export type Membership = Pick<ClubMember, 'role' | 'status' | 'userId' | 'clubId' | 'notificationsMuted'>;

export const CLUB_PERMISSIONS = [
  'extend_submission_deadline',
  'start_wheel',
  'submit_picks_for_others',
  'edit_movie_night',
  'invite_members',
  'remove_members',
  'manage_weekly_participation',
  'manage_club_settings',
] as const;
export type ClubPermission = (typeof CLUB_PERMISSIONS)[number];

export async function getClubPermissions(clubId: string, userId: string, tx: DbOrTx = db): Promise<Set<ClubPermission>> {
  const membership = await getMembership(clubId, userId, tx);
  if (!membership || membership.status !== 'active') return new Set();
  if (membership.role === 'owner') return new Set(CLUB_PERMISSIONS);
  const rows = await tx.select({ permission: clubMemberPermissions.permission })
    .from(clubMemberPermissions)
    .where(and(eq(clubMemberPermissions.clubId, clubId), eq(clubMemberPermissions.userId, userId)));
  return new Set(rows.map((row) => row.permission).filter((permission): permission is ClubPermission => (CLUB_PERMISSIONS as readonly string[]).includes(permission)));
}

export async function getClubPermissionMap(clubId: string, tx: DbOrTx = db): Promise<Record<string, ClubPermission[]>> {
  const rows = await tx.select({ userId: clubMemberPermissions.userId, permission: clubMemberPermissions.permission })
    .from(clubMemberPermissions).where(eq(clubMemberPermissions.clubId, clubId));
  return rows.reduce<Record<string, ClubPermission[]>>((map, row) => {
    if ((CLUB_PERMISSIONS as readonly string[]).includes(row.permission)) {
      (map[row.userId] ??= []).push(row.permission as ClubPermission);
    }
    return map;
  }, {});
}

export async function getRoundParticipants(roundId: string, tx: DbOrTx = db) {
  return tx.select({ userId: selectionRoundParticipants.userId, participating: selectionRoundParticipants.participating })
    .from(selectionRoundParticipants)
    .where(eq(selectionRoundParticipants.roundId, roundId));
}

export async function hasClubPermission(clubId: string, userId: string, permission: ClubPermission, tx: DbOrTx = db): Promise<boolean> {
  return (await getClubPermissions(clubId, userId, tx)).has(permission);
}

export async function requireClubPermission(clubId: string, userId: string, permission: ClubPermission, tx: DbOrTx = db): Promise<Membership> {
  const membership = await requireMembership(clubId, userId, 'member', tx);
  if (!(await hasClubPermission(clubId, userId, permission, tx))) {
    throw new PermissionError('You do not have permission to do that in this club.');
  }
  return membership;
}

export async function setClubMemberPermissions(clubId: string, actorId: string, userId: string, permissions: ClubPermission[]): Promise<void> {
  await db.transaction(async (tx) => {
    await requireMembership(clubId, actorId, 'owner', tx);
    const member = await getMembership(clubId, userId, tx);
    if (!member || member.status !== 'active') throw new NotFoundError('That member is no longer active.');
    if (member.role === 'owner') throw new PermissionError('The owner always has every permission.');
    await tx.delete(clubMemberPermissions).where(and(eq(clubMemberPermissions.clubId, clubId), eq(clubMemberPermissions.userId, userId)));
    const unique = [...new Set(permissions)].filter((permission): permission is ClubPermission => (CLUB_PERMISSIONS as readonly string[]).includes(permission));
    if (unique.length) await tx.insert(clubMemberPermissions).values(unique.map((permission) => ({ clubId, userId, permission, grantedByUserId: actorId })));
  });
}

export async function setRoundParticipation(roundId: string, actorId: string, userId: string, participating: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireMembership(round.clubId, actorId, 'member', tx);
    if (actorId !== userId) await requireClubPermission(round.clubId, actorId, 'manage_weekly_participation', tx);
    const target = await getMembership(round.clubId, userId, tx);
    if (!target || target.status !== 'active') throw new NotFoundError('That member is no longer active.');
    if (round.status !== 'nominations_open') throw new ConflictError('Participation is closed for this selection.');
    if (!participating) {
      const [{ value: picks }] = await tx.select({ value: sql<number>`count(*)::int` }).from(nominations)
        .where(and(eq(nominations.roundId, roundId), eq(nominations.nominatedByUserId, userId), isNull(nominations.withdrawnAt)));
      if (picks > 0) throw new ConflictError('Change or remove this member’s pick before leaving this selection.');
    }
    await tx.insert(selectionRoundParticipants).values({ roundId, userId, participating, updatedByUserId: actorId, updatedAt: new Date() })
      .onConflictDoUpdate({ target: [selectionRoundParticipants.roundId, selectionRoundParticipants.userId], set: { participating, updatedByUserId: actorId, updatedAt: new Date() } });
  });
}

export async function getMembership(
  clubId: string,
  userId: string | null,
  tx: DbOrTx = db,
): Promise<Membership | null> {
  if (!userId) return null;
  const [row] = await tx
    .select({
      role: clubMembers.role,
      status: clubMembers.status,
      userId: clubMembers.userId,
      clubId: clubMembers.clubId,
      notificationsMuted: clubMembers.notificationsMuted,
    })
    .from(clubMembers)
    .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.userId, userId)))
    .limit(1);
  return row ?? null;
}

export async function requireMembership(
  clubId: string,
  userId: string,
  minRole: 'member' | 'admin' | 'owner' = 'member',
  tx: DbOrTx = db,
): Promise<Membership> {
  const membership = await getMembership(clubId, userId, tx);
  if (!membership || membership.status !== 'active') {
    throw new PermissionError('You are not a member of this club.');
  }
  const rank = { member: 0, admin: 1, owner: 2 } as const;
  if (rank[membership.role] < rank[minRole]) {
    throw new PermissionError(
      minRole === 'owner' ? 'Only the club owner can do that.' : 'Only club admins can do that.',
    );
  }
  return membership;
}

export async function getClubBySlug(slug: string): Promise<Club | null> {
  const [row] = await db
    .select()
    .from(clubs)
    .where(and(eq(clubs.slug, slug), isNull(clubs.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function getClubById(id: string, tx: DbOrTx = db): Promise<Club> {
  const [row] = await tx.select().from(clubs).where(eq(clubs.id, id)).limit(1);
  if (!row || row.deletedAt) throw new NotFoundError('That club no longer exists.');
  return row;
}

/**
 * Private clubs are invisible to non-members everywhere, including search.
 * Pages must call this themselves: a check in `layout.tsx` hides the page but
 * does not stop its data being sent.
 */
export function canViewClub(
  club: Pick<Club, 'visibility'>,
  membership: { status: string } | null | undefined,
): boolean {
  return club.visibility === 'public' || membership?.status === 'active';
}

/* -------------------------------------------------------------------------- */
/* Club lifecycle                                                             */
/* -------------------------------------------------------------------------- */

function newCode(bytes = 6): string {
  return randomBytes(bytes).toString('base64url').replace(/[-_]/g, '').slice(0, 8).toLowerCase();
}

async function uniqueClubSlug(name: string, tx: DbOrTx): Promise<string> {
  const base = slugify(name, 40);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${newCode(3)}`;
    const [existing] = await tx.select({ id: clubs.id }).from(clubs).where(eq(clubs.slug, candidate)).limit(1);
    if (!existing) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

export async function createClub(input: {
  ownerId: string;
  name: string;
  description: string | null;
  visibility: 'private' | 'public';
  interests: string[];
  imageAssetId: string | null;
  selectionCadence?: ClubCadence;
  customCadenceDays?: number | null;
}): Promise<Club> {
  return db.transaction(async (tx) => {
    const slug = await uniqueClubSlug(input.name, tx);
    const [club] = await tx
      .insert(clubs)
      .values({
        name: input.name,
        slug,
        description: input.description,
        visibility: input.visibility,
        timezone: CLUB_TIME_ZONE,
        interests: input.interests,
        imageAssetId: input.imageAssetId,
        selectionCadence: input.selectionCadence ?? 'monthly',
        customCadenceDays: input.selectionCadence === 'custom' ? input.customCadenceDays ?? 30 : null,
        ownerId: input.ownerId,
        inviteCode: newCode(),
        memberCount: 1,
      })
      .returning();

    await tx.insert(clubMembers).values({ clubId: club.id, userId: input.ownerId, role: 'owner' });
    await tx.insert(activityEvents).values({
      actorId: input.ownerId,
      type: 'club_created',
      clubId: club.id,
      visibility: input.visibility === 'public' ? 'public' : 'private',
      metadata: { clubName: club.name, clubSlug: club.slug },
    });

    return club;
  });
}

export async function updateClub(
  clubId: string,
  userId: string,
  patch: Partial<{
    name: string;
    description: string | null;
    visibility: 'private' | 'public';
    interests: string[];
    imageAssetId: string | null;
    blindRatingsEnabled: boolean;
    selectionCadence: ClubCadence;
    customCadenceDays: number | null;
  }>,
): Promise<Club> {
  await requireClubPermission(clubId, userId, 'manage_club_settings');
  if (patch.selectionCadence && !['weekly', 'biweekly', 'monthly', 'custom'].includes(patch.selectionCadence)) {
    throw new ValidationError('Choose a valid selection frequency.');
  }
  if (patch.selectionCadence === 'custom') {
    const days = patch.customCadenceDays;
    if (!days || !Number.isInteger(days) || days < 2 || days > 365) {
      throw new ValidationError('Custom frequency must be between 2 and 365 days.');
    }
  }
  const cadencePatch = patch.selectionCadence && patch.selectionCadence !== 'custom'
    ? { ...patch, customCadenceDays: null }
    : patch;
  const [club] = await db
    .update(clubs)
    .set({
      ...cadencePatch,
      ...(patch.selectionCadence && patch.selectionCadence !== 'weekly' ? { weeklyPickEnabled: false } : {}),
      updatedAt: new Date(),
    })
    .where(eq(clubs.id, clubId))
    .returning();
  return club;
}

export async function transferOwnership(clubId: string, ownerId: string, toUserId: string): Promise<void> {
  await requireMembership(clubId, ownerId, 'owner');
  await db.transaction(async (tx) => {
    const target = await getMembership(clubId, toUserId, tx);
    if (!target || target.status !== 'active') {
      throw new ValidationError('That person is not an active member of this club.');
    }
    await tx
      .update(clubMembers)
      .set({ role: 'owner' })
      .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.userId, toUserId)));
    await tx
      .update(clubMembers)
      .set({ role: 'admin' })
      .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.userId, ownerId)));
    await tx.update(clubs).set({ ownerId: toUserId }).where(eq(clubs.id, clubId));
  });
}

export async function setMemberRole(
  clubId: string,
  actorId: string,
  targetUserId: string,
  role: 'admin' | 'member',
): Promise<void> {
  await requireMembership(clubId, actorId, 'owner');
  if (actorId === targetUserId) throw new ValidationError('Transfer ownership instead.');
  await db.transaction(async (tx) => {
    await tx.update(clubMembers).set({ role }).where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.userId, targetUserId), ne(clubMembers.role, 'owner')));
    await tx.delete(clubMemberPermissions).where(and(eq(clubMemberPermissions.clubId, clubId), eq(clubMemberPermissions.userId, targetUserId)));
    if (role === 'admin') {
      await tx.insert(clubMemberPermissions).values(CLUB_PERMISSIONS.map((permission) => ({ clubId, userId: targetUserId, permission, grantedByUserId: actorId })));
    }
  });
}

export async function removeMember(
  clubId: string,
  actorId: string,
  targetUserId: string,
  mode: 'remove' | 'ban' | 'leave',
): Promise<void> {
  if (mode === 'leave') {
    const membership = await requireMembership(clubId, actorId);
    if (membership.role === 'owner') {
      throw new ValidationError('Transfer ownership before leaving your own club.');
    }
  } else {
    await requireClubPermission(clubId, actorId, 'remove_members');
    const target = await getMembership(clubId, targetUserId);
    if (target?.role === 'owner') throw new PermissionError('The owner cannot be removed.');
  }

  const userId = mode === 'leave' ? actorId : targetUserId;
  await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(clubMembers)
      .set({ status: mode === 'ban' ? 'banned' : 'left' })
      .where(
        and(
          eq(clubMembers.clubId, clubId),
          eq(clubMembers.userId, userId),
          eq(clubMembers.status, 'active'),
        ),
      )
      .returning();
    if (updated) {
      await tx
        .update(clubs)
        .set({ memberCount: sql`greatest(${clubs.memberCount} - 1, 0)` })
        .where(eq(clubs.id, clubId));
    }
  });
}

export async function deleteClub(clubId: string, userId: string): Promise<void> {
  await requireMembership(clubId, userId, 'owner');
  await db.update(clubs).set({ deletedAt: new Date() }).where(eq(clubs.id, clubId));
}

/* -------------------------------------------------------------------------- */
/* Invitations                                                                */
/* -------------------------------------------------------------------------- */

export async function getClubPreviewByInvite(
  code: string,
): Promise<{ id: string; name: string; slug: string; description: string | null; memberCount: number } | null> {
  const trimmed = code.trim().toLowerCase();
  if (!trimmed) return null;

  const [row] = await db
    .select({
      id: clubs.id,
      name: clubs.name,
      slug: clubs.slug,
      description: clubs.description,
      memberCount: clubs.memberCount,
    })
    .from(clubs)
    .leftJoin(clubInvites, eq(clubInvites.clubId, clubs.id))
    .where(
      and(
        isNull(clubs.deletedAt),
        or(
          eq(clubs.inviteCode, trimmed),
          and(
            eq(clubInvites.code, trimmed),
            isNull(clubInvites.revokedAt),
            or(isNull(clubInvites.expiresAt), gt(clubInvites.expiresAt, new Date())),
          ),
        ),
      ),
    )
    .limit(1);

  return row ?? null;
}

export async function createInvite(input: {
  clubId: string;
  createdByUserId: string;
  invitedUserId?: string | null;
  maxUses?: number | null;
  expiresInDays?: number | null;
}): Promise<{ code: string }> {
  await requireClubPermission(input.clubId, input.createdByUserId, 'invite_members');
  const code = newCode(8);
  await db.insert(clubInvites).values({
    clubId: input.clubId,
    code,
    createdByUserId: input.createdByUserId,
    invitedUserId: input.invitedUserId ?? null,
    maxUses: input.maxUses ?? null,
    expiresAt: input.expiresInDays
      ? new Date(Date.now() + input.expiresInDays * 24 * 60 * 60 * 1000)
      : null,
  });
  return { code };
}

export type JoinResult = { club: Club; alreadyMember: boolean };

/**
 * Accepts either a personal invite code or the club's standing invite code.
 * Re-running it for an existing member is a no-op, so a shared link can be
 * clicked repeatedly without side effects.
 */
export async function joinClubByCode(code: string, userId: string): Promise<JoinResult> {
  const trimmed = code.trim().toLowerCase();
  if (!trimmed) throw new ValidationError('Enter an invite code.');

  return db.transaction(async (tx) => {
    const [invite] = await tx
      .select()
      .from(clubInvites)
      .where(eq(clubInvites.code, trimmed))
      .limit(1);

    let clubId: string;
    if (invite) {
      if (invite.revokedAt) throw new ValidationError('That invite has been revoked.');
      if (invite.expiresAt && invite.expiresAt < new Date()) {
        throw new ValidationError('That invite has expired.');
      }
      if (invite.maxUses !== null && invite.useCount >= invite.maxUses) {
        throw new ValidationError('That invite has already been used.');
      }
      if (invite.invitedUserId && invite.invitedUserId !== userId) {
        throw new PermissionError('That invite was issued to someone else.');
      }
      clubId = invite.clubId;
    } else {
      const [club] = await tx
        .select({ id: clubs.id })
        .from(clubs)
        .where(and(eq(clubs.inviteCode, trimmed), isNull(clubs.deletedAt)))
        .limit(1);
      if (!club) throw new NotFoundError('We could not find a club for that code.');
      clubId = club.id;
    }

    const club = await getClubById(clubId, tx);
    const existing = await getMembership(clubId, userId, tx);
    if (existing?.status === 'banned') {
      throw new PermissionError('You cannot rejoin this club.');
    }
    if (existing?.status === 'active') {
      return { club, alreadyMember: true };
    }

    if (existing) {
      await tx
        .update(clubMembers)
        .set({ status: 'active', role: 'member', joinedAt: new Date() })
        .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.userId, userId)));
      // An invite makes someone a member, never an admin again.
      await tx
        .delete(clubMemberPermissions)
        .where(and(eq(clubMemberPermissions.clubId, clubId), eq(clubMemberPermissions.userId, userId)));
    } else {
      await tx.insert(clubMembers).values({ clubId, userId, role: 'member' });
    }

    await tx.insert(activityEvents).values({
      actorId: userId,
      type: 'club_member_joined',
      clubId,
      visibility: 'private',
    });

    await tx
      .update(clubs)
      .set({ memberCount: sql`${clubs.memberCount} + 1` })
      .where(eq(clubs.id, clubId));

    if (invite) {
      await tx
        .update(clubInvites)
        .set({ useCount: sql`${clubInvites.useCount} + 1`, acceptedAt: new Date() })
        .where(eq(clubInvites.id, invite.id));
    }

    return { club, alreadyMember: false };
  });
}

/* -------------------------------------------------------------------------- */
/* Shared queue                                                               */
/* -------------------------------------------------------------------------- */

export async function addToQueue(
  clubId: string,
  userId: string,
  movieId: string,
  note: string | null,
): Promise<void> {
  await requireMembership(clubId, userId);
  await db
    .insert(clubQueueItems)
    .values({ clubId, movieId, addedByUserId: userId, note })
    .onConflictDoUpdate({
      target: [clubQueueItems.clubId, clubQueueItems.movieId],
      set: { removedAt: null, note },
    });
}

export async function removeFromQueue(clubId: string, userId: string, itemId: string): Promise<void> {
  const membership = await requireMembership(clubId, userId);
  const [item] = await db
    .select()
    .from(clubQueueItems)
    .where(and(eq(clubQueueItems.id, itemId), eq(clubQueueItems.clubId, clubId)))
    .limit(1);
  if (!item) throw new NotFoundError('That queue item is already gone.');
  if (item.addedByUserId !== userId && membership.role === 'member') {
    throw new PermissionError('Only the person who suggested it, or an admin, can remove it.');
  }
  await db.update(clubQueueItems).set({ removedAt: new Date() }).where(eq(clubQueueItems.id, itemId));
}

export type QueueEntry = {
  id: string;
  note: string | null;
  createdAt: Date;
  movie: Movie;
  addedBy: { id: string; username: string; displayName: string; avatarAssetId: string | null };
  onWatchlistCount: number;
  watchedByCount: number;
  alreadyScreened: boolean;
};

/**
 * The queue carries the group context that makes a suggestion decidable:
 * how many members already want it, how many have seen it, and whether the club
 * has already screened it. All of it resolves in three queries, not N.
 */
/**
 * Poster art for a club that has not uploaded a photo.
 *
 * A club with history should not be represented by a coloured gradient when it
 * owns a wall of artwork already: the films it has watched, then the films it
 * has picked, then the ones it is thinking about. Deduplicated and ordered
 * newest first, so a club's banner reflects what it has actually been doing.
 */
export async function getClubCoverPosters(clubId: string, limit = 5): Promise<string[]> {
  const rows = await db
    .select({ posterPath: movies.posterPath, at: sql<string>`x.at` })
    .from(
      sql`(
        select s.movie_id as movie_id, s.scheduled_at as at from nitrate.screenings s
          where s.club_id = ${clubId}
        union all
        select n.movie_id, n.created_at from nitrate.nominations n
          join nitrate.selection_rounds r on r.id = n.round_id
          where r.club_id = ${clubId} and n.withdrawn_at is null
        union all
        select q.movie_id, q.created_at from nitrate.club_queue_items q
          where q.club_id = ${clubId}
      ) as x`,
    )
    .innerJoin(movies, sql`${movies.id} = x.movie_id`)
    .where(sql`${movies.posterPath} is not null`)
    .orderBy(sql`x.at desc`)
    .limit(40);

  const seen = new Set<string>();
  const posters: string[] = [];
  for (const row of rows) {
    if (!row.posterPath || seen.has(row.posterPath)) continue;
    seen.add(row.posterPath);
    posters.push(row.posterPath);
    if (posters.length >= limit) break;
  }
  return posters;
}

export async function getClubQueue(clubId: string, limit = 50): Promise<QueueEntry[]> {
  const rows = await db
    .select({
      item: clubQueueItems,
      movie: movies,
      userId: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarAssetId: users.avatarAssetId,
    })
    .from(clubQueueItems)
    .innerJoin(movies, eq(movies.id, clubQueueItems.movieId))
    .innerJoin(users, eq(users.id, clubQueueItems.addedByUserId))
    .where(and(eq(clubQueueItems.clubId, clubId), isNull(clubQueueItems.removedAt)))
    .orderBy(desc(clubQueueItems.createdAt))
    .limit(limit);

  if (!rows.length) return [];
  const movieIds = rows.map((r) => r.movie.id);

  const [stateRows, screenedRows] = await Promise.all([
    db
      .select({
        movieId: userMovieState.movieId,
        watchlist: sql<number>`count(*) filter (where ${userMovieState.inWatchlist})::int`,
        watched: sql<number>`count(*) filter (where ${userMovieState.watched})::int`,
      })
      .from(userMovieState)
      .innerJoin(
        clubMembers,
        and(eq(clubMembers.userId, userMovieState.userId), eq(clubMembers.clubId, clubId), eq(clubMembers.status, 'active')),
      )
      .where(inArray(userMovieState.movieId, movieIds))
      .groupBy(userMovieState.movieId),
    db
      .select({ movieId: screenings.movieId })
      .from(screenings)
      .where(
        and(
          eq(screenings.clubId, clubId),
          inArray(screenings.movieId, movieIds),
          ne(screenings.status, 'cancelled'),
        ),
      ),
  ]);

  const stateByMovie = new Map(stateRows.map((r) => [r.movieId, r]));
  const screened = new Set(screenedRows.map((r) => r.movieId));

  return rows.map((row) => ({
    id: row.item.id,
    note: row.item.note,
    createdAt: row.item.createdAt,
    movie: row.movie,
    addedBy: {
      id: row.userId,
      username: row.username,
      displayName: row.displayName,
      avatarAssetId: row.avatarAssetId,
    },
    onWatchlistCount: stateByMovie.get(row.movie.id)?.watchlist ?? 0,
    watchedByCount: stateByMovie.get(row.movie.id)?.watched ?? 0,
    alreadyScreened: screened.has(row.movie.id),
  }));
}

/* -------------------------------------------------------------------------- */
/* Selection rounds                                                           */
/* -------------------------------------------------------------------------- */

export async function getActiveRound(clubId: string): Promise<SelectionRound | null> {
  const [row] = await db
    .select()
    .from(selectionRounds)
    .where(
      and(
        eq(selectionRounds.clubId, clubId),
        inArray(selectionRounds.status, ['draft', 'nominations_open', 'voting_open', 'winner_selected']),
      ),
    )
    .orderBy(desc(selectionRounds.createdAt))
    .limit(1);
  return row ?? null;
}

export async function getLatestRoundStart(clubId: string): Promise<Date | null> {
  const [row] = await db
    .select({ roundStartAt: selectionRounds.roundStartAt })
    .from(selectionRounds)
    .where(eq(selectionRounds.clubId, clubId))
    .orderBy(desc(selectionRounds.roundStartAt))
    .limit(1);
  return row?.roundStartAt ?? null;
}

export async function startRound(input: {
  clubId: string;
  userId: string;
  title: string | null;
  mode?: 'vote' | 'wheel';
  nominationLimitPerMember: number;
  nominationsCloseAt: Date | null;
  votingCloseAt: Date | null;
  theme?: {
    themeId: string | null;
    themeName: string | null;
    themeDescription: string | null;
    themeType: ThemeType | null;
    themeCriteria: ThemeCriteria | null;
  } | null;
}): Promise<SelectionRound> {
  await requireMembership(input.clubId, input.userId, 'admin');

  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: selectionRounds.id })
      .from(selectionRounds)
      .where(
        and(
          eq(selectionRounds.clubId, input.clubId),
          inArray(selectionRounds.status, ['draft', 'nominations_open', 'voting_open', 'winner_selected']),
        ),
      )
      .limit(1);
    if (existing.length) {
      throw new ConflictError('This club already has a round in progress.');
    }

    const [{ value: last } = { value: 0 }] = await tx
      .select({ value: sql<number>`coalesce(max(${selectionRounds.roundNumber}), 0)::int` })
      .from(selectionRounds)
      .where(eq(selectionRounds.clubId, input.clubId));

    const [round] = await tx
      .insert(selectionRounds)
      .values({
        clubId: input.clubId,
        roundNumber: last + 1,
        title: input.title,
        themeId: input.theme?.themeId ?? null,
        themeName: input.theme?.themeName ?? null,
        themeDescription: input.theme?.themeDescription ?? null,
        themeType: input.theme?.themeType ?? null,
        themeCriteria: input.theme?.themeCriteria ?? null,
        status: 'nominations_open',
        mode: input.mode ?? 'vote',
        nominationLimitPerMember: input.nominationLimitPerMember,
        nominationsCloseAt: input.nominationsCloseAt,
        votingCloseAt: input.votingCloseAt,
        createdByUserId: input.userId,
        roundStartAt: new Date(),
      })
      .returning();

    const activeMembers = await tx
      .select({ userId: clubMembers.userId })
      .from(clubMembers)
      .where(and(eq(clubMembers.clubId, input.clubId), eq(clubMembers.status, 'active')));
    if (activeMembers.length) {
      await tx.insert(selectionRoundParticipants).values(activeMembers.map((member) => ({
        roundId: round.id,
        userId: member.userId,
        participating: true,
        updatedByUserId: input.userId,
      })));
    }

    return round;
  });
}

export async function nominate(input: {
  roundId: string;
  userId: string;
  movieId: string;
  pitch: string | null;
  nominatedByUserId?: string;
}): Promise<void> {
  await db.transaction(async (tx) => {
    const round = await lockRound(input.roundId, tx);
    await requireMembership(round.clubId, input.userId, 'member', tx);
    await assertPickWindow(round);
    const nominatedByUserId = input.nominatedByUserId ?? input.userId;
    const [participant] = await tx.select({ participating: selectionRoundParticipants.participating })
      .from(selectionRoundParticipants)
      .where(and(eq(selectionRoundParticipants.roundId, input.roundId), eq(selectionRoundParticipants.userId, nominatedByUserId)))
      .limit(1);
    if (!participant?.participating) throw new ConflictError('That member is not participating in this selection.');
    if (nominatedByUserId !== input.userId) {
      await requireClubPermission(round.clubId, input.userId, 'submit_picks_for_others', tx);
      const target = await getMembership(round.clubId, nominatedByUserId, tx);
      if (!target || target.status !== 'active') throw new PermissionError('Choose an active club member.');
    }

    const [{ value: mine }] = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(nominations)
      .where(
        and(
          eq(nominations.roundId, input.roundId),
          eq(nominations.nominatedByUserId, nominatedByUserId),
          isNull(nominations.withdrawnAt),
        ),
      );
    if (mine >= round.nominationLimitPerMember) {
      throw new ValidationError(
        `You have already made all ${round.nominationLimitPerMember} of your picks for this round.`,
      );
    }

    await insertPick({ ...input, nominatedByUserId, submittedByUserId: input.userId }, round, tx);
  });
}

async function assertPickWindow(round: SelectionRound): Promise<void> {
  if (round.status !== 'nominations_open') {
    throw new ConflictError('Movie picks are closed for this round.');
  }
  if (round.picksClosedAt) {
    throw new ConflictError('An admin has closed picks for this round.');
  }
  if (round.nominationsCloseAt && round.nominationsCloseAt < new Date()) {
    throw new ConflictError('The time to pick a movie has ended.');
  }
}

async function insertPick(
  input: { roundId: string; userId: string; movieId: string; pitch: string | null; nominatedByUserId?: string; submittedByUserId?: string },
  round: SelectionRound,
  tx: DbOrTx,
): Promise<void> {
  const [duplicate] = await tx
    .select({ id: nominations.id, by: users.displayName })
    .from(nominations)
    .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
    .where(
      and(
        eq(nominations.roundId, input.roundId),
        eq(nominations.movieId, input.movieId),
        isNull(nominations.withdrawnAt),
      ),
    )
    .limit(1);
  if (duplicate) {
    throw new ConflictError(`${duplicate.by} already picked that movie for this round.`);
  }

  const alreadyScreened = await tx
    .select({ id: screenings.id })
    .from(screenings)
    .where(
      and(
        eq(screenings.clubId, round.clubId),
        eq(screenings.movieId, input.movieId),
        eq(screenings.status, 'completed'),
      ),
    )
    .limit(1);
  if (alreadyScreened.length) {
    throw new ConflictError('The club has already watched that movie together.');
  }

  await tx.insert(nominations).values({
    roundId: input.roundId,
    movieId: input.movieId,
    nominatedByUserId: input.nominatedByUserId ?? input.userId,
    submittedByUserId: input.submittedByUserId ?? input.userId,
    pitch: input.pitch,
  });
  await tx.insert(activityEvents).values({
    actorId: input.userId,
    type: 'club_movie_picked',
    clubId: round.clubId,
    movieId: input.movieId,
    visibility: 'private',
    targetUserId: (input.nominatedByUserId && input.nominatedByUserId !== input.userId) ? input.nominatedByUserId : null,
    metadata: { roundId: input.roundId, attributedUserId: input.nominatedByUserId ?? input.userId },
  });
}

/** Replace a member's pick atomically, so a failed replacement keeps the old pick. */
export async function replaceNomination(input: {
  nominationId: string;
  roundId: string;
  userId: string;
  movieId: string;
  pitch: string | null;
}): Promise<void> {
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(nominations)
      .where(
        and(
          eq(nominations.id, input.nominationId),
          eq(nominations.roundId, input.roundId),
          isNull(nominations.withdrawnAt),
        ),
      )
      .limit(1);
    if (!current) throw new NotFoundError('Your current pick is no longer available.');
    const round = await lockRound(input.roundId, tx);
    await requireMembership(round.clubId, input.userId, 'member', tx);
    if (current.nominatedByUserId !== input.userId && current.submittedByUserId !== input.userId) {
      throw new PermissionError('You can only change your own pick or a pick you entered for someone else.');
    }
    if (current.nominatedByUserId !== input.userId) {
      await requireClubPermission(round.clubId, input.userId, 'submit_picks_for_others', tx);
    }
    await assertPickWindow(round);

    await tx
      .update(nominations)
      .set({ withdrawnAt: new Date() })
      .where(eq(nominations.id, current.id));
    await insertPick({ ...input, nominatedByUserId: current.nominatedByUserId, submittedByUserId: input.userId }, round, tx);
  });
}

export async function withdrawNomination(nominationId: string, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [nomination] = await tx
      .select()
      .from(nominations)
      .where(eq(nominations.id, nominationId))
      .limit(1);
    if (!nomination) throw new NotFoundError('That pick is already gone.');
    const round = await lockRound(nomination.roundId, tx);
    const membership = await requireMembership(round.clubId, userId, 'member', tx);
    if (nomination.nominatedByUserId !== userId && nomination.submittedByUserId !== userId && membership.role === 'member') {
      throw new PermissionError('Only the person who picked this movie or entered it for someone else can remove it.');
    }
    await assertPickWindow(round);
    await tx.update(nominations).set({ withdrawnAt: new Date() }).where(eq(nominations.id, nominationId));
  });
}

async function picksAreComplete(round: SelectionRound, tx: DbOrTx): Promise<boolean> {
  const [{ value: members }] = await tx
    .select({ value: sql<number>`count(*)::int` })
    .from(selectionRoundParticipants)
    .where(and(eq(selectionRoundParticipants.roundId, round.id), eq(selectionRoundParticipants.participating, true)));
  const [{ value: picks }] = await tx
    .select({ value: sql<number>`count(*)::int` })
    .from(nominations)
    .where(and(eq(nominations.roundId, round.id), isNull(nominations.withdrawnAt)));
  return members > 0 && picks >= members * round.nominationLimitPerMember;
}

async function mayAdvanceFromPicks(round: SelectionRound, tx: DbOrTx): Promise<boolean> {
  if (round.picksClosedAt || (round.nominationsCloseAt && round.nominationsCloseAt <= new Date())) {
    const [{ value: total }] = await tx.select({ value: sql<number>`count(*)::int` }).from(nominations)
      .where(and(eq(nominations.roundId, round.id), isNull(nominations.withdrawnAt)));
    return total >= 2;
  }
  return await picksAreComplete(round, tx);
}

/** A manager with wheel permission can accept an expired or early-close roster. */
export async function closePicks(roundId: string, userId: string): Promise<SelectionRound> {
  return db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireClubPermission(round.clubId, userId, 'start_wheel', tx);
    if (round.status !== 'nominations_open') throw new ConflictError('This round is no longer collecting picks.');
    const [{ value: total }] = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(nominations)
      .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)));
    if (total < 2) throw new ValidationError('At least two movie picks are needed to continue.');
    const [updated] = await tx
      .update(selectionRounds)
      .set({ picksClosedAt: new Date(), updatedAt: new Date() })
      .where(eq(selectionRounds.id, roundId))
      .returning();
    return updated;
  });
}

export async function extendPickDeadline(roundId: string, userId: string, deadline: Date): Promise<SelectionRound> {
  if (deadline <= new Date()) throw new ValidationError('Choose a future pick deadline.');
  return db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireClubPermission(round.clubId, userId, 'extend_submission_deadline', tx);
    if (round.status !== 'nominations_open') throw new ConflictError('This round is no longer collecting picks.');
    const [updated] = await tx
      .update(selectionRounds)
      .set({ nominationsCloseAt: deadline, picksClosedAt: null, updatedAt: new Date() })
      .where(eq(selectionRounds.id, roundId))
      .returning();
    await tx.insert(activityEvents).values({
      actorId: userId,
      type: 'club_pick_deadline_extended',
      clubId: round.clubId,
      visibility: 'private',
      metadata: { roundId, deadline: deadline.toISOString() },
    });
    return updated;
  });
}

async function loadRound(roundId: string, tx: DbOrTx = db): Promise<SelectionRound> {
  const [round] = await tx.select().from(selectionRounds).where(eq(selectionRounds.id, roundId)).limit(1);
  if (!round) throw new NotFoundError('That round no longer exists.');
  return round;
}

/** Serialize round mutations so a pick cannot commit after a wheel/vote resolves. */
async function lockRound(roundId: string, tx: DbOrTx): Promise<SelectionRound> {
  const [round] = await tx.select().from(selectionRounds).where(eq(selectionRounds.id, roundId)).for('update').limit(1);
  if (!round) throw new NotFoundError('That round no longer exists.');
  return round;
}

/**
 * A round by id, scoped to its club.
 *
 * The reveal route needs this rather than `getActiveRound`: a round stops
 * being "active" the moment movie night is scheduled, but a member who has not
 * revealed yet still has to be able to watch — and anyone who has revealed can
 * replay it. Looking the round up directly keeps that possible for the life of
 * the round instead of only until someone books a date.
 */
export async function getClubRound(
  clubId: string,
  roundId: string,
): Promise<SelectionRound | null> {
  const [round] = await db
    .select()
    .from(selectionRounds)
    .where(and(eq(selectionRounds.id, roundId), eq(selectionRounds.clubId, clubId)))
    .limit(1);
  return round ?? null;
}

export async function openVoting(roundId: string, userId: string): Promise<SelectionRound> {
  return db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireMembership(round.clubId, userId, 'admin', tx);
    assertTransition(round.status, 'voting_open');

    const [{ value: total }] = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(nominations)
      .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)));
    if (total < 2) {
      throw new ValidationError('You need at least two movie picks before voting can open.');
    }
    if (!(await mayAdvanceFromPicks(round, tx))) {
      throw new ConflictError('Wait for every member to pick, or close the expired deadline first.');
    }

    const [updated] = await tx
      .update(selectionRounds)
      .set({ status: 'voting_open', updatedAt: new Date() })
      .where(eq(selectionRounds.id, roundId))
      .returning();
    return updated;
  });
}

export async function castVote(roundId: string, userId: string, nominationId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireMembership(round.clubId, userId, 'member', tx);
    if (round.status !== 'voting_open') throw new ConflictError('Voting is not open for this round.');
    if (round.votingCloseAt && round.votingCloseAt < new Date()) {
      throw new ConflictError('Voting has closed for this round.');
    }

    const [nomination] = await tx
      .select()
      .from(nominations)
      .where(
        and(
          eq(nominations.id, nominationId),
          eq(nominations.roundId, roundId),
          isNull(nominations.withdrawnAt),
        ),
      )
      .limit(1);
    if (!nomination) throw new NotFoundError('That nomination is not part of this round.');

    const [existing] = await tx
      .select()
      .from(votes)
      .where(and(eq(votes.roundId, roundId), eq(votes.userId, userId)))
      .limit(1);

    if (existing) {
      if (existing.nominationId === nominationId) return;
      await tx
        .update(nominations)
        .set({ voteCount: sql`greatest(${nominations.voteCount} - 1, 0)` })
        .where(eq(nominations.id, existing.nominationId));
      await tx.update(votes).set({ nominationId }).where(eq(votes.id, existing.id));
    } else {
      await tx.insert(votes).values({ roundId, userId, nominationId });
    }

    await tx
      .update(nominations)
      .set({ voteCount: sql`${nominations.voteCount} + 1` })
      .where(eq(nominations.id, nominationId));
  });
}

export type RoundResult = {
  round: SelectionRound;
  winner: { nominationId: string; movie: Movie; voteCount: number; nominatedBy: string } | null;
  tied: boolean;
};

/**
 * Closes voting and picks the winner. Ties break on earliest nomination by
 * default, which is deterministic and explainable — the alternative (random)
 * makes people feel cheated.
 */
export async function closeVoting(roundId: string, userId: string): Promise<RoundResult> {
  return db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireMembership(round.clubId, userId, 'admin', tx);
    assertTransition(round.status, 'winner_selected');

    const ranked = await tx
      .select({ nomination: nominations, movie: movies, by: users.displayName })
      .from(nominations)
      .innerJoin(movies, eq(movies.id, nominations.movieId))
      .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
      .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)))
      .orderBy(desc(nominations.voteCount), asc(nominations.createdAt));

    const top = ranked[0];
    if (!top) throw new ValidationError('This round has no nominations to choose from.');

    const tied = ranked.length > 1 && ranked[1].nomination.voteCount === top.nomination.voteCount;

    const [updated] = await tx
      .update(selectionRounds)
      .set({
        status: 'winner_selected',
        winnerNominationId: top.nomination.id,
        updatedAt: new Date(),
      })
      .where(eq(selectionRounds.id, roundId))
      .returning();

    await tx.insert(activityEvents).values({
      actorId: userId,
      type: 'club_movie_selected',
      clubId: round.clubId,
      movieId: top.movie.id,
      visibility: 'private',
      metadata: { roundId, voteCount: top.nomination.voteCount },
    });

    return {
      round: updated,
      winner: {
        nominationId: top.nomination.id,
        movie: top.movie,
        voteCount: top.nomination.voteCount,
        nominatedBy: top.by,
      },
      tied,
    };
  });
}

export type SpinResult = RoundResult & {
  /** Index of the winner in the wheel's segment order, so the client can animate to it. */
  winnerIndex: number;
  seed: string;
  alreadySpun: boolean;
  order: { nominationId: string; movieTitle: string }[];
};

/**
 * Spins the wheel.
 *
 * The randomness is server-side and the outcome is committed before the client
 * ever animates, so a spin cannot be re-rolled by refreshing, racing two tabs,
 * or calling the action twice — the second call returns the first result.
 * Only members with the scoped wheel permission may spin; the outcome remains a group ritual.
 */
export async function spinWheel(roundId: string, userId: string): Promise<SpinResult> {
  return db.transaction(async (tx) => {
    // Lock the round row so two concurrent spins serialise instead of racing.
    const [locked] = await tx
      .select()
      .from(selectionRounds)
      .where(eq(selectionRounds.id, roundId))
      .for('update')
      .limit(1);
    if (!locked) throw new NotFoundError('That round no longer exists.');

    await requireClubPermission(locked.clubId, userId, 'start_wheel', tx);
    if (locked.mode !== 'wheel') {
      throw new ConflictError('This round is decided by voting, not the wheel.');
    }

    // Segment order is stable (nomination order) so the reveal matches the wheel.
    const contenders = await tx
      .select({ nomination: nominations, movie: movies, by: users.displayName })
      .from(nominations)
      .innerJoin(movies, eq(movies.id, nominations.movieId))
      .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
      .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)))
      .orderBy(asc(nominations.createdAt));

    const order = contenders.map((c) => ({
      nominationId: c.nomination.id,
      movieTitle: c.movie.title,
    }));

    // Already spun: replay the stored outcome rather than picking again.
    if (locked.winnerNominationId && locked.spinSeed) {
      const index = order.findIndex((o) => o.nominationId === locked.winnerNominationId);
      const winner = contenders[index] ?? contenders[0];
      return {
        round: locked,
        winner: winner
          ? {
              nominationId: winner.nomination.id,
              movie: winner.movie,
              voteCount: 0,
              nominatedBy: winner.by,
            }
          : null,
        tied: false,
        winnerIndex: Math.max(index, 0),
        seed: locked.spinSeed,
        alreadySpun: true,
        order,
      };
    }

    if (contenders.length < 2) {
      throw new ValidationError('You need at least two movie picks before spinning.');
    }
    if (!(await mayAdvanceFromPicks(locked, tx))) {
      throw new ConflictError('Wait for every member to pick, or for an admin to close the expired deadline.');
    }
    assertTransition(locked.status, 'winner_selected');

    const winnerIndex = randomInt(0, contenders.length);
    const chosen = contenders[winnerIndex];
    const seed = randomBytes(8).toString('hex');

    const [updated] = await tx
      .update(selectionRounds)
      .set({
        status: 'winner_selected',
        winnerNominationId: chosen.nomination.id,
        spunAt: new Date(),
        spinSeed: seed,
        wheelResultMode: 'random',
        wheelResultOverriddenByUserId: null,
        updatedAt: new Date(),
      })
      // Guard against a concurrent spin that beat us to the commit.
      .where(and(eq(selectionRounds.id, roundId), isNull(selectionRounds.winnerNominationId)))
      .returning();

    if (!updated) {
      throw new ConflictError('Someone just spun the wheel — here is the result.');
    }

    await tx.insert(activityEvents).values({
      actorId: userId,
      type: 'club_movie_selected',
      clubId: locked.clubId,
      movieId: chosen.movie.id,
      visibility: 'private',
      metadata: { roundId, mode: 'wheel', contenders: contenders.length },
    });

    const club = await getClubById(locked.clubId, tx);
    await queueClubEmail(
      locked.clubId,
      'wheel_winner',
      `🎬 The wheel is ready in ${club.name}`,
      (member) => ({
        clubName: club.name,
        clubSlug: club.slug,
        movieTitle: chosen.movie.title,
        movieYear: chosen.movie.year,
        movieSlug: chosen.movie.slug,
        runtime: chosen.movie.runtime ? formatRuntime(chosen.movie.runtime) : null,
        nominatedBy: chosen.by,
        contenderCount: contenders.length,
        recipientName: member.displayName,
        selectionMovieLabel: roundMovieLabel(club.selectionCadence, locked.roundStartAt),
      }),
      // One winner email per member per round, however many times this is called.
      { dedupePrefix: `wheel:${roundId}`, preference: 'winnerSelected' },
      tx,
    );

    return {
      round: updated,
      winner: {
        nominationId: chosen.nomination.id,
        movie: chosen.movie,
        voteCount: 0,
        nominatedBy: chosen.by,
      },
      tied: false,
      winnerIndex,
      seed,
      alreadySpun: false,
      order,
    };
  });
}

/** A wheel-authorized member may replace the round's pool with a shared shortlist. */
export async function replaceWheelPool(roundId: string, clubId: string, userId: string, movieIds: string[]): Promise<void> {
  await db.transaction(async (tx) => {
    const [round] = await tx.select().from(selectionRounds).where(eq(selectionRounds.id, roundId)).for('update').limit(1);
    if (!round) throw new NotFoundError('That round no longer exists.');
    if (round.clubId !== clubId) throw new NotFoundError('That round is not part of this club.');
    await requireClubPermission(round.clubId, userId, 'start_wheel', tx);
    if (round.mode !== 'wheel' || round.status !== 'nominations_open' || round.winnerNominationId) {
      throw new ConflictError('The wheel pool can only be edited before the wheel is spun.');
    }
    const uniqueIds = [...new Set(movieIds)];
    if (uniqueIds.length < 2 || uniqueIds.length > 20 || uniqueIds.length !== movieIds.length) {
      throw new ValidationError('Choose between 2 and 20 different movies.');
    }
    const found = await tx.select({ id: movies.id }).from(movies).where(inArray(movies.id, uniqueIds));
    if (found.length !== uniqueIds.length) throw new NotFoundError('One of those movies is no longer available.');
    const alreadyScreened = await tx.select({ movieId: screenings.movieId }).from(screenings)
      .where(and(eq(screenings.clubId, round.clubId), eq(screenings.status, 'completed'), inArray(screenings.movieId, uniqueIds)));
    if (alreadyScreened.length) throw new ConflictError('Remove movies the club has already watched together.');

    const now = new Date();
    await tx.update(nominations).set({ withdrawnAt: now })
      .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)));
    await tx.insert(nominations).values(uniqueIds.map((movieId) => ({
      roundId,
      movieId,
      nominatedByUserId: userId,
      submittedByUserId: userId,
      pitch: null,
      createdAt: now,
    })));
    await tx.update(selectionRounds).set({
      picksClosedAt: now,
      wheelPoolOverriddenByUserId: userId,
      updatedAt: now,
    }).where(eq(selectionRounds.id, roundId));
  });
}

/** Set a manual result before the wheel or correct a resolved wheel result. */
export async function setWheelWinnerManually(roundId: string, clubId: string, userId: string, nominationId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [round] = await tx.select().from(selectionRounds).where(eq(selectionRounds.id, roundId)).for('update').limit(1);
    if (!round) throw new NotFoundError('That round no longer exists.');
    if (round.clubId !== clubId) throw new NotFoundError('That round is not part of this club.');
    await requireClubPermission(round.clubId, userId, 'start_wheel', tx);
    if (round.mode !== 'wheel') throw new ConflictError('This round does not use a wheel.');
    if (round.status === 'completed') {
      throw new ConflictError('A movie night cannot be changed after it has been marked watched.');
    }
    const correctingResolvedResult = Boolean(round.winnerNominationId) &&
      ['winner_selected', 'screening_scheduled'].includes(round.status);
    if (!correctingResolvedResult && (round.status !== 'nominations_open' || round.winnerNominationId)) {
      throw new ConflictError('A result can only be set before the wheel is spun or corrected after it is resolved.');
    }
    if (!correctingResolvedResult && !(await mayAdvanceFromPicks(round, tx))) {
      throw new ConflictError('Wait for everyone to pick, or close the picks before setting a result.');
    }
    const contenders = await tx.select({ id: nominations.id })
      .from(nominations)
      .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)));
    if (contenders.length < 2) throw new ValidationError('Choose from at least two movie picks.');
    if (!contenders.some((item) => item.id === nominationId)) throw new NotFoundError('That movie is no longer in the wheel pool.');

    const now = new Date();
    if (correctingResolvedResult) {
      if (round.winnerNominationId === nominationId) throw new ValidationError('That movie is already the result.');
      await tx.update(selectionRounds).set({
        winnerNominationId: nominationId,
        wheelResultMode: 'manual',
        wheelResultOverriddenByUserId: userId,
        updatedAt: now,
      }).where(eq(selectionRounds.id, roundId));
      const [chosen] = await tx.select({ movieId: nominations.movieId, movie: movies })
        .from(nominations)
        .innerJoin(movies, eq(movies.id, nominations.movieId))
        .where(eq(nominations.id, nominationId)).limit(1);
      if (!chosen) throw new NotFoundError('That movie is no longer in the wheel pool.');
      await tx.update(screeningPolls).set({ movieId: chosen.movieId }).where(eq(screeningPolls.roundId, roundId));
      await tx.update(screenings).set({ movieId: chosen.movieId }).where(and(
        eq(screenings.roundId, roundId),
        ne(screenings.status, 'cancelled'),
      ));
      await tx.insert(activityEvents).values({
        actorId: userId,
        type: 'club_movie_selected',
        clubId: round.clubId,
        movieId: chosen.movieId,
        visibility: 'private',
        metadata: { roundId, mode: 'wheel', result: 'manual_override', previousNominationId: round.winnerNominationId },
      });
      return true;
    }
    assertTransition(round.status, 'winner_selected');
    const [updated] = await tx.update(selectionRounds).set({
      status: 'winner_selected',
      winnerNominationId: nominationId,
      spunAt: now,
      spinSeed: randomBytes(8).toString('hex'),
      wheelResultMode: 'manual',
      wheelResultOverriddenByUserId: userId,
      updatedAt: now,
    }).where(and(eq(selectionRounds.id, roundId), isNull(selectionRounds.winnerNominationId))).returning();
    if (!updated) throw new ConflictError('Someone has already set the result.');

    const [chosen] = await tx.select({ movie: movies, by: users.displayName })
      .from(nominations)
      .innerJoin(movies, eq(movies.id, nominations.movieId))
      .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
      .where(eq(nominations.id, nominationId)).limit(1);
    if (chosen) {
      await tx.insert(activityEvents).values({
        actorId: userId,
        type: 'club_movie_selected',
        clubId: round.clubId,
        movieId: chosen.movie.id,
        visibility: 'private',
        metadata: { roundId, mode: 'wheel', result: 'manual' },
      });
      const club = await getClubById(round.clubId, tx);
      await queueClubEmail(
        round.clubId,
        'wheel_winner',
        `🎬 The wheel is ready to reveal in ${club.name}`,
        (member) => ({
          clubName: club.name,
          clubSlug: club.slug,
          movieTitle: chosen.movie.title,
          movieYear: chosen.movie.year,
          movieSlug: chosen.movie.slug,
          runtime: chosen.movie.runtime ? formatRuntime(chosen.movie.runtime) : null,
          nominatedBy: chosen.by,
          contenderCount: contenders.length,
          recipientName: member.displayName,
          selectionMovieLabel: roundMovieLabel(club.selectionCadence, round.roundStartAt),
        }),
        { dedupePrefix: `wheel:${roundId}`, preference: 'winnerSelected' },
        tx,
      );
    }
    return false;
  });
}

/** Full pool for the authorized wheel manager; ordinary members keep sealed-pick behavior. */
export async function getWheelPoolForManager(roundId: string, userId: string) {
  const round = await loadRound(roundId);
  await requireClubPermission(round.clubId, userId, 'start_wheel');
  const rows = await db.select({ nomination: nominations, movie: movies, user: users })
    .from(nominations)
    .innerJoin(movies, eq(movies.id, nominations.movieId))
    .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
    .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)))
    .orderBy(asc(nominations.createdAt), asc(nominations.id));
  return rows.map((row) => ({
    nominationId: row.nomination.id,
    movieId: row.movie.id,
    providerId: row.movie.providerId,
    movie: { slug: row.movie.slug, title: row.movie.title, year: row.movie.year, posterPath: row.movie.posterPath, backdropPath: row.movie.backdropPath, runtime: row.movie.runtime },
    nominatedBy: { id: row.user.id, displayName: row.user.displayName, username: row.user.username, avatarAssetId: row.user.avatarAssetId },
  }));
}

export type WheelRevealMethod = 'animated' | 'skipped';
export type WheelRevealPayload = {
  roundId: string;
  winnerIndex: number;
  seed: string;
  order: { nominationId: string; movie: Pick<Movie, 'slug' | 'title' | 'year' | 'posterPath' | 'backdropPath' | 'runtime'>; nominatedBy: { id: string; displayName: string; username: string; avatarAssetId: string | null } }[];
  winner: (Pick<Movie, 'slug' | 'title' | 'year' | 'posterPath' | 'backdropPath' | 'runtime'> & { nominationId: string; nominatedBy: { id: string; displayName: string; username: string; avatarAssetId: string | null } }) | null;
  revealed: boolean;
  reactions: { reaction: string; count: number; mine: boolean }[];
};

async function buildWheelRevealPayload(roundId: string, userId: string, tx: DbOrTx = db): Promise<WheelRevealPayload> {
  const round = await loadRound(roundId, tx);
  await requireMembership(round.clubId, userId, 'member', tx);
  if (round.mode !== 'wheel' || !round.winnerNominationId || !round.spinSeed) throw new ConflictError('This wheel is not ready to reveal.');
  const rows = await tx.select({ nomination: nominations, movie: movies, user: users })
    .from(nominations)
    .innerJoin(movies, eq(movies.id, nominations.movieId))
    .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
    .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)))
    .orderBy(asc(nominations.createdAt), asc(nominations.id));
  const order = rows.map((row) => ({ nominationId: row.nomination.id, movie: { slug: row.movie.slug, title: row.movie.title, year: row.movie.year, posterPath: row.movie.posterPath, backdropPath: row.movie.backdropPath, runtime: row.movie.runtime }, nominatedBy: { id: row.user.id, displayName: row.user.displayName, username: row.user.username, avatarAssetId: row.user.avatarAssetId } }));
  const winnerIndex = Math.max(order.findIndex((item) => item.nominationId === round.winnerNominationId), 0);
  const [reveal] = await tx.select().from(selectionRoundReveals).where(and(eq(selectionRoundReveals.roundId, roundId), eq(selectionRoundReveals.userId, userId))).limit(1);
  const reactionRows = await tx.select({ reaction: selectionRoundReactions.reaction, userId: selectionRoundReactions.userId }).from(selectionRoundReactions).where(eq(selectionRoundReactions.roundId, roundId));
  const counts = new Map<string, number>();
  reactionRows.forEach((row) => counts.set(row.reaction, (counts.get(row.reaction) ?? 0) + 1));
  const reactions = ['love', 'excited', 'curious'].map((reaction) => ({ reaction, count: counts.get(reaction) ?? 0, mine: reactionRows.some((row) => row.userId === userId && row.reaction === reaction) }));
  const winner = order[winnerIndex] ? { ...order[winnerIndex].movie, nominationId: order[winnerIndex].nominationId, nominatedBy: order[winnerIndex].nominatedBy } : null;
  return { roundId, winnerIndex, seed: round.spinSeed, order, winner, revealed: Boolean(reveal), reactions };
}

export async function getWheelRevealState(roundId: string, userId: string): Promise<Pick<WheelRevealPayload, 'roundId' | 'revealed' | 'reactions'> & { spun: boolean; winner: WheelRevealPayload['winner'] }> {
  const round = await loadRound(roundId);
  await requireMembership(round.clubId, userId, 'member');
  const [reveal] = await db.select().from(selectionRoundReveals).where(and(eq(selectionRoundReveals.roundId, roundId), eq(selectionRoundReveals.userId, userId))).limit(1);
  if (!round.winnerNominationId || !round.spinSeed) return { roundId, spun: false, revealed: false, winner: null, reactions: [] };
  const payload = await buildWheelRevealPayload(roundId, userId);
  return { roundId, spun: true, revealed: Boolean(reveal), winner: payload.revealed ? payload.winner : null, reactions: payload.revealed ? payload.reactions : [] };
}

export async function beginWheelReveal(roundId: string, userId: string): Promise<WheelRevealPayload> {
  return buildWheelRevealPayload(roundId, userId);
}

export async function completeWheelReveal(roundId: string, userId: string, method: WheelRevealMethod): Promise<void> {
  const round = await loadRound(roundId);
  await requireMembership(round.clubId, userId, 'member');
  if (round.mode !== 'wheel' || !round.winnerNominationId) throw new ConflictError('This wheel is not ready to reveal.');
  await db.insert(selectionRoundReveals).values({ roundId, userId, method }).onConflictDoNothing();
}

export async function setRoundReaction(roundId: string, userId: string, reaction: string | null): Promise<void> {
  const round = await loadRound(roundId);
  await requireMembership(round.clubId, userId, 'member');
  if (!round.winnerNominationId) throw new ConflictError('Reveal the selected movie before reacting.');
  const [reveal] = await db.select({ userId: selectionRoundReveals.userId })
    .from(selectionRoundReveals)
    .where(and(eq(selectionRoundReveals.roundId, roundId), eq(selectionRoundReveals.userId, userId)))
    .limit(1);
  if (!reveal) throw new ConflictError('Reveal the selected movie before reacting.');
  if (reaction === null) {
    await db.delete(selectionRoundReactions).where(and(eq(selectionRoundReactions.roundId, roundId), eq(selectionRoundReactions.userId, userId)));
    return;
  }
  if (!['love', 'excited', 'curious'].includes(reaction)) throw new ValidationError('Choose a supported reaction.');
  await db.insert(selectionRoundReactions).values({ roundId, userId, reaction, updatedAt: new Date() }).onConflictDoUpdate({ target: [selectionRoundReactions.roundId, selectionRoundReactions.userId], set: { reaction, updatedAt: new Date() } });
}

export async function cancelRound(roundId: string, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const round = await lockRound(roundId, tx);
    await requireMembership(round.clubId, userId, 'admin', tx);
    assertTransition(round.status, 'cancelled');
    await tx
      .update(selectionRounds)
      .set({ status: 'cancelled', cancelledAt: new Date(), updatedAt: new Date() })
      .where(eq(selectionRounds.id, roundId));
  });
}

export type NominationView = {
  id: string;
  movie: Movie;
  pitch: string | null;
  voteCount: number;
  nominatedBy: { id: string; username: string; displayName: string; avatarAssetId: string | null };
  votedByViewer: boolean;
};

/**
 * Vote totals stay hidden until the round closes — or until the viewer has voted
 * and the round is over. Hiding is done here, not in the component, so the
 * numbers never reach the client early.
 */
export async function getRoundNominations(
  roundId: string,
  viewerId: string | null,
): Promise<{
  nominations: NominationView[];
  totalsVisible: boolean;
  viewerVoted: boolean;
  nominationCount: number;
  memberPickCounts: Record<string, number>;
  contendersVisible: boolean;
}> {
  const round = await loadRound(roundId);
  const membership = await getMembership(round.clubId, viewerId);
  const isActiveMember = membership?.status === 'active';
  const roundIsResolved =
    round.status === 'winner_selected' ||
    round.status === 'screening_scheduled' ||
    round.status === 'completed';
  const totalsVisible = isActiveMember && roundIsResolved;

  const rows = await db
    .select({
      nomination: nominations,
      movie: movies,
      userId: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarAssetId: users.avatarAssetId,
    })
    .from(nominations)
    .innerJoin(movies, eq(movies.id, nominations.movieId))
    .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
    .where(and(eq(nominations.roundId, roundId), isNull(nominations.withdrawnAt)))
    .orderBy(totalsVisible ? desc(nominations.voteCount) : asc(nominations.createdAt));

  const activeMembers = await db
    .select({ userId: selectionRoundParticipants.userId })
    .from(selectionRoundParticipants)
    .where(and(eq(selectionRoundParticipants.roundId, round.id), eq(selectionRoundParticipants.participating, true)));
  const activeMemberIds = new Set(activeMembers.map((member) => member.userId));
  const memberPickCounts = rows.reduce<Record<string, number>>((counts, row) => {
    if (activeMemberIds.has(row.userId)) counts[row.userId] = (counts[row.userId] ?? 0) + 1;
    return counts;
  }, {});
  const allMembersPicked =
    activeMembers.length > 0 &&
    activeMembers.every((member) => (memberPickCounts[member.userId] ?? 0) >= round.nominationLimitPerMember);
  // Vote contenders stay sealed until voting opens. The wheel is the reveal,
  // so its contenders are available only once it is actually ready to spin.
  const contendersVisible = Boolean(
    isActiveMember &&
      (roundIsResolved ||
        round.status === 'voting_open' ||
        (round.mode === 'wheel' && round.status === 'nominations_open' && (allMembersPicked || Boolean(round.picksClosedAt)))),
  );

  const viewerVote = viewerId && isActiveMember
    ? await db
        .select({ nominationId: votes.nominationId })
        .from(votes)
        .where(and(eq(votes.roundId, roundId), eq(votes.userId, viewerId)))
        .limit(1)
    : [];

  return {
    totalsVisible,
    viewerVoted: viewerVote.length > 0,
    nominationCount: isActiveMember ? rows.length : 0,
    memberPickCounts: isActiveMember ? memberPickCounts : {},
    contendersVisible,
    nominations: (contendersVisible ? rows : isActiveMember ? rows.filter((row) => row.userId === viewerId) : []).map((row) => ({
      id: row.nomination.id,
      movie: row.movie,
      pitch: row.nomination.pitch,
      voteCount: totalsVisible ? row.nomination.voteCount : 0,
      nominatedBy: {
        id: row.userId,
        username: row.username,
        displayName: row.displayName,
        avatarAssetId: row.avatarAssetId,
      },
      votedByViewer: viewerVote[0]?.nominationId === row.nomination.id,
    })),
  };
}

/* -------------------------------------------------------------------------- */
/* Screenings                                                                 */
/* -------------------------------------------------------------------------- */

export type ScreeningPollView = {
  id: string;
  status: 'open' | 'closed' | 'cancelled';
  roundId: string;
  movieId: string;
  options: {
    id: string;
    startsAt: Date;
    yes: number;
    maybe: number;
    no: number;
    viewerResponse: 'yes' | 'maybe' | 'no' | null;
  }[];
};

export async function getScreeningPoll(
  roundId: string,
  viewerId: string,
): Promise<ScreeningPollView | null> {
  const round = await loadRound(roundId);
  await requireMembership(round.clubId, viewerId);

  const [poll] = await db
    .select()
    .from(screeningPolls)
    .where(eq(screeningPolls.roundId, roundId))
    .orderBy(desc(screeningPolls.createdAt))
    .limit(1);
  if (!poll) return null;

  const rows = await db
    .select({
      option: screeningPollOptions,
      responseUserId: screeningPollResponses.userId,
      availability: screeningPollResponses.availability,
    })
    .from(screeningPollOptions)
    .leftJoin(screeningPollResponses, eq(screeningPollResponses.optionId, screeningPollOptions.id))
    .where(eq(screeningPollOptions.pollId, poll.id))
    .orderBy(asc(screeningPollOptions.sortOrder), asc(screeningPollOptions.startsAt));

  const options = new Map<string, ScreeningPollView['options'][number]>();
  for (const row of rows) {
    const option = options.get(row.option.id) ?? {
      id: row.option.id,
      startsAt: row.option.startsAt,
      yes: 0,
      maybe: 0,
      no: 0,
      viewerResponse: null,
    };
    if (row.availability) option[row.availability] += 1;
    if (row.responseUserId === viewerId) option.viewerResponse = row.availability;
    options.set(row.option.id, option);
  }

  return {
    id: poll.id,
    status: poll.status,
    roundId: poll.roundId,
    movieId: poll.movieId,
    options: [...options.values()],
  };
}

export async function createScreeningPoll(input: {
  clubId: string;
  roundId: string;
  userId: string;
  startsAt: Date[];
}): Promise<string> {
  await requireClubPermission(input.clubId, input.userId, 'edit_movie_night');
  const round = await loadRound(input.roundId);
  if (round.clubId !== input.clubId || round.status !== 'winner_selected' || !round.winnerNominationId) {
    throw new ConflictError('Choose a winning film before asking for availability.');
  }
  const uniqueTimes = [...new Map(input.startsAt.map((date) => [date.toISOString(), date])).values()];
  if (uniqueTimes.length < 2 || uniqueTimes.length > 8) {
    throw new ValidationError('Offer between two and eight different times.');
  }
  if (uniqueTimes.some((date) => date.getTime() <= Date.now())) {
    throw new ValidationError('Poll times must be in the future.');
  }

  const [winner] = await db
    .select({ movieId: nominations.movieId })
    .from(nominations)
    .where(and(eq(nominations.id, round.winnerNominationId), eq(nominations.roundId, round.id)))
    .limit(1);
  if (!winner) throw new ConflictError('The winning film is no longer available.');

  return db.transaction(async (tx) => {
    const [poll] = await tx
      .insert(screeningPolls)
      .values({
        clubId: input.clubId,
        roundId: input.roundId,
        movieId: winner.movieId,
        timezone: CLUB_TIME_ZONE,
        createdByUserId: input.userId,
      })
      .returning({ id: screeningPolls.id });
    await tx.insert(screeningPollOptions).values(
      uniqueTimes.map((startsAt, sortOrder) => ({ pollId: poll.id, startsAt, sortOrder })),
    );
    return poll.id;
  });
}

export async function respondToScreeningPoll(input: {
  pollId: string;
  optionId: string;
  userId: string;
  availability: 'yes' | 'maybe' | 'no';
}): Promise<void> {
  const [row] = await db
    .select({ poll: screeningPolls, optionId: screeningPollOptions.id })
    .from(screeningPolls)
    .innerJoin(screeningPollOptions, eq(screeningPollOptions.pollId, screeningPolls.id))
    .where(and(eq(screeningPolls.id, input.pollId), eq(screeningPollOptions.id, input.optionId)))
    .limit(1);
  if (!row) throw new NotFoundError('That time is no longer available.');
  await requireMembership(row.poll.clubId, input.userId);
  if (row.poll.status !== 'open') throw new ConflictError('This availability poll is closed.');

  await db
    .insert(screeningPollResponses)
    .values({
      optionId: input.optionId,
      userId: input.userId,
      availability: input.availability,
      respondedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [screeningPollResponses.optionId, screeningPollResponses.userId],
      set: { availability: input.availability, respondedAt: new Date() },
    });
}

export async function cancelScreeningPoll(pollId: string, userId: string): Promise<void> {
  const [poll] = await db.select().from(screeningPolls).where(eq(screeningPolls.id, pollId)).limit(1);
  if (!poll) throw new NotFoundError('That availability poll no longer exists.');
  await requireClubPermission(poll.clubId, userId, 'edit_movie_night');
  await db
    .update(screeningPolls)
    .set({ status: 'cancelled', closedAt: new Date() })
    .where(and(eq(screeningPolls.id, pollId), eq(screeningPolls.status, 'open')));
}

type ScheduleScreeningInput = {
  clubId: string;
  userId: string;
  movieId: string;
  roundId: string | null;
  scheduledAt: Date;
  location: string | null;
  watchLink: string | null;
  notes: string | null;
};

async function scheduleScreeningRecord(
  input: ScheduleScreeningInput,
  tx: DbOrTx,
): Promise<Screening> {
  await requireClubPermission(input.clubId, input.userId, 'edit_movie_night', tx);
  if (input.roundId) {
    const round = await loadRound(input.roundId, tx);
    if (round.clubId !== input.clubId) throw new NotFoundError('That round no longer exists.');
    assertTransition(round.status, 'screening_scheduled');
    await tx
      .update(selectionRounds)
      .set({ status: 'screening_scheduled', updatedAt: new Date() })
      .where(eq(selectionRounds.id, input.roundId));
  }

  const [screening] = await tx
    .insert(screenings)
    .values({
      clubId: input.clubId,
      roundId: input.roundId,
      movieId: input.movieId,
      scheduledAt: input.scheduledAt,
      timezone: CLUB_TIME_ZONE,
      location: input.location,
      watchLink: input.watchLink,
      notes: input.notes,
      createdByUserId: input.userId,
    })
    .returning();

  await tx
    .update(clubQueueItems)
    .set({ removedAt: new Date() })
    .where(and(eq(clubQueueItems.clubId, input.clubId), eq(clubQueueItems.movieId, input.movieId)));
  await tx.insert(activityEvents).values({
    actorId: input.userId,
    type: 'club_screening_scheduled',
    clubId: input.clubId,
    movieId: input.movieId,
    screeningId: screening.id,
    visibility: 'private',
  });
  return screening;
}

export async function scheduleScreening(input: ScheduleScreeningInput): Promise<Screening> {
  return db.transaction((tx) => scheduleScreeningRecord(input, tx));
}

export async function confirmScreeningPollOption(input: {
  pollId: string;
  optionId: string;
  userId: string;
}): Promise<Screening> {
  const [candidate] = await db
    .select({ poll: screeningPolls, startsAt: screeningPollOptions.startsAt })
    .from(screeningPolls)
    .innerJoin(screeningPollOptions, eq(screeningPollOptions.pollId, screeningPolls.id))
    .where(and(eq(screeningPolls.id, input.pollId), eq(screeningPollOptions.id, input.optionId)))
    .limit(1);
  if (!candidate) throw new NotFoundError('That time is no longer available.');
  await requireClubPermission(candidate.poll.clubId, input.userId, 'edit_movie_night');

  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(screeningPolls)
      .set({ status: 'closed', closedAt: new Date() })
      .where(and(eq(screeningPolls.id, input.pollId), eq(screeningPolls.status, 'open')))
      .returning({ id: screeningPolls.id });
    if (!claimed) throw new ConflictError('This poll has already been closed.');
    return scheduleScreeningRecord(
      {
        clubId: candidate.poll.clubId,
        userId: input.userId,
        movieId: candidate.poll.movieId,
        roundId: candidate.poll.roundId,
        scheduledAt: candidate.startsAt,
        location: null,
        watchLink: null,
        notes: null,
      },
      tx,
    );
  });
}

export async function updateScreening(
  screeningId: string,
  userId: string,
  patch: Partial<{
    scheduledAt: Date;
    location: string | null;
    watchLink: string | null;
    inviteLink: string | null;
    notes: string | null;
  }>,
): Promise<Screening> {
  const screening = await getScreeningById(screeningId);
  await requireClubPermission(screening.clubId, userId, 'edit_movie_night');
  const [updated] = await db
    .update(screenings)
    .set(patch)
    .where(eq(screenings.id, screeningId))
    .returning();
  return updated;
}

export async function cancelScreening(screeningId: string, userId: string): Promise<void> {
  const screening = await getScreeningById(screeningId);
  await requireClubPermission(screening.clubId, userId, 'edit_movie_night');
  await db.transaction(async (tx) => {
    await tx
      .update(screenings)
      .set({ status: 'cancelled', cancelledAt: new Date() })
      .where(eq(screenings.id, screeningId));
    if (screening.roundId) {
      await tx
        .update(selectionRounds)
        .set({ status: 'cancelled', cancelledAt: new Date() })
        .where(eq(selectionRounds.id, screening.roundId));
    }
  });
}

export async function getScreeningById(id: string, tx: DbOrTx = db): Promise<Screening> {
  const [row] = await tx.select().from(screenings).where(eq(screenings.id, id)).limit(1);
  if (!row) throw new NotFoundError('That screening no longer exists.');
  return row;
}

export async function setRsvp(
  screeningId: string,
  userId: string,
  rsvp: 'going' | 'maybe' | 'cant',
): Promise<void> {
  const screening = await getScreeningById(screeningId);
  await requireMembership(screening.clubId, userId);
  await db.transaction(async (tx) => {
    await tx
      .insert(attendances)
      .values({ screeningId, userId, rsvp, respondedAt: new Date() })
      .onConflictDoUpdate({
        target: [attendances.screeningId, attendances.userId],
        set: { rsvp, respondedAt: new Date() },
      });
    if (rsvp === 'going') {
      await tx.insert(activityEvents).values({
        actorId: userId,
        type: 'club_screening_rsvp',
        clubId: screening.clubId,
        movieId: screening.movieId,
        screeningId,
        visibility: 'private',
      });
    }
  });
}

export async function confirmAttendance(
  screeningId: string,
  userId: string,
  attended: boolean,
): Promise<void> {
  const screening = await getScreeningById(screeningId);
  await requireMembership(screening.clubId, userId);

  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(attendances)
      .where(and(eq(attendances.screeningId, screeningId), eq(attendances.userId, userId)))
      .limit(1);

    await tx
      .insert(attendances)
      .values({ screeningId, userId, attended, confirmedAt: new Date() })
      .onConflictDoUpdate({
        target: [attendances.screeningId, attendances.userId],
        set: { attended, confirmedAt: new Date() },
      });

    const delta = (attended ? 1 : 0) - (before?.attended ? 1 : 0);
    if (delta !== 0) {
      await tx
        .update(screenings)
        .set({ attendeeCount: sql`greatest(${screenings.attendeeCount} + ${delta}, 0)` })
        .where(eq(screenings.id, screeningId));
    }
  });
}

/**
 * Marks a screening done. Completing it is what turns a plan into a permanent
 * record: it closes the round, bumps club history, and opens the blind-rating
 * and discussion phase.
 */
export async function completeScreening(screeningId: string, userId: string): Promise<Screening> {
  return db.transaction(async (tx) => {
    const screening = await getScreeningById(screeningId, tx);
    await requireMembership(screening.clubId, userId, 'admin', tx);
    if (screening.status === 'completed') return screening;
    if (screening.status === 'cancelled') {
      throw new ConflictError('That screening was cancelled.');
    }

    const [updated] = await tx
      .update(screenings)
      .set({ status: 'completed', completedAt: new Date() })
      .where(eq(screenings.id, screeningId))
      .returning();

    if (screening.roundId) {
      const round = await loadRound(screening.roundId, tx);
      if (canTransition(round.status, 'completed')) {
        await tx
          .update(selectionRounds)
          .set({ status: 'completed', completedAt: new Date(), updatedAt: new Date() })
          .where(eq(selectionRounds.id, screening.roundId));
      }
    }

    await tx
      .update(clubs)
      .set({ screeningCount: sql`${clubs.screeningCount} + 1` })
      .where(eq(clubs.id, screening.clubId));

    await tx.insert(activityEvents).values({
      actorId: userId,
      type: 'club_screening_completed',
      clubId: screening.clubId,
      movieId: screening.movieId,
      screeningId: screening.id,
      visibility: 'private',
    });

    return updated;
  });
}

/* -------------------------------------------------------------------------- */
/* Blind club ratings                                                         */
/* -------------------------------------------------------------------------- */

export async function submitClubRating(
  screeningId: string,
  userId: string,
  rating: number,
): Promise<void> {
  if (!Number.isInteger(rating) || rating < 1 || rating > 10) {
    throw new ValidationError('Pick a rating between half a star and five.');
  }
  await db.transaction(async (tx) => {
    const screening = await getScreeningById(screeningId, tx);
    await requireMembership(screening.clubId, userId, 'member', tx);
    if (screening.status !== 'completed') {
      throw new ConflictError('Ratings open after an admin marks this movie night watched.');
    }

    const [existing] = await tx
      .select()
      .from(clubRatings)
      .where(and(eq(clubRatings.screeningId, screeningId), eq(clubRatings.userId, userId)))
      .limit(1);

    if (existing) {
      await tx
        .update(clubRatings)
        .set({ rating, updatedAt: new Date() })
        .where(eq(clubRatings.id, existing.id));
      await tx
        .update(screenings)
        .set({ groupRatingSum: sql`${screenings.groupRatingSum} + ${rating - existing.rating}` })
        .where(eq(screenings.id, screeningId));
    } else {
      await tx.insert(clubRatings).values({ screeningId, userId, rating });
      const [updatedScreening] = await tx
        .update(screenings)
        .set({
          groupRatingSum: sql`${screenings.groupRatingSum} + ${rating}`,
          groupRatingCount: sql`${screenings.groupRatingCount} + 1`,
        })
        .where(eq(screenings.id, screeningId))
        .returning({ groupRatingSum: screenings.groupRatingSum, groupRatingCount: screenings.groupRatingCount });
      await tx.insert(activityEvents).values({
        actorId: userId,
        type: 'club_rating_submitted',
        clubId: screening.clubId,
        movieId: screening.movieId,
        screeningId,
        visibility: 'private',
      });

      const [{ value: memberCount }] = await tx
        .select({ value: sql<number>`count(*)::int` })
        .from(clubMembers)
        .where(and(eq(clubMembers.clubId, screening.clubId), eq(clubMembers.status, 'active')));
      if (updatedScreening.groupRatingCount >= memberCount && memberCount > 0) {
        const [alreadyRevealed] = await tx
          .select({ id: activityEvents.id })
          .from(activityEvents)
          .where(and(eq(activityEvents.screeningId, screeningId), eq(activityEvents.type, 'club_ratings_revealed')))
          .limit(1);
        if (!alreadyRevealed) {
          await tx.insert(activityEvents).values({
            actorId: userId,
            type: 'club_ratings_revealed',
            clubId: screening.clubId,
            movieId: screening.movieId,
            screeningId,
            visibility: 'private',
          });
        }
      }
    }
  });
}

export type ClubRatingsView = {
  revealed: boolean;
  viewerRating: number | null;
  average: number | null;
  count: number;
  spread: { user: { username: string; displayName: string; avatarAssetId: string | null }; rating: number }[];
  pendingMembers: number;
};

/**
 * Blind by default. Until you have submitted a score you get the count of
 * ratings in and nothing else — no average to anchor on, no individual scores.
 * A club can turn this off in its settings, in which case everything is visible
 * immediately.
 */
export async function getClubRatings(
  screeningId: string,
  viewerId: string | null,
): Promise<ClubRatingsView> {
  const screening = await getScreeningById(screeningId);
  const club = await getClubById(screening.clubId);
  const rows = await db
    .select({
      rating: clubRatings.rating,
      username: users.username,
      displayName: users.displayName,
      avatarAssetId: users.avatarAssetId,
      userId: users.id,
    })
    .from(clubRatings)
    .innerJoin(users, eq(users.id, clubRatings.userId))
    .where(eq(clubRatings.screeningId, screeningId))
    .orderBy(desc(clubRatings.rating));

  const viewerRating = rows.find((r) => r.userId === viewerId)?.rating ?? null;
  const revealed = !club.blindRatingsEnabled || viewerRating !== null;

  const [{ value: memberCount }] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(clubMembers)
    .where(and(eq(clubMembers.clubId, screening.clubId), eq(clubMembers.status, 'active')));

  return {
    revealed,
    viewerRating,
    count: rows.length,
    average: revealed && rows.length ? screening.groupRatingSum / screening.groupRatingCount : null,
    spread: revealed
      ? rows.map((r) => ({
          user: { username: r.username, displayName: r.displayName, avatarAssetId: r.avatarAssetId },
          rating: r.rating,
        }))
      : [],
    pendingMembers: Math.max(memberCount - rows.length, 0),
  };
}

/* -------------------------------------------------------------------------- */
/* Discussions                                                                */
/* -------------------------------------------------------------------------- */

export async function postDiscussion(input: {
  clubId: string;
  screeningId: string | null;
  parentId: string | null;
  userId: string;
  body: string;
  containsSpoilers: boolean;
  isReview?: boolean;
  gifUrl?: string | null;
}): Promise<{ id: string }> {
  const body = input.body.trim();
  const gifUrl = input.gifUrl ? validateDiscussionGifUrl(input.gifUrl) : null;
  if (!body && !gifUrl) throw new ValidationError('Write something first or choose a GIF.');
  if (body.length > 5000) throw new ValidationError('That message is too long.');
  if (input.isReview && input.parentId) throw new ValidationError('A review must start a new conversation.');

  return db.transaction(async (tx) => {
    await requireMembership(input.clubId, input.userId, 'member', tx);

    if (input.screeningId) {
      const [screening] = await tx
        .select({ clubId: screenings.clubId, status: screenings.status })
        .from(screenings)
        .where(eq(screenings.id, input.screeningId))
        .limit(1);
      if (!screening || screening.clubId !== input.clubId) {
        throw new NotFoundError('That movie night does not belong to this club.');
      }
      if (screening.status !== 'completed') {
        throw new ConflictError('Discussion opens after an admin marks this movie night watched.');
      }
    }

    if (input.parentId) {
      const [parent] = await tx
        .select({ clubId: clubDiscussionPosts.clubId, screeningId: clubDiscussionPosts.screeningId })
        .from(clubDiscussionPosts)
        .where(eq(clubDiscussionPosts.id, input.parentId))
        .limit(1);
      if (!parent || parent.clubId !== input.clubId || parent.screeningId !== input.screeningId) {
        throw new NotFoundError('That message no longer exists.');
      }
      await tx
        .update(clubDiscussionPosts)
        .set({ replyCount: sql`${clubDiscussionPosts.replyCount} + 1` })
        .where(eq(clubDiscussionPosts.id, input.parentId));
    }

    const [post] = await tx
      .insert(clubDiscussionPosts)
      .values({
        clubId: input.clubId,
        screeningId: input.screeningId,
        parentId: input.parentId,
        userId: input.userId,
        body,
        isReview: input.isReview ?? false,
        gifUrl,
        containsSpoilers: input.containsSpoilers,
      })
      .returning({ id: clubDiscussionPosts.id });

    const usernames = Array.from(new Set(Array.from(body.matchAll(/(?:^|\s)@([a-zA-Z0-9_]{3,24})\b/g), (match) => match[1].toLowerCase()))).slice(0, 10);
    if (usernames.length) {
      const mentioned = await tx.select({ id: users.id, username: users.username }).from(users)
        .innerJoin(clubMembers, and(eq(clubMembers.userId, users.id), eq(clubMembers.clubId, input.clubId), eq(clubMembers.status, 'active')))
        .where(and(inArray(sql`lower(${users.username})`, usernames), sql`${users.id} <> ${input.userId}`, isNull(users.deletedAt), isNull(users.suspendedAt)));
      if (mentioned.length) {
        const [club] = await tx
          .select({ slug: clubs.slug })
          .from(clubs)
          .where(eq(clubs.id, input.clubId))
          .limit(1);
        if (!club) throw new NotFoundError('That club no longer exists.');
        await tx.insert(discussionMentions).values(mentioned.map((member) => ({ postId: post.id, mentionedUserId: member.id }))).onConflictDoNothing();
        for (const member of mentioned) await notify({ userId: member.id, actorId: input.userId, type: 'mention', clubId: input.clubId, subjectType: 'club_post', subjectId: post.id, url: input.screeningId ? screeningHref(club, { id: input.screeningId }) : clubHref(club), body: `You were mentioned in a Movie Club discussion`, groupKey: `mention:${input.clubId}:${input.screeningId ?? post.id}` }, tx);
      }
    }

    if (input.screeningId) {
      await tx
        .update(screenings)
        .set({ postCount: sql`${screenings.postCount} + 1` })
        .where(eq(screenings.id, input.screeningId));
    }

    return post;
  });
}

export async function deleteDiscussionPost(postId: string, userId: string): Promise<void> {
  const [post] = await db
    .select()
    .from(clubDiscussionPosts)
    .where(eq(clubDiscussionPosts.id, postId))
    .limit(1);
  if (!post || post.deletedAt) throw new NotFoundError('That message is already gone.');

  const membership = await requireMembership(post.clubId, userId, 'member');
  if (post.userId !== userId && membership.role === 'member') {
    throw new PermissionError('Only the author or a club admin can remove this.');
  }

  await db
    .update(clubDiscussionPosts)
    .set({ deletedAt: new Date(), deletedByUserId: userId })
    .where(eq(clubDiscussionPosts.id, postId));
}

export async function updateDiscussionPost(input: { postId: string; userId: string; body: string; containsSpoilers: boolean }): Promise<void> {
  const body = input.body.trim().replace(/\[\[image:[0-9a-f-]{36}\]\]/gi, '').trim();
  if (body.length > 5000) throw new ValidationError('That message is too long.');
  await db.transaction(async (tx) => {
    const [post] = await tx.select().from(clubDiscussionPosts).where(eq(clubDiscussionPosts.id, input.postId)).for('update').limit(1);
    if (!post || post.deletedAt) throw new NotFoundError('That message is no longer available.');
    await requireMembership(post.clubId, input.userId, 'member', tx);
    if (post.userId !== input.userId) throw new PermissionError('Only the person who wrote this post can edit it.');
    if (!post.screeningId) throw new ConflictError('Only movie night posts can be edited here.');
    const [screening] = await tx.select({ status: screenings.status }).from(screenings).where(eq(screenings.id, post.screeningId)).limit(1);
    if (!screening || screening.status !== 'completed') throw new ConflictError('This discussion is no longer open.');
    const imageMarker = post.body.match(/\[\[image:[0-9a-f-]{36}\]\]/i)?.[0];
    if (!body && !post.gifUrl && !imageMarker) throw new ValidationError('Write something before saving.');
    const nextBody = [body, imageMarker].filter(Boolean).join('\n');
    if (nextBody.length > 5000) throw new ValidationError('That message is too long.');
    if (!nextBody && !post.gifUrl) throw new ValidationError('Write something before saving.');
    await tx.update(clubDiscussionPosts).set({
      body: nextBody,
      containsSpoilers: input.containsSpoilers,
      editedAt: new Date(),
    }).where(eq(clubDiscussionPosts.id, input.postId));
  });
}

export type DiscussionPost = {
  id: string;
  body: string;
  isReview: boolean;
  gifUrl: string | null;
  containsSpoilers: boolean;
  createdAt: Date;
  editedAt: Date | null;
  deletedAt: Date | null;
  parentId: string | null;
  replyCount: number;
  reactions: { emoji: string; count: number; mine: boolean }[];
  author: { id: string; username: string; displayName: string; avatarAssetId: string | null };
};

const DISCUSSION_REACTIONS = ['❤️', '😂', '😮', '👏', '🎬'] as const;

export async function getDiscussion(screeningId: string, viewerId: string): Promise<DiscussionPost[]> {
  const rows = await db
    .select({
      post: clubDiscussionPosts,
      userId: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarAssetId: users.avatarAssetId,
    })
    .from(clubDiscussionPosts)
    .innerJoin(users, eq(users.id, clubDiscussionPosts.userId))
    .where(eq(clubDiscussionPosts.screeningId, screeningId))
    .orderBy(asc(clubDiscussionPosts.createdAt), asc(clubDiscussionPosts.id));

  const reactionRows = rows.length
    ? await db.select({ postId: clubDiscussionReactions.postId, userId: clubDiscussionReactions.userId, emoji: clubDiscussionReactions.emoji })
      .from(clubDiscussionReactions)
      .where(inArray(clubDiscussionReactions.postId, rows.map((row) => row.post.id)))
    : [];
  const reactionsByPost = new Map<string, DiscussionPost['reactions']>();
  for (const row of reactionRows) {
    const reactions = reactionsByPost.get(row.postId) ?? [];
    const existing = reactions.find((reaction) => reaction.emoji === row.emoji);
    if (existing) {
      existing.count += 1;
      existing.mine ||= row.userId === viewerId;
    } else {
      reactions.push({ emoji: row.emoji, count: 1, mine: row.userId === viewerId });
    }
    reactionsByPost.set(row.postId, reactions);
  }

  return rows.map((row) => ({
    id: row.post.id,
    // A removed message keeps its place in the thread, but not its content.
    body: row.post.deletedAt ? '' : row.post.body,
    isReview: row.post.isReview,
    gifUrl: row.post.deletedAt ? null : row.post.gifUrl,
    containsSpoilers: row.post.containsSpoilers,
    createdAt: row.post.createdAt,
    editedAt: row.post.editedAt,
    deletedAt: row.post.deletedAt,
    parentId: row.post.parentId,
    replyCount: row.post.replyCount,
    reactions: DISCUSSION_REACTIONS.map((emoji) => ({
      emoji,
      count: reactionsByPost.get(row.post.id)?.find((reaction) => reaction.emoji === emoji)?.count ?? 0,
      mine: reactionsByPost.get(row.post.id)?.find((reaction) => reaction.emoji === emoji)?.mine ?? false,
    })),
    author: {
      id: row.userId,
      username: row.username,
      displayName: row.displayName,
      avatarAssetId: row.avatarAssetId,
    },
  }));
}

function validateDiscussionGifUrl(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new ValidationError('Choose a valid GIF.'); }
  if (parsed.protocol !== 'https:' || !['media.tenor.com', 'c.tenor.com'].includes(parsed.hostname)) {
    throw new ValidationError('Choose a GIF from the Movie Club GIF picker.');
  }
  return parsed.toString();
}

export async function toggleDiscussionReaction(postId: string, userId: string, emoji: string): Promise<DiscussionPost['reactions']> {
  if (!DISCUSSION_REACTIONS.includes(emoji as (typeof DISCUSSION_REACTIONS)[number])) {
    throw new ValidationError('Choose one of the available reactions.');
  }
  return db.transaction(async (tx) => {
    const [post] = await tx.select().from(clubDiscussionPosts).where(eq(clubDiscussionPosts.id, postId)).limit(1);
    if (!post || post.deletedAt || !post.screeningId) throw new NotFoundError('That post is no longer available.');
    await requireMembership(post.clubId, userId, 'member', tx);
    const [screening] = await tx.select({ status: screenings.status }).from(screenings).where(eq(screenings.id, post.screeningId)).limit(1);
    if (!screening || screening.status !== 'completed') throw new ConflictError('Reactions open after this movie night is marked watched.');
    const [existing] = await tx.select({ emoji: clubDiscussionReactions.emoji }).from(clubDiscussionReactions)
      .where(and(eq(clubDiscussionReactions.postId, postId), eq(clubDiscussionReactions.userId, userId), eq(clubDiscussionReactions.emoji, emoji))).limit(1);
    if (existing) {
      await tx.delete(clubDiscussionReactions).where(and(eq(clubDiscussionReactions.postId, postId), eq(clubDiscussionReactions.userId, userId), eq(clubDiscussionReactions.emoji, emoji)));
    } else {
      await tx.insert(clubDiscussionReactions).values({ postId, userId, emoji }).onConflictDoNothing();
    }
    const rows = await tx.select({ emoji: clubDiscussionReactions.emoji, userId: clubDiscussionReactions.userId })
      .from(clubDiscussionReactions).where(eq(clubDiscussionReactions.postId, postId));
    return DISCUSSION_REACTIONS.map((reaction) => ({
      emoji: reaction,
      count: rows.filter((row) => row.emoji === reaction).length,
      mine: rows.some((row) => row.userId === userId && row.emoji === reaction),
    }));
  });
}

/**
 * Whether the viewer should walk into the discussion or hit a spoiler wall.
 * Attending or logging the film counts as "you have seen it".
 */
export async function viewerHasSeenScreeningFilm(
  screening: Screening,
  userId: string | null,
): Promise<boolean> {
  if (!userId) return false;
  const [state] = await db
    .select({ watched: userMovieState.watched })
    .from(userMovieState)
    .where(and(eq(userMovieState.userId, userId), eq(userMovieState.movieId, screening.movieId)))
    .limit(1);
  if (state?.watched) return true;

  const [attendance] = await db
    .select({ attended: attendances.attended })
    .from(attendances)
    .where(and(eq(attendances.screeningId, screening.id), eq(attendances.userId, userId)))
    .limit(1);
  return Boolean(attendance?.attended);
}

/* -------------------------------------------------------------------------- */
/* Dashboard reads                                                            */
/* -------------------------------------------------------------------------- */

export async function getClubMembers(clubId: string) {
  return db
    .select({
      id: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarAssetId: users.avatarAssetId,
      role: clubMembers.role,
      joinedAt: clubMembers.joinedAt,
      filmCount: users.filmCount,
    })
    .from(clubMembers)
    .innerJoin(users, eq(users.id, clubMembers.userId))
    .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.status, 'active')))
    .orderBy(asc(clubMembers.joinedAt));
}

export async function getUpcomingScreening(clubId: string) {
  const [row] = await db
    .select({
      screening: screenings,
      movie: movies,
      themeId: selectionRounds.themeId,
      themeName: selectionRounds.themeName,
      themeDescription: selectionRounds.themeDescription,
      themeType: selectionRounds.themeType,
      themeCriteria: selectionRounds.themeCriteria,
    })
    .from(screenings)
    .innerJoin(movies, eq(movies.id, screenings.movieId))
    .leftJoin(selectionRounds, eq(selectionRounds.id, screenings.roundId))
    .where(and(eq(screenings.clubId, clubId), eq(screenings.status, 'scheduled')))
    .orderBy(asc(screenings.scheduledAt))
    .limit(1);
  return row ?? null;
}

/**
 * Whether the viewer is allowed to see the group's score for each of these
 * screenings.
 *
 * Blind ratings only mean something if they hold everywhere. Hiding the spread
 * on the screening page while the dashboard prints the group average two
 * screens away is not blind — it is a formality. Every surface that shows a
 * per-film club score goes through this.
 */
export async function revealedScreeningIds(
  clubId: string,
  viewerId: string | null,
  screeningIds: string[],
): Promise<Set<string>> {
  if (!screeningIds.length) return new Set();

  const club = await getClubById(clubId);
  if (!club.blindRatingsEnabled) return new Set(screeningIds);
  if (!viewerId) return new Set();

  const rows = await db
    .select({ screeningId: clubRatings.screeningId })
    .from(clubRatings)
    .where(and(eq(clubRatings.userId, viewerId), inArray(clubRatings.screeningId, screeningIds)));
  return new Set(rows.map((row) => row.screeningId));
}

export type CompletedScreening = {
  screening: Screening;
  movie: Movie;
  /** Null when the club rates blind and the viewer has not rated it yet. */
  average: number | null;
  ratingsHidden: boolean;
  viewerRated: boolean;
};

async function withRatingVisibility(
  clubId: string,
  viewerId: string | null,
  rows: { screening: Screening; movie: Movie }[],
): Promise<CompletedScreening[]> {
  const revealed = await revealedScreeningIds(
    clubId,
    viewerId,
    rows.map((row) => row.screening.id),
  );
  return rows.map(({ screening, movie }) => {
    const viewerRated = revealed.has(screening.id);
    const hasRatings = screening.groupRatingCount > 0;
    return {
      screening,
      movie,
      viewerRated,
      ratingsHidden: hasRatings && !viewerRated,
      average: viewerRated && hasRatings ? screening.groupRatingSum / screening.groupRatingCount : null,
    };
  });
}

/** Finished but still awaiting ratings/discussion — the club's "do this next". */
export async function getRecentlyCompleted(
  clubId: string,
  limit = 6,
  viewerId: string | null = null,
): Promise<CompletedScreening[]> {
  const rows = await db
    .select({ screening: screenings, movie: movies })
    .from(screenings)
    .innerJoin(movies, eq(movies.id, screenings.movieId))
    .where(and(eq(screenings.clubId, clubId), eq(screenings.status, 'completed')))
    .orderBy(desc(screenings.completedAt))
    .limit(limit);
  return withRatingVisibility(clubId, viewerId, rows);
}

export type ScreeningProvenance = {
  roundNumber: number;
  mode: 'vote' | 'wheel';
  themeName: string | null;
  nominatedBy: { username: string; displayName: string } | null;
  pitch: string | null;
  voteCount: number;
  contenderCount: number;
};

/**
 * How this film came to be the one they watched.
 *
 * A completed screening is a historical object, and "we spun for it in round 7,
 * Sam put it forward" is the part of that history a bare date and rating throws
 * away. Returns null for screenings scheduled directly, without a round.
 */
export async function getScreeningProvenance(
  screening: Screening,
): Promise<ScreeningProvenance | null> {
  if (!screening.roundId) return null;

  const [round] = await db
    .select()
    .from(selectionRounds)
    .where(eq(selectionRounds.id, screening.roundId))
    .limit(1);
  if (!round) return null;

  const [winner] = await db
    .select({
      voteCount: nominations.voteCount,
      pitch: nominations.pitch,
      username: users.username,
      displayName: users.displayName,
    })
    .from(nominations)
    .innerJoin(users, eq(users.id, nominations.nominatedByUserId))
    .where(
      and(
        eq(nominations.roundId, round.id),
        eq(nominations.movieId, screening.movieId),
        isNull(nominations.withdrawnAt),
      ),
    )
    .limit(1);

  const [{ value: contenderCount }] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(nominations)
    .where(and(eq(nominations.roundId, round.id), isNull(nominations.withdrawnAt)));

  return {
    roundNumber: round.roundNumber,
    mode: round.mode,
    themeName: round.themeName,
    nominatedBy: winner ? { username: winner.username, displayName: winner.displayName } : null,
    pitch: winner?.pitch ?? null,
    voteCount: winner?.voteCount ?? 0,
    contenderCount,
  };
}

export async function getScreeningAttendance(screeningId: string) {
  return db
    .select({
      userId: users.id,
      username: users.username,
      displayName: users.displayName,
      avatarAssetId: users.avatarAssetId,
      rsvp: attendances.rsvp,
      attended: attendances.attended,
    })
    .from(attendances)
    .innerJoin(users, eq(users.id, attendances.userId))
    .where(eq(attendances.screeningId, screeningId));
}

export type ClubPulse = {
  round: {
    id: string;
    status: SelectionRound['status'];
    pickCount: number;
    voteCount: number;
    picksClosedAt: string | null;
    hasWinner: boolean;
  } | null;
  screening: {
    id: string;
    status: Screening['status'];
    scheduledAt: string;
    goingCount: number;
    ratingCount: number;
  } | null;
  poll: {
    id: string;
    status: 'open' | 'closed' | 'cancelled';
    responseCount: number;
  } | null;
  discussionPostCount: number;
};

/**
 * A small fingerprint of everything that changes during a live club round —
 * picks landing, voting opening, votes coming in, the wheel spinning, a
 * winner landing, a screening getting scheduled, RSVPs and the discussion.
 * Cheap enough to poll: a handful of indexed lookups, no joins across the
 * whole club. Callers diff this against their last-seen value rather than
 * this function computing a hash itself.
 *
 * `screeningId` scopes the screening fields to one specific screening (the
 * screening detail page already knows which one) — omit it to fall back to
 * whatever is next scheduled (what the club dashboard cares about).
 */
export async function getClubPulse(clubId: string, screeningId?: string | null): Promise<ClubPulse> {
  const [round, screening] = await Promise.all([
    getActiveRound(clubId),
    screeningId ? getScreeningById(screeningId).catch(() => null) : getUpcomingScreening(clubId).then((row) => row?.screening ?? null),
  ]);

  const [pickCountRow, voteCountRow] = round
    ? await Promise.all([
        db
          .select({ value: count() })
          .from(nominations)
          .where(and(eq(nominations.roundId, round.id), isNull(nominations.withdrawnAt))),
        db.select({ value: count() }).from(votes).where(eq(votes.roundId, round.id)),
      ])
    : [null, null];

  const [goingCountRow, discussionCountRow] = screening
    ? await Promise.all([
        db
          .select({ value: count() })
          .from(attendances)
          .where(and(eq(attendances.screeningId, screening.id), eq(attendances.rsvp, 'going'))),
        db
          .select({ value: count() })
          .from(clubDiscussionPosts)
          .where(
            and(eq(clubDiscussionPosts.screeningId, screening.id), isNull(clubDiscussionPosts.deletedAt)),
          ),
      ])
    : [null, null];

  // Only a round parked on `winner_selected` can have a live availability
  // poll — no point querying it for any other status.
  const poll =
    round && round.status === 'winner_selected'
      ? await (async () => {
          const [row] = await db
            .select({ id: screeningPolls.id, status: screeningPolls.status })
            .from(screeningPolls)
            .where(eq(screeningPolls.roundId, round.id))
            .orderBy(desc(screeningPolls.createdAt))
            .limit(1);
          if (!row) return null;
          const [responseCountRow] = await db
            .select({ value: count() })
            .from(screeningPollResponses)
            .innerJoin(
              screeningPollOptions,
              eq(screeningPollOptions.id, screeningPollResponses.optionId),
            )
            .where(eq(screeningPollOptions.pollId, row.id));
          return {
            id: row.id,
            status: row.status,
            responseCount: Number(responseCountRow?.value ?? 0),
          };
        })()
      : null;

  return {
    round: round
      ? {
          id: round.id,
          status: round.status,
          pickCount: Number(pickCountRow?.[0]?.value ?? 0),
          voteCount: Number(voteCountRow?.[0]?.value ?? 0),
          picksClosedAt: round.picksClosedAt?.toISOString() ?? null,
          hasWinner: Boolean(round.winnerNominationId),
        }
      : null,
    screening: screening
      ? {
          id: screening.id,
          status: screening.status,
          scheduledAt: screening.scheduledAt.toISOString(),
          goingCount: Number(goingCountRow?.[0]?.value ?? 0),
          ratingCount: screening.groupRatingCount,
        }
      : null,
    poll,
    discussionPostCount: Number(discussionCountRow?.[0]?.value ?? 0),
  };
}

/**
 * Coerces a timestamp that came back from a *raw* SQL fragment.
 *
 * Drizzle's postgres-js driver runs statements through `unsafe()` with
 * `prepare: false`, so postgres.js has no type information for a hand-written
 * `sql<Date | null>` subselect and hands back a string — while a
 * schema-mapped column on the same row is parsed into a real `Date`. The
 * asymmetry is invisible to TypeScript, and a string reaching
 * `Intl.DateTimeFormat` throws `RangeError: Invalid time value` at render
 * time. Anything selected as a raw date fragment goes through here.
 */
function rawDate(value: Date | string | null | undefined): Date | null {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function getUserClubs(userId: string) {
  return db
    .select({
      club: clubs,
      role: clubMembers.role,
      nextScreeningAt: sql<Date | null>`(
        select min(s.scheduled_at) from nitrate.screenings s
        where s.club_id = ${clubs.id} and s.status = 'scheduled'
      )`,
      activeRoundStatus: sql<string | null>`(
        select r.status from nitrate.selection_rounds r
        where r.club_id = ${clubs.id}
          and r.status in ('nominations_open','voting_open','winner_selected')
        order by r.created_at desc limit 1
      )`,
      activeRoundDeadline: sql<Date | null>`(
        select r.nominations_close_at from nitrate.selection_rounds r
        where r.club_id = ${clubs.id}
          and r.status = 'nominations_open'
        order by r.created_at desc limit 1
      )`,
      latestRoundStartAt: sql<Date | null>`(
        select coalesce(r.round_start_at, r.created_at) from nitrate.selection_rounds r
        where r.club_id = ${clubs.id}
        order by coalesce(r.round_start_at, r.created_at) desc limit 1
      )`,
    })
    .from(clubMembers)
    .innerJoin(clubs, eq(clubs.id, clubMembers.clubId))
    .where(
      and(eq(clubMembers.userId, userId), eq(clubMembers.status, 'active'), isNull(clubs.deletedAt)),
    )
    .orderBy(desc(clubs.updatedAt));
}

export type ClubSummary = {
  club: Club;
  role: 'owner' | 'admin' | 'member';
  members: Array<{ username: string; displayName: string; avatarAssetId: string | null }>;
  attention: ClubAttentionItem | null;
  nextScreening: {
    scheduledAt: Date;
    location: string | null;
    movie: Pick<Movie, 'id' | 'slug' | 'title' | 'year' | 'posterPath'>;
  } | null;
  stateLabel: string;
  stateDetail: string | null;
  /** "Monthly · September movie" — the club's rhythm, for the card banner. */
  cadenceLine: string;
};

/**
 * Card-ready club state. Memberships, avatars and screenings are loaded in
 * bounded batches; the existing attention service remains the authority for
 * viewer-specific actions.
 */
export async function getClubSummaries(userId: string): Promise<ClubSummary[]> {
  const memberships = await getUserClubs(userId);
  if (!memberships.length) return [];
  const clubIds = memberships.map(({ club }) => club.id);
  const [memberRows, screeningRows, attention] = await Promise.all([
    db
      .select({
        clubId: clubMembers.clubId,
        username: users.username,
        displayName: users.displayName,
        avatarAssetId: users.avatarAssetId,
        joinedAt: clubMembers.joinedAt,
      })
      .from(clubMembers)
      .innerJoin(users, eq(users.id, clubMembers.userId))
      .where(and(inArray(clubMembers.clubId, clubIds), eq(clubMembers.status, 'active')))
      .orderBy(asc(clubMembers.joinedAt)),
    db
      .select({ clubId: screenings.clubId, screening: screenings, movie: movies })
      .from(screenings)
      .innerJoin(movies, eq(movies.id, screenings.movieId))
      .where(and(inArray(screenings.clubId, clubIds), eq(screenings.status, 'scheduled')))
      .orderBy(asc(screenings.scheduledAt)),
    getClubAttention(userId),
  ]);

  const attentionByClub = new Map<string, ClubAttentionItem>();
  for (const item of attention) if (!attentionByClub.has(item.clubId)) attentionByClub.set(item.clubId, item);
  const screeningByClub = new Map<string, (typeof screeningRows)[number]>();
  for (const row of screeningRows) if (!screeningByClub.has(row.clubId)) screeningByClub.set(row.clubId, row);
  const membersByClub = new Map<string, ClubSummary['members']>();
  for (const member of memberRows) {
    const group = membersByClub.get(member.clubId) ?? [];
    if (group.length < 6) group.push(member);
    membersByClub.set(member.clubId, group);
  }

  const summaries = memberships.map(({ club, role, activeRoundStatus, ...row }) => {
    // Raw SQL fragments: see `rawDate`.
    const activeRoundDeadline = rawDate(row.activeRoundDeadline);
    const latestRoundStartAt = rawDate(row.latestRoundStartAt);
    const action = attentionByClub.get(club.id) ?? null;
    const screening = screeningByClub.get(club.id);
    let stateLabel = club.screeningCount === 0
      ? 'Pick your first movie'
      : latestRoundStartAt
        ? nextSelectionCopyFor(
            club.selectionCadence,
            nextSelectionAt(club.selectionCadence, latestRoundStartAt, club.customCadenceDays),
            CLUB_TIME_ZONE,
          )
        : 'Ready for the next movie';
    let stateDetail: string | null = null;
    if (action) {
      const labels: Record<ClubAttentionKind, string> = {
        tonight: 'Movie night is here',
        rate: 'How was it?',
        vote: 'Time to vote',
        spin: 'The picks are in',
        pick: 'Your turn',
        availability: 'When are you free?',
        schedule: 'Choose a date',
        rsvp: 'Are you going?',
      };
      stateLabel = labels[action.kind];
      stateDetail = action.subtitle ?? null;
    } else if (screening) {
      stateLabel = screening.movie.title;
      stateDetail = formatClubDateTime(screening.screening.scheduledAt);
    } else if (activeRoundStatus === 'voting_open') {
      stateLabel = 'Voting now';
    } else if (activeRoundStatus === 'nominations_open') {
      stateLabel = latestRoundStartAt
        ? roundSelectionLabel(club.selectionCadence, latestRoundStartAt)
        : 'Picking movies';
      stateDetail = activeRoundDeadline
        ? `Picks close ${formatClubDateTime(activeRoundDeadline)}`
        : 'Picks are open';
    } else if (activeRoundStatus === 'winner_selected') {
      stateLabel = 'Winner selected';
    }
    return {
      club,
      role,
      members: membersByClub.get(club.id) ?? [],
      attention: action,
      nextScreening: screening ? {
        scheduledAt: screening.screening.scheduledAt,
        location: screening.screening.location,
        movie: {
          id: screening.movie.id,
          slug: screening.movie.slug,
          title: screening.movie.title,
          year: screening.movie.year,
          posterPath: screening.movie.posterPath,
        },
      } : null,
      stateLabel,
      stateDetail,
      cadenceLine: cadenceLine(
        club.selectionCadence,
        club.customCadenceDays,
        latestRoundStartAt ?? null,
        CLUB_TIME_ZONE,
      ),
    } satisfies ClubSummary;
  });

  return summaries.sort((a, b) => {
    const aPriority = a.attention ? ATTENTION_PRIORITY.indexOf(a.attention.kind) : 99;
    const bPriority = b.attention ? ATTENTION_PRIORITY.indexOf(b.attention.kind) : 99;
    if (aPriority !== bPriority) return aPriority - bPriority;
    const aDate = a.nextScreening?.scheduledAt.getTime() ?? Number.MAX_SAFE_INTEGER;
    const bDate = b.nextScreening?.scheduledAt.getTime() ?? Number.MAX_SAFE_INTEGER;
    return aDate - bDate || b.club.updatedAt.getTime() - a.club.updatedAt.getTime();
  });
}

export type ClubAttentionKind = 'tonight' | 'rate' | 'vote' | 'spin' | 'pick' | 'availability' | 'schedule' | 'rsvp';

export type ClubAttentionItem = {
  kind: ClubAttentionKind;
  clubId: string;
  clubSlug: string;
  clubName: string;
  /** One line naming the action. */
  title: string;
  subtitle?: string;
  href: string;
  movie?: { slug: string; title: string; year: number | null; posterPath: string | null } | null;
};

const ATTENTION_PRIORITY: ClubAttentionKind[] = [
  'tonight',
  'rate',
  'vote',
  'spin',
  'pick',
  'availability',
  'schedule',
  'rsvp',
];

/** Screening night counts as "tonight" from four hours before it starts. */
const ATTENTION_WATCH_WINDOW_MS = 1000 * 60 * 60 * 4;
/** How far ahead a scheduled screening starts asking for an RSVP. */
const ATTENTION_RSVP_WINDOW_MS = 1000 * 60 * 60 * 24 * 30;

/**
 * What a member personally needs to do, right now, across every club they
 * belong to. This is the "things I need to do" list, as opposed to the
 * "things I can browse" that the rest of the club page offers — it feeds the
 * Home "Right now" band. Returns an empty array when nothing is due; callers
 * should render nothing rather than an empty dashboard.
 */
export async function getClubAttention(userId: string): Promise<ClubAttentionItem[]> {
  const memberships = await getUserClubs(userId);
  if (!memberships.length) return [];
  const clubIds = memberships.map(({ club }) => club.id);
  const [roundRows, memberRows, screeningRows, completedRows] = await Promise.all([
    db
      .select()
      .from(selectionRounds)
      .where(and(
        inArray(selectionRounds.clubId, clubIds),
        inArray(selectionRounds.status, ['nominations_open', 'voting_open', 'winner_selected']),
      ))
      .orderBy(selectionRounds.clubId, desc(selectionRounds.createdAt)),
    db
      .select({ clubId: clubMembers.clubId, userId: clubMembers.userId })
      .from(clubMembers)
      .where(and(inArray(clubMembers.clubId, clubIds), eq(clubMembers.status, 'active'))),
    db
      .select({ screening: screenings, movie: movies })
      .from(screenings)
      .innerJoin(movies, eq(movies.id, screenings.movieId))
      .where(and(inArray(screenings.clubId, clubIds), eq(screenings.status, 'scheduled')))
      .orderBy(screenings.clubId, asc(screenings.scheduledAt)),
    db
      .selectDistinctOn([screenings.clubId], { screening: screenings, movie: movies })
      .from(screenings)
      .innerJoin(movies, eq(movies.id, screenings.movieId))
      .where(and(inArray(screenings.clubId, clubIds), eq(screenings.status, 'completed')))
      .orderBy(screenings.clubId, desc(screenings.completedAt)),
  ]);

  const activeRoundByClub = new Map<string, SelectionRound>();
  for (const round of roundRows) if (!activeRoundByClub.has(round.clubId)) activeRoundByClub.set(round.clubId, round);
  const activeRoundIds = [...activeRoundByClub.values()].map((round) => round.id);
  const scheduledIds = screeningRows.map(({ screening }) => screening.id);
  const completedIds = completedRows.map(({ screening }) => screening.id);
  const winnerRoundIds = [...activeRoundByClub.values()]
    .filter((round) => round.status === 'winner_selected')
    .map((round) => round.id);

  const [nominationRows, voteRows, pollRows, attendanceRows, ratingRows] = await Promise.all([
    activeRoundIds.length
      ? db
          .select({ roundId: nominations.roundId, userId: nominations.nominatedByUserId })
          .from(nominations)
          .where(and(inArray(nominations.roundId, activeRoundIds), isNull(nominations.withdrawnAt)))
      : Promise.resolve([]),
    activeRoundIds.length
      ? db
          .select({ roundId: votes.roundId })
          .from(votes)
          .where(and(inArray(votes.roundId, activeRoundIds), eq(votes.userId, userId)))
      : Promise.resolve([]),
    winnerRoundIds.length
      ? db
          .select({
            roundId: screeningPolls.roundId,
            optionId: screeningPollOptions.id,
            responseUserId: screeningPollResponses.userId,
          })
          .from(screeningPolls)
          .innerJoin(screeningPollOptions, eq(screeningPollOptions.pollId, screeningPolls.id))
          .leftJoin(screeningPollResponses, eq(screeningPollResponses.optionId, screeningPollOptions.id))
          .where(and(inArray(screeningPolls.roundId, winnerRoundIds), eq(screeningPolls.status, 'open')))
      : Promise.resolve([]),
    scheduledIds.length
      ? db
          .select({ screeningId: attendances.screeningId, rsvp: attendances.rsvp })
          .from(attendances)
          .where(and(inArray(attendances.screeningId, scheduledIds), eq(attendances.userId, userId)))
      : Promise.resolve([]),
    completedIds.length
      ? db
          .select({ screeningId: clubRatings.screeningId })
          .from(clubRatings)
          .where(and(inArray(clubRatings.screeningId, completedIds), eq(clubRatings.userId, userId)))
      : Promise.resolve([]),
  ]);

  const membersByClub = new Map<string, string[]>();
  for (const member of memberRows) membersByClub.set(member.clubId, [...(membersByClub.get(member.clubId) ?? []), member.userId]);
  const nominationCount = new Map<string, number>();
  for (const nomination of nominationRows) {
    const key = `${nomination.roundId}:${nomination.userId}`;
    nominationCount.set(key, (nominationCount.get(key) ?? 0) + 1);
  }
  const votedRoundIds = new Set(voteRows.map((vote) => vote.roundId));
  const pollByRound = new Map<string, { viewerResponded: boolean; responseCount: number }>();
  for (const poll of pollRows) {
    const state = pollByRound.get(poll.roundId) ?? { viewerResponded: false, responseCount: 0 };
    if (poll.responseUserId) state.responseCount += 1;
    if (poll.responseUserId === userId) state.viewerResponded = true;
    pollByRound.set(poll.roundId, state);
  }
  const rsvpByScreening = new Map(attendanceRows.map((attendance) => [attendance.screeningId, attendance.rsvp]));
  const ratedScreeningIds = new Set(ratingRows.map((rating) => rating.screeningId));
  const upcomingByClub = new Map<string, (typeof screeningRows)[number]>();
  for (const row of screeningRows) if (!upcomingByClub.has(row.screening.clubId)) upcomingByClub.set(row.screening.clubId, row);
  const completedByClub = new Map(completedRows.map((row) => [row.screening.clubId, row]));

  const perClub = memberships.map(({ club, role }): ClubAttentionItem[] => {
    const found: ClubAttentionItem[] = [];
    const base = { clubId: club.id, clubSlug: club.slug, clubName: club.name };
    const isAdmin = role !== 'member';
    const round = activeRoundByClub.get(club.id);

    if (round?.status === 'nominations_open') {
      const myPickCount = nominationCount.get(`${round.id}:${userId}`) ?? 0;
      const pickingOpen = !round.picksClosedAt && !(round.nominationsCloseAt && round.nominationsCloseAt.getTime() <= Date.now());
      if (pickingOpen && myPickCount < round.nominationLimitPerMember) {
        found.push({ ...base, kind: 'pick', title: `Pick your movie for ${club.name}`, subtitle: 'Choose the next movie', href: clubHref(club) });
      } else if (round.mode === 'wheel') {
        const members = membersByClub.get(club.id) ?? [];
        const allPicked = members.length > 0 && members.every((memberId) =>
          (nominationCount.get(`${round.id}:${memberId}`) ?? 0) >= round.nominationLimitPerMember);
        if (allPicked || round.picksClosedAt) {
          found.push({ ...base, kind: 'spin', title: `Spin the wheel for ${club.name}`, subtitle: 'Everyone has picked. Any member can spin.', href: clubHref(club) });
        }
      }
    } else if (round?.status === 'voting_open' && !votedRoundIds.has(round.id)) {
      found.push({ ...base, kind: 'vote', title: `Vote in ${club.name}`, subtitle: 'The picks are in.', href: clubHref(club) });
    } else if (round?.status === 'winner_selected') {
      const poll = pollByRound.get(round.id);
      if (poll && !poll.viewerResponded) {
        found.push({ ...base, kind: 'availability', title: `Mark your availability for ${club.name}`, subtitle: 'Help find a time that works for everyone.', href: clubHref(club) });
      } else if (isAdmin && (!poll || poll.responseCount > 0)) {
        found.push({ ...base, kind: 'schedule', title: poll ? `Confirm a time for ${club.name}` : `Schedule movie night for ${club.name}`, subtitle: poll ? 'Responses are coming in.' : 'A winner has been chosen.', href: clubHref(club) });
      }
    }

    const upcoming = upcomingByClub.get(club.id);
    if (upcoming) {
      const msUntil = upcoming.screening.scheduledAt.getTime() - Date.now();
      const href = screeningHref(club, upcoming.screening);
      const movie = { slug: upcoming.movie.slug, title: upcoming.movie.title, year: upcoming.movie.year, posterPath: upcoming.movie.posterPath };
      if (msUntil <= ATTENTION_WATCH_WINDOW_MS) {
        found.push({ ...base, kind: 'tonight', title: `${upcoming.movie.title} is on tonight`, subtitle: club.name, href, movie });
      } else if (msUntil <= ATTENTION_RSVP_WINDOW_MS && !rsvpByScreening.get(upcoming.screening.id)) {
        found.push({ ...base, kind: 'rsvp', title: `RSVP for ${club.name}`, subtitle: `${upcoming.movie.title} is coming up.`, href, movie });
      }
    }

    const completed = completedByClub.get(club.id);
    if (completed && !ratedScreeningIds.has(completed.screening.id)) {
      found.push({
        ...base,
        kind: 'rate',
        title: `Rate ${completed.movie.title}`,
        subtitle: `${club.name} is waiting to see the spread.`,
        href: screeningHref(club, completed.screening),
        movie: { slug: completed.movie.slug, title: completed.movie.title, year: completed.movie.year, posterPath: completed.movie.posterPath },
      });
    }
    return found;
  });

  return perClub.flat()
    .sort((a, b) => ATTENTION_PRIORITY.indexOf(a.kind) - ATTENTION_PRIORITY.indexOf(b.kind));
}

export type HistoryEntry = CompletedScreening & { round: SelectionRound | null };

/**
 * The club's permanent record. Each completed screening keeps its film, its
 * date, who came, how everyone scored it, the discussion and the round that
 * chose it — the whole object, not a line in a list.
 */
export async function getClubHistory(
  clubId: string,
  limit = 50,
  viewerId: string | null = null,
): Promise<HistoryEntry[]> {
  const rows = await db
    .select({
      screening: screenings,
      movie: movies,
      round: selectionRounds,
    })
    .from(screenings)
    .innerJoin(movies, eq(movies.id, screenings.movieId))
    .leftJoin(selectionRounds, eq(selectionRounds.id, screenings.roundId))
    .where(and(eq(screenings.clubId, clubId), eq(screenings.status, 'completed')))
    .orderBy(desc(screenings.completedAt))
    .limit(limit);

  const visible = await withRatingVisibility(
    clubId,
    viewerId,
    rows.map(({ screening, movie }) => ({ screening, movie })),
  );
  return visible.map((entry, index) => ({ ...entry, round: rows[index].round }));
}

export type ClubFilmHighlight = {
  title: string;
  slug: string;
  rating: number;
  /** Half-star standard deviation across the club. Only set for "most divisive". */
  spread?: number;
};

export type ClubStats = {
  screeningCount: number;
  memberCount: number;
  averageRating: number | null;
  totalRuntimeMinutes: number;
  topRated: ClubFilmHighlight | null;
  mostDivisive: ClubFilmHighlight | null;
  topGenres: { name: string; count: number }[];
  lastWatchedAt: Date | null;
};

/**
 * A club's record of itself.
 *
 * When blind ratings are enabled, the average and both highlights use only
 * screenings whose ratings this viewer has revealed.
 */
export async function getClubStats(
  clubId: string,
  viewerId: string | null = null,
): Promise<ClubStats> {
  const club = await getClubById(clubId);

  const [row] = await db
    .select({
      screeningCount: sql<number>`count(*)::int`,
      runtime: sql<number>`coalesce(sum(${movies.runtime}), 0)::int`,
      lastWatchedAt: sql<Date | string | null>`max(${screenings.completedAt})`,
    })
    .from(screenings)
    .innerJoin(movies, eq(movies.id, screenings.movieId))
    .where(and(eq(screenings.clubId, clubId), eq(screenings.status, 'completed')));

  const [{ value: memberCount }] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(clubMembers)
    .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.status, 'active')));

  const [genreRows, highlightRows] = await Promise.all([
    db
      .select({ name: genres.name, count: sql<number>`count(*)::int` })
      .from(screenings)
      .innerJoin(movieGenres, eq(movieGenres.movieId, screenings.movieId))
      .innerJoin(genres, eq(genres.id, movieGenres.genreId))
      .where(and(eq(screenings.clubId, clubId), eq(screenings.status, 'completed')))
      .groupBy(genres.name)
      .orderBy(desc(sql`count(*)`))
      .limit(4),

    db
      .select({
        screeningId: screenings.id,
        title: movies.title,
        slug: movies.slug,
        ratingSum: screenings.groupRatingSum,
        ratingCount: screenings.groupRatingCount,
        rating: sql<number>`(${screenings.groupRatingSum}::float / nullif(${screenings.groupRatingCount}, 0))`,
        spread: sql<number>`coalesce((
          select stddev_pop(cr.rating) from nitrate.club_ratings cr
          where cr.screening_id = ${screenings.id}
        ), 0)`,
      })
      .from(screenings)
      .innerJoin(movies, eq(movies.id, screenings.movieId))
      .where(
        and(
          eq(screenings.clubId, clubId),
          eq(screenings.status, 'completed'),
          gt(screenings.groupRatingCount, 0),
        ),
      ),
  ]);

  const revealed = await revealedScreeningIds(
    clubId,
    viewerId,
    highlightRows.map((r) => r.screeningId),
  );
  const visible = club.blindRatingsEnabled
    ? highlightRows.filter((r) => revealed.has(r.screeningId))
    : highlightRows;
  const averageRating = averageVisibleClubRating(
    highlightRows.map(({ screeningId, ratingSum, ratingCount }) => ({ screeningId, ratingSum, ratingCount })),
    club.blindRatingsEnabled,
    revealed,
  );

  const topRated = [...visible].sort((a, b) => b.rating - a.rating)[0] ?? null;
  // Divisive only means something once more than one person has weighed in.
  const mostDivisive =
    [...visible].filter((r) => Number(r.spread) > 0).sort((a, b) => Number(b.spread) - Number(a.spread))[0] ??
    null;

  return {
    screeningCount: row?.screeningCount ?? 0,
    memberCount,
    averageRating,
    totalRuntimeMinutes: row?.runtime ?? 0,
    lastWatchedAt: row?.lastWatchedAt ? new Date(row.lastWatchedAt) : null,
    topGenres: genreRows,
    topRated: topRated
      ? { title: topRated.title, slug: topRated.slug, rating: Number(topRated.rating) }
      : null,
    mostDivisive:
      mostDivisive && mostDivisive.slug !== topRated?.slug
        ? {
            title: mostDivisive.title,
            slug: mostDivisive.slug,
            rating: Number(mostDivisive.rating),
            spread: Number(mostDivisive.spread),
          }
        : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Round themes                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Ranked theme suggestions for a club's next round — deterministic, no AI.
 * Feeds `suggestThemesForClub` with things the app already knows: the
 * calendar, the club's own watch history, and which themes it ran recently.
 */
export async function getThemeSuggestions(clubId: string): Promise<RankedTheme[]> {
  const [stats, recentRounds] = await Promise.all([
    getClubStats(clubId),
    db
      .select({ themeId: selectionRounds.themeId })
      .from(selectionRounds)
      .where(and(eq(selectionRounds.clubId, clubId), eq(selectionRounds.status, 'completed')))
      .orderBy(desc(selectionRounds.completedAt))
      .limit(2),
  ]);

  const month = Number(
    new Intl.DateTimeFormat('en-US', { timeZone: CLUB_TIME_ZONE, month: 'numeric' }).format(new Date()),
  );

  return suggestThemesForClub({
    month,
    topGenreNames: stats.topGenres.map((genre) => genre.name),
    recentThemeIds: recentRounds.map((round) => round.themeId).filter((id): id is string => Boolean(id)),
  });
}

/**
 * Real TMDB movies that fit a theme, for the "Fits the theme" / "Need
 * inspiration?" rails and for prioritizing nomination suggestions. Guidance
 * only — this never filters what a member is allowed to submit.
 *
 * Results are upserted into the local `movies` table via the same
 * `ensureMoviesFromSummaries` helper every other TMDB-backed surface uses, so
 * they get a slug and render through the existing `Poster`/`PosterRail`
 * components unmodified.
 */
/** The raw TMDB summaries behind a theme, shared by the full "fits the theme" rail and the lightweight thumbnail lookup below, so there is one place that knows how to turn a theme's criteria into a provider call. */
async function fetchThemeSummaries(theme: MovieTheme): Promise<ProviderMovieSummary[]> {
  const provider = primaryProvider();
  if (theme.criteria.personId) {
    const person = await provider.getPerson(String(theme.criteria.personId));
    return person?.knownFor ?? [];
  }
  const page = await provider.discover({
    genreId: theme.criteria.genreIds?.join('|'),
    yearFrom: theme.criteria.yearRange?.from,
    yearTo: theme.criteria.yearRange?.to,
    sortBy: 'popularity',
  });
  return page.results;
}

/**
 * A representative image for a theme card. Provider-only, no DB read or
 * write. Used for the theme picker's thumbnails, where a dozen cards render
 * at once and none of them need a local `movies` row (no linking, no slug).
 */
export async function getThemeThumbnail(theme: MovieTheme): Promise<string | null> {
  const summaries = await fetchThemeSummaries(theme);
  const best = [...summaries].sort((a, b) => b.popularity - a.popularity)[0];
  return best ? (best.backdropPath ?? best.posterPath ?? null) : null;
}

export async function getThemeMatchedMovies(
  theme: MovieTheme,
  clubId: string,
  limit = 8,
): Promise<Movie[]> {
  const summaries = await fetchThemeSummaries(theme);
  if (!summaries.length) return [];

  const screened = await db
    .select({ movieId: screenings.movieId })
    .from(screenings)
    .where(and(eq(screenings.clubId, clubId), ne(screenings.status, 'cancelled')));
  const screenedIds = new Set(screened.map((row) => row.movieId));

  const ranked = summaries
    .map((summary) => ({
      summary,
      score:
        themeMatchScore(theme, {
          genreIds: summary.genreIds?.map(Number),
          year: summary.year,
        }) + summary.popularity / 100,
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit * 2)
    .map((entry) => entry.summary);

  const movieRows = await ensureMoviesFromSummaries(ranked, { save: true });
  return movieRows.filter((movie) => !screenedIds.has(movie.id)).slice(0, limit);
}

/* -------------------------------------------------------------------------- */
/* Club intelligence (heuristics, not ML)                                     */
/* -------------------------------------------------------------------------- */

export type ClubSuggestion = {
  movie: Movie;
  reason: RecommendationReason;
  metric: number;
};

export type ClubShortlistItem = {
  movie: Movie;
  score: number;
  reasons: RecommendationReason[];
};

/**
 * Deliberately simple, explainable group signals. Each one answers a question a
 * human would ask out loud in the group chat, and each is a single indexed
 * query. The shapes here are what a real recommender would later replace.
 */
export async function getClubIntelligence(clubId: string): Promise<{
  onEveryonesRadar: ClubSuggestion[];
  nobodyHasSeen: ClubSuggestion[];
  fromTheQueue: ClubSuggestion[];
  shortlist: ClubShortlistItem[];
}> {
  const [{ value: memberCount }] = await db
    .select({ value: sql<number>`count(*)::int` })
    .from(clubMembers)
    .where(and(eq(clubMembers.clubId, clubId), eq(clubMembers.status, 'active')));

  if (memberCount === 0) {
    return { onEveryonesRadar: [], nobodyHasSeen: [], fromTheQueue: [], shortlist: [] };
  }

  const screened = db
    .select({ movieId: screenings.movieId })
    .from(screenings)
    .where(and(eq(screenings.clubId, clubId), ne(screenings.status, 'cancelled')));

  const [radar, unseen, queue, memberStates, topGenres, activeRound] = await Promise.all([
    // On multiple members' watchlists.
    db
      .select({ movie: movies, metric: sql<number>`count(*)::int` })
      .from(userMovieState)
      .innerJoin(movies, eq(movies.id, userMovieState.movieId))
      .innerJoin(
        clubMembers,
        and(
          eq(clubMembers.userId, userMovieState.userId),
          eq(clubMembers.clubId, clubId),
          eq(clubMembers.status, 'active'),
        ),
      )
      .where(and(eq(userMovieState.inWatchlist, true), sql`${movies.id} not in ${screened}`))
      .groupBy(movies.id)
      .having(sql`count(*) >= 2`)
      .orderBy(desc(sql`count(*)`), desc(movies.providerPopularity))
      .limit(8),

    // In the shared queue and unwatched by every member.
    db
      .select({ movie: movies })
      .from(clubQueueItems)
      .innerJoin(movies, eq(movies.id, clubQueueItems.movieId))
      .where(
        and(
          eq(clubQueueItems.clubId, clubId),
          isNull(clubQueueItems.removedAt),
          sql`not exists (
            select 1 from nitrate.user_movie_state ums
            join nitrate.club_members cm on cm.user_id = ums.user_id
              and cm.club_id = ${clubId} and cm.status = 'active'
            where ums.movie_id = ${movies.id} and ums.watched
          )`,
        ),
      )
      .limit(8),

    // Anything else waiting in the queue.
    db
      .select({
        movie: movies,
        metric: sql<number>`(
          select count(*) from nitrate.user_movie_state ums
          join nitrate.club_members cm on cm.user_id = ums.user_id
            and cm.club_id = ${clubId} and cm.status = 'active'
          where ums.movie_id = ${movies.id} and ums.in_watchlist
        )::int`,
      })
      .from(clubQueueItems)
      .innerJoin(movies, eq(movies.id, clubQueueItems.movieId))
      .where(and(eq(clubQueueItems.clubId, clubId), isNull(clubQueueItems.removedAt)))
      .orderBy(desc(clubQueueItems.createdAt))
      .limit(8),

    // The source data for the ranked shortlist. It is intentionally scoped to
    // active club members, so personal watchlist visibility never escapes the club.
    db
      .select({ movie: movies, userId: userMovieState.userId, inWatchlist: userMovieState.inWatchlist, watched: userMovieState.watched })
      .from(userMovieState)
      .innerJoin(movies, eq(movies.id, userMovieState.movieId))
      .innerJoin(
        clubMembers,
        and(
          eq(clubMembers.userId, userMovieState.userId),
          eq(clubMembers.clubId, clubId),
          eq(clubMembers.status, 'active'),
        ),
      )
      .where(or(eq(userMovieState.inWatchlist, true), eq(userMovieState.watched, true))),

    // A small taste signal, not an opaque recommendation model.
    db
      .select({ genreId: movieGenres.genreId, rating: sql<number>`avg(${userMovieState.rating})` })
      .from(userMovieState)
      .innerJoin(
        clubMembers,
        and(
          eq(clubMembers.userId, userMovieState.userId),
          eq(clubMembers.clubId, clubId),
          eq(clubMembers.status, 'active'),
        ),
      )
      .innerJoin(movieGenres, eq(movieGenres.movieId, userMovieState.movieId))
      .where(sql`${userMovieState.rating} is not null`)
      .groupBy(movieGenres.genreId)
      .orderBy(desc(sql`avg(${userMovieState.rating})`))
      .limit(3),

    db
      .select()
      .from(selectionRounds)
      .where(and(eq(selectionRounds.clubId, clubId), eq(selectionRounds.status, 'nominations_open')))
      .orderBy(desc(selectionRounds.createdAt))
      .limit(1)
  ]);

  const [currentPicks] = activeRound.length
    ? await Promise.all([
        db
          .select({ movieId: nominations.movieId })
          .from(nominations)
          .where(and(eq(nominations.roundId, activeRound[0].id), isNull(nominations.withdrawnAt))),
      ])
    : [[]];

  const screenedIds = new Set((await screened).map((row) => row.movieId));
  const pickedIds = new Set(currentPicks.map((row) => row.movieId));
  const queued = new Map(queue.map((item) => [item.movie.id, item.movie]));
  const candidates = new Map<string, { movie: Movie; watchlisters: Set<string>; watchers: Set<string>; inIdeas: boolean }>();

  for (const item of memberStates) {
    if (!item.inWatchlist) continue;
    const candidate = candidates.get(item.movie.id) ?? {
      movie: item.movie,
      watchlisters: new Set<string>(),
      watchers: new Set<string>(),
      inIdeas: queued.has(item.movie.id),
    };
    candidate.watchlisters.add(item.userId);
    if (item.watched) candidate.watchers.add(item.userId);
    candidates.set(item.movie.id, candidate);
  }
  for (const movie of queued.values()) {
    if (!candidates.has(movie.id)) {
      candidates.set(movie.id, { movie, watchlisters: new Set<string>(), watchers: new Set<string>(), inIdeas: true });
    }
  }

  // Add watched state after candidates have been established, so it contributes
  // to the unseen count without turning every watched film into a suggestion.
  for (const item of memberStates) {
    const candidate = candidates.get(item.movie.id);
    if (candidate && item.watched) candidate.watchers.add(item.userId);
  }

  const topGenreIds = new Set(topGenres.map((genre) => genre.genreId));
  const movieTopGenres = new Map<string, boolean>();
  if (topGenreIds.size) {
    const rows = await db
      .select({ movieId: movieGenres.movieId })
      .from(movieGenres)
      .where(inArray(movieGenres.genreId, [...topGenreIds]));
    rows.forEach((row) => movieTopGenres.set(row.movieId, true));
  }

  const shortlist = [...candidates.values()]
    .filter((candidate) => !screenedIds.has(candidate.movie.id) && !pickedIds.has(candidate.movie.id))
    .map((candidate) => {
      const watchlistCount = candidate.watchlisters.size;
      const unseenCount = memberCount - candidate.watchers.size;
      const matchesTaste = movieTopGenres.has(candidate.movie.id);
      const score = 3 * watchlistCount + unseenCount + (candidate.inIdeas ? 2 : 0) + (matchesTaste ? 1 : 0);
      // Kept short on purpose — these sit on a compact card next to four
      // others, not as a standalone sentence.
      const reasons = [
        watchlistCount ? { weight: 3 * watchlistCount, reason: { kind: 'community_signal', label: watchlistCount === 1 ? '1 wants it' : `${watchlistCount} want it` } as RecommendationReason } : null,
        unseenCount === memberCount ? { weight: unseenCount, reason: { kind: 'community_signal', label: 'Unseen by everyone' } as RecommendationReason } : null,
        candidate.inIdeas ? { weight: 2, reason: { kind: 'club_interest', count: 1 } as RecommendationReason } : null,
        matchesTaste ? { weight: 1, reason: { kind: 'community_signal', label: "Fits the club's taste" } as RecommendationReason } : null,
      ]
        .filter((reason): reason is { weight: number; reason: RecommendationReason } => Boolean(reason))
        .sort((a, b) => b.weight - a.weight)
        .slice(0, 2)
        .map((item) => item.reason);
      return {
        movie: candidate.movie,
        score,
        reasons,
        communityRating: candidate.movie.ratingCount ? candidate.movie.ratingSum / candidate.movie.ratingCount : candidate.movie.providerVoteAverage,
      };
    })
    .sort((a, b) => b.score - a.score || b.communityRating - a.communityRating || b.movie.providerPopularity - a.movie.providerPopularity)
    .slice(0, 4)
    .map(({ communityRating: _communityRating, ...item }) => item);

  return {
    onEveryonesRadar: radar.map((r) => ({
      movie: r.movie,
      metric: r.metric,
      reason: { kind: 'community_signal', label: `On ${r.metric} members' watchlists` },
    })),
    nobodyHasSeen: unseen.map((r) => ({
      movie: r.movie,
      metric: 0,
      reason: { kind: 'community_signal', label: 'Nobody in the club has seen it' },
    })),
    fromTheQueue: queue.map((r) => ({
      movie: r.movie,
      metric: r.metric,
      reason: {
        kind: 'community_signal',
        label: r.metric > 0 ? `${r.metric} already want to see it` : 'Saved for a future round',
      },
    })),
    shortlist,
  };
}

export type ClubActivityItem = {
  id: string;
  type:
    | 'club_member_joined'
    | 'club_movie_picked'
    | 'club_pick_deadline_extended'
    | 'club_movie_selected'
    | 'club_screening_scheduled'
    | 'club_screening_rsvp'
    | 'club_screening_completed'
    | 'club_rating_submitted'
    | 'club_ratings_revealed';
  createdAt: Date;
  actor: { username: string; displayName: string; avatarAssetId: string | null };
  movie: { slug: string; title: string; year: number | null } | null;
  screeningId: string | null;
  hideMovie: boolean;
  finalAverage: number | null;
};

/** A deliberately small, member-only pulse of the things that move a club forward. */
export async function getClubActivity(clubId: string, limit = 8, viewerId: string | null = null): Promise<ClubActivityItem[]> {
  const active = await getActiveRound(clubId);
  const revealedRoundIds = viewerId
    ? new Set((await db.select({ roundId: selectionRoundReveals.roundId }).from(selectionRoundReveals).where(eq(selectionRoundReveals.userId, viewerId))).map((row) => row.roundId))
    : new Set<string>();
  const rows = await db
    .select({ event: activityEvents, username: users.username, displayName: users.displayName, avatarAssetId: users.avatarAssetId, movie: movies, screening: screenings })
    .from(activityEvents)
    .innerJoin(users, eq(users.id, activityEvents.actorId))
    .leftJoin(movies, eq(movies.id, activityEvents.movieId))
    .leftJoin(screenings, eq(screenings.id, activityEvents.screeningId))
    .where(
      and(
        eq(activityEvents.clubId, clubId),
        inArray(activityEvents.type, [
          'club_member_joined',
          'club_movie_picked',
          'club_pick_deadline_extended',
          'club_movie_selected',
          'club_screening_scheduled',
          'club_screening_rsvp',
          'club_screening_completed',
          'club_rating_submitted',
          'club_ratings_revealed',
        ]),
      ),
    )
    .orderBy(desc(activityEvents.createdAt))
    .limit(limit);

  const attributedIds = [...new Set(rows
    .filter((row) => row.event.type === 'club_movie_picked' && row.event.targetUserId)
    .map((row) => row.event.targetUserId as string))];
  const attributed = attributedIds.length
    ? await db.select({ id: users.id, username: users.username, displayName: users.displayName, avatarAssetId: users.avatarAssetId })
      .from(users).where(inArray(users.id, attributedIds))
    : [];
  const attributedById = new Map(attributed.map((user) => [user.id, user]));

  return rows.map((row) => {
    const hideMovie =
      row.event.type === 'club_movie_picked' && active?.id === row.event.metadata.roundId && !active?.picksClosedAt
        || row.event.type === 'club_movie_selected' && typeof row.event.metadata.roundId === 'string' && !revealedRoundIds.has(row.event.metadata.roundId);
    return {
      id: row.event.id,
      type: row.event.type as ClubActivityItem['type'],
      createdAt: row.event.createdAt,
      actor: row.event.type === 'club_movie_picked' && row.event.targetUserId && attributedById.get(row.event.targetUserId)
        ? attributedById.get(row.event.targetUserId)!
        : { username: row.username, displayName: row.displayName, avatarAssetId: row.avatarAssetId },
      movie: !hideMovie && row.movie ? { slug: row.movie.slug, title: row.movie.title, year: row.movie.year } : null,
      screeningId: row.event.screeningId,
      hideMovie,
      finalAverage:
        row.event.type === 'club_ratings_revealed' && row.screening && row.screening.groupRatingCount
          ? row.screening.groupRatingSum / row.screening.groupRatingCount
          : null,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Post-screening helpers                                                     */
/* -------------------------------------------------------------------------- */

export async function getViewerScreeningContext(screening: Screening, userId: string | null) {
  if (!userId) {
    return { attendance: null, hasLogged: false, diaryEntry: null, clubRating: null as number | null };
  }
  const [attendance, screeningEntry, latestEntry, rating] = await Promise.all([
    db
      .select()
      .from(attendances)
      .where(and(eq(attendances.screeningId, screening.id), eq(attendances.userId, userId)))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select()
      .from(diaryEntries)
      .where(
        and(
          eq(diaryEntries.userId, userId),
          eq(diaryEntries.screeningId, screening.id),
          isNull(diaryEntries.deletedAt),
        ),
      )
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select()
      .from(diaryEntries)
      .where(and(eq(diaryEntries.userId, userId), eq(diaryEntries.movieId, screening.movieId), isNull(diaryEntries.deletedAt)))
      .orderBy(desc(diaryEntries.watchedDate), desc(diaryEntries.createdAt))
      .limit(1)
      .then((rows) => rows[0] ?? null),
    db
      .select({ rating: clubRatings.rating })
      .from(clubRatings)
      .where(and(eq(clubRatings.screeningId, screening.id), eq(clubRatings.userId, userId)))
      .limit(1)
      .then((rows) => rows[0]?.rating ?? null),
  ]);

  const diaryEntry = screeningEntry ?? latestEntry;
  const entryTags = diaryEntry
    ? await db.select({ name: tags.name })
      .from(diaryEntryTags)
      .innerJoin(tags, eq(tags.id, diaryEntryTags.tagId))
      .where(eq(diaryEntryTags.diaryEntryId, diaryEntry.id))
      .orderBy(asc(tags.name))
    : [];

  return {
    attendance,
    hasLogged: Boolean(diaryEntry),
    diaryEntry: diaryEntry ? {
      id: diaryEntry.id,
      watchedDate: diaryEntry.watchedDate,
      rating: diaryEntry.rating,
      liked: diaryEntry.liked,
      reviewText: diaryEntry.reviewText,
      containsSpoilers: diaryEntry.containsSpoilers,
      visibility: diaryEntry.visibility,
      viewingContext: diaryEntry.viewingContext,
      tags: entryTags.map((tag) => tag.name),
    } : null,
    clubRating: rating,
  };
}

export async function discoverPublicClubs(limit = 24) {
  return db
    .select({ club: clubs })
    .from(clubs)
    .where(and(eq(clubs.visibility, 'public'), isNull(clubs.deletedAt)))
    .orderBy(desc(clubs.memberCount), desc(clubs.screeningCount))
    .limit(limit)
    .then((rows) => rows.map((r) => r.club));
}

export async function countClubsFor(userId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(clubMembers)
    .where(and(eq(clubMembers.userId, userId), eq(clubMembers.status, 'active')));
  return Number(row?.value ?? 0);
}

/* -------------------------------------------------------------------------- */
/* Weekly ritual                                                              */
/* -------------------------------------------------------------------------- */

export type WeeklyOpenResult = { clubId: string; clubName: string; roundId: string }[];

/**
 * Opens a wheel round for every club whose weekly day has arrived.
 *
 * The gate is the club's local *weekday*, not a precise hour: the job runs once
 * a day, so requiring a specific hour would permanently skip clubs whose
 * timezone puts that hour after the run. `weeklyPickHour` is kept as a stored
 * preference for a finer schedule later.
 *
 * Idempotent in two ways, because a cron can fire late, twice, or overlap a
 * manual round: clubs that already have a live round are skipped, and
 * `weeklyPickLastOpenedAt` stops a second open inside the same six days.
 */
export async function openDueWeeklyRounds(now = new Date()): Promise<WeeklyOpenResult> {
  const candidates = await db
    .select()
    .from(clubs)
    .where(and(eq(clubs.weeklyPickEnabled, true), eq(clubs.selectionCadence, 'weekly'), isNull(clubs.deletedAt)));

  const opened: WeeklyOpenResult = [];

  // Every club runs on Toronto time, so the "which weekday is it" check is one
  // computation for the whole batch rather than one per club.
  const torontoWeekday = new Intl.DateTimeFormat('en-US', {
    timeZone: CLUB_TIME_ZONE,
    weekday: 'short',
  })
    .formatToParts(now)
    .find((part) => part.type === 'weekday')?.value ?? 'Sun';
  const localDay = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(torontoWeekday);

  for (const club of candidates) {
    if (localDay !== club.weeklyPickDay) continue;

    const sixDaysAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
    if (club.weeklyPickLastOpenedAt && club.weeklyPickLastOpenedAt > sixDaysAgo) continue;

    const live = await getActiveRound(club.id);
    if (live) continue;

    try {
      const round = await startRound({
        clubId: club.id,
        userId: club.ownerId,
        title: null,
        mode: 'wheel',
        nominationLimitPerMember: 1,
        // Picks close just before the next weekly slot.
        nominationsCloseAt: new Date(now.getTime() + 6 * 24 * 60 * 60 * 1000),
        votingCloseAt: null,
      });

      await db
        .update(clubs)
        .set({ weeklyPickLastOpenedAt: now })
        .where(eq(clubs.id, club.id));

      await queueClubEmail(
        club.id,
        'submissions_open',
        `What should ${club.name} choose for ${inlineSelectionLabel(roundMovieLabel(club.selectionCadence, round.roundStartAt))}?`,
        (member) => ({
          clubName: club.name,
          clubSlug: club.slug,
          closesAt: null,
          recipientName: member.displayName,
          selectionMovieLabel: roundMovieLabel(club.selectionCadence, round.roundStartAt),
        }),
        { dedupePrefix: `submissions:${round.id}`, preference: 'picksAndVoting' },
      );

      opened.push({ clubId: club.id, clubName: club.name, roundId: round.id });
    } catch (error) {
      console.error('[weekly] could not open round for', club.slug, error);
    }
  }

  return opened;
}

export async function setWeeklyPick(
  clubId: string,
  userId: string,
  settings: { enabled: boolean; day: number; hour: number },
): Promise<void> {
  await requireClubPermission(clubId, userId, 'manage_club_settings');
  const club = await getClubById(clubId);
  if (settings.enabled && club.selectionCadence !== 'weekly') {
    throw new ValidationError('Automatic weekly opening is available only for weekly clubs.');
  }
  await db
    .update(clubs)
    .set({
      weeklyPickEnabled: settings.enabled,
      weeklyPickDay: Math.max(0, Math.min(6, Math.round(settings.day))),
      weeklyPickHour: Math.max(0, Math.min(23, Math.round(settings.hour))),
      updatedAt: new Date(),
    })
    .where(eq(clubs.id, clubId));
}

export async function getScreeningsNeedingReminder(withinHours = 24) {
  const now = new Date();
  const horizon = new Date(now.getTime() + withinHours * 60 * 60 * 1000);
  return db
    .select({ screening: screenings, movie: movies })
    .from(screenings)
    .innerJoin(movies, eq(movies.id, screenings.movieId))
    .where(
      and(
        eq(screenings.status, 'scheduled'),
        isNull(screenings.reminderSentAt),
        gt(screenings.scheduledAt, now),
        lt(screenings.scheduledAt, horizon),
      ),
    );
}

export async function dispatchScreeningReminders(
  withinHours = 24,
): Promise<{ queued: number; screenings: number }> {
  const due = await getScreeningsNeedingReminder(withinHours);
  let queued = 0;
  let sentFor = 0;

  for (const row of due) {
    const result = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(screenings)
        .set({ reminderSentAt: new Date() })
        .where(and(eq(screenings.id, row.screening.id), isNull(screenings.reminderSentAt)))
        .returning({ id: screenings.id });
      if (!claimed) return 0;

      const [club] = await tx.select().from(clubs).where(eq(clubs.id, row.screening.clubId)).limit(1);
      if (!club) return 0;
      const when = new Intl.DateTimeFormat('en-CA', {
        timeZone: CLUB_TIME_ZONE,
        dateStyle: 'full',
        timeStyle: 'short',
      }).format(row.screening.scheduledAt);

      await notifyClub(
        club.id,
        {
          type: 'club_screening_reminder',
          url: `/club/${club.slug}/screening/${row.screening.id}`,
          body: `${row.movie.title} is coming up`,
          dedupeKey: `screening-reminder:${row.screening.id}`,
        },
        tx,
      );
      return queueClubEmail(
        club.id,
        'screening_reminder',
        `${row.movie.title} is coming up`,
        (member) => ({
          clubName: club.name,
          clubSlug: club.slug,
          screeningId: row.screening.id,
          movieTitle: row.movie.title,
          when,
          location: row.screening.location,
          recipientName: member.displayName,
        }),
        {
          dedupePrefix: `screening-reminder:${row.screening.id}`,
          preference: 'movieNightReminders',
        },
        tx,
      );
    });
    queued += result;
    sentFor += 1;
  }
  return { queued, screenings: sentFor };
}
