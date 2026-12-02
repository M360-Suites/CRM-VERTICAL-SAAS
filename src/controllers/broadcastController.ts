/**
 * Broadcasts — bulk email to contacts, and to external addresses typed in by the user,
 * through Ensend (batches of 250), with send history
 */
import mongoose from 'mongoose';
import { Response } from 'express';
import { AuthRequest } from '../types';
import { Broadcast, type IBroadcastAudience, type IExternalRecipient } from '../models/Broadcast';
import { BroadcastRecipient } from '../models/BroadcastRecipient';
import { EmailTemplate } from '../models/EmailTemplate';
import { Contact, type Temperature } from '../models/Contact';
import { EmailSuppression } from '../models/EmailSuppression';
import { Organization } from '../models/Organization';
import { User } from '../models/User';
import { requireOrganization } from '../utils/tenant';
import { optionalEnum, optionalObjectId, optionalString, parsePaging } from '../utils/revopsInput';
import { prepareTemplateHtml, testMergeValues } from '../utils/emailTemplateRender';
import { isEmailConfigured, sendBroadcastBatch, toEnsendTemplate } from '../utils/ensendMailer';
import { buildAudienceFilter, cancelBroadcast, hasRecipients, startBroadcast } from '../services/broadcastService';
import { isValidEmail, normalizeHeader, parseCsvRows } from '../utils/csvImport';
import { logger } from '../config/logger';
import { handleError } from '../utils/errorHandler';

const MAX_HTML_LENGTH = 500_000;
const MAX_DESIGN_LENGTH = 500_000;
const MAX_TEST_RECIPIENTS = 5;
const MAX_AUDIENCE_IDS = 10_000;
const MAX_EXTERNAL_RECIPIENTS = 10_000;
const BROADCAST_STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'cancelled', 'failed'] as const;
const RECIPIENT_STATUSES = ['queued', 'sending', 'sent', 'failed', 'bounced', 'complained', 'skipped'] as const;
/** not_opened = delivered (status sent) but never opened */
const ENGAGEMENT_FILTERS = ['opened', 'clicked', 'not_opened'] as const;
const TEMPERATURES: readonly Temperature[] = ['hot', 'warm', 'cold'];

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseIdList = (value: unknown, field: string, errors: string[]): mongoose.Types.ObjectId[] | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_AUDIENCE_IDS) {
    errors.push(`audience.${field} must be an array of up to ${MAX_AUDIENCE_IDS} IDs`);
    return undefined;
  }
  const ids = value.map((id) => optionalObjectId(id));
  if (ids.some((id) => !id)) {
    errors.push(`audience.${field} contains an invalid ID`);
    return undefined;
  }
  return ids as mongoose.Types.ObjectId[];
};

const MAX_NAME_LENGTH = 200;

/** One address (and optional name) → a recipient, or null when the address is invalid */
const toExternalRecipient = (rawEmail: unknown, rawName?: unknown): IExternalRecipient | null => {
  if (typeof rawEmail !== 'string') return null;
  const email = rawEmail.trim().replace(/^mailto:/i, '').toLowerCase();
  if (!email || email.length > 254 || !isValidEmail(email)) return null;
  const name = typeof rawName === 'string' ? rawName.trim().slice(0, MAX_NAME_LENGTH) : '';
  return name ? { email, name } : { email };
};

/**
 * Entries are email strings or { email, name? }. Addresses are lowercased and
 * de-duplicated (the first name given wins); bad entries are returned in invalid.
 */
const normalizeExternalEntries = (entries: unknown[]): { recipients: IExternalRecipient[]; invalid: string[] } => {
  const byEmail = new Map<string, IExternalRecipient>();
  const invalid: string[] = [];
  for (const entry of entries) {
    const isObject = Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry);
    const recipient = isObject
      ? toExternalRecipient((entry as { email?: unknown }).email, (entry as { name?: unknown }).name)
      : toExternalRecipient(entry);
    if (!recipient) {
      const shown = isObject ? (entry as { email?: unknown }).email : entry;
      invalid.push(typeof shown === 'string' && shown.trim() ? shown.trim() : '(empty)');
      continue;
    }
    if (!byEmail.has(recipient.email)) byEmail.set(recipient.email, recipient);
  }
  return { recipients: [...byEmail.values()], invalid };
};

/**
 * External recipients: each entry is an email string or { email, name? }. Addresses are
 * lowercased and de-duplicated (the first name given wins). An empty array clears them.
 */
