jest.mock('../src/config', () => ({ __esModule: true, default: { PORT: 3000 } }));

import { swaggerSpec } from '../src/config/swagger';

const spec = swaggerSpec as {
  tags: Array<{ name: string; description?: string }>;
  paths: Record<string, Record<string, { tags?: string[] }>>;
};

const operationsTagged = (tag: string): string[] =>
  Object.entries(spec.paths).flatMap(([path, operations]) =>
    Object.entries(operations)
      .filter(([, operation]) => operation?.tags?.includes(tag))
      .map(([method]) => `${method.toUpperCase()} ${path}`)
  );

describe('Swagger docs', () => {
  it('shows every automation endpoint under one "Automations" section', () => {
    expect(operationsTagged('Automations').sort()).toEqual(
      [
        'GET /email-triggers',
        'POST /email-triggers',
        'GET /email-triggers/events',
        'GET /email-triggers/runs',
        'GET /email-triggers/{id}',
        'PATCH /email-triggers/{id}',
        'DELETE /email-triggers/{id}',
        'GET /email-triggers/{id}/runs'
      ].sort()
    );
    expect(operationsTagged('Email Triggers')).toEqual([]);
    expect(spec.tags.find((tag) => tag.name === 'Automations')?.description).toMatch(/live under `\/email-triggers`/);
  });

  it('lists sections in app order, with the email features together', () => {
    const names = spec.tags.map((tag) => tag.name);
    expect(names.slice(0, 3)).toEqual(['Auth', 'Users', 'Organization']);
    const automations = names.indexOf('Automations');
    expect(names.slice(automations, automations + 3)).toEqual(['Automations', 'Email Templates', 'Broadcasts']);
    expect(names.slice(-2)).toEqual(['Public', 'Webhooks']);
  });

  it('gives every section that has endpoints a place in the list', () => {
    const used = new Set(
      Object.values(spec.paths).flatMap((operations) => Object.values(operations).flatMap((operation) => operation?.tags ?? []))
    );
    const listed = new Set(spec.tags.map((tag) => tag.name));
    expect([...used].filter((tag) => !listed.has(tag))).toEqual([]);
  });

  it('loads the user management docs (no YAML errors)', () => {
    expect(spec.paths['/users/{id}']).toHaveProperty('patch');
    expect(spec.paths['/users/{id}']).toHaveProperty('delete');
  });

  it('no longer documents the removed Sender.net webhook', () => {
    expect(Object.keys(spec.paths).filter((path) => path.includes('sender'))).toEqual([]);
  });
});
