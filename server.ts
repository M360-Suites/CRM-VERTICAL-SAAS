/**
 * CRM Backend API Server
 * Express server for Customer Relationship Management system
 */
import config from './src/config';
import { logger, httpLogger } from './src/config/logger';
import path from 'path';
import http from 'http';
import express, { Request, Response, NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import swaggerUi from 'swagger-ui-express';
import { swaggerSpec } from './src/config/swagger';
import connectDB from './src/config/db';
import authRoutes from './src/routes/authRoutes';
import userRoutes from './src/routes/userRoutes';
import contactRoutes from './src/routes/contactRoutes';
import dealRoutes from './src/routes/dealRoutes';
import companyRoutes from './src/routes/companyRoutes';
import taskRoutes from './src/routes/taskRoutes';
import pipelineRoutes from './src/routes/pipelineRoutes';
import stageMessageRoutes from './src/routes/stageMessageRoutes';
import analyticsRoutes from './src/routes/analyticsRoutes';
import reportsRoutes from './src/routes/reportsRoutes';
import emailWriterRoutes from './src/routes/emailWriterRoutes';
import documentRoutes from './src/routes/documentRoutes';
import folderRoutes from './src/routes/folderRoutes';
import emailSyncRoutes from './src/routes/emailSyncRoutes';
import dashboardRoutes from './src/routes/dashboardRoutes';
import notificationRoutes from './src/routes/notificationRoutes';
import socialAccountRoutes from './src/routes/socialAccountRoutes';
import webhookRoutes from './src/routes/webhookRoutes';
import connectionRoutes from './src/routes/connectionRoutes';
import publicLeadRoutes from './src/routes/publicLeadRoutes';
import orgSettingsRoutes from './src/routes/orgSettingsRoutes';
import siteRoutes from './src/routes/siteRoutes';
import publicSiteRoutes from './src/routes/publicSiteRoutes';
import googleAdsRoutes from './src/routes/googleAdsRoutes';
import revopsRoutes from './src/routes/revopsRoutes';
import publicIngestRoutes from './src/routes/publicIngestRoutes';
import emailTemplateRoutes from './src/routes/emailTemplateRoutes';
import emailTriggerRoutes from './src/routes/emailTriggerRoutes';
import broadcastRoutes from './src/routes/broadcastRoutes';
import publicEmailRoutes from './src/routes/publicEmailRoutes';
import emailImageRoutes from './src/routes/emailImageRoutes';
import emailSuppressionRoutes from './src/routes/emailSuppressionRoutes';
import { seedPipeline } from './src/seeds/pipelineSeed';
import { backfillDealValues } from './src/seeds/dealValueBackfill';
import { backfillWonRevenue } from './src/seeds/wonRevenueBackfill';
import { startTaskReminderService } from './src/services/taskReminderService';
import { startStaleDealReminderService } from './src/services/staleDealReminderService';
import { startGoogleAdsSyncService } from './src/services/googleAdsSyncService';
import { startEmailDispatchService } from './src/services/emailDispatchService';
import { initializeSocket } from './src/services/socketService';
import { rateLimit, securityHeaders } from './src/middleware/security';
import { handleError } from './src/utils/errorHandler';
import { getEmailAssetsDir } from './src/utils/systemEmailTemplates';
import { MidlineAgent, midlineMiddleware, midlineErrorHandler } from 'midline-agent';

const app = express();
const httpServer = http.createServer(app);
const PORT = config.PORT;

MidlineAgent.init({
  apiKey: config.MIDLINE_API_KEY,
  serviceName: config.MIDLINE_SERVICE_NAME,
  environment: process.env.NODE_ENV
});

const midlineKey = config.MIDLINE_API_KEY?.trim() || '';
logger.info(
  midlineKey
    ? `Midline key in use: ${midlineKey.slice(0, 6)}…${midlineKey.slice(-4)} (type=${midlineKey.slice(0, 3)}, len=${midlineKey.length})`
    : 'Midline key not set in environment'
);

logger.info(
  MidlineAgent.current?.active
    ? 'Midline monitoring is active'
    : 'Midline monitoring is OFF — set MIDLINE_API_KEY in the environment to enable'
);

type RequestParseError = Error & {
  status?: number;
  type?: string;
  body?: unknown;
};

app.set('trust proxy', 1);

/**
 * Images for system emails (logo + hero illustrations). Mounted before the
 * security headers and rate limiter: email clients load these cross-site and
 * Gmail/Outlook image proxies fetch from a few shared IPs.
 */
app.use(
  '/email-assets',
  (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  },
  express.static(getEmailAssetsDir(), { maxAge: '7d', index: false, fallthrough: false })
);

app.use(httpLogger);
app.use(securityHeaders);
app.use(rateLimit);

/** Raw body capture for webhook signature verification */
app.use('/api/webhooks', express.raw({ type: '*/*', limit: '1mb' }), (req: Request, _res: Response, next: NextFunction) => {
  if (Buffer.isBuffer(req.body)) {
    (req as unknown as Record<string, unknown>).rawBody = req.body.toString('utf8');
    try {
      req.body = JSON.parse((req as unknown as Record<string, unknown>).rawBody as string);
    } catch {
      req.body = {};
    }
  }
  next();
});

/** Parse JSON and URL-encoded bodies */
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(cookieParser());

/** CORS — public lead endpoints (must come before global CORS) */
app.use('/api/v1/public/leads', cors({
  origin: true,
}));

/** CORS — public site endpoints (script-tag / embed self-reporting) */
app.use('/api/v1/public/sites', cors({
  origin: true,
}));

/** CORS — all other routes (skip public paths handled above) */
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith('/api/v1/public/')) return next();
  cors({
    origin: config.ORIGIN ? config.ORIGIN.split(',').map((origin) => origin.trim()) : false,
    credentials: true
  })(req, res, next);
});

