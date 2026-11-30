import { createHash } from 'node:crypto';
import {
  findStoredAnswer,
  releaseHold,
  reserveTickets,
  type BookingAnswer,
} from '@festpass/db/booking';
import { prisma } from '@festpass/db';
import { isValidAdmission } from '@festpass/shared/server';
import {
  JOBS,
  perUserLimit,
  soldOut,
  type CreateOrderInput,
  type OrderDetails,
  type OrderView,
} from '@festpass/shared';
import { env } from '../../config/env.js';
import { AppError, bodyFieldErrors, ConflictError, NotFoundError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { ordersQueue } from '../../lib/queues.js';
import { releaseInRedis, reserveInRedis, withTimeout, type GateItem } from './gate.js';
import { syncInventory } from './inventory.js';
import * as repo from './repository.js';
import { announceChange } from '../../sockets/availability.js';
import { bookingGate, bookingOutcomes } from './stats.js';

const keyReused = () =>
  new AppError(
    422,
    'IDEMPOTENCY_KEY_REUSED',
    'This Idempotency-Key was already used for a different request; send a new key',
  );

/**
 * Identifies "the same request": the event plus the items, sorted so their order doesn't matter.
 * A retry must send the same body; anything else with the same key is a client bug.
 */
function hashRequest(eventId: string, items: CreateOrderInput['items']) {
  const sorted = [...items].sort((a, b) => (a.tierId < b.tierId ? -1 : 1));
  return createHash('sha256')
    .update(JSON.stringify({ eventId, items: sorted }))
    .digest('hex');
}

/**
 * Checks done before the transaction, so it only ever runs for an event that can be booked right now.
 * Reads without locks: if the event changes a moment later, the transaction's own checks still hold.
 * Returns the requested tiers (name and limit), which the gate needs.
 */
async function assertOnSale(
  eventId: string,
  items: CreateOrderInput['items'],
  now: Date,
  userId: string,
  admissionToken: string | undefined,
) {
  const event = await repo.findEventForBooking(eventId);
  if (!event || event.status === 'DRAFT') throw new NotFoundError('Event not found');
  if (event.status === 'CLOSED') {
    throw new ConflictError('EVENT_CLOSED', 'Booking for this event is closed');
  }
  const tiers = new Map(event.tiers.map((t) => [t.id, t]));
  const missing = items.flatMap((item, i) =>
    tiers.has(item.tierId)
      ? []
      : [{ path: `items.${i}.tierId`, message: 'Not a ticket tier of this event' }],
  );
  if (missing.length > 0) throw bodyFieldErrors(missing);

  for (const item of items) {
    const tier = tiers.get(item.tierId)!;
    // A tier without its own window sells for the whole event sale window.
    const opens = tier.saleStartsAt ?? event.saleStartsAt;
    const closes = tier.saleEndsAt ?? event.saleEndsAt;
    if (now < opens) {
      throw new ConflictError('SALE_NOT_STARTED', 'Tickets are not on sale yet', {
        tierId: tier.id,
        opensAt: opens.toISOString(),
      });
    }
    if (now >= closes) {
      throw new ConflictError('SALE_ENDED', 'Ticket sales have ended', { tierId: tier.id });
    }
  }
  // Checks the signature only, no Redis: a line can't let people in during a Redis outage, but anyone
  // already let in can still book. The token controls arrival; Postgres still decides who gets tickets.
  if (
    event.queueMode &&
    !isValidAdmission(admissionToken, userId, eventId, env.ADMISSION_TOKEN_SECRET)
  ) {
    throw new AppError(403, 'ADMISSION_REQUIRED', 'Join the waiting room to book this event');
  }
  return tiers;
}

export interface OrderResult {
  answer: BookingAnswer;
  /** True when this is a stored answer to an earlier request with the same key. */
  replayed: boolean;
}

/**
 * Queues the hold's expiry for the moment it runs out. jobId = orderId, so adding it twice (a retry,
 * a replay) is a no-op: BullMQ keeps one job per ID. Added after the commit, never inside the
 * transaction. If Redis is down, the order still stands and the worker's sweeper expires it.
 */
async function scheduleExpiry(order: OrderView, requestId: string | undefined) {
  try {
    await withTimeout(
      ordersQueue.add(
        JOBS.expireOrder,
        { orderId: order.id, requestId },
        { jobId: order.id, delay: Math.max(0, Date.parse(order.expiresAt) - Date.now()) },
      ),
      500,
    );
  } catch (err) {
    logger.warn(
      { err: (err as Error).message, orderId: order.id },
      'could not queue hold expiry; the sweeper will expire it',
    );
  }
}

export async function createOrder(
  userId: string,
  eventId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
  requestId?: string,
  admissionToken?: string,
): Promise<OrderResult> {
  const requestHash = hashRequest(eventId, input.items);

  // A retry of a request that already ran gets the same answer, even if the sale has closed since.
  const stored = await findStoredAnswer(prisma, userId, idempotencyKey, requestHash);
  if (stored === 'key-reused') throw keyReused();
  if (stored) return { answer: stored, replayed: true };

  // After the stored-answer check on purpose: a retry of a booking that worked gets its order back, even
  // if its admission token has expired in the meantime.
  const tiers = await assertOnSale(eventId, input.items, new Date(), userId, admissionToken);
  const gateItems: GateItem[] = input.items.map((i) => ({
    ...i,
    perUserLimit: tiers.get(i.tierId)!.perUserLimit,
  }));

  // 1. Redis gate: most of a flash-sale crowd is refused here, in memory. Its "no" answers are not
  //    stored under the Idempotency-Key (that would cost a Postgres write per refusal, which is what
  //    the gate exists to avoid): nothing was booked, so a retry simply asks again.
  const gate = await reserveInRedis(eventId, userId, idempotencyKey, gateItems);
  if (gate.kind === 'sold-out' || gate.kind === 'over-limit') {
    bookingOutcomes.inc({ outcome: 'rejected_gate' });
    const tier = tiers.get(gate.tierId)!;
    const refusal = gate.kind === 'sold-out' ? soldOut(tier) : perUserLimit(tier, gate.held);
    throw new ConflictError(refusal.code, refusal.message, refusal.details);
  }
  if (gate.kind === 'skipped') bookingGate.inc({ event: 'skipped' });

  // 2. Postgres decides (Day 11). 3. Compensation: if Redis took stock for an order Postgres didn't
  //    book (refused, a replay, or an error), give it back so Redis doesn't drift low.
  const compensate = async () => {
    if (gate.kind !== 'passed') return;
    bookingGate.inc({ event: 'compensated' });
    await releaseInRedis(eventId, userId, gateItems);
  };
  let result;
  try {
    result = await reserveTickets({
      userId,
      eventId,
      items: input.items,
      holdSeconds: env.HOLD_MINUTES * 60,
      idempotencyKey,
      requestHash,
    });
  } catch (err) {
    await compensate();
    throw err;
  }
  if (result === 'key-reused' || result.outcome !== 'booked') await compensate();
  // Tiers Redis didn't know get their keys now (after the commit, so they include this booking), and
  // the next request is gated again.
  if (gate.kind === 'skipped' && gate.reason.startsWith('no inventory key'))
    void syncInventory(eventId);
  if (result === 'key-reused') throw keyReused();
  if (result.outcome === 'booked') {
    bookingOutcomes.inc({ outcome: 'booked' });
    if (result.answer.status === 201) {
      await scheduleExpiry(result.answer.body.order, requestId);
      announceChange(eventId);
    }
  }
  if (result.outcome === 'rejected') bookingOutcomes.inc({ outcome: 'rejected_postgres' });
  return { answer: result.answer, replayed: result.outcome === 'replayed' };
}

/**
 * The buyer gives up a hold before it expires: PENDING -> CANCELLED through the same release as expiry
 * (guarded, so a cancel racing the expiry job returns the tickets once). The expiry job still fires
 * later and finds nothing to do.
 */
export async function cancelOrder(userId: string, orderId: string): Promise<OrderView> {
  const order = await repo.findOrder(orderId);
  // Someone else's order looks exactly like a missing one, so order IDs can't be probed.
  if (!order || order.userId !== userId) throw new NotFoundError('Order not found');

  const released = order.view.status === 'PENDING' && (await releaseHold(orderId, 'CANCELLED'));
  if (!released) {
    // Not pending any more, or it stopped being pending a moment ago (expired, paid).
    const status = (await repo.findOrder(orderId))!.view.status;
    throw new ConflictError(
      'ORDER_NOT_PENDING',
      `Only a pending order can be cancelled; this one is ${status}`,
      { status },
    );
  }
  // After the commit: the gate gets the stock back too (never throws; reconciliation is the backup).
  await releaseInRedis(released.eventId, released.userId, released.items);
  announceChange(released.eventId);
  return (await repo.findOrder(orderId))!.view;
}

/** The buyer's own order, for the checkout page and its polling. */
export async function getOrder(userId: string, orderId: string): Promise<OrderDetails> {
  const order = await repo.findOrder(orderId);
  if (!order || order.userId !== userId) throw new NotFoundError('Order not found');
  return { order: order.view, event: order.event };
}
