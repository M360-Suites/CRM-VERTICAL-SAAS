/**
 * Deals typed in by hand must reach automations the same way web-form leads do:
 * they can be linked to a contact (so "email the contact" automations have
 * someone to send to) and land in a pipeline stage.
 */
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

const ORG_ID = '507f1f77bcf86cd799439012';
const USER_ID = '507f1f77bcf86cd799439011';
const STAGE_ID = '507f1f77bcf86cd7994390a1';
const CONTACT_ID = '507f1f77bcf86cd7994390c1';

jest.mock('../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'test-secret' } }));
jest.mock('../src/middleware/auth', () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    (req as Request & { user?: unknown }).user = {
      id: '507f1f77bcf86cd799439011',
      organization_id: '507f1f77bcf86cd799439012',
      role: 'admin'
    };
    next();
  },
  authorize: () => (_req: Request, _res: Response, next: NextFunction) => next()
}));
jest.mock('../src/services/triggerService', () => ({ queueDealTriggers: jest.fn() }));
jest.mock('../src/services/socketService', () => ({ emitNotification: jest.fn(), emitDealStageChanged: jest.fn() }));
jest.mock('../src/services/dealAssignmentService', () => ({ assignDealOwner: jest.fn() }));
jest.mock('../src/utils/duplicates', () => ({
  ...jest.requireActual('../src/utils/duplicates'),
  findDuplicateDeal: jest.fn(),
  findDuplicateContact: jest.fn()
}));
jest.mock('../src/models/Contact', () => ({ Contact: { findOne: jest.fn(), create: jest.fn() } }));
jest.mock('../src/models/Deal', () => {
  const Deal = jest.fn().mockImplementation((doc) => ({ ...doc, _id: '507f1f77bcf86cd7994390d1', save: jest.fn() }));
  Object.assign(Deal, { create: jest.fn(), findOne: jest.fn(), findById: jest.fn(), findOneAndUpdate: jest.fn() });
  return { Deal };
});
jest.mock('../src/models/Company', () => ({ Company: { exists: jest.fn() } }));
jest.mock('../src/models/Activity', () => ({ Activity: { create: jest.fn() } }));
jest.mock('../src/models/Pipeline', () => ({
  Pipeline: { findOne: jest.fn() },
  PipelineStage: { find: jest.fn(), findOne: jest.fn() }
}));

import dealRoutes from '../src/routes/dealRoutes';
import pipelineRoutes from '../src/routes/pipelineRoutes';
import { Contact } from '../src/models/Contact';
import { Deal } from '../src/models/Deal';
import { Pipeline, PipelineStage } from '../src/models/Pipeline';
import { queueDealTriggers } from '../src/services/triggerService';
import { findDuplicateContact, findDuplicateDeal } from '../src/utils/duplicates';

const app = express();
app.use(express.json());
app.use('/deals', dealRoutes);
app.use('/pipeline', pipelineRoutes);

/** Thenable stand-in for a mongoose query chain */
const query = (result: unknown) => {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'sort', 'collation', 'lean', 'populate']) chain[method] = () => chain;
  chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
};

const ContactMock = Contact as unknown as { findOne: jest.Mock; create: jest.Mock };
const DealMock = Deal as unknown as jest.Mock & { create: jest.Mock; findOne: jest.Mock; findById: jest.Mock };
const PipelineMock = Pipeline as unknown as { findOne: jest.Mock };
const StageMock = PipelineStage as unknown as { find: jest.Mock; findOne: jest.Mock };
const queueMock = queueDealTriggers as jest.Mock;

const AUTOMATIONS = { queued: 1, skipped: [] };

beforeEach(() => {
  jest.clearAllMocks();
  (findDuplicateDeal as jest.Mock).mockResolvedValue(null);
  (findDuplicateContact as jest.Mock).mockResolvedValue(null);
  queueMock.mockResolvedValue(AUTOMATIONS);
  PipelineMock.findOne.mockReturnValue(query({ _id: 'pipeline-1' }));
  StageMock.find.mockReturnValue(query([{ _id: STAGE_ID, order: 0 }]));
  StageMock.findOne.mockReturnValue(query({ _id: STAGE_ID, is_won: false, is_lost: false }));
  ContactMock.create.mockImplementation(async (doc) => ({ ...doc, _id: CONTACT_ID }));
  DealMock.create.mockImplementation(async (doc) => ({ ...doc, _id: '507f1f77bcf86cd7994390d1' }));
  DealMock.findById.mockReturnValue(query(null));
  DealMock.findOne.mockReturnValue(query({ _id: '507f1f77bcf86cd7994390d1' }));
});

