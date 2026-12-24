import 'server-only';

import { AppError } from '@/server/errors';

/**
 * Runs a share-card handler and answers expected refusals (signed out, private,
 * missing) with their own status. Anything else is a real fault and still throws.
 */
export async function cardRoute(handler: () => Promise<Response>): Promise<Response> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof AppError) return new Response(error.message, { status: error.status });
    throw error;
  }
}
