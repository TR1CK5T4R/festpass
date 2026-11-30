import compression from 'compression';
import express, { type RequestHandler } from 'express';
import helmet from 'helmet';
import { env } from './config/env.js';
import { cors } from './middleware/cors.js';
import { errorHandler, notFound } from './middleware/error-handler.js';
import { httpMetrics, metricsEndpoint } from './lib/metrics.js';
import type { Limit } from './lib/rate-limit.js';
import { requestLogger } from './middleware/request-logger.js';
import { authRoutes } from './modules/auth/routes.js';
import { orgEventRoutes, publicEventRoutes } from './modules/events/routes.js';
import { healthRoutes } from './modules/health/routes.js';
import { adminApiRoutes, queueDashboard } from './modules/admin/routes.js';
import { analyticsRoutes } from './modules/analytics/routes.js';
import { anthropicLlm, type LlmClient } from './modules/copilot/llm.js';
import { copilotRoutes } from './modules/copilot/routes.js';
import {
  boothRoutes,
  eventBoothRoutes,
  orgSponsorRoutes,
  sponsorPortalRoutes,
} from './modules/sponsors/routes.js';
import { checkinRoutes } from './modules/checkins/routes.js';
import { orderActionRoutes, orderRoutes } from './modules/orders/routes.js';
import { paymentRoutes } from './modules/payments/routes.js';
import { queueRoutes } from './modules/queue/routes.js';
import { orgRoutes } from './modules/orgs/routes.js';
import { myTicketRoutes, orderTicketRoutes, ticketRoutes } from './modules/tickets/routes.js';
import { uploadRoutes } from './modules/uploads/routes.js';
import { webhookRoutes } from './modules/webhooks/routes.js';
import { defaultReadinessChecks, type ReadinessChecks } from './modules/health/service.js';

export interface AppDeps {
  /** Tests pass fake checks to simulate a dependency being down. */
  readinessChecks?: ReadinessChecks;
  /** Tests pass small limits to see throttling without changing the env for every other suite. */
  rateLimits?: Partial<RateLimits>;
  /** Tests pass a scripted model; null switches the copilot off. Default: Anthropic if a key is set. */
  llm?: LlmClient | null;
  /** Tests pass a token to reach /metrics; null turns it off. Default: METRICS_TOKEN. */
  metricsToken?: string | null;
}

export interface RateLimits {
  login: Limit;
  register: Limit;
  orders: Limit;
  presign: Limit;
  queueJoin: Limit;
  copilot: Limit;
}

// JSON never needs to load scripts, styles or frames, so nothing is allowed. If a response were ever
// rendered as a page (say, an error echoing user input), the browser would run nothing in it.
const API_CSP = { defaultSrc: ["'none'"], frameAncestors: ["'none'"] };

const defaultLlm = () =>
  env.ANTHROPIC_API_KEY
    ? anthropicLlm({ apiKey: env.ANTHROPIC_API_KEY, model: env.COPILOT_MODEL })
    : null;

// Building the app separately from listening lets tests call it with Supertest
// without opening a real port.
export function createApp({
  readinessChecks = defaultReadinessChecks,
  rateLimits,
  llm = defaultLlm(),
  metricsToken = env.METRICS_TOKEN,
}: AppDeps = {}) {
  const limits: RateLimits = {
    login: env.RATE_LIMIT_LOGIN,
    register: env.RATE_LIMIT_REGISTER,
    orders: env.RATE_LIMIT_ORDERS,
    presign: env.RATE_LIMIT_PRESIGN,
    queueJoin: env.RATE_LIMIT_QUEUE_JOIN,
    copilot: env.RATE_LIMIT_COPILOT,
    ...rateLimits,
  };
  const app = express();
  app.disable('x-powered-by');

  // Security headers on every response, errors included. The API only returns JSON, so its content
  // policy allows nothing at all; Bull Board (an HTML app) gets its own in mount() below.
  app.use(helmet({ contentSecurityPolicy: { useDefaults: false, directives: API_CSP } }));
  // First after the headers, so every later log line and error response carries the request ID.
  app.use(requestLogger);
  // Before the latency histogram, so Prometheus scraping every few seconds doesn't count itself.
  app.get('/metrics', metricsEndpoint(metricsToken ?? undefined));
  app.use(httpMetrics);
  app.use(cors(env.WEB_ORIGINS));
  // gzip or brotli for responses over 1 KB when the client accepts it; event lists shrink several times over.
  app.use(compression());

  // Each router records the pattern it is mounted at, so the latency histogram is labelled
  // "/api/v1/orders/:orderId" rather than one label per real order ID.
  const mount = (path: string, ...handlers: RequestHandler[]) =>
    app.use(
      path,
      (_req, res, next) => {
        res.locals.mountPath = path;
        next();
      },
      ...handlers,
    );

  // Webhooks first: they need the raw body, which express.json() below would consume.
  mount('/api/v1/webhooks', webhookRoutes());
  // The largest legitimate body is an offline scanner's batch (200 scans of up to 1,000-character QR
  // codes, about 220 KB). Anything bigger is refused with 413 before it is parsed.
  app.use(express.json({ limit: '256kb' }));

  mount('/api/v1/health', healthRoutes(readinessChecks));
  mount('/api/v1/auth', authRoutes(limits));
  mount('/api/v1/orgs/:orgId/copilot', copilotRoutes(limits.copilot, llm));
  mount('/api/v1/orgs/:orgId/events/:eventId/analytics', analyticsRoutes());
  mount('/api/v1/orgs/:orgId/events/:eventId/sponsors', orgSponsorRoutes());
  mount('/api/v1/orgs/:orgId/events', orgEventRoutes());
  mount('/api/v1/orgs', orgRoutes());
  mount('/api/v1/events/:eventId/orders', orderRoutes(limits.orders));
  mount('/api/v1/events/:eventId/queue', queueRoutes(limits.queueJoin));
  mount('/api/v1/events/:eventId/checkins', checkinRoutes());
  mount('/api/v1/events/:eventId/booths', eventBoothRoutes());
  mount('/api/v1/booths', boothRoutes());
  mount('/api/v1/sponsors', sponsorPortalRoutes());
  mount('/api/v1/orders', orderActionRoutes());
  mount('/api/v1/orders', paymentRoutes());
  mount('/api/v1/orders', orderTicketRoutes());
  mount('/api/v1/me/tickets', myTicketRoutes());
  mount('/api/v1/tickets', ticketRoutes());
  mount('/api/v1/admin', adminApiRoutes());
  mount('/admin/queues', helmet.contentSecurityPolicy(), queueDashboard());
  mount('/api/v1/events', publicEventRoutes());
  mount('/api/v1/uploads', uploadRoutes(limits.presign));

  // Last: unmatched routes become a 404, then every error is rendered in the standard shape.
  app.use(notFound);
  app.use(errorHandler);
  return app;
}
