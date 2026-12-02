import mongoose from 'mongoose';

const broadcastId = new mongoose.Types.ObjectId();
const orgId = new mongoose.Types.ObjectId();
const recipients = [0, 1].map((i) => ({
  _id: new mongoose.Types.ObjectId(),
  contact_id: new mongoose.Types.ObjectId(),
  organization_id: orgId,
  email: `person${i}@example.com`,
  name: `Person ${i}`
}));

const lean = <T>(value: T) => ({ lean: () => Promise.resolve(value) });
const select = <T>(value: T) => ({ select: () => lean(value) });

const broadcastModel = {
  find: jest.fn(() => ({ select: () => ({ sort: () => lean([{ _id: broadcastId }]) }) })),
  findById: jest.fn(() =>
    select({
      _id: broadcastId,
      subject: 'News',
      html: '<html><body><a href="https://acme.com/news">Read</a></body></html>',
      status: 'sending',
      organization_id: orgId
    })
  ),
  updateOne: jest.fn().mockResolvedValue({})
};
const recipientModel = {
  find: jest
    .fn()
    .mockReturnValueOnce({ select: () => ({ sort: () => ({ limit: () => lean(recipients) }) }) })
    .mockResolvedValueOnce(recipients),
  updateMany: jest.fn().mockResolvedValue({ modifiedCount: 2 })
};
const contactModel = {
  find: jest.fn(() => ({
    select: () => ({
      populate: () => lean(recipients.map((r, i) => ({ _id: r.contact_id, first_name: `Person${i}`, email: r.email })))
    })
  }))
};
const sendBroadcastBatch = jest.fn().mockResolvedValue('ref-1');

jest.mock('../src/models/Broadcast', () => ({ Broadcast: broadcastModel }));
jest.mock('../src/models/BroadcastRecipient', () => ({ BroadcastRecipient: recipientModel }));
jest.mock('../src/models/Contact', () => ({ Contact: contactModel }));
jest.mock('../src/models/EmailSuppression', () => ({ EmailSuppression: { find: () => select([]) } }));
jest.mock('../src/models/Organization', () => ({ Organization: { findById: () => select({ name: 'Acme' }) } }));
jest.mock('../src/models/User', () => ({ User: { findById: () => select(null) } }));
jest.mock('../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'test', BACKEND_URL: 'https://api.test' } }));
jest.mock('../src/config/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));
jest.mock('../src/utils/ensendMailer', () => ({
  ...jest.requireActual('../src/utils/ensendMailer'),
  sendBroadcastBatch
}));

import { sendNextBroadcastBatch } from '../src/services/broadcastService';
import { verifyTrackingToken } from '../src/utils/emailTracking';

describe('sending a broadcast batch with tracking', () => {
  it('sends the tracking image and wrapped links, with a valid token for each person', async () => {
    await sendNextBroadcastBatch();

    expect(sendBroadcastBatch).toHaveBeenCalledTimes(1);
    const batch = sendBroadcastBatch.mock.calls[0][0];
    expect(batch.html).toContain('https://api.test/api/v1/public/email/o/{{tracking_token}}.gif');
    expect(batch.html).toContain('https://api.test/api/v1/public/email/c/{{tracking_token}}?u=');

    const tokens = batch.recipients.map((r: { variables: Record<string, string> }) => r.variables.tracking_token);
    expect(tokens.map(verifyTrackingToken)).toEqual(recipients.map((r) => String(r._id)));
  });
});
