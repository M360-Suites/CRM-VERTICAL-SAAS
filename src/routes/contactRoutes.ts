/**
 * Contact management routes
 * Handles CRUD operations for contacts and related data
 */
import { Router, type Router as RouterType } from 'express';
import {
  listContacts,
  getAllContacts,
  getContactById,
  createContact,
  updateContact,
  deleteContact,
  bulkDeleteContacts,
  getContactActivities,
  getContactDeals,
  getContactTasks,
  bulkImportContacts,
  exportContacts
} from '../controllers/contactController';
import { authenticate, authorize } from '../middleware/auth';
import { uploadCsv } from '../utils/csvImport';

const router: RouterType = Router();

router.use(authenticate);

/**
 * @swagger
 * /contacts:
 *   get:
 *     summary: List organization contacts
 *     description: Returns contacts scoped to the authenticated user's organization.
 *     tags: [Contacts]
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
 *         schema:
 *           type: string
 *       - in: query
 *         name: temperature
 *         schema:
 *           type: string
 *           enum: [hot, warm, cold]
 *       - in: query
 *         name: tags
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Contacts retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ContactPaginatedResponse'
 */
router.get('/', listContacts);

/**
 * @swagger
 * /contacts/all:
 *   get:
 *     summary: Get all organization contacts
 *     description: Returns all contacts scoped to the authenticated user's organization without pagination.
 *     tags: [Contacts]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Contacts retrieved successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ContactListResponse'
 */
router.get('/all', getAllContacts);

/**
 * @swagger
 * /contacts/export:
 *   get:
 *     summary: Export organization contacts
 *     description: Exports contacts scoped to the authenticated user's organization.
 *     tags: [Contacts]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: format
 *         schema:
 *           type: string
 *           enum: [csv, json]
 *           default: csv
 *     responses:
 *       200:
 *         description: File downloaded
 *       403:
 *         description: Admin or sales_manager access required
 */
router.get('/export', authenticate, authorize('admin', 'sales_manager'), exportContacts);

/**
 * @swagger
 * /contacts/{id}:
 *   get:
 *     summary: Get contact by ID
 *     tags: [Contacts]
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
 *         description: Contact retrieved successfully
 *       404:
 *         description: Contact not found
 */
router.get('/:id', getContactById);

/**
 * @swagger
 * /contacts:
 *   post:
 *     summary: Create a contact
 *     tags: [Contacts]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [first_name, last_name]
 *             properties:
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               email:
 *                 type: string
 *               phone:
 *                 type: string
 *               role_title:
 *                 type: string
 *               company_id:
 *                 type: string
 *               temperature:
 *                 type: string
 *                 enum: [hot, warm, cold]
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       201:
 *         description: Contact created successfully
 *       400:
 *         description: Missing required fields or invalid company ID
 *       403:
 *         description: Insufficient permissions
 */
router.post('/', authorize('admin', 'sales_manager', 'sales_rep'), createContact);

/**
 * @swagger
 * /contacts/{id}:
 *   patch:
 *     summary: Update contact
 *     tags: [Contacts]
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
 *               first_name:
 *                 type: string
 *               last_name:
 *                 type: string
 *               email:
 *                 type: string
 *               phone:
 *                 type: string
 *               role_title:
 *                 type: string
 *               company_id:
 *                 type: string
 *               temperature:
 *                 type: string
 *                 enum: [hot, warm, cold]
 *               tags:
 *                 type: array
 *                 items:
 *                   type: string
 *     responses:
 *       200:
 *         description: Contact updated successfully
 *       404:
 *         description: Contact not found
 */
router.patch('/:id', authorize('admin', 'sales_manager', 'sales_rep'), updateContact);

/**
 * @swagger
 * /contacts/{id}:
 *   delete:
 *     summary: Delete contact
 *     tags: [Contacts]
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
 *         description: Contact deleted successfully
 *       403:
 *         description: Admin or sales_manager access required
 *       404:
 *         description: Contact not found
 */
router.delete('/:id', authorize('admin', 'sales_manager'), deleteContact);

/**
 * @swagger
 * /contacts/{id}/activities:
 *   get:
 *     summary: Get contact activities
 *     tags: [Contacts]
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
 *         description: Activities retrieved successfully
 */
router.get('/:id/activities', getContactActivities);

/**
 * @swagger
 * /contacts/{id}/deals:
 *   get:
 *     summary: Get contact deals
 *     tags: [Contacts]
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
 *         description: Deals retrieved successfully
 */
router.get('/:id/deals', getContactDeals);

/**
 * @swagger
 * /contacts/{id}/tasks:
 *   get:
 *     summary: Get contact tasks
 *     tags: [Contacts]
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
 *         description: Tasks retrieved successfully
 */
router.get('/:id/tasks', getContactTasks);

/**
 * @swagger
 * /contacts/bulk-import:
 *   post:
 *     summary: Bulk import contacts
 *     tags: [Contacts]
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
 *                 description: CSV with required name (or first_name + last_name), email and phone columns. Recognised optional columns are role_title, company_id or company (matched by name), temperature and tags. Any other column is stored in custom_fields.
 *     responses:
 *       200:
 *         description: Contacts imported. Returns imported count, failed count, custom_columns and per-row errors.
 */
router.post('/bulk-import', authorize('admin', 'sales_manager', 'sales_rep'), uploadCsv.single('file'), bulkImportContacts);

/**
 * @swagger
 * /contacts/bulk-delete:
 *   post:
 *     summary: Delete many contacts at once
 *     description: Up to 1000 IDs per request. IDs that are not contacts in your organization (for example, already deleted) are skipped and listed in not_found_ids rather than failing the request.
 *     tags: [Contacts]
 *     security:
 *       - cookieAuth: []
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [ids]
 *             properties:
 *               ids:
 *                 type: array
 *                 maxItems: 1000
 *                 items: { type: string }
 *     responses:
 *       200:
 *         description: 'data: { deleted, deleted_ids, not_found_ids }'
 *       400:
 *         description: ids missing, empty, over 1000, or containing an invalid ID
 *       403:
 *         description: Admin or sales_manager access required
 */
router.post('/bulk-delete', authorize('admin', 'sales_manager'), bulkDeleteContacts);

export default router;
