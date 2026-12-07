import { clubLocalInputValue, clubLocalToInstant } from '@/lib/utils';

type ScreeningDetails = {
  scheduledAt: string;
  location: string | null;
  watchLink: string | null;
  inviteLink: string | null;
  notes: string | null;
};

export function screeningEditPatch(
  original: ScreeningDetails,
  draft: Omit<ScreeningDetails, 'scheduledAt'> & { when: string },
): Partial<ScreeningDetails> | null {
  const patch: Partial<ScreeningDetails> = {};
  if (draft.when !== clubLocalInputValue(new Date(original.scheduledAt))) {
    if (draft.when.length !== 16 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(draft.when)) return null;
    const date = clubLocalToInstant(draft.when);
    if (Number.isNaN(date.getTime())) return null;
    patch.scheduledAt = date.toISOString();
  }

  const fields = ['location', 'watchLink', 'inviteLink', 'notes'] as const;
  for (const field of fields) {
    const value = draft[field]?.trim() || null;
    const previous = original[field]?.trim() || null;
    if (value !== previous) patch[field] = value;
  }
  return patch;
}
