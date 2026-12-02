/**
 * Merge-variable rendering for email templates, triggers and broadcasts.
 *
 * Syntax: {{contact.first_name}} — with an optional fallback: {{contact.first_name | there}}
 * Values are HTML-escaped in bodies; subjects are rendered as plain text.
 */
import crypto from 'crypto';
import config from '../config';

export interface MergeContext {
  contact?: {
    first_name?: string;
    last_name?: string;
    email?: string;
    phone?: string;
    role_title?: string;
  } | null;
  company?: { name?: string } | null;
  deal?: { title?: string; value?: number; currency?: string } | null;
  stage?: { name?: string } | null;
  owner?: { display_name?: string; email?: string } | null;
  organization?: { name?: string } | null;
  unsubscribe_url?: string;
}

/** Documented for the template canvas's variable picker */
export const MERGE_VARIABLES: Array<{ key: string; label: string; sample: string }> = [
  { key: 'contact.first_name', label: 'Contact first name', sample: 'Ada' },
  { key: 'contact.last_name', label: 'Contact last name', sample: 'Lovelace' },
  { key: 'contact.full_name', label: 'Contact full name', sample: 'Ada Lovelace' },
  { key: 'contact.email', label: 'Contact email', sample: 'ada@example.com' },
  { key: 'contact.phone', label: 'Contact phone', sample: '+1 555 0100' },
  { key: 'contact.role_title', label: 'Contact job title', sample: 'CTO' },
  { key: 'company.name', label: 'Company name', sample: 'Analytical Engines Ltd' },
  { key: 'deal.title', label: 'Deal title', sample: 'Website redesign' },
  { key: 'deal.value', label: 'Deal value', sample: '12,500' },
  { key: 'deal.currency', label: 'Deal currency', sample: 'USD' },
  { key: 'stage.name', label: 'Pipeline stage', sample: 'Proposal' },
  { key: 'owner.name', label: 'Deal owner name', sample: 'Grace Hopper' },
  { key: 'owner.email', label: 'Deal owner email', sample: 'grace@yourcompany.com' },
  { key: 'organization.name', label: 'Your organization', sample: 'Your Company' },
  { key: 'unsubscribe_url', label: 'Unsubscribe link', sample: '#unsubscribe' }
];

export const sampleMergeValues = (): Record<string, string> =>
  Object.fromEntries(MERGE_VARIABLES.map((variable) => [variable.key, variable.sample]));

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/** Flatten a context into the dotted keys templates reference */
/**
 * Merge values for a test send: the contact fields come from the person receiving
 * the test (so "Hi {{contact.first_name}}" greets them, not the sample contact);
 * company, deal, stage and owner keep their sample values.
 * With no name on the account, the name tags are left empty so fallbacks show,
 * just as they would for a real contact without a name.
 */
export const testMergeValues = (
  recipient: { email: string; name?: string | null },
  organization?: { name?: string } | null
): Record<string, string> => {
  const [firstName, ...rest] = (recipient.name ?? '').trim().split(/\s+/).filter(Boolean);
  const values = sampleMergeValues();
  for (const key of ['contact.first_name', 'contact.last_name', 'contact.full_name', 'contact.phone', 'contact.role_title']) {
    delete values[key];
  }
  return {
    ...values,
    ...buildMergeValues({
      contact: { first_name: firstName, last_name: rest.join(' ') || undefined, email: recipient.email },
      organization
    })
  };
};

export const buildMergeValues = (ctx: MergeContext): Record<string, string> => {
  const contact = ctx.contact ?? {};
  const fullName = [contact.first_name, contact.last_name].filter(Boolean).join(' ');
  const value = ctx.deal?.value;

  const values: Record<string, string | undefined> = {
    'contact.first_name': contact.first_name,
    'contact.last_name': contact.last_name,
    'contact.full_name': fullName || undefined,
    'contact.email': contact.email,
    'contact.phone': contact.phone,
    'contact.role_title': contact.role_title,
    'company.name': ctx.company?.name,
    'deal.title': ctx.deal?.title,
    'deal.value': typeof value === 'number' ? value.toLocaleString('en-US') : undefined,
    'deal.currency': ctx.deal?.currency,
    'stage.name': ctx.stage?.name,
    'owner.name': ctx.owner?.display_name,
    'owner.email': ctx.owner?.email,
    'organization.name': ctx.organization?.name,
    unsubscribe_url: ctx.unsubscribe_url
  };

  return Object.fromEntries(
    Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '')
  );
};

