import { describe, expect, it } from 'vitest';

import imageLoader from './image-loader';

const tmdb = (size: string) => `https://image.tmdb.org/t/p/${size}/abc.jpg`;

describe('imageLoader', () => {
  it('picks the smallest TMDB size that covers the requested width', () => {
    expect(imageLoader({ src: tmdb('w780'), width: 340 })).toBe(tmdb('w342'));
    expect(imageLoader({ src: tmdb('original'), width: 828 })).toBe(tmdb('w1280'));
  });

  it('never goes above the size the caller asked for', () => {
    expect(imageLoader({ src: tmdb('w342'), width: 1920 })).toBe(tmdb('w342'));
    expect(imageLoader({ src: tmdb('h632'), width: 640 })).toBe(tmdb('h632'));
    expect(imageLoader({ src: tmdb('original'), width: 1920 })).toBe(tmdb('original'));
  });

  it('leaves images from elsewhere alone', () => {
    expect(imageLoader({ src: '/media/abc', width: 64 })).toBe('/media/abc');
  });
});
