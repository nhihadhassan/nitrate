import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * A layout can hide a private club's page, but Next still renders the page and
 * sends its data to the browser. So every file under /club/[slug] has to turn
 * outsiders away itself, before it loads anything else.
 */
const ROOT = join(process.cwd(), 'src/app/club/[slug]');
const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((file) =>
  /(^|\/)(page\.tsx|route\.tsx?)$/.test(file),
);

// Refuses outsiders inside getClubYearbook rather than in the page.
const CHECKED_IN_SERVICE = ['yearbook/page.tsx'];

describe('club page privacy', () => {
  it('finds the club pages', () => {
    expect(files).toContain('page.tsx');
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  it.each(files)('%s checks access itself', (file) => {
    const source = readFileSync(join(ROOT, file), 'utf8');
    if (CHECKED_IN_SERVICE.includes(file)) {
      expect(source).toMatch(/getClubYearbook\(club\.id, year, user\?\.id \?\? null\)/);
      return;
    }
    expect(source).toMatch(
      /if \(!canViewClub\(club, membership\)\) return null;|membership\??\.status !== 'active'[) ]|if \(!isMember\)|if \(!isAdmin\)/,
    );
  });
});
