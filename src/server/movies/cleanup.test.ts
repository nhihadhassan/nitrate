import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import robots from '@/app/robots';

import { CATALOGUE_LIMITS, filmReferenceColumns, nextBatchSize } from './cleanup';

describe('catalogue cleanup', () => {
  it('protects films used by every table that points at one', () => {
    const names = filmReferenceColumns().map(
      (column) => `${getTableConfig(column.table).name}.${column.name}`,
    );
    expect(names.sort()).toEqual([
      'activity_events.movie_id',
      'club_queue_items.movie_id',
      'diary_entries.movie_id',
      'favorite_films.movie_id',
      'import_rows.matched_movie_id',
      'list_activity.movie_id',
      'list_items.movie_id',
      'nominations.movie_id',
      'ownership_copies.movie_id',
      'screening_polls.movie_id',
      'screenings.movie_id',
      'user_movie_state.movie_id',
    ]);
  });

  it('sizes batches from how long the last one took', () => {
    expect(nextBatchSize(1_000, 100, CATALOGUE_LIMITS)).toBe(4_000);
    expect(nextBatchSize(1_000, 6_000, CATALOGUE_LIMITS)).toBe(500);
    expect(nextBatchSize(20_000, 1, CATALOGUE_LIMITS)).toBe(20_000);
    expect(nextBatchSize(1, 60_000, CATALOGUE_LIMITS)).toBe(1);
  });

  it('asks every crawler to skip person pages but not film pages', () => {
    const { rules } = robots();
    const everyone = [rules].flat().find((rule) => rule.userAgent === '*');
    expect(everyone?.disallow).toContain('/person/');
    expect(everyone?.disallow).not.toContain('/film/');
  });
});
