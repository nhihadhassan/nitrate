import 'server-only';

import { createHmac, timingSafeEqual } from 'node:crypto';

import { env } from '@/env';

/**
 * Password reset links carry a signed token instead of a stored one.
 *
 * The signature covers the account's current password hash and email, so a link
 * stops working the moment either changes. That is what makes it single use,
 * without a table to migrate or prune.
 */
export const RESET_TTL_MS = 60 * 60 * 1000;

export type ResetSubject = { id: string; email: string; passwordHash: string };

function sign(subject: ResetSubject, expiresAt: number): Buffer {
  return createHmac('sha256', env.sessionSecret)
    .update(
      JSON.stringify([
        'password-reset',
        subject.id,
        expiresAt,
        subject.email.toLowerCase(),
        subject.passwordHash,
      ]),
    )
    .digest();
}

export function createResetToken(subject: ResetSubject, now = Date.now()): string {
  const expiresAt = now + RESET_TTL_MS;
  return `${subject.id}.${expiresAt}.${sign(subject, expiresAt).toString('base64url')}`;
}

const TOKEN = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.(\d{13})\.([\w-]{43})$/;

/** The account a token claims to be for. Proves nothing until it is verified. */
export function resetTokenUserId(token: string): string | null {
  return TOKEN.exec(token)?.[1] ?? null;
}

export function verifyResetToken(
  token: string,
  subject: ResetSubject,
  now = Date.now(),
): boolean {
  const match = TOKEN.exec(token);
  if (!match || match[1] !== subject.id) return false;
  const expiresAt = Number(match[2]);
  if (expiresAt <= now) return false;
  const given = Buffer.from(match[3], 'base64url');
  const expected = sign(subject, expiresAt);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
