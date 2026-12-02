/**
 * Public email endpoints
 *  - Unsubscribe links from broadcasts/triggers (GET shows a confirm page, POST opts out;
 *    POST also serves RFC 8058 one-click unsubscribe from mail clients)
 *  - Open and click tracking for broadcasts (tracking image + wrapped links)
 */
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import { logger } from '../config/logger';
import { Contact } from '../models/Contact';
import { EmailSuppression } from '../models/EmailSuppression';
import { BroadcastRecipient } from '../models/BroadcastRecipient';
import { Broadcast } from '../models/Broadcast';
import { parseUnsubscribeToken, type UnsubscribeTarget } from '../utils/emailTemplateRender';
import { verifyLinkSignature, verifyTrackingToken } from '../utils/emailTracking';

/* ---- Unsubscribe ---- */

const page = (title: string, body: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f6f7f9;color:#1f2933;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:16px}
main{background:#fff;border-radius:12px;padding:32px;max-width:420px;width:100%;box-shadow:0 1px 3px rgba(0,0,0,.08);text-align:center}
button{background:#1f2933;color:#fff;border:0;border-radius:8px;padding:12px 20px;font-size:15px;cursor:pointer}</style>
</head><body><main>${body}</main></body></html>`;

const tokenFrom = (req: Request): string => {
  const value = req.query.token ?? (req.body as Record<string, unknown> | undefined)?.token;
  return typeof value === 'string' ? value : '';
};

/** A contact, or an external address in an organization; null when the token is bad */
const targetForToken = (token: string): UnsubscribeTarget | null => {
  const target = parseUnsubscribeToken(token);
  if (!target) return null;
  if (target.type === 'contact') return mongoose.Types.ObjectId.isValid(target.contactId) ? target : null;
  return mongoose.Types.ObjectId.isValid(target.organizationId) ? target : null;
};

/**
 * External recipients go on the organization's suppression list. Any contact in that
 * organization with the same address is opted out too, so the person isn't mailed
 * again just because they're also (or later added) in the CRM.
 */
const optOut = async (target: UnsubscribeTarget): Promise<void> => {
  const optOutUpdate = { $set: { email_opt_out: true, email_opt_out_reason: 'unsubscribed', email_opt_out_at: new Date() } };
  if (target.type === 'contact') {
    await Contact.updateOne({ _id: target.contactId, email_opt_out: { $ne: true } }, optOutUpdate);
    return;
  }

  const organizationId = new mongoose.Types.ObjectId(target.organizationId);
  await EmailSuppression.updateOne(
    { organization_id: organizationId, email: target.email },
    { $setOnInsert: { reason: 'unsubscribed' } },
    { upsert: true }
  ).catch((error) => {
    // Two clicks at once: the other request already added it
    if ((error as { code?: number }).code !== 11000) throw error;
  });
  await Contact.updateMany({ organization_id: organizationId, email: target.email, email_opt_out: { $ne: true } }, optOutUpdate);
};

/**
 * GET /public/email/unsubscribe?token= — confirmation page. Doesn't opt out on its own,
 * so link scanners that prefetch URLs can't unsubscribe people.
 */
export const showUnsubscribePage = (req: Request, res: Response): void => {
  const token = tokenFrom(req);
  if (!targetForToken(token)) {
    res.status(400).type('html').send(page('Invalid link', '<h1>Invalid link</h1><p>This unsubscribe link is invalid or incomplete.</p>'));
    return;
  }

  const safeToken = token.replace(/[^A-Za-z0-9._-]/g, '');
  res.type('html').send(
    page(
      'Unsubscribe',
      `<h1>Unsubscribe</h1><p>Stop receiving these emails?</p>
<form method="post"><input type="hidden" name="token" value="${safeToken}"><button type="submit">Unsubscribe</button></form>`
    )
  );
};

/**
 * POST /public/email/unsubscribe — opt the contact (or external address) out
 */
export const unsubscribe = async (req: Request, res: Response): Promise<void> => {
  const target = targetForToken(tokenFrom(req));
  if (!target) {
    res.status(400).type('html').send(page('Invalid link', '<h1>Invalid link</h1><p>This unsubscribe link is invalid or incomplete.</p>'));
    return;
  }

  try {
    await optOut(target);
    res.type('html').send(page('Unsubscribed', "<h1>You're unsubscribed</h1><p>You won't receive these emails anymore.</p>"));
  } catch (error) {
    logger.error({ err: error }, 'Unsubscribe failed');
    res.status(500).type('html').send(page('Something went wrong', '<h1>Something went wrong</h1><p>Please try again later.</p>'));
  }
};

/* ---- Open and click tracking ---- */

/** Transparent 1×1 GIF */
const TRACKING_PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/**
 * Stamp the first time of an engagement and bump its count. The broadcast's
 * unique counter only moves on the first one, so stats.opened / stats.clicked
 * count people, not repeat opens.
 */
const recordFirst = async (recipientId: string, field: 'opened' | 'clicked'): Promise<void> => {
  const at = `${field}_at`;
  const count = field === 'opened' ? 'open_count' : 'click_count';
  const first = await BroadcastRecipient.findOneAndUpdate(
    { _id: recipientId, [at]: null },
    { $set: { [at]: new Date() }, $inc: { [count]: 1 } }
  )
    .select('broadcast_id')
    .lean();

  if (first) {
    await Broadcast.updateOne({ _id: first.broadcast_id }, { $inc: { [`stats.${field}`]: 1 } });
  } else {
    await BroadcastRecipient.updateOne({ _id: recipientId }, { $inc: { [count]: 1 } });
  }
};

export const recordBroadcastOpen = (recipientId: string): Promise<void> => recordFirst(recipientId, 'opened');

/** A click proves the email was opened, even when the mail app blocked the tracking image */
export const recordBroadcastClick = async (recipientId: string): Promise<void> => {
  await recordFirst(recipientId, 'clicked');
  const unopened = await BroadcastRecipient.findOneAndUpdate(
    { _id: recipientId, opened_at: null },
    { $set: { opened_at: new Date() } }
  )
    .select('broadcast_id')
    .lean();
  if (unopened) await Broadcast.updateOne({ _id: unopened.broadcast_id }, { $inc: { 'stats.opened': 1 } });
};

/**
 * GET /public/email/o/:token — the tracking image. Always returns the GIF, even for
 * a bad token, so a broken image never shows in someone's email.
 */
export const trackOpen = async (req: Request, res: Response): Promise<void> => {
  const recipientId = verifyTrackingToken(String(req.params.token ?? '').replace(/\.gif$/i, ''));
  if (recipientId) {
    await recordBroadcastOpen(recipientId).catch((error) => logger.warn({ err: error }, 'Failed to record email open'));
  }
  res
    .set({
      'Content-Type': 'image/gif',
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      Pragma: 'no-cache',
      Expires: '0'
    })
    .send(TRACKING_PIXEL);
};

/**
 * GET /public/email/c/:token?u=&s= — record a click, then send the reader on to the
 * real link. The link must carry a valid signature, so this can't be used as an
 * open redirect; a bad token still redirects, so the reader never hits a dead end.
 */
export const trackClick = async (req: Request, res: Response): Promise<void> => {
  const url = typeof req.query.u === 'string' ? req.query.u : '';
  const signature = typeof req.query.s === 'string' ? req.query.s : '';
  if (!/^https?:\/\//i.test(url) || !verifyLinkSignature(url, signature)) {
    res.status(400).type('html').send(page('Invalid link', '<h1>Invalid link</h1><p>This link is invalid or incomplete.</p>'));
    return;
  }

  const recipientId = verifyTrackingToken(String(req.params.token ?? ''));
  if (recipientId) {
    await recordBroadcastClick(recipientId).catch((error) => logger.warn({ err: error }, 'Failed to record email click'));
  }
  res.redirect(302, url);
};
