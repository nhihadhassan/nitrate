'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useId, useState, useTransition } from 'react';

import { MovieNightDateTrigger } from '@/components/club/movie-night-planner';
import { Button } from '@/components/ui/button';
import { DateTimePicker } from '@/components/ui/date-time-picker';
import { CalendarIcon, ChevronDownIcon, FilmIcon, InfoIcon, LinkIcon, LocationIcon, NoteIcon, PencilIcon, ShareIcon } from '@/components/ui/icons';
import { Field, FormError, inputClass } from '@/components/ui/primitives';
import { Sheet } from '@/components/ui/sheet';
import { useToast } from '@/components/ui/toast';
import { clubLocalInputValue, clubLocalToInstant } from '@/lib/utils';
import { updateScreeningAction } from '@/server/actions/clubs';

type Props = {
  screeningId: string;
  clubSlug: string;
  title: string;
  dateLabel: string;
  scheduledAt: string;
  location: string | null;
  inviteLink: string | null;
  watchLink: string | null;
  notes: string | null;
  canEdit: boolean;
};

export function MovieNightMobileActions(props: Props) {
  const router = useRouter();
  const toast = useToast();
  const [editBase, setEditBase] = useState<Props | null>(null);
  const formId = useId();
  const closeEditor = useCallback(() => setEditBase(null), []);
  const [when, setWhen] = useState(() => clubLocalInputValue(new Date(props.scheduledAt)));
  const [location, setLocation] = useState(props.location ?? '');
  const [inviteLink, setInviteLink] = useState(props.inviteLink ?? '');
  const [watchLink, setWatchLink] = useState(props.watchLink ?? '');
  const [notes, setNotes] = useState(props.notes ?? '');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function openEditor() {
    setWhen(clubLocalInputValue(new Date(props.scheduledAt)));
    setLocation(props.location ?? '');
    setInviteLink(props.inviteLink ?? '');
    setWatchLink(props.watchLink ?? '');
    setNotes(props.notes ?? '');
    setError(null);
    setEditBase(props);
  }

  function save() {
    if (!editBase || pending) return;
    const instant = clubLocalToInstant(when);
    if (Number.isNaN(instant.getTime())) return setError('Choose a date and time.');
    const editedFields = {
      scheduledAt: when !== clubLocalInputValue(new Date(editBase.scheduledAt)) ? instant.toISOString() : undefined,
      location: location !== (editBase.location ?? '') ? location.trim() || null : undefined,
      inviteLink: inviteLink !== (editBase.inviteLink ?? '') ? inviteLink.trim() || null : undefined,
      watchLink: watchLink !== (editBase.watchLink ?? '') ? watchLink.trim() || null : undefined,
      notes: notes !== (editBase.notes ?? '') ? notes.trim() || null : undefined,
    };
    if (Object.values(editedFields).every((value) => value === undefined)) {
      closeEditor();
      return;
    }
    setError(null);
    startTransition(async () => {
      const result = await updateScreeningAction({
        screeningId: props.screeningId,
        clubSlug: props.clubSlug,
        ...editedFields,
      });
      if (!result.ok) return setError(result.error);
      toast({ message: 'Movie night updated', tone: 'success' });
      closeEditor();
      router.refresh();
    });
  }

  async function share() {
    const data = { title: `${props.title} movie night`, url: window.location.href };
    if (navigator.share) await navigator.share(data).catch(() => undefined);
    else {
      await navigator.clipboard.writeText(data.url);
      toast({ message: 'Movie-night link copied', tone: 'success' });
    }
  }

  const quickClass = 'flex min-h-[4.75rem] flex-col items-center justify-center gap-1.5 rounded-xl border border-line bg-canvas-raised px-2 text-center text-xs text-muted transition-colors hover:border-line-strong hover:text-text';

  return (
    <div className="space-y-3 lg:hidden">
      <div className="grid grid-cols-4 gap-2" aria-label="Movie night actions">
        {props.canEdit ? (
          <MovieNightDateTrigger screeningId={props.screeningId} clubSlug={props.clubSlug} dateLabel={props.dateLabel} scheduledAt={props.scheduledAt} className={quickClass} triggerLabel="Reschedule movie night">
            <CalendarIcon className="h-5 w-5 text-text" /> Reschedule
          </MovieNightDateTrigger>
        ) : <span className={`${quickClass} opacity-45`}><CalendarIcon className="h-5 w-5" /> Reschedule</span>}
        {props.inviteLink ? <a href={props.inviteLink} target="_blank" rel="noreferrer noopener" className={quickClass}><ShareIcon className="h-5 w-5" /> Invite link</a> : <span className={`${quickClass} opacity-45`}><ShareIcon className="h-5 w-5" /> Invite link</span>}
        {props.watchLink ? <a href={props.watchLink} target="_blank" rel="noreferrer noopener" className={quickClass}><FilmIcon className="h-5 w-5" /> Watch link</a> : <span className={`${quickClass} opacity-45`}><FilmIcon className="h-5 w-5" /> Watch link</span>}
        <button type="button" onClick={share} className={quickClass}><ShareIcon className="h-5 w-5 text-text" /> Share</button>
      </div>

      <section className="rounded-xl border border-line bg-canvas-raised p-4" aria-labelledby="movie-night-details">
        <div className="flex items-center justify-between gap-3 border-b border-line pb-3">
          <h2 id="movie-night-details" className="flex items-center gap-2 font-display text-xl"><InfoIcon className="h-5 w-5 text-ember" /> Details</h2>
          {props.canEdit ? <button type="button" onClick={openEditor} className="flex min-h-10 items-center gap-1.5 px-2 text-sm font-medium text-ember"><PencilIcon /> Edit</button> : null}
        </div>
        <dl className="divide-y divide-line text-sm">
          <DetailRow icon={<CalendarIcon />} label="When" value={props.dateLabel} />
          {props.location ? <DetailRow icon={<LocationIcon />} label="Where" value={props.location} /> : null}
          {props.inviteLink ? <DetailRow icon={<LinkIcon />} label="Invite link" value={props.inviteLink} href={props.inviteLink} /> : null}
          {props.watchLink ? <DetailRow icon={<FilmIcon />} label="Watch link" value={props.watchLink} href={props.watchLink} /> : null}
          {props.notes ? <DetailRow icon={<NoteIcon />} label="Notes" value={props.notes} /> : null}
        </dl>
      </section>

      <Sheet open={editBase !== null} onClose={closeEditor} title="Edit movie night" description="Toronto time (ET)" size="sm" footer={<div className="flex justify-end gap-2"><Button variant="ghost" size="sm" onClick={closeEditor} disabled={pending}>Cancel</Button><Button variant="primary" size="sm" type="submit" form={formId} disabled={pending}>{pending ? 'Saving…' : 'Save changes'}</Button></div>}>
        <form id={formId} className="space-y-4" onSubmit={(event) => { event.preventDefault(); save(); }}>
          <FormError>{error}</FormError>
          <Field label="When" htmlFor={`${formId}-when`}><DateTimePicker id={`${formId}-when`} value={when} onChange={setWhen} clearable={false} required /></Field>
          <details className="group rounded-lg border border-line bg-canvas/40">
            <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-3 text-sm font-medium text-muted hover:text-text">
              <span>More details</span>
              <ChevronDownIcon className="h-4 w-4 transition-transform duration-200 group-open:rotate-180" />
            </summary>
            <div className="space-y-4 border-t border-line p-3">
              <Field label="Where" htmlFor={`${formId}-location`} optional><input id={`${formId}-location`} value={location} onChange={(event) => setLocation(event.target.value)} maxLength={200} className={inputClass} placeholder="Sam's flat / the Rio / a call" /></Field>
              <Field label="Invite link" htmlFor={`${formId}-invite`} optional><input id={`${formId}-invite`} type="url" value={inviteLink} onChange={(event) => setInviteLink(event.target.value)} maxLength={500} className={inputClass} placeholder="https://partiful.com/e/…" /></Field>
              <Field label="Watch link" htmlFor={`${formId}-watch`} optional><input id={`${formId}-watch`} type="url" value={watchLink} onChange={(event) => setWatchLink(event.target.value)} maxLength={500} className={inputClass} placeholder="https://" /></Field>
              <Field label="Notes" htmlFor={`${formId}-notes`} optional><textarea id={`${formId}-notes`} value={notes} onChange={(event) => setNotes(event.target.value)} rows={3} maxLength={1000} className={inputClass} /></Field>
            </div>
          </details>
        </form>
      </Sheet>
    </div>
  );
}

function DetailRow({ icon, label, value, href }: { icon: React.ReactNode; label: string; value: string; href?: string | null }) {
  return <div className="grid grid-cols-[1.25rem_5.25rem_minmax(0,1fr)] items-center gap-2.5 py-2.5"><dt className="contents"><span className="text-ember">{icon}</span><span className="text-text">{label}</span></dt><dd className="min-w-0 truncate text-muted">{href ? <a href={href} target="_blank" rel="noreferrer noopener" className="hover:text-ember">{value}</a> : value}</dd></div>;
}
