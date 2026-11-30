import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import { collectDefaultMetrics, Gauge, Histogram, Registry } from 'prom-client';
import { withTimeout } from '../modules/orders/gate.js';
import { UnauthorizedError } from './errors.js';
import { logger } from './logger.js';
import * as queues from './queues.js';

// Prometheus metrics for this API process, served at GET /metrics. Its own registry (not prom-client's
// global one), so tests that build several apps never register the same metric twice.
export const registry = new Registry();

// CPU, memory, event-loop lag and GC pauses: the first place to look when latency rises.
collectDefaultMetrics({ register: registry });

/**
 * Request latency by route pattern ("/api/v1/orders/:orderId"), never the raw URL: one series per real
 * order ID would grow without limit and take Prometheus down. Buckets span a cache hit (a few ms) to
 * a slow booking under load (seconds).
 */
export const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request latency by method, route pattern and status code',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

const JOB_STATES = ['waiting', 'active', 'delayed', 'failed'] as const;

/**
 * Jobs per queue and state, read from Redis when Prometheus scrapes. A growing "waiting" count means
 * the worker is falling behind (or down). If Redis is slow or down, the gauge is skipped for that
 * scrape rather than making /metrics hang or fail: the other metrics are still worth having.
 */
new Gauge({
  name: 'festpass_queue_jobs',
  help: 'BullMQ jobs per queue and state',
  labelNames: ['queue', 'state'] as const,
  registers: [registry],
  async collect() {
    this.reset();
    try {
      const counts = await withTimeout(
        Promise.all(
          Object.values(queues).map(async (q) => [q.name, await q.getJobCounts(...JOB_STATES)]),
        ),
        1000,
      );
      for (const [queue, byState] of counts as [string, Record<string, number>][]) {
        for (const state of JOB_STATES) this.set({ queue, state }, byState[state] ?? 0);
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message }, 'queue depth unavailable for this scrape');
    }
  },
});

/** Records each request's latency. `res.locals.mountPath` is set by app.ts as a request enters a router. */
export const httpMetrics: RequestHandler = (req, res, next) => {
  const stop = httpDuration.startTimer();
  res.on('finish', () => {
    // No matched route (a 404, or refused before reaching one): one shared label, so junk URLs can't
    // create new series.
    const route = req.route
      ? `${res.locals.mountPath ?? ''}${req.route.path === '/' ? '' : req.route.path}` || '/'
      : 'unmatched';
    stop({ method: req.method, route, status_code: res.statusCode });
  });
  next();
};

const digest = (s: string) => createHash('sha256').update(s).digest();

/**
 * GET /metrics, for Prometheus with `Authorization: Bearer <METRICS_TOKEN>`. Without a token configured
 * the route doesn't exist (404): metrics reveal traffic and internals, so they are never public.
 */
export function metricsEndpoint(token: string | undefined): RequestHandler {
  const expected = token ? digest(`Bearer ${token}`) : null;
  return async (req, res, next) => {
    if (!expected) return next();
    // Comparing fixed-length hashes in constant time: the response time can't leak the token.
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return next(new UnauthorizedError('A valid metrics token is required'));
    }
    res.setHeader('Content-Type', registry.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.send(await registry.metrics());
  };
}
