import { Router, type Router as RouterType } from 'express';
import { showUnsubscribePage, trackClick, trackOpen, unsubscribe } from '../controllers/emailEventsController';

const router: RouterType = Router();

/**
 * @swagger
 * /public/email/unsubscribe:
 *   get:
 *     tags: [Broadcasts]
 *     summary: Unsubscribe confirmation page (linked from every broadcast/trigger email)
 *     parameters:
 *       - { in: query, name: token, required: true, schema: { type: string } }
 *   post:
 *     tags: [Broadcasts]
 *     summary: Opt the contact out — also handles RFC 8058 one-click unsubscribe
 *     parameters:
 *       - { in: query, name: token, schema: { type: string } }
 */
router.get('/unsubscribe', showUnsubscribePage);
router.post('/unsubscribe', unsubscribe);

/**
 * @swagger
 * /public/email/o/{token}.gif:
 *   get:
 *     tags: [Broadcasts]
 *     summary: Open-tracking image (added to every broadcast email)
 *     description: Records the recipient's first open and returns a transparent 1×1 GIF. Always returns the image, even for an unknown token.
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: 1×1 GIF
 *         content:
 *           image/gif: {}
 * /public/email/c/{token}:
 *   get:
 *     tags: [Broadcasts]
 *     summary: Click-tracking redirect (every web link in a broadcast email points here)
 *     description: Records the click (which also counts as an open) and redirects to `u`. `s` is a signature over `u`, so only links that were really in the email are followed.
 *     parameters:
 *       - { in: path, name: token, required: true, schema: { type: string } }
 *       - { in: query, name: u, required: true, schema: { type: string }, description: The original link }
 *       - { in: query, name: s, required: true, schema: { type: string }, description: Signature of u }
 *     responses:
 *       302:
 *         description: Redirect to the original link
 *       400:
 *         description: Missing or forged link
 */
router.get('/o/:token', trackOpen);
router.get('/c/:token', trackClick);

export default router;