const parseExternalRecipients = (value: unknown, errors: string[]): IExternalRecipient[] | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_EXTERNAL_RECIPIENTS) {
    errors.push(`audience.external_recipients must be an array of up to ${MAX_EXTERNAL_RECIPIENTS} entries`);
    return undefined;
  }

  const { recipients, invalid } = normalizeExternalEntries(value);
  if (invalid.length) {
    const shown = invalid.slice(0, 5).join(', ');
    errors.push(`audience.external_recipients has ${invalid.length} invalid email address${invalid.length === 1 ? '' : 'es'}: ${shown}${invalid.length > 5 ? ', …' : ''}`);
    return undefined;
  }
  return recipients;
};

const parseAudience = (value: unknown, errors: string[]): IBroadcastAudience | undefined => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push('audience must be an object');
    return undefined;
  }

  const raw = value as Record<string, unknown>;
  const audience: IBroadcastAudience = { all: raw.all === true };

  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== 'string')) errors.push('audience.tags must be an array of strings');
    else audience.tags = (raw.tags as string[]).map((tag) => tag.trim()).filter(Boolean);
  }
  if (raw.temperature !== undefined) {
    if (!Array.isArray(raw.temperature) || raw.temperature.some((t) => !TEMPERATURES.includes(t as Temperature))) {
      errors.push('audience.temperature must be an array of hot, warm, cold');
    } else audience.temperature = raw.temperature as Temperature[];
  }
  audience.owner_ids = parseIdList(raw.owner_ids, 'owner_ids', errors);
  audience.company_ids = parseIdList(raw.company_ids, 'company_ids', errors);
  audience.contact_ids = parseIdList(raw.contact_ids, 'contact_ids', errors);
  audience.external_recipients = parseExternalRecipients(raw.external_recipients, errors);

  return audience;
};

type BroadcastInput = {
  name?: string;
  subject?: string;
  preview_text?: string | null;
  html?: string;
  design?: unknown;
  template_id?: mongoose.Types.ObjectId | null;
  audience?: IBroadcastAudience;
};

/**
 * When template_id is given, subject/html/preview_text/design default to the template's.
 * Only name is required to create a draft — subject and html are checked when it's sent,
 * so the editor can save a draft from the first keystroke.
 */
const parseBroadcastInput = async (
  organizationId: mongoose.Types.ObjectId,
  body: Record<string, unknown>,
  partial: boolean
): Promise<{ input: BroadcastInput; errors: string[] }> => {
  const errors: string[] = [];
  const input: BroadcastInput = {};

  if ('template_id' in body) {
    const templateId = optionalObjectId(body.template_id);
    if (templateId === null) errors.push('template_id is invalid');
    else if (templateId) {
      const template = await EmailTemplate.findOne({ _id: templateId, organization_id: organizationId })
        .select('subject html preview_text design')
        .lean();
      if (!template) errors.push('template_id must be a template in your organization');
      else {
        input.template_id = templateId;
        input.subject = template.subject;
        input.html = template.html;
        if (template.preview_text) input.preview_text = template.preview_text;
        if (template.design !== undefined && template.design !== null) input.design = template.design;
      }
    } else input.template_id = null;
  }

  const name = optionalString(body.name, 200);
  if (name === null || (!partial && !name)) errors.push('name is required (max 200 chars)');
  else if (name) input.name = name;

  const subject = optionalString(body.subject, 300);
  if (subject === null) errors.push('subject must be at most 300 chars');
  else if (subject) input.subject = subject;

  if ('preview_text' in body) {
    const preview = optionalString(body.preview_text, 300);
    if (preview === null) errors.push('preview_text must be at most 300 chars');
    else input.preview_text = preview ?? null;
  }

  if ('html' in body) {
    if (typeof body.html !== 'string' || !body.html.trim()) errors.push('html must be a non-empty string');
    else if (body.html.length > MAX_HTML_LENGTH) errors.push(`html cannot exceed ${MAX_HTML_LENGTH} characters`);
    else input.html = body.html;
  }

  if ('design' in body) {
    if (body.design !== null && (typeof body.design !== 'object' || Array.isArray(body.design))) {
      errors.push('design must be a JSON object or null');
    } else if (body.design !== null && JSON.stringify(body.design).length > MAX_DESIGN_LENGTH) {
      errors.push(`design cannot exceed ${MAX_DESIGN_LENGTH} characters as JSON`);
    } else input.design = body.design;
  }

  const audience = parseAudience(body.audience, errors);
  if (audience) input.audience = audience;

  return { input, errors };
};

