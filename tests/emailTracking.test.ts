import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

/** In-memory stand-in for BroadcastRecipient: enough of findOneAndUpdate/updateOne for the tracking code */
type Row = Record<string, any>;
const rows = new Map<string, Row>();
const matches = (row: Row, filter: Row) =>
  Object.entries(filter).every(([key, value]) => (value === null ? row[key] == null : String(row[key]) === String(value)));
const applyUpdate = (row: Row, update: Row) => {
  Object.assign(row, update.$set ?? {});
  for (const [key, by] of Object.entries(update.$inc ?? {})) row[key] = (row[key] ?? 0) + (by as number);
};
const recipientModel = {
  findOneAndUpdate: jest.fn((filter: Row, update: Row) => {
    const row = rows.get(String(filter._id));
    const before = row && matches(row, filter) ? { ...row } : null;
    if (before) applyUpdate(row as Row, update);
    return { select: () => ({ lean: () => Promise.resolve(before) }) };
  }),
  updateOne: jest.fn((filter: Row, update: Row) => {
    const row = rows.get(String(filter._id));
    if (row && matches(row, filter)) applyUpdate(row, update);
    return Promise.resolve({});
  })
};
const broadcastStats: Record<string, number> = {};
const broadcastModel = {
  updateOne: jest.fn((_filter: Row, update: Row) => {
    for (const [key, by] of Object.entries(update.$inc ?? {})) broadcastStats[key] = (broadcastStats[key] ?? 0) + (by as number);
    return Promise.resolve({});
  })
};

jest.mock('../src/models/BroadcastRecipient', () => ({ BroadcastRecipient: recipientModel }));
jest.mock('../src/models/Broadcast', () => ({ Broadcast: broadcastModel }));
jest.mock('../src/models/Contact', () => ({ Contact: {} }));
jest.mock('../src/models/TriggerRun', () => ({ TriggerRun: {} }));
jest.mock('../src/config', () => ({ __esModule: true, default: { JWT_SECRET: 'test', BACKEND_URL: 'https://api.test/' } }));
jest.mock('../src/config/logger', () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() } }));

import publicEmailRoutes from '../src/routes/publicEmailRoutes';
import {
  addBroadcastTracking,
  createTrackingToken,
  signLink,
  verifyLinkSignature,
  verifyTrackingToken
} from '../src/utils/emailTracking';
import { toEnsendTemplate } from '../src/utils/ensendMailer';
import { broadcastStats as computeStats } from '../src/controllers/broadcastController';

const app = express();
app.use('/api/v1/public/email', publicEmailRoutes);

const recipientId = new mongoose.Types.ObjectId().toString();
const broadcastId = new mongoose.Types.ObjectId();
const token = createTrackingToken(recipientId);

beforeEach(() => {
  jest.clearAllMocks();
  rows.clear();
  rows.set(recipientId, { _id: recipientId, broadcast_id: broadcastId, opened_at: null, clicked_at: null });
  for (const key of Object.keys(broadcastStats)) delete broadcastStats[key];
});

describe('tracking tokens and link signatures', () => {
  it('round-trips a token and rejects a forged one', () => {
    expect(verifyTrackingToken(token)).toBe(recipientId);
    const otherId = new mongoose.Types.ObjectId().toString();
    expect(verifyTrackingToken(`${otherId}.${token.split('.')[1]}`)).toBeNull();
    expect(verifyTrackingToken('garbage')).toBeNull();
  });

  it('only accepts the signature made for that exact link', () => {
    expect(verifyLinkSignature('https://acme.com/a', signLink('https://acme.com/a'))).toBe(true);
    expect(verifyLinkSignature('https://evil.com', signLink('https://acme.com/a'))).toBe(false);
  });
});

