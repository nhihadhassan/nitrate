import 'server-only';

import { and, eq, inArray, is, lt, notExists, sql, type SQL } from 'drizzle-orm';
import { getTableConfig, PgTable, type PgColumn } from 'drizzle-orm/pg-core';

import { db, schema, type Tx } from '@/server/db';
import {
  credits,
  movieGenres,
  movies,
  people,
  personFollows,
  providerCache,
  recommendationFeedback,
} from '@/server/db/schema';

/**
 * Keeps the film catalogue from growing without limit.
 *
 * Every film shown in search, a rail or a filmography is saved as a row (see
 * `ensureMoviesFromSummaries`), so one crawler walking person pages can add
 * hundreds of thousands. Nothing a member has touched is ever removed. A
 * removed film is saved again when search or a rail next shows it; until then
 * its old `/film/<slug>` link is a 404.
 */
export const CATALOGUE_LIMITS = {
  /** Obscure, unused films go once nobody has been shown them for this long. */
  staleDays: 30,
  /** Films with this many provider votes are in the sitemap; keep them. */
  sitemapVotes: 100,
  /** Hard ceiling on unused films, whatever their age or popularity. */
  maxUnused: 10_000,
  /**
   * Even over the ceiling, leave films shown this recently: somebody may have
   * the page open. Must stay longer than `SEEN_INTERVAL_MS` in catalog.ts.
   */
  minIdleDays: 1,
  /** Batches grow or shrink from `batchSize` to take about `batchTargetMs`. */
  batchSize: 1_000,
  maxBatchSize: 20_000,
  batchTargetMs: 3_000,
  /** The daily job has 60 seconds in total. */
  budgetMs: 25_000,
};

type Limits = typeof CATALOGUE_LIMITS;

/**
 * Every column with a foreign key to `movies`, except the film's own credits
 * and genres. Read from the schema so that a table added later protects its
 * films without anybody having to remember this file.
 */
export function filmReferenceColumns(): PgColumn[] {
  const own = new Set<PgTable>([credits, movieGenres]);
  return Object.values(schema).flatMap((table) => {
    if (!is(table, PgTable) || own.has(table)) return [];
    return getTableConfig(table).foreignKeys.flatMap((key) => {
      const { columns, foreignTable } = key.reference();
      return foreignTable === (movies as PgTable) ? columns : [];
    });
  });
}

function notReferenced(tx: Tx, column: PgColumn, id: PgColumn): SQL {
  return notExists(tx.select({ one: sql`1` }).from(column.table).where(eq(column, id)));
}

/** Feedback stores its target as plain text, so no foreign key protects it. */
function noFeedback(tx: Tx, type: 'movie' | 'person', id: PgColumn): SQL {
  return notExists(
    tx
      .select({ one: sql`1` })
      .from(recommendationFeedback)
      .where(
        and(
          eq(recommendationFeedback.targetType, type),
          eq(recommendationFeedback.targetId, sql`${id}::text`),
        ),
      ),
  );
}

function unusedFilm(tx: Tx): SQL {
  return and(
    ...filmReferenceColumns().map((column) => notReferenced(tx, column, movies.id)),
    noFeedback(tx, 'movie', movies.id),
  )!;
}

function unusedPerson(tx: Tx): SQL {
  return and(
    notReferenced(tx, credits.personId, people.id),
    notReferenced(tx, personFollows.personId, people.id),
    noFeedback(tx, 'person', people.id),
  )!;
}

/**
 * How long a delete takes depends on tables that grow on their own (import
 * history is scanned once per film), so size each batch from the last one
 * rather than trusting a fixed number to fit the time budget.
 */
export function nextBatchSize(size: number, tookMs: number, limits: Limits): number {
  const scale = Math.min(4, Math.max(0.1, limits.batchTargetMs / Math.max(1, tookMs)));
  return Math.min(limits.maxBatchSize, Math.max(1, Math.round(size * scale)));
}

/** Stops one slow batch from outliving the job; it rolls back and is retried. */
async function limitStatement(tx: Tx, deadline: number): Promise<void> {
  const ms = Math.max(1_000, deadline - Date.now() + 5_000);
  await tx.execute(sql.raw(`set local statement_timeout = ${Math.round(ms)}`));
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 86_400_000);
}

/**
 * Deletes one batch. Rows are locked first and checked again in a second
 * statement: a member logging the film in between would otherwise have their
 * new diary entry removed along with it by the foreign key's cascade.
 */
