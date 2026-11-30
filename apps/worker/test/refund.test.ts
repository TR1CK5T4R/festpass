import { randomUUID } from 'node:crypto';
import { prisma } from '@festpass/db';
import { recordCapturedPayment } from '@festpass/db/payments';
import { truncateAll } from '@festpass/db/testing';
import { pino } from 'pino';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { processJob, refundPayment } from '../src/processors.js';
import type { RefundGateway } from '../src/refunds.js';

const log = pino({ level: 'silent' });

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

/** An EXPIRED order whose late payment found no tickets left: a payment marked refund_pending. */
async function paymentToRefund() {
  const user = await prisma.user.create({
    data: { email: `${randomUUID()}@test.dev`, name: 'Buyer', passwordHash: 'x' },
  });
  const org = await prisma.organization.create({
    data: { name: 'Club', slug: `club-${randomUUID()}` },
  });
  const event = await prisma.event.create({
    data: {
      orgId: org.id,
      title: 'Fest',
      slug: `fest-${randomUUID()}`,
      description: '',
      venue: 'Hall',
      startsAt: new Date(Date.now() + 48 * 3600_000),
      endsAt: new Date(Date.now() + 50 * 3600_000),
      saleStartsAt: new Date(Date.now() - 3600_000),
      saleEndsAt: new Date(Date.now() + 24 * 3600_000),
      status: 'PUBLISHED',
      tiers: { create: { name: 'Regular', pricePaise: 10_000, capacity: 1, soldCount: 1 } },
    },
    include: { tiers: true },
  });
  const order = await prisma.order.create({
    data: {
      userId: user.id,
      eventId: event.id,
      status: 'EXPIRED',
      amountPaise: 10_000,
      expiresAt: new Date(Date.now() - 1000),
      items: { create: { tierId: event.tiers[0]!.id, qty: 1, unitPricePaise: 10_000 } },
    },
  });
  const outcome = await recordCapturedPayment({
    orderId: order.id,
    razorpayPaymentId: `pay_${randomUUID().slice(0, 14)}`,
    rawPayload: {},
  });
  if (outcome.kind !== 'refund') throw new Error(`expected a refund, got ${outcome.kind}`);
  return { orderId: order.id, paymentId: outcome.paymentId };
}

const fakeRazorpay = () => ({ refund: vi.fn<RefundGateway['refund']>().mockResolvedValue() });

const state = async (orderId: string, paymentId: string) => ({
  order: (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status,
  payment: (await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } })).status,
});

describe('refund-payment', () => {
  it('refunds through Razorpay, then marks the payment refunded and the expired order REFUNDED', async () => {
    const { orderId, paymentId } = await paymentToRefund();
    const razorpay = fakeRazorpay();

    expect(await refundPayment({ paymentId }, { log, refunds: razorpay })).toEqual({
      refunded: true,
    });

    expect(razorpay.refund).toHaveBeenCalledOnce();
    expect(await state(orderId, paymentId)).toEqual({ order: 'REFUNDED', payment: 'refunded' });
  });

  it('running it twice refunds once, and records it once in the audit log', async () => {
    const { orderId, paymentId } = await paymentToRefund();
    const razorpay = fakeRazorpay();
    const job = { paymentId, requestId: 'webhook-7' };

    await refundPayment(job, { log, refunds: razorpay });
    expect(await refundPayment(job, { log, refunds: razorpay })).toEqual({ refunded: false });
    expect(razorpay.refund).toHaveBeenCalledOnce();

    const audit = await prisma.auditLog.findMany();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'payment.refunded',
      actorUserId: null, // the system, not a person
      targetId: paymentId,
      requestId: 'webhook-7',
      details: { orderId, amountPaise: 10_000 },
    });
  });

  it('if Razorpay fails, nothing is marked and the job throws so BullMQ retries it', async () => {
    const { orderId, paymentId } = await paymentToRefund();
    const razorpay = fakeRazorpay();
    razorpay.refund.mockRejectedValueOnce(new Error('ETIMEDOUT'));

    await expect(refundPayment({ paymentId }, { log, refunds: razorpay })).rejects.toThrow(
      'ETIMEDOUT',
    );
    expect(await state(orderId, paymentId)).toEqual({
      order: 'EXPIRED',
      payment: 'refund_pending',
    });
    expect(await prisma.auditLog.count()).toBe(0);

    await refundPayment({ paymentId }, { log, refunds: razorpay }); // the retry
    expect(await state(orderId, paymentId)).toEqual({ order: 'REFUNDED', payment: 'refunded' });
  });

  it('every line the job logs carries the request ID that queued it', async () => {
    const { paymentId } = await paymentToRefund();
    const lines: Record<string, unknown>[] = [];
    const capture = pino({ level: 'debug' }, { write: (s: string) => lines.push(JSON.parse(s)) });
    const job = {
      id: 'job-1',
      name: 'refund-payment',
      attemptsMade: 0,
      data: { paymentId, requestId: 'webhook-7' },
    } as Job;

    await processJob(job, { log: capture, refunds: fakeRazorpay() });
    await processJob(job, { log: capture, refunds: fakeRazorpay() }); // second run: "nothing to do"

    expect(lines.map((l) => l.msg)).toEqual([
      'payment refunded',
      'payment is not waiting for a refund, nothing to do',
    ]);
    for (const line of lines) expect(line).toMatchObject({ requestId: 'webhook-7', job: 'job-1' });
  });
});
