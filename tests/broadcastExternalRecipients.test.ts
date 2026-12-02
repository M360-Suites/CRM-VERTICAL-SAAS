/**
 * External broadcast recipients — addresses that aren't contacts in the CRM:
 * audience validation, preview counts, snapshotting, sending and unsubscribing.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

const orgId = new mongoose.Types.ObjectId();
const userId = new mongoose.Types.ObjectId();
const broadcastId = new mongoose.Types.ObjectId();

const lean = <T>(value: T) => ({ lean: () => Promise.resolve(value) });
const select = <T>(value: T) => ({ select: () => lean(value) });

const broadcastModel = {
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findById: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({}),
  exists: jest.fn()
};
const recipientModel = { find: jest.fn(), insertMany: jest.fn(), updateMany: jest.fn().mockResolvedValue({ modifiedCount: 0 }) };
const contactModel = {
  find: jest.fn(),
  countDocuments: jest.fn(),
  distinct: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({}),
  updateMany: jest.fn().mockResolvedValue({})
};
const suppressionModel = { find: jest.fn(), distinct: jest.fn(), updateOne: jest.fn().mockResolvedValue({}) };
const sendBroadcastBatch = jest.fn().mockResolvedValue('ref-1');

jest.mock('../src/models/Broadcast', () => ({ Broadcast: broadcastModel }));
jest.mock('../src/models/BroadcastRecipient', () => ({ BroadcastRecipient: recipientModel }));
jest.mock('../src/models/Contact', () => ({ Contact: contactModel }));
jest.mock('../src/models/EmailSuppression', () => ({ EmailSuppression: suppressionModel }));
jest.mock('../src/models/EmailTemplate', () => ({ EmailTemplate: { findOne: jest.fn() } }));
jest.mock('../src/models/Organization', () => ({ Organization: { findById: () => select({ name: 'Acme' }) } }));
jest.mock('../src/models/User', () => ({ User: { find: jest.fn(), findById: () => select(null) } }));
jest.mock('../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'test', BACKEND_URL: 'https://api.test' } }));
jest.mock('../src/config/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../src/utils/ensendMailer', () => ({
  ...jest.requireActual('../src/utils/ensendMailer'),
  isEmailConfigured: () => true,
  sendBroadcastBatch
}));
jest.mock('../src/middleware/auth', () => ({
  authenticate: (req: Request & { user?: unknown }, _res: Response, next: NextFunction) => {
    req.user = { id: userId.toString(), organization_id: orgId.toString(), email: 'me@acme.test', display_name: 'Me', role: 'admin' };
    next();
  },
  authorize: () => (_req: Request, _res: Response, next: NextFunction) => next()
}));

import broadcastRoutes from '../src/routes/broadcastRoutes';
import publicEmailRoutes from '../src/routes/publicEmailRoutes';
import { sendNextBroadcastBatch, startBroadcast } from '../src/services/broadcastService';
import { buildExternalUnsubscribeUrl, buildUnsubscribeUrl, parseUnsubscribeToken } from '../src/utils/emailTemplateRender';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use('/broadcasts', broadcastRoutes);
app.use('/api/v1/public/email', publicEmailRoutes);

const tokenOf = (url?: string) => new URL(String(url)).searchParams.get('token') ?? '';

beforeEach(() => jest.clearAllMocks());

describe('audience.external_recipients', () => {
  const created = () =>
    broadcastModel.create.mockImplementation(async (doc: Record<string, unknown>) => ({
      toObject: () => ({ _id: broadcastId, status: 'draft', stats: {}, ...doc })
    }));

  it('accepts strings and { email, name }, lowercased and de-duplicated', async () => {
    created();
    const res = await request(app)
      .post('/broadcasts')
      .send({
        name: 'Partners',
        audience: { external_recipients: [' Partner@Example.com ', { email: 'ada@example.com', name: ' Ada Lovelace ' }, 'partner@example.com'] }
      });

    expect(res.status).toBe(201);
    expect(broadcastModel.create.mock.calls[0][0].audience.external_recipients).toEqual([
      { email: 'partner@example.com' },
      { email: 'ada@example.com', name: 'Ada Lovelace' }
    ]);
  });

  it('rejects invalid addresses and names them', async () => {
    const res = await request(app)
      .post('/broadcasts')
      .send({ name: 'Bad', audience: { external_recipients: ['ok@example.com', 'not-an-email', { name: 'No email' }] } });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/2 invalid email addresses: not-an-email/);
    expect(broadcastModel.create).not.toHaveBeenCalled();
  });

  it('rejects a non-array', async () => {
    const res = await request(app).post('/broadcasts').send({ name: 'Bad', audience: { external_recipients: 'a@b.com' } });
    expect(res.status).toBe(400);
  });

  it('lets a broadcast with only external recipients be sent', async () => {
    broadcastModel.findOne.mockReturnValue(
      select({ _id: broadcastId, status: 'draft', subject: 'Hi', html: '<p>Hi</p>', audience: { all: false, external_recipients: [{ email: 'a@x.com' }] } })
    );
    broadcastModel.findOneAndUpdate.mockResolvedValue({
      _id: broadcastId,
      organization_id: orgId,
      subject: 'Hi',
      html: '<p>Hi</p>',
      audience: { all: false, external_recipients: [{ email: 'a@x.com' }] }
    });
    contactModel.find.mockReturnValue(select([]));
    suppressionModel.find.mockReturnValue(select([]));
    recipientModel.insertMany.mockImplementation(async (docs: unknown[]) => docs);
    broadcastModel.findById.mockReturnValue(lean({ _id: broadcastId, status: 'sending', stats: { total: 1 } }));

    const res = await request(app).post(`/broadcasts/${broadcastId}/send`).send({});

    expect(res.status).toBe(202);
    expect(res.body.message).toBe('Sending to 1 recipient');
  });
});

describe('audience preview with external recipients', () => {
  it('counts external addresses not already reached as contacts and not opted out', async () => {
    contactModel.countDocuments.mockResolvedValueOnce(3).mockResolvedValueOnce(4);
    contactModel.find.mockReturnValue({ select: () => ({ sort: () => ({ limit: () => lean([]) }) }) });
    contactModel.distinct
      .mockResolvedValueOnce(['vip@acme.com']) // already in the tag audience
      .mockResolvedValueOnce(['gone@x.com']); // contact who opted out
    suppressionModel.distinct.mockResolvedValueOnce(['unsub@x.com']);

    const res = await request(app)
      .post('/broadcasts/audience/preview')
      .send({ audience: { tags: ['vip'], external_recipients: ['vip@acme.com', 'gone@x.com', 'unsub@x.com', 'new@x.com'] } });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ count: 4, contacts: 3, external: 1, opted_out: 3 });
    expect(res.body.data.sample).toEqual([{ id: null, name: '', email: 'new@x.com', external: true }]);
  });

  it('works for an audience of only external recipients', async () => {
    contactModel.distinct.mockResolvedValueOnce([]);
    suppressionModel.distinct.mockResolvedValueOnce([]);

    const res = await request(app).post('/broadcasts/audience/preview').send({ audience: { external_recipients: ['a@x.com', 'b@x.com'] } });

    expect(res.body.data).toMatchObject({ count: 2, contacts: 0, external: 2, opted_out: 0 });
    expect(contactModel.countDocuments).not.toHaveBeenCalled();
  });
});

describe('snapshotting external recipients', () => {
  it('links addresses that belong to a contact and leaves out unsubscribed ones', async () => {
    const contactId = new mongoose.Types.ObjectId();
    broadcastModel.findOneAndUpdate.mockResolvedValue({
      _id: broadcastId,
      organization_id: orgId,
      subject: 'Hi',
      html: '<p>Hi</p>',
      audience: {
        all: false,
        external_recipients: [
          { email: 'known@x.com', name: 'Typed Name' },
          { email: 'optout@x.com' },
          { email: 'unsub@x.com' },
          { email: 'new@x.com', name: 'New Person' }
        ]
      }
    });
    contactModel.find.mockReturnValue(
      select([
        { _id: contactId, email: 'known@x.com', first_name: 'Grace', last_name: 'Hopper', email_opt_out: false },
        { _id: new mongoose.Types.ObjectId(), email: 'optout@x.com', first_name: 'Opt', email_opt_out: true }
      ])
    );
    suppressionModel.find.mockReturnValue(select([{ email: 'unsub@x.com' }]));
    recipientModel.insertMany.mockImplementation(async (docs: unknown[]) => docs);

    const queued = await startBroadcast(broadcastId);

    expect(queued).toBe(2);
    expect(recipientModel.insertMany.mock.calls[0][0]).toEqual([
      expect.objectContaining({ email: 'known@x.com', contact_id: contactId, name: 'Grace Hopper' }),
      expect.objectContaining({ email: 'new@x.com', contact_id: null, name: 'New Person' })
    ]);
  });
});

describe('sending to external recipients', () => {
  it('personalises from the typed name, gives an address-based unsubscribe link and skips suppressed addresses', async () => {
    const external = { _id: new mongoose.Types.ObjectId(), contact_id: null, organization_id: orgId, email: 'ada@x.com', name: 'Ada King Lovelace' };
    const unsubscribed = { _id: new mongoose.Types.ObjectId(), contact_id: null, organization_id: orgId, email: 'unsub@x.com' };

    broadcastModel.find.mockReturnValue({ select: () => ({ sort: () => lean([{ _id: broadcastId }]) }) });
    broadcastModel.findById.mockReturnValue(
      select({ _id: broadcastId, subject: 'Hi {{contact.first_name}}', html: '<p>{{contact.last_name}} {{contact.email}}</p>', status: 'sending', organization_id: orgId })
    );
    recipientModel.find
      .mockReturnValueOnce({ select: () => ({ sort: () => ({ limit: () => lean([external, unsubscribed]) }) }) })
      .mockResolvedValueOnce([external, unsubscribed]);
    recipientModel.updateMany.mockResolvedValue({ modifiedCount: 1 });
    suppressionModel.find.mockReturnValue(select([{ email: 'unsub@x.com' }]));

    await sendNextBroadcastBatch();

    // No contact lookup when the batch has only external recipients
    expect(contactModel.find).not.toHaveBeenCalled();
    const batch = sendBroadcastBatch.mock.calls[0][0];
    expect(batch.recipients).toHaveLength(1);
    const [recipient] = batch.recipients;
    expect(recipient.address).toBe('ada@x.com');
    const values = Object.values(recipient.variables as Record<string, string>);
    expect(values).toEqual(expect.arrayContaining(['Ada', 'King Lovelace', 'ada@x.com']));

    const unsubscribeUrl = values.find((value) => value.includes('/public/email/unsubscribe'));
    expect(parseUnsubscribeToken(tokenOf(unsubscribeUrl))).toEqual({ type: 'external', organizationId: String(orgId), email: 'ada@x.com' });

    expect(recipientModel.updateMany).toHaveBeenCalledWith(
      { _id: { $in: [unsubscribed._id] }, status: 'sending' },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'skipped', error: 'Recipient has unsubscribed' }) })
    );
  });
});

describe('unsubscribing an external recipient', () => {
  it('adds the address to the suppression list and opts out matching contacts', async () => {
    const token = tokenOf(buildExternalUnsubscribeUrl(String(orgId), 'Ada@X.com'));

    const res = await request(app).post(`/api/v1/public/email/unsubscribe?token=${encodeURIComponent(token)}`);

    expect(res.status).toBe(200);
    expect(suppressionModel.updateOne).toHaveBeenCalledWith(
      { organization_id: orgId, email: 'ada@x.com' },
      { $setOnInsert: { reason: 'unsubscribed' } },
      { upsert: true }
    );
    expect(contactModel.updateMany).toHaveBeenCalledWith(
      { organization_id: orgId, email: 'ada@x.com', email_opt_out: { $ne: true } },
      expect.objectContaining({ $set: expect.objectContaining({ email_opt_out: true, email_opt_out_reason: 'unsubscribed' }) })
    );
    expect(contactModel.updateOne).not.toHaveBeenCalled();
  });

  it('still opts out a contact from a contact token', async () => {
    const contactId = String(new mongoose.Types.ObjectId());
    const res = await request(app).post(`/api/v1/public/email/unsubscribe?token=${encodeURIComponent(tokenOf(buildUnsubscribeUrl(contactId)))}`);

    expect(res.status).toBe(200);
    expect(contactModel.updateOne).toHaveBeenCalledWith({ _id: contactId, email_opt_out: { $ne: true } }, expect.anything());
    expect(suppressionModel.updateOne).not.toHaveBeenCalled();
  });

  it('rejects a forged external token', async () => {
    const token = tokenOf(buildExternalUnsubscribeUrl(String(orgId), 'ada@x.com'));
    const [, signature] = token.split('.');
    const forged = `${Buffer.from(`ext:${orgId}:someone-else@x.com`).toString('base64url')}.${signature}`;

    const res = await request(app).get(`/api/v1/public/email/unsubscribe?token=${encodeURIComponent(forged)}`);
    expect(res.status).toBe(400);
  });
});

describe('managing the external recipient list', () => {
  const draft = (external_recipients: Array<{ email: string; name?: string }> = []) =>
    broadcastModel.findOne.mockReturnValue(select({ _id: broadcastId, status: 'draft', audience: { all: false, external_recipients } }));
  const saved = () =>
    broadcastModel.findOneAndUpdate.mockImplementation((_filter: unknown, update: { $set?: Record<string, unknown> }) =>
      lean({ _id: broadcastId, status: 'draft', stats: {}, audience: { all: false, external_recipients: update.$set?.['audience.external_recipients'] ?? [] } })
    );
  const savedList = () => broadcastModel.findOneAndUpdate.mock.calls[0][1].$set['audience.external_recipients'];

  it('adds pasted addresses, keeps ones already listed and reports invalid ones', async () => {
    draft([{ email: 'old@x.com', name: 'Old' }]);
    saved();

    const res = await request(app)
      .post(`/broadcasts/${broadcastId}/external-recipients`)
      .send({ emails: 'new@x.com, OLD@x.com;\nbad-address\nmailto:other@y.com' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ added: 2, already_listed: 1, invalid_count: 1, invalid: [{ value: 'bad-address' }], total: 3 });
    expect(savedList()).toEqual([{ email: 'old@x.com', name: 'Old' }, { email: 'new@x.com' }, { email: 'other@y.com' }]);
  });

  it('accepts { email, name } objects and can replace the list', async () => {
    draft([{ email: 'old@x.com' }]);
    saved();

    const res = await request(app)
      .post(`/broadcasts/${broadcastId}/external-recipients`)
      .send({ recipients: [{ email: 'ada@x.com', name: 'Ada' }], mode: 'replace' });

    expect(res.status).toBe(200);
    expect(savedList()).toEqual([{ email: 'ada@x.com', name: 'Ada' }]);
  });

  it('refuses when nothing valid was given', async () => {
    draft();
    const res = await request(app).post(`/broadcasts/${broadcastId}/external-recipients`).send({ emails: 'nope, also-nope' });
    expect(res.status).toBe(400);
    expect(res.body.data.invalid_count).toBe(2);
    expect(broadcastModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('refuses once the broadcast has been sent', async () => {
    broadcastModel.findOne.mockReturnValue(select({ _id: broadcastId, status: 'sent', audience: {} }));
    const res = await request(app).post(`/broadcasts/${broadcastId}/external-recipients`).send({ emails: 'a@x.com' });
    expect(res.status).toBe(409);
  });

  it('imports a CSV with headers, building names from first and last name columns', async () => {
    draft();
    saved();
    const csv = 'First Name,Last Name,Email Address,Company\nAda,Lovelace,ADA@x.com,Acme\nGrace,,grace@y.com,\nNo,Email,,X\n';

    const res = await request(app)
      .post(`/broadcasts/${broadcastId}/external-recipients/import`)
      .attach('file', Buffer.from(csv), { filename: 'list.csv', contentType: 'text/csv' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ rows: 3, added: 2, invalid_count: 1, invalid: [{ row: 4, value: '(empty)' }], total: 2 });
    expect(savedList()).toEqual([{ email: 'ada@x.com', name: 'Ada Lovelace' }, { email: 'grace@y.com', name: 'Grace' }]);
  });

  it('imports a plain list of addresses with no header row', async () => {
    draft();
    saved();

    const res = await request(app)
      .post(`/broadcasts/${broadcastId}/external-recipients/import`)
      .attach('file', Buffer.from('a@x.com\r\nb@x.com\r\na@x.com\r\n'), { filename: 'emails.csv', contentType: 'text/csv' });

    expect(res.status).toBe(200);
    expect(savedList()).toEqual([{ email: 'a@x.com' }, { email: 'b@x.com' }]);
  });

  it('requires a CSV file', async () => {
    const res = await request(app).post(`/broadcasts/${broadcastId}/external-recipients/import`);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('CSV file is required');
  });

  it('removes one address, or clears the list', async () => {
    broadcastModel.findOneAndUpdate.mockReturnValue(lean({ _id: broadcastId, status: 'draft', stats: {}, audience: { external_recipients: [] } }));

    const one = await request(app).delete(`/broadcasts/${broadcastId}/external-recipients/${encodeURIComponent('Ada@X.com')}`);
    expect(one.status).toBe(200);
    expect(broadcastModel.findOneAndUpdate.mock.calls[0][1]).toEqual({ $pull: { 'audience.external_recipients': { email: 'ada@x.com' } } });

    const all = await request(app).delete(`/broadcasts/${broadcastId}/external-recipients`);
    expect(all.status).toBe(200);
    expect(broadcastModel.findOneAndUpdate.mock.calls[1][1]).toEqual({ $set: { 'audience.external_recipients': [] } });
  });
});
