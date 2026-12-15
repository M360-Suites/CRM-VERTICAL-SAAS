import { Response } from 'express';
import mongoose from 'mongoose';
import { Deal, IDeal, DealStatus } from '../models/Deal';
import { Company } from '../models/Company';
import { Contact } from '../models/Contact';
import { Activity } from '../models/Activity';
import { Pipeline, PipelineStage } from '../models/Pipeline';
import { AuthRequest, PaginatedResponse } from '../types';
import { canViewDeal, dealScope, requireOrganization } from '../utils/tenant';
import { MAX_IMPORT_ROWS, isValidEmail, isValidPhone, nameKey, parseImportCsv } from '../utils/csvImport';
import { parseLeadValue } from '../utils/leadValue';
import { emitDealStageChanged } from '../services/socketService';
import { queueDealTriggers } from '../services/triggerService';
import { assignDealOwner } from '../services/dealAssignmentService';
import { resolveDealContact } from '../services/dealContactService';
import { handleError } from '../utils/errorHandler';
import { dealKey, emailKey, findDuplicateDeal, isTruthyFlag, loadExistingDealKeys, phoneKey } from '../utils/duplicates';
import type { DuplicateDeal } from '../utils/duplicates';

/** 409 body pointing the client at the open deal that already exists */
const duplicateDealResponse = (res: Response, duplicate: DuplicateDeal): void => {
  res.status(409).json({
    status: false,
    code: 'DUPLICATE_DEAL',
    message: `An open deal named "${duplicate.title}" already exists for this contact/company`,
    data: { duplicate }
  });
};

interface DealQuery {
  page?: number;
  limit?: number;
  search?: string;
  company_id?: string;
  owner_id?: string;
  stage_id?: string;
  status?: DealStatus;
}

const canUpdateDeal = (req: AuthRequest, deal: { owner_id?: unknown }): boolean => {
  if (!req.user) return false;
  if (req.user.role === 'admin' || req.user.role === 'sales_manager') return true;
  return req.user.role === 'sales_rep' && deal.owner_id?.toString() === req.user.id;
};

const validateOptionalObjectId = (value: string | undefined, label: string): string | undefined => {
  if (!value) return undefined;
  return mongoose.Types.ObjectId.isValid(value) ? undefined : `Invalid ${label}`;
};

export const listDeals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      page = 1,
      limit = 20,
      search,
      company_id,
      owner_id,
      stage_id,
      status
    } = req.query as DealQuery;

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const query: Record<string, unknown> = { organization_id: organizationId };

    if (search) {
      query.$or = [
        { title: { $regex: search, $options: 'i' } },
        { source: { $regex: search, $options: 'i' } },
        { industry: { $regex: search, $options: 'i' } }
      ];
    }

    if (company_id) query.company_id = new mongoose.Types.ObjectId(company_id);
    if (owner_id === 'unassigned') query.owner_id = null;
    else if (owner_id) query.owner_id = new mongoose.Types.ObjectId(owner_id);
    if (stage_id) query.stage_id = new mongoose.Types.ObjectId(stage_id);
    if (status) query.status = status;
    // Applied last so a sales rep's owner_id filter can't widen their view
    Object.assign(query, dealScope(req));

    const skip = (page - 1) * limit;

    const [deals, total] = await Promise.all([
      Deal.find(query)
        .populate('stage_id', 'name order is_won is_lost')
        .populate('company_id', 'name industry website')
        .populate('contact_id', 'first_name last_name email')
        .populate('owner_id', 'email display_name')
        .sort({ created_at: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Deal.countDocuments(query)
    ]);

    const response: PaginatedResponse<IDeal> = {
      status: true,
      message: 'Deals retrieved successfully',
      data: {
        data: deals,
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit)
      }
    };

    res.json(response);
  } catch (error) {
    handleError(res, error, 'Failed to fetch deals');
  }
};

export const getAllDeals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const deals = await Deal.find({ organization_id: organizationId, ...dealScope(req) })
      .populate('stage_id', 'name order is_won is_lost')
      .populate('company_id', 'name industry website')
      .populate('contact_id', 'first_name last_name email')
      .populate('owner_id', 'email display_name')
      .sort({ created_at: -1 })
      .lean();

    res.json({
      status: true,
      message: 'All deals retrieved successfully',
      data: deals
    });
  } catch (error) {
    handleError(res, error, 'Failed to fetch all deals');
  }
};

export const getDealById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const deal = await Deal.findOne({ _id: id, organization_id: organizationId, ...dealScope(req) })
      .populate('stage_id', 'name order is_won is_lost')
      .populate('company_id', 'name industry website')
      .populate('contact_id', 'first_name last_name email phone')
      .populate('owner_id', 'email display_name')
      .lean();

    if (!deal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    res.json({ status: true, message: 'Deal retrieved successfully', data: deal });
  } catch (error) {
    handleError(res, error, 'Failed to fetch deal');
  }
};

interface CreateDealBody {
  title: string;
  value?: number;
  currency?: string;
  expected_close_date?: string;
  stage_id?: string;
  source?: string;
  industry?: string;
  company_id?: string;
  contact_id?: string;
  /** New or existing person (matched by email/phone) to link when contact_id is not sent */
  contact?: unknown;
  /** Skip the duplicate check */
  allow_duplicate?: boolean;
}

