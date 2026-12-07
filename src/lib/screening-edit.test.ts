import { describe, expect, it } from 'vitest';

import { screeningEditPatch } from './screening-edit';

const original = {
  scheduledAt: '2026-12-13T00:00:00.000Z',
  location: 'The cinema',
  watchLink: null,
  inviteLink: 'https://example.com/invite',
  notes: 'Bring snacks',
};
const draft = { ...original, when: '2026-12-12T19:00' };

describe('screeningEditPatch', () => {
  it('keeps unchanged fields out of a location-only edit', () => {
    expect(screeningEditPatch(original, { ...draft, location: '  At home  ' })).toEqual({ location: 'At home' });
  });

  it('saves a new date and clears a link only when explicitly changed', () => {
    expect(screeningEditPatch(original, { ...draft, when: '2026-12-12T20:30', inviteLink: '' })).toEqual({
      scheduledAt: '2026-12-13T01:30:00.000Z',
      inviteLink: null,
    });
  });

  it('distinguishes an empty edit from invalid date input', () => {
    expect(screeningEditPatch(original, draft)).toEqual({});
    expect(screeningEditPatch(original, { ...draft, when: '' })).toBeNull();
  });
});