/** What a broadcast still needs before it can be sent (or test-sent) */
const missingContent = (broadcast: { subject?: string | null; html?: string | null }): string | null => {
  const missing = [!broadcast.subject?.trim() && 'a subject', !broadcast.html?.trim() && 'content'].filter(Boolean);
  return missing.length ? `Add ${missing.join(' and ')} before sending` : null;
};

const percent = (part: number, whole: number): number => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : 0);

/**
 * Stats plus engagement rates, as percentages with one decimal.
 * Rates are out of delivered emails (sent minus bounced); click-to-open is out of opens.
 */
export const broadcastStats = (stats: any = {}) => {
  const counts = {
    total: stats.total ?? 0,
    sent: stats.sent ?? 0,
    failed: stats.failed ?? 0,
    bounced: stats.bounced ?? 0,
    complained: stats.complained ?? 0,
    skipped: stats.skipped ?? 0,
    opened: stats.opened ?? 0,
    clicked: stats.clicked ?? 0
  };
  const delivered = Math.max(counts.sent - counts.bounced, 0);
  return {
    ...counts,
    delivered,
    open_rate: percent(counts.opened, delivered),
    click_rate: percent(counts.clicked, delivered),
    click_to_open_rate: percent(counts.clicked, counts.opened)
  };
};

const serializeBroadcast = (broadcast: any, withContent = false) => ({
  id: broadcast._id,
  name: broadcast.name,
  subject: broadcast.subject ?? null,
  preview_text: broadcast.preview_text ?? null,
  ...(withContent ? { html: broadcast.html ?? null, design: broadcast.design ?? null } : {}),
  template_id: broadcast.template_id ?? null,
  audience: broadcast.audience ?? { all: true },
  status: broadcast.status,
  scheduled_at: broadcast.scheduled_at ?? null,
  started_at: broadcast.started_at ?? null,
  completed_at: broadcast.completed_at ?? null,
  stats: broadcastStats(broadcast.stats),
  error: broadcast.error ?? null,
  created_by: broadcast.created_by
    ? { id: broadcast.created_by._id ?? broadcast.created_by, display_name: broadcast.created_by.display_name ?? null }
    : null,
  sent_by: broadcast.sent_by
    ? { id: broadcast.sent_by._id ?? broadcast.sent_by, display_name: broadcast.sent_by.display_name ?? null }
    : null,
  created_at: broadcast.created_at,
  updated_at: broadcast.updated_at
});

const parseId = (req: AuthRequest, res: Response): mongoose.Types.ObjectId | null => {
  const id = optionalObjectId(req.params.id);
  if (!id) {
    res.status(400).json({ status: false, message: 'Invalid broadcast ID' });
    return null;
  }
  return id;
};

/**
 * GET /broadcasts — send history, newest first
 */
export const listBroadcasts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const filter: Record<string, unknown> = { organization_id: organizationId };
    const status = optionalEnum(req.query.status, BROADCAST_STATUSES);
    if (status) filter.status = status;
    const search = optionalString(req.query.search, 100);
    if (search) filter.name = { $regex: escapeRegex(search), $options: 'i' };

    const { page, limit, skip } = parsePaging(req.query as Record<string, unknown>, 25, 100);
    const [broadcasts, total] = await Promise.all([
      Broadcast.find(filter)
        .select('-html -design')
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .populate('created_by', 'display_name')
        .populate('sent_by', 'display_name')
        .lean(),
      Broadcast.countDocuments(filter)
    ]);

    res.json({
      status: true,
      data: {
        data: broadcasts.map((broadcast) => serializeBroadcast(broadcast)),
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    handleError(res, error, 'Failed to load broadcasts');
  }
};

export const getBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    const broadcast = await Broadcast.findOne({ _id: id, organization_id: organizationId })
      .populate('created_by', 'display_name')
      .populate('sent_by', 'display_name')
      .lean();
    if (!broadcast) {
      res.status(404).json({ status: false, message: 'Broadcast not found' });
      return;
    }

    res.json({ status: true, data: serializeBroadcast(broadcast, true) });
  } catch (error) {
    handleError(res, error, 'Failed to load broadcast');
  }
};

export const createBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const { input, errors } = await parseBroadcastInput(organizationId, req.body ?? {}, false);
    if (errors.length) {
      res.status(400).json({ status: false, message: errors.join('; '), errors });
      return;
    }

    const broadcast = await Broadcast.create({
      ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null && value !== undefined)),
      organization_id: organizationId,
      created_by: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : undefined
    });

    res.status(201).json({ status: true, message: 'Broadcast draft created', data: serializeBroadcast(broadcast.toObject(), true) });
  } catch (error) {
    handleError(res, error, 'Failed to create broadcast');
  }
};