/** First stage of the org's default pipeline — where a deal lands when no stage is given */
const findDefaultFirstStage = async (organizationId: mongoose.Types.ObjectId) => {
  const pipeline = await Pipeline.findOne({ organization_id: organizationId, is_default: true }).select('_id').lean();
  if (!pipeline) return null;
  return PipelineStage.findOne({ pipeline_id: pipeline._id, organization_id: organizationId })
    .sort({ order: 1 })
    .select('_id is_won is_lost')
    .lean();
};

export const createDeal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const {
      title,
      value,
      currency,
      expected_close_date,
      stage_id,
      source,
      industry,
      company_id,
      contact_id,
      contact: inlineContact,
      allow_duplicate
    } = req.body as CreateDealBody;

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const invalidReference =
      validateOptionalObjectId(stage_id, 'stage ID') ||
      validateOptionalObjectId(company_id, 'company ID') ||
      validateOptionalObjectId(contact_id, 'contact ID');

    if (invalidReference) {
      res.status(400).json({
        status: false,
        message: invalidReference
      });
      return;
    }

    const [stage, companyExists, contact] = await Promise.all([
      stage_id
        ? PipelineStage.findOne({ _id: stage_id, organization_id: organizationId }).select('is_won is_lost').lean()
        : findDefaultFirstStage(organizationId),
      company_id ? Company.exists({ _id: company_id, organization_id: organizationId }) : Promise.resolve(true),
      contact_id
        ? Contact.findOne({ _id: contact_id, organization_id: organizationId }).select('company_id').lean()
        : Promise.resolve(null)
    ]);

    if (stage_id && !stage) {
      res.status(404).json({
        status: false,
        message: 'Stage not found'
      });
      return;
    }

    if (!companyExists) {
      res.status(404).json({
        status: false,
        message: 'Company not found'
      });
      return;
    }

    if (contact_id && !contact) {
      res.status(404).json({
        status: false,
        message: 'Contact not found'
      });
      return;
    }

    // No contact_id → an inline `contact` can create (or reuse, by email/phone) the person
    let linkedContact: { _id: mongoose.Types.ObjectId; company_id?: mongoose.Types.ObjectId | null } | null =
      contact ? { _id: contact._id as mongoose.Types.ObjectId, company_id: contact.company_id } : null;
    if (!contact_id && inlineContact !== undefined) {
      const contactResult = await resolveDealContact(organizationId, {
        contact: inlineContact,
        owner_id: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : undefined,
        company_id
      });
      if (!contactResult.ok) {
        res.status(contactResult.status).json({ status: false, message: contactResult.message });
        return;
      }
      linkedContact = contactResult.contact;
    }
    const linkedContactId = linkedContact ? String(linkedContact._id) : undefined;

    // A deal attached only to a contact still belongs to that contact's company
    const resolvedCompanyId = company_id || (linkedContact?.company_id ? String(linkedContact.company_id) : undefined);

    if (!isTruthyFlag(allow_duplicate)) {
      const duplicate = await findDuplicateDeal(organizationId, { title, contact_id: linkedContactId, company_id });
      if (duplicate) return duplicateDealResponse(res, duplicate);
    }

    const deal = new Deal({
      title,
      value,
      currency,
      expected_close_date: expected_close_date ? new Date(expected_close_date) : undefined,
      // No stage_id → first stage of the default pipeline, so it shows on the board
      // and "deal entered stage" automations can match it
      stage_id: stage?._id,
      stage_changed_at: stage ? new Date() : undefined,
      // Creating a deal straight into a Won/Lost stage must close it, or it
      // never counts toward won revenue
      status: stage?.is_won ? 'won' : stage?.is_lost ? 'lost' : 'open',
      source,
      industry,
      company_id: resolvedCompanyId ? new mongoose.Types.ObjectId(resolvedCompanyId) : undefined,
      contact_id: linkedContactId ? new mongoose.Types.ObjectId(linkedContactId) : undefined,
      owner_id: req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : undefined,
      organization_id: organizationId
    });

    await deal.save();
    // Awaited so the response can say which automation emails were queued or skipped (and why)
    const automations = await queueDealTriggers({ organizationId, dealId: deal._id, stageId: stage?._id, isNew: true });

    const populatedDeal = await Deal.findOne({ _id: deal._id, organization_id: organizationId })
      .populate('stage_id', 'name order is_won is_lost')
      .populate('company_id', 'name industry website email phone')
      .populate('contact_id', 'first_name last_name email phone role_title')
      .populate('owner_id', 'email display_name');

    if (req.user?.id) {
      await Activity.create({
        type: 'deal_created',
        content: `Deal "${title}" created`,
        deal_id: deal._id,
        user_id: new mongoose.Types.ObjectId(req.user.id),
        organization_id: organizationId
      });
    }

    res.status(201).json({ status: true, message: 'Deal created successfully', data: populatedDeal, automations });
  } catch (error) {
    handleError(res, error, 'Failed to create deal');
  }
};

interface UpdateDealBody {
  title?: string;
  value?: number;
  currency?: string;
  status?: DealStatus;
  expected_close_date?: string;
  stage_id?: string;
  source?: string;
  industry?: string;
  company_id?: string | null;
  contact_id?: string | null;
  allow_duplicate?: boolean;
}

