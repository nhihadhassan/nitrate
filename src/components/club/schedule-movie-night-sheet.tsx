'use client';

import { useCallback, useEffect, useId, useState } from 'react';

import { ScheduleScreeningForm } from '@/components/club/schedule-screening-form';
import { ScreeningPoll } from '@/components/club/screening-poll';
import { Button } from '@/components/ui/button';
import { Sheet } from '@/components/ui/sheet';
import { cn } from '@/lib/utils';

type Poll = Parameters<typeof ScreeningPoll>[0]['poll'];

type ScheduleOptions = {
  clubId: string;
  clubSlug: string;
  roundId: string;
  movie: { movieId: string; title: string; year: number | null; posterPath: string | null };
  autoOpenHash?: 'club-schedule';
};

export function ScheduleMovieNightSheet({ poll, ...options }: ScheduleOptions & { poll: Poll }) {
  if (poll?.status === 'open') {
    return <ScreeningPoll clubId={options.clubId} clubSlug={options.clubSlug} roundId={options.roundId} isAdmin poll={poll} />;
  }

  return <SchedulingOptions {...options} />;
}

function SchedulingOptions({ clubId, clubSlug, roundId, movie, autoOpenHash }: ScheduleOptions) {
  const [open, setOpen] = useState(false);

  const [mode, setMode] = useState<'date' | 'poll'>('date');
  const methodName = useId();
  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!autoOpenHash) return;

    function openFromHash() {
      const hash = window.location.hash;
      if (hash === `#${autoOpenHash}` || hash === '#club-schedule-m') {
        setOpen(true);
        window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`);
      }
    }

    const frame = window.requestAnimationFrame(openFromHash);
    window.addEventListener('hashchange', openFromHash);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('hashchange', openFromHash);
    };
  }, [autoOpenHash]);

  return (
    <>
      <div className="flex justify-center">
        <Button variant="primary" size="lg" onClick={() => setOpen(true)}>Choose a date</Button>
      </div>
      <Sheet open={open} onClose={close} title="Schedule movie night" description={movie.title} size="lg">
        <fieldset className="mb-5 grid grid-cols-2 rounded-lg bg-surface p-1">
          <legend className="sr-only">Scheduling method</legend>
          {(['date', 'poll'] as const).map((item) => (
            <label key={item} className="relative cursor-pointer">
              <input
                type="radio"
                name={methodName}
                value={item}
                checked={mode === item}
                onChange={() => setMode(item)}
                className="peer sr-only"
              />
              <span className={cn(
                'flex min-h-11 items-center justify-center rounded-md px-3 text-center text-sm transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-iris',
                mode === item ? 'bg-canvas-raised font-medium text-text shadow-sm' : 'text-muted hover:text-text',
              )}>
                {item === 'date' ? 'Choose a date' : 'Ask everyone'}
              </span>
            </label>
          ))}
        </fieldset>
        {mode === 'date' ? (
          <ScheduleScreeningForm clubId={clubId} clubSlug={clubSlug} roundId={roundId} movie={movie} />
        ) : (
          <ScreeningPoll clubId={clubId} clubSlug={clubSlug} roundId={roundId} isAdmin poll={null} />
        )}
      </Sheet>
    </>
  );
}