describe('POST /pipeline/deals', () => {
  it('creates a contact from an inline contact, links it and reports the automations', async () => {
    const response = await request(app)
      .post('/pipeline/deals')
      .send({ title: 'Office fit-out', contact: { full_name: 'Ada Lovelace', email: 'Ada@Example.com' } });

    expect(response.status).toBe(201);
    expect(ContactMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.com' })
    );
    const [dealDoc] = DealMock.create.mock.calls[0];
    expect(String(dealDoc.contact_id)).toBe(CONTACT_ID);
    expect(queueMock).toHaveBeenCalledWith(expect.objectContaining({ isNew: true }));
    expect(response.body.automations).toEqual(AUTOMATIONS);
  });

  it('reuses an existing contact with the same email instead of creating a second one', async () => {
    (findDuplicateContact as jest.Mock).mockResolvedValue({ _id: CONTACT_ID, matched_on: 'email' });
    ContactMock.findOne.mockResolvedValue({ _id: CONTACT_ID, email: 'ada@example.com', phone: undefined, save: jest.fn() });

    const response = await request(app)
      .post('/pipeline/deals')
      .send({ title: 'Office fit-out', contact: { email: 'ada@example.com' } });

    expect(response.status).toBe(201);
    expect(ContactMock.create).not.toHaveBeenCalled();
    expect(String(DealMock.create.mock.calls[0][0].contact_id)).toBe(CONTACT_ID);
  });

  it('links an existing contact by contact_id', async () => {
    ContactMock.findOne.mockReturnValue(query({ _id: CONTACT_ID }));

    const response = await request(app).post('/pipeline/deals').send({ title: 'Office fit-out', contact_id: CONTACT_ID });

    expect(response.status).toBe(201);
    expect(String(DealMock.create.mock.calls[0][0].contact_id)).toBe(CONTACT_ID);
  });

  it('rejects a contact_id from outside the organization', async () => {
    ContactMock.findOne.mockReturnValue(query(null));

    const response = await request(app).post('/pipeline/deals').send({ title: 'Office fit-out', contact_id: CONTACT_ID });

    expect(response.status).toBe(404);
    expect(response.body.message).toBe('Contact not found');
    expect(DealMock.create).not.toHaveBeenCalled();
  });

  it('rejects an inline contact with a bad email', async () => {
    const response = await request(app)
      .post('/pipeline/deals')
      .send({ title: 'Office fit-out', contact: { first_name: 'Ada', email: 'not-an-email' } });

    expect(response.status).toBe(400);
    expect(DealMock.create).not.toHaveBeenCalled();
  });
});

describe('POST /deals', () => {
  it('puts a deal sent without stage_id into the first stage of the default pipeline', async () => {
    const response = await request(app).post('/deals').send({ title: 'Office fit-out' });

    expect(response.status).toBe(201);
    const [dealDoc] = DealMock.mock.calls[0];
    expect(String(dealDoc.stage_id)).toBe(STAGE_ID);
    expect(String(queueMock.mock.calls[0][0].stageId)).toBe(STAGE_ID);
    expect(response.body.automations).toEqual(AUTOMATIONS);
  });

  it('creates and links an inline contact', async () => {
    const response = await request(app)
      .post('/deals')
      .send({ title: 'Office fit-out', contact: { first_name: 'Ada', email: 'ada@example.com' } });

    expect(response.status).toBe(201);
    expect(ContactMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ first_name: 'Ada', email: 'ada@example.com', organization_id: expect.anything() })
    );
    expect(String(DealMock.mock.calls[0][0].contact_id)).toBe(CONTACT_ID);
    expect(String(ContactMock.create.mock.calls[0][0].owner_id)).toBe(USER_ID);
    expect(String(ContactMock.create.mock.calls[0][0].organization_id)).toBe(ORG_ID);
  });
});