export const updateDeal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };
    const updateData = req.body as UpdateDealBody;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    const { allow_duplicate, ...fields } = updateData;
    const updateObj: Record<string, unknown> = { ...fields };
    // Ownership changes go through PATCH /deals/:id/assign; tenancy never changes
    delete updateObj.owner_id;
    delete updateObj.organization_id;

    if ('value' in updateData && (updateData.value === null || updateData.value === undefined)) {
      updateObj.value = 0;
    }

    if (updateData.expected_close_date) {
      updateObj.expected_close_date = new Date(updateData.expected_close_date);
    }

    if (updateData.stage_id) {
      updateObj.stage_id = new mongoose.Types.ObjectId(updateData.stage_id);
    } else if (updateData.stage_id === null) {
      updateObj.stage_id = null;
    }

    if (updateData.company_id) {
      updateObj.company_id = new mongoose.Types.ObjectId(updateData.company_id);
    } else if (updateData.company_id === null) {
      updateObj.company_id = null;
    }

    if (updateData.contact_id) {
      updateObj.contact_id = new mongoose.Types.ObjectId(updateData.contact_id);
    } else if (updateData.contact_id === null) {
      updateObj.contact_id = null;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const existingDeal = await Deal.findOne({ _id: id, organization_id: organizationId })
      .select('owner_id stage_id title status contact_id company_id')
      .lean();
    if (!existingDeal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    if (!canUpdateDeal(req, existingDeal)) {
      res.status(403).json({
        status: false,
        message: "You don't have permission to update this deal"
      });
      return;
    }

    // Renaming or re-linking an open deal must not collide with another open deal
    const identityChanged = 'title' in fields || 'contact_id' in fields || 'company_id' in fields;
    const staysOpen = (fields.status ?? existingDeal.status) === 'open';
    if (identityChanged && staysOpen && !isTruthyFlag(allow_duplicate)) {
      const duplicate = await findDuplicateDeal(
        organizationId,
        {
          title: 'title' in fields ? fields.title : existingDeal.title,
          contact_id: 'contact_id' in fields ? fields.contact_id : existingDeal.contact_id,
          company_id: 'company_id' in fields ? fields.company_id : existingDeal.company_id
        },
        id
      );
      if (duplicate) return duplicateDealResponse(res, duplicate);
    }

    // Linking a contact to a deal with no company attaches the contact's company,
    // so the deal shows up in that company's deals and revenue
    const companyAfterUpdate = 'company_id' in fields ? fields.company_id : existingDeal.company_id;
    if (updateData.contact_id && !companyAfterUpdate) {
      const linkedContact = await Contact.findOne({ _id: updateData.contact_id, organization_id: organizationId })
        .select('company_id')
        .lean();
      if (linkedContact?.company_id) updateObj.company_id = linkedContact.company_id;
    }

    let stageChangeInfo: { stage_id: string; stage_name: string } | null = null;

    if (updateData.stage_id) {
      const targetStage = await PipelineStage.findOne({ _id: updateData.stage_id, organization_id: organizationId }).select('name is_won is_lost').lean();
      if (!targetStage) {
        res.status(404).json({
          status: false,
          message: 'Stage not found'
        });
        return;
      }

      if (existingDeal.stage_id) {
        const currentStage = await PipelineStage.findById(existingDeal.stage_id).select('is_lost').lean();
        if (currentStage?.is_lost) {
          res.status(400).json({ message: 'Cannot move a deal from a Lost stage' });
          return;
        }
      }

      updateObj.stage_changed_at = new Date();
      updateObj.stage_id = new mongoose.Types.ObjectId(updateData.stage_id);
      updateObj.status = targetStage.is_won ? 'won' : targetStage.is_lost ? 'lost' : 'open';
      stageChangeInfo = { stage_id: updateData.stage_id, stage_name: targetStage.name };
    }

    const deal = await Deal.findOneAndUpdate(
      { _id: id, organization_id: organizationId },
      { $set: updateObj },
      { new: true, runValidators: true }
    )
      .populate('stage_id', 'name order is_won is_lost')
      .populate('company_id', 'name industry website')
      .populate('contact_id', 'first_name last_name')
      .populate('owner_id', 'email display_name');

    if (!deal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    if (req.user?.id && updateData.status) {
      await Activity.create({
        type: `deal_${updateData.status}`,
        content: `Deal status changed to ${updateData.status}`,
        deal_id: deal._id,
        user_id: new mongoose.Types.ObjectId(req.user.id),
        organization_id: organizationId
      });
    }

    if (req.user?.id && stageChangeInfo) {
      await Activity.create({
        type: 'stage_change',
        content: `Moved to ${stageChangeInfo.stage_name}`,
        deal_id: deal._id,
        user_id: new mongoose.Types.ObjectId(req.user.id),
        organization_id: organizationId,
        metadata: {
          stage_id: stageChangeInfo.stage_id,
          stage_name: stageChangeInfo.stage_name,
          stage_changed_at: updateObj.stage_changed_at
        }
      });

      emitDealStageChanged(organizationId.toString(), {
        deal_id: id,
        stage_id: stageChangeInfo.stage_id,
        title: deal.title,
        userId: req.user.id
      }, deal.owner_id);
    }

    if (stageChangeInfo) {
      void queueDealTriggers({ organizationId, dealId: deal._id, stageId: stageChangeInfo.stage_id });
    }

    res.json({ status: true, message: 'Deal updated successfully', data: deal });
  } catch (error) {
    handleError(res, error, 'Failed to update deal');
  }
};

export const deleteDeal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const deal = await Deal.findOneAndDelete({ _id: id, organization_id: organizationId });

    if (!deal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    res.json({ status: true, message: 'Deal deleted successfully' });
  } catch (error) {
    handleError(res, error, 'Failed to delete deal');
  }
};