/**
 * PATCH /broadcasts/:id — drafts and scheduled broadcasts only
 */
export const updateBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    const { input, errors } = await parseBroadcastInput(organizationId, req.body ?? {}, true);
    if (errors.length) {
      res.status(400).json({ status: false, message: errors.join('; '), errors });
      return;
    }

    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(input)) {
      if (value === null) $unset[key] = 1;
      else if (value !== undefined) $set[key] = value;
    }

    const broadcast = await Broadcast.findOneAndUpdate(
      { _id: id, organization_id: organizationId, status: { $in: ['draft', 'scheduled'] } },
      { ...(Object.keys($set).length ? { $set } : {}), ...(Object.keys($unset).length ? { $unset } : {}) },
      { new: true, runValidators: true }
    ).lean();

    if (!broadcast) {
      const exists = await Broadcast.exists({ _id: id, organization_id: organizationId });
      res.status(exists ? 409 : 404).json({
        status: false,
        message: exists ? 'Only draft or scheduled broadcasts can be edited' : 'Broadcast not found'
      });
      return;
    }

    res.json({ status: true, message: 'Broadcast updated', data: serializeBroadcast(broadcast, true) });
  } catch (error) {
    handleError(res, error, 'Failed to update broadcast');
  }
};

/**
 * DELETE /broadcasts/:id — drafts only; sent broadcasts stay in history
 */
export const deleteBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    const result = await Broadcast.deleteOne({ _id: id, organization_id: organizationId, status: 'draft' });
    if (!result.deletedCount) {
      const exists = await Broadcast.exists({ _id: id, organization_id: organizationId });
      res.status(exists ? 409 : 404).json({
        status: false,
        message: exists ? 'Only drafts can be deleted — cancel a scheduled broadcast instead' : 'Broadcast not found'
      });
      return;
    }

    res.json({ status: true, message: 'Broadcast deleted' });
  } catch (error) {
    handleError(res, error, 'Failed to delete broadcast');
  }
};

/**
 * POST /broadcasts/audience/preview — how many people an audience reaches
 * Body: { audience }
 * count = contacts + external; external counts only addresses that aren't already
 * reached as a contact and haven't unsubscribed.
 */
export const previewAudience = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const errors: string[] = [];
    const audience = parseAudience((req.body ?? {}).audience ?? {}, errors);
    if (errors.length || !audience) {
      res.status(400).json({ status: false, message: errors.join('; ') || 'audience is required', errors });
      return;
    }

    const filter = buildAudienceFilter(organizationId, audience);
    const externals = audience.external_recipients ?? [];
    if (!filter && externals.length === 0) {
      res.json({ status: true, data: { count: 0, contacts: 0, external: 0, sample: [], opted_out: 0 } });
      return;
    }

    let contactCount = 0;
    let optedOut = 0;
    let sample: Array<{ id: unknown; name: string; email: unknown; external: boolean }> = [];
    if (filter) {
      const { email_opt_out: _ignored, ...withoutOptOut } = filter;
      const [count, contacts, total] = await Promise.all([
        Contact.countDocuments(filter),
        Contact.find(filter).select('first_name last_name email').sort({ created_at: -1 }).limit(5).lean(),
        Contact.countDocuments(withoutOptOut)
      ]);
      contactCount = count;
      optedOut = total - count;
      sample = contacts.map((contact) => ({
        id: contact._id,
        name: [contact.first_name, contact.last_name].filter(Boolean).join(' '),
        email: contact.email,
        external: false
      }));
    }

    let externalCount = 0;
    if (externals.length) {
      const emails = externals.map((external) => external.email);
      const [alreadyReached, optedOutContacts, suppressions] = await Promise.all([
        filter ? Contact.distinct('email', { ...filter, email: { $in: emails } }) : Promise.resolve([]),
        Contact.distinct('email', { organization_id: organizationId, email: { $in: emails }, email_opt_out: true }),
        EmailSuppression.distinct('email', { organization_id: organizationId, email: { $in: emails } })
      ]);
      const reached = new Set(alreadyReached.map(String));
      const blocked = new Set([...optedOutContacts, ...suppressions].map(String));
      const eligible = externals.filter((external) => !reached.has(external.email) && !blocked.has(external.email));
      externalCount = eligible.length;
      optedOut += externals.filter((external) => !reached.has(external.email) && blocked.has(external.email)).length;
      for (const external of eligible.slice(0, Math.max(0, 5 - sample.length))) {
        sample.push({ id: null, name: external.name ?? '', email: external.email, external: true });
      }
    }

    res.json({
      status: true,
      data: {
        count: contactCount + externalCount,
        contacts: contactCount,
        external: externalCount,
        opted_out: optedOut,
        sample
      }
    });
  } catch (error) {
    handleError(res, error, 'Failed to preview audience');
  }
};

