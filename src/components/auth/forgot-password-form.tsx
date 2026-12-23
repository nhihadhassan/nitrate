'use client';

import { useState, useTransition } from 'react';

import { Button } from '@/components/ui/button';
import { Field, FormError, inputClass } from '@/components/ui/primitives';
import { requestPasswordResetAction } from '@/server/actions/auth';

export function ForgotPasswordForm() {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(false);

  if (sent) {
    return (
      <div role="status" className="space-y-3 text-center text-sm leading-relaxed text-muted">
        <p className="text-base font-medium text-text">Check your email</p>
        <p>
          If those details match an account, a link to choose a new password is on its way. It works
          once, for an hour.
        </p>
        <p>Nothing after a few minutes? Look in your spam folder, then try again.</p>
        <Button variant="outline" size="sm" onClick={() => setSent(false)}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setError(null);
        setFields({});
        startTransition(async () => {
          const result = await requestPasswordResetAction({
            identifier: String(data.get('identifier') ?? ''),
          });
          if (!result.ok) {
            setError(result.error);
            setFields(result.fields ?? {});
            return;
          }
          setSent(true);
        });
      }}
    >
      <FormError>{error}</FormError>

      <Field label="Email or username" htmlFor="identifier" error={fields.identifier}>
        <input
          id="identifier"
          name="identifier"
          autoComplete="username"
          autoCapitalize="none"
          required
          maxLength={254}
          autoFocus
          className={inputClass}
        />
      </Field>

      <Button type="submit" variant="primary" size="lg" disabled={pending} className="w-full justify-center">
        {pending ? 'Sending…' : 'Email me a link'}
      </Button>
    </form>
  );
}