export const getDealActivities = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    if (!(await canViewDeal(req, organizationId, id))) {
      res.status(404).json({ status: false, message: 'Deal not found' });
      return;
    }

    const activities = await Activity.find({ deal_id: id, organization_id: organizationId })
      .populate('user_id', 'email display_name')
      .sort({ created_at: -1 })
      .limit(50)
      .lean();

    res.json({ status: true, message: 'Deal activities retrieved successfully', data: activities });
  } catch (error) {
    handleError(res, error, 'Failed to fetch activities');
  }
};

export const getDealTasks = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    const { Task } = await import('../models/Task');
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    if (!(await canViewDeal(req, organizationId, id))) {
      res.status(404).json({ status: false, message: 'Deal not found' });
      return;
    }

    const tasks = await Task.find({ deal_id: id, organization_id: organizationId })
      .populate('owner_id', 'email display_name')
      .populate('assignees', 'email display_name')
      .populate('contact_id', 'first_name last_name')
      .sort({ due_at: 1 })
      .lean();

    res.json({ status: true, message: 'Deal tasks retrieved successfully', data: tasks });
  } catch (error) {
    handleError(res, error, 'Failed to fetch tasks');
  }
};

export const getDealStats = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const deal = await Deal.findOne({ _id: id, organization_id: organizationId, ...dealScope(req) }).lean();
    if (!deal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    const { Task } = await import('../models/Task');
    const [taskCount, openTasks, activityCount] = await Promise.all([
      Task.countDocuments({ deal_id: id, organization_id: organizationId }),
      Task.countDocuments({ deal_id: id, organization_id: organizationId, status: { $ne: 'completed' } }),
      Activity.countDocuments({ deal_id: id, organization_id: organizationId })
    ]);

    res.json({
      status: true,
      message: 'Deal stats retrieved successfully',
      data: {
        value: deal.value ?? 0,
        currency: deal.currency || 'USD',
        status: deal.status,
        task_count: taskCount,
        open_tasks: openTasks,
        activity_count: activityCount
      }
    });
  } catch (error) {
    handleError(res, error, 'Failed to fetch deal stats');
  }
};

export const updateDealStage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };
    const { stage_id, stageId } = req.body as { stage_id?: string; stageId?: string };
    const targetStageId = stage_id || stageId;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid deal ID'
      });
      return;
    }

    if (!targetStageId || !mongoose.Types.ObjectId.isValid(targetStageId)) {
      res.status(400).json({
        status: false,
        message: 'Invalid stage ID'
      });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const [existingDeal, targetStage] = await Promise.all([
      Deal.findOne({ _id: id, organization_id: organizationId }).select('owner_id stage_id').lean(),
      PipelineStage.findOne({ _id: targetStageId, organization_id: organizationId }).select('name is_won is_lost').lean()
    ]);

    if (!existingDeal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    if (!canUpdateDeal(req, existingDeal)) {
      res.status(403).json({
        status: false,
        message: "You don't have permission to update this deal"
      });
      return;
    }

    if (!targetStage) {
      res.status(404).json({
        status: false,
        message: 'Stage not found'
      });
      return;
    }

    if (existingDeal.stage_id) {
      const currentStage = await PipelineStage.findById(existingDeal.stage_id).select('is_lost').lean();
      if (currentStage?.is_lost) {
        res.status(400).json({ message: 'Cannot move a deal from a Lost stage' });
        return;
      }
    }

    const stageChangedAt = new Date();
    const status = targetStage.is_won ? 'won' : targetStage.is_lost ? 'lost' : 'open';
    const targetObjId = new mongoose.Types.ObjectId(targetStageId);

    if (req.user?.id) {
      await Activity.create({
        type: 'stage_change',
        content: `Moved to ${targetStage.name}`,
        deal_id: existingDeal._id,
        user_id: new mongoose.Types.ObjectId(req.user.id),
        organization_id: organizationId,
        metadata: {
          stage_id: targetStageId,
          stage_name: targetStage.name,
          stage_changed_at: stageChangedAt,
          status
        }
      });
    }

    const deal = await Deal.findOneAndUpdate(
      { _id: id, organization_id: organizationId },
      {
        $set: {
          stage_id: targetObjId,
          stage_changed_at: stageChangedAt,
          status
        }
      },
      { new: true }
    )
      .populate('stage_id', 'name order is_won is_lost')
      .populate('company_id', 'name industry website email phone')
      .populate('contact_id', 'first_name last_name email phone role_title')
      .populate('owner_id', 'email display_name');

    if (!deal) {
      res.status(404).json({
        status: false,
        message: 'Deal not found'
      });
      return;
    }

    if (req.user?.id) {
      emitDealStageChanged(organizationId.toString(), {
        deal_id: id,
        stage_id: targetStageId,
        title: deal.title,
        userId: req.user.id
      }, deal.owner_id);
    }

    void queueDealTriggers({ organizationId, dealId: deal._id, stageId: targetStageId });

    res.json({ status: true, message: 'Deal stage updated successfully', data: deal });
  } catch (error) {
    handleError(res, error, 'Failed to update deal stage');
  }
};

interface BulkUpdateStageBody {
  deal_ids: string[];
  stage_id: string;
}

