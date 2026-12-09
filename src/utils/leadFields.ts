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

/** Form builders often wrap a field as { value, type, title } (e.g. Elementor's fields[email][value]) */
const VALUE_KEYS = ['value', 'answer', 'text'];
const unwrap = (value: unknown): unknown => {
  if (!isPlainObject(value)) return value;
  const key = VALUE_KEYS.find((k) => k in value);
  return key ? value[key] : value;
};

const toText = (raw: unknown): string | undefined => {
  const value = unwrap(raw);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

const cleanEmail = (value: unknown): string | undefined => {
  const text = toText(value)?.toLowerCase();
  return text && EMAIL_PATTERN.test(text) ? text : undefined;
};

const PHONE_PARTS = ['full', 'fullnumber', 'international', 'e164', 'formatted', 'number', 'phone', 'phonenumber', 'mobile', 'tel', 'value', 'national'];
const COUNTRY_CODE_PARTS = ['countrycode', 'dialcode', 'code', 'prefix', 'country'];

const cleanPhone = (value: unknown): string | undefined => {
  // Phone widgets often send an array or an object like { countryCode: '+234', number: '8012345678' }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = cleanPhone(item);
      if (found) return found;
    }
    return undefined;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value).map(([key, part]) => [normalizeKey(key), part] as const);
    const get = (keys: string[]) => entries.find(([key]) => keys.includes(key))?.[1];
    const number = toText(get(PHONE_PARTS));
    if (!number) return undefined;
    const code = toText(get(COUNTRY_CODE_PARTS));
    const withCode = code && /^\+?\d{1,4}$/.test(code) && !number.startsWith('+') ? `${code.startsWith('+') ? code : `+${code}`} ${number.replace(/^0+/, '')}` : number;
    return cleanPhone(withCode);
  }
  const text = toText(value);
  if (!text) return undefined;
  const digits = text.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 17 ? text : undefined;
};

/** A string that is plainly a phone number: starts with + or 0 and holds only digits and separators */
const PHONE_LIKE = /^(\+|0)[\d\s().\-\/]{6,}$/;
const NON_PHONE_KEYS = ['value', 'budget', 'amount', 'price', 'dealvalue', 'estimatedvalue', 'zip', 'zipcode', 'postcode', 'postalcode', 'id', 'key'];

/** Keys that name a field inside a field-list entry like { name: 'email', value: 'a@b.io' } */
const FIELD_NAME_KEYS = ['name', 'label', 'key', 'id', 'field', 'title'];

/**
 * Turn a field list ([{ name: 'email', value: 'a@b.io' }, { label: 'Phone', value: '...' }], as sent by
 * Webflow, Tally, Typeform-style webhooks and many custom forms) into { email: 'a@b.io', Phone: '...' }.
 * Returns undefined when the array isn't such a list.
 */
const fieldListToObject = (list: unknown): Source | undefined => {
  if (!Array.isArray(list)) return undefined;
  const out: Source = {};
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const valueKey = VALUE_KEYS.find((k) => k in item);
    if (!valueKey) continue;
    // Prefer a key that names the field by meaning (name/label) over an opaque id
    for (const nameKey of FIELD_NAME_KEYS) {
      const name = toText(item[nameKey]);
      if (name && !(name in out)) {
        out[name] = item[valueKey];
        break;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
  const asObject = (value: unknown): Source | undefined => (isPlainObject(value) ? value : fieldListToObject(value));
  const direct = sources.map(asObject).filter((obj): obj is Source => !!obj);
  // Fields can also arrive one level down, e.g. { fields: { phone } }, { data: { phone } }
  // or a field list { fields: [{ name: 'phone', value: '...' }] }
  const nested = direct
    .flatMap((source) => Object.values(source).map(asObject))
    .filter((obj): obj is Source => !!obj && !direct.includes(obj));
  const objects = [...direct, ...nested];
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
      for (const raw of Object.values(source)) {
        const value = unwrap(raw);
        const match = typeof value === 'string' ? value.match(EMAIL_IN_TEXT) : null;
        if (match && EMAIL_PATTERN.test(match[0])) {
          email = match[0].toLowerCase();
          break;
        }
      }
      if (email) break;
    }
  }

  let phone = find(isPhoneKey, cleanPhone);
  // Last resort: a field under another name whose value is plainly a phone number
  if (!phone) {
    phone = find(
      (key) => !NON_PHONE_KEYS.includes(key) && !isEmailKey(key),
      (raw) => {
        const value = unwrap(raw);
        return typeof value === 'string' && PHONE_LIKE.test(value.trim()) ? cleanPhone(value) : undefined;
      }
    );
  }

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
