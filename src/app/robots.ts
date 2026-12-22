import type { MetadataRoute } from 'next';

import { env } from '@/env';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: ['ClaudeBot', 'Claude-SearchBot'], disallow: '/' },
      {
        userAgent: '*',
        allow: '/',
        disallow: [
          '/admin/',
          '/api/',
          '/dev/',
          '/settings/',
          '/notifications',
          '/onboarding',
          '/offline',
          '/search',
          '/watchlist',
          '/tonight',
          '/taste-circle',
          '/taste/',
          '/lists/new',
          '/lists/collaboration',
          '/clubs/new',
          '/join/',
          '/share/',
          '/network',
          // Each person page saves a whole filmography to the catalogue.
          '/person/',
        ],
      },
    ],
    sitemap: new URL('/sitemap.xml', env.siteUrl).toString(),
    host: env.siteUrl,
  };
}
