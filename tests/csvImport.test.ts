import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

const PIPELINE_ID = '607f1f77bcf86cd799439001';
const LEAD_STAGE_ID = '607f1f77bcf86cd799439002';
const WON_STAGE_ID = '607f1f77bcf86cd799439003';
const COMPANY_ID = '607f1f77bcf86cd799439004';
const CONTACT_ID = '607f1f77bcf86cd799439005';

jest.mock('../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'test-secret' } }));
jest.mock('../src/services/triggerService', () => ({ queueDealTriggers: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/services/socketService', () => ({ emitNotification: jest.fn(), emitDealStageChanged: jest.fn() }));
jest.mock('../src/services/dealAssignmentService', () => ({ assignDealOwner: jest.fn() }));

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

jest.mock('../src/models/Contact', () => ({ Contact: { find: jest.fn(), insertMany: jest.fn() } }));
jest.mock('../src/models/Company', () => ({ Company: { find: jest.fn(), insertMany: jest.fn() } }));
jest.mock('../src/models/Deal', () => ({ Deal: { find: jest.fn(), insertMany: jest.fn() } }));
jest.mock('../src/models/Activity', () => ({ Activity: { insertMany: jest.fn() } }));
jest.mock('../src/models/Pipeline', () => ({ Pipeline: { find: jest.fn() }, PipelineStage: { find: jest.fn() } }));

import contactRoutes from '../src/routes/contactRoutes';
import companyRoutes from '../src/routes/companyRoutes';
import dealRoutes from '../src/routes/dealRoutes';
import { Contact } from '../src/models/Contact';
import { Company } from '../src/models/Company';
import { Deal } from '../src/models/Deal';
import { Pipeline, PipelineStage } from '../src/models/Pipeline';
import { normalizeHeader, parseImportCsv } from '../src/utils/csvImport';
import { queueDealTriggers } from '../src/services/triggerService';

const app = express();
app.use(express.json());
app.use('/contacts', contactRoutes);
app.use('/companies', companyRoutes);
app.use('/deals', dealRoutes);

/** Thenable stand-in for a mongoose query chain */
const query = (result: unknown) => {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'sort', 'collation', 'lean']) chain[method] = () => chain;
  chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
};

const upload = (path: string, csv: string) =>
  request(app).post(path).attach('file', Buffer.from(csv), { filename: 'import.csv', contentType: 'text/csv' });

const echoInsert = (model: { insertMany: jest.Mock }) =>
  model.insertMany.mockImplementation(async (docs: Record<string, unknown>[]) =>
    docs.map((doc, i) => ({ ...doc, _id: `id-${i}` }))
  );

beforeEach(() => {
  jest.clearAllMocks();
  (Contact.find as jest.Mock).mockReturnValue(query([]));
  (Company.find as jest.Mock).mockReturnValue(query([]));
  (Deal.find as jest.Mock).mockReturnValue(query([]));
  echoInsert(Contact as unknown as { insertMany: jest.Mock });
  echoInsert(Company as unknown as { insertMany: jest.Mock });
  echoInsert(Deal as unknown as { insertMany: jest.Mock });
});

describe('parseImportCsv', () => {
  it('normalizes header spelling', () => {
    expect(normalizeHeader('﻿ First Name ')).toBe('first_name');
    expect(normalizeHeader('E-mail.Address')).toBe('e_mail_address');
  });

  it('splits known columns from custom fields and keeps the original header as the key', () => {
    const { rows, custom_columns } = parseImportCsv(
      'Name,Email,Lead Score,"Notes, internal"\nAda,ada@example.com,42,"likes ""math"""\n',
      { name: 'name', email: 'email' }
    );

    expect(custom_columns).toEqual(['Lead Score', 'Notes, internal']);
    expect(rows).toEqual([
      {
        fields: { name: 'Ada', email: 'ada@example.com' },
        custom_fields: { 'Lead Score': '42', 'Notes, internal': 'likes "math"' }
      }
    ]);
  });

  it('strips exporter labels from phones and ignores blank headers (Meta Lead Ads export)', () => {
    const { rows, custom_columns } = parseImportCsv(
      'Priority,full_name,phone_number,email,,,\nHigh Intent,Ada Lovelace,p:+2348104611985,ada@example.com,,,\n',
      { full_name: 'name', phone_number: 'phone', email: 'email' }
    );

    expect(custom_columns).toEqual(['Priority']);
    expect(rows[0].fields.phone).toBe('+2348104611985');
  });

  it('drops empty custom values and Mongo-unsafe key characters', () => {
    const { rows } = parseImportCsv('name,$weird.key,blank\nAda,x,\n', { name: 'name' });
    expect(rows[0].custom_fields).toEqual({ weird_key: 'x' });
  });
});

describe('POST /contacts/bulk-import', () => {
  it('requires name, email and phone and stores extra columns as custom fields', async () => {
    const csv = [
      'Full Name,Email,Phone,Job Title,LinkedIn,Budget',
      'Ada Lovelace,ADA@example.com,+44 20 7946 0000,Engineer,linkedin.com/in/ada,5k',
      'Grace,grace@example.com,,CTO,,',
      'Linus,not-an-email,555-0100-1,,,',
      'Cher,cher@example.com,555 0100,,,'
    ].join('\n');

    const response = await upload('/contacts/bulk-import', csv);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      imported: 2,
      failed: 2,
      custom_columns: ['LinkedIn', 'Budget'],
      errors: ['Row 2: phone is required', 'Row 3: email is invalid']
    });

    const [docs] = (Contact.insertMany as jest.Mock).mock.calls[0];
    expect(docs[0]).toMatchObject({
      first_name: 'Ada',
      last_name: 'Lovelace',
      email: 'ada@example.com',
      phone: '+44 20 7946 0000',
      role_title: 'Engineer',
      custom_fields: { LinkedIn: 'linkedin.com/in/ada', Budget: '5k' }
    });
    // Single-word names are accepted
    expect(docs[1]).toMatchObject({ first_name: 'Cher', last_name: '' });
  });

  it('reports every missing compulsory field at once', async () => {
    const response = await upload('/contacts/bulk-import', 'name,email,phone,city\n,,,Lagos\n');
    expect(response.body.data.errors).toEqual(['Row 1: name, email, phone are required']);
    expect(Contact.insertMany).not.toHaveBeenCalled();
  });

  it('links an existing company by name and keeps an unmatched name in custom fields', async () => {
    (Company.find as jest.Mock).mockReturnValue(query([{ _id: COMPANY_ID, name: 'Acme Inc' }]));

    await upload(
      '/contacts/bulk-import',
      'first_name,last_name,email,phone,company\nAda,L,a@x.io,5550100,acme inc\nBob,B,b@x.io,5550101,Globex\n'
    );

    const [docs] = (Contact.insertMany as jest.Mock).mock.calls[0];
    expect(docs[0].company_id).toBe(COMPANY_ID);
    expect(docs[0].custom_fields).toEqual({});
    expect(docs[1].company_id).toBeUndefined();
    expect(docs[1].custom_fields).toEqual({ company: 'Globex' });
  });

  it('skips rows that duplicate an existing contact or an earlier row', async () => {
    (Contact.find as jest.Mock).mockReturnValue(query([{ email: 'taken@x.io', phone: '5550199' }]));

    const response = await upload(
      '/contacts/bulk-import',
      [
        'name,email,phone',
        'Ada,TAKEN@x.io,5550100',
        'Bob,bob@x.io,5550199',
        'Cy,cy@x.io,5550102',
        'Cy Again,CY@x.io,5550103',
        'Di,di@x.io,5550102'
      ].join('\n')
    );

    expect(response.body.data).toMatchObject({
      imported: 1,
      failed: 0,
      skipped: 4,
      duplicates: [
        'Row 1: a contact with email taken@x.io already exists',
        'Row 2: a contact with phone 5550199 already exists',
        'Row 4: duplicate of row 3 in this file',
        'Row 5: duplicate of row 3 in this file'
      ]
    });
    const [docs] = (Contact.insertMany as jest.Mock).mock.calls[0];
    expect(docs.map((doc: { email: string }) => doc.email)).toEqual(['cy@x.io']);
  });
});