/**
 * POST /broadcasts/:id/send — send now, or schedule with { scheduled_at }
 */
export const sendBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    if (!isEmailConfigured()) {
      res.status(503).json({ status: false, message: 'Email sending is not configured. Set ENSEND_SECRET (and ENSEND_MAIL to a verified Ensend sender identity).' });
      return;
    }

    const broadcast = await Broadcast.findOne({ _id: id, organization_id: organizationId }).select('status audience subject html').lean();
    if (!broadcast) {
      res.status(404).json({ status: false, message: 'Broadcast not found' });
      return;
    }
    if (!['draft', 'scheduled'].includes(broadcast.status)) {
      res.status(409).json({ status: false, message: `Broadcast is already ${broadcast.status}` });
      return;
    }
    const contentProblem = missingContent(broadcast);
    if (contentProblem) {
      res.status(400).json({ status: false, message: contentProblem });
      return;
    }
    if (!hasRecipients(organizationId, broadcast.audience ?? {})) {
      res.status(400).json({ status: false, message: 'Choose an audience before sending' });
      return;
    }

    const userId = req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : undefined;
    const rawSchedule = (req.body ?? {}).scheduled_at;

    if (rawSchedule !== undefined && rawSchedule !== null && rawSchedule !== '') {
      const scheduledAt = new Date(rawSchedule);
      if (typeof rawSchedule !== 'string' || Number.isNaN(scheduledAt.getTime())) {
        res.status(400).json({ status: false, message: 'scheduled_at must be an ISO date-time' });
        return;
      }
      if (scheduledAt.getTime() > Date.now() + 60_000) {
        const scheduled = await Broadcast.findOneAndUpdate(
          { _id: id, organization_id: organizationId, status: { $in: ['draft', 'scheduled'] } },
          { $set: { status: 'scheduled', scheduled_at: scheduledAt, ...(userId ? { sent_by: userId } : {}) } },
          { new: true }
        ).lean();
        res.json({ status: true, message: 'Broadcast scheduled', data: serializeBroadcast(scheduled) });
        return;
      }
    }

    const queued = await startBroadcast(id, userId);
    const updated = await Broadcast.findById(id).lean();

    if (queued === 0) {
      res.status(400).json({ status: false, message: 'No eligible recipients in the audience', data: serializeBroadcast(updated) });
      return;
    }

    res.status(202).json({ status: true, message: `Sending to ${queued} recipient${queued === 1 ? '' : 's'}`, data: serializeBroadcast(updated) });
  } catch (error) {
    handleError(res, error, 'Failed to send broadcast');
  }
};

/**
 * POST /broadcasts/:id/cancel — stop a scheduled or in-progress broadcast
 */
export const cancelBroadcastHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    const broadcast = await cancelBroadcast(id, organizationId);
    if (!broadcast) {
      const exists = await Broadcast.exists({ _id: id, organization_id: organizationId });
      res.status(exists ? 409 : 404).json({
        status: false,
        message: exists ? 'Only scheduled or sending broadcasts can be cancelled' : 'Broadcast not found'
      });
      return;
    }

    const updated = await Broadcast.findById(id).lean();
    res.json({ status: true, message: 'Broadcast cancelled', data: serializeBroadcast(updated) });
  } catch (error) {
    handleError(res, error, 'Failed to cancel broadcast');
  }
};

/**
 * Test recipients: yourself by default, or up to MAX_TEST_RECIPIENTS teammates via
 * { to: [emails] }. Limited to active users in your organization so the endpoint
 * can't be used to mail arbitrary addresses from the org's sender identity.
 */
const resolveTestRecipients = async (
  req: AuthRequest,
  organizationId: mongoose.Types.ObjectId
): Promise<{ recipients?: Array<{ email: string; name?: string }>; error?: string }> => {
  const raw = (req.body ?? {}).to;
  if (raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) {
    if (!req.user?.email) return { error: 'Your account has no email address' };
    return { recipients: [{ email: req.user.email, name: req.user.display_name }] };
  }

  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list) || list.some((value) => typeof value !== 'string' || !value.trim())) {
    return { error: 'to must be an email address or an array of email addresses' };
  }
  const emails = [...new Set(list.map((value: string) => value.trim().toLowerCase()))];
  if (emails.length > MAX_TEST_RECIPIENTS) return { error: `Send a test to at most ${MAX_TEST_RECIPIENTS} people at once` };

  const users = await User.find({
    organization_id: organizationId,
    email: { $in: emails },
    is_active: true,
    deactivated_at: null
  })
    .select('email display_name')
    .lean();

  const found = new Set(users.map((user) => user.email.toLowerCase()));
  const unknown = emails.filter((email) => !found.has(email));
  if (unknown.length) {
    return { error: `Test emails can only go to active members of your organization: ${unknown.join(', ')}` };
  }

  return { recipients: users.map((user) => ({ email: user.email, name: user.display_name })) };
};

