/**
 * Public email endpoints
 *  - Unsubscribe links from broadcasts/triggers (GET shows a confirm page, POST opts out;
 *    POST also serves RFC 8058 one-click unsubscribe from mail clients)
 *  - Open and click tracking for broadcasts (tracking image + wrapped links)
 *  - Sender.net bounce webhooks (bounces/new)
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { Request, Response } from 'express';
import config from '../config';
import { logger } from '../config/logger';
import { Contact, type EmailOptOutReason } from '../models/Contact';
import { BroadcastRecipient } from '../models/BroadcastRecipient';
import { Broadcast } from '../models/Broadcast';
import { TriggerRun } from '../models/TriggerRun';
import { verifyUnsubscribeToken } from '../utils/emailTemplateRender';
import { verifyLinkSignature, verifyTrackingToken } from '../utils/emailTracking';
import { handleError } from '../utils/errorHandler';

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

const findContactForToken = (token: string) => {
  const contactId = verifyUnsubscribeToken(token);
  if (!contactId || !mongoose.Types.ObjectId.isValid(contactId)) return null;
  return contactId;
};

/**
 * GET /public/email/unsubscribe?token= — confirmation page. Doesn't opt out on its own,
 * so link scanners that prefetch URLs can't unsubscribe people.
 */
export const showUnsubscribePage = (req: Request, res: Response): void => {
  const token = tokenFrom(req);
  if (!findContactForToken(token)) {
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
 * POST /public/email/unsubscribe — opt the contact out
 */
export const unsubscribe = async (req: Request, res: Response): Promise<void> => {
  const contactId = findContactForToken(tokenFrom(req));
  if (!contactId) {
    res.status(400).type('html').send(page('Invalid link', '<h1>Invalid link</h1><p>This unsubscribe link is invalid or incomplete.</p>'));
    return;
  }

  try {
    await Contact.updateOne(
      { _id: contactId, email_opt_out: { $ne: true } },
      { $set: { email_opt_out: true, email_opt_out_reason: 'unsubscribed', email_opt_out_at: new Date() } }
    );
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

/* ---- Sender.net bounce webhook ---- */

const timingSafeEqual = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const optOutAddresses = async (
  emails: string[],
  reason: EmailOptOutReason,
  organizationId?: mongoose.Types.ObjectId
): Promise<void> => {
  for (const email of emails) {
    await Contact.updateMany(
      {
        email: { $regex: `^${escapeRegex(email.trim())}$`, $options: 'i' },
        email_opt_out: { $ne: true },
        ...(organizationId ? { organization_id: organizationId } : {})
      },
      { $set: { email_opt_out: true, email_opt_out_reason: reason, email_opt_out_at: new Date() } }
    );
  }
};

const firstString = (...values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim() !== '');

/**
 * Apply one Sender.net bounce event. Sender doesn't publish the bounces/new
 * schema, so the address, email id and bounce type are read from the fields
 * its other payloads use, at the top level or under `data`.
 */
export const applySenderBounce = async (event: Record<string, any>): Promise<void> => {
  const data: Record<string, any> = event?.data && typeof event.data === 'object' ? event.data : event ?? {};
  const email = firstString(data.email, data.recipient, data.to?.email, data.subscriber?.email, event?.email);
  const messageId = firstString(data.emailId, data.email_id, data.message_id, event?.emailId);
  const bounceType = firstString(data.bounce_type, data.type, data.status?.email)?.toLowerCase() ?? '';

  if (!email) {
    logger.warn({ event }, 'Sender.net bounce webhook without a recipient address');
    return;
  }
  // A soft bounce (full mailbox, greylisting) isn't a dead address
  if (bounceType.includes('soft')) return;

  if (messageId) {
    const recipient = await BroadcastRecipient.findOneAndUpdate(
      { message_id: messageId, status: { $ne: 'bounced' } },
      { $set: { status: 'bounced' } }
    ).lean();
    if (recipient) {
      await Broadcast.updateOne({ _id: recipient.broadcast_id }, { $inc: { 'stats.bounced': 1 } });
    } else {
      await TriggerRun.updateOne({ message_id: messageId }, { $set: { error: 'Hard bounce' } });
    }
  }

  // A hard bounce means the address is dead everywhere
  await optOutAddresses([email], 'bounced');
};

/**
 * POST /api/webhooks/sender?secret= — Sender.net delivers bounces/new events here
 */
export const handleSenderWebhook = async (req: Request, res: Response): Promise<void> => {
  const secret = typeof req.query.secret === 'string' ? req.query.secret : '';
  if (!config.SENDER_WEBHOOK_SECRET || !timingSafeEqual(secret, config.SENDER_WEBHOOK_SECRET)) {
    res.status(403).json({ status: false, message: 'Invalid secret' });
    return;
  }

  try {
    const body = req.body as unknown;
    const events = Array.isArray(body) ? body : [body];
    for (const event of events) await applySenderBounce(event as Record<string, any>);
    res.json({ status: true });
  } catch (error) {
    handleError(res, error, 'Failed to process webhook');
  }
};
