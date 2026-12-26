/**
 * next/image loader that uses TMDB's own resized copies instead of Vercel's
 * image optimizer, whose free monthly quota a few busy days can use up. Once it
 * is gone every uncached size answers 402 and the artwork disappears.
 */
const TMDB_URL = /^(https:\/\/image\.tmdb\.org\/t\/p\/)(w\d+|h632|original)(\/.+)$/;
const TMDB_WIDTHS = [45, 92, 154, 185, 300, 342, 500, 780, 1280];

export default function imageLoader({ src, width }: { src: string; width: number }): string {
  const match = TMDB_URL.exec(src);
  if (!match) return src;

  const [, base, size, path] = match;
  // The size in `src` is the ceiling: callers pick it for the sharpest they need.
  // h632 is a height; those portraits are about 421px wide.
  const ceiling = size === 'original' ? Infinity : size === 'h632' ? 421 : Number(size!.slice(1));
  const fit = TMDB_WIDTHS.find((candidate) => candidate >= width);

  return fit && fit < ceiling ? `${base}w${fit}${path}` : src;
}
