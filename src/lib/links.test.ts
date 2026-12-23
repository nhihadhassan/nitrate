import { describe, expect, it } from 'vitest';

import { internalPath } from './links';

describe('internalPath', () => {
  it('keeps paths on this site', () => {
    for (const path of ['/', '/settings', '/club/velvet?tab=picks#vote', '/onboarding?step=1', '/@ada']) {
      expect(internalPath(path)).toBe(path);
    }
  });

  it('refuses anything that could leave it', () => {
    for (const value of [
      undefined,
      null,
      '',
      'settings',
      'https://example.com',
      'javascript:alert(1)',
      '//example.com',
      '/\\example.com',
      '/\t/example.com',
      '/\n/example.com',
      '/.//example.com',
      '///example.com',
    ]) {
      expect(internalPath(value)).toBeNull();
    }
  });
});