describe('POST /companies/bulk-import', () => {
  it('requires name, email and phone and stores extra columns as custom fields', async () => {
    const csv = [
      'Company Name,Email,Phone Number,Industry,Employees,Tax ID',
      'Acme,hello@acme.com,555-0100,Manufacturing,250,TX-1',
      'Globex,,555-0101,,,'
    ].join('\n');

    const response = await upload('/companies/bulk-import', csv);

    expect(response.body.data).toMatchObject({
      imported: 1,
      failed: 1,
      custom_columns: ['Employees', 'Tax ID'],
      errors: ['Row 2: email is required']
    });
    const [docs] = (Company.insertMany as jest.Mock).mock.calls[0];
    expect(docs[0]).toMatchObject({
      name: 'Acme',
      email: 'hello@acme.com',
      phone: '555-0100',
      industry: 'Manufacturing',
      custom_fields: { Employees: '250', 'Tax ID': 'TX-1' }
    });
  });
});

describe('POST /deals/bulk-import', () => {
  beforeEach(() => {
    (Pipeline.find as jest.Mock).mockReturnValue(
      query([{ _id: PIPELINE_ID, name: 'Sales', is_default: true }])
    );
    (PipelineStage.find as jest.Mock).mockReturnValue(
      query([
        { _id: LEAD_STAGE_ID, name: 'Lead', pipeline_id: PIPELINE_ID, order: 0, is_won: false, is_lost: false },
        { _id: WON_STAGE_ID, name: 'Closed Won', pipeline_id: PIPELINE_ID, order: 5, is_won: true, is_lost: false }
      ])
    );
  });

  it('requires a CSV file', async () => {
    const response = await request(app).post('/deals/bulk-import');
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ status: false, message: 'CSV file is required' });
  });

  it('maps title, value and stage and stores extra columns as custom fields', async () => {
    const csv = [
      'Deal Name,Amount,Stage,Close Date,Campaign,Priority',
      'Website redesign,"$12,500",closed won,2026-12-01,Spring promo,High',
      'Mobile app,5k,,,,Low',
      ',100,,,,',
      'Bad value,lots,,,,',
      'Unknown stage,100,Negotiation,,,'
    ].join('\n');

    const response = await upload('/deals/bulk-import', csv);

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      imported: 2,
      failed: 3,
      custom_columns: ['Campaign', 'Priority'],
      errors: [
        'Row 3: title is required',
        'Row 4: value is invalid',
        'Row 5: stage "Negotiation" not found in pipeline "Sales"'
      ]
    });

    const [docs] = (Deal.insertMany as jest.Mock).mock.calls[0];
    expect(docs[0]).toMatchObject({
      title: 'Website redesign',
      value: 12500,
      stage_id: WON_STAGE_ID,
      status: 'won',
      source: 'csv_import',
      organization_id: expect.anything(),
      custom_fields: { Campaign: 'Spring promo', Priority: 'High' }
    });
    expect(docs[0].expected_close_date).toEqual(new Date('2026-12-01'));
    // No stage column value: first open stage of the default pipeline
    expect(docs[1]).toMatchObject({ title: 'Mobile app', value: 5000, stage_id: LEAD_STAGE_ID, status: 'open' });
  });

  it('defaults a missing value to 0 and accepts an explicit zero', async () => {
    await upload('/deals/bulk-import', 'title,value\nNo value,\nZero,$0.00\n');
    const [docs] = (Deal.insertMany as jest.Mock).mock.calls[0];
    expect(docs.map((doc: { value: number }) => doc.value)).toEqual([0, 0]);
  });

  it('links an existing contact by email and its company', async () => {
    (Contact.find as jest.Mock).mockReturnValue(
      query([{ _id: CONTACT_ID, email: 'ada@example.com', company_id: COMPANY_ID }])
    );

    await upload('/deals/bulk-import', 'title,contact_email\nRenewal,ADA@example.com\nNew biz,nobody@example.com\n');

    const [docs] = (Deal.insertMany as jest.Mock).mock.calls[0];
    expect(docs[0]).toMatchObject({ contact_id: CONTACT_ID, company_id: COMPANY_ID, custom_fields: {} });
    expect(docs[1].contact_id).toBeUndefined();
    expect(docs[1].custom_fields).toEqual({ contact_email: 'nobody@example.com' });
  });

  it('skips open deals that already exist or repeat within the file, but allows closed ones', async () => {
    (Deal.find as jest.Mock).mockReturnValue(query([{ title: 'Renewal' }]));

    const response = await upload(
      '/deals/bulk-import',
      ['title,stage', 'renewal,', 'Upsell,', 'UPSELL,', 'Renewal,closed won'].join('\n')
    );

    expect(response.body.data).toMatchObject({
      imported: 2,
      skipped: 2,
      duplicates: [
        'Row 1: an open deal named "renewal" already exists for this contact/company',
        'Row 3: duplicate of row 2 in this file'
      ]
    });
    const [docs] = (Deal.insertMany as jest.Mock).mock.calls[0];
    expect(docs.map((doc: { title: string; status: string }) => [doc.title, doc.status])).toEqual([
      ['Upsell', 'open'],
      ['Renewal', 'won']
    ]);
  });

  it('queues email triggers once for every imported deal, and none for failed or skipped rows', async () => {
    (Deal.find as jest.Mock).mockReturnValue(query([{ title: 'Renewal' }]));

    const response = await upload(
      '/deals/bulk-import',
      ['title,value,stage', 'Upsell,100,', 'Renewal,50,', ',10,', 'Bad,lots,', 'Big win,900,closed won'].join('\n')
    );

    expect(response.body.data).toMatchObject({ imported: 2, failed: 2, skipped: 1 });
    expect(queueDealTriggers).toHaveBeenCalledTimes(2);
    expect(queueDealTriggers).toHaveBeenCalledWith({
      organizationId: expect.anything(),
      dealId: 'id-0',
      stageId: LEAD_STAGE_ID,
      isNew: true
    });
    expect(queueDealTriggers).toHaveBeenCalledWith({
      organizationId: expect.anything(),
      dealId: 'id-1',
      stageId: WON_STAGE_ID,
      isNew: true
    });
  });

  it('reports queued and skipped trigger emails in the import response', async () => {
    (queueDealTriggers as jest.Mock)
      .mockResolvedValueOnce({ queued: 0, skipped: ['Deal has no contact email'] })
      .mockResolvedValueOnce({ queued: 0, skipped: ['Deal has no contact email'] })
      .mockResolvedValueOnce({ queued: 1, skipped: [] });

    const response = await upload('/deals/bulk-import', 'title,contact_email\nA,a@x.io\nB,b@x.io\nC,\n');

    expect(response.status).toBe(200);
    expect(response.body.message).toBe('Deals imported successfully');
    expect(response.body.data).toMatchObject({
      imported: 3,
      triggers: {
        queued: 1,
        skipped: 2,
        skipped_reasons: [{ reason: 'Deal has no contact email', count: 2 }],
        summary: '3 deals imported, 1 email queued, 2 emails skipped: Deal has no contact email'
      }
    });
  });

  it('still imports successfully when queueing triggers fails', async () => {
    (queueDealTriggers as jest.Mock).mockRejectedValueOnce(new Error('queue down'));

    const response = await upload('/deals/bulk-import', 'title\nUpsell\n');

    expect(response.status).toBe(200);
    expect(response.body.data.imported).toBe(1);
  });

  it('queues no triggers when no deal is valid', async () => {
    await upload('/deals/bulk-import', 'title,value\n,10\nBad,lots\n');
    expect(queueDealTriggers).not.toHaveBeenCalled();
  });

  it('does not create contacts unless create_contacts is set', async () => {
    const response = await upload('/deals/bulk-import', 'title,email,phone\nNew biz,new@x.io,5550100\n');
    expect(Contact.insertMany).not.toHaveBeenCalled();
    expect(response.body.data.contacts_created).toBeUndefined();
    const [docs] = (Deal.insertMany as jest.Mock).mock.calls[0];
    expect(docs[0].custom_fields).toEqual({ contact_email: 'new@x.io', phone: '5550100' });
  });

  it('creates missing contacts when create_contacts is set, reusing existing and repeated ones', async () => {
    (Contact.find as jest.Mock).mockReturnValue(query([{ _id: CONTACT_ID, email: 'ada@example.com', phone: '5550199' }]));

    const response = await request(app)
      .post('/deals/bulk-import')
      .field('create_contacts', 'true')
      .attach(
        'file',
        Buffer.from(
          [
            'title,contact name,email,phone',
            'Renewal,Ada,ADA@example.com,',
            'By phone,,,5550199',
            'New biz,Bob Smith,bob@x.io,5550100',
            'Upsell,Bob Smith,BOB@x.io,',
            'No name,,cy@x.io,',
            'Bad,,not-an-email,'
          ].join('\n')
        ),
        { filename: 'import.csv', contentType: 'text/csv' }
      );

    expect(response.body.data).toMatchObject({
      imported: 5,
      failed: 1,
      contacts_created: 2,
      errors: ['Row 6: email is invalid']
    });

    const [contacts] = (Contact.insertMany as jest.Mock).mock.calls[0];
    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toMatchObject({ first_name: 'Bob', last_name: 'Smith', email: 'bob@x.io', phone: '5550100' });
    expect(contacts[1]).toMatchObject({ first_name: 'cy', email: 'cy@x.io' });

    const [deals] = (Deal.insertMany as jest.Mock).mock.calls[0];
    expect(deals[0].contact_id).toBe(CONTACT_ID);
    expect(deals[1].contact_id).toBe(CONTACT_ID);
    expect(deals[2].contact_id).toBe(contacts[0]._id);
    expect(deals[3].contact_id).toBe(contacts[0]._id);
    expect(deals[4].contact_id).toBe(contacts[1]._id);
  });

  it('rejects an unknown status', async () => {
    const response = await upload('/deals/bulk-import', 'title,status\nX,pending\n');
    expect(response.body.data.errors).toEqual(['Row 1: status must be one of open, won, lost']);
  });
});

