import { eq } from 'drizzle-orm';

import { requireUser } from '@/server/auth/session';
import { cardRoute } from '@/server/card-route';
import { db } from '@/server/db';
import { users } from '@/server/db/schema';
import { resolveProfileAccess } from '@/server/privacy';
import { getTasteComparison } from '@/server/services/stats';
import { storyCard } from '@/server/story-card';

export const runtime = 'nodejs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(_request: Request, { params }: { params: Promise<{ otherUserId: string }> }) {
  return cardRoute(async () => {
    const user = await requireUser();
    const { otherUserId } = await params;
    // Same rule as the taste page: no card for a profile this viewer cannot open.
    const [other] = UUID_RE.test(otherUserId)
      ? await db.select().from(users).where(eq(users.id, otherUserId)).limit(1)
      : [];
    if (!other || !(await resolveProfileAccess(other, { id: user.id, role: user.role })).canView) {
      return new Response('Not found.', { status: 404 });
    }
    const comparison = await getTasteComparison(user.id, otherUserId);
    return storyCard({
      eyebrow: 'Taste, compared honestly',
      title: `${comparison.left.displayName} & ${comparison.right.displayName}`,
      subtitle: comparison.confidenceLabel,
      metrics: [
        { label: 'shared ratings', value: String(comparison.sharedRatingCount) },
        { label: 'agreements', value: String(comparison.agreements.length) },
        { label: 'disagreements', value: String(comparison.disagreements.length) },
      ],
      posters: [...comparison.sharedFavourites, ...comparison.agreements, ...comparison.disagreements],
    });
  });
}
