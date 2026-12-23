/**
 * The film-frame mark for images drawn in code: app icons and share cards.
 * `src/app/icon.svg` holds the same drawing for the browser tab and the header,
 * and `brand-mark.test.ts` fails if the two ever differ.
 */
const FRAME =
  '<rect x="5" y="3" width="14" height="18" rx="1" fill="#08090b"/><g fill="#08090b"><circle cx="2.7" cy="6" r="1"/><circle cx="2.7" cy="12" r="1"/><circle cx="2.7" cy="18" r="1"/><circle cx="21.3" cy="6" r="1"/><circle cx="21.3" cy="12" r="1"/><circle cx="21.3" cy="18" r="1"/></g>';

export const BRAND_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#ff5b2e"/>${FRAME}</svg>`;

/** Fills the whole square, with the frame inside the area a phone never crops. */
const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#ff5b2e"/><g transform="translate(2.4 2.4) scale(.8)">${FRAME}</g></svg>`;

const dataUri = (svg: string) => `data:image/svg+xml;base64,${btoa(svg)}`;

export const BRAND_MARK_SRC = dataUri(BRAND_MARK_SVG);
export const APP_ICON_SRC = dataUri(APP_ICON_SVG);
