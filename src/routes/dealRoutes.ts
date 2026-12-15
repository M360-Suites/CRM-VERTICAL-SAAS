import { Router, type Router as RouterType } from 'express';
import {
  listDeals,
  getAllDeals,
  getDealById,
  createDeal,
  updateDeal,
  deleteDeal,
  getDealActivities,
  getDealTasks,
  getDealStats,
  updateDealStage,
  bulkUpdateStage,
  assignDeal,
  bulkImportDeals
} from '../controllers/dealController';
import { authenticate, authorize } from '../middleware/auth';
import { uploadCsv } from '../utils/csvImport';

const router: RouterType = Router();

router.use(authenticate);

/**
 * @swagger
 * tags:
 *   - name: Deals
 *     description: Organization deals and opportunities
 */

/**
 * @swagger
 * /deals:
 *   get:
 *     summary: List organization deals
 *     description: Returns paginated deals scoped to the authenticated user's organization. Supports search and filtering.
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *       - in: query
 *         name: company_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: owner_id
 *         description: Filter by owner user ID, or pass `unassigned` to list deals with no owner
 *         schema:
 *           type: string
 *       - in: query
 *         name: stage_id
 *         schema:
 *           type: string
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [open, won, lost]
 *     responses:
 *       200:
 *         description: Deals retrieved successfully
 */
router.get('/', listDeals);

/**
 * @swagger
 * /deals/all:
 *   get:
 *     summary: Get all organization deals
 *     description: Returns all deals scoped to the authenticated user's organization without pagination.
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Deals retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/DealListResponse'
 */
router.get('/all', getAllDeals);

/**
 * @swagger
 * /deals:
 *   post:
 *     summary: Create a deal
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title]
 *             properties:
 *               title:
 *                 type: string
 *               value:
 *                 type: number
 *               currency:
 *                 type: string
 *                 default: USD
 *               expected_close_date:
 *                 type: string
 *                 format: date
 *               stage_id:
 *                 type: string
 *                 description: ID of the pipeline stage. Defaults to the first stage of the default pipeline
 *               source:
 *                 type: string
 *               industry:
 *                 type: string
 *               company_id:
 *                 type: string
 *                 description: ID of the company to associate
 *               contact_id:
 *                 type: string
 *                 description: ID of the contact to associate (the person automations email)
 *               contact:
 *                 allOf:
 *                   - $ref: '#/components/schemas/DealInlineContact'
 *                 description: Used when contact_id is not sent
 *     responses:
 *       201:
 *         description: Deal created successfully. `automations` lists the automation emails queued or skipped
 */
router.post('/', authorize('admin', 'sales_manager', 'sales_rep'), createDeal);

/**
 * @swagger
 * /deals/bulk-import:
 *   post:
 *     summary: Bulk import deals (pipeline leads) from CSV
 *     description: |
 *       Required column: title (aliases deal_title, deal_name, name).
 *       Recognised optional columns: value (aliases amount, deal_value, budget; accepts "5000", "$5,000", "5k"; defaults to 0),
 *       currency, status (open/won/lost), stage or stage_id, pipeline or pipeline_id, expected_close_date (alias close_date),
 *       summary, description, source, industry, company or company_id, contact_email (alias email) or contact_id.
 *       Without a stage the deal lands in the first open stage of the default pipeline. Company and contact are linked
 *       when they already exist; unmatched names/emails are kept in custom_fields. Any other column is stored in custom_fields.
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [file]
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *               create_contacts:
 *                 type: boolean
 *                 default: false
 *                 description: |
 *                   Also accepted as a query parameter. When true, a row whose email/phone matches no existing contact
 *                   creates one (name from contact_name/full_name or first_name + last_name, falling back to the email's
 *                   local part) and links the deal to it. Extra columns recognised in this mode: contact_name, full_name,
 *                   first_name, last_name, phone (aliases phone_number, mobile, contact_phone). Existing contacts are matched
 *                   by email then phone; repeated rows share one new contact. Invalid emails/phones fail the row.
 *     responses:
 *       200:
 *         description: Deals imported. Returns imported count, failed count, custom_columns and per-row errors (plus contacts_created when create_contacts is true), and triggers: { queued, skipped, skipped_reasons: [{ reason, count }], summary } for the email triggers the imported deals fired. Skipped runs are still recorded in run history.
 *       400:
 *         description: Missing or empty CSV file
 */
