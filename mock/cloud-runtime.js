import { PREVIEW_APP_ORIGIN, PREVIEW_POSTCODE_ORIGIN } from './preview-origins.mjs';

// The existing cloud flags enable the interactive writer and SMS lookup in both builds.
export const payappEnabled = document.querySelector('meta[name="postcard-payment"]')?.content === 'payapp';

// Import before the app modules. Address search reads its paired origin at module initialization.
// Local development supplies its own configuration in server/static.mjs.
if (document.querySelector('meta[name="postcard-runtime"]')?.content === 'cloud') {
    window.__POSTCARD_PREVIEW__ = true;
    window.__POSTCARD_MOCK__ = true;
    window.__POSTCARD_SHARE_ORIGIN__ = location.hostname.endsWith('.vercel.app') ? PREVIEW_APP_ORIGIN : location.origin;
    window.__POSTCARD_POSTCODE_ORIGIN__ = PREVIEW_POSTCODE_ORIGIN;
}