async function deleteFilms(
  extra: SQL | undefined,
  order: SQL[],
  limit: number,
  deadline: number,
): Promise<{ found: number; removed: number }> {
  return db.transaction(async (tx) => {
    await limitStatement(tx, deadline);
    const locked = await tx
      .select({ id: movies.id })
      .from(movies)
      .where(and(extra, unusedFilm(tx)))
      .orderBy(...order)
      .limit(limit)
      .for('update', { skipLocked: true });
    if (!locked.length) return { found: 0, removed: 0 };

    const removed = await tx
      .delete(movies)
      .where(and(inArray(movies.id, locked.map((row) => row.id)), unusedFilm(tx)))
      .returning({ id: movies.id });
    return { found: locked.length, removed: removed.length };
  });
}

async function deletePeople(
  limit: number,
  deadline: number,
): Promise<{ found: number; removed: number }> {
  return db.transaction(async (tx) => {
    await limitStatement(tx, deadline);
    const locked = await tx
      .select({ id: people.id })
      .from(people)
      .where(and(lt(people.createdAt, daysAgo(1)), unusedPerson(tx)))
      .limit(limit)
      .for('update', { skipLocked: true });
    if (!locked.length) return { found: 0, removed: 0 };

    const removed = await tx
      .delete(people)
      .where(and(inArray(people.id, locked.map((row) => row.id)), unusedPerson(tx)))
      .returning({ id: people.id });
    return { found: locked.length, removed: removed.length };
  });
}

/**
 * Unused films the ceiling applies to. Films too recent to delete are left out
 * of the count as well: otherwise a crawl in progress pushes the total over and
 * older, better-known films are removed to make room for it.
 */
async function countIdleFilms(idleSince: Date, deadline: number): Promise<number> {
  return db.transaction(async (tx) => {
    await limitStatement(tx, deadline);
    const [row] = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(movies)
      .where(and(lt(movies.updatedAt, idleSince), unusedFilm(tx)));
    return row?.value ?? 0;
  });
}

export type CatalogueCleanup = {
  films: number;
  people: number;
  lookups: number;
  /** False when time ran out; the next daily run carries on. */
  finished: boolean;
};

export async function pruneCatalogue(overrides: Partial<Limits> = {}): Promise<CatalogueCleanup> {
  const limits = { ...CATALOGUE_LIMITS, ...overrides };
  const deadline = Date.now() + limits.budgetMs;
  const result: CatalogueCleanup = { films: 0, people: 0, lookups: 0, finished: false };

  const lookups = await db
    .delete(providerCache)
    .where(lt(providerCache.expiresAt, new Date()))
    .returning({ key: providerCache.key });
  result.lookups = lookups.length;

  let size = limits.batchSize;
  async function timed<T>(batch: () => Promise<T>): Promise<T> {
    const started = Date.now();
    const outcome = await batch();
    size = nextBatchSize(size, Date.now() - started, limits);
    return outcome;
  }

  // 1. Obscure films nobody has been shown for a month.
  for (;;) {
    if (Date.now() >= deadline) return result;
    const limit = size;
    const { found, removed } = await timed(() =>
      deleteFilms(
        and(
          lt(movies.updatedAt, daysAgo(limits.staleDays)),
          lt(movies.providerVoteCount, limits.sitemapVotes),
        ),
        [sql`${movies.updatedAt} asc`],
        limit,
        deadline,
      ),
    );
    result.films += removed;
    if (found < limit) break;
  }

  // 2. Still too many unused films: drop the least known until under the ceiling.
  const idleSince = daysAgo(limits.minIdleDays);
  let excess = (await countIdleFilms(idleSince, deadline)) - limits.maxUnused;
  while (excess > 0) {
    if (Date.now() >= deadline) return result;
    const limit = Math.min(size, excess);
    const { removed } = await timed(() =>
      deleteFilms(
        lt(movies.updatedAt, idleSince),
        [sql`${movies.providerVoteCount} asc`, sql`${movies.updatedAt} asc`],
        limit,
        deadline,
      ),
    );
    if (!removed) break;
    result.films += removed;
    excess -= removed;
  }

  // 3. Cast and crew left with no films.
  size = limits.batchSize;
  for (;;) {
    if (Date.now() >= deadline) return result;
    const limit = size;
    const { found, removed } = await timed(() => deletePeople(limit, deadline));
    result.people += removed;
    if (found < limit) break;
  }

  result.finished = true;
  return result;
}
