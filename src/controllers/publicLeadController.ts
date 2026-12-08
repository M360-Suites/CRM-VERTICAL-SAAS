import mongoose from 'mongoose';
import { Response } from 'express';
import { Contact } from '../models/Contact';
import { Deal } from '../models/Deal';
import { Pipeline, PipelineStage } from '../models/Pipeline';
import { Organization } from '../models/Organization';
import { Notification } from '../models/Notification';
import { User } from '../models/User';
import { emitNotification } from '../services/socketService';
import { sendNewLeadEmail } from '../utils/email';
import { getFrontendUrl, newLeadPath } from '../utils/frontend';
import { logger } from '../config/logger';
import { PublicKeyRequest } from '../middleware/publicAuth';
import { routeNewLead } from '../services/leadRoutingService';
import { LEAD_VALUE_FIELDS, parseLeadValue } from '../utils/leadValue';
import { ensureRevopsDefaults } from '../services/revopsDefaults';
import { queueDealTriggers } from '../services/triggerService';
import { extractCustomFields } from '../utils/customFields';
import { handleError } from '../utils/errorHandler';
import { Activity } from '../models/Activity';
import { findDuplicateContact, findOpenDealForContact } from '../utils/duplicates';
import { resolveLeadFields, buildLeadDealTitle } from '../utils/leadFields';

interface LeadCaptureBody {
  name?: string;
  full_name?: string;
  fullname?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  company?: string;
  message?: string;
  source?: string;
  temperature?: 'hot' | 'warm' | 'cold';
  tags?: string | string[];
  customFields?: Record<string, unknown>;
  custom_fields?: Record<string, unknown>;
  [key: string]: unknown;
}

const LEAD_STAGE_NAME = 'Lead';

const FIRST_NAME_FIELDS = ['first_name', 'firstname', 'firstName', 'first', 'First Name'];
const LAST_NAME_FIELDS = ['last_name', 'lastname', 'lastName', 'last', 'Last Name'];
const FULL_NAME_FIELDS = [
  'name',
  'full_name',
  'fullname',
  'fullName',
  'full name',
  'FullName',
  'Name',
  'FULL_NAME',
  'FULLNAME',
  'FULL NAME'
];

/**
 * Every top-level key persisted on a first-class field (contact, deal or contact.routing);
 * anything else lands in custom_fields. Keys that are only read (company, utm_*, click ids)
 * stay out of this list so they are kept as custom fields rather than dropped.
 */
const KNOWN_LEAD_FIELDS = [
  'key',
  'site',
  'domain',
  'email',
  'phone',
  'message',
  'summary',
  'source',
  'temperature',
  'tags',
  'currency',
  'intent_score',
  'intentScore',
  'region',
  'tier',
  'platform',
  ...LEAD_VALUE_FIELDS,
  ...FIRST_NAME_FIELDS,
  ...LAST_NAME_FIELDS,
  ...FULL_NAME_FIELDS
];

const toObjectId = (id: string) => new mongoose.Types.ObjectId(id);

/**
 * Notify all admins (role=admin or org owner) of a newly captured public lead.
 * Best effort — never fails the lead capture request.
 */
const notifyAdminsOfNewLead = async (
  organizationId: mongoose.Types.ObjectId,
  lead: {
    contactId: mongoose.Types.ObjectId;
    dealId?: mongoose.Types.ObjectId | null;
    first_name: string;
    last_name: string;
    email?: string;
    phone?: string;
    source?: string;
    company?: string;
    role_title?: string;
    custom_fields?: Record<string, unknown>;
    /** Deal value and currency, shown as "Est. ARR" */
    value?: number;
    currency?: string;
    /** 0–100 from lead routing */
    intentScore?: number;
    /** Rep the lead was routed to — also emailed */
    ownerId?: mongoose.Types.ObjectId | null;
  }
): Promise<void> => {
  try {
    const organization = await Organization.findById(organizationId)
      .select('owner_id')
      .lean();

    const admins = await User.find({
      organization_id: organizationId,
      is_active: true,
      ...(organization?.owner_id ? { $or: [{ role: 'admin' }, { _id: organization.owner_id }] } : {})
    })
      .select('_id email display_name')
      .lean();

    const userIds = admins.map((admin) => admin._id.toString());
    if (userIds.length === 0) return;

    const leadName = `${lead.first_name || 'Unknown'} ${lead.last_name || 'Lead'}`.trim();
    const title = `New lead captured: ${leadName}`;

    await Notification.create(
      userIds.map((userId) => ({
        userId: toObjectId(userId),
        provider: 'internal',
        type: 'new_lead',
        title,
        metadata: {
          contact_id: lead.contactId.toString(),
          deal_id: lead.dealId?.toString() ?? null,
          first_name: lead.first_name || null,
          last_name: lead.last_name || null,
          email: lead.email || null,
          phone: lead.phone || null,
          source: lead.source || 'web-capture',
          company: lead.company || null,
          custom_fields: lead.custom_fields ?? {},
          link: newLeadPath(lead)
        }
      }))
    );

    for (const userId of userIds) {
      emitNotification(userId, {
        provider: 'internal',
        title,
        createdAt: new Date()
      });
    }

    // Admins plus the rep the lead was routed to (if they aren't already an admin)
    const emailRecipients = admins.map((admin) => ({ address: admin.email, name: admin.display_name || '' }));
    if (lead.ownerId && !userIds.includes(lead.ownerId.toString())) {
      const owner = await User.findOne({ _id: lead.ownerId, organization_id: organizationId, is_active: true })
        .select('email display_name')
        .lean();
      if (owner?.email) emailRecipients.push({ address: owner.email, name: owner.display_name || '' });
    }

    await sendNewLeadEmail(
      emailRecipients.filter((recipient) => Boolean(recipient.address)),
      {
        leadName,
        title: lead.role_title,
        company: lead.company,
        source: lead.source,
        value: lead.value,
        currency: lead.currency,
        intentScore: lead.intentScore,
        leadUrl: `${getFrontendUrl()}${newLeadPath(lead)}`
      }
    );
  } catch (error) {
    logger.warn({ err: error }, 'Failed to notify admins of new lead');
  }
};