/** Midline request monitoring — logs every request except health checks */
app.use(
  midlineMiddleware({
    ignore: (req) => req.url === '/health'
  })
);

if (config.SWAGGER_ENABLED) {
  app.use(
    '/api-docs',
    swaggerUi.serve,
    // Sections start collapsed and the filter box searches section names (e.g. "Automations")
    swaggerUi.setup(swaggerSpec, { swaggerOptions: { docExpansion: 'none', filter: true } })
  );
}

/** Health check endpoint */
app.get('/health', (req: Request, res: Response) => {
  res.json({ status: 'ok' });
});

/** API routes */
app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/users', userRoutes);
app.use('/api/v1/contacts', contactRoutes);
app.use('/api/v1/deals', dealRoutes);
app.use('/api/v1/companies', companyRoutes);
app.use('/api/v1/tasks', taskRoutes);
app.use('/api/v1/pipeline', pipelineRoutes);
app.use('/api/v1/pipeline/stages', stageMessageRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/reports', reportsRoutes);
app.use('/api/v1/ai', emailWriterRoutes);
app.use('/api/v1/folders', folderRoutes);
app.use('/api/v1/documents', documentRoutes);
app.use('/api/v1/email', emailSyncRoutes);
app.use('/api/v1/dashboard', dashboardRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/social-accounts', socialAccountRoutes);
app.use('/api/v1/connections', connectionRoutes);
app.use('/api/v1/org', orgSettingsRoutes);
app.use('/api/v1/org/sites', siteRoutes);
app.use('/api/v1/public/leads', publicLeadRoutes);
app.use('/api/v1/public/sites', publicSiteRoutes);
app.use('/api/v1/integrations/google-ads', googleAdsRoutes);
app.use('/api/v1/revops', revopsRoutes);
app.use('/api/v1/public/ingest', publicIngestRoutes);
app.use('/api/v1/public/email', publicEmailRoutes);
app.use('/api/v1/email-templates', emailTemplateRoutes);
app.use('/api/v1/email-triggers', emailTriggerRoutes);
app.use('/api/v1/broadcasts', broadcastRoutes);
app.use('/api/v1/email-images', emailImageRoutes);
app.use('/api/v1/email-suppressions', emailSuppressionRoutes);
app.use('/api/webhooks', webhookRoutes);

/** Unknown routes */
app.use((req: Request, res: Response) => {
  res.status(404).json({
    status: false,
    message: `Route not found: ${req.method} ${req.originalUrl.split('?')[0]}`,
    code: 'NOT_FOUND'
  });
});

/** Midline error recording — runs before the global handler, forwards errors unchanged */
app.use(midlineErrorHandler());

/** Global error handler — anything thrown or passed to next(err) ends up here */
app.use((err: RequestParseError, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  handleError(res, err, `Failed to process ${req.method} ${req.originalUrl.split('?')[0]}`);
});

/**
 * Start the server
 * Connects to MongoDB and listens on configured port
 */
const startServer = async () => {
  try {
    await connectDB();
    await seedPipeline();
    await backfillDealValues();
    await backfillWonRevenue();
    startTaskReminderService();
    startStaleDealReminderService();
    startGoogleAdsSyncService();
    startEmailDispatchService();
    initializeSocket(httpServer);

    httpServer.listen(PORT, () => {
      logger.info(`Server running on port ${PORT}`);
    });
  } catch (error) {
    logger.error({ err: error }, 'Failed to start server');
    process.exit(1);
  }
};

startServer();
