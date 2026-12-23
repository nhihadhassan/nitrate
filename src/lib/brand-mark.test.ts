import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { BRAND_MARK_SVG } from './brand-mark';

describe('brand mark', () => {
  it('is the same drawing as the browser tab icon', () => {
    expect(readFileSync('src/app/icon.svg', 'utf8').trim()).toBe(BRAND_MARK_SVG);
  });
});
