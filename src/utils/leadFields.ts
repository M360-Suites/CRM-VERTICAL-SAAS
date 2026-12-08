/**
 * Contact-field resolution for public lead capture.
 * Website forms name their inputs in many ways ("Email", "email_address", "your-email",
 * "Phone Number", "mobile", "Full Name"...), and some send them inside customFields.
 * These helpers find the lead's name, email and phone whatever the input is called.
 */

type Source = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Source =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** "Phone Number", "phone_number", "phone-number" and "phoneNumber" all become "phonenumber" */
const normalizeKey = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_IN_TEXT = /[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[a-z]{2,}/i;

const FIRST_NAME_KEYS = ['firstname', 'first', 'fname', 'givenname', 'forename', 'yourfirstname'];
const LAST_NAME_KEYS = ['lastname', 'last', 'lname', 'surname', 'familyname', 'yourlastname'];
const FULL_NAME_KEYS = ['name', 'fullname', 'yourname', 'contactname', 'names', 'yourfullname', 'clientname', 'customername', 'leadname'];

const isEmailKey = (key: string): boolean => key.includes('email') || key === 'mail';
const isPhoneKey = (key: string): boolean =>
  key.includes('phone') ||
  key.includes('mobile') ||
  key.includes('whatsapp') ||
  key.startsWith('tel') ||
  key.startsWith('cell') ||
  key === 'contactnumber' ||
  key === 'number' ||
  key === 'msisdn';

const toText = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

const cleanEmail = (value: unknown): string | undefined => {
  const text = toText(value)?.toLowerCase();
  return text && EMAIL_PATTERN.test(text) ? text : undefined;
};

const cleanPhone = (value: unknown): string | undefined => {
  const text = toText(value);
  if (!text) return undefined;
  const digits = text.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? text : undefined;
};

export interface ResolvedLeadFields {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  /** Original keys (in any source) the values above were read from */
  usedKeys: Set<string>;
}

/**
 * @param sources - objects to search in priority order, e.g. the request body then its customFields
 */
export const resolveLeadFields = (sources: unknown[]): ResolvedLeadFields => {
  const objects = sources.filter(isPlainObject);
  const usedKeys = new Set<string>();

  const find = (matches: (normalized: string) => boolean, clean: (value: unknown) => string | undefined) => {
    for (const source of objects) {
      for (const [key, value] of Object.entries(source)) {
        if (!matches(normalizeKey(key))) continue;
        const cleaned = clean(value);
        if (cleaned) {
          usedKeys.add(key);
          return cleaned;
        }
      }
    }
    return undefined;
  };

  const inList = (list: string[]) => (key: string) => list.includes(key);

  let email = find(isEmailKey, cleanEmail);
  // Last resort: any string field that holds an email address
  if (!email) {
    for (const source of objects) {
      for (const value of Object.values(source)) {
        const match = typeof value === 'string' ? value.match(EMAIL_IN_TEXT) : null;
        if (match && EMAIL_PATTERN.test(match[0])) {
          email = match[0].toLowerCase();
          break;
        }
      }
      if (email) break;
    }
  }

  const phone = find(isPhoneKey, cleanPhone);

  let first_name = find(inList(FIRST_NAME_KEYS), toText);
  let last_name = find(inList(LAST_NAME_KEYS), toText);

  if (!first_name || !last_name) {
    const fullName = find(inList(FULL_NAME_KEYS), toText);
    if (fullName) {
      const parts = fullName.split(/\s+/);
      if (!first_name) first_name = parts[0];
      if (!last_name && parts.length > 1) last_name = parts.slice(1).join(' ');
    }
  }

  return { first_name, last_name, email, phone, usedKeys };
};

/** Deal title for a captured lead: the person's name, else company, email or phone */
export const buildLeadDealTitle = (lead: {
  first_name?: string;
  last_name?: string;
  company?: string;
  email?: string;
  phone?: string;
}): string => {
  const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ').trim();
  return (name || lead.company?.trim() || lead.email || lead.phone || 'New Lead').slice(0, 120);
};
