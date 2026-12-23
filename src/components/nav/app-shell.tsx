import Link from 'next/link';

import { BottomNav } from '@/components/nav/bottom-nav';
import { MotionOrchestrator } from '@/components/motion/motion-orchestrator';
import { TopNav, type NavUser } from '@/components/nav/top-nav';
import { BRAND } from '@/lib/brand';

export function AppShell({
  user,
  unreadCount,
  children,
}: {
  user: NavUser | null;
  unreadCount: number;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-dvh flex-col">
      <Link
        href="#main"
        className="sr-only-focusable absolute left-4 top-4 z-[200] rounded-md bg-ember px-3 py-2 text-sm font-medium text-inverse"
      >
        Skip to content
      </Link>

      <TopNav user={user} unreadCount={unreadCount} />

      <main id="main" className="flex-1 md:pb-16">
        <MotionOrchestrator>{children}</MotionOrchestrator>
      </main>

      <SiteFooter />
      <BottomNav user={user} unreadCount={unreadCount} />
    </div>
  );
}

/** This site has no link: it is listed as the one you are on. */
const PROJECTS: { href?: string; label: string }[] = [
  { label: 'Reel Talk, film diary' },
  { href: 'https://geomaster.nhihadhassan.ca', label: 'GeoMaster, geography game' },
  { href: 'https://bhalo.nhihadhassan.ca', label: 'Bhalo, language lessons' },
  { href: 'https://encore.nhihadhassan.ca', label: 'Encore, concert journal' },
  { href: 'https://fairshare.nhihadhassan.ca', label: 'FairShare, shared expenses' },
  { href: 'https://budgetbuddy.nhihadhassan.ca', label: 'BudgetBuddy, spending tracker' },
];

/** Full-height tap targets, except where there is room and a mouse. */
const TAP_TARGET = 'inline-flex min-h-11 items-center';

/** Not prefetched: on a phone these would otherwise all load at the end of every page. */
function FooterLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <li>
      <Link
        href={href}
        prefetch={false}
        className={`${TAP_TARGET} hover:text-ember-soft md:pointer-fine:min-h-0`}
      >
        {children}
      </Link>
    </li>
  );
}

function SiteFooter() {
  return (
    <footer className="site-footer mt-12 border-t border-line px-4 pt-8 md:mt-16 md:px-6 md:pt-10">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 text-sm md:flex-row md:items-start md:justify-between md:gap-8">
        <div className="max-w-xs">
          <p className="font-display text-lg">{BRAND.name}</p>
          <p className="mt-1.5 text-xs leading-relaxed text-dim">{BRAND.tagline}</p>
        </div>
        <nav aria-label="Footer" className="flex gap-10 text-xs md:gap-12">
          <div className="space-y-2">
            <p className="eyebrow">Product</p>
            <ul className="text-muted md:pointer-fine:space-y-1.5">
              <FooterLink href="/explore">Explore</FooterLink>
              <FooterLink href="/clubs">Movie Clubs</FooterLink>
              <FooterLink href="/import">Import from Letterboxd</FooterLink>
            </ul>
          </div>
          <div className="space-y-2">
            <p className="eyebrow">Legal</p>
            <ul className="text-muted md:pointer-fine:space-y-1.5">
              <FooterLink href="/guidelines">Community guidelines</FooterLink>
              <FooterLink href="/terms">Terms</FooterLink>
              <FooterLink href="/privacy">Privacy</FooterLink>
            </ul>
          </div>
        </nav>
        <p className="text-[0.6875rem] leading-relaxed text-dim md:max-w-[15rem]">
          Film metadata and artwork provided by{' '}
          <a
            href="https://www.themoviedb.org/"
            target="_blank"
            rel="noreferrer noopener"
            className="underline underline-offset-2 hover:text-muted"
          >
            TMDB
          </a>
          . This product uses the TMDB API but is not endorsed or certified by TMDB. Streaming
          availability data from{' '}
          <a
            href="https://www.justwatch.com/"
            target="_blank"
            rel="noreferrer noopener"
            className="underline underline-offset-2 hover:text-muted"
          >
            JustWatch
          </a>
          .
        </p>
      </div>

      <div className="mx-auto mt-8 flex max-w-6xl flex-col border-t border-line pt-3 text-[0.8125rem] md:flex-row md:flex-wrap md:items-start md:justify-between md:gap-x-8">
        <a
          href="https://www.nhihadhassan.ca"
          className={`${TAP_TARGET} self-start font-medium underline decoration-current/45 decoration-1 underline-offset-4 hover:text-ember-soft hover:decoration-current md:self-auto`}
        >
          Made by Nhihad Hassan, Toronto photographer
        </a>
        <div className="mt-1 text-muted md:mt-0 md:flex md:items-start md:gap-x-5">
          <p id="projects" className="eyebrow pt-2 md:flex md:min-h-11 md:items-center md:pt-0">
            Projects
          </p>
          <ul aria-labelledby="projects" className="grid grid-cols-2 gap-x-5 sm:grid-cols-3">
            {PROJECTS.map(({ href, label }) => (
              <li key={label}>
                {href ? (
                  <a
                    href={href}
                    className={`${TAP_TARGET} underline-offset-4 hover:text-ember-soft hover:underline`}
                  >
                    {label}
                  </a>
                ) : (
                  <span aria-current="true" className={`${TAP_TARGET} font-medium text-text`}>
                    {label}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </footer>
  );
}