router.post('/bulk-import', authorize('admin', 'sales_manager', 'sales_rep'), uploadCsv.single('file'), bulkImportDeals);

/**
 * @swagger
 * /deals/{id}:
 *   get:
 *     summary: Get deal by ID
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deal retrieved successfully
 *       404:
 *         description: Deal not found
 */
router.get('/:id', getDealById);

/**
 * @swagger
 * /deals/{id}:
 *   patch:
 *     summary: Update a deal
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               title:
 *                 type: string
 *               value:
 *                 type: number
 *               currency:
 *                 type: string
 *               status:
 *                 type: string
 *                 enum: [open, won, lost]
 *               expected_close_date:
 *                 type: string
 *                 format: date
 *               stage_id:
 *                 type: string
 *               source:
 *                 type: string
 *               industry:
 *                 type: string
 *               company_id:
 *                 type: string
 *                 nullable: true
 *                 description: ID of the company to associate, or null to remove
 *               contact_id:
 *                 type: string
 *                 nullable: true
 *                 description: ID of the contact to associate, or null to remove
 *     responses:
 *       200:
 *         description: Deal updated successfully
 */
router.patch('/:id', authorize('admin', 'sales_manager', 'sales_rep'), updateDeal);

/**
 * @swagger
 * /deals/{id}/assign:
 *   patch:
 *     summary: Assign a deal to a user
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [owner_id]
 *             properties:
 *               owner_id:
 *                 type: string
 *                 nullable: true
 *                 description: ID of the user to assign, or null to unassign
 *     responses:
 *       200:
 *         description: Deal assigned successfully
 *       404:
 *         description: Deal not found
 */
router.patch('/:id/assign', authorize('admin', 'sales_manager'), assignDeal);

/**
 * @swagger
 * /deals/{id}:
 *   delete:
 *     summary: Delete a deal
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deal deleted successfully
 */
router.delete('/:id', authorize('admin', 'sales_manager'), deleteDeal);

/**
 * @swagger
 * /deals/{id}/activities:
 *   get:
 *     summary: Get deal activity history
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deal activities retrieved successfully
 */
router.get('/:id/activities', getDealActivities);

/**
 * @swagger
 * /deals/{id}/tasks:
 *   get:
 *     summary: Get tasks linked to a deal
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deal tasks retrieved successfully
 */
router.get('/:id/tasks', getDealTasks);

/**
 * @swagger
 * /deals/{id}/stats:
 *   get:
 *     summary: Get deal statistics
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Deal stats retrieved successfully
 */
router.get('/:id/stats', getDealStats);

/**
 * @swagger
 * /deals/{id}/stage:
 *   patch:
 *     summary: Move a deal to a different stage
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [stage_id]
 *             properties:
 *               stage_id:
 *                 type: string
 *               stageId:
 *                 type: string
 *     responses:
 *       200:
 *         description: Deal stage updated successfully
 */
router.patch('/:id/stage', authorize('admin', 'sales_manager', 'sales_rep'), updateDealStage);

/**
 * @swagger
 * /deals/bulk-stage:
 *   post:
 *     summary: Bulk update stage for multiple deals
 *     tags: [Deals]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [deal_ids, stage_id]
 *             properties:
 *               deal_ids:
 *                 type: array
 *                 items:
 *                   type: string
 *               stage_id:
 *                 type: string
 *     responses:
 *       200:
 *         description: Deals stage updated successfully
 */
router.post('/bulk-stage', authorize('admin', 'sales_manager'), bulkUpdateStage);

export default router;