export const bulkUpdateStage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { deal_ids, stage_id } = req.body as BulkUpdateStageBody;

    if (!Array.isArray(deal_ids) || deal_ids.length === 0) {
      res.status(400).json({
        status: false,
        message: 'deal_ids array is required'
      });
      return;
    }

    if (!mongoose.Types.ObjectId.isValid(stage_id)) {
      res.status(400).json({
        status: false,
        message: 'Invalid stage ID'
      });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const targetStage = await PipelineStage.findOne({ _id: stage_id, organization_id: organizationId }).select('name is_won is_lost').lean();
    if (!targetStage) {
      res.status(404).json({
        status: false,
        message: 'Stage not found'
      });
      return;
    }

    const validObjectIds: mongoose.Types.ObjectId[] = [];
    const invalidIds: string[] = [];

    for (const id of deal_ids) {
      if (mongoose.Types.ObjectId.isValid(id)) {
        validObjectIds.push(new mongoose.Types.ObjectId(id));
      } else {
        invalidIds.push(id);
      }
    }

    if (validObjectIds.length === 0) {
      res.status(400).json({
        status: false,
        message: 'No valid deal IDs provided'
      });
      return;
    }

    const stageChangedAt = new Date();
    const status = targetStage.is_won ? 'won' : targetStage.is_lost ? 'lost' : 'open';

    // Only deals actually changing stage should fire stage triggers
    const movingDeals = await Deal.find({
      _id: { $in: validObjectIds },
      organization_id: organizationId,
      stage_id: { $ne: new mongoose.Types.ObjectId(stage_id) }
    }).select('_id owner_id').lean();

    const result = await Deal.updateMany(
      { _id: { $in: validObjectIds }, organization_id: organizationId },
      { $set: { stage_id: new mongoose.Types.ObjectId(stage_id), stage_changed_at: stageChangedAt, status } }
    );

    if (req.user?.id) {
      await Activity.create({
        type: 'stage_change',
        content: `Bulk moved ${result.modifiedCount} deal(s) to ${targetStage.name}`,
        user_id: new mongoose.Types.ObjectId(req.user.id),
        organization_id: organizationId,
        metadata: {
          stage_id,
          stage_name: targetStage.name,
          deal_ids: validObjectIds.map(id => id.toString()),
          count: result.modifiedCount,
          stage_changed_at: stageChangedAt,
          status
        }
      });
    }

    if (req.user?.id) {
      emitDealStageChanged(organizationId.toString(), {
        deal_id: validObjectIds[0].toString(),
        stage_id,
        title: `bulk-${result.modifiedCount}`,
        userId: req.user.id
      }, movingDeals.map((movingDeal) => movingDeal.owner_id));
    }

    for (const moved of movingDeals) {
      void queueDealTriggers({ organizationId, dealId: moved._id, stageId: stage_id });
    }

    res.json({
      status: true,
      message: invalidIds.length > 0
        ? `Deals stage updated. ${invalidIds.length} invalid ID(s) skipped.`
        : 'Deals stage updated successfully',
      data: { modified: result.modifiedCount, skipped_invalid: invalidIds.length > 0 ? invalidIds : undefined }
    });
  } catch (error) {
    handleError(res, error, 'Failed to update deals');
  }
};

/**
 * Assign a deal to one person, or unassign it with owner_id: null.
 * Route is restricted to admins and sales managers.
 */
export const assignDeal = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params as { id: string };
    if (!mongoose.Types.ObjectId.isValid(id)) {
      res.status(400).json({ status: false, message: 'Invalid deal ID' });
      return;
    }

    const body = (req.body ?? {}) as { owner_id?: unknown };
    if (!('owner_id' in body)) {
      res.status(400).json({ status: false, message: 'owner_id is required (use null to unassign)' });
      return;
    }
    const ownerId = body.owner_id;
    if (ownerId !== null && (typeof ownerId !== 'string' || !mongoose.Types.ObjectId.isValid(ownerId))) {
      res.status(400).json({ status: false, message: 'Invalid owner_id' });
      return;
    }

    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    const result = await assignDealOwner({ organizationId, dealId: id, ownerId, actorId: req.user?.id });
    if (!result.ok) {
      res.status(result.status).json({ status: false, message: result.message });
      return;
    }

    res.json({
      status: true,
      message: result.deal.owner_id ? 'Deal assigned successfully' : 'Deal unassigned successfully',
      data: result.deal
    });
  } catch (error) {
    handleError(res, error, 'Failed to assign deal');
  }
};

/** CSV header (normalized) -> deal field. Unlisted columns become custom fields. */
const DEAL_CSV_FIELDS: Record<string, string> = {
  title: 'title',
  deal_title: 'title',
  deal_name: 'title',
  name: 'title',
  value: 'value',
  deal_value: 'value',
  amount: 'value',
  estimated_value: 'value',
  budget: 'value',
  currency: 'currency',
  status: 'status',
  stage: 'stage',
  stage_name: 'stage',
  stage_id: 'stage_id',
  pipeline: 'pipeline',
  pipeline_name: 'pipeline',
  pipeline_id: 'pipeline_id',
  expected_close_date: 'expected_close_date',
  close_date: 'expected_close_date',
  summary: 'summary',
  description: 'description',
  source: 'source',
  lead_source: 'source',
  industry: 'industry',
  company: 'company',
  company_name: 'company',
  company_id: 'company_id',
  contact_email: 'contact_email',
  email: 'contact_email',
  contact_id: 'contact_id'
};

/**
 * Extra columns recognised only when the import is asked to create contacts.
 * Kept out of DEAL_CSV_FIELDS so imports without the flag keep these columns in custom_fields.
 */
