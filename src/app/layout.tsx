import type { Metadata, Viewport } from 'next';
import { Inter, Instrument_Serif } from 'next/font/google';

import { AppShell } from '@/components/nav/app-shell';
import { Providers } from '@/components/providers';
import { JsonLd } from '@/components/seo/json-ld';
import { BRAND, titleTemplate } from '@/lib/brand';
import { env } from '@/env';
import { getCurrentUser } from '@/server/auth/session';
import { getUnreadNotificationCount } from '@/server/services/notifications';

import './globals.css';

const inter = Inter({
  subsets: ['latin'],
  variable: '--font-inter',
  display: 'swap',
});

const display = Instrument_Serif({
  subsets: ['latin'],
  weight: '400',
  variable: '--font-display',
  display: 'swap',
});

export const metadata: Metadata = {
  metadataBase: new URL(env.siteUrl),
  title: {
    default: BRAND.name,
    template: titleTemplate,
  },
  description: BRAND.description,
  applicationName: BRAND.name,
  manifest: '/manifest.webmanifest',
  openGraph: {
    title: BRAND.name,
    description: BRAND.tagline,
    siteName: BRAND.name,
    url: '/',
    locale: 'en_CA',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: BRAND.name,
    description: BRAND.tagline,
  },
  icons: {
    icon: [{ url: '/icon.svg', type: 'image/svg+xml' }],
    apple: [{ url: '/api/pwa-icon/192?v=3', sizes: '192x192', type: 'image/png' }],
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#08090b' },
    { media: '(prefers-color-scheme: light)', color: '#fbfaf8' },
  ],
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

/**
 * Applied before paint so a light-mode reader never gets a black flash (and
 * vice versa). Kept tiny and dependency-free on purpose.
 */
const themeScript = `
(function(){try{
  var stored = localStorage.getItem('nitrate-theme');
  var theme = stored || 'dark';
  if (theme === 'system') {
    theme = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  document.documentElement.dataset.theme = theme;
}catch(e){document.documentElement.dataset.theme='dark';}})();
`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await getCurrentUser();
  const unreadCount = user ? await getUnreadNotificationCount(user.id) : 0;

  return (
    <html lang="en" data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className={`${inter.variable} ${display.variable}`}>
        <JsonLd
          data={[
            {
              '@context': 'https://schema.org',
              '@type': 'WebSite',
              name: BRAND.name,
              url: env.siteUrl,
              description: BRAND.description,
              potentialAction: {
                '@type': 'SearchAction',
                target: `${env.siteUrl}/search?q={search_term_string}`,
                'query-input': 'required name=search_term_string',
              },
            },
            {
              '@context': 'https://schema.org',
              '@type': 'WebApplication',
              name: BRAND.name,
              url: env.siteUrl,
              description: BRAND.description,
              applicationCategory: 'EntertainmentApplication',
              operatingSystem: 'Web',
            },
          ]}
        />
        <Providers defaultVisibility={user?.defaultEntryVisibility ?? 'public'}>
          <AppShell
            user={
              user
                ? {
                    id: user.id,
                    username: user.username,
                    displayName: user.displayName,
                    avatarAssetId: user.avatarAssetId,
                    role: user.role,
                    onboarded: Boolean(user.onboardingCompletedAt),
                  }
                : null
            }
            unreadCount={unreadCount}
          >
            {children}
          </AppShell>
        </Providers>
      </body>
    </html>
  );
}