/**
 * POST /broadcasts/:id/test — send the broadcast to yourself, or to teammates with { to: [emails] }
 */
export const sendTestBroadcast = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    if (!isEmailConfigured()) {
      res.status(503).json({ status: false, message: 'Email sending is not configured. Set ENSEND_SECRET (and ENSEND_MAIL to a verified Ensend sender identity).' });
      return;
    }

    const [broadcast, organization] = await Promise.all([
      Broadcast.findOne({ _id: id, organization_id: organizationId }).select('subject html preview_text').lean(),
      Organization.findById(organizationId).select('name').lean()
    ]);
    if (!broadcast) {
      res.status(404).json({ status: false, message: 'Broadcast not found' });
      return;
    }
    const contentProblem = missingContent(broadcast);
    if (contentProblem) {
      res.status(400).json({ status: false, message: contentProblem.replace('sending', 'sending a test') });
      return;
    }

    const { recipients, error } = await resolveTestRecipients(req, organizationId);
    if (!recipients) {
      res.status(400).json({ status: false, message: error });
      return;
    }

    // Same path as a real send (Ensend broadcast + per-recipient variables), so the
    // test shows exactly how Ensend fills in the merge tags
    const template = toEnsendTemplate(
      `[Test] ${broadcast.subject}`,
      prepareTemplateHtml({ ...broadcast, html: broadcast.html ?? '' }, { withUnsubscribe: true })
    );
    const ref = await sendBroadcastBatch({
      subject: template.subject,
      html: template.html,
      fromName: organization?.name,
      // Each person sees their own name in the contact merge tags
      recipients: recipients.map((recipient) => ({
        address: recipient.email,
        name: recipient.name,
        variables: template.variablesFor(testMergeValues(recipient, organization))
      }))
    });

    const sentTo = recipients.map((recipient) => recipient.email);
    res.json({ status: true, message: `Test email sent to ${sentTo.join(', ')}`, data: { ensend_ref: ref, sent_to: sentTo } });
  } catch (error) {
    handleError(res, error, 'Failed to send test email');
  }
};

/**
 * GET /broadcasts/:id/recipients — per-contact delivery history
 */
export const listBroadcastRecipients = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    const filter: Record<string, unknown> = { broadcast_id: id, organization_id: organizationId };
    const status = optionalEnum(req.query.status, RECIPIENT_STATUSES);
    if (status) filter.status = status;
    const engagement = optionalEnum(req.query.engagement, ENGAGEMENT_FILTERS);
    if (engagement === 'opened') filter.opened_at = { $ne: null };
    if (engagement === 'clicked') filter.clicked_at = { $ne: null };
    if (engagement === 'not_opened') Object.assign(filter, { status: 'sent', opened_at: null });
    const search = optionalString(req.query.search, 100);
    if (search) {
      const pattern = { $regex: escapeRegex(search), $options: 'i' };
      filter.$or = [{ email: pattern }, { name: pattern }];
    }

    const { page, limit, skip } = parsePaging(req.query as Record<string, unknown>, 50, 200);
    const [recipients, total] = await Promise.all([
      BroadcastRecipient.find(filter).sort({ created_at: 1 }).skip(skip).limit(limit).lean(),
      BroadcastRecipient.countDocuments(filter)
    ]);

    res.json({
      status: true,
      data: {
        data: recipients.map((recipient) => ({
          id: recipient._id,
          contact_id: recipient.contact_id ?? null,
          external: !recipient.contact_id,
          name: recipient.name ?? null,
          email: recipient.email,
          status: recipient.status,
          error: recipient.error ?? null,
          sent_at: recipient.sent_at ?? null,
          opened_at: recipient.opened_at ?? null,
          open_count: recipient.open_count ?? 0,
          clicked_at: recipient.clicked_at ?? null,
          click_count: recipient.click_count ?? 0
        })),
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit)
      }
    });
  } catch (error) {
    handleError(res, error, 'Failed to load broadcast recipients');
  }
};

/* ---- External recipients: add by hand, import from CSV, remove ---- */