const DEAL_CSV_CONTACT_FIELDS: Record<string, string> = {
  ...DEAL_CSV_FIELDS,
  contact_name: 'contact_name',
  full_name: 'contact_name',
  first_name: 'contact_first_name',
  firstname: 'contact_first_name',
  last_name: 'contact_last_name',
  lastname: 'contact_last_name',
  surname: 'contact_last_name',
  email_address: 'contact_email',
  phone: 'contact_phone',
  phone_number: 'contact_phone',
  mobile: 'contact_phone',
  contact_phone: 'contact_phone'
};

/** Contact name from the row, falling back to the email's local part or the phone */
const importContactName = (fields: Record<string, string>): { first_name: string; last_name: string } => {
  if (fields.contact_first_name) {
    return { first_name: fields.contact_first_name, last_name: fields.contact_last_name || '' };
  }
  const [first = '', ...rest] = (fields.contact_name || '').split(/\s+/).filter(Boolean);
  if (first) return { first_name: first, last_name: fields.contact_last_name || rest.join(' ') };
  const fallback = fields.contact_email?.split('@')[0] || fields.contact_phone || 'Unknown';
  return { first_name: fallback, last_name: fields.contact_last_name || '' };
};

const DEAL_STATUSES: DealStatus[] = ['open', 'won', 'lost'];

type ImportStage = {
  _id: mongoose.Types.ObjectId;
  name: string;
  pipeline_id: mongoose.Types.ObjectId;
  order: number;
  is_won: boolean;
  is_lost: boolean;
};

type ImportContact = { _id: mongoose.Types.ObjectId; email?: string; phone?: string; company_id?: mongoose.Types.ObjectId };

/** How many imported deals queue their email triggers at once */
const TRIGGER_QUEUE_BATCH = 25;

/**
 * Email-trigger outcome of an import, e.g.
 * { queued: 0, skipped: 12, skipped_reasons: [{ reason: 'Deal has no contact email', count: 12 }],
 *   summary: '12 deals imported, 12 emails skipped: Deal has no contact email' }
 */
const summarizeImportTriggers = (imported: number, result: { queued: number; skipped: string[] }) => {
  const counts = new Map<string, number>();
  for (const reason of result.skipped) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const skippedReasons = [...counts].map(([reason, count]) => ({ reason, count }));

  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const parts = [`${plural(imported, 'deal')} imported`];
  if (result.queued > 0) parts.push(`${plural(result.queued, 'email')} queued`);
  if (skippedReasons.length > 0) {
    parts.push(
      `${plural(result.skipped.length, 'email')} skipped: ${skippedReasons
        .map(({ reason, count }) => (skippedReasons.length > 1 ? `${reason} (${count})` : reason))
        .join(', ')}`
    );
  }

  return {
    queued: result.queued,
    skipped: result.skipped.length,
    skipped_reasons: skippedReasons,
    summary: parts.join(', ')
  };
};

/**
 * Bulk import deals (pipeline leads) from CSV
 * `title` is required; `value` accepts formats like "5000", "$5,000" or "5k" and defaults to 0.
 * Stage is matched by `stage_id` or `stage` name (within `pipeline` / `pipeline_id`,
 * default pipeline otherwise) and falls back to that pipeline's first open stage.
 * Company and contact link by id, company name or contact email when they exist.
 * Every other column is stored in the deal's custom_fields.
 */
