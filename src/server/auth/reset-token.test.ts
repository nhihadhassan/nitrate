import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createResetToken, RESET_TTL_MS, resetTokenUserId, verifyResetToken } from './reset-token';

const user = {
  id: '3f0c1a52-6d0e-4b57-9c55-0a4f8f3f9d11',
  email: 'Ada@example.test',
  passwordHash: 'scrypt$old',
};
const now = 1_790_000_000_000;

describe('password reset token', () => {
  beforeEach(() => vi.stubEnv('SESSION_SECRET', 'test-secret-at-least-32-bytes-long-0000'));

  it('accepts its own account until it expires', () => {
    const token = createResetToken(user, now);
    expect(resetTokenUserId(token)).toBe(user.id);
    expect(verifyResetToken(token, user, now)).toBe(true);
    expect(verifyResetToken(token, user, now + RESET_TTL_MS - 1)).toBe(true);
    expect(verifyResetToken(token, user, now + RESET_TTL_MS)).toBe(false);
  });

  it('stops working once the password or email changes', () => {
    const token = createResetToken(user, now);
    expect(verifyResetToken(token, { ...user, passwordHash: 'scrypt$new' }, now)).toBe(false);
    expect(verifyResetToken(token, { ...user, email: 'new@example.test' }, now)).toBe(false);
  });

  it('rejects another account, a longer expiry and a different secret', () => {
    const token = createResetToken(user, now);
    const other = { ...user, id: '9a0c1a52-6d0e-4b57-9c55-0a4f8f3f9d99' };
    expect(verifyResetToken(token, other, now)).toBe(false);
    expect(verifyResetToken(token.replace(user.id, other.id), other, now)).toBe(false);
    const [id, expiry, signature] = token.split('.');
    expect(verifyResetToken(`${id}.${Number(expiry) + 1}.${signature}`, user, now)).toBe(false);
    vi.stubEnv('SESSION_SECRET', 'another-secret-at-least-32-bytes-long-00');
    expect(verifyResetToken(token, user, now)).toBe(false);
  });

  it('ignores text that is not a token', () => {
    for (const text of ['', 'a.b.c', `${user.id}.${now}.`, `${user.id}' or 1=1`]) {
      expect(resetTokenUserId(text)).toBeNull();
      expect(verifyResetToken(text, user, now)).toBe(false);
    }
  });
});
