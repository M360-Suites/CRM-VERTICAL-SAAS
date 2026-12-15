/**
 * Links a deal to the person (contact) it is for.
 *
 * Automations that email "the deal's contact" need a contact with an email on
 * the deal. Deals typed in by hand can pass either an existing `contact_id`, or
 * a `contact` object: a contact with the same email/phone is reused, otherwise
 * a new one is created.
 */
import mongoose from 'mongoose';
import { Contact } from '../models/Contact';
import { isValidEmail, isValidPhone } from '../utils/csvImport';
import { findDuplicateContact } from '../utils/duplicates';

export interface InlineDealContact {
  first_name?: string;
  last_name?: string;
  /** "Ada Lovelace" — used when first/last name are not given */
  full_name?: string;
  email?: string;
  phone?: string;
}

export interface ResolvedDealContact {
  _id: mongoose.Types.ObjectId;
  company_id?: mongoose.Types.ObjectId;
  /** True when this request created the contact */
  created: boolean;
}

export type DealContactResult =
  | { ok: true; contact: ResolvedDealContact | null }
  | { ok: false; status: number; message: string };

const clean = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
};

/**
 * Resolve the contact for a deal from `contact_id` or an inline `contact`.
 * Returns `contact: null` when neither was sent.
 */
export const resolveDealContact = async (
  organizationId: mongoose.Types.ObjectId,
  input: { contact_id?: unknown; contact?: unknown; owner_id?: mongoose.Types.ObjectId; company_id?: string | null }
): Promise<DealContactResult> => {
  const { contact_id, contact } = input;

  if (contact_id !== undefined && contact_id !== null && contact_id !== '') {
    if (typeof contact_id !== 'string' || !mongoose.Types.ObjectId.isValid(contact_id)) {
      return { ok: false, status: 400, message: 'Invalid contact ID' };
    }
    const existing = await Contact.findOne({ _id: contact_id, organization_id: organizationId })
      .select('_id company_id')
      .lean();
    if (!existing) return { ok: false, status: 404, message: 'Contact not found' };
    return {
      ok: true,
      contact: { _id: existing._id as mongoose.Types.ObjectId, company_id: existing.company_id, created: false }
    };
  }

  if (contact === undefined || contact === null) return { ok: true, contact: null };
  if (typeof contact !== 'object' || Array.isArray(contact)) {
    return { ok: false, status: 400, message: 'contact must be an object' };
  }

  const body = contact as InlineDealContact;
  const email = clean(body.email)?.toLowerCase();
  const phone = clean(body.phone);
  let firstName = clean(body.first_name);
  let lastName = clean(body.last_name);
  const fullName = clean(body.full_name);
  if (!firstName && !lastName && fullName) {
    const [first, ...rest] = fullName.split(/\s+/);
    firstName = first;
    lastName = rest.join(' ') || undefined;
  }

  if (email && !isValidEmail(email)) return { ok: false, status: 400, message: 'contact.email is not a valid email' };
  if (phone && !isValidPhone(phone)) return { ok: false, status: 400, message: 'contact.phone is not a valid phone number' };
  if (!email && !phone && !firstName && !lastName) {
    return { ok: false, status: 400, message: 'contact needs at least a name, email or phone' };
  }

  // Same email/phone as someone already in the CRM → reuse that person
  const match = await findDuplicateContact(organizationId, { email, phone });
  if (match) {
    const existing = await Contact.findOne({ _id: match._id, organization_id: organizationId });
    if (existing) {
      let changed = false;
      if (!existing.email && email) {
        existing.email = email;
        changed = true;
      }
      if (!existing.phone && phone) {
        existing.phone = phone;
        changed = true;
      }
      if (changed) await existing.save();
      return {
        ok: true,
        contact: { _id: existing._id as mongoose.Types.ObjectId, company_id: existing.company_id, created: false }
      };
    }
  }

  const companyId =
    input.company_id && mongoose.Types.ObjectId.isValid(input.company_id)
      ? new mongoose.Types.ObjectId(input.company_id)
      : undefined;

  const created = await Contact.create({
    first_name: firstName || (email ? email.split('@')[0] : 'Unknown'),
    last_name: lastName || '',
    email,
    phone,
    company_id: companyId,
    owner_id: input.owner_id,
    organization_id: organizationId
  });

  return {
    ok: true,
    contact: { _id: created._id as mongoose.Types.ObjectId, company_id: created.company_id, created: true }
  };
};