export const bulkImportDeals = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const organizationId = requireOrganization(req, res);
    if (!organizationId) return;

    if (!req.file) {
      res.status(400).json({
        status: false,
        message: 'CSV file is required'
      });
      return;
    }

    // Opt-in: create a contact for rows whose email/phone matches no existing contact
    const createContacts = isTruthyFlag(
      (req.body as { create_contacts?: unknown } | undefined)?.create_contacts ?? req.query.create_contacts
    );

    const { rows, custom_columns } = parseImportCsv(
      req.file.buffer.toString('utf8'),
      createContacts ? DEAL_CSV_CONTACT_FIELDS : DEAL_CSV_FIELDS
    );

    if (rows.length === 0) {
      res.status(400).json({
        status: false,
        message: 'CSV file must include a header row and at least one deal row'
      });
      return;
    }

    if (rows.length > MAX_IMPORT_ROWS) {
      res.status(400).json({
        status: false,
        message: `CSV file can contain at most ${MAX_IMPORT_ROWS} deal rows`
      });
      return;
    }

    const distinct = (key: string) => [...new Set(rows.map(({ fields }) => fields[key]).filter(Boolean))];
    const validIds = (key: string) => distinct(key).filter((id) => mongoose.Types.ObjectId.isValid(id));
    const caseInsensitive = { locale: 'en', strength: 2 };

    const companyIds = validIds('company_id');
    const companyNames = distinct('company');
    const contactIds = validIds('contact_id');
    const contactEmails = distinct('contact_email');
    const contactPhones = createContacts
      ? [...new Set(rows.map(({ fields }) => phoneKey(fields.contact_phone)).filter((v): v is string => !!v))]
      : [];

    // Resolve every reference up front instead of querying per row
    const [pipelines, stages, companiesById, companiesByName, contactsById, contactsByEmail, contactsByPhone] = await Promise.all([
      Pipeline.find({ organization_id: organizationId }).select('_id name is_default').sort({ created_at: 1 }).lean(),
      PipelineStage.find({ organization_id: organizationId })
        .select('_id name pipeline_id order is_won is_lost')
        .sort({ order: 1 })
        .lean<ImportStage[]>(),
      companyIds.length
        ? Company.find({ _id: { $in: companyIds }, organization_id: organizationId }).select('_id').lean()
        : Promise.resolve([]),
      companyNames.length
        ? Company.find({ name: { $in: companyNames }, organization_id: organizationId })
            .collation(caseInsensitive)
            .select('_id name')
            .lean()
        : Promise.resolve([]),
      contactIds.length
        ? Contact.find({ _id: { $in: contactIds }, organization_id: organizationId }).select('_id company_id').lean<ImportContact[]>()
        : Promise.resolve([] as ImportContact[]),
      contactEmails.length
        ? Contact.find({ email: { $in: contactEmails }, organization_id: organizationId })
            .collation(caseInsensitive)
            .select('_id email company_id')
            .lean<ImportContact[]>()
        : Promise.resolve([] as ImportContact[]),
      contactPhones.length
        ? Contact.find({ phone: { $in: contactPhones }, organization_id: organizationId })
            .select('_id phone company_id')
            .lean<ImportContact[]>()
        : Promise.resolve([] as ImportContact[])
    ]);

    const defaultPipeline = pipelines.find((pipeline) => pipeline.is_default) ?? pipelines[0];
    const pipelineById = new Map(pipelines.map((pipeline) => [pipeline._id.toString(), pipeline]));
    const pipelineByName = new Map(pipelines.map((pipeline) => [nameKey(pipeline.name), pipeline]));
    const stageById = new Map(stages.map((stage) => [stage._id.toString(), stage]));
    const stagesForPipeline = (pipelineId: mongoose.Types.ObjectId) =>
      stages.filter((stage) => stage.pipeline_id.toString() === pipelineId.toString());

    const knownCompanyIds = new Set(companiesById.map((company) => company._id.toString()));
    const companyIdByName = new Map(companiesByName.map((company) => [nameKey(company.name), company._id]));
    const contactById = new Map(contactsById.map((contact) => [contact._id.toString(), contact]));
    const contactByEmail = new Map(contactsByEmail.map((contact) => [nameKey(contact.email ?? ''), contact]));
    const contactByPhone = new Map(contactsByPhone.map((contact) => [phoneKey(contact.phone) ?? '', contact]));
    // Contacts this import will create, keyed by email/phone so repeated rows share one contact
    const newContacts = new Map<string, Record<string, unknown> & { _id: mongoose.Types.ObjectId }>();
    const newContactByEmail = new Map<string, mongoose.Types.ObjectId>();
    const newContactByPhone = new Map<string, mongoose.Types.ObjectId>();

    const ownerId = req.user?.id ? new mongoose.Types.ObjectId(req.user.id) : undefined;
    const now = new Date();
    const errors: string[] = [];
    const duplicates: string[] = [];
    const validDeals: Record<string, unknown>[] = [];
    // Open deals already in the org, and rows earlier in this file, keyed by title + contact + company
    const existingDealKeys = await loadExistingDealKeys(organizationId, distinct('title'));
    const seenDealRows = new Map<string, number>();

    rows.forEach(({ fields, custom_fields }, i) => {
      const row = `Row ${i + 1}`;
      const extra: Record<string, unknown> = { ...custom_fields };

      if (!fields.title) {
        errors.push(`${row}: title is required`);
        return;
      }

      let value = 0;
      if (fields.value) {
        const parsed = parseLeadValue(fields.value);
        const isZero = /^[^\d]*0+(\.0+)?[^\d]*$/.test(fields.value);
        if (parsed === undefined && !isZero) {
          errors.push(`${row}: value is invalid`);
          return;
        }
        value = parsed ?? 0;
      }

      let expectedCloseDate: Date | undefined;
      if (fields.expected_close_date) {
        expectedCloseDate = new Date(fields.expected_close_date);
        if (Number.isNaN(expectedCloseDate.getTime())) {
          errors.push(`${row}: expected_close_date is invalid`);
          return;
        }
      }

      const status = fields.status ? (fields.status.toLowerCase() as DealStatus) : undefined;
      if (status && !DEAL_STATUSES.includes(status)) {
        errors.push(`${row}: status must be one of ${DEAL_STATUSES.join(', ')}`);
        return;
      }

      // Stage: explicit id > name within the chosen pipeline > first open stage of that pipeline
      let stage: ImportStage | undefined;
      if (fields.stage_id) {
        stage = stageById.get(fields.stage_id);
        if (!stage) {
          errors.push(`${row}: stage_id is invalid`);
          return;
        }
      } else {
        const pipelineRef = fields.pipeline_id || fields.pipeline;
        const pipeline = fields.pipeline_id
          ? pipelineById.get(fields.pipeline_id)
          : fields.pipeline
            ? pipelineByName.get(nameKey(fields.pipeline))
            : defaultPipeline;
        if (!pipeline && pipelineRef) {
          errors.push(`${row}: pipeline "${pipelineRef}" not found`);
          return;
        }
        const candidates = pipeline ? stagesForPipeline(pipeline._id) : [];
        if (fields.stage) {
          stage = candidates.find((candidate) => nameKey(candidate.name) === nameKey(fields.stage));
          if (!stage) {
            errors.push(`${row}: stage "${fields.stage}" not found${pipeline ? ` in pipeline "${pipeline.name}"` : ''}`);
            return;
          }
        } else {
          stage = candidates.find((candidate) => !candidate.is_won && !candidate.is_lost) ?? candidates[0];
        }
      }

      let companyId: mongoose.Types.ObjectId | undefined;
      if (fields.company_id) {
        if (!knownCompanyIds.has(fields.company_id)) {
          errors.push(`${row}: company_id is invalid`);
          return;
        }
        companyId = new mongoose.Types.ObjectId(fields.company_id);
      } else if (fields.company) {
        companyId = companyIdByName.get(nameKey(fields.company));
        // An unmatched company name is kept rather than dropped
        if (!companyId) extra.company = fields.company;
      }

      let contact: ImportContact | undefined;
      if (fields.contact_id) {
        contact = contactById.get(fields.contact_id);
        if (!contact) {
          errors.push(`${row}: contact_id is invalid`);
          return;
        }
      } else if (createContacts && (fields.contact_email || fields.contact_phone)) {
        const email = emailKey(fields.contact_email);
        const phone = phoneKey(fields.contact_phone);
        if (email && !isValidEmail(email)) {
          errors.push(`${row}: email is invalid`);
          return;
        }
        if (phone && !isValidPhone(phone)) {
          errors.push(`${row}: phone is invalid`);
          return;
        }
        contact = (email && contactByEmail.get(email)) || (phone && contactByPhone.get(phone)) || undefined;
        if (!contact) {
          const pendingId = (email && newContactByEmail.get(email)) || (phone && newContactByPhone.get(phone)) || undefined;
          if (pendingId) {
            contact = { _id: pendingId, company_id: newContacts.get(pendingId.toString())?.company_id as mongoose.Types.ObjectId | undefined };
          } else {
            const _id = new mongoose.Types.ObjectId();
            newContacts.set(_id.toString(), {
              _id,
              ...importContactName(fields),
              email,
              phone,
              company_id: companyId,
              owner_id: ownerId,
              organization_id: organizationId,
              custom_fields: {}
            });
            if (email) newContactByEmail.set(email, _id);
            if (phone) newContactByPhone.set(phone, _id);
            contact = { _id, company_id: companyId };
          }
        }
      } else if (fields.contact_email) {
        contact = contactByEmail.get(nameKey(fields.contact_email));
        if (!contact) extra.contact_email = fields.contact_email;
      }

      const resolvedCompanyId = companyId ?? contact?.company_id;
      const resolvedStatus = stage?.is_won ? 'won' : stage?.is_lost ? 'lost' : status ?? 'open';
      if (resolvedStatus === 'open') {
        const key = dealKey(fields.title, contact?._id, resolvedCompanyId);
        if (existingDealKeys.has(key)) {
          duplicates.push(`${row}: an open deal named "${fields.title}" already exists for this contact/company`);
          return;
        }
        const earlierRow = seenDealRows.get(key);
        if (earlierRow !== undefined) {
          duplicates.push(`${row}: duplicate of row ${earlierRow + 1} in this file`);
          return;
        }
        seenDealRows.set(key, i);
      }

      validDeals.push({
        title: fields.title,
        value,
        currency: fields.currency ? fields.currency.toUpperCase() : undefined,
        // A won/lost stage decides the status; otherwise use the column, default open
        status: resolvedStatus,
        expected_close_date: expectedCloseDate,
        stage_id: stage?._id,
        stage_changed_at: stage ? now : undefined,
        summary: fields.summary || undefined,
        description: fields.description || undefined,
        source: fields.source || 'csv_import',
        industry: fields.industry || undefined,
        company_id: resolvedCompanyId,
        contact_id: contact?._id,
        owner_id: ownerId,
        organization_id: organizationId,
        custom_fields: extra
      });
    });

    // Only create contacts that a successfully validated deal actually uses
    const usedContactIds = new Set(validDeals.map((deal) => deal.contact_id?.toString()));
    const contactsToCreate = [...newContacts.values()].filter((contact) => usedContactIds.has(contact._id.toString()));
    if (contactsToCreate.length > 0) await Contact.insertMany(contactsToCreate);

    let imported = 0;
    const triggerResult = { queued: 0, skipped: [] as string[] };
    if (validDeals.length > 0) {
      const created = await Deal.insertMany(validDeals);
      imported = created.length;

      // Imported deals fire the same email triggers as deals created in the UI.
      // Awaited (in batches) so the response can say which emails were skipped and why;
      // queueDealTriggers logs its own errors, and the catch makes sure a queueing
      // failure can never fail the import.
      for (let start = 0; start < created.length; start += TRIGGER_QUEUE_BATCH) {
        const results = await Promise.all(
          created.slice(start, start + TRIGGER_QUEUE_BATCH).map((deal) =>
            queueDealTriggers({
              organizationId,
              dealId: deal._id as mongoose.Types.ObjectId,
              stageId: deal.stage_id as mongoose.Types.ObjectId | undefined,
              isNew: true
            }).catch(() => undefined)
          )
        );
        for (const result of results) {
          if (!result) continue;
          triggerResult.queued += result.queued;
          triggerResult.skipped.push(...result.skipped);
        }
      }

      if (ownerId) {
        await Activity.insertMany(
          created.map((deal) => ({
            type: 'deal_created',
            content: `Deal "${deal.title}" imported from CSV`,
            deal_id: deal._id,
            user_id: ownerId,
            organization_id: organizationId
          }))
        );
      }
    }

    res.json({
      status: true,
      message: 'Deals imported successfully',
      data: {
        imported,
        failed: errors.length,
        skipped: duplicates.length,
        ...(createContacts ? { contacts_created: contactsToCreate.length } : {}),
        custom_columns,
        errors: errors.length > 0 ? errors : undefined,
        duplicates: duplicates.length > 0 ? duplicates : undefined,
        triggers: summarizeImportTriggers(imported, triggerResult)
      }
    });
  } catch (error) {
    handleError(res, error, 'Failed to import deals');
  }
};
