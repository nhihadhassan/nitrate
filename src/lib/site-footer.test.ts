import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const shell = readFileSync(new URL('../components/nav/app-shell.tsx', import.meta.url), 'utf8');
const footer = shell.slice(shell.indexOf('const PROJECTS'));

describe('site footer', () => {
  it('credits the maker and links every other project', () => {
    expect(footer).toContain('Made by Nhihad Hassan, Toronto photographer');
    const siblings = footer.match(/https:\/\/[\w.]*nhihadhassan\.ca/g);
    expect(siblings).toEqual([
      'https://geomaster.nhihadhassan.ca',
      'https://bhalo.nhihadhassan.ca',
      'https://encore.nhihadhassan.ca',
      'https://fairshare.nhihadhassan.ca',
      'https://budgetbuddy.nhihadhassan.ca',
      'https://www.nhihadhassan.ca',
    ]);
  });

  it('shows on phones and keeps the TMDB attribution', () => {
    expect(footer).toMatch(/<footer className="site-footer (?![^"]*\bhidden\b)/);
    expect(footer).toContain('not endorsed or certified by TMDB');
  });
});
