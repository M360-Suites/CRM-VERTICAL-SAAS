import { resolveLeadFields, buildLeadDealTitle } from '../src/utils/leadFields';

describe('resolveLeadFields', () => {
  it('reads the plain keys', () => {
    const out = resolveLeadFields([{ name: 'Ada Lovelace', email: 'ada@example.com', phone: '+234 801 234 5678' }]);
    expect(out).toMatchObject({ first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com', phone: '+234 801 234 5678' });
  });

  it('reads differently named form inputs', () => {
    const out = resolveLeadFields([{
      'Full Name': 'Grace Brewster Hopper',
      'Email Address': ' Grace@Example.com ',
      phone_number: 8012345678
    }]);
    expect(out).toMatchObject({ first_name: 'Grace', last_name: 'Brewster Hopper', email: 'grace@example.com', phone: '8012345678' });
    expect([...out.usedKeys].sort()).toEqual(['Email Address', 'Full Name', 'phone_number']);
  });

  it.each([['your-email'], ['workEmail'], ['E-mail'], ['EMAIL']])('finds the email under %s', (key) => {
    expect(resolveLeadFields([{ [key]: 'x@y.co' }]).email).toBe('x@y.co');
  });

  it.each([['Phone Number'], ['mobile'], ['tel'], ['whatsapp_number'], ['cellphone']])('finds the phone under %s', (key) => {
    expect(resolveLeadFields([{ [key]: '0801 234 5678' }]).phone).toBe('0801 234 5678');
  });

  it.each([
    [{ phone: { countryCode: '+234', number: '08012345678' } }, '+234 8012345678'],
    [{ phone: { dialCode: '1', phoneNumber: '5551234567' } }, '+1 5551234567'],
    [{ phone: { full: '+447700900123' } }, '+447700900123'],
    [{ phone: ['+2348012345678'] }, '+2348012345678'],
    [{ fields: { 'Phone No.': '0801 234 5678' } }, '0801 234 5678'],
    [{ contact: '+234 801 234 5678' }, '+234 801 234 5678']
  ])('finds the phone in %j', (body, expected) => {
    expect(resolveLeadFields([body]).phone).toBe(expected);
  });

  it('does not mistake a budget for a phone', () => {
    expect(resolveLeadFields([{ budget: '05000000', bedrooms: '3' }]).phone).toBeUndefined();
  });

  it('looks inside customFields', () => {
    const body = { customFields: { Email: 'a@b.io', Mobile: '+1 555 123 4567', firstName: 'Linus', lastName: 'T' } };
    const out = resolveLeadFields([body, body.customFields]);
    expect(out).toMatchObject({ first_name: 'Linus', last_name: 'T', email: 'a@b.io', phone: '+1 555 123 4567' });
  });

  it('prefers top-level values over customFields', () => {
    const body = { email: 'top@a.io', customFields: { email: 'nested@a.io' } };
    expect(resolveLeadFields([body, body.customFields]).email).toBe('top@a.io');
  });

  it('ignores values that are not an email or phone', () => {
    const out = resolveLeadFields([{ email_opt_in: 'yes', email: 'not-an-email', phone_type: 'mobile' }]);
    expect(out.email).toBeUndefined();
    expect(out.phone).toBeUndefined();
  });

  it('reads Elementor-style wrapped fields ({ value, type, title })', () => {
    const body = {
      fields: {
        name: { id: 'name', type: 'text', title: 'Name', value: 'Ada Lovelace' },
        email: { id: 'email', type: 'email', title: 'Email', value: 'Ada@Corp.com' },
        phone: { id: 'phone', type: 'tel', title: 'Phone', value: '+234 801 234 5678' }
      }
    };
    expect(resolveLeadFields([body])).toMatchObject({
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@corp.com',
      phone: '+234 801 234 5678'
    });
  });

  it('reads field lists ([{ name | label, value }])', () => {
    const body = {
      form: 'Contact us',
      fields: [
        { label: 'Full Name', value: 'Sam Smith' },
        { name: 'Email Address', value: 'sam@corp.com' },
        { id: 'f3', label: 'Mobile Number', value: '08012345678' }
      ]
    };
    expect(resolveLeadFields([body])).toMatchObject({
      first_name: 'Sam',
      last_name: 'Smith',
      email: 'sam@corp.com',
      phone: '08012345678'
    });
    expect(resolveLeadFields([[{ name: 'email', value: 'top@list.io' }]]).email).toBe('top@list.io');
  });

  it('finds an email in any field as a last resort', () => {
    expect(resolveLeadFields([{ contact: 'reach me at Sam@Corp.com' }]).email).toBe('sam@corp.com');
  });
});

describe('buildLeadDealTitle', () => {
  it('uses the person name', () => {
    expect(buildLeadDealTitle({ first_name: 'Ada', last_name: 'Lovelace', company: 'Acme' })).toBe('Ada Lovelace');
    expect(buildLeadDealTitle({ first_name: 'Ada' })).toBe('Ada');
  });

  it('falls back to company, email, phone, then New Lead', () => {
    expect(buildLeadDealTitle({ company: 'Acme', email: 'a@b.io' })).toBe('Acme');
    expect(buildLeadDealTitle({ email: 'a@b.io', phone: '123' })).toBe('a@b.io');
    expect(buildLeadDealTitle({ phone: '0801 234 5678' })).toBe('0801 234 5678');
    expect(buildLeadDealTitle({})).toBe('New Lead');
  });
});
