import type { Metadata } from 'next';

import { ResetPasswordForm } from '@/components/auth/reset-password-form';

export const metadata: Metadata = { title: 'Choose a new password' };

export default function ResetPasswordPage() {
  return (
    <div>
      <h1 className="text-center text-3xl">Choose a new password</h1>
      <p className="mt-2 text-center text-sm text-muted">
        Saving it signs you out everywhere else.
      </p>
      <div className="mt-7">
        <ResetPasswordForm />
      </div>
    </div>
  );
}
