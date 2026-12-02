/**
 * Open and click tracking for broadcasts.
 *  - addBroadcastTracking: wraps every web link in the email so it passes through
 *    our click endpoint, and adds a 1×1 image that loads from our open endpoint.
 *    Both carry {{tracking.token}}, which Ensend fills in per recipient.
 *  - Tracking tokens name the BroadcastRecipient and are signed, so they can't be
 *    guessed or used to mark someone else's email as opened.
 *  - Wrapped links are signed too, so the click endpoint only ever redirects to a
 *    URL that was really in the email (no open redirect).
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import config from '../config';

/** Merge key the per-recipient token is supplied under */
export const TRACKING_TOKEN_KEY = 'tracking.token';

const secret = (): string => config.FIELD_ENCRYPTION_KEY || config.JWT_SECRET;

const sign = (purpose: string, value: string): string =>
  crypto.createHmac('sha256', secret()).update(`${purpose}:${value}`).digest('base64url').slice(0, 22);

const safeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

export const createTrackingToken = (recipientId: string): string => `${recipientId}.${sign('track', recipientId)}`;

/** Returns the BroadcastRecipient id, or null when the token is malformed or forged */
export const verifyTrackingToken = (token: string): string | null => {
  const [recipientId, signature] = token.split('.');
  if (!recipientId || !signature || !mongoose.Types.ObjectId.isValid(recipientId)) return null;
  return safeEqual(sign('track', recipientId), signature) ? recipientId : null;
};

export const signLink = (url: string): string => sign('link', url);

export const verifyLinkSignature = (url: string, signature: string): boolean =>
  Boolean(url && signature) && safeEqual(signLink(url), signature);

const trackingBase = (backendUrl: string): string => `${backendUrl.replace(/\/+$/, '')}/api/v1/public/email`;

const TOKEN_TAG = `{{${TRACKING_TOKEN_KEY}}}`;

const ANCHOR_HREF = /(<a\b[^>]*?\bhref\s*=\s*)(["'])(.*?)\2/gi;

/**
 * Only plain web links are wrapped. Left alone: mailto:/tel:/anchors, and any
 * href containing a merge tag ({{unsubscribe_url}}, personalised URLs), which is
 * filled in per recipient and can't be signed ahead of time.
 */
const isTrackableHref = (href: string): boolean => /^https?:\/\//i.test(href) && !href.includes('{{');

export const addBroadcastTracking = (html: string, backendUrl: string): string => {
  const base = trackingBase(backendUrl);

  const withClicks = html.replace(ANCHOR_HREF, (match, prefix: string, quote: string, rawHref: string) => {
    const href = rawHref.trim().replace(/&amp;/g, '&');
    if (!isTrackableHref(href)) return match;
    const tracked = `${base}/c/${TOKEN_TAG}?u=${encodeURIComponent(href)}&amp;s=${signLink(href)}`;
    return `${prefix}${quote}${tracked}${quote}`;
  });

  const pixel =
    `<img src="${base}/o/${TOKEN_TAG}.gif" width="1" height="1" alt="" ` +
    'style="display:block;width:1px;height:1px;border:0;margin:0;padding:0" />';
  return /<\/body>/i.test(withClicks) ? withClicks.replace(/<\/body>/i, `${pixel}</body>`) : withClicks + pixel;
};
