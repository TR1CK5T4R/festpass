import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import * as queues from '../src/lib/queues.js';
import { app } from './helpers.js';

afterEach(() => vi.restoreAllMocks());

describe('security headers (helmet)', () => {
  it('are on every response, errors included, with a policy that allows nothing', async () => {
    for (const res of [
      await request(app).get('/api/v1/health/live'),
      await request(app).get('/api/v1/no-such-route'),
    ]) {
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none';frame-ancestors 'none'",
      );
      expect(res.headers['strict-transport-security']).toMatch(/max-age=\d+/);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['x-powered-by']).toBeUndefined();
    }
  });
});

describe('body size limit', () => {
  it('accepts an offline scanner batch at the maximum size', async () => {
    // 200 scans with 1,000-character QR codes: the biggest body a real client sends. It must get past
    // the parser (401 here, because there is no login), not be refused as too large.
    const scans = Array.from({ length: 200 }, () => ({
      clientScanId: randomUUID(),
      qr: 'x'.repeat(1000),
      scannedAt: new Date().toISOString(),
    }));
    const res = await request(app)
      .post(`/api/v1/events/${randomUUID()}/checkins/batch`)
      .send({ deviceId: 'phone-1', gateId: 'main', scans });
    expect(res.status).toBe(401);
  });

  it('refuses a larger body with 413 in the standard error shape', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.dev', password: 'x'.repeat(300_000) });
    expect(res.status).toBe(413);
    expect(res.body.error).toMatchObject({ code: 'BAD_REQUEST', requestId: expect.any(String) });
  });
});

describe('GET /metrics', () => {
  const token = 'metrics-token-for-tests-0123456789';
  const metricsApp = createApp({ metricsToken: token });
  const scrape = () => request(metricsApp).get('/metrics').set('Authorization', `Bearer ${token}`);

  it('does not exist when no token is configured', async () => {
    const res = await request(createApp({ metricsToken: null })).get('/metrics');
    expect(res.status).toBe(404);
  });

  it('refuses a missing or wrong token', async () => {
    expect((await request(metricsApp).get('/metrics')).status).toBe(401);
    const wrong = await request(metricsApp).get('/metrics').set('Authorization', 'Bearer nope');
    expect(wrong.status).toBe(401);
    expect(wrong.headers['www-authenticate']).toBe('Bearer');
  });

  it('labels latency by route pattern, never by the raw URL', async () => {
    const orderId = randomUUID();
    await request(metricsApp).get(`/api/v1/orders/${orderId}`); // 401: matched a route, no login
    await request(metricsApp).get(`/api/v1/junk-${randomUUID()}`); // 404: matched nothing

    const res = await scrape();
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.text).toContain(
      'http_request_duration_seconds_count{method="GET",route="/api/v1/orders/:orderId",status_code="401"}',
    );
    expect(res.text).toMatch(/route="unmatched",status_code="404"/);
    expect(res.text).not.toContain(orderId);
    expect(res.text).not.toContain('junk-');
  });

  it('includes booking outcomes, queue depth and process metrics', async () => {
    const res = await scrape();
    expect(res.text).toContain('festpass_booking_outcomes_total{outcome="rejected_gate"}');
    expect(res.text).toContain('festpass_booking_gate_total{event="compensated"}');
    expect(res.text).toMatch(/festpass_queue_jobs\{queue="orders",state="waiting"\} \d+/);
    expect(res.text).toContain('process_resident_memory_bytes');
  });

  it('still answers when Redis is down, just without queue depth', async () => {
    vi.spyOn(queues.ordersQueue, 'getJobCounts').mockRejectedValue(new Error('redis down'));
    const res = await scrape();
    expect(res.status).toBe(200);
    expect(res.text).not.toMatch(/festpass_queue_jobs\{/);
    expect(res.text).toContain('festpass_booking_outcomes_total');
  });
});
