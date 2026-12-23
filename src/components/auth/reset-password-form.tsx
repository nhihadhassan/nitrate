'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useSyncExternalStore, useTransition } from 'react';

import { Button } from '@/components/ui/button';
import { Field, FormError, inputClass } from '@/components/ui/primitives';
import { resetPasswordAction } from '@/server/actions/auth';

function subscribe(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

/** The token sits after the `#`, which browsers never send to a server or log. */
function readToken() {
  return new URLSearchParams(window.location.hash.slice(1)).get('token') ?? '';
}

export function ResetPasswordForm() {
  const router = useRouter();
  const token = useSyncExternalStore<string | null>(subscribe, readToken, () => null);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});

  if (token === '') {
    return (
      <div className="space-y-4 text-center text-sm leading-relaxed text-muted">
        <p>This link is incomplete. Open it from the email again, or ask for a new one.</p>
        <NewLink />
      </div>
    );
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const password = String(data.get('password') ?? '');
        setError(null);
        setFields({});
        if (password !== String(data.get('confirmation') ?? '')) {
          setFields({ confirmation: 'The two passwords do not match.' });
          return;
        }
        startTransition(async () => {
          const result = await resetPasswordAction({ token, password });
          if (!result.ok) {
            setError(result.error);
            setFields(result.fields ?? {});
            return;
          }
          router.replace(result.data.next);
          router.refresh();
        });
      }}
    >
      <FormError>{error}</FormError>

      <Field
        label="New password"
        htmlFor="password"
        error={fields.password}
        hint="At least 10 characters. A short phrase beats a scrambled word."
      >
        <input
          id="password"
          name="password"
          type="password"
          autoComplete="new-password"
          required
          minLength={10}
          maxLength={200}
          className={inputClass}
        />
      </Field>

      <Field label="Type it again" htmlFor="confirmation" error={fields.confirmation}>
        <input
          id="confirmation"
          name="confirmation"
          type="password"
          autoComplete="new-password"
          required
          className={inputClass}
        />
      </Field>

      <Button
        type="submit"
        variant="primary"
        size="lg"
        disabled={pending || token === null}
        className="w-full justify-center"
      >
        {pending ? 'Saving…' : 'Save and sign in'}
      </Button>
      {error ? (
        <p className="text-center text-sm">
          <NewLink />
        </p>
      ) : null}
    </form>
  );
}

function NewLink() {
  return (
    <Link href="/forgot-password" className="inline-flex min-h-11 items-center font-medium text-ember hover:underline">
      Get a new link
    </Link>
  );
}