describe('addBroadcastTracking', () => {
  const html =
    '<html><body>' +
    '<a href="https://acme.com/offer?a=1&amp;b=2">Offer</a>' +
    '<a href="mailto:hi@acme.com">Mail</a>' +
    '<a href="{{unsubscribe_url}}">Unsubscribe</a>' +
    "<a class='x' href='http://acme.com/{{contact.email}}'>Personal</a>" +
    '</body></html>';
  const tracked = addBroadcastTracking(html, 'https://api.test/');

  it('wraps plain web links with a signed redirect', () => {
    const original = 'https://acme.com/offer?a=1&b=2';
    expect(tracked).toContain(
      `href="https://api.test/api/v1/public/email/c/{{tracking.token}}?u=${encodeURIComponent(original)}&amp;s=${signLink(original)}"`
    );
  });

  it('leaves mailto, the unsubscribe link and personalised links alone', () => {
    expect(tracked).toContain('href="mailto:hi@acme.com"');
    expect(tracked).toContain('href="{{unsubscribe_url}}"');
    expect(tracked).toContain("href='http://acme.com/{{contact.email}}'");
  });

  it('adds the tracking image just before </body>', () => {
    expect(tracked).toMatch(/<img src="https:\/\/api\.test\/api\/v1\/public\/email\/o\/\{\{tracking\.token\}\}\.gif"[^>]*\/><\/body>/);
  });

  it('becomes a per-recipient Ensend variable', () => {
    const template = toEnsendTemplate('Hi', tracked);
    expect(template.html).toContain('/o/{{tracking_token}}.gif');
    expect(template.variablesFor({ 'tracking.token': token }).tracking_token).toBe(token);
  });
});

describe('GET /public/email/o/:token', () => {
  it('returns a GIF and counts each person once, however many times they open', async () => {
    for (let i = 0; i < 3; i++) {
      const response = await request(app).get(`/api/v1/public/email/o/${token}.gif`);
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toBe('image/gif');
      expect(response.headers['cache-control']).toContain('no-store');
    }
    expect(rows.get(recipientId)).toMatchObject({ opened_at: expect.any(Date), open_count: 3 });
    expect(broadcastStats).toEqual({ 'stats.opened': 1 });
  });

  it('still returns the image for a forged token, without recording anything', async () => {
    const response = await request(app).get('/api/v1/public/email/o/507f1f77bcf86cd799439011.forged.gif');
    expect(response.status).toBe(200);
    expect(recipientModel.findOneAndUpdate).not.toHaveBeenCalled();
  });
});

describe('GET /public/email/c/:token', () => {
  const url = 'https://acme.com/offer?a=1&b=2';
  const clickPath = (link: string, signature: string) =>
    `/api/v1/public/email/c/${token}?u=${encodeURIComponent(link)}&s=${signature}`;

  it('records the click, counts it as an open, and redirects to the real link', async () => {
    const response = await request(app).get(clickPath(url, signLink(url)));
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(url);
    expect(rows.get(recipientId)).toMatchObject({ clicked_at: expect.any(Date), click_count: 1, opened_at: expect.any(Date) });
    expect(broadcastStats).toEqual({ 'stats.clicked': 1, 'stats.opened': 1 });
  });

  it('does not double-count an open that was already recorded', async () => {
    await request(app).get(`/api/v1/public/email/o/${token}.gif`);
    await request(app).get(clickPath(url, signLink(url)));
    await request(app).get(clickPath(url, signLink(url)));
    expect(broadcastStats).toEqual({ 'stats.opened': 1, 'stats.clicked': 1 });
    expect(rows.get(recipientId)?.click_count).toBe(2);
  });

  it('refuses to redirect to a link that was not signed (no open redirect)', async () => {
    const response = await request(app).get(clickPath('https://evil.com', signLink(url)));
    expect(response.status).toBe(400);
    expect(recipientModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('still sends the reader on when the token is bad', async () => {
    const response = await request(app).get(
      `/api/v1/public/email/c/bad-token?u=${encodeURIComponent(url)}&s=${signLink(url)}`
    );
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(url);
  });
});

describe('broadcast stats rates', () => {
  it('computes rates out of delivered emails, as percentages', () => {
    expect(computeStats({ total: 210, sent: 200, bounced: 0, opened: 85, clicked: 17 })).toMatchObject({
      delivered: 200,
      open_rate: 42.5,
      click_rate: 8.5,
      click_to_open_rate: 20
    });
  });

  it('leaves bounced emails out of the rates', () => {
    expect(computeStats({ sent: 100, bounced: 20, opened: 40 })).toMatchObject({ delivered: 80, open_rate: 50 });
  });

  it('returns zeros, not NaN, for an unsent or old broadcast', () => {
    expect(computeStats({ total: 0, sent: 0 })).toMatchObject({
      opened: 0,
      clicked: 0,
      open_rate: 0,
      click_rate: 0,
      click_to_open_rate: 0
    });
  });
});