const MERGE_TAG = /\{\{\s*([a-zA-Z_][\w.]*)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g;

export const renderMergeTags = (
  input: string,
  values: Record<string, string>,
  options: { html: boolean }
): string =>
  input.replace(MERGE_TAG, (_match, key: string, fallback?: string) => {
    const value = values[key] ?? fallback ?? '';
    return options.html ? escapeHtml(value) : value;
  });

const usesUnsubscribeTag = (html: string): boolean => /\{\{\s*unsubscribe_url\b/.test(html);

/**
 * Render subject + html for one recipient. When the template has no
 * {{unsubscribe_url}} of its own, a small footer is appended so every
 * automated email carries an opt-out link.
 */
export const renderEmail = (
  template: { subject: string; html: string; preview_text?: string },
  ctx: MergeContext,
  /** Values used where the context has none (e.g. sample data for test sends) */
  fallbackValues: Record<string, string> = {}
): { subject: string; html: string } => {
  const values = { ...fallbackValues, ...buildMergeValues(ctx) };
  const html = prepareTemplateHtml(template, { withUnsubscribe: Boolean(ctx.unsubscribe_url) });

  return {
    subject: renderMergeTags(template.subject, values, { html: false }),
    html: renderMergeTags(html, values, { html: true })
  };
};

/**
 * Add the hidden preheader and, when needed, an unsubscribe footer — without
 * filling in merge tags. Bulk sends hand the result to Ensend, which fills
 * the tags per recipient.
 */
export const prepareTemplateHtml = (
  template: { html: string; preview_text?: string },
  options: { withUnsubscribe: boolean }
): string => {
  let html = template.html;

  if (template.preview_text) {
    const preheader = `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(template.preview_text)}</div>`;
    html = /<body[^>]*>/i.test(html) ? html.replace(/<body[^>]*>/i, (tag) => `${tag}${preheader}`) : preheader + html;
  }

  if (options.withUnsubscribe && !usesUnsubscribeTag(html)) {
    const footer =
      '<p style="font-size:12px;color:#888;text-align:center;margin-top:24px">' +
      'Don\'t want these emails? <a href="{{unsubscribe_url}}" style="color:#888">Unsubscribe</a></p>';
    html = /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : html + footer;
  }

  return html;
};

/* ---- Unsubscribe tokens ---- */

const unsubscribeSecret = (): string => config.FIELD_ENCRYPTION_KEY || config.JWT_SECRET;

const sign = (payload: string): string =>
  crypto.createHmac('sha256', unsubscribeSecret()).update(`unsubscribe:${payload}`).digest('base64url');

export const createUnsubscribeToken = (contactId: string): string =>
  `${Buffer.from(contactId).toString('base64url')}.${sign(contactId)}`;

/** Returns the contact id, or null when the token is malformed or forged */
export const verifyUnsubscribeToken = (token: string): string | null => {
  const [encoded, signature] = token.split('.');
  if (!encoded || !signature) return null;

  const contactId = Buffer.from(encoded, 'base64url').toString('utf8');
  const expected = Buffer.from(sign(contactId));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

  return contactId;
};

export const buildUnsubscribeUrl = (contactId: string): string | undefined => {
  if (!config.BACKEND_URL) return undefined;
  const base = config.BACKEND_URL.replace(/\/+$/, '');
  return `${base}/api/v1/public/email/unsubscribe?token=${encodeURIComponent(createUnsubscribeToken(contactId))}`;
};

/**
 * External recipients (not contacts) unsubscribe by address within an organization.
 * The signed payload is `ext:<organizationId>:<email>`, which can never be mistaken
 * for a contact id.
 */
const EXTERNAL_PREFIX = 'ext:';

export const buildExternalUnsubscribeUrl = (organizationId: string, email: string): string | undefined =>
  buildUnsubscribeUrl(`${EXTERNAL_PREFIX}${organizationId}:${email.toLowerCase()}`);

export type UnsubscribeTarget =
  | { type: 'contact'; contactId: string }
  | { type: 'external'; organizationId: string; email: string };

/** What a verified unsubscribe token points at, or null when it's malformed or forged */
export const parseUnsubscribeToken = (token: string): UnsubscribeTarget | null => {
  const payload = verifyUnsubscribeToken(token);
  if (!payload) return null;
  if (!payload.startsWith(EXTERNAL_PREFIX)) return { type: 'contact', contactId: payload };

  const rest = payload.slice(EXTERNAL_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator <= 0) return null;
  const organizationId = rest.slice(0, separator);
  const email = rest.slice(separator + 1);
  if (!email) return null;
  return { type: 'external', organizationId, email };
};