/**
 * Create a lead from a public form submission (script tag / embed)
 * This endpoint is unauthenticated but requires a valid public key
 */
export const captureLead = async (req: PublicKeyRequest, res: Response): Promise<void> => {
  try {
    const organization = req.organization;
    if (!organization) {
      res.status(401).json({
        status: false,
        message: 'Organization not found'
      });
      return;
    }

    const body = req.body;

    logger.info({ body: JSON.stringify(body) }, 'Public lead capture — received body');

    const pick = <T>(...keys: string[]): T | undefined => {
      for (const key of keys) {
        const value = (body as Record<string, unknown>)[key];
        if (value !== undefined && value !== null && value !== '') return value as T;
      }
      return undefined;
    };

    const company = pick<string>('company');
    const message = pick<string>('message');
    const summary = pick<string>('summary') ?? message;
    const source = pick<string>('source');
    const temperature = pick<'hot' | 'warm' | 'cold'>('temperature');
    const rawTags = pick<string | string[]>('tags');
    const customFields = extractCustomFields(body, KNOWN_LEAD_FIELDS);

    // Forms name these inputs many ways ("Email", "email_address", "Phone Number", "Full Name"...)
    // and some nest them in customFields, so look them up by meaning rather than exact key
    const resolved = resolveLeadFields([
      body,
      (body as Record<string, unknown>)?.customFields,
      (body as Record<string, unknown>)?.custom_fields
    ]);
    const { email, phone } = resolved;
    // Values used as the contact's name/email/phone aren't repeated as custom fields
    for (const key of resolved.usedKeys) delete customFields[key];
    const pickCustom = (keys: string[]): unknown => {
      for (const key of keys) {
        const value = customFields[key];
        if (value !== undefined && value !== null && value !== '') return value;
      }
      return undefined;
    };
    // A budget sent inside customFields still becomes the deal value when no top-level value is given
    const dealValue = parseLeadValue(pick<unknown>(...LEAD_VALUE_FIELDS) ?? pickCustom(LEAD_VALUE_FIELDS));
    const rawCurrency = pick<string>('currency');
    const currency = typeof rawCurrency === 'string' && /^[a-z]{3}$/i.test(rawCurrency.trim())
      ? rawCurrency.trim().toUpperCase()
      : undefined;

    const customTags = Array.isArray(rawTags)
      ? rawTags
      : rawTags
        ? String(rawTags).split(',').map((tag) => tag.trim()).filter(Boolean)
        : [];

    const { first_name, last_name } = resolved;
    logger.info({ first_name, last_name, hasEmail: !!email, hasPhone: !!phone }, 'Public lead capture — resolved contact fields');

    if (!first_name && !last_name && !email && !phone) {
      res.status(400).json({
        status: false,
        message: 'At least one of name/full_name/fullname, first_name, last_name, email, or phone is required'
      });
      return;
    }

    const leadTags = [...new Set(['web-capture', source || 'script-tag', ...customTags])];

    // A returning lead (same email or phone) updates the existing contact instead of creating a second one
    const match = await findDuplicateContact(organization._id as mongoose.Types.ObjectId, { email, phone });
    const existingContact = match
      ? await Contact.findOne({ _id: match._id, organization_id: organization._id })
      : null;
    const isReturningLead = !!existingContact;

    let contact;
    if (existingContact) {
      if (!existingContact.email && email) existingContact.email = email;
      if (!existingContact.phone && phone) existingContact.phone = phone;
      existingContact.tags = [...new Set([...(existingContact.tags ?? []), ...leadTags])];
      existingContact.custom_fields = { ...(existingContact.custom_fields ?? {}), ...customFields };
      existingContact.markModified('custom_fields');
      contact = await existingContact.save();
    } else {
      contact = await Contact.create({
        first_name: first_name || 'Unknown',
        last_name: last_name || 'Lead',
        email,
        phone,
        organization_id: organization._id,
        temperature: temperature || 'warm',
        tags: leadTags,
        custom_fields: customFields
      });
    }

    // The deal is named after the person (falling back to company, email or phone)
    const dealTitle = buildLeadDealTitle({
      first_name: first_name ?? (isReturningLead && contact.first_name !== 'Unknown' ? contact.first_name : undefined),
      last_name: last_name ?? (isReturningLead && contact.last_name !== 'Lead' ? contact.last_name : undefined),
      company,
      email,
      phone
    });

    let deal = null;
    // A returning lead with a deal still in progress keeps that deal rather than opening a duplicate
    const openDeal = isReturningLead ? await findOpenDealForContact(organization._id as mongoose.Types.ObjectId, contact._id as mongoose.Types.ObjectId) : null;
    if (openDeal) {
      deal = openDeal;
      await Activity.create({
        type: 'lead_resubmitted',
        content: `Lead form submitted again${source ? ` via ${source}` : ''}`,
        contact_id: contact._id,
        deal_id: openDeal._id,
        organization_id: organization._id,
        metadata: { source: source || 'web-capture', message, custom_fields: customFields }
      }).catch((activityError) => logger.warn({ err: activityError }, 'Failed to log lead resubmission'));
    } else {
      try {
        const defaultPipeline = await Pipeline.findOne({ organization_id: organization._id, is_default: true }).lean();
        const leadStage = defaultPipeline
          ? await PipelineStage.findOne({
              organization_id: organization._id,
              pipeline_id: defaultPipeline._id,
              name: LEAD_STAGE_NAME
            }).lean()
          : null;

        deal = await Deal.create({
          title: dealTitle,
          summary,
          // The form's budget/value when usable, otherwise the deal lands at 0
          value: dealValue ?? 0,
          ...(currency ? { currency } : {}),
          status: 'open',
          contact_id: contact._id,
          organization_id: organization._id,
          company_id: undefined,
          source: source || 'web-capture',
          description: message,
          stage_id: leadStage?._id,
          stage_changed_at: new Date(),
          custom_fields: customFields
        });
        void queueDealTriggers({ organizationId: organization._id as mongoose.Types.ObjectId, dealId: deal._id, stageId: leadStage?._id, isNew: true });
      } catch (dealError) {
        logger.warn({ err: dealError }, 'Failed to push public lead into pipeline, contact saved only');
      }
    }

    let routing: Awaited<ReturnType<typeof routeNewLead>> | null = null;
    // Returning leads keep their current owner; only brand-new leads are routed
    if (!isReturningLead) {
      try {
        await ensureRevopsDefaults(organization._id as mongoose.Types.ObjectId);
        routing = await routeNewLead(
          contact,
          {
            intent_score: pick('intent_score', 'intentScore'),
            temperature,
            region: pick<string>('region'),
            tier: pick<string>('tier'),
            platform: pick<string>('platform'),
            source,
            utm_source: pick<string>('utm_source'),
            utm_medium: pick<string>('utm_medium'),
            gclid: pick<string>('gclid', 'gbraid', 'wbraid'),
            fbclid: pick<string>('fbclid'),
            li_fat_id: pick<string>('li_fat_id'),
            ttclid: pick<string>('ttclid')
          },
          { dealId: (deal?._id as mongoose.Types.ObjectId | undefined) ?? null }
        );
      } catch (routingError) {
        logger.warn({ err: routingError }, 'Lead routing failed, lead saved unrouted');
      }
    }

    await notifyAdminsOfNewLead(organization._id, {
      contactId: contact._id,
      dealId: deal?._id ?? null,
      first_name: contact.first_name,
      last_name: contact.last_name,
      email: contact.email,
      phone: contact.phone,
      source: source || 'web-capture',
      company,
      role_title: contact.role_title,
      custom_fields: customFields,
      value: deal?.value,
      currency: deal?.currency,
      intentScore: routing?.intent_score,
      ownerId: routing?.owner_id ?? (contact.owner_id as mongoose.Types.ObjectId | undefined) ?? null
    });

    res.status(isReturningLead ? 200 : 201).json({
      status: true,
      message: isReturningLead ? 'Lead matched an existing contact and was updated' : 'Lead captured successfully',
      data: {
        id: contact._id,
        duplicate: isReturningLead,
        first_name: contact.first_name,
        last_name: contact.last_name,
        email: contact.email,
        phone: contact.phone,
        deal_id: deal?._id ?? null,
        deal_title: deal?.title ?? dealTitle,
        deal_value: deal ? deal.value ?? 0 : null,
        custom_fields: customFields
      }
    });
  } catch (error) {
    handleError(res, error, 'Failed to capture lead');
  }
};
