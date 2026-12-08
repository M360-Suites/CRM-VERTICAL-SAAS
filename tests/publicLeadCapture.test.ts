import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';

const ORG_ID = new mongoose.Types.ObjectId();
const contactCreate = jest.fn();
const dealCreate = jest.fn();

jest.mock('../src/config', () => ({ __esModule: true, default: {} }));
jest.mock('../src/middleware/publicAuth', () => ({
  authenticatePublicKey: (req: { organization?: unknown }, _res: unknown, next: () => void) => {
    req.organization = { _id: ORG_ID };
    next();
  }
}));
jest.mock('../src/middleware/siteTracker', () => ({ trackSite: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../src/middleware/security', () => ({ publicLeadRateLimit: (_req: unknown, _res: unknown, next: () => void) => next() }));
jest.mock('../src/models/Contact', () => ({ Contact: { create: (doc: object) => contactCreate(doc), findOne: jest.fn() } }));
jest.mock('../src/models/Deal', () => ({ Deal: { create: (doc: object) => dealCreate(doc) } }));
jest.mock('../src/models/Pipeline', () => ({
  Pipeline: { findOne: () => ({ lean: () => Promise.resolve(null) }) },
  PipelineStage: { findOne: jest.fn() }
}));
jest.mock('../src/utils/duplicates', () => ({
  findDuplicateContact: jest.fn().mockResolvedValue(null),
  findOpenDealForContact: jest.fn().mockResolvedValue(null)
}));
jest.mock('../src/services/leadRoutingService', () => ({ routeNewLead: jest.fn().mockResolvedValue(null) }));
jest.mock('../src/services/revopsDefaults', () => ({ ensureRevopsDefaults: jest.fn() }));
jest.mock('../src/services/triggerService', () => ({ queueDealTriggers: jest.fn() }));
jest.mock('../src/models/Organization', () => ({ Organization: { findById: () => ({ select: () => ({ lean: () => Promise.resolve(null) }) }) } }));
jest.mock('../src/models/User', () => ({ User: { find: () => ({ select: () => ({ lean: () => Promise.resolve([]) }) }) } }));
jest.mock('../src/models/Notification', () => ({ Notification: { create: jest.fn() } }));
jest.mock('../src/services/socketService', () => ({ emitNotification: jest.fn() }));
jest.mock('../src/utils/email', () => ({ sendNewLeadEmail: jest.fn() }));

import publicLeadRoutes from '../src/routes/publicLeadRoutes';

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/public/leads', publicLeadRoutes);

beforeEach(() => {
  jest.clearAllMocks();
  contactCreate.mockImplementation(async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));
  dealCreate.mockImplementation(async (doc) => ({ _id: new mongoose.Types.ObjectId(), ...doc }));
});

describe('POST /public/leads/inbound', () => {
  it.each([
    ['plain keys', { key: 'pk_live_x', name: 'Ada Lovelace', email: 'ada@example.com', phone: '+2348012345678' }],
    ['labelled inputs', { key: 'pk_live_x', 'Full Name': 'Ada Lovelace', 'Email Address': 'ada@example.com', 'Phone Number': '+2348012345678' }],
    ['inside customFields', { key: 'pk_live_x', customFields: { fullName: 'Ada Lovelace', Email: 'ada@example.com', mobile: '+2348012345678' } }]
  ])('saves and returns email and phone sent as %s (JSON)', async (_label, body) => {
    const res = await request(app).post('/public/leads/inbound').send(body);

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ email: 'ada@example.com', phone: '+2348012345678', deal_title: 'Ada Lovelace' });
    expect(contactCreate).toHaveBeenCalledWith(expect.objectContaining({ email: 'ada@example.com', phone: '+2348012345678' }));
    expect(dealCreate).toHaveBeenCalledWith(expect.objectContaining({ title: 'Ada Lovelace' }));
  });

  it('works for a URL-encoded form post', async () => {
    const res = await request(app)
      .post('/public/leads/inbound')
      .type('form')
      .send('key=pk_live_x&your-name=Ada+Lovelace&your-email=ada%40example.com&tel=%2B2348012345678');

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ email: 'ada@example.com', phone: '+2348012345678', deal_title: 'Ada Lovelace' });
  });
});
