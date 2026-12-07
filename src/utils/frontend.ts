import config from '../config';

export const getFrontendUrl = (override?: string): string => {
  const url = override || config.FRONTEND_URL || config.ORIGIN || 'http://localhost:3000';
  return url.replace(/\/$/, '');
};

/**
 * Where a new lead opens in the CRM dashboard: the deal on the pipeline board when
 * the lead came with one, otherwise the contact on the contacts page. Relative, so it
 * works as an in-app notification link; prefix getFrontendUrl() for emails.
 * IDs are only ever the lead's own, so the link can't point into another organization.
 */
export const newLeadPath = (lead: { contactId: unknown; dealId?: unknown }): string =>
  lead.dealId
    ? `/pipeline?deal=${encodeURIComponent(String(lead.dealId))}`
    : `/contacts?contact=${encodeURIComponent(String(lead.contactId))}`;