const EMAIL_HEADERS = ['email', 'email_address', 'emailaddress', 'e_mail', 'mail', 'email_id', 'work_email', 'primary_email'];
const NAME_HEADERS = ['name', 'full_name', 'fullname', 'contact_name', 'display_name'];
const FIRST_NAME_HEADERS = ['first_name', 'firstname', 'given_name'];
const LAST_NAME_HEADERS = ['last_name', 'lastname', 'surname', 'family_name'];
const MAX_REPORTED_INVALID = 50;

const findColumn = (headers: string[], names: string[]): number => {
  for (const name of names) {
    const index = headers.indexOf(name);
    if (index !== -1) return index;
  }
  return -1;
};

type InvalidEntry = { row?: number; value: string };

/**
 * Read addresses from a CSV. With a header row, the email column is found by name
 * (email, email_address, …) and names come from name / full_name or first_name + last_name.
 * Without a recognised email column, every row is scanned and its first valid address is
 * used, so a plain list of addresses (one per line, no header) also works.
 */
export const readRecipientsCsv = (csv: string): { entries: Array<{ email: string; name?: string }>; invalid: InvalidEntry[]; rows: number } => {
  const rows = parseCsvRows(csv.replace(/^\uFEFF/, ''));
  if (rows.length === 0) return { entries: [], invalid: [], rows: 0 };

  const headers = rows[0].map(normalizeHeader);
  let emailColumn = findColumn(headers, EMAIL_HEADERS);
  if (emailColumn === -1) emailColumn = headers.findIndex((header) => header.includes('email'));

  const entries: Array<{ email: string; name?: string }> = [];
  const invalid: InvalidEntry[] = [];

  if (emailColumn === -1) {
    rows.forEach((cells, index) => {
      const email = cells.map((cell) => cell.trim()).find((cell) => toExternalRecipient(cell));
      if (email) entries.push({ email });
      // A header row we didn't recognise isn't an error
      else if (index > 0) invalid.push({ row: index + 1, value: cells.join(',').trim().slice(0, 100) || '(empty)' });
    });
    return { entries, invalid, rows: rows.length };
  }

  const nameColumn = findColumn(headers, NAME_HEADERS);
  const firstColumn = findColumn(headers, FIRST_NAME_HEADERS);
  const lastColumn = findColumn(headers, LAST_NAME_HEADERS);
  const cell = (cells: string[], column: number) => (column === -1 ? '' : (cells[column] ?? '').trim());

  rows.slice(1).forEach((cells, index) => {
    const email = cell(cells, emailColumn);
    if (!toExternalRecipient(email)) {
      invalid.push({ row: index + 2, value: email || '(empty)' });
      return;
    }
    const name = cell(cells, nameColumn) || [cell(cells, firstColumn), cell(cells, lastColumn)].filter(Boolean).join(' ');
    entries.push(name ? { email, name } : { email });
  });
  return { entries, invalid, rows: rows.length - 1 };
};

/**
 * Add recipients to a draft or scheduled broadcast's external list (or replace it).
 * Addresses already on the list are kept as they are; the list may hold at most
 * MAX_EXTERNAL_RECIPIENTS addresses.
 */
const addExternalRecipients = async (
  req: AuthRequest,
  res: Response,
  incoming: unknown[],
  invalid: InvalidEntry[],
  replace: boolean,
  extra: Record<string, unknown> = {}
): Promise<void> => {
  const organizationId = requireOrganization(req, res);
  if (!organizationId) return;
  const id = parseId(req, res);
  if (!id) return;

  const broadcast = await Broadcast.findOne({ _id: id, organization_id: organizationId }).select('status audience').lean();
  if (!broadcast) {
    res.status(404).json({ status: false, message: 'Broadcast not found' });
    return;
  }
  if (!['draft', 'scheduled'].includes(broadcast.status)) {
    res.status(409).json({ status: false, message: 'Recipients can only be changed on draft or scheduled broadcasts' });
    return;
  }

  const normalized = normalizeExternalEntries(incoming);
  const allInvalid = [...invalid, ...normalized.invalid.map((value) => ({ value }))];
  const invalidReport = {
    invalid_count: allInvalid.length,
    invalid: allInvalid.slice(0, MAX_REPORTED_INVALID)
  };
  if (normalized.recipients.length === 0 && !replace) {
    res.status(400).json({ status: false, message: 'No valid email addresses found', data: { ...extra, ...invalidReport } });
    return;
  }

  const existing = replace ? [] : (broadcast.audience?.external_recipients ?? []).map((r) => ({ email: r.email, ...(r.name ? { name: r.name } : {}) }));
  const known = new Set(existing.map((recipient) => recipient.email));
  const added = normalized.recipients.filter((recipient) => !known.has(recipient.email));
  const list = [...existing, ...added];
  if (list.length > MAX_EXTERNAL_RECIPIENTS) {
    res.status(400).json({
      status: false,
      message: `A broadcast can have at most ${MAX_EXTERNAL_RECIPIENTS} external recipients (this would make ${list.length})`
    });
    return;
  }

  const updated = await Broadcast.findOneAndUpdate(
    { _id: id, organization_id: organizationId, status: { $in: ['draft', 'scheduled'] } },
    { $set: { 'audience.external_recipients': list } },
    { new: true }
  ).lean();
  if (!updated) {
    res.status(409).json({ status: false, message: 'Recipients can only be changed on draft or scheduled broadcasts' });
    return;
  }

  res.json({
    status: true,
    message: `${added.length} recipient${added.length === 1 ? '' : 's'} added`,
    data: {
      ...extra,
      added: added.length,
      already_listed: normalized.recipients.length - added.length,
      ...invalidReport,
      total: list.length,
      broadcast: serializeBroadcast(updated)
    }
  });
};

