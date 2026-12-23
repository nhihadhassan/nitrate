import type { Metadata } from 'next';
import Link from 'next/link';

import { ForgotPasswordForm } from '@/components/auth/forgot-password-form';

export const metadata: Metadata = { title: 'Forgot your password' };

export default function ForgotPasswordPage() {
  return (
    <div>
      <h1 className="text-center text-3xl">Forgot your password?</h1>
      <p className="mt-2 text-center text-sm text-muted">
        We&rsquo;ll email you a link to choose a new one.
      </p>
      <div className="mt-7">
        <ForgotPasswordForm />
      </div>
      <p className="mt-6 text-center text-sm text-muted">
        <Link href="/login" className="inline-flex min-h-11 items-center font-medium text-ember hover:underline">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
