'use client';

import { LogDialogProvider } from '@/components/log/log-dialog-provider';
import { PwaLifecycle } from '@/components/pwa/pwa-lifecycle';
import { ToastProvider } from '@/components/ui/toast';
import type { Visibility } from '@/lib/types';

export function Providers({
  children,
  defaultVisibility,
}: {
  children: React.ReactNode;
  defaultVisibility: Visibility;
}) {
  return (
    <ToastProvider>
      <PwaLifecycle />
      <LogDialogProvider defaultVisibility={defaultVisibility}>{children}</LogDialogProvider>
    </ToastProvider>
  );
}
