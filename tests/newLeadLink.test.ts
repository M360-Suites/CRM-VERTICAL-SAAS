import mongoose from 'mongoose';

jest.mock('../src/models/RoutingRule', () => ({ RoutingRule: { find: jest.fn() } }));
jest.mock('../src/models/Organization', () => ({ Organization: { findById: jest.fn() } }));
jest.mock('../src/models/Contact', () => ({ Contact: { updateOne: jest.fn() } }));
jest.mock('../src/models/Deal', () => ({ Deal: { updateOne: jest.fn() } }));
jest.mock('../src/models/User', () => ({ User: { exists: jest.fn() } }));
jest.mock('../src/models/Notification', () => ({ Notification: { create: jest.fn() } }));
jest.mock('../src/services/socketService', () => ({ emitNotification: jest.fn() }));

import { routeNewLead } from '../src/services/leadRoutingService';
import { newLeadPath } from '../src/utils/frontend';
import { RoutingRule } from '../src/models/RoutingRule';
import { Organization } from '../src/models/Organization';
import { Contact } from '../src/models/Contact';
import { Deal } from '../src/models/Deal';
import { Notification } from '../src/models/Notification';
import type { IContact } from '../src/models/Contact';

const chain = (result: unknown) => {
  const query: Record<string, unknown> = {};
  for (const method of ['select', 'sort', 'lean']) query[method] = () => query;
  query.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return query;
};

const ORG_ID = new mongoose.Types.ObjectId();
const OWNER_ID = new mongoose.Types.ObjectId();
const CONTACT_ID = new mongoose.Types.ObjectId();
const DEAL_ID = new mongoose.Types.ObjectId();

const contact = {
  _id: CONTACT_ID,
  organization_id: ORG_ID,
  owner_id: OWNER_ID,
  first_name: 'Ada',
  last_name: 'Lovelace',
  email: 'ada@example.com'
} as unknown as IContact;

beforeEach(() => {
  jest.clearAllMocks();
  (RoutingRule.find as jest.Mock).mockReturnValue(chain([]));
  (Organization.findById as jest.Mock).mockReturnValue(chain({ assignment_mode: 'auto' }));
  (Contact.updateOne as jest.Mock).mockResolvedValue({});
  (Deal.updateOne as jest.Mock).mockResolvedValue({});
  (Notification.create as jest.Mock).mockResolvedValue({});
});

describe('newLeadPath', () => {
  it('opens the deal on the pipeline when there is one', () => {
    expect(newLeadPath({ contactId: CONTACT_ID, dealId: DEAL_ID })).toBe(`/pipeline?deal=${DEAL_ID}`);
  });

  it('opens the contact when there is no deal', () => {
    expect(newLeadPath({ contactId: CONTACT_ID, dealId: null })).toBe(`/contacts?contact=${CONTACT_ID}`);
    expect(newLeadPath({ contactId: CONTACT_ID })).toBe(`/contacts?contact=${CONTACT_ID}`);
  });
});

describe('new-lead notification for the assigned rep', () => {
  it('links to the deal in the CRM dashboard, not the Revenue Engine', async () => {
    await routeNewLead(contact, {}, { dealId: DEAL_ID });

    const [doc] = (Notification.create as jest.Mock).mock.calls[0];
    expect(doc).toMatchObject({
      userId: OWNER_ID,
      type: 'new_lead',
      metadata: { contact_id: String(CONTACT_ID), deal_id: String(DEAL_ID), link: `/pipeline?deal=${DEAL_ID}` }
    });
  });

  it('links to the contact when the lead has no deal', async () => {
    await routeNewLead(contact, {});

    const [doc] = (Notification.create as jest.Mock).mock.calls[0];
    expect(doc.metadata).toMatchObject({ contact_id: String(CONTACT_ID), deal_id: null, link: `/contacts?contact=${CONTACT_ID}` });
  });

  it('still assigns the lead as before', async () => {
    const outcome = await routeNewLead(contact, { intent_score: 70 }, { dealId: DEAL_ID });

    expect(outcome).toMatchObject({ owner_id: OWNER_ID, intent_score: 70 });
    expect(Deal.updateOne).toHaveBeenCalledWith(
      { _id: DEAL_ID, organization_id: ORG_ID, owner_id: { $exists: false } },
      { $set: { owner_id: OWNER_ID } }
    );
  });
});