/** "a@x.com, b@x.com; c@x.com\nd@x.com" — what people paste into a "To" box */
const splitPasted = (text: string): string[] => text.split(/[\s,;]+/).filter(Boolean);

/**
 * POST /broadcasts/:id/external-recipients — add addresses typed or pasted in by hand.
 * Body: { recipients: [ "a@x.com" | { email, name? } ] } or { emails: "a@x.com, b@x.com …" }
 */
export const addExternalRecipientsHandler = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let entries: unknown[];
    if (Array.isArray(body.recipients)) entries = body.recipients;
    else if (typeof body.emails === 'string') entries = splitPasted(body.emails);
    else if (Array.isArray(body.emails)) entries = body.emails;
    else {
      res.status(400).json({ status: false, message: 'Send recipients (an array of emails or { email, name }) or emails (pasted text)' });
      return;
    }
    if (entries.length > MAX_EXTERNAL_RECIPIENTS) {
      res.status(400).json({ status: false, message: `Add at most ${MAX_EXTERNAL_RECIPIENTS} recipients at once` });
      return;
    }
    await addExternalRecipients(req, res, entries, [], body.mode === 'replace');
  } catch (error) {
    handleError(res, error, 'Failed to add recipients');
  }
};

/**
 * POST /broadcasts/:id/external-recipients/import — CSV upload (field `file`).
 * Optional form field mode=replace swaps the list instead of adding to it.
 */
export const importExternalRecipients = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.file) {
      res.status(400).json({ status: false, message: 'CSV file is required' });
      return;
    }
    const { entries, invalid, rows } = readRecipientsCsv(req.file.buffer.toString('utf8'));
    if (rows > MAX_EXTERNAL_RECIPIENTS + 1) {
      res.status(400).json({ status: false, message: `CSV file can contain at most ${MAX_EXTERNAL_RECIPIENTS} rows` });
      return;
    }
    await addExternalRecipients(req, res, entries, invalid, (req.body ?? {}).mode === 'replace', { rows });
  } catch (error) {
    handleError(res, error, 'Failed to import recipients');
  }
};

/**
 * DELETE /broadcasts/:id/external-recipients — clear the list
 * DELETE /broadcasts/:id/external-recipients/:email — remove one address
 */
export const removeExternalRecipients = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;
    const id = parseId(req, res);
    if (!id) return;

    const email = typeof req.params.email === 'string' ? req.params.email.trim().toLowerCase() : undefined;
    const update = email
      ? { $pull: { 'audience.external_recipients': { email } } }
      : { $set: { 'audience.external_recipients': [] } };

    const updated = await Broadcast.findOneAndUpdate(
      { _id: id, organization_id: organizationId, status: { $in: ['draft', 'scheduled'] } },
      update,
      { new: true }
    ).lean();
    if (!updated) {
      const exists = await Broadcast.exists({ _id: id, organization_id: organizationId });
      res.status(exists ? 409 : 404).json({
        status: false,
        message: exists ? 'Recipients can only be changed on draft or scheduled broadcasts' : 'Broadcast not found'
      });
      return;
    }

    const total = updated.audience?.external_recipients?.length ?? 0;
    res.json({
      status: true,
      message: email ? `${email} removed` : 'External recipients cleared',
      data: { total, broadcast: serializeBroadcast(updated) }
    });
  } catch (error) {
    handleError(res, error, 'Failed to remove recipients');
  }
};
